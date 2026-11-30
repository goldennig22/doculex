// Pure grading for eval-mix.ts: which mix strategy fills /ask's 5 sources best. Retrieval only, no LLM.
import type { Candidate, MixStrategy } from '../../services/ask-retrieval.service';
import type { Lang } from '../../interfaces/types';
import { matchesCaseNumber, type Category, type EvalQuestion } from './answer-grading';

export type MixConfig = { label: string; strategy: MixStrategy; quotableOnly: boolean; floor?: number; margin?: number };

export type MixGrade = {
  id: number;
  category: Category;
  language: Lang;
  /** An expected article among the sources; null when the question expects none. */
  articleHit: boolean | null;
  /** case_law: the expected decision among the sources; null otherwise. */
  decisionHit: boolean | null;
  decisions: number;
  /** What layer 1 would compare with MIN_SIMILARITY under this strategy. */
  top: number;
};

export function gradeMix(q: EvalQuestion, sources: Candidate[], top: number): MixGrade {
  const expectedArticles = q.expected_articles ?? [];
  const articleHit = expectedArticles.length === 0 ? null : sources.some((s) =>
    s.kind === 'article' && expectedArticles.includes(s.articleRef)
      && (!q.expected_title || s.documentTitle === q.expected_title));
  const decisionHit = q.category !== 'case_law' ? null : sources.some((s) =>
    s.kind === 'decision' && matchesCaseNumber(q.expected_case_numbers ?? [], s.caseNumber));
  return {
    id: q.id, category: q.category, language: q.language, articleHit, decisionHit,
    decisions: sources.filter((s) => s.kind === 'decision').length, top,
  };
}

export type Ratio = { hits: number; total: number };

const ratio = (grades: MixGrade[], pick: (g: MixGrade) => boolean | null): Ratio => {
  const known = grades.map(pick).filter((v): v is boolean => v !== null);
  return { hits: known.filter(Boolean).length, total: known.length };
};

export type MixSummary = {
  /** in_document: expected article in the 5 sources. */
  statuteArticle: Ratio;
  /** case_law: expected decision in the 5 sources. */
  caseDecision: Ratio;
  /** case_law with an expected article: that article in the 5 sources (the "article first" half of the answer). */
  caseArticle: Ratio;
  /** Noise: in_document questions with at least one decision in the sources. */
  statuteWithDecision: Ratio;
  /** out_of_document questions with at least one decision in the sources (they reach the LLM if top passes). */
  outWithDecision: Ratio;
};

export function summarise(grades: MixGrade[]): MixSummary {
  const of = (c: Category) => grades.filter((g) => g.category === c);
  return {
    statuteArticle: ratio(of('in_document'), (g) => g.articleHit),
    caseDecision: ratio(of('case_law'), (g) => g.decisionHit),
    caseArticle: ratio(of('case_law'), (g) => g.articleHit),
    statuteWithDecision: ratio(of('in_document'), (g) => g.decisions > 0),
    outWithDecision: ratio(of('out_of_document'), (g) => g.decisions > 0),
  };
}

export const showRatio = (r: Ratio): string => (r.total === 0 ? '–' : `${r.hits}/${r.total}`);

// ── Layer 1 (MIN_SIMILARITY) under a strategy ──
// A threshold costs on both sides: an answerable question below it is refused without the LLM (a false refusal, the
// worse error), an out-of-document question above it reaches the LLM (a paid call; the LLM's found:false and the
// citation check still refuse it).

export type ThresholdRow = {
  threshold: number;
  /** Answerable questions refused by layer 1: top < threshold. */
  blockedStatute: Ratio;
  blockedCaseLaw: Ratio;
  /** Out-of-document questions that pass layer 1 and cost an LLM call. */
  outPassing: Ratio;
};

export function sweepThresholds(grades: MixGrade[], thresholds: number[]): ThresholdRow[] {
  const of = (c: Category) => grades.filter((g) => g.category === c);
  return thresholds.map((t) => ({
    threshold: t,
    blockedStatute: ratio(of('in_document'), (g) => g.top < t),
    blockedCaseLaw: ratio(of('case_law'), (g) => g.top < t),
    outPassing: ratio(of('out_of_document'), (g) => g.top >= t),
  }));
}

export type Extreme = { id: number; language: Lang; top: number };

/** The answerable question closest to being refused, and the out-of-document one closest to passing. */
export function separation(grades: MixGrade[]): { lowestAnswerable: Extreme | null; highestOut: Extreme | null } {
  const pick = (gs: MixGrade[], better: (a: number, b: number) => boolean): Extreme | null =>
    gs.reduce<Extreme | null>((best, g) => (best === null || better(g.top, best.top)
      ? { id: g.id, language: g.language, top: g.top } : best), null);
  return {
    lowestAnswerable: pick(grades.filter((g) => g.category !== 'out_of_document'), (a, b) => a < b),
    highestOut: pick(grades.filter((g) => g.category === 'out_of_document'), (a, b) => a > b),
  };
}
