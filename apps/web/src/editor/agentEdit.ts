import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { lcs, runs } from "../diff.ts";
import { getLocale, tr } from "../i18n.ts";

/** The changed blocks at `from`–`to` (equal: they were only removed) and what stood there before. */
export interface Region {
  from: number;
  to: number;
  old: PMNode[];
}
interface State {
  regions: Region[];
  show: boolean;
  marks: DecorationSet;
}
export type AgentAction = "toggle" | "undo" | "accept";

const key = new PluginKey<State>("agentEdit");
const NONE: State = { regions: [], show: false, marks: DecorationSet.empty };

/** Compare two documents by the Markdown source of their top-level blocks. */
export function changedRegions(before: [PMNode, string][], doc: PMNode, sourceOf: (n: PMNode) => string): Region[] {
  const after: { source: string; from: number; to: number }[] = [];
  doc.forEach((n, from) => after.push({ source: sourceOf(n), from, to: from + n.nodeSize }));
  const regions: Region[] = [];
  let at = 0;
  let open: Region | null = null;
  type Side = { source: string; node?: PMNode; from?: number; to?: number };
  const ops = lcs<Side>(
    before.map(([node, source]) => ({ source, node })),
    after,
    (x, y) => x.source === y.source,
  );
  for (const [k, side] of ops) {
    if (k === 0) {
      open = null;
      at = side.to!;
      continue;
    }
    if (!open) regions.push((open = { from: at, to: at, old: [] }));
    if (k < 0) open.old.push(side.node!);
    else at = open.to = side.to!;
  }
  return regions;
}

const LEAF = "\ufffc"; // one character per inline atom, so text offsets are document offsets
const plain = (n: PMNode) => n.textBetween(0, n.content.size, "\n", LEAF);
const removed = (text: string, block: boolean) => () => {
  const el = document.createElement(block ? "div" : "del");
  if (block) el.append(Object.assign(document.createElement("del"), { textContent: text }));
  else el.textContent = text;
  el.contentEditable = "false";
  return el;
};

function decorate(doc: PMNode, regions: Region[], show: boolean): DecorationSet {
  const out: Decoration[] = [];
  for (const r of regions) {
    const news: { node: PMNode; pos: number }[] = [];
    doc.forEach((node, pos) => {
      if (pos >= r.from && pos + node.nodeSize <= r.to) news.push({ node, pos });
    });
    news.forEach(({ node, pos }, i) => {
      const old = r.old[i];
      if (!node.isTextblock) return out.push(Decoration.node(pos, pos + node.nodeSize, { class: "fresh" }));
      let at = pos + 1;
      for (const [k, text] of runs(old?.isTextblock ? plain(old) : "", plain(node))) {
        if (k < 0) {
          if (show) out.push(Decoration.widget(at, removed(text, false), { side: -1 }));
        } else {
          if (k > 0) out.push(Decoration.inline(at, at + text.length, { class: show ? "ins" : "fresh" }));
          at += text.length;
        }
      }
    });
    if (show)
      r.old.forEach((old, i) => {
        if (news[i]?.node.isTextblock && old.isTextblock) return;
        if (plain(old).trim()) out.push(Decoration.widget(r.to, removed(plain(old), true), { side: -1 }));
      });
  }
  return DecorationSet.create(doc, out);
}

/** What the change can be answered with, under its first block. It is made anew in another language. */
const bar = ({ regions, show }: State, act: (a: AgentAction) => void) =>
  Decoration.widget(
    regions[0]!.to,
    () => {
      const el = document.createElement("div");
      el.className = "agent";
      el.contentEditable = "false";
      el.setAttribute("role", "status");
      const label = document.createElement("span");
      label.textContent =
        regions.length > 1
          ? tr(`外部で更新 ${regions.length} か所`, `Changed outside in ${regions.length} places`)
          : tr("外部で更新", "Changed outside");
      el.append(label);
      const button = (text: string, a: AgentAction) => {
        const b = Object.assign(document.createElement("button"), { type: "button", textContent: text });
        b.onmousedown = (e) => e.preventDefault();
        b.onclick = () => act(a);
        el.append(b);
        return b;
      };
      button(show ? tr("差分を閉じる", "Hide changes") : tr("変更を見る", "Show changes"), "toggle").setAttribute(
        "aria-pressed",
        String(show),
      );
      button(tr("元に戻す", "Undo"), "undo");
      button(tr("確認", "OK"), "accept");
      return el;
    },
    { side: 1, stopEvent: () => true, key: `agent-${show}-${getLocale()}` },
  );

export const regionsOf = (s: EditorState) => key.getState(s)?.regions ?? [];
export const showRegions = (tr: Transaction, regions: Region[]) => tr.setMeta(key, { regions, show: false });
export const toggleRegions = (s: EditorState) => {
  const { regions, show } = key.getState(s)!;
  return s.tr.setMeta(key, { regions, show: !show });
};

export const AgentEdit = Extension.create<{ act: (a: AgentAction) => void }>({
  name: "agentEdit",
  addOptions: () => ({ act: () => {} }),
  addProseMirrorPlugins() {
    const { act } = this.options;
    return [
      new Plugin<State>({
        key,
        state: {
          init: () => NONE,
          apply(tr, s) {
            const set = tr.getMeta(key) as { regions: Region[]; show: boolean } | undefined;
            if (set) return { ...set, marks: decorate(tr.doc, set.regions, set.show) };
            if (!tr.docChanged || !s.regions.length) return s;
            // later typing moves the marks along; it is not part of the change
            const regions = s.regions.map((r) => ({
              ...r,
              from: tr.mapping.map(r.from, -1),
              to: tr.mapping.map(r.to, 1),
            }));
            return { ...s, regions, marks: s.marks.map(tr.mapping, tr.doc) };
          },
        },
        props: {
          decorations: (s) => {
            const now = key.getState(s)!;
            return now.regions.length ? now.marks.add(s.doc, [bar(now, act)]) : now.marks;
          },
        },
      }),
    ];
  },
});
