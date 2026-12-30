import { createYrsSession } from "@betteroffice/docx-native/yrs";
import { initWasm, openPresentation } from "@betteroffice/pptx-native";
import type { DrawBody, DrawRequest } from "./officePages.ts";

/** Wide enough for a slide that fills a sharp screen. */
const SLIDE_WIDTH = 1600;
/** Twice 96 dpi: an A4 page is 1588 pixels wide. */
const PAGE_SCALE = 2;
const EMU_PER_PIXEL = 9525;
/** The files kept open, so that the next page of one is drawn without reading it again. */
const MAX_OPEN = 3;
/** Above this, only the file in use stays open. */
const MAX_MEMORY = 1024 * 1024 * 1024;

/** The size a PNG states in its header. */
function sizeOf(png: Uint8Array) {
  const head = new DataView(png.buffer, png.byteOffset);
  return { width: head.getUint32(16), height: head.getUint32(20) };
}

interface Doc {
  count: number;
  /** Height over width of the first page. */
  ratio: number;
  /** Page `n`, from 1 on, as PNG. */
  draw: (n: number) => Promise<Uint8Array>;
  close: () => void;
}
const docs = new Map<string, Doc>();

async function openSlides(bytes: Uint8Array): Promise<Doc> {
  await initWasm();
  const deck = openPresentation(bytes);
  const { slides, widthEmu, heightEmu } = deck.snapshot();
  const scale = SLIDE_WIDTH / (widthEmu / EMU_PER_PIXEL);
  return {
    count: slides.length,
    ratio: heightEmu / widthEmu,
    draw: (n) => deck.renderPng({ slide: n - 1 }, { scale }),
    close: () => deck.dispose(),
  };
}

async function openWord(bytes: Uint8Array): Promise<Doc> {
  const session = await createYrsSession();
  try {
    session.seedFromDocx(bytes);
    // the library tells how many pages it draws only when asked for one there is not
    const said = await session.renderPng({ page: Number.MAX_SAFE_INTEGER }).then(
      () => "",
      (e: Error) => e.message,
    );
    const count = /out of range for (\d+) page/.exec(said)?.[1];
    if (count === undefined) throw new Error(said || "no page count");
    const { width, height } = sizeOf(await session.renderPng({ page: 0 }));
    return {
      count: Number(count),
      ratio: height / width,
      draw: (n) => session.renderPng({ page: n - 1 }, { scale: PAGE_SCALE }),
      close: () => session.destroy(),
    };
  } catch (e) {
    session.destroy();
    throw e;
  }
}

/** Drops the files used longest ago; `docs` is in order of use. */
function tidy() {
  for (const [key, doc] of docs) {
    if (docs.size <= MAX_OPEN && (docs.size <= 1 || process.memoryUsage.rss() < MAX_MEMORY)) return;
    docs.delete(key);
    doc.close();
  }
}

async function answer({ key, page, file }: DrawRequest): Promise<DrawBody> {
  const doc = docs.get(key) ?? (file && (await (file.ext === ".pptx" ? openSlides : openWord)(file.bytes)));
  if (!doc) return { kind: "unknown" };
  docs.delete(key);
  docs.set(key, doc);
  tidy();
  if (page === undefined) return { kind: "pages", count: doc.count, ratio: doc.ratio };
  if (page > doc.count) return { kind: "none" };
  const png = await doc.draw(page);
  return { kind: "page", png, ...sizeOf(png) };
}

let chain: Promise<void> = Promise.resolve();
process.on("message", (m: DrawRequest) => {
  chain = chain.then(() =>
    answer(m)
      .catch((e: unknown): DrawBody => ({ kind: "failed", why: String(e) }))
      .then((r) => void process.send?.({ ...r, id: m.id })),
  );
});
process.on("disconnect", () => process.exit());
