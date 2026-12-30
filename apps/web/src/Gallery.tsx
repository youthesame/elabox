import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import type { Card } from "@elabox/protocol";
import { useCards } from "./cards.ts";
import { idOf, shortDate, type RecordRef } from "./library.ts";
import { Hit, RowTitle, Signs, StatusDot, attention, rowClass, type RowProps } from "./rows.tsx";
import { Facts } from "./PeekCard.tsx";
import { AssetImage } from "./Previews.tsx";
import { MAX_THUMB } from "./rpc.ts";
import { isEnter } from "./ui.tsx";

const TAGS = 2;

/** `children` once the place for them comes into view. */
function Seen({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (seen) return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setSeen(true), {
      rootMargin: "200px",
    });
    io.observe(ref.current!);
    return () => io.disconnect();
  }, [seen]);
  return (
    <div ref={ref} className="face">
      {seen && children}
    </div>
  );
}

/** The figure of a record, or else what it says. */
function Face({ card }: { card: Card | null | undefined }) {
  if (!card) return <div className="face" />;
  const words = card.excerpt ? <p>{card.excerpt}</p> : <Facts facts={card.facts} />;
  if (!card.image) return <div className="face">{words}</div>;
  return (
    <Seen>
      <AssetImage of={card.image} max={MAX_THUMB} fallback={words} />
    </Seen>
  );
}

type TileProps = RowProps & {
  card: Card | null | undefined;
  onTileClick: (t: RecordRef, e: ReactMouseEvent) => void;
  onEnter: (t: RecordRef) => void;
};
function Tile({ card, onTileClick, onEnter, ...p }: TileProps) {
  const { item, q, snippet } = p;
  const more = item.tags.length - TAGS;
  return (
    <div
      className={`${rowClass(p)} tile`}
      tabIndex={-1} // a click gives it the keyboard
      onClick={(e) => onTileClick(item.target, e)}
      onKeyDown={(e) => {
        if (!isEnter(e)) return;
        e.preventDefault();
        onEnter(item.target);
      }}
    >
      <Face card={card} />
      <span className="h">
        {item.statusTitle && <StatusDot item={item} />}
        <RowTitle {...p} />
        <Signs item={item} />
      </span>
      <span className="s num">
        {[idOf(item), attention(item), item.category, item.author, shortDate(item.date)].filter(Boolean).map((f, i) => (
          <span key={i} className="el">
            <Hit text={String(f)} q={q} />
          </span>
        ))}
      </span>
      {(item.tags.length > 0 || card?.steps) && (
        <span className="s num">
          {item.tags.slice(0, TAGS).map((t) => (
            <span key={t} className="el">
              <Hit text={`#${t}`} q={q} />
            </span>
          ))}
          {more > 0 && <span>+{more}</span>}
          <span className="sp" />
          {card?.steps && (
            <span>
              {card.steps.done}/{card.steps.total}
            </span>
          )}
        </span>
      )}
      {snippet && (
        <span className="s el">
          <Hit text={snippet} q={q} />
        </span>
      )}
    </div>
  );
}

/** The overview as pictures. */
export function Gallery({
  groups,
  scroller,
  onEnter,
}: {
  groups: { label: string; rows: (RowProps & { key: string })[] }[];
  scroller: RefObject<HTMLElement | null>;
  onEnter: (t: RecordRef) => void;
}) {
  const all = groups.flatMap((g) => g.rows);
  const card = useCards(all.map((r) => r.item.target));
  const picked = useRef<{ target: RecordRef; at: number; x: number; y: number } | null>(null);
  const enterRef = useRef(onEnter);
  enterRef.current = onEnter;
  const selected = all.find((r) => r.selected)?.key;
  // Opening the preview halves the gallery width and can place the reference pane directly under the pointer before click 2 of a double-click arrives.
  useEffect(() => {
    const capture = (e: MouseEvent) => {
      const p = picked.current;
      if (e.detail > 1 && p && performance.now() - p.at < 550 && Math.hypot(e.clientX - p.x, e.clientY - p.y) <= 12) {
        e.stopPropagation();
        e.preventDefault();
        picked.current = null;
        enterRef.current(p.target);
      } else if (e.detail <= 1) {
        picked.current = null;
      }
    };
    window.addEventListener("click", capture, true);
    return () => window.removeEventListener("click", capture, true);
  }, []);
  // the sheet that opens beside takes half the width: the card looked at stays in view while the columns close up
  useEffect(() => {
    const el = scroller.current;
    if (!selected || !el) return;
    const keep = () => el.querySelector(".tile.sel")?.scrollIntoView?.({ block: "nearest" });
    keep();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(keep);
    ro.observe(el);
    return () => ro.disconnect();
  }, [selected, scroller]);
  return (
    <div className="gallery">
      {groups.map(
        ({ label, rows }) =>
          rows.length > 0 && (
            <section key={label}>
              {label && <h3>{label}</h3>}
              <div className="tiles">
                {rows.map(({ key, ...p }) => (
                  <Tile
                    key={key}
                    {...p}
                    card={card(p.item.target)}
                    onTileClick={(t, e) => {
                      picked.current = { target: t, at: performance.now(), x: e.clientX, y: e.clientY };
                      p.onPick(t);
                    }}
                    onEnter={onEnter}
                  />
                ))}
              </div>
            </section>
          ),
      )}
    </div>
  );
}
