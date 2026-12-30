import { citation, type PaperRef } from "@elabox/notemd";
import { MAX_PAPERS, type PaperInfo } from "@elabox/protocol";
import { copyText } from "./compat.ts";
import { lookup } from "./lookup.ts";
import { rpc } from "./rpc.ts";
import { toast } from "./ui.tsx";
import { tr } from "./i18n.ts";

/** What the host found out about papers, by their `key`. */
export const usePapers = lookup<string, PaperInfo>({
  key: (k) => k,
  most: MAX_PAPERS,
  ask: async (keys) => {
    const { papers } = await rpc("papers", { keys });
    return keys.map((k) => papers[k] ?? null);
  },
  // what a paper is does not change; whether the host can find out, or may look, does
  stale: (e) => (e.type === "resync" ? () => true : e.type === "remote.changed" ? (_k, info) => info === null : null),
});

export const PAPER_KIND = { doi: "DOI", arxiv: "arXiv" } as const;
export const placeOf = ({ venue, year }: PaperInfo) => [venue, year].filter(Boolean).join(" · ");
export const openOutside = (url: string) => window.open(url, "_blank", "noopener,noreferrer");
/** Whether it is on the clipboard now. */
export async function copyCitation(ref: PaperRef, info: PaperInfo): Promise<boolean> {
  const ok = await copyText(citation(ref, info));
  if (!ok) toast(tr("コピーできませんでした", "Could not copy"));
  return ok;
}
