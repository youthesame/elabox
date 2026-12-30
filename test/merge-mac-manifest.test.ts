import { describe, expect, test } from "vitest";
import { parse } from "../packages/notemd/node_modules/yaml/dist/index.js";
import { mergeMacManifests } from "../.github/scripts/merge-mac-manifest.ts";

const X64 = `version: 0.1.0-alpha.1
files:
  - url: elabox-0.1.0-alpha.1-x64.zip
    sha512: x64ziphash==
    size: 226988980
    blockMapSize: 237507
  - url: elabox-0.1.0-alpha.1-x64.dmg
    sha512: x64dmghash==
    size: 231720165
path: elabox-0.1.0-alpha.1-x64.zip
sha512: x64ziphash==
releaseDate: '2026-12-30T04:04:08.968Z'
`;

const ARM64 = `version: 0.1.0-alpha.1
files:
  - url: elabox-0.1.0-alpha.1-arm64.zip
    sha512: arm64ziphash==
    size: 216434837
  - url: elabox-0.1.0-alpha.1-arm64.dmg
    sha512: arm64dmghash==
    size: 221028121
path: elabox-0.1.0-alpha.1-arm64.zip
sha512: arm64ziphash==
releaseDate: '2026-12-30T04:04:12.000Z'
`;

describe("mergeMacManifests", () => {
  test("merges x64 and arm64 electron-builder manifests into valid latest-mac.yml", () => {
    const merged = mergeMacManifests(X64, ARM64);
    const parsed = parse(merged) as {
      version: string;
      path: string;
      sha512: string;
      files: { url: string; sha512: string; size: number; blockMapSize?: number }[];
    };
    expect(parsed.version).toBe("0.1.0-alpha.1");
    expect(parsed.path).toBe("elabox-0.1.0-alpha.1-x64.zip");
    expect(parsed.sha512).toBe("x64ziphash==");
    expect(parsed.files).toEqual([
      { url: "elabox-0.1.0-alpha.1-x64.zip", sha512: "x64ziphash==", size: 226988980, blockMapSize: 237507 },
      { url: "elabox-0.1.0-alpha.1-x64.dmg", sha512: "x64dmghash==", size: 231720165 },
      { url: "elabox-0.1.0-alpha.1-arm64.zip", sha512: "arm64ziphash==", size: 216434837 },
      { url: "elabox-0.1.0-alpha.1-arm64.dmg", sha512: "arm64dmghash==", size: 221028121 },
    ]);
  });

  test("rejects manifests with mismatched versions", () => {
    expect(() => mergeMacManifests(X64, ARM64.replace("0.1.0-alpha.1", "0.2.0"))).toThrow(/version mismatch/);
  });
});
