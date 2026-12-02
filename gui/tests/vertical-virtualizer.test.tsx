import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, StrictMode, useCallback, useLayoutEffect, useRef } from "react";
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

  test("keeps scroll listener and ResizeObservers alive across re-renders and scroll frames without churn", async () => {
    let scrollAdds = 0;
    let scrollRemoves = 0;
    let observerCreations = 0;
    let observerDisconnects = 0;
    const rowObservedCount = new Map<Element, number>();
    const rowUnobserved = new Set<Element>();

    class TrackingResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        observerCreations += 1;
      }
      observe(target: Element) {
        if (target.hasAttribute("data-index")) {
          rowObservedCount.set(target, (rowObservedCount.get(target) ?? 0) + 1);
          return;
        }
        this.cb([{ target, borderBoxSize: [{ blockSize: 200, inlineSize: 400 }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve(target: Element) {
        if (target.hasAttribute("data-index")) {
          rowUnobserved.add(target);
        }
      }
      disconnect() {
        observerDisconnects += 1;
      }
    }
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: TrackingResizeObserver });

    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);
    let scrollEl: HTMLDivElement | null = null;
    let latest!: VerticalVirtualizer<HTMLDivElement>;
    const trackedEls = new Set<HTMLDivElement>();

    function trackScrollElement(el: HTMLDivElement | null) {
      if (!el || trackedEls.has(el)) return;
      trackedEls.add(el);
      Object.defineProperty(el, "clientHeight", { configurable: true, value: 200 });
      const origAdd = el.addEventListener.bind(el);
      const origRemove = el.removeEventListener.bind(el);
      el.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        if (type === "scroll") scrollAdds += 1;
        return origAdd(type, listener, options);
      }) as typeof el.addEventListener;
      el.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
        if (type === "scroll") scrollRemoves += 1;
        return origRemove(type, listener, options);
      }) as typeof el.removeEventListener;
    }

    function Harness({ tick, swapKey }: { tick: number; swapKey: string }) {
      const ref = useRef<HTMLDivElement>(null);
      const virt = useVerticalVirtualizer({
        count: 40,
        getScrollElement: () => ref.current,
        estimateSize: () => 50,
        overscan: 1,
        getItemKey: i => `row-${i}`,
      });
      useLayoutEffect(() => {
        latest = virt;
      });
      return (
        <div
          key={swapKey}
          data-tick={tick}
          ref={el => {
            ref.current = el;
            trackScrollElement(el);
            if (el) scrollEl = el;
          }}
        >
          {virt.getVirtualItems().map(v => (
            <div key={v.key} data-index={v.index} ref={el => virt.measureElement(el)} />
          ))}
        </div>
      );
    }

    let root!: Root;
    try {
      await act(async () => {
        root = createRoot(host);
        root.render(<Harness tick={0} swapKey="first" />);
      });
      // Exactly 1 scroll ResizeObserver + 1 row ResizeObserver, 1 scroll listener.
      expect(scrollAdds).toBe(1);
      expect(scrollRemoves).toBe(0);
      expect(observerCreations).toBe(2);
      expect(observerDisconnects).toBe(0);
      const firstBatchEls = Array.from(rowObservedCount.keys());
      expect(firstBatchEls.length).toBe(5); // indices 0..4 (200px / 50px = 4 visible + 1 overscan)

      // Re-render with unrelated prop changes: no detach/reattach or observer churn.
      await act(async () => {
        root.render(<Harness tick={1} swapKey="first" />);
        root.render(<Harness tick={2} swapKey="first" />);
      });
      expect(scrollAdds).toBe(1);
      expect(scrollRemoves).toBe(0);
      expect(observerCreations).toBe(2);
      expect(observerDisconnects).toBe(0);

      // Scroll far down so old rows unmount and new rows mount: still no observer recreation!
      await act(async () => {
        scrollEl!.scrollTop = 1000;
        scrollEl!.dispatchEvent(new testWindow.Event("scroll") as unknown as Event);
      });
      expect(latest.getVirtualItems()[0]?.index).toBe(19);
      expect(scrollAdds).toBe(1);
      expect(scrollRemoves).toBe(0);
      expect(observerCreations).toBe(2);
      expect(observerDisconnects).toBe(0);
      for (const count of rowObservedCount.values()) {
        expect(count).toBe(1);
      }
      for (const oldEl of firstBatchEls) {
        expect(rowUnobserved.has(oldEl)).toBe(true);
      }

      // Swapping the scroll element detaches old listener/observer and attaches to the new one.
      await act(async () => {
        root.render(<Harness tick={3} swapKey="second" />);
      });
      expect(scrollRemoves).toBe(1);
      expect(scrollAdds).toBe(2);
      expect(observerCreations).toBe(3);
      expect(observerDisconnects).toBe(1);
    } finally {
      await act(async () => root.unmount());
    }
    expect(scrollRemoves).toBe(2);
    expect(observerDisconnects).toBe(3);
  });

  test("preserves scroll and row observation under React StrictMode", async () => {
    const rowCallbacks = new Map<Element, ResizeObserverCallback>();
    let activeObservers = 0;
    class StrictModeResizeObserver {
      private cb: ResizeObserverCallback;
      private active = true;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        activeObservers += 1;
      }
      observe(target: Element) {
        if (target.hasAttribute("data-index")) {
          rowCallbacks.set(target, this.cb);
        }
      }
      unobserve(target: Element) { rowCallbacks.delete(target); }
      disconnect() {
        if (this.active) {
          this.active = false;
          activeObservers -= 1;
        }
        rowCallbacks.clear();
      }
    }
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: StrictModeResizeObserver });

    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);
    let latest!: VerticalVirtualizer<HTMLDivElement>;
    let scrollEl!: HTMLDivElement;
    let row0!: HTMLDivElement;

    function Harness() {
      const ref = useRef<HTMLDivElement>(null);
      const virt = useVerticalVirtualizer({
        count: 10,
        getScrollElement: () => ref.current,
        estimateSize: () => 50,
        overscan: 1,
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
              Object.defineProperty(el, "clientHeight", { configurable: true, value: 100 });
            }
          }}
        >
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
        root.render(<StrictMode><Harness /></StrictMode>);
      });
      expect(activeObservers).toBe(2);
      expect(rowCallbacks.has(row0)).toBe(true);
      await act(async () => {
        rowCallbacks.get(row0)!(
          [{ target: row0, borderBoxSize: [{ blockSize: 90, inlineSize: 400 }] } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(latest.getTotalSize()).toBe(540);
      await act(async () => {
        scrollEl.scrollTop = 250;
        scrollEl.dispatchEvent(new testWindow.Event("scroll") as unknown as Event);
      });
      expect(latest.getVirtualItems()[0]?.index).toBe(3);
    } finally {
      await act(async () => root.unmount());
    }
    expect(activeObservers).toBe(0);
  });

  test("prepends with synchronous ResizeObserver without corrupting surviving row heights", async () => {
    const heights = new Map<string, number>([
      ["row-a", 90],
      ["row-b", 60],
      ["row-new", 110],
    ]);
    class SyncPrepResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) { this.cb = cb; }
      observe(target: Element) {
        if (!target.hasAttribute("data-index")) return;
        const h = Number(target.getAttribute("data-height") ?? "50");
        this.cb([{ target, borderBoxSize: [{ blockSize: h, inlineSize: 400 }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: SyncPrepResizeObserver });

    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);
    let latest!: VerticalVirtualizer<HTMLDivElement>;

    function Harness({ ids }: { ids: string[] }) {
      const ref = useRef<HTMLDivElement>(null);
      const getScrollElement = useCallback(() => ref.current, []);
      const virt = useVerticalVirtualizer({
        count: ids.length,
        getScrollElement,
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
              data-height={heights.get(String(v.key)) ?? 50}
              ref={virt.measureElement}
            />
          ))}
        </div>
      );
    }

    let root!: Root;
    try {
      await act(async () => {
        root = createRoot(host);
        root.render(<Harness ids={["row-a", "row-b"]} />);
      });
      expect(latest.getTotalSize()).toBe(150);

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

  test("unobserves detached rows when conditionally hidden with memoized callbacks", async () => {
    const unobserved = new Set<Element>();
    const observed = new Set<Element>();
    const estimate50 = () => 50;
    class HideTrackingObserver {
      observe(target: Element) {
        if (target.hasAttribute("data-index")) observed.add(target);
      }
      unobserve(target: Element) {
        if (target.hasAttribute("data-index")) unobserved.add(target);
      }
      disconnect() {}
    }
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: HideTrackingObserver });

    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);

    function Harness({ showRows }: { showRows: boolean }) {
      const ref = useRef<HTMLDivElement>(null);
      const getScrollElement = useCallback(() => ref.current, []);
      const virt = useVerticalVirtualizer({
        count: 5,
        getScrollElement,
        estimateSize: estimate50,
        overscan: 5,
      });
      return (
        <div ref={ref}>
          {showRows && virt.getVirtualItems().map(v => (
            <div key={v.key} data-index={v.index} ref={virt.measureElement} />
          ))}
        </div>
      );
    }

    let root!: Root;
    try {
      await act(async () => {
        root = createRoot(host);
        root.render(<Harness showRows={true} />);
      });
      expect(observed.size).toBe(5);
      expect(unobserved.size).toBe(0);

      await act(async () => {
        root.render(<Harness showRows={false} />);
      });
      expect(unobserved.size).toBe(5);
    } finally {
      await act(async () => root.unmount());
    }
  });

  test("resets viewport when scroll element detaches to null without redundant state updates", async () => {
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: undefined });
    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);
    let latest!: VerticalVirtualizer<HTMLDivElement>;
    let scrollEl: HTMLDivElement | null = null;
    let renderCount = 0;

    function Harness({ showScroll, tick = 0 }: { showScroll: boolean; tick?: number }) {
      renderCount += 1;
      const ref = useRef<HTMLDivElement>(null);
      const virt = useVerticalVirtualizer({
        count: 40,
        getScrollElement: () => ref.current,
        estimateSize: () => 50,
        overscan: 1,
      });
      useLayoutEffect(() => {
        latest = virt;
      });
      if (!showScroll) return <div data-tick={tick} />;
      return (
        <div
          data-tick={tick}
          ref={el => {
            ref.current = el;
            if (el) {
              scrollEl = el;
              Object.defineProperty(el, "clientHeight", { configurable: true, value: 200 });
            }
          }}
        />
      );
    }

    let root!: Root;
    try {
      await act(async () => {
        root = createRoot(host);
        root.render(<Harness showScroll={false} tick={0} />);
      });
      expect(renderCount).toBe(1);
      await act(async () => {
        root.render(<Harness showScroll={false} tick={1} />);
      });
      expect(renderCount).toBe(2);

      await act(async () => {
        root.render(<Harness showScroll={true} tick={2} />);
      });
      await act(async () => {
        scrollEl!.scrollTop = 1000;
        scrollEl!.dispatchEvent(new testWindow.Event("scroll") as unknown as Event);
      });
      expect(latest.getVirtualItems()[0]?.index).toBe(19);

      await act(async () => {
        root.render(<Harness showScroll={false} tick={3} />);
      });
      expect(latest.getVirtualItems()[0]?.index).toBe(0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  test("ignores non-finite scrollToIndex, non-finite estimateSize, and invalid data-index", async () => {
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: undefined });
    const { createRoot } = await import("react-dom/client");
    const host = document.createElement("div");
    document.body.append(host);
    let latest!: VerticalVirtualizer<HTMLDivElement>;
    let scrollEl!: HTMLDivElement;

    function Harness() {
      const ref = useRef<HTMLDivElement>(null);
      const virt = useVerticalVirtualizer({
        count: 5,
        getScrollElement: () => ref.current,
        estimateSize: i => (i === 1 ? Number.NaN : 40),
        overscan: 5,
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
              Object.defineProperty(el, "clientHeight", { configurable: true, value: 80 });
            }
          }}
        >
          <div
            data-index=""
            ref={el => {
              if (el) {
                el.getBoundingClientRect = () => ({ height: 999, top: 0, bottom: 999, left: 0, right: 400, width: 400, x: 0, y: 0, toJSON: () => ({}) });
              }
              virt.measureElement(el);
            }}
          />
          <div
            data-index="-1"
            ref={el => {
              if (el) {
                el.getBoundingClientRect = () => ({ height: 888, top: 0, bottom: 888, left: 0, right: 400, width: 400, x: 0, y: 0, toJSON: () => ({}) });
              }
              virt.measureElement(el);
            }}
          />
        </div>
      );
    }

    let root!: Root;
    try {
      await act(async () => {
        root = createRoot(host);
        root.render(<Harness />);
      });
      // index 1 NaN estimate falls back to 1px; invalid data-index="" / "-1" must not measure row 0.
      expect(latest.getTotalSize()).toBe(4 * 40 + 1);

      await act(async () => {
        scrollEl.scrollTop = 120;
        latest.scrollToIndex(Number.NaN);
        latest.scrollToIndex(Number.POSITIVE_INFINITY);
      });
      expect(scrollEl.scrollTop).toBe(120);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
