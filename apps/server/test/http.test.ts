import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { ServerEvent } from "@elabox/protocol";
import { createApp } from "../src/app.ts";
import { listen, resolveSocketPath, type Listening } from "../src/http.ts";
import { DATA_DIR } from "../src/workspace.ts";
import { nodeNet, OWNER_KEY, setup, tempWorkspace } from "./helpers.ts";

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
function req(opts: {
  socketPath?: string;
  url?: string;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}): Promise<Res> {
  const u = opts.url ? new URL(opts.url) : null;
  return new Promise((resolve, reject) => {
    const r = request(
      {
        socketPath: opts.socketPath,
        host: u?.hostname,
        port: u?.port,
        path: opts.path,
        method: opts.method ?? "GET",
        headers: opts.headers,
      },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      },
    );
    r.on("error", reject);
    r.end(opts.body);
  });
}

let stop: (() => Promise<void>) | null = null;
afterEach(async () => {
  await stop?.();
  stop = null;
});

async function start() {
  const env = await setup({ "a.md": "# A\n" });
  const listening = await listen(env.app, {
    webDir: join(env.root, "no-web"),
    socketPath: resolveSocketPath(env.root),
  });
  stop = async () => {
    await listening.close();
    env.app.close();
    await env.fake.stop();
  };
  return { ...env, server: { ...listening, url: listening.url!, loginUrl: listening.loginUrl! } };
}

async function fetchRes(
  handle: Listening["handleFetch"],
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array } = {},
): Promise<Res> {
  const r = await handle(
    new Request(`http://app${path}`, {
      method: opts.method ?? "GET",
      headers: opts.headers,
      ...(opts.body !== undefined && { body: Buffer.from(opts.body) }),
    }),
  );
  return { status: r.status, headers: Object.fromEntries(r.headers), body: await r.text() };
}

const rpc = (method: string, params: unknown) => JSON.stringify({ method, params });

describe("local RPC listeners", () => {
  test("TCP: one-time token → HttpOnly SameSite=Strict cookie; exact Host and Origin required", async () => {
    const { server } = await start();
    const host = new URL(server.url).host;
    const token = new URL(server.loginUrl).searchParams.get("token")!;
    expect(
      (await req({ url: server.url, path: "/rpc", method: "POST", headers: { host }, body: rpc("notes.list", {}) }))
        .status,
    ).toBe(401);
    const login = await req({ url: server.url, path: `/?token=${token}`, headers: { host } });
    expect(login.status).toBe(303);
    const setCookie = String(login.headers["set-cookie"]);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    const cookie = setCookie.split(";")[0]!;
    expect((await req({ url: server.url, path: `/?token=${token}`, headers: { host } })).status).toBe(403); // one-time
    const ok = await req({
      url: server.url,
      path: "/rpc",
      method: "POST",
      headers: { host, cookie, origin: server.url },
      body: rpc("notes.list", {}),
    });
    expect(JSON.parse(ok.body)).toMatchObject({ ok: true, result: [{ path: "a.md" }] });
    // DNS rebinding / cross-site: wrong Host or Origin is refused even with the cookie
    expect(
      (
        await req({
          url: server.url,
          path: "/rpc",
          method: "POST",
          headers: { host: `localhost:${new URL(server.url).port}`, cookie },
          body: rpc("notes.list", {}),
        })
      ).status,
    ).toBe(421);
    expect(
      (
        await req({
          url: server.url,
          path: "/rpc",
          method: "POST",
          headers: { host, cookie, origin: "http://evil.example" },
          body: rpc("notes.list", {}),
        })
      ).status,
    ).toBe(403);
  });

  test("UDS is mode 0600 and needs no token", async () => {
    const { server } = await start();
    if (process.platform !== "win32") expect(statSync(server.socketPath).mode & 0o777).toBe(0o600);
    const r = await req({ socketPath: server.socketPath, path: "/rpc", method: "POST", body: rpc("notes.list", {}) });
    expect(JSON.parse(r.body).ok).toBe(true);
  });
});

describe("workspace CAS save", () => {
  test("clean save writes; a save against a changed disk returns the disk text instead of overwriting", async () => {
    const { app } = await start();
    const o = await app.call("notes.open", { path: "a.md" });
    const s1 = await app.call("notes.save", { path: "a.md", text: "# A\n\nmine\n", openSha256: o.sha256 });
    expect(s1.ok).toBe(true);
    const stale = await app.call("notes.save", { path: "a.md", text: "# A\n\nstale tab\n", openSha256: o.sha256 });
    expect(stale).toMatchObject({ ok: false, conflict: { diskText: "# A\n\nmine\n" } });
    expect((await app.ws.read("a.md")).text).toBe("# A\n\nmine\n");
  });

  test("paths escaping the workspace or touching .elabox are rejected", async () => {
    const { app } = await start();
    await expect(app.call("notes.open", { path: "../etc/passwd.md" })).rejects.toThrow();
    await expect(app.call("notes.open", { path: ".elabox/state.sqlite" })).rejects.toThrow();
  });

  test("concurrent saves (same path and case-insensitive aliases) serialize without ENOENT or overwrite", async () => {
    const { app } = await start();
    const o = await app.call("notes.open", { path: "a.md" });
    const [r1, r2, rAlias] = await Promise.all([
      app.call("notes.save", { path: "a.md", text: "# A\n\nfirst\n", openSha256: o.sha256 }),
      app.call("notes.save", { path: "a.md", text: "# A\n\nsecond\n", openSha256: o.sha256 }),
      app.call("notes.save", { path: "A.md", text: "# A\n\nalias\n", openSha256: o.sha256 }).then(
        (res) => ({ rejected: false as const, res }),
        (err: Error) => ({ rejected: true as const, msg: err.message }),
      ),
    ]);
    expect(r1.ok).toBe(true);
    expect(r2).toMatchObject({ ok: false, conflict: { diskText: "# A\n\nfirst\n" } });
    // Case-insensitive APFS rejects the `A.md` alias; case-sensitive Linux FS returns CAS conflict (diskSha "" != o.sha256)
    if (rAlias.rejected) expect(rAlias.msg).toMatch(/alias/);
    else expect(rAlias.res.ok).toBe(false);
    expect((await app.ws.read("a.md")).text).toBe("# A\n\nfirst\n");
  });

  test("HTML/SVG attachments are never served as active documents on RPC origin, review previews serve pinned bytes, and the Unix socket rejects non-RPC HTTP routes", async () => {
    const { app, server } = await start();
    await app.ws.writeBytes("evil.html", new TextEncoder().encode("<script>fetch('/rpc')</script>"));
    writeFileSync(join(app.cfg.notesDir, ".hidden-secret.txt"), "secret");
    await app.ws.writeBytes(
      "diagram.svg",
      new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"),
    );
    await app.ws.writeBytes("fig.png", new TextEncoder().encode("v1-bytes"));
    const o = await app.call("notes.open", { path: "a.md" });
    await app.call("notes.save", { path: "a.md", text: "![f](fig.png)\n", openSha256: o.sha256 });

    // Unix socket serves POST /rpc only — /asset and /upload return 404
    expect((await req({ socketPath: server.socketPath, path: "/asset?path=fig.png" })).status).toBe(404);
    expect(
      (await req({ socketPath: server.socketPath, path: "/upload?name=x.txt", method: "POST", body: "x" })).status,
    ).toBe(404);

    // Trusted GUI handler rejects dotfiles on /asset
    expect((await fetchRes(server.handleFetch, "/asset?path=.hidden-secret.txt")).status).toBe(500);

    const htmlRes = await fetchRes(server.handleFetch, "/asset?path=evil.html");
    expect(htmlRes.headers["content-type"]).toBe("application/octet-stream");
    expect(String(htmlRes.headers["content-disposition"])).toContain("attachment;");
    expect(htmlRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(htmlRes.headers["content-security-policy"])).toContain("sandbox");

    const svgNav = await fetchRes(server.handleFetch, "/asset?path=diagram.svg");
    expect(svgNav.headers["content-type"]).toBe("application/octet-stream");
    expect(String(svgNav.headers["content-disposition"])).toContain("attachment;");

    const svgImg = await fetchRes(server.handleFetch, "/asset?path=diagram.svg", {
      headers: { "sec-fetch-dest": "image" },
    });
    expect(svgImg.headers["content-type"]).toBe("image/svg+xml");
    expect(String(svgImg.headers["content-security-policy"])).toContain("sandbox");

    // Review preview pins bytes at review time even if the file on disk is overwritten immediately after
    const review = await app.call("publish.review", { path: "a.md" });
    await app.ws.writeBytes("fig.png", new TextEncoder().encode("v2-mutated-on-disk"));
    const previewPath = /src="(\/review-asset\/[^"]+)"/.exec(review.bodyHtml.local)?.[1];
    expect(previewPath).toBeTruthy();
    const pinnedRes = await fetchRes(server.handleFetch, previewPath!);
    expect(pinnedRes.body).toBe("v1-bytes");
  });
});

describe("workspace directory + drag-and-drop upload", () => {
  const upload = (server: Listening, dir: string, name: string, body: string | Uint8Array) =>
    fetchRes(server.handleFetch, `/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}`, {
      method: "POST",
      body,
    });

  test("files.list shows one folder without .elabox or dotfiles; files.mkdir creates only inside the workspace", async () => {
    const { app } = await start();
    await app.ws.writeBytes("2026/assets/fig.png", new TextEncoder().encode("png"));
    mkdirSync(join(app.cfg.notesDir, ".hidden"));
    writeFileSync(join(app.cfg.notesDir, ".hidden/secret.txt"), "x");
    expect(await app.call("files.mkdir", { path: "2026/raw/run-01/" })).toEqual({ path: "2026/raw/run-01" });
    const list = async (dir: string) =>
      (await app.call("files.list", { dir })).entries.map((e) => [e.path, e.kind, e.size]);
    expect(await list("")).toEqual([
      ["2026", "dir", 0],
      ["a.md", "file", 4],
    ]);
    expect(await list("2026/assets")).toEqual([["2026/assets/fig.png", "file", 3]]);
    await expect(app.call("files.mkdir", { path: "../outside" })).rejects.toThrow();
    await expect(app.call("files.mkdir", { path: ".elabox/x" })).rejects.toThrow();
    await expect(app.call("files.mkdir", { path: "a.md" })).rejects.toThrow(/not a directory|EEXIST/);
  });

  test("/upload sits behind the same Host + Origin + session-cookie check as /rpc", async () => {
    const { app, server } = await start();
    const host = new URL(server.url).host;
    const path = "/upload?dir=2026&name=data.csv";
    expect((await req({ url: server.url, path, method: "POST", headers: { host }, body: "a,b\n" })).status).toBe(401);
    const token = new URL(server.loginUrl).searchParams.get("token")!;
    const cookie = String(
      (await req({ url: server.url, path: `/?token=${token}`, headers: { host } })).headers["set-cookie"],
    ).split(";")[0]!;
    expect(
      (
        await req({
          url: server.url,
          path,
          method: "POST",
          headers: { host, cookie, origin: "http://evil.example" },
          body: "a,b\n",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req({
          url: server.url,
          path,
          method: "POST",
          headers: { host: `localhost:${new URL(server.url).port}`, cookie },
          body: "a,b\n",
        })
      ).status,
    ).toBe(421);
    expect(await app.ws.exists("2026/data.csv")).toBe(false);

    const events: ServerEvent[] = [];
    app.events.on("event", (e: ServerEvent) => events.push(e));
    const ok = await req({
      url: server.url,
      path,
      method: "POST",
      headers: { host, cookie, origin: server.url },
      body: "a,b\n",
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ ok: true, path: "2026/data.csv", name: "data.csv", size: 4 });
    expect((await app.ws.read("2026/data.csv")).text).toBe("a,b\n");
    expect(events).toContainEqual({ type: "file.changed", path: "2026/data.csv" });
  });

  test("/upload rejects directories outside the workspace and confines the file name to the target directory", async () => {
    const { app, server, root } = await start();
    const esc = `escape-${basename(root)}`;
    for (const dir of [`../${esc}`, `a/../../${esc}`, ".elabox", "2026/.hidden", `/../${esc}`]) {
      const r = await upload(server, dir, "x.txt", "x");
      expect([dir, r.status]).toEqual([dir, 400]);
    }
    expect((await upload(server, "", "", "x")).status).toBe(400);
    expect(existsSync(join(dirname(root), esc))).toBe(false);
    expect(readdirSync(join(root, DATA_DIR)).some((n) => n.includes("x.txt"))).toBe(false);
    // a traversal in the *name* is reduced to its basename; dotfile names lose their leading dots
    expect(JSON.parse((await upload(server, "2026/assets", "../../../evil.txt", "x")).body).path).toBe(
      "2026/assets/evil.txt",
    );
    expect(JSON.parse((await upload(server, "", "..\\..\\.env", "x")).body).path).toBe("env");
    const names = async (dir: string) => (await app.call("files.list", { dir })).entries.map((e) => e.path).sort();
    expect(await names("")).toEqual(["2026", "a.md", "env"]);
    expect(await names("2026/assets")).toEqual(["2026/assets/evil.txt"]);
  });

  test("/upload never overwrites: same name (or an APFS case alias) gets a -2, -3… suffix", async () => {
    const { app, server } = await start();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0a]);
    const first = JSON.parse((await upload(server, "2026/assets", "図 1.png", png)).body);
    expect(first).toEqual({ ok: true, path: "2026/assets/図 1.png", name: "図 1.png", size: 7 });
    expect(new Uint8Array(await app.ws.readBytes(first.path))).toEqual(png); // binary-safe
    expect(JSON.parse((await upload(server, "2026/assets", "図 1.png", "second")).body)).toMatchObject({
      path: "2026/assets/図 1-2.png",
      name: "図 1-2.png",
    });
    expect(JSON.parse((await upload(server, "2026/assets", "図 1.png", "third")).body).path).toBe(
      "2026/assets/図 1-3.png",
    );
    const a = JSON.parse((await upload(server, "", "A.MD", "# alias\n")).body); // `a.md` exists: an alias on APFS, a distinct file elsewhere
    expect(a.path).not.toBe("a.md");
    expect((await app.ws.read("a.md")).text).toBe("# A\n");
    expect(new Uint8Array(await app.ws.readBytes(first.path))).toEqual(png);
    expect((await app.ws.read("2026/assets/図 1-2.png")).text).toBe("second");
  });
});

describe("RPC socket path (macOS sun_path is 104 bytes)", () => {
  test("a short workspace keeps its socket in .elabox; a >140-char workspace gets a 0600 socket in a private 0700 temp directory", async () => {
    const short = tempWorkspace();
    const deep = join(tempWorkspace(), "深い階層".repeat(8), "w".repeat(120));
    mkdirSync(deep, { recursive: true });
    expect(deep.length).toBeGreaterThan(140);
    const socketPath = resolveSocketPath(deep);
    expect(resolveSocketPath(deep)).toBe(socketPath); // stable across restarts
    expect(resolveSocketPath(`${deep}2`)).not.toBe(socketPath); // distinct per workspace
    if (process.platform === "win32") {
      expect(resolveSocketPath(short)).toMatch(/^\\\\\.\\pipe\\elabox-[0-9a-f]{16}$/);
      expect(socketPath).toMatch(/^\\\\\.\\pipe\\elabox-[0-9a-f]{16}$/);
    } else {
      expect(resolveSocketPath(short)).toBe(join(short, DATA_DIR, "rpc.sock"));
      expect(Buffer.byteLength(socketPath)).toBeLessThan(104);
      expect(socketPath.startsWith(tmpdir())).toBe(true);
      expect(statSync(dirname(socketPath)).mode & 0o777).toBe(0o700);
    }

    const env = await setup();
    const app = await createApp({ notesDir: deep, baseUrl: env.fake.url, apiKey: OWNER_KEY, ...nodeNet });
    const server = await listen(app, { webDir: join(deep, "no-web"), socketPath });
    stop = async () => {
      await server.close();
      app.close();
      env.app.close();
      await env.fake.stop();
    };
    if (process.platform !== "win32") expect(statSync(server.socketPath).mode & 0o777).toBe(0o600);
    const r = await req({ socketPath: server.socketPath, path: "/rpc", method: "POST", body: rpc("notes.list", {}) });
    expect(JSON.parse(r.body)).toEqual({ ok: true, result: [] });
  });

  test("concurrent listen() calls on the same socketPath serialize atomically without unlinking the winner's socket", async () => {
    const a = await setup();
    const b = await setup();
    const sharedSock =
      process.platform === "win32" ? resolveSocketPath(tempWorkspace()) : join(tempWorkspace(), "shared-rpc.sock");
    const results = await Promise.allSettled([
      listen(a.app, { webDir: join(a.root, "no-web"), socketPath: sharedSock, tcp: false }),
      listen(b.app, { webDir: join(b.root, "no-web"), socketPath: sharedSock, tcp: false }),
    ]);
    const winners = results
      .filter((r): r is PromiseFulfilledResult<Listening> => r.status === "fulfilled")
      .map((r) => r.value);
    const losers = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    stop = async () => {
      for (const w of winners) await w.close();
      a.app.close();
      b.app.close();
      await a.fake.stop();
      await b.fake.stop();
    };
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const r = await req({ socketPath: sharedSock, path: "/rpc", method: "POST", body: rpc("notes.list", {}) });
    expect(JSON.parse(r.body)).toEqual({ ok: true, result: [] });
  });
});
