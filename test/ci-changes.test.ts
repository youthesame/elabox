import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { classifyChanges, detectFromGit } from "../.github/scripts/ci-changes.ts";

describe("classifyChanges", () => {
  test("skips tests and lean for docs-only PRs", () => {
    expect(classifyChanges(["README.md", "docs/design.md"])).toEqual({
      code: false,
      lean: false,
      crossOs: false,
    });
  });

  test("skips lean and cross-OS runners for web test-only PRs", () => {
    expect(classifyChanges(["apps/web/test/app.test.tsx"])).toEqual({
      code: true,
      lean: false,
      crossOs: false,
    });
  });

  test("skips lean when changing non-kernel app code", () => {
    expect(classifyChanges(["apps/web/src/App.tsx", "apps/server/src/http.ts"])).toEqual({
      code: true,
      lean: false,
      crossOs: true,
    });
  });

  test("enables lean when changing spec/lean, protocol, kernel, oracle, or any *.diff.test.ts", () => {
    expect(classifyChanges(["spec/lean/Elabox/Kernel.lean"])).toEqual({
      code: false,
      lean: true,
      crossOs: false,
    });
    expect(classifyChanges(["apps/server/src/kernel.ts"])).toEqual({
      code: true,
      lean: true,
      crossOs: true,
    });
    expect(classifyChanges(["packages/protocol/src/index.ts"])).toEqual({
      code: true,
      lean: true,
      crossOs: true,
    });
    expect(classifyChanges(["packages/protocol/package.json"])).toEqual({
      code: true,
      lean: true,
      crossOs: true,
    });
    expect(classifyChanges(["apps/server/test/new-feature.diff.test.ts"])).toEqual({
      code: true,
      lean: true,
      crossOs: true,
    });
  });

  test("runs tests on nested .md fixtures and fails open on .gitattributes, workflows, lockfiles, and root configs", () => {
    const all = { code: true, lean: true, crossOs: true };
    expect(classifyChanges([])).toEqual(all);
    expect(classifyChanges(["package.json"])).toEqual(all);
    expect(classifyChanges([".gitattributes"])).toEqual(all);
    expect(classifyChanges([".github/workflows/ci.yml"])).toEqual(all);
    expect(classifyChanges(["test/arch.test.ts"])).toEqual(all);
    expect(classifyChanges(["packages/notemd/test/fixtures/sample.md"])).toEqual({
      code: true,
      lean: false,
      crossOs: true,
    });
  });

  test("detectFromGit uses --no-renames -z so moves into docs/, kernel renames, and non-ASCII .lean paths are caught", () => {
    const repo = mkdtempSync(join(tmpdir(), "elabox-ci-changes-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    git("init");
    git("config", "user.email", "ci@example.com");
    git("config", "user.name", "CI");
    mkdirSync(join(repo, "apps/server/src"), { recursive: true });
    mkdirSync(join(repo, "docs"), { recursive: true });
    mkdirSync(join(repo, "spec/lean"), { recursive: true });
    writeFileSync(join(repo, "apps/server/src/mcp.ts"), "export const x = 1;\n");
    writeFileSync(join(repo, "apps/server/src/kernel.ts"), "export const k = 1;\n");
    git("add", "-A");
    git("commit", "-m", "base");

    // 1. Moving source code into docs/ must NOT look docs-only
    renameSync(join(repo, "apps/server/src/mcp.ts"), join(repo, "docs/mcp.md"));
    git("add", "-A");
    git("commit", "-m", "move code to docs");
    expect(detectFromGit("HEAD^1", repo)).toEqual({ code: true, lean: false, crossOs: true });

    // 2. Renaming kernel.ts must still trigger Lean
    renameSync(join(repo, "apps/server/src/kernel.ts"), join(repo, "apps/server/src/kernel2.ts"));
    git("add", "-A");
    git("commit", "-m", "rename kernel");
    expect(detectFromGit("HEAD^1", repo)).toEqual({ code: true, lean: true, crossOs: true });

    // 3. Non-ASCII .lean path must not be skipped due to git C-quoting
    writeFileSync(join(repo, "spec/lean/定理.lean"), "-- theorem\n");
    git("add", "-A");
    git("commit", "-m", "unicode lean");
    expect(detectFromGit("HEAD^1", repo)).toEqual({ code: false, lean: true, crossOs: false });
  });
});
