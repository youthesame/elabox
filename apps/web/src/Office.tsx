import { useEffect, useRef, useState } from "react";
import type { AssetRef, OfficeSheet, OfficeView } from "@elabox/protocol";
import { useNear } from "./near.ts";
import { Grid, InsertPage, Loading, Unreadable, openPicture, touches } from "./Previews.tsx";
import { bytesOf, rpc } from "./rpc.ts";
import { useRefresh } from "./ui.tsx";
import { dot, plural, tr, trUnit } from "./i18n.ts";

const LETTERS = 26;
/** 0 → A, 26 → AA. */
const letters = (n: number): string =>
  (n >= LETTERS ? letters(Math.floor(n / LETTERS) - 1) : "") + String.fromCharCode(65 + (n % LETTERS));

function Workbook({ sheets }: { sheets: OfficeSheet[] }) {
  const [at, setAt] = useState(0);
  const sheet = sheets[at] ?? sheets[0];
  if (!sheet) return <p className="faint">{tr("表示できるシートがありません。", "No sheet to show.")}</p>;
  const { rows, more, uncalculated } = sheet;
  const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
  const note = [
    more
      ? tr(
          `先頭 ${rows.length} 行、${width} 列まで`,
          `First ${plural(rows.length, "row")} and ${plural(width, "column")}`,
        )
      : tr(`${rows.length} 行`, `${plural(rows.length, "row")}`),
    uncalculated > 0 &&
      tr(
        `未計算の数式 ${uncalculated} 件は式のまま表示しています`,
        `${plural(uncalculated, "formula")} without a result, shown as written`,
      ),
  ].filter(Boolean);
  return (
    <>
      {sheets.length > 1 && (
        <div className="tabs" role="tablist" aria-label={tr("シート", "Sheets")}>
          {sheets.map((s, i) => (
            <button key={i} type="button" role="tab" aria-selected={s === sheet} onClick={() => setAt(i)}>
              {s.name}
            </button>
          ))}
        </div>
      )}
      {rows.length > 0 ? (
        <Grid head={Array.from({ length: width }, (_, i) => letters(i))} rows={rows} note={note.join(dot())} />
      ) : (
        <p className="faint">
          {more
            ? tr(
                "表示範囲の先頭行・先頭列の外にデータがあります。",
                "The data lies outside the first rows and columns shown here.",
              )
            : tr("空のシートです。", "The sheet is empty.")}
        </p>
      )}
    </>
  );
}

interface Paged {
  of: AssetRef;
  name: string;
  /** Counts the readings of the file: a page drawn from an older one is drawn again. */
  rev: number;
  view: Extract<OfficeView, { kind: "pages" }>;
  /** It has the window to itself: its pages are as large as they get. */
  large: boolean;
}

/** One slide or page, drawn by the host when it comes near. */
function Page({ of, name, rev, view: { unit, ratio, version }, large, n }: Paged & { n: number }) {
  const el = useRef<HTMLDivElement>(null);
  const near = useNear(el);
  const [shown, setShown] = useState<{ rev: number; src: string | null; ratio: number }>({ rev: 0, src: null, ratio });
  useEffect(() => {
    if (!near || shown.rev === rev) return;
    let live = true;
    rpc("asset.office", { ...of, page: n, ...(version && { version }) }).then(
      (v) => {
        if (live && v.kind === "page")
          setShown({ rev, src: `data:${v.type};base64,${v.base64}`, ratio: v.height / v.width });
      },
      () => live && setShown({ rev, src: null, ratio }),
    );
    return () => {
      live = false;
    };
  }, [near, rev, shown.rev, version]);
  const slide = unit === "slide";
  const label = tr(slide ? `スライド ${n}` : `${n} ページ`, `${trUnit(unit)} ${n}`);
  const fresh = shown.rev === rev;
  const src = fresh ? shown.src : null;
  const pageRatio = fresh ? shown.ratio : ratio;
  const picture = src && <img src={src} alt={label} />;
  return (
    <div ref={el} className="pdf-page" style={{ aspectRatio: `1 / ${pageRatio}` }} aria-label={label} role="group">
      {picture && !large ? (
        <button
          type="button"
          aria-label={tr(`${label} を大きく表示`, `Enlarge ${label}`)}
          onClick={() => openPicture(src, `${name} — ${n}`, of)}
        >
          {picture}
        </button>
      ) : (
        picture
      )}
      {src && (
        <InsertPage
          of={of}
          name={name}
          n={n}
          label={slide ? `${label} ` : label}
          draw={async () => bytesOf(src.slice(src.indexOf(",") + 1)) as Uint8Array<ArrayBuffer>}
        />
      )}
      {fresh && !src && <p className="m">{tr(`${label} は表示できません`, `Cannot show ${label}`)}</p>}
    </div>
  );
}

/** A Word, Excel or PowerPoint file as the host reads it. */
export function Office({ of, name, large }: { of: AssetRef; name: string; large: boolean }) {
  const rev = useRef(0);
  const [read, , error] = useRefresh<{ rev: number; view: OfficeView }>(
    async () => ({ rev: ++rev.current, view: await rpc("asset.office", of) }),
    [JSON.stringify(of)],
    touches(of),
  );
  if (error !== null) return <Unreadable>{error}</Unreadable>;
  if (read === null) return <Loading />;
  const { view } = read;
  if (view.kind === "xlsx") return <Workbook sheets={view.sheets} />;
  if (view.kind !== "pages") return null;
  return (
    <div className="pdf">
      <div className="view-tools">
        <span className="faint num">
          {view.count} {trUnit(view.unit, view.count).toLowerCase()}
        </span>
      </div>
      {Array.from({ length: view.count }, (_, i) => (
        <Page key={i} of={of} name={name} rev={read.rev} view={view} large={large} n={i + 1} />
      ))}
    </div>
  );
}
