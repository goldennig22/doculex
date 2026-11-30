import { z } from 'zod';
import type {
  AnswerBasis, ArticleSource, Citation, CitationRejection, DecisionSource, Lang, Source,
} from '../interfaces/types';
import { norm } from '../utils/text';
import { isQuotableSection } from './decision-chunker.service';
import { isPartyArgument } from './party-argument';

export { norm }; // llm-linking and decision-extraction import it from here

export const LlmAnswer = z.object({
  found: z.boolean().describe('false when the sources do not contain the answer'),
  answer: z.string().describe('Answer in the language of the question; empty string when found is false'),
  citations: z.array(z.object({
    source: z.number().int().describe('Number of the source used, e.g. 1 for <source n="1">'),
    quote: z.string().describe('Short exact quote copied from that source that supports the answer'),
  })),
  confidence: z.enum(['high', 'medium', 'low']),
});

export type LlmAnswer = z.infer<typeof LlmAnswer>;

/** Attribute values come from titles and case numbers: a stray " would end the attribute and garble the source. */
const attr = (v: string | number | null): string => String(v ?? '').replace(/"/g, '&quot;');

const DECISION_TYPE_LABEL: Record<DecisionSource['decisionType'], string> = {
  arret: 'arrêt (judgment)', avis: 'avis (advisory opinion)', ordonnance: 'ordonnance (order)', autre: 'decision',
};

/** "source 3 (article 864; the court applied the 2014 version, source 3 holds the 1997 text)" */
const interpretationLine = (s: DecisionSource): string => {
  if (s.interprets.length === 0) return '';
  const parts = s.interprets.map((i) => {
    if (i.sameVersion) return `source ${i.source} (article ${i.articleRef})`;
    const applied = i.decisionVersion ? `the ${i.decisionVersion} version` : 'a version it does not state';
    return `source ${i.source} (article ${i.articleRef}; the court applied ${applied}, source ${i.source} holds the ` +
      `${i.sourceVersion ?? 'undated'} text)`;
  });
  return `Applies: ${parts.join('; ')}\n`;
};

const renderArticle = (s: ArticleSource) =>
  `<source n="${s.n}" type="article" document="${attr(s.documentTitle)}" article="${attr(s.articleRef)}" ` +
  `pages="${s.pageStart}-${s.pageEnd}">\n${s.sectionPath ?? ''}\n${s.content}\n</source>`;

const renderDecision = (s: DecisionSource) =>
  `<source n="${s.n}" type="decision" court="${attr(s.court)}" decision="${attr(s.caseNumber ?? s.documentTitle)}" ` +
  `form="${DECISION_TYPE_LABEL[s.decisionType]}" date="${attr(s.decisionDate)}" section="${attr(s.section)}">\n` +
  `${interpretationLine(s)}${s.content}\n</source>`;

const renderSources = (sources: Source[]) =>
  `<sources>\n${sources.map((s) => (s.kind === 'article' ? renderArticle(s) : renderDecision(s))).join('\n')}\n</sources>`;

export const userPrompt = (question: string, sources: Source[], language: Lang) =>
  `${renderSources(sources)}\n\n<question>${question}</question>\n\n<responseLanguage>${language}</responseLanguage>`;

/** Shorter quotes ("", "de", "le commerçant") match almost any article, so they prove nothing. */
export const MIN_QUOTE_CHARS = 20;

type LlmCitation = LlmAnswer['citations'][number];

/**
 * Whether one citation may be shown, and if not, why. The same checks for both kinds (the source exists, the quote is
 * long enough and verbatim), then a decision's two more: the section is one where the court speaks (sources are
 * built from those only, checked again so a change upstream can't let a `faits` quote through), and the quote is not
 * the party's argument (party-argument.ts).
 */
export function checkCitation(c: LlmCitation, src: Source | undefined): CitationRejection | null {
  if (!src) return 'unknown_source';
  const quote = norm(c.quote);
  if (quote.length < MIN_QUOTE_CHARS) return 'too_short';
  if (!norm(src.content).includes(quote)) return 'not_in_source';
  switch (src.kind) {
    case 'article':
      return null;
    case 'decision':
      if (!isQuotableSection(src.section)) return 'not_quotable';
      return isPartyArgument(src.content, c.quote) ? 'party_argument' : null;
  }
}

function toCitation(s: Source, quote: string): Citation {
  switch (s.kind) {
    case 'article':
      return { type: 'article', document: s.documentTitle, article: s.articleRef, pages: [s.pageStart, s.pageEnd], quote };
    case 'decision':
      return {
        type: 'decision', decisionId: s.decisionId, title: s.documentTitle, caseNumber: s.caseNumber, court: s.court,
        decisionDate: s.decisionDate, decisionType: s.decisionType, section: s.section, pages: [s.pageStart, s.pageEnd],
        quote,
      };
  }
}

export type VerifiedCitations = {
  citations: Citation[];
  rejected: { source: number; reason: CitationRejection }[];
};

export function checkCitations(answer: LlmAnswer, sources: Source[]): VerifiedCitations {
  const byN = new Map(sources.map((s) => [s.n, s]));
  const out: VerifiedCitations = { citations: [], rejected: [] };
  for (const c of answer.citations) {
    const src = byN.get(c.source);
    const reason = checkCitation(c, src);
    if (reason !== null || !src) out.rejected.push({ source: c.source, reason: reason ?? 'unknown_source' });
    else out.citations.push(toCitation(src, c.quote));
  }
  return out;
}

/**
 * What an answer rests on, read from the citations that survived verification. Not asked of the model: its label
 * could say "mixed" after its only decision quote was dropped as a party's argument. null for no citation.
 */
export function basisOf(citations: Citation[]): AnswerBasis | null {
  const articles = citations.some((c) => c.type === 'article');
  const decisions = citations.some((c) => c.type === 'decision');
  if (articles && decisions) return 'mixed';
  if (articles) return 'statute';
  return decisions ? 'case_law' : null;
}

/** The citations that may be shown, typed by their source. */
export const verifyCitations = (answer: LlmAnswer, sources: Source[]): Citation[] =>
  checkCitations(answer, sources).citations;
