import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useLayoutEffect, useRef } from "react";
import type { Root } from "react-dom/client";
import { useVerticalVirtualizer, type VerticalVirtualizer } from "../src/hooks/use-vertical-virtualizer";

const globals = ["document", "window", "navigator", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(k => [k, Reflect.get(globalThis, k)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow.window },
    navigator: { configurable: true, value: testWindow.navigator },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
});

afterEach(() => {
  testWindow.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
  }
});

describe("useVerticalVirtualizer", () => {
  test("renders overscan window on 0-height containers and returns empty for count=0", async () => {
    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);
    let latest!: VerticalVirtualizer<HTMLDivElement>;

    function Harness({ count }: { count: number }) {
      const ref = useRef<HTMLDivElement>(null);
      const virt = useVerticalVirtualizer({
        count,
        getScrollElement: () => ref.current,
        estimateSize: () => 40,
        overscan: 3,
      });
      useLayoutEffect(() => {
        latest = virt;
      });
      return <div ref={ref} />;
    }

    let root!: Root;
    try {
      await act(async () => {
        root = createRoot(host);
        root.render(<Harness count={0} />);
      });
      expect(latest.getVirtualItems()).toEqual([]);
      expect(latest.getTotalSize()).toBe(0);

      await act(async () => {
        root.render(<Harness count={50} />);
      });
      expect(latest.getTotalSize()).toBe(2000);
      expect(latest.getVirtualItems().map(item => item.index)).toEqual([0, 1, 2, 3]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  test("windows via binary search on scroll, measures variable rows, and scrolls to end", async () => {
    let scrollEl!: HTMLDivElement;
    class MockResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) { this.cb = cb; }
      observe(target: Element) {
        const blockSize = target === scrollEl ? 200 : target.getBoundingClientRect().height;
        this.cb([{ target, borderBoxSize: [{ blockSize, inlineSize: 400 }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: MockResizeObserver });

    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);
    let latest!: VerticalVirtualizer<HTMLDivElement>;

    const items = Array.from({ length: 100 }, (_, i) => ({ id: `row-${i}` }));

    function Harness() {
      const ref = useRef<HTMLDivElement>(null);
      const virt = useVerticalVirtualizer({
        count: items.length,
        getScrollElement: () => ref.current,
        estimateSize: () => 50,
        overscan: 2,
        getItemKey: i => items[i]!.id,
      });
      useLayoutEffect(() => {
        latest = virt;
      });
      return (
        <div
          ref={el => {
            ref.current = el;
            if (el) {
              scrollEl = el;
              Object.defineProperty(el, "clientHeight", { configurable: true, value: 200 });
            }
          }}
        >
          {virt.getVirtualItems().map(v => (
            <div
              key={v.key}
              data-index={v.index}
              ref={el => {
                if (el && v.index === 0) {
                  el.getBoundingClientRect = () => ({ height: 90, top: 0, bottom: 90, left: 0, right: 400, width: 400, x: 0, y: 0, toJSON: () => ({}) });
                }
                virt.measureElement(el);
              }}
            />
          ))}
        </div>
      );
    }

    let root!: Root;
    try {
      await act(async () => {
        root = createRoot(host);
        root.render(<Harness />);
      });
      // Row 0 measured at 90px (+40px over 50px estimate): total = 100*50 + 40 = 5040
      expect(latest.getTotalSize()).toBe(5040);

      // Scroll down to 1000px: item offsets from index 1 start at 90 + (i-1)*50.
      await act(async () => {
        scrollEl.scrollTop = 1000;
        scrollEl.dispatchEvent(new testWindow.Event("scroll") as unknown as Event);
      });
      const visible = latest.getVirtualItems().map(v => v.index);
      expect(visible[0]).toBe(17); // rawStart 19 minus overscan 2
      expect(visible[visible.length - 1]).toBe(25); // rawEnd 23 plus overscan 2

      await act(async () => {
        latest.scrollToIndex(99, { align: "end" });
      });
      expect(scrollEl.scrollTop).toBe(4840);
    } finally {
      await act(async () => root.unmount());
    }
  });

  test("measures rows accurately during 0->N load and prepend transitions without ResizeObserver", async () => {
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: undefined });
    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);
    let latest!: VerticalVirtualizer<HTMLDivElement>;

    const heights = new Map<string, number>([
      ["row-a", 90],
      ["row-b", 60],
      ["row-new", 110],
    ]);

    function Harness({ ids }: { ids: string[] }) {
      const ref = useRef<HTMLDivElement>(null);
      const virt = useVerticalVirtualizer({
        count: ids.length,
        getScrollElement: () => ref.current,
        estimateSize: () => 50,
        overscan: 5,
        getItemKey: i => ids[i]!,
      });
      useLayoutEffect(() => {
        latest = virt;
      });
      return (
        <div ref={ref}>
          {virt.getVirtualItems().map(v => (
            <div
              key={v.key}
              data-index={v.index}
              ref={el => {
                if (el) {
                  const h = heights.get(String(v.key)) ?? 50;
                  el.getBoundingClientRect = () => ({ height: h, top: 0, bottom: h, left: 0, right: 400, width: 400, x: 0, y: 0, toJSON: () => ({}) });
                }
                virt.measureElement(el);
              }}
            />
          ))}
        </div>
      );
    }

    let root!: Root;
    try {
      await act(async () => {
        root = createRoot(host);
        root.render(<Harness ids={[]} />);
      });
      expect(latest.getTotalSize()).toBe(0);

      // 0 -> 2 transition: row-a (90) + row-b (60) = 150
      await act(async () => {
        root.render(<Harness ids={["row-a", "row-b"]} />);
      });
      expect(latest.getTotalSize()).toBe(150);
      expect(latest.getVirtualItems().map(v => [v.key, v.size])).toEqual([
        ["row-a", 90],
        ["row-b", 60],
      ]);

      // Prepend row-new (110): must not assign 110 to row-a at old index 0
      await act(async () => {
        root.render(<Harness ids={["row-new", "row-a", "row-b"]} />);
      });
      expect(latest.getTotalSize()).toBe(260);
      expect(latest.getVirtualItems().map(v => [v.key, v.size])).toEqual([
        ["row-new", 110],
        ["row-a", 90],
        ["row-b", 60],
      ]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  test("observes initial-mount rows with ResizeObserver for post-mount height changes", async () => {
    const itemCallbacks = new Map<Element, ResizeObserverCallback>();
    class DeferredResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) { this.cb = cb; }
      observe(target: Element) {
        if (target.hasAttribute("data-index")) {
          itemCallbacks.set(target, this.cb);
        }
      }
      unobserve(target: Element) { itemCallbacks.delete(target); }
      disconnect() { itemCallbacks.clear(); }
    }
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: DeferredResizeObserver });

    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);
    let latest!: VerticalVirtualizer<HTMLDivElement>;
    let row0!: HTMLDivElement;

    function Harness() {
      const ref = useRef<HTMLDivElement>(null);
      const virt = useVerticalVirtualizer({
        count: 3,
        getScrollElement: () => ref.current,
        estimateSize: () => 50,
        overscan: 2,
      });
      useLayoutEffect(() => {
        latest = virt;
      });
      return (
        <div ref={ref}>
          {virt.getVirtualItems().map(v => (
            <div
              key={v.key}
              data-index={v.index}
              ref={el => {
                if (el && v.index === 0) row0 = el;
                virt.measureElement(el);
              }}
            />
          ))}
        </div>
      );
    }

    let root!: Root;
    try {
      await act(async () => {
        root = createRoot(host);
        root.render(<Harness />);
      });
      expect(latest.getTotalSize()).toBe(150);
      const observerCb = itemCallbacks.get(row0);
      expect(observerCb).toBeDefined();

      await act(async () => {
        observerCb!(
          [{ target: row0, borderBoxSize: [{ blockSize: 120, inlineSize: 400 }] } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(latest.getTotalSize()).toBe(220);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
