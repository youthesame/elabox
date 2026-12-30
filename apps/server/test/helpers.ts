import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { FakeElabServer } from "@elabox/testkit";
import { createApp, type App } from "../src/app.ts";
import type { Net } from "../src/transport.ts";

export const OWNER_KEY = "elabox-contract-owner-key";
export const nodeNet: Net = {
  transport: (url, init) => fetch(url, init),
  webSocket: (url, protocols) => new WebSocket(url, protocols),
};

export function tempWorkspace(files: Record<string, string | Uint8Array> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "elabox-ws-"));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  return root;
}

export async function setup(
  files: Record<string, string | Uint8Array> = {},
  researchRoot: string | null = null,
): Promise<{ fake: FakeElabServer; app: App; root: string }> {
  const fake = new FakeElabServer();
  await fake.start();
  const root = tempWorkspace(files);
  const app = await createApp({ notesDir: root, researchRoot, baseUrl: fake.url, apiKey: OWNER_KEY, ...nodeNet });
  return { fake, app, root };
}

/** Wait until the Outbox queue of a note's binding is drained. */
export async function settle(app: App, path: string) {
  const b = app.binding(path)!;
  await app.outbox.dispatch(b.id, "tick");
}

export const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("figure-bytes"),
]);

/** The `approvalId` of the job on a note, as `publish.resolve` wants it. */
export function jobOf(app: App, path: string): string | null {
  const job = app.binding(path)?.kernel.job;
  return job ? app.state.approvalById(job.approval.approvalId).key : null;
}

/** A ZIP of `files`; `claim` rewrites the unpacked size its index states. */
export function zipOf(files: Record<string, string | Uint8Array>, claim = (_name: string, size: number) => size) {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [name, data] of Object.entries(files)) {
    const raw = Buffer.from(data as string);
    const packed = deflateRawSync(raw);
    const about = Buffer.alloc(26);
    about.writeUInt16LE(20, 0);
    about.writeUInt16LE(0x0800, 2); // names in UTF-8
    about.writeUInt16LE(8, 4);
    about.writeUInt32LE(crc32(raw), 10);
    about.writeUInt32LE(packed.length, 14);
    about.writeUInt32LE(claim(name, raw.length), 18);
    about.writeUInt16LE(Buffer.byteLength(name), 22);
    local.push(Buffer.from("PK\x03\x04"), about, Buffer.from(name), packed);
    const where = Buffer.alloc(14);
    where.writeUInt32LE(at, 10);
    central.push(Buffer.from("PK\x01\x02\x14\x00"), about, where, Buffer.from(name));
    at += 30 + Buffer.byteLength(name) + packed.length;
  }
  const index = Buffer.concat(central);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(Object.keys(files).length, 4);
  end.writeUInt16LE(Object.keys(files).length, 6);
  end.writeUInt32LE(index.length, 8);
  end.writeUInt32LE(at, 12);
  return Buffer.concat([...local, index, Buffer.from("PK\x05\x06"), end]);
}

const RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const W = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${RELS}"`;
const X = `xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${RELS}"`;
const P = `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${RELS}"`;
export const relsOf = (...list: [id: string, type: string, target: string][]) =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="${RELS}/${type}" Target="${target}"/>`)
    .join("")}</Relationships>`;

const wp = (text: string, props = "") => `<w:p>${props}<w:r><w:t>${text}</w:t></w:r></w:p>`;
export const docxOf = (body = "") =>
  zipOf({
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/></Types>`,
    "_rels/.rels": relsOf(["r1", "officeDocument", "word/document.xml"]),
    "word/document.xml": `<w:document ${W}><w:body>${
      wp("合成手順", '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>') +
      "<w:p><w:r><w:t>ここは</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>太字</w:t></w:r></w:p>" +
      `<w:tbl><w:tr><w:tc>${wp("温度")}</w:tc><w:tc>${wp("298 K")}</w:tc></w:tr></w:tbl>` +
      body
    }</w:body></w:document>`,
    "word/styles.xml": `<w:styles ${W}><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`,
  });

export const xlsxOf = (over: Record<string, string> = {}) =>
  zipOf({
    "xl/workbook.xml": `<workbook ${X}><sheets><sheet name="測定" sheetId="1" r:id="r1"/><sheet name="隠し" sheetId="2" state="hidden" r:id="r2"/><sheet name="二枚目" sheetId="3" r:id="r2"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relsOf(
      ["r1", "worksheet", "worksheets/sheet1.xml"],
      ["r2", "worksheet", "/xl/worksheets/sheet2.xml"],
      ["r3", "sharedStrings", "sharedStrings.xml"],
      ["r4", "styles", "styles.xml"],
    ),
    "xl/sharedStrings.xml": `<sst ${X}><si><t>日付</t><rPh sb="0" eb="2"><t>ヒヅケ</t></rPh></si><si><r><t>温</t></r><r><t>度</t></r></si></sst>`,
    "xl/styles.xml": `<styleSheet ${X}><numFmts><numFmt numFmtId="164" formatCode="yyyy&quot;年&quot;m&quot;月&quot;d&quot;日&quot; h:mm"/></numFmts><cellStyleXfs><xf numFmtId="0"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>`,
    "xl/worksheets/sheet1.xml": `<worksheet ${X}><dimension ref="A1:C4"/><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
      <row r="2"><c r="A2" s="1"><v>46364</v></c><c r="B2"><v>298.15000000000003</v></c></row>
      <row r="4"><c r="A4" s="2"><v>46364.5</v></c><c r="C4"><f>B2*2</f></c><c r="D4" t="b"><v>1</v></c></row>
    </sheetData></worksheet>`,
    "xl/worksheets/sheet2.xml": `<worksheet ${X}><sheetData><row><c t="inlineStr"><is><t>x</t></is></c></row></sheetData></worksheet>`,
    ...over,
  });

const sp = (type: string, ...lines: string[]) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="${type}"/><p:cNvSpPr/><p:nvPr><p:ph type="${type}"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="600000" y="${type === "body" ? 2400000 : 600000}"/><a:ext cx="9000000" cy="1500000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/>${lines
    .map((l) => `<a:p><a:r><a:t>${l}</a:t></a:r></a:p>`)
    .join("")}</p:txBody></p:sp>`;
const PML = "application/vnd.openxmlformats-officedocument.presentationml";
const DOT = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
export const pptxOf = (title = "はじめの題", picture: Buffer = DOT) =>
  zipOf({
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/ppt/presentation.xml" ContentType="${PML}.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="${PML}.slide+xml"/><Override PartName="/ppt/slides/slide2.xml" ContentType="${PML}.slide+xml"/></Types>`,
    "_rels/.rels": relsOf(["r1", "officeDocument", "ppt/presentation.xml"]),
    "ppt/presentation.xml": `<p:presentation ${P}><p:sldIdLst><p:sldId id="257" r:id="r2"/><p:sldId id="256" r:id="r1"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": relsOf(
      ["r1", "slide", "slides/slide1.xml"],
      ["r2", "slide", "slides/slide2.xml"],
    ),
    "ppt/slides/slide1.xml": `<p:sld ${P} show="0"><p:cSld><p:spTree>${sp("title", "あとの題")}${sp("sldNum", "2")}</p:spTree></p:cSld></p:sld>`,
    "ppt/slides/slide2.xml": `<p:sld ${P}><p:cSld><p:spTree>${sp("ctrTitle", title)}${sp("body", "一行目", "二行目")}<p:pic><p:nvPicPr><p:cNvPr id="9" name="p"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="r1"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="600000" y="4500000"/><a:ext cx="900000" cy="900000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr></p:pic></p:spTree></p:cSld></p:sld>`,
    "ppt/slides/_rels/slide2.xml.rels": relsOf(
      ["r1", "image", "../media/image1.png"],
      ["r2", "notesSlide", "../notesSlides/notesSlide1.xml"],
    ),
    "ppt/notesSlides/notesSlide1.xml": `<p:notes ${P}><p:cSld><p:spTree>${sp("body", "ここで話す")}${sp("sldNum", "1")}</p:spTree></p:cSld></p:notes>`,
    "ppt/media/image1.png": picture,
  });
