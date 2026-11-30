// Pure grading for eval-hybrid.ts: does keyword search, with the question translated, rank the expected article
// higher than vectors alone? Articles only: the decisions' ranking doesn't change with hybrid.
import type { Lang } from '../../interfaces/types';
import type { EvalQuestion } from './answer-grading';

/**
 * same: the question is in the language of the Act that holds the answer; cross: in the other one (an English
 * question on the French AUDCG). null when the question names no Act (two case-law questions).
 */
export type Crossing = 'same' | 'cross';

export function crossingOf(q: EvalQuestion, actLanguage: Map<string, Lang>): Crossing | null {
  const lang = q.expected_title ? actLanguage.get(q.expected_title) : undefined;
  if (!lang) return null;
  return lang === q.language ? 'same' : 'cross';
}

type Ranked = { articleRef: string; documentTitle: string };

/** 1-based rank of the first expected article of the expected Act, null when it isn't in the list. */
export function expectedRank(q: EvalQuestion, articles: Ranked[]): number | null {
  const i = articles.findIndex((a) => (q.expected_articles ?? []).includes(a.articleRef)
    && (!q.expected_title || a.documentTitle === q.expected_title));
  return i === -1 ? null : i + 1;
}

export type HybridGrade = { id: number; language: Lang; crossing: Crossing | null; rank: number | null };

export type HitCounts = { at3: number; at5: number; total: number };

/** Hit@3 (the quota mixes keep 3 articles when 2 decisions qualify) and Hit@5 (statutes, or no decision). */
export function hits(grades: HybridGrade[]): HitCounts {
  return {
    at3: grades.filter((g) => g.rank !== null && g.rank <= 3).length,
    at5: grades.filter((g) => g.rank !== null && g.rank <= 5).length,
    total: grades.length,
  };
}

/** Nearest-rank percentile of the values, null for none. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}
