/**
 * Differential test: the TypeScript relay/pairing machine (`relayStep`, shared by the Worker, the Durable
 * Object and the host server) and `lake exe oracle` must agree on the new state AND the exact effects
 * after every event of random gate / pairing / approval / revocation / manifest traces.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import fc from "fast-check";
import {
  MAX_ASSET,
  relayInit,
  relayStep,
  type Device,
  type Gen,
  type RelayEffect,
  type RelayEvent,
  type RelayState,
} from "@elabox/protocol";
import { jsonEq, Oracle } from "./oracle.ts";

// small domains so ids, keys, paths and generations collide
const id = fc.constantFrom("d1", "d2", "d3");
const device: fc.Arbitrary<Device> = fc.record({ id, pubKey: fc.constantFrom("k1", "k2") });
const key = fc.constantFrom("K", "k", "K2", "");
const now = fc.nat(40);
const gen = fc.nat(5);
const path = fc.constantFrom("index.html", "assets/a.js", "assets/b.js", "sw.js");
const size = fc.oneof(fc.nat(10), fc.constantFrom(MAX_ASSET, MAX_ASSET + 1));

const event: fc.Arbitrary<RelayEvent> = fc.oneof(
  fc.option(key, { nil: null }).map((k) => ({ request: { key: k } })),
  fc.nat(80).map((expires) => ({ openPairing: { expires } })),
  fc.constant<RelayEvent>("closePairing"),
  { arbitrary: fc.record({ device, now }).map((join) => ({ join })), weight: 2 },
  { arbitrary: fc.record({ id, now }).map((approve) => ({ approve })), weight: 2 },
  id.map((i) => ({ reject: { id: i } })),
  { arbitrary: id.map((i) => ({ revoke: { id: i } })), weight: 2 },
  { arbitrary: device.map((d) => ({ rpc: { device: d } })), weight: 2 },
  { arbitrary: fc.record({ gen, path, size }).map((stage) => ({ stage })), weight: 3 },
  {
    arbitrary: fc.record({ gen, assets: fc.uniqueArray(path, { maxLength: 3 }) }).map((commit) => ({ commit })),
    weight: 2,
  },
  path.map((p) => ({ fetch: { path: p } })),
);

const genArb: fc.Arbitrary<Gen | null> = fc.option(fc.record({ gen, assets: fc.uniqueArray(path, { maxLength: 3 }) }), {
  nil: null,
});
const state: fc.Arbitrary<RelayState> = fc.record({
  urlKey: key,
  window: fc.option(now, { nil: null }),
  pending: fc.array(device, { maxLength: 2 }),
  devices: fc.array(device, { maxLength: 2 }),
  current: genArb,
  previous: genArb,
  staged: fc.array(fc.record({ gen, path }), { maxLength: 3 }),
});

describe("Lean oracle ⇔ TypeScript relayStep", () => {
  let oracle: Oracle;
  beforeAll(() => {
    oracle = new Oracle();
  });
  afterAll(() => oracle.close());

  const agree = async (s0: RelayState, events: RelayEvent[], seen?: Set<string>) => {
    const lean = await oracle.run<RelayState, RelayEvent, RelayEffect>(s0, events, true);
    let s = s0;
    events.forEach((ev, i) => {
      const [s2, effs] = relayStep(s, ev);
      const actual = { state: s2, effects: effs };
      if (!jsonEq(actual, lean[i])) expect(actual, `event #${i} ${JSON.stringify(ev)}`).toEqual(lean[i]);
      s = s2;
      for (const e of effs) seen?.add(typeof e === "string" ? e : Object.keys(e)[0]!);
    });
  };

  test("100% agreement on newState and effects[] from the initial state", async () => {
    const seen = new Set<string>();
    await fc.assert(
      fc.asyncProperty(fc.array(event, { minLength: 1, maxLength: 60, size: "max" }), (evs) =>
        agree(relayInit("K"), evs, seen),
      ),
      { numRuns: 3000, seed: 20261209 },
    );
    for (const k of [
      "notFound",
      "wake",
      "sas",
      "rejected",
      "registered",
      "disconnect",
      "dispatch",
      "denied",
      "stored",
      "activate",
      "gc",
      "serve",
    ])
      expect(seen, k).toContain(k);
  });

  test("100% agreement from arbitrary (also invariant-breaking) states", async () => {
    await fc.assert(
      fc.asyncProperty(state, fc.array(event, { maxLength: 20 }), (s0, evs) => agree(s0, evs)),
      { numRuns: 2000, seed: 7 },
    );
  });
});
