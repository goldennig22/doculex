import { env } from '../config/env';
import { LlmAnswer, basisOf, checkCitations, userPrompt } from './answer.service';
import { detectLanguage } from './search.service';
import type { AskResponse, AskResult, AskTrace, QuerySource, UserQuery } from '../interfaces/types';
import { storeQuery } from './queries.service';
import { costUsd } from '../config/prices';
import { generateObjectWithFallback } from './llm.service';
import {
  buildSources, DEFAULT_MIX, rerankHybrid, retrieve, type KeywordQuery, type MixOptions,
} from './ask-retrieval.service';
import { translateQuestion, type Translation } from './translation.service';

// Rules 3 to 7 are for decisions (§10 A2). The prompt states them; the code enforces what it can check: quotes are
// verbatim, from a section where the court speaks, never from a party's grievance (answer.service.ts, checkCitation).
// The answer's wording itself is not checked: rules 3, 5 and 6 are the only defence there.
export const SYSTEM = `You answer questions about OHADA business law using ONLY the numbered sources provided.
There are two types of source:
- type="article": an article of a Uniform Act. This is the law.
- type="decision": a decision of a court (court="CCJA") applying the law. "Applies: source N" names the article sources it applies.
Rules:
1. Use only facts stated in the sources. Never use outside knowledge, even if you know the answer.
2. Cite every source you rely on by its number, with a short quote copied exactly from it.
3. A decision is never the law. Never state what a court said as what the law says: attribute it, with the court and
   the decision's number ("Selon la CCJA (arrêt n° 191/2015), …"; in English "According to the CCJA (judgment
   no. 191/2015), …").
4. When an article and a decision both answer, state the article first, then how the court read or applied it.
5. The form attribute says what a decision is. Only an arrêt (judgment) decides a case: "la CCJA a jugé que…". An avis
   (advisory opinion) answers a question put to the court and decides no case: "dans son avis n° 002/2015, la CCJA
   estime que…", never "a jugé" or "a décidé". An ordonnance is an order of the court's president.
6. In a decision, rely only on the court's own reasoning and ruling. What a party argues ("il est fait grief à
   l'arrêt…", "le requérant reproche…", "soutient que…") is not the court's view: never quote it or present it as such.
7. If "Applies:" says the court applied another version of an article than the source holds, say so in a few words.
8. If the sources do not contain the answer, set found to false, answer to "" and citations to [].
9. Answer in the language of the question (French or English), even if the sources are in the other language.
10. Be concise: 2 to 5 sentences. You are a research aid, not a lawyer.`;

// A person is waiting: 20 s for the whole chain, at most 12 s per model (the primary once took 9.95 s).
const generateWithFallback = (prompt: string) => generateObjectWithFallback({
  label: '[ask]', system: SYSTEM, prompt, schema: LlmAnswer, deadlineMs: 20_000, maxAttemptMs: 12_000,
});

/** ASK_MIX and its parameter (env.ts refuses to start when the chosen strategy's parameter is missing). */
const MIX: MixOptions = {
  ...DEFAULT_MIX, strategy: env.ASK_MIX, floor: env.ASK_DECISION_FLOOR, margin: env.ASK_DECISION_MARGIN,
};

export type HybridOptions = { enabled: boolean; keywordWeight: number };
const HYBRID: HybridOptions = { enabled: env.ASK_HYBRID, keywordWeight: env.ASK_KEYWORD_WEIGHT };

/** What the API returns. The eval calls answerQuestion to also get the trace. */
export async function askQuestion(question: string): Promise<AskResponse> {
  return (await answerQuestion(question)).response;
}

type TraceExtras = Omit<AskTrace, keyof UserQuery>;
type Spend = Pick<UserQuery, 'inputTokens' | 'outputTokens' | 'costUsd'>;
const NO_SPEND: Spend = { inputTokens: null, outputTokens: null, costUsd: null };
/** How a question ended, and what the answering call cost when there was one. */
type Outcome = Pick<UserQuery, 'found' | 'stoppedAt'> & Partial<Pick<UserQuery, 'model'> & Spend>;

/** Both calls of a question in one figure: null only when neither reported it. */
const plus = (a: number | null, b: number | null): number | null => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
export const addSpend = (a: Spend, b: Spend): Spend => ({
  inputTokens: plus(a.inputTokens, b.inputTokens),
  outputTokens: plus(a.outputTokens, b.outputTokens),
  costUsd: plus(a.costUsd, b.costUsd),
});

/**
 * `source`: who asked, logged in queries.source ('eval' for the eval script, so its rows stay apart).
 * `mix`, `hybrid`: ASK_MIX and ASK_HYBRID by default; the eval passes its own to compare settings in one run.
 */
export async function answerQuestion(
  question: string,
  { source = 'api', mix = MIX, hybrid = HYBRID }: { source?: QuerySource; mix?: MixOptions; hybrid?: HybridOptions } = {},
): Promise<AskResult> {
  const started = performance.now();
  const language = detectLanguage(question);
  const retrieval = await retrieve(question, mix);
  const { topSimilarity, topArticle, topDecision } = retrieval;
  const notFound: AskResponse = { found: false, answer: null, citations: [], basis: null, confidence: null, language };
  let translation: Translation | null = null;

  // Every exit goes through here: one queries row per question, and the same values returned as the trace.
  // The row is built in memory first, so a failed insert still returns a complete trace.
  const finish = async (outcome: Outcome, response: AskResponse, extras: Partial<TraceExtras> = {}): Promise<AskResult> => {
    const answering: Spend = {
      inputTokens: outcome.inputTokens ?? null, outputTokens: outcome.outputTokens ?? null, costUsd: outcome.costUsd ?? null,
    };
    const query: UserQuery = {
      question, language, topSimilarity, topArticle, topDecision, source,
      found: outcome.found,
      stoppedAt: outcome.stoppedAt,
      model: outcome.model ?? null,
      translatedQuestion: translation?.text ?? null,
      translationModel: translation?.model ?? null,
      ...addSpend(answering, translation ?? NO_SPEND),
      latencyMs: Math.round(performance.now() - started),
    };
    // Logging must never break an answer: the error is reported, the answer still goes out
    const id = await storeQuery(query).catch((err: unknown) => {
      console.error('[ask] could not log query', err);
      return undefined;
    });
    const trace: AskTrace = { ...query, id, sourceArticles: [], sourceDecisions: [], rejectedCitations: [], ...extras };
    return { response, trace };
  };

  // Layer 1: too far from every source the strategy may use → refuse without calling the LLM
  if (topSimilarity < env.MIN_SIMILARITY) {
    return finish({ found: false, stoppedAt: 'threshold' }, notFound);
  }

  // Hybrid (§10 A3): keyword search on the question and on its translation re-ranks the articles. After layer 1, so a
  // refused question pays for no translation. A failed translation leaves the original question's keywords only.
  let candidates = retrieval.candidates;
  if (hybrid.enabled) {
    translation = await translateQuestion(question, language);
    const queries: KeywordQuery[] = [{ text: question, lang: language }];
    if (translation?.text) queries.push({ text: translation.text, lang: translation.lang });
    candidates = await rerankHybrid(retrieval.pool, queries, mix, hybrid.keywordWeight);
  }

  const sources = await buildSources(candidates);
  const refs: Partial<TraceExtras> = {
    sourceArticles: sources.flatMap((s) => (s.kind === 'article' ? [{ document: s.documentTitle, article: s.articleRef }] : [])),
    sourceDecisions: sources.flatMap((s) => (s.kind === 'decision' ? [{ caseNumber: s.caseNumber, section: s.section }] : [])),
  };

  let generated: Awaited<ReturnType<typeof generateWithFallback>>;
  try {
    generated = await generateWithFallback(userPrompt(question, sources, language));
  } catch (err) {
    await finish({ found: false, stoppedAt: 'error' }, notFound, refs);
    throw err; // the error handler turns it into a clean 500
  }

  const { output, usage, modelName } = generated;
  const spend = {
    model: modelName,
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    costUsd: costUsd(modelName, usage.inputTokens, usage.outputTokens),
  };

  // Layer 2a: the model says the sources don't contain the answer
  if (!output.found) {
    return finish({ found: false, stoppedAt: 'llm', ...spend }, notFound, refs);
  }

  // Layer 2b: an answer with no citation we can verify is not shown. For a decision, "verify" also means the quote
  // is the court's, not a party's (party-argument.ts)
  const { citations, rejected } = checkCitations(output, sources);
  const traced = { ...refs, rejectedCitations: rejected };
  if (citations.length === 0) {
    return finish({ found: false, stoppedAt: 'no_valid_citation', ...spend }, notFound, traced);
  }

  return finish(
    { found: true, stoppedAt: null, ...spend },
    { found: true, answer: output.answer, citations, basis: basisOf(citations), confidence: output.confidence, language },
    traced,
  );
}
