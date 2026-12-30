import { useEffect, useSyncExternalStore } from "react";
import type { ServerEvent } from "@elabox/protocol";
import { onServerEvent, onTransport } from "./rpc.ts";

/** What came back empty or failed is asked for again this long after the answer, when something looks at it anew. */
const RETRY_MS = 60_000;

/** What the host knows about things, asked for together and each once, for as long as something looks. */
export function lookup<T, V>({
  key,
  most,
  ask,
  stale,
}: {
  key: (t: T) => string;
  /** So many in one request. */
  most: number;
  /** One answer for each of `of`, in order; `live()` turns false when the session changes or all watchers leave. */
  ask: (of: T[], live: () => boolean) => Promise<(V | null)[]>;
  /** Which of the answers an event makes old; `null`: none. */
  stale: (e: ServerEvent) => ((key: string, value: V | null | undefined) => boolean) | null;
}) {
  /** What was answered last, shown until something newer is; `null`: nothing, or no answer. */
  const known = new Map<string, V | null>();
  /** Asked for since it last changed, each with its request and when that was answered. */
  const asked = new Map<string, { at: number }>();
  let queue: T[] = [];
  let rev = 0;
  let epoch = 0;
  const watchers = new Set<() => void>();
  const told = () => {
    rev++;
    watchers.forEach((w) => w());
  };

  const flush = () => {
    const all = queue;
    queue = [];
    const atEpoch = epoch;
    const live = () => epoch === atEpoch && watchers.size > 0;
    for (let i = 0; i < all.length; i += most) {
      const of = all.slice(i, i + most);
      const request = { at: Infinity };
      for (const t of of) asked.set(key(t), request);
      const settle = (got: (V | null)[]) => {
        if (!live()) return;
        request.at = Date.now();
        // one that changed meanwhile is asked for again
        of.forEach((t, n) => {
          if (asked.get(key(t)) === request) known.set(key(t), got[n] ?? null);
        });
        told();
      };
      ask(of, live).then(settle, () => settle(of.map((t) => known.get(key(t)) ?? null)));
    }
  };
  /** `anew`: it is a look, and not only news about what is looked at already. */
  const want = (targets: T[], anew: boolean) => {
    const now = Date.now();
    const missing = targets.filter((t) => {
      const request = asked.get(key(t));
      return !request || (anew && known.get(key(t)) === null && now - request.at > RETRY_MS);
    });
    if (!missing.length) return;
    if (!queue.length) queueMicrotask(flush);
    for (const t of missing) asked.set(key(t), { at: Infinity });
    queue.push(...missing);
  };
  const forget = () => {
    epoch++;
    known.clear();
    asked.clear();
    queue = [];
  };

  let stop = () => {};
  const listen = () => {
    stop = onServerEvent((e) => {
      const old = stale(e);
      if (!old) return;
      for (const k of asked.keys()) {
        if (!old(k, known.get(k))) continue;
        asked.delete(k);
        if (known.get(k) === null) known.delete(k);
      }
      told();
    });
  };
  onTransport(() => {
    forget();
    if (!watchers.size) return;
    stop();
    listen();
    told();
  });
  /** The answers are only good while the server's events are heard: with the last one who looks, they go. */
  const watch = (w: () => void) => {
    if (!watchers.size) listen();
    watchers.add(w);
    return () => {
      watchers.delete(w);
      if (watchers.size) return;
      stop();
      forget();
    };
  };

  /** The answers for `targets`: `undefined` while one is not known yet, `null` when there is none. */
  return function useLookup(targets: T[]): (t: T) => V | null | undefined {
    const now = useSyncExternalStore(watch, () => rev);
    const keys = targets.map(key).join("\n");
    useEffect(() => want(targets, true), [keys]);
    useEffect(() => want(targets, false), [now]);
    return (t) => known.get(key(t));
  };
}
