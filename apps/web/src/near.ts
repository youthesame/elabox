import { useEffect, useState, type RefObject } from "react";

const SCROLLERS = ".secs, .scroll, .body, .peek-body, .pv";
/** What `el` scrolls in now: the sections only scroll by themselves while they stand beside the text. */
function scrollerOf(el: Element | null | undefined): Element | null {
  const at = el?.closest(SCROLLERS) ?? null;
  return !at || /auto|scroll/.test(getComputedStyle(at).overflowY) ? at : scrollerOf(at.parentElement);
}

type IoEntry = { io: IntersectionObserver; cbs: Map<Element, (v: boolean) => void> };
const ioPool = new WeakMap<Element, Map<string, IoEntry>>();
const docIoPool = new Map<string, IoEntry>();

/** Share one IntersectionObserver per `(root, rootMargin)` across all tiles, cards, and PDF pages. */
export function observeNear(
  el: Element,
  root: Element | null,
  rootMargin: string,
  cb: (near: boolean) => void,
): () => void {
  let byMargin = root ? ioPool.get(root) : docIoPool;
  if (!byMargin) {
    byMargin = new Map();
    if (root) ioPool.set(root, byMargin);
  }
  let entry = byMargin.get(rootMargin);
  if (!entry) {
    const cbs = new Map<Element, (v: boolean) => void>();
    const io = new IntersectionObserver(
      (es) => {
        for (const e of es) cbs.get(e.target)?.(e.isIntersecting);
      },
      { root, rootMargin },
    );
    entry = { io, cbs };
    byMargin.set(rootMargin, entry);
  }
  entry.cbs.set(el, cb);
  entry.io.observe(el);
  return () => {
    entry.cbs.delete(el);
    if (entry.cbs.size === 0) {
      entry.io.disconnect();
      byMargin.delete(rootMargin);
    } else {
      entry.io.unobserve(el);
    }
  };
}

let sharedResize: ResizeObserver | null = null;
const resizeCbs = new Map<Element, Set<() => void>>();
function observeResize(el: Element, cb: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  sharedResize ??= new ResizeObserver((es) => {
    for (const e of es) resizeCbs.get(e.target)?.forEach((f) => f());
  });
  let set = resizeCbs.get(el);
  if (!set) {
    set = new Set();
    resizeCbs.set(el, set);
    sharedResize.observe(el);
  }
  set.add(cb);
  return () => {
    set.delete(cb);
    if (set.size === 0) {
      resizeCbs.delete(el);
      if (resizeCbs.size === 0) {
        sharedResize?.disconnect();
        sharedResize = null;
      } else {
        sharedResize?.unobserve(el);
      }
    }
  };
}

/** Whether `el` is on screen or about to be. */
export function useNear(el: RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const at = el.current!;
    let root: Element | null | undefined;
    let stop: (() => void) | undefined;
    const look = () => {
      const now = scrollerOf(at);
      if (now === root) return;
      root = now;
      stop?.();
      stop = observeNear(at, root, "100% 0px", setNear);
    };
    look();
    // what begins or ceases to scroll gets another size with it, and this hears of it before anything is seen
    const around = at.closest(SCROLLERS);
    const stopResize = around ? observeResize(around, look) : undefined;
    return () => {
      stopResize?.();
      stop?.();
    };
  }, [el]);
  return near;
}
