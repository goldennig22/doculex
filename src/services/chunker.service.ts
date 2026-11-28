import { and, eq } from "drizzle-orm";
import { ChunkDraft, PageText } from "../interfaces/types";
import { db } from "../db/client";
import { chunks } from "../db/schema";
// ─── Patterns ────────────────────────────────────────────────────────────────
 
// An article heading starts a line: "Article 1er", "Art.2.-", "ARTICLE 12 bis", "Article 35-1".
const ARTICLE_HEADING =
  /^[ \t]*(?:article|art\.)[ \t]*(\d+(?:-\d+)?|1er|premier)(?:[ \t]+(bis|ter|quater))?\b/gimu;
 
// A structural heading: "Livre 1 - …", "Titre 2 - …", "CHAPTER 3 …", "Section1 …",
// "TITLE 1– …", "BOOK ONE: …", "PRELIMINARY CHAPTER".
const NUM = String.raw`(?:\d+(?:er|ère)?|[ivxlc]+(?:er)?|one|two|three|four|five|six|seven|eight|nine|ten|premier|première|unique|préliminaire|preliminary)`;
const STRUCTURE = new RegExp(
  String.raw`^\s*(?:preliminary\s+)?(part|book|livre|title|titre|chapter|chapitre|section|sub-section|sous-section|paragraph|paragraphe)(?:\s*${NUM}\b|\s*$)`,
  'iu',
);
 
// Depth of each kind of heading: a new "Livre" clears the Titre/Chapitre/Section below it.
const LEVEL: Record<string, number> = {
  part: 0,
  book: 1, livre: 1,
  title: 2, titre: 2,
  chapter: 3, chapitre: 3,
  section: 4,
  'sub-section': 5, 'sous-section': 5,
  paragraph: 6, paragraphe: 6,
};
 
// Hyphenated prefixes that are real compound words: "non-commerçant" keeps its hyphen.
const KEEP_HYPHEN = new Set([
  'non', 'sous', 'co', 'auto', 'quasi', 'semi', 'vice', 'ex', 'anti', 'contre', 'extra', 'inter', 'self', 'pre', 'post',
]);
 
export const MAX_TOKENS = 800; // split an article (or a decision section) only above this size
const TARGET_TOKENS = 500; // aim for parts about this size
const MAX_GAP = 5; // largest jump between article numbers we still accept
 
// ─── Small helpers ───────────────────────────────────────────────────────────
 
export const estimateTokens = (s: string): number => Math.ceil(s.length / 4);
 
export function normalizeRef(num: string, suffix?: string): string {
  const n = /^(1er|premier)$/i.test(num) ? '1' : num;
  return suffix ? `${n} ${suffix.toLowerCase()}` : n;
}
 
// "12 bis" -> 12, "35-1" -> 35
const baseNumber = (ref: string): number => parseInt(ref, 10);
 
const isStructure = (line: string): boolean => STRUCTURE.test(line);
 
// A title line under a structural heading: "DEFINITION OF THE COMPANY".
// All capitals, not a bare page number or roman numeral ("117", "IV").
const isCapsTitle = (line: string): boolean => {
  const l = line.trim();
  return (
    l.length > 2 &&
    l.length <= 150 &&
    /\p{Lu}/u.test(l) &&
    !/\p{Ll}/u.test(l) &&
    !/^[\dIVXLC\s.\-–]+$/.test(l)
  );
};
 
// A short title under a structural line: "Registered capital" (no final punctuation).
const isShortTitle = (line: string): boolean => {
  const l = line.trim();
  return l.length >= 2 && l.length <= 120 && /^\p{Lu}/u.test(l) && !/[.;:,]$/.test(l);
};
 
/** Text shown to the embedding model: the section path gives the article its context. */
export const embeddingText = (c: Pick<ChunkDraft, 'sectionPath' | 'content'>): string =>
  c.sectionPath ? `${c.sectionPath}\n${c.content}` : c.content;
 
// ─── Page cleaning ───────────────────────────────────────────────────────────
 
/** How the document itself writes words, to decide a hyphen at a line end ("ex-⏎ploité" vs "extra-⏎judicial"). */
export type DocumentWords = {
  /** Every word, lower-cased. */
  joined: ReadonlySet<string>;
  /** Every "word-word" written inside a line, lower-cased. */
  hyphenated: ReadonlySet<string>;
};
const NO_WORDS: DocumentWords = { joined: new Set(), hyphenated: new Set() };

/** Collects the document's words from its raw pages (a line-end break never forms a word or a "word-word" here). */
export function documentWords(pages: PageText[]): DocumentWords {
  const text = pages.map((p) => p.text).join('\n').toLowerCase();
  return {
    joined: new Set(text.match(/\p{L}+/gu)),
    hyphenated: new Set(text.match(/\p{L}+-\p{L}+/gu)),
  };
}

/**
 * "word-⏎next": keeps the hyphen if the document writes "word-next" inside a line, joins if it writes
 * "wordnext", and otherwise keeps it only after a compound prefix (KEEP_HYPHEN: "non-⏎commerçantes").
 */
function hyphenAtLineEnd(word: string, next: string, words: DocumentWords): string {
  const w = word.toLowerCase(), n = next.toLowerCase();
  if (words.hyphenated.has(`${w}-${n}`)) return `${word}-${next}`;
  if (words.joined.has(w + n)) return word + next;
  return KEEP_HYPHEN.has(w) ? `${word}-${next}` : word + next;
}

/**
 * Fixes PDF artefacts: bullet glyphs and words cut by a hyphen at the end of a line.
 * `words` (documentWords) lets the document decide each hyphen; without it, only the prefix rule applies.
 */
export function cleanPageText(text: string, words: DocumentWords = NO_WORDS): string {
  return text
    .replace(/\r\n?/g, '\n')
    // NUL and other control characters: Postgres rejects 0x00 in text columns
    .replace(/[\u0000-\u0008\u000B-\u000C\u000E-\u001F\u007F]/g, '')
    // A running header glued to the page's first line: "Adopté le 10/04/1998 à Libreville (GABON)Article 67", or
    // "(GABON)restitution", "(GABON)- soit", "(GABON)4°)" (the AUPSRVE PDF from a-mla.org: 13 articles lost, header
    // text inside 29 others). Split there, so a heading starts its line and the header is a line of its own that
    // stripRepeatedLines drops. Prose has a space after ")": over the two v1 Acts and 28 decisions this matched twice
    // ("(2000,000,000)CFA francs", "1°)-b)"), where a line break changes nothing.
    .replace(/\)(?=[\p{L}\p{N}-])/gu, ')\n')
    .replace(/^Powered by TCPDF \(www\.tcpdf\.org\)$/gm, '') // generator stamp, last page only, so not "repeated"
    .replace(/^[ \t]*(?:\d{1,4}|[IVXLC]{1,6})[ \t]*$/gm, '') // page numbers and tab markers ("117", "IV")
    .replace(/[\uF0B7\u2022\u25CF]/g, '-') // bullet glyphs (private-use \uF0B7 in the AUDCG) -> "-"
    .replace(/(\p{L}+)-\n(\p{Ll}\p{L}*)/gu, (_m, word: string, next: string) => hyphenAtLineEnd(word, next, words));
}
 
/**
 * Removes running headers/footers: a line near the top or bottom of a page
 * that appears on at least 30% of the pages. Digits are replaced by '#' so
 * "Page 3" and "Page 4" count as the same line. Article headings are never removed.
 */
export function stripRepeatedLines(pages: PageText[], edge = 2): PageText[] {
  if (pages.length < 3) return pages;
 
  const norm = (l: string) => l.trim().replace(/\d+/g, '#').replace(/\s+/g, ' ').toLowerCase();
  const isHeading = (l: string) => new RegExp(ARTICLE_HEADING.source, 'iu').test(l);
  const edgeLines = (text: string) => {
    const lines = text.split('\n').filter((l) => l.trim() !== '');
    return [...lines.slice(0, edge), ...lines.slice(-edge)];
  };
 
  const counts = new Map<string, number>();
  for (const p of pages) {
    for (const key of new Set(edgeLines(p.text).filter((l) => !isHeading(l)).map(norm))) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const repeated = new Set(
    // 30%, not 50%: many PDFs alternate headers between odd and even pages
    [...counts].filter(([key, n]) => key !== '' && n >= Math.max(3, pages.length * 0.3)).map(([key]) => key),
  );
  if (repeated.size === 0) return pages;
 
  return pages.map((p) => {
    const lines = p.text.split('\n');
    const nonEmpty = lines.map((l, i) => (l.trim() ? i : -1)).filter((i) => i >= 0);
    const edgeIdx = new Set([...nonEmpty.slice(0, edge), ...nonEmpty.slice(-edge)]);
    const kept = lines.filter((l, i) => !(edgeIdx.has(i) && repeated.has(norm(l))));
    return { ...p, text: kept.join('\n') };
  });
}
 
// ─── Article headings ────────────────────────────────────────────────────────
 
type Heading = { ref: string; index: number };
 
/**
 * Keeps only headings that follow the article sequence.
 * - Starts at the LAST "Article 1": anything before it is a table of contents.
 * - A heading must be the same number with a new suffix (12 -> 12 bis) or a
 *   small step forward (12 -> 13). Anything else stays inside the current article.
 */
export function selectHeadings(fullText: string): Heading[] {
  const all: Heading[] = [...fullText.matchAll(ARTICLE_HEADING)].map((m) => ({
    ref: normalizeRef(m[1], m[2]),
    index: m.index!,
  }));
  if (all.length === 0) return [];
 
  const lastOne = all.map((h) => h.ref).lastIndexOf('1');
  const candidates = lastOne >= 0 ? all.slice(lastOne) : all;
 
  const kept: Heading[] = [candidates[0]];
  const seen = new Set([candidates[0].ref]);
  // Where the sequence has reached. The last kept heading, except after a displaced block, where the text ends on
  // the block that fills the gap (236…239) but the sequence goes on from the block printed first (…244).
  let cursor = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    const h = candidates[i];
    if (seen.has(h.ref)) continue; // "2", "2 bis", "2" again → the second "2" is not a heading
    const prevBase = baseNumber(cursor.ref);
    const base = baseNumber(h.ref);

    const block = base > prevBase + 1 ? displacedBlock(candidates, i, prevBase) : null;
    if (block) {
      for (const b of block.headings) { kept.push(b); seen.add(b.ref); }
      cursor = block.cursor;
      i = block.next - 1;
      continue;
    }

    const sameNumberNewSuffix = base === prevBase && h.ref !== cursor.ref;
    const smallStep = base > prevBase && base - prevBase <= MAX_GAP;
    if (sameNumberNewSuffix || smallStep) {
      kept.push(h);
      seen.add(h.ref);
      cursor = h;
    }
  }
  return kept;
}

/** "12" → "13" or "12" → "12 bis" / "12-1": the next heading of a run. */
const continuesRun = (prev: string, ref: string): boolean => {
  const p = baseNumber(prev), b = baseNumber(ref);
  return b === p + 1 || (b === p && ref !== prev);
};

/** Index after the run of consecutive headings starting at `from`. */
function runEnd(c: Heading[], from: number): number {
  let j = from + 1;
  while (j < c.length && continuesRun(c[j - 1].ref, c[j].ref)) j++;
  return j;
}

/**
 * A block of articles printed out of order. From candidates[i], which jumps forward from the last kept article
 * (prevBase): a run R1 (h … b), then right after it a run R2 that fills the gap exactly (prevBase + 1 … h − 1), then
 * b + 1 or the end. Both runs are headings, in text order. Real cases: AUPSRVE 1998 (a-mla.org) prints 240…244 before
 * 236…239; every AUSCGIE 2014 copy found prints 485…493 before 477…484. Returns null for anything else, and the
 * ordinary rule decides: an abrogated gap (no R2) or a stray line-start reference (breaks a run) stays as it was.
 */
function displacedBlock(
  c: Heading[], i: number, prevBase: number,
): { headings: Heading[]; cursor: Heading; next: number } | null {
  const r1End = runEnd(c, i);
  if (r1End >= c.length || baseNumber(c[r1End].ref) !== prevBase + 1) return null;
  const r2End = runEnd(c, r1End);
  if (baseNumber(c[r2End - 1].ref) !== baseNumber(c[i].ref) - 1) return null;
  const lastOfR1 = c[r1End - 1];
  if (r2End < c.length && baseNumber(c[r2End].ref) !== baseNumber(lastOfR1.ref) + 1) return null;
  return { headings: c.slice(i, r2End), cursor: lastOfR1, next: r2End };
}
 
// ─── Section path ────────────────────────────────────────────────────────────
 
type Line = { start: number; end: number; text: string }; // offsets in fullText, end excludes '\n'
 
function linesIn(text: string, start: number, end: number): Line[] {
  const out: Line[] = [];
  let pos = start;
  while (pos < end) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1 || nl > end) nl = end;
    out.push({ start: pos, end: nl, text: text.slice(pos, nl) });
    pos = nl + 1;
  }
  return out;
}
 
type StructHeading = { level: number; text: string };
 
/** Turns a block of lines into headings: a structural line, plus the caps title lines under it. */
function readHeadings(lines: Line[]): StructHeading[] {
  const out: StructHeading[] = [];
  for (const { text } of lines) {
    const t = text.trim().replace(/\s+/g, ' ');
    if (!t) continue;
    const m = t.match(STRUCTURE);
    if (m) out.push({ level: LEVEL[m[1].toLowerCase()], text: t });
    else if (out.length > 0) out[out.length - 1].text += ` ${t}`;
  }
  return out;
}
 
/** Tracks where we are in the document: Livre > Titre > Chapitre > Section. */
class SectionPath {
  private levels: (string | undefined)[] = [];
 
  apply(headings: StructHeading[]): void {
    for (const h of headings) {
      this.levels[h.level] = h.text;
      this.levels.length = h.level + 1; // a new Titre clears the Chapitre and Section below it
    }
  }
 
  toString(): string | null {
    const parts = this.levels.filter((x): x is string => Boolean(x));
    return parts.length ? parts.join(' > ') : null;
  }
}
 
/**
 * Index of the first line AFTER a heading block that starts at `from`
 * (blank lines, structural lines and the caps title lines under them).
 * Returns `from` when no structural line starts there.
 */
function leadingBlockEnd(lines: Line[], from: number): number {
  let i = from;
  while (i < lines.length && !lines[i].text.trim()) i++;
  if (i >= lines.length || !isStructure(lines[i].text)) return from;
  let prevWasStructure = false;
  while (i < lines.length) {
    const t = lines[i].text;
    if (!t.trim()) { i++; continue; }
    if (isStructure(t)) { prevWasStructure = true; i++; continue; }
    if (isCapsTitle(t) || (prevWasStructure && isShortTitle(t))) { prevWasStructure = false; i++; continue; }
    break;
  }
  // A block that runs to the end of the article introduces the NEXT article
  // (French one-line articles: "Art.100.- …" then "Livre 6 - …"), so it is not leading.
  const restIsBlank = lines.slice(i).every((l) => !l.text.trim());
  return restIsBlank ? from : i;
}
 
/**
 * Index of the first line of the heading block at the END of the article
 * (headings that introduce the NEXT article). Returns lines.length when none.
 */
function trailingBlockStart(lines: Line[], notBefore: number): number {
  const prevNonBlank = (k: number) => {
    let p = k - 1;
    while (p >= notBefore && !lines[p].text.trim()) p--;
    return p >= notBefore ? lines[p].text : '';
  };
  let j = lines.length - 1;
  while (j >= notBefore) {
    const t = lines[j].text;
    const titleUnderStructure = isShortTitle(t) && isStructure(prevNonBlank(j));
    if (!t.trim() || isStructure(t) || isCapsTitle(t) || titleUnderStructure) j--;
    else break;
  }
  // The block must begin with a structural line; caps lines before it stay in the body.
  for (let k = j + 1; k < lines.length; k++) {
    if (isStructure(lines[k].text)) return k;
  }
  return lines.length;
}
 
// ─── Splitting long articles ─────────────────────────────────────────────────
 
/** Splits [start, end) on line breaks, cutting only after a line that ends a sentence. */
export function splitRange(text: string, start: number, end: number): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let partStart = start;
  let pos = start;
  while (pos < end) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl === -1 || nl >= end ? end : nl + 1;
    const line = text.slice(pos, lineEnd).trim();
    const size = estimateTokens(text.slice(partStart, lineEnd));
    const endsSentence = /[.;:]$/.test(line);
    if ((size >= TARGET_TOKENS && endsSentence) || size >= MAX_TOKENS) {
      parts.push([partStart, lineEnd]);
      partStart = lineEnd;
    }
    pos = lineEnd;
  }
  if (text.slice(partStart, end).trim() !== '') parts.push([partStart, end]);
  return parts;
}
 
// ─── Joining pages ───────────────────────────────────────────────────────────

export type JoinedText = {
  fullText: string;
  /** Page number of a character offset in fullText. */
  pageAt: (offset: number) => number;
  /** Offset of the last non-space character in [s, e), so a part's last page isn't a blank trailing line. */
  lastNonSpace: (s: number, e: number) => number;
};

// Blank lines at a page's top or bottom: a trailing '\n' from the extractor, or a page number cleaned to ''.
const trimBlankEdges = (text: string): string => text.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '');

/**
 * Cleans the pages (artefacts, running headers) and joins them into one string that remembers its pages.
 * Each page is trimmed of blank edge lines first, so a page break inside a sentence is one '\n', never a blank line.
 */
export function joinPages(pages: PageText[]): JoinedText {
  const words = documentWords(pages);
  const cleaned = stripRepeatedLines(pages.map((p) => ({ ...p, text: cleanPageText(p.text, words) })))
    .map((p) => ({ ...p, text: trimBlankEdges(p.text) }));
  const pageStarts: number[] = [];
  let fullText = '';
  for (const p of cleaned) {
    pageStarts.push(fullText.length);
    fullText += p.text + '\n';
  }
  const pageAt = (offset: number): number => {
    let i = 0;
    while (i + 1 < pageStarts.length && pageStarts[i + 1] <= offset) i++;
    return cleaned[i].page;
  };
  const lastNonSpace = (s: number, e: number): number => {
    let i = e - 1;
    while (i > s && /\s/.test(fullText[i])) i--;
    return i;
  };
  return { fullText, pageAt, lastNonSpace };
}

// ─── Main entry point ────────────────────────────────────────────────────────

export function chunkByArticle(pages: PageText[]): ChunkDraft[] {
  // 1. One string for the whole document + where each page starts in it
  const { fullText, pageAt, lastNonSpace } = joinPages(pages);

  // 2. Article boundaries; text before the first heading is skipped
  const headings = selectHeadings(fullText);
  if (headings.length === 0) return [];
 
  // Headings just before Article 1 ("PRELIMINARY CHAPTER") start the path.
  const path = new SectionPath();
  const preamble = linesIn(fullText, 0, headings[0].index);
  path.apply(readHeadings(preamble.slice(trailingBlockStart(preamble, 0))));
 
  const drafts: ChunkDraft[] = [];
 
  headings.forEach((h, i) => {
    const end = i + 1 < headings.length ? headings[i + 1].index : fullText.length;
    const lines = linesIn(fullText, h.index, end);
    const headingLine = lines[0];
 
    // 3. Headings right after "ARTICLE 4" belong to this article ("TITLE 1 / DEFINITION OF…");
    //    headings at the end introduce the next one ("Chapitre 2 - Capacité…").
    const leadEnd = leadingBlockEnd(lines, 1);
    const trailStart = trailingBlockStart(lines, leadEnd);
    path.apply(readHeadings(lines.slice(1, leadEnd)));
    const sectionPath = path.toString();
    path.apply(readHeadings(lines.slice(trailStart)));
 
    const bodyStart = leadEnd < lines.length ? lines[leadEnd].start : headingLine.end;
    const bodyEnd = trailStart < lines.length ? lines[trailStart].start : end;
    const head = headingLine.text.trim();
    const body = fullText.slice(bodyStart, bodyEnd);
 
    // 4. Long articles are split into parts; every part keeps the article's ref and section path
    const ranges =
      estimateTokens(head + body) > MAX_TOKENS
        ? splitRange(fullText, bodyStart, bodyEnd)
        : [[bodyStart, bodyEnd] as [number, number]];
 
    ranges.forEach(([s, e], idx) => {
      const text = fullText.slice(s, e).trim();
      if (!text && idx > 0) return;
      const part = drafts.filter((d) => d.articleRef === h.ref).length;
      const content =
        part === 0 ? [head, text].filter(Boolean).join('\n') : `[Article ${h.ref}, part ${part + 1}]\n${text}`;
      drafts.push({
        articleRef: h.ref,
        part,
        pageStart: pageAt(part === 0 ? h.index : s),
        pageEnd: pageAt(text ? lastNonSpace(s, e) : headingLine.end),
        sectionPath,
        content,
        tokenCount: estimateTokens(content),
      });
    });
  });
 
  return drafts;
}

export async function getChunksByArticle(article: string, documentId: string)
{
  return await db.select()
  .from(chunks)
  .where(
    and(
      eq(chunks.articleRef, article),
      eq(chunks.documentId, documentId)
    )
  )
}
 