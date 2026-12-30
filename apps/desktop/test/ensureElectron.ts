import { createRequire } from "node:module";

/** Ensure the Electron binary is extracted once in the main process before parallel test workers start. */
export default function ensureElectron() {
  createRequire(import.meta.url)("electron");
}
