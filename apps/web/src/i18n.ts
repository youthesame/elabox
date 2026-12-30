/// <reference types="vite/client" />
import { useSyncExternalStore } from "react";
import type { FilePeek } from "@elabox/protocol";

export type Locale = "ja" | "en";
/** The same words in both languages. A table holds these, and `tr(...words)` picks one when it is shown. */
export type Words = readonly [ja: string, en: string];

export const detectLocale = (lang?: string): Locale => (/^ja\b/i.test(lang ?? "") ? "ja" : "en");
/** The language until one is chosen. Tests read Japanese unless they say otherwise. */
export const defaultLocale = (): Locale =>
  import.meta.env.MODE === "test" ? "ja" : detectLocale(typeof navigator !== "undefined" ? navigator.language : "");

let current = defaultLocale();
const watchers = new Set<() => void>();
export const getLocale = () => current;
/** Speak `locale` from now on; `useLocaleChoice` calls this with the user's choice. */
export function setLocale(locale: Locale) {
  document.documentElement.lang = locale;
  if (locale === current) return;
  current = locale;
  watchers.forEach((w) => w());
}
/** Draws again whenever the language changes, and with it everything below that is not memoized. */
export const useLocale = () =>
  useSyncExternalStore((w) => {
    watchers.add(w);
    return () => watchers.delete(w);
  }, getLocale);

export const tr = <J, E>(ja: J, en: E): J | E => (current === "en" ? en : ja);

// ---------- counts and dates ----------

/** English only: `1 item`, `2 items`. */
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Between facts on one line. */
export const dot = () => tr("・", " · ");

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
/** `month` counts from 1; without `year` that goes without saying. */
export const monthText = (month: number, year?: number) =>
  tr(
    `${year === undefined ? "" : `${year}年`}${month}月`,
    [MONTHS[month - 1], year].filter((x) => x !== undefined).join(" "),
  );
export const dayText = (day: number, month: number, year?: number) =>
  tr(
    `${monthText(month, year)}${day}日`,
    `${MONTHS[month - 1]?.slice(0, 3)} ${day}${year === undefined ? "" : `, ${year}`}`,
  );
export function timeText(iso: string | number) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${dayText(d.getDate(), d.getMonth() + 1, d.getFullYear())} ${hhmm}`;
}

// ---------- what the host says in Japanese ----------

const KINDS: Record<string, string> = {
  結晶構造: "Crystal structure",
  分子構造: "Molecular structure",
  "MD トラジェクトリ": "MD trajectory",
  "軌道・電子密度": "Orbitals and density",
  画像: "Image",
  表: "Table",
  文書: "Document",
  "Word 文書": "Word document",
  "Excel ブック": "Excel workbook",
  スライド: "Presentation",
  ログ: "Log",
  テキスト: "Text",
  コード: "Code",
  ファイル: "File",
};
/** What kind of file it is, from `kindOf` or `FilePeek.kind`. */
export const trKind = (kind: string) => tr(kind, KINDS[kind] ?? kind);

const FACTS: Record<string, string> = {
  組成式: "Formula",
  原子数: "Atoms",
  分子数: "Molecules",
  非対称単位: "Asymmetric unit",
  空間群: "Space group",
  フレーム: "Frames",
  グリッド: "Grid",
  軌道: "Orbitals",
  シート: "Sheets",
  測定: "Rows",
  スライド: "Slides",
};
const UNITS: Record<string, (n: number) => string> = {
  原子: (n) => plural(n, "atom"),
  行: (n) => plural(n, "row"),
  個: String,
  枚: String,
};
export function trPeek(peek: FilePeek): FilePeek {
  if (current === "ja") return peek;
  // the facts of a workbook go by the names of its sheets, which are the user's own
  const named = peek.kind === "Excel ブック";
  const facts = peek.facts.map(([key, value]): [string, string] => {
    const [, n, unit = ""] = /^(\d+) (\S+)$/.exec(value) ?? [];
    return [named ? key : (FACTS[key] ?? key), UNITS[unit]?.(Number(n)) ?? value];
  });
  return { ...peek, kind: trKind(peek.kind), facts };
}

export const trUnit = (unit: "スライド" | "ページ", count = 1) =>
  tr(unit, `${unit === "スライド" ? "Slide" : "Page"}${count === 1 ? "" : "s"}`);

/** Errors are thrown in Japanese, here and on the host, and put into the language of this screen where they are shown. */
const ERRORS: Record<string, string> = {
  // the connection
  接続されていません: "Not connected",
  接続先が変わりました: "Connected to another host",
  "母艦と切断中です。再接続すると表示できます": "Disconnected from the host. This shows once reconnected",
  "母艦がこの端末を受け付けていません。同じ Tailscale アカウントの端末か、母艦の 設定 → ほかの端末 を確かめてください。":
    "The host does not accept this device. Check that both use the same Tailscale account, and Settings → Other devices on the host.",
  "この端末は母艦で解除されました。もう一度ペアリングしてください。":
    "The host has removed this device. Pair it again.",
  "この招待コードは使用済みか、期限が切れています。": "This invite code has been used or has expired.",
  "母艦がペアリングを受け付けませんでした。": "The host did not accept the pairing.",
  招待コードまたはペアリングリンクではありません: "Not an invite code or pairing link",
  招待コードをコピーできませんでした: "Could not copy the invite code",
  "端末の接続が切れました — もう一度ペアリングしてください": "The device disconnected. Pair it again",
  "確認コードのセッションが更新されました — 表示中の 6 桁をもう一度確認してください":
    "The code has changed. Check the 6 digits shown now",
  母艦の公開鍵フィンガープリントが一致しません: "The host's fingerprint does not match",
  母艦の署名を検証できません: "Cannot verify the host's signature",
  ネットワークに接続していません: "Not connected to a network",
  "既存リレー URL は https://<worker>.workers.dev/s/<key>/ の形式で指定してください":
    "Write the relay URL as https://<worker>.workers.dev/s/<key>/",
  "eLabFTW から応答がなく、反映を確かめられません。一覧を見てからやり直してください":
    "eLabFTW did not answer, so the result is unknown. Check the list before trying again",
  // notes and bookings
  "ノートを保存できないため、中止しました": "Stopped, because the note cannot be saved",
  "ノートが外部で変更されたため、中止しました": "Stopped, because the note was changed outside",
  "ノートを保存できません。題名の上の保存状態を確かめてください。":
    "Cannot save the note. Check the save status above the title.",
  "変更は届いていませんでした。もう一度送ってください": "The change did not arrive. Send it again",
  "反映の指示が届いていませんでした。もう一度送ってください。": "The update did not arrive. Send it again.",
  予約が見つかりません: "Booking not found",
  // files
  ファイルが大きすぎます: "The file is too large",
  "ファイルが大きすぎるため、プレビューできません": "Too large to preview",
  "この添付ファイルは手元に保存されていません。": "This attachment is not saved on the host.",
  "ファイルが壊れているため、中身を読み取れません": "The file is damaged and cannot be read",
  この形式はプレビューできません: "This format has no preview",
  "展開後のサイズが大きすぎるため、プレビューできません": "Too large to preview once unpacked",
  "パスワード付きか古い形式のため、プレビューできません": "No preview: the file has a password or is in an old format",
  "パスワード付きのため、プレビューできません": "No preview: the file has a password",
  "描画が途中で止まったため、プレビューできません": "No preview: drawing stopped halfway",
  そのページはありません: "There is no such page",
  描画できない内容が含まれています: "Some of the content cannot be drawn",
  "パスワード付きの PDF は表示できません。": "Cannot show a PDF with a password.",
  "PDF を読み取れません。": "Cannot read the PDF.",
  "ページを画像にできません。": "Cannot turn the page into an image.",
  // structures
  "原子が見つかりません。ファイルの内容を確認してください。": "No atoms found. Check what is in the file.",
  "原子数が多すぎるため、3D 表示できません。": "Too many atoms to show in 3D.",
  "原子数が多すぎるため、表示できません。": "Too many atoms to show.",
  "対称操作が多すぎるため、表示できません。": "Too many symmetry operations to show.",
  "原子が密集しすぎているため、結合を判定できません。": "The atoms are too close together to tell the bonds.",
  "この環境では 3D 表示を使えません。": "3D is not available here.",
  "構造を読み取れません。": "Cannot read the structure.",
  "cube ファイルとして読み取れません。": "Cannot read this as a cube file.",
  "cube ファイルのグリッドが大きすぎるため、表示できません。": "The grid of the cube file is too large to show.",
  "cube ファイルの値が途中で終わっています。": "The values of the cube file end halfway.",
};
const SAYING: [RegExp, (...m: string[]) => string][] = [
  [/^母艦が接続を拒否しました: ([\s\S]*)$/, (why) => `The host refused the connection: ${why}`],
  [/^([\s\S]*) は 100 MB を超えているため取り込めません$/, (name) => `${name} is over 100 MB and cannot be added`],
  [/^すでに #(\d+) に紐づいています$/, (id) => `Already linked to #${id}`],
  [/^ポート (\d+) はほかのアプリが使っています$/, (port) => `Another app uses port ${port}`],
  [/^(\d+) MB を超える構造ファイルは表示できません。$/, (mb) => `Cannot show a structure file over ${mb} MB.`],
];
export function trError(message: string): string {
  if (current === "ja") return message;
  if (Object.hasOwn(ERRORS, message)) return ERRORS[message]!;
  for (const [pattern, say] of SAYING) {
    const m = pattern.exec(message);
    if (m) return say(...m.slice(1));
  }
  return message;
}
