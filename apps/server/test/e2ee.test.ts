/** The isomorphic handshake + sealed channel (WebCrypto Ed25519 / X25519 / HKDF / AES-GCM). */
import { describe, expect, test } from "vitest";
import {
  b64u,
  deviceHandshake,
  fingerprint,
  hostHandshake,
  newIdentity,
  rawPublic,
  type Prove,
} from "@elabox/protocol";

async function pair(name = "iPhone") {
  const hostKeys = await newIdentity();
  const host = { privateKey: hostKeys.privateKey, publicKey: await rawPublic(hostKeys.publicKey) };
  const fp = await fingerprint(host.publicKey);
  const device = await newIdentity();
  const d = await deviceHandshake(device, fp, name);
  const h = await hostHandshake(host, d.hello);
  const dp = await d.prove(h.keys);
  const hv = await h.verify(dp.prove);
  return { host, fp, device, d, h, dp, hv };
}

describe("E2EE pairing handshake", () => {
  test("both sides derive the same 6-digit SAS, mutual signatures verify, and sealed frames flow both ways in order", async () => {
    const { d, dp, hv } = await pair();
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

  test("a wrong host fingerprint, a broken commitment or a forged signature fails the handshake", async () => {
    const hostKeys = await newIdentity();
    const host = { privateKey: hostKeys.privateKey, publicKey: await rawPublic(hostKeys.publicKey) };
    const other = await fingerprint(await rawPublic((await newIdentity()).publicKey));
    const d = await deviceHandshake(await newIdentity(), other, "x");
    await expect(d.prove((await hostHandshake(host, d.hello)).keys)).rejects.toThrow(/フィンガープリント/);

    const { h, dp } = await pair();
    const swapped: Prove = { ...dp.prove, nonce: b64u(new Uint8Array(16)) };
    await expect(h.verify(swapped)).rejects.toThrow(/commitment/);
    // Even if a malicious peer re-signs with its own private key, changing `name` after `hello` breaks `hello.commit` (no SAS grinding).
    const renamed: Prove = { ...dp.prove, name: "attacker" };
    await expect(h.verify(renamed)).rejects.toThrow(/commitment/);
    const badSig: Prove = { ...dp.prove, sig: b64u(new Uint8Array(64)) };
    await expect(h.verify(badSig)).rejects.toThrow(/signature/);

    const p = await pair();
    const forged = await pair();
    await expect(p.dp.accept(forged.hv.accept)).rejects.toThrow(/署名/);
  });
});
