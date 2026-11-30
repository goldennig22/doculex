// Pure grading for eval-answers.ts: no LLM judge, only facts the pipeline already verified.
// A citation reaching this point passed quote verification, so "cites an expected article" means
// "answered, grounded in verbatim text of the right article". Whether the sentence itself is right is
// NOT checked here: read the printed answers next to expected_answer_summary for that.
import { detectLanguage } from '../../services/search.service';
import { caseNumberPattern } from '../../services/decision-search.service';
import type { AnswerBasis, AskResult, Citation, DecisionCitation, Lang, UserQuery } from '../../interfaces/types';

export type Category = 'in_document' | 'out_of_document' | 'case_law';

export type EvalQuestion = {
  id: number;
  language: Lang;
  category: Category;
  question: string;
  expected_answer_summary?: string;
  /** case_law: the case law that answers it, e.g. "191/2015" (any zero-padding, see matchesCaseNumber) */
  expected_case_numbers?: string[];
  /** in_document: required. case_law: the article of an INGESTED Act the decision applies, when there is one */
  expected_articles?: string[];
  expected_title?: string;
};

export type Verdict =
  | 'correct'        // in-document: cites an expected article of the expected document; case-law: cites the expected decision
  | 'wrong_article'  // in-document or case-law: answered, but cites no expected article and no decision (read it: may be a labelling error)
  | 'missed'         // in-document or case-law: refused (see stoppedAt and retrieved)
  | 'article_only'   // case-law: answered from an expected article, without the decision (the best a statutes-only /ask can do)
  | 'other_decision' // case-law: cites a decision, not the expected one, and no expected article
  | 'refused'        // out-of-document: refused, as it should
  | 'answered'       // out-of-document: answered a question the corpus can't answer
  | 'error';         // every model failed

/**
 * Does a stored case number ("Arrêt N° 045/2019", "Ordonnance N°008/2015/CCJA") match one of the expected ones
 * ("45/2019")? Same rule as the case-number search (caseNumberPattern), so the eval and GET /api/decisions agree.
 */
export function matchesCaseNumber(expected: string[], actual: string | null): boolean {
  if (actual === null) return false;
  return expected.some((e) => {
    const pattern = caseNumberPattern(e);
    if (pattern === null) throw new Error(`Not a case number: "${e}" (expected_case_numbers in eval/questions.json)`);
    return new RegExp(pattern).test(actual);
  });
}

export type Grade = {
  id: number;
  category: Category;
  language: Lang;
  verdict: Verdict;
  stoppedAt: UserQuery['stoppedAt'];
  /** in-document and case-law with an article: was an expected article among the sources sent to the LLM? */
  retrieved: boolean | null;
  /** answered questions only: is the answer in the language of the question? */
  languageOk: boolean | null;
  /** answered questions only: the answer text and what detectLanguage read in it, to tell a model in the wrong
   *  language from a detector mistake (#37). */
  answer: string | null;
  detectedLanguage: Lang | null;
  citedArticles: string[];
  /** Case numbers (or titles) of the decisions cited. On an in-document question, any is noise. */
  citedDecisions: string[];
  basis: AnswerBasis | null;
  /** A decision is cited: does the answer name the court and the decision? null when no decision is cited. */
  attributes: boolean | null;
  /** An avis is cited: does the answer say the court "judged" or "ruled"? null when no avis is cited. */
  avisAsJudgment: boolean | null;
  model: string | null;
  latencyMs: number | null;
  costUsd: number | null;
};

const isExpected = (q: EvalQuestion, document: string, article: string) =>
  (q.expected_articles ?? []).includes(article) && (!q.expected_title || q.expected_title === document);

const decisionsOf = (citations: Citation[]): DecisionCitation[] =>
  citations.filter((c): c is DecisionCitation => c.type === 'decision');

const COURT = /\bCCJA\b|cour commune de justice|common court of justice/i;

/**
 * Prompt rule 3: a decision is attributed, never stated as the law. Checked on the answer text: it names the court and
 * the number of every decision it cites ("Selon la CCJA (arrêt n° 191/2015), …", any zero-padding). A decision without
 * a number (the avis "N° 001 du 17 juin 2015") can't be checked so: the court alone is required. null: no decision.
 * Mechanical: it can't tell "selon la CCJA" from a sentence that names the court and still states its view as the
 * law; the printed answers are read for that.
 */
export function attributesCaseLaw(answer: string, citations: Citation[]): boolean | null {
  const cited = decisionsOf(citations);
  if (cited.length === 0) return null;
  if (!COURT.test(answer)) return false;
  return cited.every((d) => {
    const pattern = caseNumberPattern(d.caseNumber ?? d.title);
    return pattern === null || new RegExp(pattern).test(answer);
  });
}

// Lookarounds, not \b: in JavaScript \b only knows ASCII letters, so "jugé," has no boundary after the é
const JUDGED = /(?<!\p{L})(?:a|ont|avait)\s+(?:jugé|décidé|statué|tranché)(?!\p{L})|\b(?:held|ruled|decided)\b/iu;

/**
 * Prompt rule 5: an avis decides no case. true when an avis is cited and the answer says the court judged or ruled.
 * null when no avis is cited. An answer citing an avis and an arrêt may say "a jugé" of the arrêt: printed for review.
 */
export function avisAsJudgment(answer: string, citations: Citation[]): boolean | null {
  if (!decisionsOf(citations).some((d) => d.decisionType === 'avis')) return null;
  return JUDGED.test(answer);
}

function verdictOf(q: EvalQuestion, response: AskResult['response']): Verdict {
  const citesExpected = response.citations.some((c) => c.type === 'article' && isExpected(q, c.document, c.article));
  const decisions = decisionsOf(response.citations);
  const citesExpectedDecision = decisions.some((d) => matchesCaseNumber(q.expected_case_numbers ?? [], d.caseNumber));
  switch (q.category) {
    case 'out_of_document':
      return response.found ? 'answered' : 'refused';
    case 'in_document':
      if (!response.found) return 'missed';
      return citesExpected ? 'correct' : 'wrong_article';
    case 'case_law':
      if (!response.found) return 'missed';
      if (citesExpectedDecision) return 'correct';
      if (citesExpected) return 'article_only';
      return decisions.length > 0 ? 'other_decision' : 'wrong_article';
    default: {
      const never: never = q.category;
      throw new Error(`Unknown category: ${String(never)}`);
    }
  }
}

export function gradeAnswer(q: EvalQuestion, result: AskResult): Grade {
  const { response, trace } = result;
  const citedArticles = response.citations.flatMap((c) => (c.type === 'article' ? [c.article] : []));
  const citedDecisions = decisionsOf(response.citations).map((d) => d.caseNumber ?? d.title);
  const hasArticle = (q.expected_articles ?? []).length > 0;
  const answer = response.found && response.answer ? response.answer : null;
  const detectedLanguage = answer ? detectLanguage(answer) : null;

  return {
    id: q.id,
    category: q.category,
    language: q.language,
    verdict: verdictOf(q, response),
    stoppedAt: trace.stoppedAt,
    retrieved: hasArticle ? trace.sourceArticles.some((s) => isExpected(q, s.document, s.article)) : null,
    languageOk: detectedLanguage ? detectedLanguage === q.language : null,
    answer,
    detectedLanguage,
    citedArticles,
    citedDecisions,
    basis: response.basis,
    attributes: answer ? attributesCaseLaw(answer, response.citations) : null,
    avisAsJudgment: answer ? avisAsJudgment(answer, response.citations) : null,
    model: trace.model,
    latencyMs: trace.latencyMs,
    costUsd: trace.costUsd,
  };
}

/** A question whose every model failed: no trace comes back, only the error. */
export const errorGrade = (q: EvalQuestion): Grade => ({
  id: q.id, category: q.category, language: q.language, verdict: 'error', stoppedAt: 'error', retrieved: null, languageOk: null,
  answer: null, detectedLanguage: null, citedArticles: [], citedDecisions: [], basis: null, attributes: null,
  avisAsJudgment: null, model: null, latencyMs: null, costUsd: null,
});

/** Nearest-rank percentile; null for an empty list. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

/** Over the grades where the check applies (non-null): how many are true. */
const ratio = (grades: Grade[], pick: (g: Grade) => boolean | null) => {
  const known = grades.map(pick).filter((v): v is boolean => v !== null);
  return { hits: known.filter(Boolean).length, total: known.length };
};

const countBy = <T>(items: T[], key: (t: T) => string | null) =>
  items.reduce<Record<string, number>>((acc, t) => {
    const k = key(t) ?? 'none';
    acc[k] = (acc[k] ?? 0) + 1;
    return acc;
  }, {});

export function summarize(grades: Grade[]) {
  const inDoc = grades.filter((g) => g.category === 'in_document');
  const outDoc = grades.filter((g) => g.category === 'out_of_document');
  const caseLaw = grades.filter((g) => g.category === 'case_law');
  // What counts as a success for each category, so one table can show category × language
  const success: Record<Category, Verdict[]> = {
    in_document: ['correct'], out_of_document: ['refused'], case_law: ['correct'],
  };
  const byCategoryLanguage: Record<string, { ok: number; total: number }> = {};
  for (const g of grades) {
    const cell = (byCategoryLanguage[`${g.category}/${g.language}`] ??= { ok: 0, total: 0 });
    cell.total++;
    if (success[g.category].includes(g.verdict)) cell.ok++;
  }
  const missed = inDoc.filter((g) => g.verdict === 'missed' || g.verdict === 'wrong_article');
  const answered = grades.filter((g) => g.languageOk !== null);
  const timed = grades.flatMap((g) => (g.latencyMs === null ? [] : [g.latencyMs]));
  const priced = grades.flatMap((g) => (g.costUsd === null ? [] : [g.costUsd]));
  const llmCalls = grades.filter((g) => g.model !== null);

  return {
    inDocument: {
      total: inDoc.length,
      correct: inDoc.filter((g) => g.verdict === 'correct').length,
      wrongArticle: inDoc.filter((g) => g.verdict === 'wrong_article').length,
      missedBy: countBy(inDoc.filter((g) => g.verdict === 'missed'), (g) => g.stoppedAt),
      errors: inDoc.filter((g) => g.verdict === 'error').length,
      // of the misses, how many had the right article in the sources: those are generation misses, not retrieval misses
      missesWithArticleRetrieved: missed.filter((g) => g.retrieved).length,
      misses: missed.length,
    },
    outOfDocument: {
      total: outDoc.length,
      refused: outDoc.filter((g) => g.verdict === 'refused').length,
      refusedBy: countBy(outDoc.filter((g) => g.verdict === 'refused'), (g) => g.stoppedAt),
      answered: outDoc.filter((g) => g.verdict === 'answered').length,
      errors: outDoc.filter((g) => g.verdict === 'error').length,
    },
    caseLaw: {
      total: caseLaw.length,
      correct: caseLaw.filter((g) => g.verdict === 'correct').length,
      articleOnly: caseLaw.filter((g) => g.verdict === 'article_only').length,
      otherDecision: caseLaw.filter((g) => g.verdict === 'other_decision').length,
      wrongArticle: caseLaw.filter((g) => g.verdict === 'wrong_article').length,
      missedBy: countBy(caseLaw.filter((g) => g.verdict === 'missed'), (g) => g.stoppedAt),
      errors: caseLaw.filter((g) => g.verdict === 'error').length,
    },
    byCategoryLanguage,
    // Rule 3: answers citing a decision that name the court and the decision
    attribution: ratio(grades, (g) => g.attributes),
    // Rule 5: answers citing an avis that call it a judgment (lower is better)
    avisAsJudgment: ratio(grades, (g) => g.avisAsJudgment),
    noise: {
      // A decision cited on a statute question, out of the statute questions answered
      statuteWithDecision: { hits: inDoc.filter((g) => g.citedDecisions.length > 0).length, total: inDoc.filter((g) => g.answer !== null).length },
      // An out-of-document question answered from a decision
      outAnsweredFromDecision: outDoc.filter((g) => g.verdict === 'answered' && g.citedDecisions.length > 0).length,
    },
    basis: countBy(grades.filter((g) => g.basis !== null), (g) => `${g.category}:${g.basis}`),
    language: { ok: answered.filter((g) => g.languageOk).length, answered: answered.length },
    latencyMs: {
      mean: timed.length ? Math.round(timed.reduce((a, b) => a + b, 0) / timed.length) : null,
      p50: percentile(timed, 50),
      p95: percentile(timed, 95),
    },
    cost: {
      totalUsd: priced.reduce((a, b) => a + b, 0),
      // per LLM call with a known price; threshold refusals cost nothing and would pull the mean down
      meanPerLlmCallUsd: priced.length ? priced.reduce((a, b) => a + b, 0) / priced.length : null,
      llmCalls: llmCalls.length,
      unpricedCalls: llmCalls.length - priced.length,
    },
    models: countBy(llmCalls, (g) => g.model),
  };
}
