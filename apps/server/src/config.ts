import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { UserConfig } from "@elabox/protocol";

type Env = Record<string, string | undefined>;
const home = (env: Env) => env.HOME || homedir();

/** `config.json` under `ELABOX_CONFIG_DIR` (default `~/.config/elabox`): where this user's notes and research folders are. */
export const configFile = (env: Env = process.env): string =>
  join(env.ELABOX_CONFIG_DIR || join(home(env), ".config", "elabox"), "config.json");

export const defaultNotesDir = (env: Env = process.env): string => join(home(env), "elab-notes");

export function readUserConfig(file: string): UserConfig {
  let stored: Partial<UserConfig> = {};
  try {
    stored = JSON.parse(readFileSync(file, "utf8")) as Partial<UserConfig>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`${file}: ${(e as Error).message}`);
  }
  return {
    notesDir: stored.notesDir ?? null,
    researchRoot: stored.researchRoot ?? null,
    paperLookup: stored.paperLookup ?? true,
  };
}

export function writeUserConfig(file: string, patch: Partial<UserConfig>): UserConfig {
  const next = { ...readUserConfig(file), ...patch };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, file);
  return next;
}
