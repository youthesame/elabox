import { crc32, inflateRawSync } from "node:zlib";

const MAX_ENTRIES = 10_000;
/** What all XML of a file may unpack to: text is read whole. */
export const MAX_XML = 16 * 1024 * 1024;
const MAX_ENTRY = 64 * 1024 * 1024;
const MAX_TOTAL = 512 * 1024 * 1024;

const IS_XML = /\.(xml|rels|svg)$/i;
const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

interface Entry {
  rawName: string;
  method: number;
  crc: number;
  packed: number;
  size: number;
  at: number;
}
export interface Zip {
  has: (name: string) => boolean;
  /** An XML part as text. */
  xml: (name: string) => string;
  /** Unpacks every part once: throws where any part is damaged, larger than it said, or defines XML entities. */
  checkAll: () => void;
}

const broken = () => new Error("ファイルが壊れているため、中身を読み取れません");
const tooBig = () => new Error("展開後のサイズが大きすぎるため、プレビューできません");

/**
 * The index of an Office file. Everything it says it unpacks to is added up before a byte is unpacked, and an entry
 * that turns out to be larger or shorter than it said is rejected: a zip bomb costs nothing either way.
 */
export function openZip(file: Buffer): Zip {
  if (file.length < 22) throw broken();
  if (file.readUInt32BE(0) === 0xd0cf11e0) throw new Error("パスワード付きか古い形式のため、プレビューできません");
  let end = file.length - 22;
  const last = Math.max(0, end - 0xffff);
  while (end >= last && file.readUInt32LE(end) !== EOCD) end--;
  if (end < last || end < 0) throw broken();
  const count = file.readUInt16LE(end + 10);
  if (count > MAX_ENTRIES) throw tooBig(); // 0xffff: ZIP64, which no Office file of a previewable size needs
  const entries = new Map<string, Entry>();
  let at = file.readUInt32LE(end + 16);
  let total = 0;
  let xml = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || file.readUInt32LE(at) !== CENTRAL) throw broken();
    if (file.readUInt16LE(at + 8) & 1) throw new Error("パスワード付きのため、プレビューできません");
    const nameEnd = at + 46 + file.readUInt16LE(at + 28);
    if (nameEnd > end) throw broken();
    const rawName = file.toString("utf8", at + 46, nameEnd);
    const name = rawName.replace(/^\//, "");
    if (!name || name.includes("\0") || name.split("/").includes("..") || entries.has(name)) throw broken();
    const size = file.readUInt32LE(at + 24);
    total += size;
    if (IS_XML.test(name)) xml += size;
    if (size > MAX_ENTRY || total > MAX_TOTAL || xml > MAX_XML) throw tooBig();
    entries.set(name, {
      rawName,
      method: file.readUInt16LE(at + 10),
      crc: file.readUInt32LE(at + 16),
      packed: file.readUInt32LE(at + 20),
      size,
      at: file.readUInt32LE(at + 42),
    });
    at = nameEnd + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
  }
  const bytes = (name: string): Buffer => {
    const e = entries.get(name);
    if (!e || e.at + 30 > end || file.readUInt32LE(e.at) !== LOCAL) throw broken();
    const localFlags = file.readUInt16LE(e.at + 6);
    if (localFlags & 1) throw new Error("パスワード付きのため、プレビューできません");
    if (file.readUInt16LE(e.at + 8) !== e.method) throw broken();
    if (
      !(localFlags & 8) &&
      (file.readUInt32LE(e.at + 14) !== e.crc ||
        file.readUInt32LE(e.at + 18) !== e.packed ||
        file.readUInt32LE(e.at + 22) !== e.size)
    )
      throw broken();
    const nameLen = file.readUInt16LE(e.at + 26);
    const from = e.at + 30 + nameLen + file.readUInt16LE(e.at + 28);
    if (from + e.packed > end || file.toString("utf8", e.at + 30, e.at + 30 + nameLen) !== e.rawName) throw broken();
    const packed = file.subarray(from, from + e.packed);
    let out: Buffer;
    if (e.method === 0) {
      if (e.packed !== e.size || packed.length !== e.size) throw broken();
      out = packed;
    } else if (e.method === 8) {
      if (packed.length !== e.packed) throw broken();
      try {
        out = inflateRawSync(packed, { maxOutputLength: Math.max(1, e.size) });
      } catch {
        throw broken();
      }
      if (out.length !== e.size) throw broken();
    } else throw broken();
    if (crc32(out) >>> 0 !== e.crc) throw broken();
    return out;
  };
  const text = (name: string) => {
    const b = bytes(name);
    const bom16 = b.length >= 2 && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff));
    const le16 = (bom16 && b[0] === 0xff) || (!bom16 && b.length >= 2 && b[0] === 0x3c && b[1] === 0x00);
    const be16 = (bom16 && b[0] === 0xfe) || (!bom16 && b.length >= 2 && b[0] === 0x00 && b[1] === 0x3c);
    if ((le16 || be16) && b.length % 2 !== 0) throw broken();
    let s: string;
    try {
      s = new TextDecoder(le16 ? "utf-16le" : be16 ? "utf-16be" : "utf-8", { fatal: true }).decode(b);
    } catch {
      throw broken();
    }
    if (s.includes("\0")) throw broken();
    const decl = /^<\?xml\b[^?]*?\bencoding=["']([^"']+)["']/i.exec(s.trimStart())?.[1];
    if (decl && !/^utf-(?:8|16(?:le|be)?)$/i.test(decl)) throw broken();
    if (/<!DOCTYPE|<!ENTITY/i.test(s)) throw broken();
    return s;
  };
  return {
    has: (name) => entries.has(name),
    xml: text,
    checkAll: () => {
      for (const name of entries.keys()) {
        if (IS_XML.test(name)) text(name);
        else bytes(name);
      }
    },
  };
}
