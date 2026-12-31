import { Suspense, lazy, useEffect, useState, type ReactNode } from "react";
import type { AssetRef } from "@elabox/protocol";
import { useNoteHtml } from "./EntryPane.tsx";
import { CSV_RE, IMAGE_RE, OFFICE_RE, PDF_RE, TEXT_RE, dirName, structureFormat } from "./files.ts";
import { HtmlBody, type OpenLink } from "./HtmlBody.tsx";
import type { FileTarget } from "./library.ts";
import { dismissPeek } from "./PeekCard.tsx";
import {
  AssetImage,
  CsvGrid,
  Loading,
  WithHead,
  closePreview,
  openPreview,
  touches,
  usePreviewed,
  type Head,
} from "./Previews.tsx";

const Molecule = lazy(() => import("./Molecule.tsx").then((m) => ({ default: m.Molecule })));
const Office = lazy(() => import("./Office.tsx").then((m) => ({ default: m.Office })));
const Pdf = lazy(() => import("./Pdf.tsx").then((m) => ({ default: m.Pdf })));
import { downloadAsset, onServerEvent } from "./rpc.ts";
import { copyPath, fileIcon } from "./Sections.tsx";
import { Empty, Icon, IconButton, Sheet, toast, useAccess } from "./ui.tsx";
import { tr } from "./i18n.ts";

export const canPreviewFile = (name: string) =>
  IMAGE_RE.test(name) ||
  structureFormat(name) !== null ||
  PDF_RE.test(name) ||
  OFFICE_RE.test(name) ||
  CSV_RE.test(name) ||
  TEXT_RE.test(name);

/** Markdown of a research folder as it reads, or as it is written. */
function Markdown({ text, more, of, name, onOpen }: Head & { of: AssetRef; name: string; onOpen: OpenLink }) {
  const [source, setSource] = useState(false);
  // what lies beside a file of an entry is not known: nothing of the notes is taken for it
  const { html } = useNoteHtml(text, "path" in of ? of.path : `../${name}`);
  return (
    <>
      <div className="view-tools">
        <button type="button" className="tb" aria-pressed={source} onClick={() => setSource(!source)}>
          Source
        </button>
        {more && <span className="faint">{tr("先頭のみ", "Beginning only")}</span>}
      </div>
      {source ? <pre className="source">{text}</pre> : <HtmlBody html={html} title={name} onOpen={onOpen} />}
    </>
  );
}

/** What is in a file, whichever place it is in. `large`: it has the window to itself. */
export function FileView({
  of,
  name,
  image = false,
  large = false,
  onOpen,
}: {
  of: AssetRef;
  name: string;
  image?: boolean;
  large?: boolean;
  onOpen: OpenLink;
}) {
  const key = JSON.stringify(of);
  if (image || IMAGE_RE.test(name)) return <AssetImage key={key} of={of} className="preview-image" alt={name} />;
  if (structureFormat(name))
    return (
      <Suspense fallback={<Loading />}>
        <Molecule key={key} of={of} name={name} large={large} />
      </Suspense>
    );
  if (PDF_RE.test(name))
    return (
      <Suspense fallback={<Loading />}>
        <Pdf key={key} of={of} name={name} />
      </Suspense>
    );
  if (OFFICE_RE.test(name))
    return (
      <Suspense fallback={<Loading />}>
        <Office key={key} of={of} name={name} large={large} />
      </Suspense>
    );
  if (CSV_RE.test(name))
    return (
      <WithHead key={key} of={of}>
        {(head) => <CsvGrid {...head} name={name} />}
      </WithHead>
    );
  if (/\.md$/i.test(name))
    return (
      <WithHead key={key} of={of}>
        {(head) => <Markdown {...head} of={of} name={name} onOpen={onOpen} />}
      </WithHead>
    );
  if (TEXT_RE.test(name))
    return (
      <WithHead key={key} of={of}>
        {({ text, more }) => (
          <pre className="source">
            {text}
            {more && "…"}
          </pre>
        )}
      </WithHead>
    );
  return (
    <Empty icon="page">{tr("この種類のファイルはプレビューできません。", "No preview for this kind of file.")}</Empty>
  );
}

const download = ({ file, name }: FileTarget) => void downloadAsset(file, name).catch((e: Error) => toast(e.message));

/** A file in the reference sheet. */
export function FilePane({
  target,
  lead,
  tail,
  onOpen,
}: {
  target: FileTarget;
  lead: ReactNode;
  tail: ReactNode;
  onOpen: OpenLink;
}) {
  const host = useAccess() === "host";
  const { file, name } = target;
  const path = "path" in file ? file.path : null;
  return (
    <>
      <div className="bar">
        {lead}
        <span className="id" title={path ?? name}>
          <Icon name={fileIcon(name)} />
          <b className="el">{name}</b>
        </span>
        <span className="sp" />
        <IconButton icon="expand" label={tr("大きく表示", "Enlarge")} onClick={() => openPreview(file, name)} />
        {host && path !== null && (
          <IconButton
            icon="copy"
            label={tr("ファイルのパスをコピー", "Copy file path")}
            onClick={() => void copyPath(path)}
          />
        )}
        <IconButton icon="download" label={tr("ダウンロード", "Download")} onClick={() => download(target)} />
        {tail}
      </div>
      <div className="scroll file">
        <FileView of={file} name={name} image={target.image} onOpen={onOpen} />
      </div>
    </>
  );
}

export function PreviewHost({ onOpen }: { onOpen: OpenLink }) {
  const shown = usePreviewed();
  useEffect(() => {
    if (!shown) return;
    dismissPeek();
    if (!("src" in shown) || !shown.of) return;
    const watch = touches(shown.of);
    return onServerEvent((e) => {
      if (e.type === "resync" || watch(e)) closePreview();
    });
  }, [shown]);
  if (shown === null) return null;
  const { name } = shown;
  const path = "file" in shown && "path" in shown.file ? shown.file.path : null;
  return (
    <Sheet className="preview" label={name} onClose={closePreview}>
      <header>
        <h2 className="el" title={path ?? name}>
          {name}
        </h2>
        <span className="sp" />
        {"file" in shown && (
          <button type="button" className="tb" onClick={() => download(shown)}>
            <Icon name="download" />
            {tr("ダウンロード", "Download")}
          </button>
        )}
        <IconButton icon="x" label={tr("閉じる", "Close")} onClick={closePreview} />
      </header>
      <div className="body">
        {"file" in shown ? (
          <FileView
            of={shown.file}
            name={name}
            image={shown.image}
            large
            onOpen={(to) => {
              closePreview();
              onOpen(to);
            }}
          />
        ) : (
          <img className="preview-image" src={shown.src} alt={name} />
        )}
        {path !== null && <p className="m small">{dirName(path)}</p>}
      </div>
    </Sheet>
  );
}
