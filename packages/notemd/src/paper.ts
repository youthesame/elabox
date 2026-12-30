import type { PaperInfo } from "@elabox/protocol";

/** A paper named by its DOI or arXiv id. `key` is the same however it was written. */
export interface PaperRef {
  kind: "doi" | "arxiv";
  id: string;
  key: string;
  url: string;
}

const MAX_PAPER_TEXT = 512;
const DOI_RE = /^10\.\d{4,9}\/[-._;()/:<>[\]+~a-z0-9]+$/i;
const ARXIV_RE = /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?$/i;
const CLOSES: Record<string, string> = { ")": "(", "]": "[", ">": "<" };

/** `s` without the punctuation of the sentence it stood in; a bracket opened within it stays. */
function bare(s: string): string {
  const tally: Record<string, number> = { "(": 0, ")": 0, "[": 0, "]": 0, "<": 0, ">": 0 };
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c in tally) tally[c]!++;
  }
  let end = s.length;
  while (end > 0) {
    const last = s[end - 1]!;
    const open = CLOSES[last];
    if (/[.,;:]/.test(last)) {
      end--;
    } else if (open && tally[last]! > tally[open]!) {
      tally[last]!--;
      end--;
    } else break;
  }
  return s.slice(0, end);
}

/** The host is asked with the key: it may be no longer than any text of a paper. */
const named = (kind: PaperRef["kind"], id: string, key: string, url: string): PaperRef | null =>
  key.length <= MAX_PAPER_TEXT ? { kind, id, key, url } : null;
/** `bare` took the dots off a last `/.` or `/..`, so an id that ends in `/` is refused like one with such a segment. */
const doi = (id: string) =>
  DOI_RE.test(id) && !/\/(?:\.{1,2}\/|$)/.test(id)
    ? named("doi", id, `doi:${id.toLowerCase()}`, `https://doi.org/${encodeURI(id)}`)
    : null;
const arxiv = (id: string) =>
  ARXIV_RE.test(id) ? named("arxiv", id, `arxiv:${id}`, `https://arxiv.org/abs/${id}`) : null;

/** The paper that a bare identifier names: `10.…`, `doi:10.…` or `arXiv:…`. */
export function paperId(text: string): PaperRef | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_PAPER_TEXT) return null;
  const id = bare(trimmed);
  const preprint = /^arxiv:\s*(.+)$/i.exec(id);
  return preprint ? arxiv(preprint[1]!) : doi(id.replace(/^doi:\s*/i, ""));
}

/** The paper that a link or a bare identifier leads to; `null` for any other text or address. */
export function paperRef(text: string): PaperRef | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_PAPER_TEXT) return null;
  const url = /^https?:\/\/(?:www\.)?((?:dx\.)?doi\.org|arxiv\.org)\/([^?#]+)/i.exec(trimmed);
  if (!url) return paperId(trimmed);
  let path: string;
  try {
    path = bare(decodeURIComponent(url[2]!));
  } catch {
    return null;
  }
  return /doi/i.test(url[1]!) ? doi(path) : arxiv(/^(?:abs|pdf|html)\/(.+?)(?:\.pdf)?$/i.exec(path)?.[1] ?? "");
}

/** `Authors, "Title", Venue (Year). URL`, as far as it is known. */
export function citation({ url }: PaperRef, { authors, title, venue, year }: PaperInfo): string {
  const where = [venue, year && `(${year})`].filter(Boolean).join(" ");
  return `${[authors, `"${title}"`, where].filter(Boolean).join(", ")}. ${url}`;
}
