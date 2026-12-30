/** Host-side boundary guards: relay device-table durability, SPA upload completeness, and entity GET identity. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { hostIdentity } from "../src/app.ts";
import { ElabClient } from "../src/elab.ts";
import { createRelay } from "../src/relay.ts";
import { createSessions } from "../src/sessions.ts";
import { StateStore } from "../src/store.ts";
import { nodeNet, tempWorkspace } from "./helpers.ts";

async function relayFixture(net = nodeNet, state = new StateStore(join(tempWorkspace(), "data"))) {
  const webDir = join(tempWorkspace(), "web");
  mkdirSync(webDir);
  const host = await hostIdentity(state);
  const changed = () => {};
  const sessions = createSessions({
    state,
    host,
    call: async () => null,
    ended: () => {},
    changed,
    nodeAccess: () => null,
  });
  const relay = await createRelay({ state, host, sessions, net, webDir, workerScript: "", changed });
  return { state, relay, webDir };
}

describe("relay host", () => {
  test("a revoke whose SQLite write throws changes nothing, so retrying it removes the device for good", async () => {
    const root = tempWorkspace();
    const dir = join(root, "data");
    const seed = new StateStore(dir);
    seed.addDevice({ deviceId: "d1", name: "phone", publicKey: "pk", access: "read" });
    seed.close();
    const state = new StateStore(dir);
    const { relay } = await relayFixture(nodeNet, state);
    const remove = state.removeDevice.bind(state);
    let fail = true;
    state.removeDevice = (id: string) => {
      if (fail) {
        fail = false;
        throw new Error("database is locked");
      }
      remove(id);
    };
    await expect(relay.handlers["relay.revoke"]({ deviceId: "d1" })).rejects.toThrow("database is locked");
    expect(state.devices().map((d) => d.deviceId)).toEqual(["d1"]);
    await relay.handlers["relay.revoke"]({ deviceId: "d1" });
    expect(state.devices()).toEqual([]);
    state.close();
    const reopened = new StateStore(dir);
    expect(reopened.devices()).toEqual([]); // a restart never resurrects it
    reopened.close();
  });

  test("an SPA build without index.html is refused before anything is staged on the Worker", async () => {
    const calls: string[] = [];
    const { state, relay, webDir } = await relayFixture({
      ...nodeNet,
      transport: async (url) => {
        calls.push(url);
        return new Response("{}");
      },
    });
    writeFileSync(join(webDir, "app.js"), "console.log(1)");
    state.setRelayEndpoint("https://relay.example.workers.dev", "k");
    await expect(relay.handlers["relay.sync"]()).rejects.toThrow("SPA build is missing index.html");
    expect(calls).toEqual([]);
    state.close();
  });
});

describe("eLabFTW client", () => {
  test("an entity GET answering another (or no) id throws instead of being taken as the requested entity", async () => {
    const reply = (json: unknown) =>
      new ElabClient("http://elab", "key", async () => Response.json(json)).entity("experiments", 7);
    await expect(reply({ id: 8, title: "other" })).rejects.toThrow("entity id mismatch: expected 7, got 8");
    await expect(reply({ title: "no id" })).rejects.toThrow("entity id mismatch: expected 7, got undefined");
    await expect(reply({ id: 7, title: "ok" })).resolves.toMatchObject({ id: 7 });
  });
});
