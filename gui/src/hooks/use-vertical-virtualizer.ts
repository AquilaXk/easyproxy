import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

export interface VirtualItem {
  index: number;
  key: string | number;
  start: number;
  end: number;
  size: number;
}

export interface ScrollToIndexOptions {
  align?: "start" | "center" | "end" | "auto";
}

export interface VerticalVirtualizer<TScrollElement extends HTMLElement = HTMLElement> {
  getVirtualItems: () => VirtualItem[];
  getTotalSize: () => number;
  measureElement: (el: Element | null) => void;
  scrollToIndex: (index: number, options?: ScrollToIndexOptions) => void;
  readonly _scrollElementMarker?: TScrollElement;
}

export interface UseVerticalVirtualizerOptions<TScrollElement extends HTMLElement = HTMLElement> {
  count: number;
  getScrollElement: () => TScrollElement | null;
  estimateSize: (index: number) => number;
  overscan?: number;
  getItemKey?: (index: number) => string | number;
}

function lowerBoundEnd(offsets: Float64Array, count: number, targetOffset: number): number {
  let lo = 0;
  let hi = count - 1;
  let ans = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1]! > targetOffset) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

function upperBoundStart(offsets: Float64Array, count: number, startIdx: number, limitOffset: number): number {
  let lo = startIdx;
  let hi = count - 1;
  let ans = startIdx;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! < limitOffset) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

interface ScrollAttachment<TScrollElement extends HTMLElement> {
  el: TScrollElement;
  dispose: () => void;
}

function attachScrollElement<TScrollElement extends HTMLElement>(
  el: TScrollElement,
  onViewport: (scrollTop: number, height: number) => void,
): ScrollAttachment<TScrollElement> {
  const syncViewport = () => onViewport(el.scrollTop, el.clientHeight);
  syncViewport();
  el.addEventListener("scroll", syncViewport, { passive: true });
  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(syncViewport);
    ro.observe(el);
  }
  return {
    el,
    dispose: () => {
      el.removeEventListener("scroll", syncViewport);
      ro?.disconnect();
    },
  };
}

interface RowObserverController {
  sync: (nodes: Set<Element>) => void;
  dispose: () => void;
}

function parseRowIndex(el: Element): number | null {
  const raw = el.getAttribute("data-index");
  if (raw === null || raw.trim() === "") return null;
  const idx = Number(raw);
  return Number.isInteger(idx) && idx >= 0 ? idx : null;
}

function readEntryHeight(entry: ResizeObserverEntry): number {
  const borderHeight = entry.borderBoxSize?.[0]?.blockSize;
  if (borderHeight !== undefined && borderHeight > 0) return borderHeight;
  if (entry.contentRect?.height > 0) return entry.contentRect.height;
  return entry.target.getBoundingClientRect().height;
}

function createRowObserver(
  onResize: (el: Element, boxHeight: number) => void,
  onDisconnected: (el: Element) => void,
): RowObserverController | null {
  if (typeof ResizeObserver === "undefined") return null;
  const observed = new WeakSet<Element>();
  let active = true;
  const observer = new ResizeObserver(entries => {
    if (!active) return;
    for (const entry of entries) {
      const el = entry.target;
      if (!el.isConnected) {
        observer.unobserve(el);
        observed.delete(el);
        onDisconnected(el);
        continue;
      }
      onResize(el, readEntryHeight(entry));
    }
  });
  return {
    sync: nodes => {
      if (!active) return;
      for (const el of nodes) {
        if (!el.isConnected) {
          observer.unobserve(el);
          observed.delete(el);
          nodes.delete(el);
        } else if (!observed.has(el)) {
          observed.add(el);
          observer.observe(el);
        }
      }
    },
    dispose: () => {
      active = false;
      observer.disconnect();
    },
  };
}

function mergeMeasuredHeight(
  prev: ReadonlyMap<string | number, number>,
  key: string | number,
  height: number,
  keys: readonly (string | number)[],
  count: number,
): ReadonlyMap<string | number, number> {
  const existing = prev.get(key);
  if (existing !== undefined && Math.abs(existing - height) < 0.5) return prev;
  const limit = Math.max(2048, count * 2);
  if (prev.size <= limit) {
    const next = new Map(prev);
    next.set(key, height);
    return next;
  }
  const active = new Set(keys);
  const next = new Map<string | number, number>();
  for (const [k, v] of prev) {
    if (k !== key && active.has(k)) next.set(k, v);
  }
  next.set(key, height);
  return next;
}

export function useVerticalVirtualizer<TScrollElement extends HTMLElement = HTMLElement>(
  options: UseVerticalVirtualizerOptions<TScrollElement>,
): VerticalVirtualizer<TScrollElement> {
  const { count, getScrollElement, estimateSize, overscan = 5, getItemKey } = options;

  const [viewport, setViewport] = useState<{ scrollTop: number; height: number }>({
    scrollTop: 0,
    height: 0,
  });
  const [measuredSizes, setMeasuredSizes] = useState<ReadonlyMap<string | number, number>>(() => new Map());

  const keys = useMemo<Array<string | number>>(() => {
    const list = new Array<string | number>(count);
    for (let i = 0; i < count; i += 1) {
      list[i] = getItemKey ? getItemKey(i) : i;
    }
    return list;
  }, [count, getItemKey]);

  const offsets = useMemo<Float64Array>(() => {
    const arr = new Float64Array(count + 1);
    let running = 0;
    for (let i = 0; i < count; i += 1) {
      arr[i] = running;
      const measured = measuredSizes.get(keys[i]!);
      let size = measured;
      if (size === undefined) {
        const estimated = estimateSize(i);
        size = Number.isFinite(estimated) ? Math.max(1, estimated) : 1;
      }
      running += size;
    }
    arr[count] = running;
    return arr;
  }, [count, estimateSize, keys, measuredSizes]);

  const totalSize = offsets[count] ?? 0;

  const virtualItems = useMemo<VirtualItem[]>(() => {
    if (count <= 0) return [];
    const safeOverscan = Math.max(0, overscan);
    let rawStart = 0;
    let rawEnd = 0;
    if (viewport.height > 0) {
      rawStart = lowerBoundEnd(offsets, count, viewport.scrollTop);
      rawEnd = upperBoundStart(offsets, count, rawStart, viewport.scrollTop + viewport.height);
    }
    const startIdx = Math.max(0, rawStart - safeOverscan);
    const endIdx = Math.min(count - 1, rawEnd + safeOverscan);
    const items: VirtualItem[] = [];
    for (let i = startIdx; i <= endIdx; i += 1) {
      const start = offsets[i]!;
      const end = offsets[i + 1]!;
      items.push({
        index: i,
        key: keys[i]!,
        start,
        end,
        size: end - start,
      });
    }
    return items;
  }, [count, keys, offsets, overscan, viewport.height, viewport.scrollTop]);

  const latestRef = useRef({
    count,
    keys,
    offsets,
    getScrollElement,
  });

  const scrollAttachmentRef = useRef<ScrollAttachment<TScrollElement> | null>(null);
  const isMountedRef = useRef(false);

  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      scrollAttachmentRef.current?.dispose();
      scrollAttachmentRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const el = getScrollElement();
    const prev = scrollAttachmentRef.current;
    if ((prev?.el ?? null) === el) return;
    prev?.dispose();
    if (!el) {
      scrollAttachmentRef.current = null;
      queueMicrotask(() => {
        if (isMountedRef.current && !scrollAttachmentRef.current) {
          setViewport(current => (current.scrollTop === 0 && current.height === 0 ? current : { scrollTop: 0, height: 0 }));
        }
      });
      return;
    }
    scrollAttachmentRef.current = attachScrollElement(el, (nextTop, nextHeight) => {
      setViewport(current => (current.scrollTop === nextTop && current.height === nextHeight ? current : { scrollTop: nextTop, height: nextHeight }));
    });
  });

  const mountedNodesRef = useRef<Set<Element>>(new Set());
  const pendingNodesRef = useRef<Set<Element>>(new Set());
  const microtaskScheduledRef = useRef(false);
  const rowObserverRef = useRef<RowObserverController | null>(null);

  const commitMeasuredHeight = useCallback((key: string | number, height: number) => {
    if (!Number.isFinite(height) || height <= 0) return;
    const { keys: activeKeys, count: activeCount } = latestRef.current;
    setMeasuredSizes(prev => mergeMeasuredHeight(prev, key, height, activeKeys, activeCount));
  }, []);

  const syncMountedNodes = useCallback(() => {
    const controller = rowObserverRef.current;
    if (controller) {
      controller.sync(mountedNodesRef.current);
      return;
    }
    for (const el of mountedNodesRef.current) {
      if (!el.isConnected) mountedNodesRef.current.delete(el);
    }
  }, []);

  const flushPendingNodes = useCallback((currentKeys: readonly (string | number)[]) => {
    if (pendingNodesRef.current.size === 0) return;
    const batch = Array.from(pendingNodesRef.current);
    pendingNodesRef.current.clear();
    for (const el of batch) {
      if (!el.isConnected) continue;
      const idx = parseRowIndex(el);
      if (idx === null) continue;
      const key = currentKeys[idx];
      if (key === undefined) continue;
      const rectHeight = el.getBoundingClientRect().height;
      const rawOffsetHeight = (el as { offsetHeight?: unknown }).offsetHeight;
      const fallbackHeight = typeof rawOffsetHeight === "number" ? rawOffsetHeight : 0;
      const height = rectHeight > 0 ? rectHeight : fallbackHeight;
      if (height > 0) commitMeasuredHeight(key, height);
    }
  }, [commitMeasuredHeight]);

  useLayoutEffect(() => {
    latestRef.current = { count, keys, offsets, getScrollElement };
    syncMountedNodes();
    flushPendingNodes(keys);
  }, [count, keys, offsets, virtualItems, getScrollElement, syncMountedNodes, flushPendingNodes]);

  useLayoutEffect(() => {
    const controller = createRowObserver(
      (el, boxHeight) => {
        const idx = parseRowIndex(el);
        if (idx === null) return;
        const key = latestRef.current.keys[idx];
        if (key === undefined) return;
        commitMeasuredHeight(key, boxHeight);
      },
      el => {
        mountedNodesRef.current.delete(el);
      },
    );
    if (!controller) return;
    rowObserverRef.current = controller;
    controller.sync(mountedNodesRef.current);
    return () => {
      controller.dispose();
      rowObserverRef.current = null;
    };
  }, [commitMeasuredHeight]);

  useEffect(() => () => {
    pendingNodesRef.current.clear();
    for (const el of mountedNodesRef.current) {
      if (!el.isConnected) mountedNodesRef.current.delete(el);
    }
  }, []);

  const measureElement = useCallback((el: Element | null) => {
    if (el) {
      mountedNodesRef.current.add(el);
      pendingNodesRef.current.add(el);
    } else if (mountedNodesRef.current.size === 0) {
      return;
    }
    if (!microtaskScheduledRef.current) {
      microtaskScheduledRef.current = true;
      queueMicrotask(() => {
        microtaskScheduledRef.current = false;
        syncMountedNodes();
        flushPendingNodes(latestRef.current.keys);
      });
    }
  }, [syncMountedNodes, flushPendingNodes]);

  const scrollToIndex = useCallback((index: number, opts?: ScrollToIndexOptions) => {
    if (!Number.isFinite(index)) return;
    const { count: currentCount, offsets: currentOffsets, getScrollElement: getEl } = latestRef.current;
    if (currentCount <= 0) return;
    const el = getEl();
    if (!el) return;
    const clamped = Math.max(0, Math.min(currentCount - 1, Math.trunc(index)));
    const itemStart = currentOffsets[clamped] ?? 0;
    const itemEnd = currentOffsets[clamped + 1] ?? itemStart;
    const clientHeight = el.clientHeight;
    const align = opts?.align ?? "auto";

    let targetTop = el.scrollTop;
    if (align === "start") {
      targetTop = itemStart;
    } else if (align === "end") {
      targetTop = Math.max(0, itemEnd - clientHeight);
    } else if (align === "center") {
      targetTop = Math.max(0, itemStart - (clientHeight - (itemEnd - itemStart)) / 2);
    } else {
      if (itemStart < el.scrollTop) targetTop = itemStart;
      else if (itemEnd > el.scrollTop + clientHeight) targetTop = Math.max(0, itemEnd - clientHeight);
    }
    el.scrollTop = targetTop;
    setViewport(prev => (prev.scrollTop === el.scrollTop && prev.height === clientHeight ? prev : {
      scrollTop: el.scrollTop,
      height: clientHeight,
    }));
  }, []);

  const getVirtualItems = useCallback(() => virtualItems, [virtualItems]);
  const getTotalSize = useCallback(() => totalSize, [totalSize]);

  return useMemo<VerticalVirtualizer<TScrollElement>>(() => ({
    getVirtualItems,
    getTotalSize,
    measureElement,
    scrollToIndex,
  }), [getVirtualItems, getTotalSize, measureElement, scrollToIndex]);
}
