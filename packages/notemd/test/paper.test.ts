import { describe, expect, test } from "vitest";
import { citation, paperId, paperRef } from "../src/index.ts";

const SICI = "10.1002/(SICI)1521-3773(19981231)37:24<3387::AID-ANIE3387>3.0.CO;2-P";

describe("papers", () => {
  test("a DOI is the same paper as a link, with its prefix or alone, in any case", () => {
    const doi = { kind: "doi", id: "10.1021/JACS.5b01601", key: "doi:10.1021/jacs.5b01601" };
    for (const text of [
      "https://doi.org/10.1021/JACS.5b01601",
      "http://dx.doi.org/10.1021/JACS.5b01601",
      "https://doi.org/10.1021%2FJACS.5b01601?ref=x#abstract",
      "doi:10.1021/JACS.5b01601",
      "DOI: 10.1021/JACS.5b01601.",
      "  10.1021/JACS.5b01601),\n",
    ])
      expect(paperRef(text), text).toEqual({ ...doi, url: "https://doi.org/10.1021/JACS.5b01601" });
  });

  test("brackets that belong to a DOI stay, those of the sentence around it go", () => {
    expect(paperRef(SICI)?.id).toBe(SICI);
    expect(paperRef(paperRef(SICI)!.url)?.id).toBe(SICI);
    expect(paperRef(`https://doi.org/${encodeURIComponent(SICI)}`)?.id).toBe(SICI);
    expect(paperRef("10.1016/0022-3697(63)90000-1).")?.id).toBe("10.1016/0022-3697(63)90000-1");
    expect(paperRef("10.1016/S0022(63)")?.id).toBe("10.1016/S0022(63)");
  });

  test("arXiv: new and old ids, versions, abstract pages, HTML and PDFs", () => {
    const id = (text: string) => paperRef(text)?.id;
    expect(paperRef("arXiv:1706.03762v7")).toEqual({
      kind: "arxiv",
      id: "1706.03762v7",
      key: "arxiv:1706.03762v7",
      url: "https://arxiv.org/abs/1706.03762v7",
    });
    expect(id("https://arxiv.org/abs/2401.12345")).toBe("2401.12345");
    expect(id("https://arxiv.org/html/2401.12345v1")).toBe("2401.12345v1");
    expect(id("https://arxiv.org/pdf/2401.12345v2.pdf")).toBe("2401.12345v2");
    expect(id("https://arxiv.org/pdf/hep-th/9901001")).toBe("hep-th/9901001");
    expect(id("arxiv:math.GT/0309136v1")).toBe("math.GT/0309136v1");
    expect(id("10.1000/abc~1")).toBe("10.1000/abc~1");
  });

  test("a key names itself, and nothing else (including dot-segments or oversized payloads) is taken for a paper", () => {
    for (const text of [SICI, "arXiv:math.GT/0309136"]) {
      const { key } = paperRef(text)!;
      expect(paperId(key)?.key).toBe(key);
    }
    expect(paperId("https://doi.org/10.1021/x")).toBeNull();
    const t0 = performance.now();
    expect(paperId(`doi:10.1234/${")".repeat(100_000)}`)).toBeNull();
    expect(paperRef(`https://doi.org/10.1234/${")".repeat(100_000)}`)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(50);
    for (const text of [
      "",
      "10.5",
      "10.1021/",
      "10.1021/.",
      "10.1021/..",
      "10.1234/../../evil",
      "https://doi.org/10.1234/../evil",
      "10.1021/a b",
      "see 10.1021/x",
      "2401.12345",
      "https://example.org/10.1021/x",
      "https://doi.org.evil.example/10.1021/x",
      "https://evil.example/?u=https://doi.org/10.1021/x",
      "https://user@evil.example/doi.org/10.1021/x",
      "https://doi.org/",
      "https://doi.org/10.1021/%E0%A4%A",
      "https://arxiv.org/list/cs/new",
      "file:///10.1021/x",
      "experiments/3",
    ])
      expect(paperRef(text), text).toBeNull();
  });

  test("an id that ends in `/`, `/.` or `/..` is no paper, though the dot of a sentence is taken off", () => {
    for (const path of ["a/..", "a/.", "a/", "a/..).", "a/./b", "a/../b", "a/%2E%2E", "a/%2e"]) {
      expect(paperRef(`https://doi.org/10.1234/${path}`), path).toBeNull();
      expect(paperRef(`doi:10.1234/${decodeURIComponent(path)}`), path).toBeNull();
    }
    for (const said of ["a.", "a...", "a),", "a"])
      expect(paperRef(`https://doi.org/10.1234/${said}`)?.key, said).toBe("doi:10.1234/a");
    expect(paperRef("10.1234/a..b/.c")?.id).toBe("10.1234/a..b/.c");
  });

  test("no key is longer than the host takes", () => {
    for (let length = 500; length <= 520; length++) {
      const id = "10.1234/".padEnd(length, "a");
      for (const text of [id, `doi:${id}`, `https://doi.org/${id}`]) {
        const key = paperRef(text)?.key;
        if (key) expect([key.length <= 512, paperId(key)?.key]).toEqual([true, key]);
      }
      expect(paperRef(id)?.key.length).toBe(length <= 508 ? length + 4 : undefined);
    }
    expect(paperRef(`${"a".repeat(498)}/9901001`)).toBeNull();
    expect(paperRef(`https://arxiv.org/abs/${"a".repeat(480)}/9901001`)?.key.length).toBe(494);
    expect(paperId(`arXiv:${"a".repeat(499)}/9901001`)).toBeNull();
  });

  test("a citation says what is known", () => {
    const info = { title: "T", authors: "A. One, B. Two", venue: "J. Test", year: "2020", abstract: "", doi: "" };
    const ref = paperRef("10.1021/x")!;
    expect(citation(ref, info)).toBe('A. One, B. Two, "T", J. Test (2020). https://doi.org/10.1021/x');
    expect(citation(ref, { ...info, authors: "", venue: "", year: "" })).toBe('"T". https://doi.org/10.1021/x');
  });
});
