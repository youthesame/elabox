import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

interface ParsedManifest {
  version: string;
  header: string[];
  items: string[];
  footer: string[];
}

function parseManifest(text: string, label: string): ParsedManifest {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const filesIdx = lines.findIndex((l) => l === "files:");
  if (filesIdx === -1) throw new Error(`${label}: missing files: section`);

  let endIdx = filesIdx + 1;
  while (endIdx < lines.length && (lines[endIdx]!.startsWith("  ") || lines[endIdx] === "")) endIdx++;

  const items: string[][] = [];
  for (const line of lines.slice(filesIdx + 1, endIdx)) {
    if (line.startsWith("  - ")) items.push([line]);
    else if (line.startsWith("  ") && items.length > 0) items[items.length - 1]!.push(line);
  }
  if (items.length === 0) throw new Error(`${label}: empty files: section`);

  const versionLine = lines.find((l) => l.startsWith("version:"));
  if (!versionLine) throw new Error(`${label}: missing version`);

  return {
    version: versionLine.slice("version:".length).trim(),
    header: lines.slice(0, filesIdx + 1),
    items: items.map((block) => block.join("\n")),
    footer: lines.slice(endIdx).filter((l, i, arr) => i < arr.length - 1 || l !== ""),
  };
}

export function mergeMacManifests(primaryText: string, ...extraTexts: string[]): string {
  const primary = parseManifest(primaryText, "primary");
  const seenUrls = new Set<string>();
  const mergedItems: string[] = [];

  for (const parsed of [primary, ...extraTexts.map((t, i) => parseManifest(t, `extra#${i + 1}`))]) {
    if (parsed.version !== primary.version) {
      throw new Error(`version mismatch: ${primary.version} vs ${parsed.version}`);
    }
    for (const item of parsed.items) {
      const urlMatch = /^\s*-\s*url:\s*(.+)$/m.exec(item);
      const url = urlMatch ? urlMatch[1]!.trim() : item;
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      mergedItems.push(item);
    }
  }

  return [...primary.header, ...mergedItems, ...primary.footer, ""].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [outPath, ...inputs] = process.argv.slice(2);
  if (!outPath || inputs.length < 2) {
    console.error("usage: node .github/scripts/merge-mac-manifest.ts <out.yml> <x64.yml> <arm64.yml>");
    process.exit(1);
  }
  const merged = mergeMacManifests(...(inputs.map((p) => readFileSync(p, "utf8")) as [string, ...string[]]));
  writeFileSync(outPath, merged);
}
