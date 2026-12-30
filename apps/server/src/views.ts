import type { UiHere, UiReportParams } from "@elabox/protocol";

const VIEW_TTL_MS = 5 * 60_000;

export interface ViewsDeps {
  researchRoot: () => string | null;
  noteFolders: (path: string) => Promise<string[]>;
  onLastUiClient: () => void;
}

export function createViews(d: ViewsDeps) {
  const views = new Map<
    string,
    { seenAt: number; focusedAt: number; seq: number; closed: boolean; report: UiReportParams }
  >();
  let uiClients = 0;

  const pruneViews = (now: number) => {
    for (const [id, v] of views) if (now - v.seenAt > VIEW_TTL_MS) views.delete(id);
  };
  const liveViews = (now: number) => {
    pruneViews(now);
    return [...views.values()].filter((v) => !v.closed);
  };
  const pickPrimaryView = (now: number) => {
    const live = liveViews(now);
    if (live.length === 0) return { best: null, live };
    live.sort(
      (a, b) =>
        Number(b.report.focused) - Number(a.report.focused) ||
        Number(b.report.visible) - Number(a.report.visible) ||
        b.focusedAt - a.focusedAt ||
        b.seenAt - a.seenAt,
    );
    return { best: live[0]!, live };
  };

  const handlers = {
    "ui.report": async (p: UiReportParams) => {
      if (!p || typeof p.viewId !== "string" || !p.viewId) throw new Error("viewId is required");
      if (typeof p.seq !== "number" || !Number.isFinite(p.seq)) throw new Error("seq must be a finite number");
      const now = Date.now();
      pruneViews(now);
      const prev = views.get(p.viewId);
      if (prev && p.seq <= prev.seq) return { ok: true as const };
      views.set(p.viewId, {
        seenAt: now,
        focusedAt: p.focused && !p.closed ? now : (prev?.focusedAt ?? 0),
        seq: p.seq,
        closed: p.closed === true,
        report: p,
      });
      return { ok: true as const };
    },
    "ui.here": async (): Promise<UiHere> => {
      const { best, live } = pickPrimaryView(Date.now());
      const researchRoot = d.researchRoot();
      if (!best)
        return {
          available: false,
          focused: false,
          observedAt: null,
          note: null,
          remote: null,
          folders: [],
          researchRoot,
        };
      const note = best.report.note ? { ...best.report.note } : null;
      if (note) {
        for (const other of live) {
          if (other === best || other.report.note?.path !== note.path) continue;
          if (other.report.note.dirty || other.report.note.status === "conflict") note.dirty = true;
          if (other.report.note.status === "conflict") note.status = "conflict";
        }
      }
      return {
        available: true,
        focused: best.report.focused,
        observedAt: new Date(best.seenAt).toISOString(),
        note,
        remote: best.report.remote,
        folders: note ? await d.noteFolders(note.path) : [],
        researchRoot,
      };
    },
  };

  return {
    handlers,
    primaryViewId: (now = Date.now()) => pickPrimaryView(now).best?.report.viewId,
    hasUiClients: () => uiClients > 0,
    trackUiClient: () => {
      uiClients++;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        if (--uiClients === 0) d.onLastUiClient();
      };
    },
  };
}
