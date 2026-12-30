/**
 * TypeScript twin of `spec/lean/Elabox/Relay.lean`: relay authorization, pairing window, device keys
 * and the 2-generation SPA manifest as one pure `relayStep(state, event) → [state, effects]`. The
 * Worker entrypoint runs it for the `/s/<url-key>/` gate, the Durable Object for the SPA cache, and the
 * host server for pairing and per-frame device authorization. JSON shapes match Lean's derived encoding.
 */

/** Largest SPA asset a generation may hold: 7 MiB, under the 8 MB SQLite row limit of a Durable Object. */
export const MAX_ASSET = 7340032;

export interface Device {
  id: string;
  pubKey: string;
}
export interface Gen {
  gen: number;
  assets: string[];
}
export interface Staged {
  gen: number;
  path: string;
}

export interface RelayState {
  urlKey: string;
  /** Join requests are accepted strictly before this instant (ms); `null`: closed. */
  window: number | null;
  pending: Device[];
  devices: Device[];
  current: Gen | null;
  previous: Gen | null;
  staged: Staged[];
}

export type RelayEvent =
  | { request: { key: string | null } }
  | { openPairing: { expires: number } }
  | "closePairing"
  | { join: { device: Device; now: number } }
  | { approve: { id: string; now: number } }
  | { reject: { id: string } }
  | { revoke: { id: string } }
  | { rpc: { device: Device } }
  | { stage: { gen: number; path: string; size: number } }
  | { commit: { gen: number; assets: string[] } }
  | { fetch: { path: string } };

export type RelayEffect =
  | "notFound"
  | "wake"
  | { sas: { id: string } }
  | { rejected: { id: string } }
  | { registered: { id: string } }
  | { disconnect: { id: string } }
  | { dispatch: { id: string } }
  | { denied: { id: string } }
  | { stored: { gen: number; path: string } }
  | { activate: { gen: number } }
  /** Delete every stored asset row with `gen < below`, except generation `keep`. */
  | { gc: { below: number; keep: number | null } }
  | { serve: { gen: number; path: string } };

export const relayInit = (urlKey: string): RelayState => ({
  urlKey,
  window: null,
  pending: [],
  devices: [],
  current: null,
  previous: null,
  staged: [],
});

/** Constant-time string equality (the capability key must not leak through timing). */
export function sameKey(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** The `<url-key>` of a `/s/<url-key>/…` path (`null` for any other path). */
export const capKey = (pathname: string): string | null => /^\/s\/([A-Za-z0-9_-]+)\//.exec(pathname)?.[1] ?? null;

export const windowOpen = (s: RelayState, now: number) => s.window !== null && now < s.window;
const hasId = (ds: Device[], id: string) => ds.some((d) => d.id === id);
const above = (g: number, c: Gen | null) => c === null || c.gen < g;
const newer = (s: RelayState, g: number) => above(g, s.current) && above(g, s.previous);
const isStaged = (st: Staged[], g: number, p: string) => st.some((x) => x.gen === g && x.path === p);
const lookup = (p: string, c: Gen | null): RelayEffect | null =>
  c && c.assets.includes(p) ? { serve: { gen: c.gen, path: p } } : null;

export function relayStep(s: RelayState, ev: RelayEvent): [RelayState, RelayEffect[]] {
  if (ev === "closePairing")
    return [{ ...s, window: null, pending: [] }, s.pending.map((d) => ({ rejected: { id: d.id } }))];
  if ("request" in ev) return [s, [ev.request.key !== null && sameKey(ev.request.key, s.urlKey) ? "wake" : "notFound"]];
  if ("openPairing" in ev) return [{ ...s, window: ev.openPairing.expires }, []];
  if ("join" in ev) {
    const { device: d, now } = ev.join;
    if (windowOpen(s, now) && !hasId(s.devices, d.id) && !hasId(s.pending, d.id))
      return [{ ...s, pending: [...s.pending, d] }, [{ sas: { id: d.id } }]];
    return [s, [{ rejected: { id: d.id } }]];
  }
  if ("approve" in ev) {
    const { id, now } = ev.approve;
    const d = s.pending.find((x) => x.id === id);
    if (!d) return [s, []];
    const rest = s.pending.filter((x) => x.id !== id);
    if (windowOpen(s, now)) return [{ ...s, pending: rest, devices: [...s.devices, d] }, [{ registered: { id } }]];
    return [{ ...s, pending: rest }, [{ rejected: { id } }]];
  }
  if ("reject" in ev) {
    const { id } = ev.reject;
    return hasId(s.pending, id)
      ? [{ ...s, pending: s.pending.filter((x) => x.id !== id) }, [{ rejected: { id } }]]
      : [s, []];
  }
  if ("revoke" in ev) {
    const { id } = ev.revoke;
    return hasId(s.devices, id)
      ? [{ ...s, devices: s.devices.filter((x) => x.id !== id) }, [{ disconnect: { id } }]]
      : [s, []];
  }
  if ("rpc" in ev) {
    const d = ev.rpc.device;
    return [
      s,
      [
        s.devices.some((x) => x.id === d.id && x.pubKey === d.pubKey)
          ? { dispatch: { id: d.id } }
          : { denied: { id: d.id } },
      ],
    ];
  }
  if ("stage" in ev) {
    const { gen, path, size } = ev.stage;
    if (!newer(s, gen) || size > MAX_ASSET) return [s, []];
    return [
      { ...s, staged: isStaged(s.staged, gen, path) ? s.staged : [...s.staged, { gen, path }] },
      [{ stored: { gen, path } }],
    ];
  }
  if ("commit" in ev) {
    const { gen, assets } = ev.commit;
    if (!newer(s, gen) || !assets.every((p) => isStaged(s.staged, gen, p))) return [s, []];
    return [
      { ...s, previous: s.current, current: { gen, assets }, staged: s.staged.filter((x) => gen < x.gen) },
      [{ activate: { gen } }, { gc: { below: gen, keep: s.current?.gen ?? null } }],
    ];
  }
  return [s, [lookup(ev.fetch.path, s.current) ?? lookup(ev.fetch.path, s.previous) ?? "notFound"]];
}
