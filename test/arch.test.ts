/**
 * Import DAG, enforced on source text:
 *   protocol ← notemd ← web          (browser side: isomorphic, no Node, no SQLite, no credentials)
 *   protocol ← notemd ← server       (only the server talks to eLabFTW and holds the API key)
 *   protocol ← server ← desktop      (thin Electron shell: Chromium net injected, never undici)
 *   protocol ← relay-worker          (Cloudflare Worker: workerd only — no apps, Node, undici or SQLite drivers)
 *   testkit is test-only; packages never import apps.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import {
  MAX_ASSET,
  RELAY_EVENTS,
  REMOTE_ACCESS,
  SOCKET_METHODS,
  allowedRemotely,
} from "../packages/protocol/src/index.ts";
import { TOOLS } from "../apps/server/src/mcp.ts";

const ROOT = resolve(import.meta.dirname, "..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === "node_modules" || n === "dist" ? [] : sources(p);
    return /\.(ts|tsx)$/.test(n) ? [p] : [];
  });
}

function stripJsComments(src: string): string {
  // Strip `//` and `/* ... */` comments while preserving string/template literals so comment apostrophes never spoof `import`/`export`
  return src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, (m) =>
    m.startsWith("/") ? " " : m,
  );
}

const imports = (file: string) =>
  [
    ...stripJsComments(readFileSync(file, "utf8")).matchAll(
      /(?:^|[\s;])import\s+(?:[\s\S]*?\s+from\s*)?["']([^"']+)["']|(?:^|[\s;])export\s+(?:\*|\{[\s\S]*?\})\s+from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/gm,
    ),
  ].map((m) => m[1] ?? m[2] ?? m[3]!);

function violations(pkgDir: string, forbidden: RegExp[]) {
  return sources(join(ROOT, pkgDir, "src")).flatMap((f) =>
    imports(f)
      .filter(
        (s) =>
          forbidden.some((r) => r.test(s)) ||
          (s.startsWith(".") && !resolve(f, "..", s).startsWith(join(ROOT, pkgDir))),
      )
      .map((s) => `${relative(ROOT, f)} → ${s}`),
  );
}

const NODE = /^node:|^(fs|path|os|http|https|net|crypto|child_process|sqlite)$/;
const SERVER_ONLY = /^@elabox\/(server|desktop|testkit)$|undici|sqlite|^electron$/;

describe("import DAG", () => {
  test("apps/web never imports apps/server, apps/desktop, Electron, Node built-ins, SQLite or the HTTP client", () => {
    expect(violations("apps/web", [NODE, SERVER_ONLY])).toEqual([]);
  });

  test("the isomorphic packages (protocol, notemd) stay browser-safe", () => {
    expect(violations("packages/protocol", [NODE, /^@elabox\//, SERVER_ONLY])).toEqual([]);
    expect(violations("packages/notemd", [NODE, /^@elabox\/(?!protocol$)/, SERVER_ONLY])).toEqual([]);
  });

  test("packages never import apps; the server never imports the web app or testkit", () => {
    for (const p of ["packages/protocol", "packages/notemd", "packages/testkit", "packages/relay-worker"])
      expect(violations(p, [/^@elabox\/(server|web|desktop)$/])).toEqual([]);
    expect(violations("apps/server", [/^@elabox\/(web|desktop|testkit)$/, /^electron$/])).toEqual([]);
  });

  test("apps/desktop reaches the domain only through @elabox/server, and the network only through Chromium", () => {
    expect(violations("apps/desktop", [/^@elabox\/(web|testkit)$/, /undici/, /sqlite/])).toEqual([]);
  });

  test("packages/relay-worker runs on workerd alone: no apps, Node built-ins, undici or SQLite drivers", () => {
    expect(violations("packages/relay-worker", [NODE, /^@elabox\/(?!protocol(\/|$))/, /undici/, /sqlite/])).toEqual([]);
  });

  test("no credentials in the browser bundle sources", () => {
    const hits = sources(join(ROOT, "apps/web/src")).filter((f) =>
      /ELAB_API_KEY|apiKey|api_key|Authorization/i.test(readFileSync(f, "utf8")),
    );
    expect(hits.map((f) => relative(ROOT, f))).toEqual([]);
  });

  test("the scanner itself sees imports (guards against a vacuous pass)", () => {
    expect(violations("apps/server", [NODE]).length).toBeGreaterThan(0);
    expect(violations("apps/desktop", [/^electron$/]).length).toBeGreaterThan(0);
  });
});

function leanFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === ".lake" ? [] : leanFiles(p);
    return n.endsWith(".lean") ? [p] : [];
  });
}

function stripLeanComments(src: string): string {
  // Remove nested `/- ... -/` block comments, `--` line comments, and string literals
  let out = "",
    i = 0,
    depth = 0;
  while (i < src.length) {
    if (depth > 0) {
      if (src.startsWith("/-", i)) {
        depth++;
        i += 2;
      } else if (src.startsWith("-/", i)) {
        depth--;
        i += 2;
        if (depth === 0) out += " ";
      } else i++;
    } else if (src.startsWith("/-", i)) {
      depth = 1;
      i += 2;
    } else if (src.startsWith("--", i)) {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (src[i] === '"') {
      out += " ";
      i++;
      while (i < src.length && src[i] !== '"') i += src[i] === "\\" ? 2 : 1;
      i++;
    } else out += src[i++];
  }
  return out;
}

describe("mechanically enforced architectural invariants", () => {
  test("every Lean 4 specification and theorem compiles with zero `sorry` and zero custom `axiom`", () => {
    expect(stripLeanComments("private/- separator -/axiom sample : False")).toMatch(/\b(sorry|axiom)\b/);
    const files = leanFiles(join(ROOT, "spec/lean"));
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const f of files) {
      const code = stripLeanComments(readFileSync(f, "utf8"));
      expect(code, relative(ROOT, f)).not.toMatch(/\b(sorry|axiom)\b/);
    }
  });

  test("MCP tools are local-draft-only: never approve/resolve Publish, never touch relay admin, and never mutate remote Steps", () => {
    const mcpSrc = readFileSync(join(ROOT, "apps/server/src/mcp.ts"), "utf8");
    expect(mcpSrc).not.toMatch(/publish\.(approve|resolve)|relay\./);
    expect(TOOLS.map((t) => t.name)).not.toEqual(expect.arrayContaining(["publish_approve", "publish_resolve"]));
    expect(TOOLS.filter((t) => /delete/i.test(t.name))).toEqual([]); // no AI client deletes notes
  });

  test("remote access is pinned: what every paired device may read, and what no remote device ever calls", () => {
    const of = (access: string) =>
      Object.entries(REMOTE_ACCESS)
        .filter(([, a]) => a === access)
        .map(([m]) => m)
        .sort();
    expect(of("read")).toEqual([
      "asset.get",
      "asset.office",
      "asset.peek",
      "attachments.list",
      "bookings.list",
      "cards",
      "catalog",
      "comments.list",
      "notes.list",
      "notes.open",
      "papers",
      "publish.status",
      "remote.list",
      "remote.view",
      "search",
      "session.info",
      "steps.list",
    ]);
    expect(of("host")).toEqual([
      "companion.installSkill",
      "companion.open",
      "companion.status",
      "config.get",
      "config.set",
      "direct.invite",
      "direct.set",
      "direct.setNode",
      "direct.status",
      "files.mkdir",
      "files.ref",
      "relay.decide",
      "relay.deploy",
      "relay.disconnect",
      "relay.pairing",
      "relay.preflight",
      "relay.revoke",
      "relay.setAccess",
      "relay.status",
      "relay.sync",
      "remote.attachment",
      "ui.here",
      "ui.openReview",
      "ui.report",
    ]);
    expect(of("operate")).toEqual(
      expect.arrayContaining([
        "bookings.create",
        "bookings.delete",
        "bookings.update",
        "files.fresh",
        "history.get", // what was deleted from a note is not for a device that may only read it
        "history.list",
        "history.seal",
        "notes.delete",
        "notes.duplicate",
        "steps.removeLocal",
      ]),
    );
    for (const m of of("read")) expect(allowedRemotely(m, "read"), m).toBe(true);
    for (const m of of("operate"))
      expect([allowedRemotely(m, "read"), allowedRemotely(m, "operate")], m).toEqual([false, true]);
    for (const m of [...of("host"), "toString", "__proto__", "nope"])
      expect(allowedRemotely(m, "operate"), m).toBe(false);
  });

  test("socket allowlist refuses upstream Publish mutations, relay admin, companion launch, and GUI spoofing", () => {
    expect([...SOCKET_METHODS]).toEqual([
      "session.info",
      "ui.here",
      "ui.openReview",
      "notes.list",
      "notes.open",
      "notes.save",
      "notes.append",
      "notes.create",
      "notes.setMeta",
      "files.list",
      "files.ref",
      "files.mkdir",
      "asset.put",
      "remote.list",
      "remote.refresh",
      "remote.view",
      "remote.duplicate",
      "remote.pin",
      "remote.unpin",
      "remote.pinNoteLinks",
      "remote.attachment",
      "search",
      "catalog",
      "publish.review",
      "publish.status",
      "steps.list",
      "steps.addLocal",
      "steps.removeLocal",
      "steps.set",
      "attachments.list",
      "comments.list",
    ]);
    for (const forbidden of [
      "notes.delete",
      "notes.duplicate",
      "publish.approve",
      "publish.resolve",
      "relay.status",
      "relay.deploy",
      "relay.pairing",
      "relay.decide",
      "relay.revoke",
      "companion.status",
      "companion.open",
      "companion.installSkill",
      "ui.report",
      "config.get",
      "config.set",
      "relay.setAccess",
      "direct.status",
      "direct.set",
      "direct.setNode",
      "direct.invite",
      "asset.get",
      "asset.office",
      "asset.peek",
      "cards",
      "papers",
      "files.fresh",
      "history.list",
      "history.get",
      "history.seal",
      "bookings.list",
      "bookings.create",
      "bookings.update",
      "bookings.delete",
    ]) {
      expect(SOCKET_METHODS as readonly string[]).not.toContain(forbidden);
    }
  });

  test("relay event allowlist only forwards safe domain change events (never host-local UI or relay admin events)", () => {
    expect([...RELAY_EVENTS]).toEqual(["notes.changed", "file.changed", "remote.changed", "publish.changed"]);
    expect(RELAY_EVENTS as readonly string[]).not.toContain("files.fresh");
  });

  test("no workspace package depends on wrangler (direct Cloudflare REST deployment only)", () => {
    const pkgs = [
      "package.json",
      ...["apps", "packages"].flatMap((d) => readdirSync(join(ROOT, d)).map((n) => `${d}/${n}/package.json`)),
    ];
    for (const p of pkgs) {
      const j = JSON.parse(readFileSync(join(ROOT, p), "utf8")) as Record<string, Record<string, string> | undefined>;
      const deps = Object.keys({
        ...j.dependencies,
        ...j.devDependencies,
        ...j.peerDependencies,
        ...j.optionalDependencies,
      });
      expect(deps, p).not.toContain("wrangler");
    }
  });

  test("production sources target eLabFTW 6.x content_type: 1 HTML only (zero legacy content_type: 2 branches)", () => {
    const dirs = [
      "apps/server/src",
      "apps/web/src",
      "apps/desktop/src",
      "packages/protocol/src",
      "packages/notemd/src",
      "packages/relay-worker/src",
    ];
    const bad = dirs
      .flatMap((d) => sources(join(ROOT, d)))
      .filter((f) => /content_type\s*:\s*2\b/.test(readFileSync(f, "utf8")));
    expect(bad.map((f) => relative(ROOT, f))).toEqual([]);
  });

  test("the interface speaks in short plain words: no asides in brackets", () => {
    const literals = (f: string) =>
      stripJsComments(readFileSync(f, "utf8"))
        .split("\n")
        .filter((line) => /（[^）]*）|\((コピー|任意|推奨)\)/.test(line))
        .map((line) => `${relative(ROOT, f)}: ${line.trim()}`);
    const dirs = ["apps/web/src", "apps/server/src", "apps/desktop/src"];
    expect(dirs.flatMap((d) => sources(join(ROOT, d))).flatMap(literals)).toEqual([]);
  });

  test("relay asset budget stays within the 7 MiB SQLite Durable Object row limit", () => {
    expect(MAX_ASSET).toBeLessThanOrEqual(7 * 1024 * 1024);
    // the built app (`pnpm build`): the relay takes every file of it, one request each
    const dist = join(ROOT, "apps/web/dist");
    const files = readdirSync(dist, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    const sizes = files.map((f) => [f.name, statSync(join(f.parentPath, f.name)).size] as const);
    expect(sizes.filter(([, size]) => size >= MAX_ASSET)).toEqual([]);
    expect(sizes.length).toBeLessThan(120);
    // what draws structures and PDFs is loaded with the first one, not with the app
    const index = readFileSync(join(dist, "index.html"), "utf8");
    for (const chunk of [/^3Dmol/, /^pdf\.min/, /^pdf\.worker.*\.mjs$/, /^pdfData/]) {
      const [name] = sizes.find(([n]) => chunk.test(n)) ?? [];
      expect(name, String(chunk)).toBeDefined();
      expect(index).not.toContain(name!);
    }
  });
});
