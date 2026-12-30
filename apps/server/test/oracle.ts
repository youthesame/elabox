/** `lake exe oracle` as a JSONL subprocess: one request line in, one answer line out, in order. */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ORACLE = fileURLToPath(new URL("../../../spec/lean/.lake/build/bin/oracle", import.meta.url));

export class Oracle {
  private proc = spawn(ORACLE, [], { stdio: ["pipe", "pipe", "inherit"] });
  private waiting: ((line: string) => void)[] = [];
  constructor() {
    createInterface({ input: this.proc.stdout }).on("line", (l) => this.waiting.shift()?.(l));
  }
  /** `relay: true` runs `relayStep` instead of the Publish/Outbox/Steps kernel. */
  run<S, E, F>(state: S, events: E[], relay = false): Promise<{ state: S; effects: F[] }[]> {
    return new Promise((resolve, reject) => {
      this.waiting.push((line) => {
        const out = JSON.parse(line);
        if (!Array.isArray(out)) reject(new Error(`oracle: ${line}`));
        else resolve(out);
      });
      const trace = { state, events };
      this.proc.stdin.write(JSON.stringify(relay ? { relay: trace } : trace) + "\n");
    });
  }
  close() {
    this.proc.stdin.end();
  }
}

/** Structural equality on JSON-shaped data, ignoring prototypes (`fc.record` builds null-prototype objects). */
export function jsonEq(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!(i in a && i in b && jsonEq(a[i], b[i]))) return false;
    return true;
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(b)) return false;
  const ka = Object.keys(a);
  return (
    ka.length === Object.keys(b).length &&
    ka.every((k) => Object.hasOwn(b, k) && jsonEq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}
