import { useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ElabUpload } from "@elabox/protocol";
import { BookmarksCtx, bookmarkClass, bookmarks } from "./Bookmark.tsx";
import type { Target } from "./library.ts";
import { dismissOn, dismissPeek, linkTarget, peekOn, peekTarget } from "./PeekCard.tsx";
import { hasMath, previewDoc, renderMath } from "./preview.ts";
import { katexSync, loadKatex } from "./katex.ts";
import { openPicture, openPreview } from "./Previews.tsx";
import { inlineAssets, refOfUrl } from "./rpc.ts";
import { useTheme } from "./ui.tsx";
import { tr } from "./i18n.ts";

/** Follow a link to an entry, a note or a file: always in the reference sheet. */
export type OpenLink = (t: Target) => void;

/** `html` as this window can show it: a paired device fills the images in once they have arrived. */
function useInlined(html: string): string {
  const [doc, setDoc] = useState(() => inlineAssets(html)?.now ?? html);
  useEffect(() => {
    let live = true;
    const parts = inlineAssets(html);
    setDoc((d) => parts?.now ?? (d === html ? d : html));
    void parts?.all().then(
      (all) => live && setDoc(all),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [html]);
  return doc;
}

export function HtmlBody({
  html,
  title,
  uploads = [],
  onOpen,
}: {
  html: string;
  title: string;
  /** Files of the entry, for the names of its images. */
  uploads?: ElabUpload[];
  onOpen: OpenLink;
}) {
  const theme = useTheme();
  const [katexReady, setKatexReady] = useState(() => katexSync() !== null);
  useEffect(() => {
    if (katexReady || !hasMath(html)) return;
    let live = true;
    void loadKatex().then(
      () => live && setKatexReady(true),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [html, katexReady]);
  const shown = useInlined(useMemo(() => renderMath(html), [html, katexReady]));
  const open = useRef(onOpen);
  open.current = onOpen;
  const targetOf = useRef((_a: Element): Target | null => null);
  targetOf.current = (a) => {
    const t = linkTarget(a.getAttribute("href") ?? "", refOfUrl);
    if (!t || !("file" in t) || !("uploadId" in t.file)) return t;
    const { uploadId } = t.file;
    return { ...t, name: uploads.find((u) => u.id === uploadId)?.real_name ?? a.textContent.trim() };
  };
  const grow = useRef<ResizeObserver | null>(null);
  /** Lets go of the document shown now. */
  const leave = useRef(() => {});
  useEffect(
    () => () => {
      grow.current?.disconnect();
      leave.current();
    },
    [],
  );
  const loaded = useRef(false);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [cards] = useState(bookmarks);
  const cardLinks = useContext(BookmarksCtx);
  const fit = () => {
    const frame = frameRef.current;
    const body = frame?.contentDocument?.body; // none while another document comes in
    if (body) frame.style.height = `${Math.ceil(body.offsetHeight) + 2}px`;
  };
  /** The cards of the document shown now, or none. */
  const mark = () => {
    cards.clear();
    const doc = frameRef.current?.contentDocument;
    if (!doc?.body) return;
    for (const a of cardLinks ? doc.querySelectorAll("p > a[href]:only-child") : []) {
      if (a.querySelector("img, svg, video, figure")) continue;
      const p = a.parentElement!;
      const href = a.getAttribute("href")!;
      const className = bookmarkClass(href, a.textContent);
      if (!className || p.closest("li, table, blockquote") || p.textContent.trim() !== a.textContent.trim()) continue;
      p.classList.add(...className.split(" "));
      p.append(cards.add(href, doc));
    }
    fit();
  };
  useEffect(() => {
    if (loaded.current) mark();
  }, [cardLinks]);
  return (
    <>
      <cards.Cards />
      <iframe
        ref={frameRef}
        className="html-body"
        sandbox="allow-same-origin"
        title={title}
        srcDoc={previewDoc(shown, theme)}
        onLoad={(ev) => {
          const frame = ev.currentTarget;
          const doc = frame.contentDocument;
          if (!doc) return;
          loaded.current = true;
          mark();
          grow.current?.disconnect();
          if (typeof ResizeObserver !== "undefined") {
            grow.current = new ResizeObserver(fit);
            grow.current.observe(doc.body);
          }
          const nested = Boolean(frame.closest(".peek-card"));
          const peek = (e: MouseEvent) =>
            peekOn(e, (a) => peekTarget(a.getAttribute("href") ?? "", targetOf.current(a)), frame);
          leave.current();
          const off = dismissOn(doc);
          if (!nested) {
            doc.addEventListener("mouseover", peek);
            doc.addEventListener("mouseout", peek);
          }
          leave.current = () => {
            off();
            if (!nested) {
              doc.removeEventListener("mouseover", peek);
              doc.removeEventListener("mouseout", peek);
              dismissPeek();
            }
          };
          doc.addEventListener("click", (e) => {
            const target = e.target as Element;
            const a = target.closest?.("a[href]");
            const href = a?.getAttribute("href");
            if (!href) {
              const img = target.closest?.("img");
              const src = img?.getAttribute("src") ?? "";
              const of = refOfUrl(img?.dataset.src ?? src);
              if (of && "path" in of) openPreview(of.path);
              else if (of && "uploadId" in of)
                openPreview(
                  of,
                  uploads.find((u) => u.id === of.uploadId)?.real_name ?? (img?.alt || tr("画像", "Image")),
                  true,
                );
              else if (src.startsWith("data:")) openPicture(src, img!.alt || tr("画像", "Image"));
              return;
            }
            e.preventDefault();
            const to = targetOf.current(a!);
            if (to) open.current(to);
            else if (/^(https?|mailto):/i.test(href)) window.open(href, "_blank", "noreferrer");
          });
          // keys pressed inside stay in its document: hand the app's shortcuts to the window
          doc.addEventListener("keydown", (e) => {
            const { key, code, metaKey, ctrlKey, shiftKey, altKey } = e;
            if (key !== "Escape" && !((metaKey || ctrlKey) && (code === "Backslash" || /^[ko,\\|]$/i.test(key))))
              return;
            const copy = new KeyboardEvent("keydown", {
              key,
              code,
              metaKey,
              ctrlKey,
              shiftKey,
              altKey,
              cancelable: true,
            });
            if (!window.dispatchEvent(copy)) e.preventDefault();
          });
        }}
      />
    </>
  );
}
