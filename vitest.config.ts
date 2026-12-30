import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// no test may read or write the user's own config.json
process.env.ELABOX_CONFIG_DIR = mkdtempSync(join(tmpdir(), "elabox-config-"));

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: ["{apps,packages}/*/test/**/*.test.ts", "test/**/*.test.ts"],
          exclude: ["apps/web/**", "apps/desktop/**", "**/*.diff.test.ts", "**/*.live.test.ts", "**/node_modules/**"],
          testTimeout: 60_000,
        },
      },
      {
        test: {
          name: "desktop",
          environment: "node",
          globalSetup: ["apps/desktop/test/ensureElectron.ts"],
          include: ["apps/desktop/test/**/*.test.ts"],
          testTimeout: 60_000,
        },
      },
      {
        test: {
          name: "lean",
          environment: "node",
          include: ["{apps,packages}/*/test/**/*.diff.test.ts"],
          testTimeout: 60_000,
        },
      },
      {
        test: {
          name: "web",
          environment: "jsdom",
          include: ["apps/web/test/**/*.test.{ts,tsx}"],
          testTimeout: 60_000,
          css: { include: [/prose\.css/] }, // embedded as text; any other stylesheet is blanked
        },
      },
      {
        test: {
          name: "contract-live",
          environment: "node",
          include: ["{apps,packages}/*/test/**/*.live.test.ts"],
          testTimeout: 120_000,
        },
      },
    ],
  },
});
