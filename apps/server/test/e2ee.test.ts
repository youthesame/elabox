import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  b64u,
  deviceHandshake,
  fingerprint,
  hostHandshake,
  newIdentity,
  PROTOCOL_VERSION,
  rawPublic,
  unb64u,
  verify,
  type Keys,
  type Prove,
} from "@elabox/protocol";
import { hostIdentity } from "../src/app.ts";
import { createSessions } from "../src/sessions.ts";
import { StateStore } from "../src/store.ts";

async function setup(name = "iPhone") {
  const hostKeys = await newIdentity();
  const host = { privateKey: hostKeys.privateKey, publicKey: await rawPublic(hostKeys.publicKey) };
  const fp = await fingerprint(host.publicKey);
  const device = await newIdentity();
  const d = await deviceHandshake(device, fp, name);
  const h = await hostHandshake(host, d.hello);
  return { host, fp, device, d, h };
}

async function pair(name = "iPhone") {
  const s = await setup(name);
  const dp = await s.d.prove(s.h.keys);
  const hv = await s.h.verify(dp.prove);
  return { ...s, dp, hv };
}

describe("E2EE pairing handshake", () => {
  test("both sides derive the same 6-digit SAS, mutual signatures verify, and sealed frames flow both ways in order", async () => {
    const { host, fp, d, h, dp, hv } = await pair();
    expect(host.publicKey.byteLength).toBe(97);
    expect(fp).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(d.hello.v).toBe(PROTOCOL_VERSION);
    expect(unb64u(h.keys.eph).byteLength).toBe(97);
    expect(unb64u(h.keys.kem).byteLength).toBe(1568);
    expect(unb64u(dp.prove.kem).byteLength).toBe(1568);
    expect(dp.sas).toMatch(/^\d{6}$/);
    expect(hv.sas).toBe(dp.sas);
    expect(hv.device.id).toBe(d.deviceId);
    expect(hv.name).toBe("iPhone");
    const client = await dp.accept(hv.accept);
    const frames = await Promise.all([1, 2, 3].map((i) => client.seal({ id: i, method: "notes.list" })));
    expect(frames.every((f) => f.startsWith("~") && !f.includes("notes.list"))).toBe(true);
    for (const [i, f] of frames.entries())
      expect(await hv.channel.open(f)).toEqual({ id: i + 1, method: "notes.list" });
    expect(await client.open(await hv.channel.seal({ id: 1, ok: true }))).toEqual({ id: 1, ok: true });
  });

  test("replayed, reordered, reflected or tampered frames are rejected", async () => {
    const { dp, hv } = await pair();
    const client = await dp.accept(hv.accept);
    const [a, b] = [await client.seal("a"), await client.seal("b")];
    await expect(hv.channel.open(b)).rejects.toThrow(/reordered/);
    expect(await hv.channel.open(a)).toBe("a");
    await expect(hv.channel.open(a)).rejects.toThrow(/replayed/);
    const p2 = await pair();
    const c2 = await p2.dp.accept(p2.hv.accept);
    await expect(c2.open(await c2.seal("mirror"))).rejects.toThrow(); // own frame reflected back: other direction key
    const f = await c2.seal("x");
    await expect(p2.hv.channel.open(f.slice(0, -2) + (f.endsWith("A") ? "BB" : "AA"))).rejects.toThrow();
  });

  test("a wrong host fingerprint, a broken commitment, a forged signature or reused hostHandshake fails cleanly", async () => {
    const hostKeys = await newIdentity();
    const host = { privateKey: hostKeys.privateKey, publicKey: await rawPublic(hostKeys.publicKey) };
    const other = await fingerprint(await rawPublic((await newIdentity()).publicKey));
    const d = await deviceHandshake(await newIdentity(), other, "x");
    await expect(d.prove((await hostHandshake(host, d.hello)).keys)).rejects.toThrow(/フィンガープリント/);

    // Malformed keys or signatures return false from verify without throwing DataError.
    expect(await verify(new Uint8Array(32), new Uint8Array(4), new Uint8Array(64))).toBe(false);
    expect(await verify(new Uint8Array(97), new Uint8Array(4), new Uint8Array(96))).toBe(false);

    const s1 = await setup();
    const dp1 = await s1.d.prove(s1.h.keys);
    const swapped: Prove = { ...dp1.prove, nonce: b64u(new Uint8Array(16)) };
    await expect(s1.h.verify(swapped)).rejects.toThrow(/commitment/);
    // One-shot: a second verify on the same hostHandshake is refused even with a valid Prove.
    await expect(s1.h.verify(dp1.prove)).rejects.toThrow(/already used/);

    // Even if a malicious peer re-signs with its own private key, changing `name` after `hello` breaks `hello.commit` (no SAS grinding).
    const s2 = await setup();
    const dp2 = await s2.d.prove(s2.h.keys);
    const renamed: Prove = { ...dp2.prove, name: "attacker" };
    await expect(s2.h.verify(renamed)).rejects.toThrow(/commitment/);

    const s3 = await setup();
    const dp3 = await s3.d.prove(s3.h.keys);
    const badSig: Prove = { ...dp3.prove, sig: b64u(new Uint8Array(96)) };
    await expect(s3.h.verify(badSig)).rejects.toThrow(/signature/);

    const p = await pair();
    const forged = await pair();
    await expect(p.dp.accept(forged.hv.accept)).rejects.toThrow(/署名/);
  });

  test("tampering with keys.kem (ek) or prove.kem (ct) rejects the handshake", async () => {
    // Substituting another valid ML-KEM encapsulation key in keys.kem breaks the transcript signature.
    const s1 = await setup();
    const decoy = await hostHandshake(s1.host, s1.d.hello);
    const swappedKeys: Keys = { ...s1.h.keys, kem: decoy.keys.kem };
    const dp1 = await s1.d.prove(swappedKeys);
    await expect(s1.h.verify(dp1.prove)).rejects.toThrow(/signature/);

    // Truncated keys.kem is rejected on the device side before encapsulation.
    const s2 = await setup();
    await expect(s2.d.prove({ ...s2.h.keys, kem: b64u(new Uint8Array(32)) })).rejects.toThrow(/ML-KEM/);

    // Flipping a bit in prove.kem (ct) breaks t2 and the device signature.
    const s3 = await setup();
    const dp3 = await s3.d.prove(s3.h.keys);
    const badCt = unb64u(dp3.prove.kem);
    badCt[0]! ^= 0xff;
    await expect(s3.h.verify({ ...dp3.prove, kem: b64u(badCt) })).rejects.toThrow(/signature/);

    // Truncated prove.kem is rejected before decapsulation.
    const s4 = await setup();
    const dp4 = await s4.d.prove(s4.h.keys);
    await expect(s4.h.verify({ ...dp4.prove, kem: b64u(new Uint8Array(32)) })).rejects.toThrow(/ML-KEM/);
  });

  test("re-encapsulating keys.kem changes ct and t2/keys while keeping the 6-digit SAS identical", async () => {
    const s = await setup();
    const dp1 = await s.d.prove(s.h.keys);
    const dp2 = await s.d.prove(s.h.keys);
    expect(dp1.prove.kem).not.toBe(dp2.prove.kem);
    expect(dp1.sas).toBe(dp2.sas);

    const hv = await s.h.verify(dp1.prove);
    expect(hv.sas).toBe(dp1.sas);
    // dp1's accept verifies and its channel matches; dp2's t2 differs so the host's accept for dp1 is rejected.
    const client1 = await dp1.accept(hv.accept);
    expect(await hv.channel.open(await client1.seal("ok"))).toBe("ok");
    await expect(dp2.accept(hv.accept)).rejects.toThrow(/署名/);
  });

  test("wrong hello.v is rejected cleanly by hostHandshake and sessions without wiping paired keys", async () => {
    const s = await setup();
    await expect(hostHandshake(s.host, { ...s.d.hello, v: 1 })).rejects.toThrow(/protocol mismatch/);

    const dir = mkdtempSync(join(tmpdir(), "elabox-e2ee-"));
    const state = new StateStore(dir);
    try {
      const host = await hostIdentity(state);
      const sent: string[] = [];
      let closed = false;
      const sessions = createSessions({
        state,
        host,
        call: async () => null,
        ended: () => {},
        changed: () => {},
        nodeAccess: () => null,
      });
      const sess = sessions.open({
        source: "relay",
        send: (frame) => sent.push(frame),
        close: () => {
          closed = true;
        },
      });
      sessions.frame(sess, JSON.stringify({ t: "hello", v: 1, commit: s.d.hello.commit }));
      await sess.queue;
      expect(closed).toBe(true);
      expect(sent).toHaveLength(1);
      expect(JSON.parse(sent[0]!)).toEqual({ t: "denied", reason: "protocol mismatch: update elabox" });
      sessions.stop();
    } finally {
      state.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hostIdentity regenerates an old 32-byte identity into a 97-byte P-384 key and clears paired devices and invites", async () => {
    const dir = mkdtempSync(join(tmpdir(), "elabox-e2ee-migrate-"));
    const state = new StateStore(dir);
    try {
      state.createRelayIdentity(new Uint8Array(48), new Uint8Array(32));
      state.addDevice({ deviceId: "old", name: "Old Phone", publicKey: "pk", access: "read" });
      state.addInvite("h1", "read", Date.now() + 60_000, Date.now());
      expect(state.devices()).toHaveLength(1);

      const host = await hostIdentity(state);
      expect(host.publicKey.byteLength).toBe(97);
      expect(state.devices()).toEqual([]);
      expect(state.takeInvite("h1", Date.now())).toBeNull();
    } finally {
      state.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
