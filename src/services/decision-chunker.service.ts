import type { ChunkDraft, Lang, PageText } from '../interfaces/types';
import { estimateTokens, joinPages, MAX_TOKENS, splitRange } from './chunker.service';

/**
 * Judgments have no "Article N": they are split by their legal function instead.
 *
 *   Ohadata J-16-204 … CCJA, Ord. n° 006/2015 … : X c/ Y.            sommaire    (the editor's headnote; see below)
 *   COUR COMMUNE DE JUSTICE ET D'ARBITRAGE … Affaire : X contre Y   caption     → dropped (party names, no legal content)
 *   … a rendu l'Arrêt suivant :                                      (end of the caption)
 *   Sur le recours … dont le dispositif est le suivant : « … »       procedure   (quotes the LOWER court's dispositif)
 *   Attendu, selon l'arrêt attaqué, que …                            faits
 *   Sur la compétence de la Cour …                                   competence
 *   Sur le premier moyen …  Attendu qu'il est fait grief …            moyen-1     ┐ the party's grievance AND the court's
 *                           Mais attendu que …                                    ┘ answer stay in ONE chunk
 *   Sur les dépens …                                                 depens      → dropped (no legal content)
 *   PAR CES MOTIFS : … Casse et annule …                             dispositif  (the LAST "PAR CES MOTIFS")
 *   Ainsi fait, jugé et prononcé … Le Président / Le Greffier        signatures  → dropped
 *
 * Why one chunk per moyen: a size-based cut can separate "il est fait grief à l'arrêt d'avoir violé l'article 7"
 * (what the losing party claims) from "Mais attendu que…" (what the court decides), and the LLM would then
 * present the party's argument as the holding.
 */
export type DecisionSection =
  | 'procedure' | 'faits' | 'competence' | 'recevabilite' | 'moyen' | 'evocation' | 'depens' | 'dispositif'
  | 'texte' // fallback: no structure found
  | 'sommaire'; // the Ohadata headnote, written by the editor, not the court (ohadataHeadnoteEnd)

export type SectionSpan = {
  section: DecisionSection;
  ref: string;   // stored in chunks.article_ref: "faits", "moyen-2", "dispositif"
  label: string; // shown in the section path and part labels: "Sur le premier moyen", "Faits"
  start: number; // offsets in fullText, end excluded
  end: number;
};

type Markers = {
  /** End of the caption; null when the language has no reliable marker. First match. */
  captionEnd: RegExp | null;
  /** Operative part. The LAST match wins: earlier ones quote the lower court's decision. Needs the g flag. */
  dispositif: RegExp;
  /** Signatures, cut off after the dispositif. */
  end: RegExp;
  /** Headings between the caption and the dispositif. `once`: only the first match counts. Need the g flag. */
  headings: { section: DecisionSection; pattern: RegExp; once?: boolean }[];
};

// Every heading starts a line: the same word inside a sentence ("…sur le premier moyen invoqué…") is not a heading.
const MARKERS: Record<Lang, Markers> = {
  fr: {
    captionEnd: /a\s+rendu\s+l['’]arr[êe]t\s+suivant\s*:?/iu,
    dispositif: /^[ \t]*PAR\s+CES\s+MOTIFS\b/gimu,
    end: /^[ \t]*Ainsi\s+fait,?\s+jug[ée]\s+et\s+prononc[ée]/imu,
    headings: [
      {
        section: 'faits',
        once: true,
        pattern: /^[ \t]*(?:Attendu|Considérant)[ \t]*,?[ \t]*(?:selon\s+l['’](?:arrêt|ordonnance|jugement)\s+attaqué|qu['’]il\s+(?:ressort|résulte)\s+(?:des\s+pièces|de\s+l['’]arrêt))/gimu,
      },
      { section: 'competence', pattern: /^[ \t]*Sur\s+(?:la\s+compétence|l['’]exception\s+d['’]incompétence)/gimu },
      { section: 'recevabilite', pattern: /^[ \t]*Sur\s+(?:la\s+recevabilité|l['’]irrecevabilité|la\s+fin\s+de\s+non[-\s]recevoir)/gimu },
      // "Sur le premier moyen", "Sur le moyen unique", "Sur les deuxième et troisième moyens réunis"
      { section: 'moyen', pattern: /^[ \t]*Sur\s+(?:le|les)\s+[^\n]{0,80}?\bmoyens?\b/gimu },
      { section: 'evocation', pattern: /^[ \t]*Sur\s+l['’]évocation/gimu },
      { section: 'depens', pattern: /^[ \t]*Sur\s+les\s+dépens/gimu },
    ],
  },
  en: {
    captionEnd: /(?:rendered|delivered)\s+the\s+following\s+(?:judgment|ruling)\s*:?/iu,
    dispositif: /^[ \t]*(?:FOR\s+THESE\s+REASONS|ON\s+THESE\s+GROUNDS|IT\s+IS\s+(?:HEREBY\s+)?ORDERED)\b/gimu,
    end: /^[ \t]*(?:Thus\s+done|Done\s+and\s+delivered|Delivered\s+in\s+open\s+court)/imu,
    headings: [
      {
        section: 'faits',
        once: true,
        pattern: /^[ \t]*(?:(?:THE\s+)?(?:FACTS|BACKGROUND)\b|Whereas,?\s+according\s+to\s+the\s+(?:impugned|appealed))/gimu,
      },
      { section: 'competence', pattern: /^[ \t]*On\s+(?:the\s+)?(?:jurisdiction|objection\s+to\s+jurisdiction)/gimu },
      { section: 'recevabilite', pattern: /^[ \t]*On\s+(?:the\s+)?admissibility/gimu },
      // "On the first ground", "On the sole ground of appeal", "GROUND 2", "GROUND ONE"
      { section: 'moyen', pattern: /^[ \t]*(?:On\s+the\s+[^\n]{0,60}?\bgrounds?\b|GROUND\s+(?:\d+|ONE|TWO|THREE|FOUR|FIVE|SIX)\b)/gimu },
      { section: 'evocation', pattern: /^[ \t]*On\s+(?:the\s+)?evocation/gimu },
      { section: 'depens', pattern: /^[ \t]*On\s+(?:the\s+)?costs/gimu },
    ],
  },
};

const LABELS: Record<Lang, Record<DecisionSection, string>> = {
  fr: {
    procedure: 'Procédure', faits: 'Faits', competence: 'Compétence', recevabilite: 'Recevabilité',
    moyen: 'Moyen', evocation: 'Évocation', depens: 'Dépens', dispositif: 'Dispositif', texte: 'Texte intégral',
    sommaire: 'Sommaire (Ohadata)',
  },
  en: {
    procedure: 'Procedure', faits: 'Facts', competence: 'Jurisdiction', recevabilite: 'Admissibility',
    moyen: 'Ground', evocation: 'Evocation', depens: 'Costs', dispositif: 'Operative part', texte: 'Full text',
    sommaire: 'Headnote (Ohadata)',
  },
};

export const sectionLabel = (section: DecisionSection, lang: Lang): string => LABELS[lang][section];

/** Sections that never become chunks: no legal content, and nothing a student would search for. */
const DROPPED = new Set<DecisionSection>(['depens']);

const MAX_LABEL = 100;

/** The heading line itself, as a label: "Sur le premier moyen, tiré de la violation de l'article 28…" */
function headingLabel(fullText: string, index: number): string {
  const nl = fullText.indexOf('\n', index);
  const line = fullText.slice(index, nl === -1 ? undefined : nl).trim().replace(/\s+/g, ' ');
  return line.length <= MAX_LABEL ? line : `${line.slice(0, MAX_LABEL).replace(/\s+\S*$/, '')}…`;
}

const OHADATA_ID = /^\s*Ohadata\s+[A-Z]+-\d+-\d+[ \t]*(?:\n|$)/u;
/** The reference line that ends a headnote: "CCJA, Ord. n° 006/2015 du 21 octobre 2015 ; P. n° … : SOMAPIM c/ SIFMA." */
const HEADNOTE_REFERENCE = /^[ \t]*CCJA\s*,/mu;
const LINE_END_PERIOD = /\.[ \t]*(?:\n|$)/gu;
/** The furthest the reference line was found from the id: 665 characters (084/2015, a long summary). */
const MAX_HEADNOTE = 1500;
const isUpperLine = (line: string) => /\p{L}/u.test(line) && line === line.toUpperCase();
const KEYWORDS_LINE = /\s[–-]\s/u; // "SOCIETES COMMERCIALES – TRANSFORMATION – MISE EN HARMONIE"
const ROMAN_HEADING = /^[ \t]*[IVXLC]+[ \t]*[–-]/u; // "I – PREMIÈRE THÉMATIQUE", the avis itself

/**
 * Where the Ohadata headnote ends, 0 when the text has none. Ohadata (the publisher) puts its own headnote before
 * the decision: an id, keywords, a summary of the holding, the articles, then a reference line with the parties.
 * Those are the editor's words, not the court's, so they get their own section, never quoted (isQuotableSection).
 *
 *   Ohadata J-16-204                                                  ← always first: the id line
 *   SOCIETE COMMERCIALE – LIQUIDATION - PROLONGATION DU MANDAT DU     ← keywords
 *   LIQUIDATEUR
 *   La nécessité d'un parfait accomplissement de la mission …          ← the editor's summary
 *   CCJA, Ord. n° 006/2015 du 21 octobre 2015 ; P. n° 005/2013/PC …   ← reference line, up to the first line ending
 *   c/ SIFMA.                                                            in "." → the headnote ends here
 *   ORDONNANCE N° 006/2015/CCJA                                       ← the court's text
 *
 * Without a reference line (Avis 002/2015, 03/2015): the id line, then the keyword lines if the first one has the
 * " – " separators, up to the avis' own "I – PREMIÈRE THÉMATIQUE". 03/2015 has no keywords: only its id goes.
 * In a judgment the headnote comes before "a rendu l'Arrêt suivant", inside the caption, which is not chunked.
 */
export function ohadataHeadnoteEnd(text: string): number {
  const id = OHADATA_ID.exec(text);
  if (!id) return 0;
  const after = id[0].length;
  const window = text.slice(after, after + MAX_HEADNOTE);

  const reference = HEADNOTE_REFERENCE.exec(window);
  if (reference) {
    LINE_END_PERIOD.lastIndex = reference.index;
    const period = LINE_END_PERIOD.exec(window);
    if (period) return after + period.index + 1;
  }

  let end = after;
  for (const [i, line] of text.slice(after).split('\n').entries()) {
    const keyword = isUpperLine(line) && (i === 0 ? KEYWORDS_LINE.test(line) : !ROMAN_HEADING.test(line));
    if (!keyword) break;
    end += line.length + 1;
  }
  return Math.min(end, text.length);
}

/**
 * Finds the sections of a judgment. Pure: no database, no I/O.
 * Returns [] when it finds neither a dispositif nor any heading; the caller then falls back to plain splitting.
 * Spans are in document order, cover [end of caption, start of signatures) and never overlap.
 */
export function findSections(fullText: string, lang: Lang): SectionSpan[] {
  const m = MARKERS[lang];
  const headnote = ohadataHeadnoteEnd(fullText);

  const disp = [...fullText.matchAll(m.dispositif)].at(-1);
  const tailFrom = disp?.index ?? 0;
  const endMatch = m.end.exec(fullText.slice(tailFrom));
  const textEnd = endMatch ? tailFrom + endMatch.index : fullText.length;
  const reasonsEnd = disp?.index ?? textEnd;

  const caption = m.captionEnd?.exec(fullText.slice(0, reasonsEnd));
  const start = caption ? caption.index + caption[0].length : headnote;

  // Headings between the caption and the dispositif; two patterns matching at the same place: the first listed wins
  const reasons = fullText.slice(start, reasonsEnd);
  const found: { section: DecisionSection; index: number }[] = [];
  const taken = new Set<number>();
  for (const h of m.headings) {
    const matches = [...reasons.matchAll(h.pattern)];
    for (const match of h.once ? matches.slice(0, 1) : matches) {
      const index = start + match.index;
      if (taken.has(index)) continue;
      taken.add(index);
      found.push({ section: h.section, index });
    }
  }
  found.sort((a, b) => a.index - b.index);

  if (!disp && found.length === 0) return [];

  const spans: SectionSpan[] = [];
  const counts = new Map<DecisionSection, number>();
  const push = (section: DecisionSection, s: number, e: number, label: string) => {
    if (fullText.slice(s, e).trim() === '') return;
    const n = (counts.get(section) ?? 0) + 1;
    counts.set(section, n);
    // Moyens are numbered from 1 in reading order ("moyen-1"); a repeated section gets a suffix ("competence-2")
    const ref = section === 'moyen' ? `moyen-${n}` : n === 1 ? section : `${section}-${n}`;
    spans.push({ section, ref, label, start: s, end: e });
  };

  // The headnote, unless the caption holds it (a judgment: the caption is never chunked)
  if (!caption && headnote > 0) push('sommaire', 0, headnote, LABELS[lang].sommaire);
  // Everything before the first heading: the appeal, the lower court's decision, the "Vu…" lines
  push('procedure', start, found[0]?.index ?? reasonsEnd, LABELS[lang].procedure);
  found.forEach((h, i) => {
    const end = found[i + 1]?.index ?? reasonsEnd;
    const label = h.section === 'moyen' ? headingLabel(fullText, h.index) : LABELS[lang][h.section];
    push(h.section, h.index, end, label);
  });
  if (disp) push('dispositif', disp.index, textEnd, LABELS[lang].dispositif);

  return spans;
}

/**
 * The caption: everything up to and including "a rendu l'Arrêt suivant". It holds the court, chamber, case number
 * and date, which no chunk has, and the party names, which is why it is not chunked (see decisions.caption_text).
 * Cleaned by joinPages like the chunks, so quotes from it can be checked against the same text.
 * null when the language has no caption marker or the marker is absent.
 */
export function findCaption(pages: PageText[], lang: Lang): string | null {
  const marker = MARKERS[lang].captionEnd;
  if (!marker) return null;
  const { fullText } = joinPages(pages);
  const match = marker.exec(fullText);
  if (!match) return null;
  const caption = fullText.slice(0, match.index + match[0].length).trim();
  return caption === '' ? null : caption;
}

/**
 * Sections where the court speaks for itself: /ask ranks decisions on these only, and accepts a quote only from them.
 * Left out: sommaire (the Ohadata editor's headnote, not the court), procedure (quotes the LOWER court's dispositif), faits (the parties' story), evocation (the parties'
 * arguments on the merits come first), depens. Measured on 30 Nov: faits and procedure score 0.61–0.64 against almost
 * any question, so they win a decision a place in the prompt that it can't be quoted from.
 * A string, not a RegExp: the same pattern runs in Postgres (`article_ref ~ …`) and in TypeScript.
 */
export const QUOTABLE_SECTION_PATTERN = '^(moyen-[0-9]+|competence|recevabilite|dispositif|texte)$';
const QUOTABLE_SECTION = new RegExp(QUOTABLE_SECTION_PATTERN);
export const isQuotableSection = (articleRef: string): boolean => QUOTABLE_SECTION.test(articleRef);

const SECTION_ORDER: DecisionSection[] = [
  'sommaire', 'texte', 'procedure', 'faits', 'competence', 'recevabilite', 'moyen', 'evocation', 'depens', 'dispositif',
];

/**
 * Reading order of a decision chunk's article_ref: sommaire < texte < procedure < faits < … < moyen-1 < moyen-2 < … < dispositif.
 * Chunks have no position column, and page_start ties when two sections share a page.
 * Unknown refs sort last.
 */
export function sectionRank(articleRef: string): number {
  const m = /^([a-z]+)(?:-(\d+))?$/.exec(articleRef);
  const index = m ? SECTION_ORDER.findIndex((s) => s === m[1]) : -1;
  if (!m || index === -1) return Number.MAX_SAFE_INTEGER;
  return index * 1000 + Number(m[2] ?? 1);
}

/** The label that starts part 2+ of a long section: "[Sur le premier moyen, part 2]\n". */
export const PART_LABEL = /^\[[^\]\n]+, part \d+\]\n/;

export type SectionPart = { articleRef: string; part: number; content: string };

/** A decision's chunks back into whole sections, in reading order, part labels removed, whatever order they come in. */
export function joinSections(parts: SectionPart[]): { ref: string; text: string }[] {
  const ordered = [...parts].sort((a, b) => sectionRank(a.articleRef) - sectionRank(b.articleRef) || a.part - b.part);
  const sections: { ref: string; text: string }[] = [];
  for (const c of ordered) {
    const text = c.content.replace(PART_LABEL, '');
    const last = sections.at(-1);
    if (last?.ref === c.articleRef) last.text += `\n${text}`;
    else sections.push({ ref: c.articleRef, text });
  }
  return sections;
}

/**
 * Chunks a judgment: one chunk per section, one per moyen; a section over MAX_TOKENS is split on sentence ends
 * (each part labelled "[Sur le premier moyen, part 2]", as article parts are).
 * Without any recognisable structure, the whole text is split by size under the ref "texte".
 * Returns [] only when there is no text at all (a scanned PDF).
 *
 * `pathPrefix` starts every section path, e.g. "CCJA > Première chambre > Arrêt n° 045/2019":
 * embeddingText puts it in front of the content, as it does with a statute's Livre > Titre > Chapitre.
 */
export function chunkDecision(pages: PageText[], { lang, pathPrefix }: { lang: Lang; pathPrefix: string }): ChunkDraft[] {
  if (pages.every((p) => p.text.trim() === '')) return [];
  const { fullText, pageAt, lastNonSpace } = joinPages(pages);

  const found = findSections(fullText, lang).filter((s) => !DROPPED.has(s.section));
  const headnote = ohadataHeadnoteEnd(fullText);
  const spans: SectionSpan[] = found.length > 0 ? found : [
    ...(headnote > 0 ? [{ section: 'sommaire' as const, ref: 'sommaire', label: LABELS[lang].sommaire, start: 0, end: headnote }] : []),
    { section: 'texte', ref: 'texte', label: LABELS[lang].texte, start: headnote, end: fullText.length },
  ];

  const drafts: ChunkDraft[] = [];
  for (const span of spans) {
    const ranges = estimateTokens(fullText.slice(span.start, span.end)) > MAX_TOKENS
      ? splitRange(fullText, span.start, span.end)
      : [[span.start, span.end] as [number, number]];

    let part = 0;
    for (const [s, e] of ranges) {
      const raw = fullText.slice(s, e);
      const text = raw.trim();
      if (text === '') continue;
      const content = part === 0 ? text : `[${span.label}, part ${part + 1}]\n${text}`;
      drafts.push({
        articleRef: span.ref,
        part,
        pageStart: pageAt(s + (raw.length - raw.trimStart().length)),
        pageEnd: pageAt(lastNonSpace(s, e)),
        sectionPath: pathPrefix ? `${pathPrefix} > ${span.label}` : span.label,
        content,
        tokenCount: estimateTokens(content),
      });
      part++;
    }
  }
  return drafts;
}
