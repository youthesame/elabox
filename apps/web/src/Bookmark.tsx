import { createContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { paperRef } from "@elabox/notemd";
import { PAPER_KIND, copyCitation, openOutside, placeOf, usePapers } from "./papers.ts";
import { Icon, store } from "./ui.tsx";
import { tr } from "./i18n.ts";

/** Whether links on a line of their own show as cards: the user's choice in the settings. */
export const BookmarksCtx = createContext(true);

/**
 * The classes of a paragraph that is nothing but the link `href` reading `text`, when it shows as a card: every
 * link that leads out, but not to an entry of eLabFTW. `bare`: the text is the address itself.
 */
export function bookmarkClass(href: string, text: string): string | null {
  if (!/^https?:/i.test(href) || !URL.canParse(href) || /\/(experiments|database)\.php\?/i.test(href)) return null;
  const said = text.trim();
  if (!said) return null;
  const same = said === href || (paperRef(said)?.key ?? "") === paperRef(href)?.key;
  return same ? "bookmark bare" : "bookmark";
}

/** What a card says beside its link: of a paper what the host found out, of any other page only its address. */
function Bookmark({ href }: { href: string }) {
  const paper = paperRef(href);
  const key = paper?.key ?? "";
  const info = usePapers(paper ? [key] : [])(key);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <>
      {info && (
        <span className="bm-head">
          <b>{info.title}</b>
          <small>{[info.authors, placeOf(info)].filter(Boolean).join(" · ")}</small>
        </span>
      )}
      <span className="bm-kind">{paper ? PAPER_KIND[paper.kind] : new URL(href).hostname.replace(/^www\./, "")}</span>
      <span className="bm-id">{paper?.id ?? href}</span>
      <span className="bm-acts">
        {paper && info && (
          <button
            type="button"
            title={tr("引用をコピー", "Copy citation")}
            aria-label={copied ? tr("コピーしました", "Copied") : tr("引用をコピー", "Copy citation")}
            onClick={() => void copyCitation(paper, info).then(setCopied)}
          >
            <Icon name={copied ? "check" : "copy"} />
          </button>
        )}
        <button
          type="button"
          title={tr("外部で開く", "Open in browser")}
          aria-label={tr("外部で開く", "Open in browser")}
          onClick={() => openOutside(paper?.url ?? href)}
        >
          <Icon name="external" />
        </button>
      </span>
    </>
  );
}

let made = 0;
/** Cards in places that React does not draw: the text being written, and the document of a frame. */
export function bookmarks() {
  const shown = store<{ id: number; href: string; host: HTMLElement }[]>();
  let all: { id: number; href: string; host: HTMLElement }[] = [];
  // the editor asks while React is drawing it
  const tell = () => queueMicrotask(() => shown.set(all));
  return {
    /** The place for the card of `href`, to be put at the end of its paragraph. */
    add(href: string, doc = document): HTMLElement {
      const host = doc.createElement("span");
      host.className = "bm";
      host.contentEditable = "false";
      all = [...all, { id: made++, href, host }];
      tell();
      return host;
    },
    drop(host: Node) {
      all = all.filter((c) => c.host !== host);
      tell();
    },
    /** All of them go, and their paragraphs are lines of text again. */
    clear() {
      for (const { host } of all) {
        host.parentElement?.classList.remove("bookmark", "bare");
        host.remove();
      }
      all = [];
      tell();
    },
    Cards: () => shown.use()?.map(({ id, href, host }) => createPortal(<Bookmark href={href} />, host, String(id))),
  };
}
