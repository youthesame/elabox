import workerSrc from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import type { PDFDocumentLoadingTask } from "pdfjs-dist";
import type { AssetRef } from "@elabox/protocol";
import { bytesOf, readRange } from "./rpc.ts";

const lib = () => import("pdfjs-dist/legacy/build/pdf.min.mjs");
export type PdfLib = Awaited<ReturnType<typeof lib>>;

/** Fonts and encodings come from the app itself, and only when a document asks for one. */
class AppData {
  async fetch({ filename }: { filename: string }): Promise<Uint8Array> {
    const { DATA } = await import("./pdfData.ts");
    const url = DATA.get(filename);
    if (url === undefined) throw new Error(`no ${filename}`);
    return bytesOf(url.slice(url.indexOf(",") + 1));
  }
}

export async function openPdf(
  of: AssetRef,
  version: string,
  size: number,
  onError: (e: Error) => void,
): Promise<{ lib: PdfLib; task: PDFDocumentLoadingTask }> {
  const pdfjs = await lib();
  pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;
  let aborted = false;
  let task: PDFDocumentLoadingTask | undefined;
  class Ranges extends pdfjs.PDFDataRangeTransport {
    override abort() {
      aborted = true;
      super.abort();
    }
    override requestDataRange(begin: number, end: number) {
      readRange(of, version, begin, end)
        .then((bytes) => {
          if (!aborted) this.onDataRange(begin, bytes);
        })
        .catch((e: unknown) => {
          if (aborted) return;
          aborted = true;
          void task?.destroy();
          onError(e instanceof Error ? e : new Error(String(e)));
        });
    }
  }
  task = pdfjs.getDocument({
    range: new Ranges(size, null),
    disableAutoFetch: true,
    disableStream: true,
    useWorkerFetch: false,
    BinaryDataFactory: AppData,
    // names only: `AppData` looks the file up
    cMapUrl: "cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "fonts/",
    wasmUrl: "wasm/",
  });
  return { lib: pdfjs, task };
}
