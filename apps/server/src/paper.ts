import { decodeEntities, type PaperRef } from "@elabox/notemd";
import { limiter, type PaperInfo } from "@elabox/protocol";
import { all, first, own, parseXml } from "./office.ts";
import type { Transport } from "./transport.ts";

/** Whom a paper is asked about: the registries, and no address that a note or an answer names. */
const HOSTS = new Set([
  "doi.org",
  "dx.doi.org",
  "api.crossref.org",
  "api.datacite.org",
  "data.datacite.org",
  "data.crosscite.org",
  "japanlinkcenter.org",
  "api.japanlinkcenter.org",
  "data.medra.org",
  "export.arxiv.org",
]);
const MAX_HOPS = 5;
const TOTAL_MS = 8000;
const MAX_BYTES = 512 * 1024;
const CSL = "application/vnd.citationstyles.csl+json";

const KNOWN_MS = 30 * 86_400_000;
const UNKNOWN_MS = 3_600_000;

const MAX_TITLE = 400;
const MAX_ABSTRACT = 1200;
const MAX_AUTHORS = 10;
const MAX_NAME = 120;

/** `null`: an address that is not to be asked, or a redirect to one. */
async function ask(transport: Transport, start: string, accept: string): Promise<Response | null> {
  const signal = AbortSignal.timeout(TOTAL_MS);
  let url = new URL(start);
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    // `host` has the port, when it is not the usual one
    if (url.protocol !== "https:" || !HOSTS.has(url.host)) return null;
    const res = await transport(url.href, {
      headers: { Accept: accept, "User-Agent": "citation-lookup" },
      redirect: "manual",
      signal,
      maxBytes: MAX_BYTES,
    });
    if (res.status < 300 || res.status > 399) return res;
    await res.body?.cancel();
    const to = URL.parse(res.headers.get("location") ?? "", url.href);
    if (!to) return null;
    url = to;
  }
  return null;
}

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max).trimEnd()}…` : s);
const line = (s: string, max: number) => cut(s.replace(/\s+/g, " ").trim(), max);
/** Plain text of what publishers write as JATS, MathML or HTML, some of them with the tags escaped once more. */
export function plain(s: unknown, max: number): string {
  if (typeof s !== "string") return "";
  // the markup around `max` characters is not much longer than this; a tag or entity cut in two is left out
  const most = max * 8 + 4096;
  const raw = s.length > most ? s.slice(0, most).replace(/<[^<>]*$|&[^;&\s<]*$/, "") : s;
  const text = decodeEntities(
    raw
      .replace(/<(jats:)?title>\s*(abstract|summary)\s*<\/\1title>/gi, "")
      .replace(/<\/?(?:jats:)?(?:p|sec|title|list-item|list|br|div)(?=[\s/>])[^<>]*>/gi, " ")
      .replace(/<\/?[a-z][^<>]*>/gi, ""),
  ).replace(/<\/?(?:i|b|em|strong|sub|sup|scp|(?:jats|mml):[a-z-]+)(?=[\s/>])[^<>]*>/gi, "");
  return line(text, max);
}

const names = (all: string[]) => {
  const known = all.map((name) => line(name, MAX_NAME)).filter(Boolean);
  return cut(known.slice(0, MAX_AUTHORS).join(", "), MAX_TITLE) + (known.length > MAX_AUTHORS ? " et al." : "");
};

interface Csl {
  title?: string | string[];
  author?: { given?: string; family?: string; literal?: string; name?: string }[];
  "container-title"?: string | string[];
  "collection-title"?: string | string[];
  publisher?: string;
  issued?: { "date-parts"?: (string | number | null)[][]; raw?: string; literal?: string };
  abstract?: string;
}

export function ofCsl(csl: Csl): PaperInfo | null {
  const text = (v: string | string[] | undefined, max = MAX_TITLE) => plain([v].flat()[0], max);
  const title = text(csl.title);
  if (!title) return null;
  const { issued } = csl;
  const authors: string[] = [];
  for (const a of Array.isArray(csl.author) ? csl.author : []) {
    const who = text([a.given, a.family].filter(Boolean).join(" ") || (a.literal ?? a.name), MAX_NAME);
    if (who && authors.push(who) > MAX_AUTHORS) break;
  }
  return {
    title,
    authors: names(authors),
    venue: text(csl["container-title"]) || text(csl["collection-title"]) || text(csl.publisher),
    year: /\d{4}/.exec(String(issued?.["date-parts"]?.[0]?.[0] ?? issued?.raw ?? issued?.literal ?? ""))?.[0] ?? "",
    abstract: text(csl.abstract, MAX_ABSTRACT),
    doi: "",
  };
}

/** The entry of an arXiv answer; for a paper it does not have there is none, or one about the error. */
export function ofAtom(xml: string): PaperInfo | null {
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) throw new Error("the answer defines XML entities");
  const entry = first(parseXml(xml), "entry");
  if (!entry) return null;
  const text = (name: string, max: number) => {
    const el = first(entry, name);
    return line(el ? own(el) : "", max);
  };
  const title = text("title", MAX_TITLE);
  if (!title || text("id", MAX_TITLE).includes("/api/errors")) return null;
  return {
    title,
    authors: names([...all(entry, "name")].map(own)),
    venue: text("journal_ref", MAX_TITLE) || "arXiv",
    year: text("published", MAX_TITLE).slice(0, 4),
    abstract: text("summary", MAX_ABSTRACT),
    doi: text("doi", MAX_TITLE),
  };
}

/** `null` when there is nothing to know; throws when it could not be found out now. */
async function fetchPaper(transport: Transport, { kind, id }: PaperRef): Promise<PaperInfo | null> {
  const res = await (kind === "doi"
    ? ask(transport, `https://doi.org/${id.split("/").map(encodeURIComponent).join("/")}`, CSL)
    : ask(transport, `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`, "application/atom+xml"));
  if (!res) return null;
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status >= 500 || res.status === 408 || res.status === 429) throw new Error(`HTTP ${res.status}`);
    return null;
  }
  if (kind === "arxiv") return ofAtom(await res.text());
  if (!/^application\/(?:[\w.-]+\+)?json\b/i.test(res.headers.get("content-type") ?? "")) {
    await res.body?.cancel();
    return null;
  }
  return ofCsl((await res.json()) as Csl);
}

interface PaperCache {
  paper(key: string): { info: PaperInfo | null; at: number } | undefined;
  putPaper(key: string, info: PaperInfo | null, at: number): void;
}

const MAX_QUEUED = 128;

/** Looks papers up, each once however many ask, and remembers them; one known before stays known offline. */
export function paperLookup(transport: Transport, cache: PaperCache) {
  const asked = new Map<string, Promise<PaperInfo | null>>();
  // Crossref and arXiv turn away who asks for many at once
  const turn = { doi: limiter(2), arxiv: limiter(1) };
  return (ref: PaperRef): Promise<PaperInfo | null> => {
    const { key } = ref;
    const had = cache.paper(key);
    if (had && Date.now() - had.at < (had.info ? KNOWN_MS : UNKNOWN_MS)) return Promise.resolve(had.info);
    const old = had?.info ?? null;
    let answer = asked.get(key);
    if (!answer) {
      if (asked.size >= MAX_QUEUED) return Promise.resolve(old);
      answer = turn[ref.kind](() => fetchPaper(transport, ref))
        .then((found) => {
          const info = found ?? old;
          cache.putPaper(key, info, Date.now());
          return info;
        })
        .catch(() => old)
        .finally(() => asked.delete(key));
      asked.set(key, answer);
    }
    return answer;
  };
}
