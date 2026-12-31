import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { AssetRef } from "@elabox/protocol";
import { openPdf, type PdfLib } from "./pdf.ts";
import { InsertPage, Loading, Unreadable, useVersion } from "./Previews.tsx";
import { plural, tr } from "./i18n.ts";

/** More pixels than this iOS draws as nothing. */
const MAX_PIXELS = 16_000_000;
const A4 = Math.SQRT2;
/** The longer side of a page put into a note, in pixels. */
const FIGURE_PX = 2000;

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

interface Doc {
  lib: PdfLib;
  pdf: PDFDocumentProxy;
  /** Height over width of the first page: how the others are laid out until they are drawn. */
  ratio: number;
}

/** Page `n` as a picture, in as much detail as a figure in print. */
async function pagePng(pdf: PDFDocumentProxy, n: number): Promise<Blob> {
  const page = await pdf.getPage(n);
  const { width, height } = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: FIGURE_PX / Math.max(width, height) });
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  try {
    await page.render({ canvas, viewport }).promise;
    const png = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, "image/png"));
    if (!png) throw new Error("ページを画像にできません。");
    return png;
  } finally {
    canvas.width = canvas.height = 0; // Safari keeps the memory of a canvas until it is empty
  }
}

/** One page, drawn while it is near the window and let go afterwards. */
function Page({
  of,
  name,
  doc: { lib, pdf, ratio },
  n,
  width,
  text,
}: {
  of: AssetRef;
  name: string;
  doc: Doc;
  n: number;
  width: number;
  text: boolean;
}) {
  const el = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const near = useNear(el);
  const [own, setOwn] = useState(ratio);
  useEffect(() => {
    if (!near || !width) return;
    let live = true;
    let loadedPage: { cleanup?: () => void } | undefined;
    let drawing: { cancel: () => void } | undefined;
    let words: typeof drawing;
    const c = canvas.current!;
    const over = layer.current;
    const draw = async () => {
      const page = await pdf.getPage(n);
      loadedPage = page;
      if (!live) {
        page.cleanup?.();
        return;
      }
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: width / base.width });
      setOwn(base.height / base.width);
      const dense = Math.min(devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / (viewport.width * viewport.height)));
      c.width = Math.floor(viewport.width * dense);
      c.height = Math.floor(viewport.height * dense);
      const task = page.render({ canvas: c, viewport, transform: [dense, 0, 0, dense, 0, 0] });
      drawing = task;
      await task.promise;
      if (!live || !over) return;
      over.style.setProperty("--total-scale-factor", String(viewport.scale));
      const layer = new lib.TextLayer({ textContentSource: page.streamTextContent(), container: over, viewport });
      words = layer;
      await layer.render();
    };
    draw().catch(() => {}); // cancelled, or a damaged page: the others are still read
    return () => {
      live = false;
      drawing?.cancel();
      words?.cancel();
      loadedPage?.cleanup?.();
      over?.replaceChildren();
      c.width = c.height = 0; // Safari keeps the memory of a canvas until it is empty
    };
  }, [near, width, text]);
  return (
    <div
      ref={el}
      className="pdf-page"
      style={{ aspectRatio: `1 / ${own}` }}
      aria-label={tr(`${n} ページ`, `Page ${n}`)}
      role="group"
    >
      <canvas ref={canvas} />
      {text && <div ref={layer} className="text-layer" />}
      <InsertPage of={of} name={name} n={n} label={tr(`${n} ページ`, `Page ${n}`)} draw={() => pagePng(pdf, n)} />
    </div>
  );
}

/** A PDF page under page. With a mouse its text can be selected; on a touch screen that takes a tap first, for it costs memory. */
export function Pdf({ of, name }: { of: AssetRef; name: string }) {
  const { version, size, error: missing } = useVersion(of);
  const [doc, setDoc] = useState<Doc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const light = matchMedia("(hover: none)").matches || innerWidth < 720;
  const [text, setText] = useState(!light);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || missing) return;
    const fit = () => setWidth(el.clientWidth);
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => watch.disconnect();
  }, [missing]);
  useEffect(() => {
    if (missing || version === undefined) return;
    let live = true;
    let end = () => {};
    const fail = (e: Error) => {
      if (live)
        setError(e.name === "PasswordException" ? "パスワード付きの PDF は表示できません。" : "PDF を読み取れません。");
    };
    const load = async () => {
      const { lib, task } = await openPdf(of, version, size, fail);
      end = () => void task.destroy();
      if (!live) return end();
      const pdf = await task.promise;
      const { width: w, height: h } = (await pdf.getPage(1)).getViewport({ scale: 1 });
      if (!live) return;
      setError(null);
      setDoc({ lib, pdf, ratio: h / w || A4 });
    };
    load().catch(fail);
    return () => {
      live = false;
      setDoc(null);
      end();
    };
  }, [version, missing]);
  if (missing) return <Unreadable />;
  return (
    <div ref={box} className="pdf">
      {error && <Unreadable>{error}</Unreadable>}
      {!error && !doc && <Loading />}
      {doc && !error && (
        <>
          <div className="view-tools">
            <span className="faint num">{tr(`${doc.pdf.numPages} ページ`, plural(doc.pdf.numPages, "page"))}</span>
            <span className="sp" />
            {light && (
              <button type="button" className="tb" aria-pressed={text} onClick={() => setText(!text)}>
                {tr("文字を選択", "Select text")}
              </button>
            )}
          </div>
          {Array.from({ length: doc.pdf.numPages }, (_, i) => (
            <Page key={i} of={of} name={name} doc={doc} n={i + 1} width={width} text={text} />
          ))}
        </>
      )}
    </div>
  );
}
