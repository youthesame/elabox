import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export interface ChangeFlags {
  code: boolean;
  lean: boolean;
  crossOs: boolean;
}

const ALL: ChangeFlags = { code: true, lean: true, crossOs: true };

const DOC_ONLY = /^(docs\/|[^/]+\.md$|LICENSE$|\.gitignore$|\.ignore$)/;
const LEAN_SENSITIVE =
  /^(spec\/lean\/|packages\/protocol\/|apps\/server\/src\/kernel\.ts$|apps\/server\/test\/oracle\.ts$|(apps|packages)\/[^/]+\/test\/.*\.diff\.test\.ts$)/;
const LINUX_ONLY_TEST = /^(spec\/lean\/|apps\/web\/test\/)/;

export function classifyChanges(files: readonly string[]): ChangeFlags {
  if (files.length === 0) return ALL;

  let code = false;
  let lean = false;
  let crossOs = false;

  for (const raw of files) {
    const file = raw.trim();
    if (!file) continue;
    if (DOC_ONLY.test(file)) continue;

    // Fail open on root config, workflows, lockfiles, or root-level tests.
    if (!file.includes("/") || file.startsWith(".github/") || file.startsWith("test/")) return ALL;

    if (LEAN_SENSITIVE.test(file)) lean = true;
    if (!file.startsWith("spec/lean/")) code = true;
    if (!LINUX_ONLY_TEST.test(file)) crossOs = true;
  }

  return { code, lean, crossOs };
}

export function detectFromGit(baseSha?: string, cwd?: string): ChangeFlags {
  try {
    // On pull_request, actions/checkout@v7 with fetch-depth: 2 checks out the merge commit (HEAD^1 = base).
    const base = baseSha || "HEAD^1";
    const out = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", base, "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const files = out.split("\0").filter(Boolean);
    return classifyChanges(files);
  } catch {
    return ALL;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const isPr = process.env.GITHUB_EVENT_NAME === "pull_request";
  const flags = isPr ? detectFromGit(process.env.BASE_SHA) : ALL;
  const lines = [`code=${flags.code}`, `lean=${flags.lean}`, `cross_os=${flags.crossOs}`];
  console.log(lines.join(" "));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
}
