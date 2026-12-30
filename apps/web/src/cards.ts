import { MAX_CARDS, type Card } from "@elabox/protocol";
import { RESEARCH } from "./files.ts";
import { targetKey, type RecordRef } from "./library.ts";
import { lookup } from "./lookup.ts";
import { forgetThumbs, rpc } from "./rpc.ts";

/** What each record says at a glance. */
export const useCards = lookup<RecordRef, Card>({
  key: targetKey,
  most: MAX_CARDS,
  ask: (of) => rpc("cards", { of }),
  stale: (e) => {
    if (e.type === "file.changed" || e.type === "resync") forgetThumbs();
    if ((e.type === "notes.changed" && e.path.endsWith(".md")) || e.type === "publish.changed")
      return (k) => k === e.path;
    return e.type === "notes.changed" ||
      e.type === "remote.changed" ||
      e.type === "resync" ||
      (e.type === "file.changed" && e.path === RESEARCH)
      ? () => true
      : null;
  },
});
