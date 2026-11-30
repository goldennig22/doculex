import { describe, it, expect, vi, beforeEach } from 'vitest';
import { generateText } from 'ai';
import { answerQuestion, askQuestion } from '../../src/services/ask.service';
import { buildSources, DEFAULT_MIX, rerankHybrid, retrieve, type ArticleCandidate } from '../../src/services/ask-retrieval.service';
import { translateQuestion, type Translation } from '../../src/services/translation.service';
import { storeQuery } from '../../src/services/queries.service';
import { LlmAnswer } from '../../src/services/answer.service';
import type { ArticleSource, DecisionSource, Source } from '../../src/interfaces/types';

// Never call an LLM, the embedding provider or Postgres here. `Output` stays real: ask.service uses it at import.
vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  generateText: vi.fn(),
}));
// Retrieval is mocked as a whole: what's tested here is what answerQuestion does with what it gets back
vi.mock('../../src/services/ask-retrieval.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/ask-retrieval.service')>()), // keeps DEFAULT_MIX
  retrieve: vi.fn(),
  buildSources: vi.fn(),
  rerankHybrid: vi.fn(),
}));
vi.mock('../../src/services/translation.service', () => ({ translateQuestion: vi.fn() }));
vi.mock('../../src/services/queries.service', () => ({ storeQuery: vi.fn() }));

// Model names come from vitest.config.ts: test-primary → test-second → test-fallback. MIN_SIMILARITY = 0.6.
const TITLE = 'Acte uniforme OHADA du 15 décembre 2010 portant sur le droit commercial généra';
const Q1 = "Quelles sont les conditions requises pour qu'une personne physique ait la qualité de commerçant ?";
const ART2 = "Est commerçant celui qui fait de l'accomplissement d'actes de commerce par nature sa profession.";
const ART6 = "Nul ne peut accomplir des actes de commerce à titre de profession habituelle, s'il n'est juridiquement capable d'exercer le commerce.";

const candidate = (articleRef: string, similarity: number): ArticleCandidate => ({
  kind: 'article', id: `chunk-${articleRef}`, articleRef, pageStart: 3, content: '', similarity,
  documentTitle: TITLE, documentId: 'doc-fr',
});
const article = (n: number, articleRef: string, content: string, pageStart: number, pageEnd: number): ArticleSource => ({
  kind: 'article', n, documentId: 'doc-fr', documentTitle: TITLE, articleRef, pageStart, pageEnd, content,
  sectionPath: 'LIVRE I > TITRE I', actCode: 'AUDCG', actVersion: '2010',
});
const EMPTY_POOL = { embedding: [], articles: [], decisions: [] };
/** What retrieve returns once: the candidates found, and the similarity layer 1 reads. */
const retrieval = (topSimilarity: number, candidates = [candidate('2', topSimilarity)]) =>
  vi.mocked(retrieve).mockResolvedValueOnce({ candidates, topSimilarity, topArticle: topSimilarity, topDecision: null, pool: EMPTY_POOL });
const withSources = (sources: Source[]) => vi.mocked(buildSources).mockResolvedValueOnce(sources);

/**
 * A partial generateText result: ask.service only reads `output` and `usage`.
 * The cast is limited to this test double; if the service starts reading another field, the tests fail on undefined.
 */
const fakeResult = (output: LlmAnswer, usage = { inputTokens: 3120, outputTokens: 210 }) =>
  ({ output, usage }) as unknown as Awaited<ReturnType<typeof generateText>>;

const answered = (citations: LlmAnswer['citations']): LlmAnswer => ({
  found: true, answer: "Est commerçant celui qui fait des actes de commerce par nature sa profession (art. 2).",
  citations, confidence: 'high',
});
const GOOD_QUOTE = "fait de l'accomplissement d'actes de commerce";

/** The single queries row written for this question. */
const loggedRow = () => {
  expect(storeQuery).toHaveBeenCalledTimes(1);
  return vi.mocked(storeQuery).mock.calls[0][0];
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});  // "[ask] model failed" lines from the fallback tests
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(storeQuery).mockResolvedValue('query-1');
  // Retrieval for Q1: Art. 2 then Art. 6, well above the threshold
  vi.mocked(retrieve).mockResolvedValue({
    candidates: [candidate('2', 0.78), candidate('6', 0.71)], topSimilarity: 0.78, topArticle: 0.78, topDecision: null,
    pool: EMPTY_POOL,
  });
  vi.mocked(buildSources).mockResolvedValue([article(1, '2', ART2, 3, 3), article(2, '6', ART6, 4, 5)]);
});

describe('answerQuestion: where the question came from (§10 B21)', () => {
  it("logs 'api' by default, which is what the route uses", async () => {
    retrieval(0.41);
    await answerQuestion('Quel est le taux de TVA au Cameroun ?');
    expect(loggedRow()).toMatchObject({ source: 'api' });
  });

  it("logs 'eval' when the eval script asks", async () => {
    retrieval(0.41);
    const { trace } = await answerQuestion('Quel est le taux de TVA au Cameroun ?', { source: 'eval' });
    expect(loggedRow()).toMatchObject({ source: 'eval' });
    expect(trace.source).toBe('eval');
  });
});

describe('answerQuestion: retrieval', () => {
  it('uses ASK_MIX by default (statutes, unset in the tests) and the mix it is given otherwise', async () => {
    vi.mocked(generateText).mockResolvedValue(fakeResult({ found: false, answer: '', citations: [], confidence: 'low' }));
    await answerQuestion(Q1);
    expect(vi.mocked(retrieve).mock.calls[0][1]).toMatchObject({ strategy: 'statutes', total: 5 });

    const mix = { ...DEFAULT_MIX, strategy: 'quota_margin' as const, margin: 0.03 };
    await answerQuestion(Q1, { mix });
    expect(vi.mocked(retrieve).mock.calls[1][1]).toEqual(mix);
  });
});

describe('answerQuestion: layer 1 (similarity threshold)', () => {
  it('refuses below MIN_SIMILARITY without building sources or calling the LLM', async () => {
    retrieval(0.41);

    const { response, trace } = await answerQuestion('Quel est le taux de TVA au Cameroun ?');

    expect(response).toEqual({ found: false, answer: null, citations: [], basis: null, confidence: null, language: 'fr' });
    expect(buildSources).not.toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
    expect(loggedRow()).toMatchObject({ found: false, stoppedAt: 'threshold', topSimilarity: 0.41, model: null, costUsd: null });
    expect(trace).toMatchObject({
      stoppedAt: 'threshold', sourceArticles: [], sourceDecisions: [], topArticle: 0.41, topDecision: null, id: 'query-1',
    });
  });

  it('treats an empty search result as similarity 0', async () => {
    retrieval(0, []);

    const { trace } = await answerQuestion(Q1);

    expect(generateText).not.toHaveBeenCalled();
    expect(trace).toMatchObject({ stoppedAt: 'threshold', topSimilarity: 0 });
  });
});

describe('answerQuestion: answers', () => {
  it('maps a verified citation to document, article and pages, and logs the spend', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(fakeResult(answered([{ source: 1, quote: GOOD_QUOTE }])));

    const { response, trace } = await answerQuestion(Q1);

    expect(response).toMatchObject({ found: true, basis: 'statute', confidence: 'high', language: 'fr' });
    expect(response.citations).toEqual([{ type: 'article', document: TITLE, article: '2', pages: [3, 3], quote: GOOD_QUOTE }]);
    expect(loggedRow()).toMatchObject({
      found: true, stoppedAt: null, model: 'test-primary', inputTokens: 3120, outputTokens: 210,
    });
    expect(trace.sourceArticles).toEqual([{ document: TITLE, article: '2' }, { document: TITLE, article: '6' }]);
  });

  it('drops a citation to a source that does not exist and keeps the valid one', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(fakeResult(answered([
      { source: 9, quote: GOOD_QUOTE },
      { source: 1, quote: GOOD_QUOTE },
    ])));

    const { response, trace } = await answerQuestion(Q1);

    expect(response.found).toBe(true);
    expect(response.citations.map((c) => (c.type === 'article' ? c.article : c.section))).toEqual(['2']);
    expect(trace.rejectedCitations).toEqual([{ source: 9, reason: 'unknown_source' }]);
  });

  it('turns the answer into found:false when no quote can be verified (layer 2b)', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(fakeResult(answered([
      { source: 1, quote: 'le commerçant doit avoir au moins dix-huit ans révolus' }, // not in Art. 2
    ])));

    const { response, trace } = await answerQuestion(Q1);

    expect(response).toMatchObject({ found: false, answer: null, citations: [], basis: null });
    expect(loggedRow()).toMatchObject({ found: false, stoppedAt: 'no_valid_citation', model: 'test-primary' });
    expect(trace.stoppedAt).toBe('no_valid_citation');
  });

  it('refuses when the model returns found:false (layer 2a), and still logs the spend', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(fakeResult({ found: false, answer: '', citations: [], confidence: 'low' }));

    const { response } = await answerQuestion(Q1);

    expect(response.found).toBe(false);
    expect(loggedRow()).toMatchObject({ found: false, stoppedAt: 'llm', model: 'test-primary', inputTokens: 3120 });
  });
});

describe('answerQuestion: decisions', () => {
  // Arrêt 191/2015, moyen-1, shortened: the party's grievance, then the court's answer
  const MOYEN = "Attendu que le recourant reproche à l'arrêt entrepris d'avoir violé l'article 864 ; qu'ainsi les conditions " +
    "de la société de fait ne sont pas réunies ; Mais attendu que les juges du fond ont pu déduire un comportement non " +
    "équivoque de s'associer en vue de la création d'une société de fait ;";
  const decision: DecisionSource = {
    kind: 'decision', n: 2, documentId: 'doc-191', documentTitle: 'CCJA, arrêt n° 191/2015', content: MOYEN,
    pageStart: 2, pageEnd: 3, decisionId: '7b7f1f8e-3f4a-4c2e-9d55-0a1b2c3d4e5f', caseNumber: 'Arrêt N° 191/2015',
    court: 'CCJA', decisionDate: '2015-12-17', decisionType: 'arret', section: 'moyen-1', interprets: [],
  };
  const Q43 = "Comment la CCJA apprécie-t-elle l'existence d'une société de fait ?";

  beforeEach(() => {
    vi.mocked(retrieve).mockResolvedValue({
      candidates: [candidate('864', 0.63)], topSimilarity: 0.77, topArticle: 0.63, topDecision: 0.77, pool: EMPTY_POOL,
    });
    withSources([article(1, '864', 'Il y a société de fait lorsque deux personnes se comportent comme des associés.', 9, 9), decision]);
  });

  it('a decision quote in the court\'s words comes back as a typed decision citation', async () => {
    const quote = "un comportement non équivoque de s'associer";
    vi.mocked(generateText).mockResolvedValueOnce(fakeResult(answered([{ source: 2, quote }])));

    const { response, trace } = await answerQuestion(Q43);

    expect(response.citations).toEqual([{
      type: 'decision', decisionId: decision.decisionId, title: 'CCJA, arrêt n° 191/2015', caseNumber: 'Arrêt N° 191/2015',
      court: 'CCJA', decisionDate: '2015-12-17', decisionType: 'arret', section: 'moyen-1', pages: [2, 3], quote,
    }]);
    expect(response.basis).toBe('case_law'); // the only citation shown is a decision
    expect(trace).toMatchObject({
      sourceArticles: [{ document: TITLE, article: '864' }],
      sourceDecisions: [{ caseNumber: 'Arrêt N° 191/2015', section: 'moyen-1' }],
      topArticle: 0.63, topDecision: 0.77,
    });
  });

  it("an answer resting only on the party's grievance is refused, and the trace says why", async () => {
    vi.mocked(generateText).mockResolvedValueOnce(fakeResult(answered([
      { source: 2, quote: 'les conditions de la société de fait ne sont pas réunies' },
    ])));

    const { response, trace } = await answerQuestion(Q43);

    expect(response.found).toBe(false);
    expect(trace).toMatchObject({ stoppedAt: 'no_valid_citation', rejectedCitations: [{ source: 2, reason: 'party_argument' }] });
  });
});

describe('answerQuestion: model fallback', () => {
  it('uses the second model when the primary throws', async () => {
    vi.mocked(generateText)
      .mockRejectedValueOnce(new Error('overloaded'))
      .mockResolvedValueOnce(fakeResult(answered([{ source: 1, quote: GOOD_QUOTE }])));

    const { response } = await answerQuestion(Q1);

    expect(response.found).toBe(true);
    expect(generateText).toHaveBeenCalledTimes(2);
    expect(loggedRow()).toMatchObject({ found: true, model: 'test-second' });
  });

  it('uses the last fallback when the first two throw', async () => {
    vi.mocked(generateText)
      .mockRejectedValueOnce(new Error('overloaded'))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(fakeResult(answered([{ source: 1, quote: GOOD_QUOTE }])));

    await answerQuestion(Q1);

    expect(loggedRow()).toMatchObject({ found: true, model: 'test-fallback' });
  });

  it('throws the last error when every model fails, after logging stopped_at = error', async () => {
    vi.mocked(generateText)
      .mockRejectedValueOnce(new Error('overloaded'))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('quota exceeded'));

    await expect(answerQuestion(Q1)).rejects.toThrow('quota exceeded');
    expect(loggedRow()).toMatchObject({ found: false, stoppedAt: 'error', model: null });
  });
});

describe('answerQuestion: logging', () => {
  it('still answers when the queries insert fails', async () => {
    vi.mocked(storeQuery).mockRejectedValueOnce(new Error('connection refused'));
    vi.mocked(generateText).mockResolvedValueOnce(fakeResult(answered([{ source: 1, quote: GOOD_QUOTE }])));

    const { response, trace } = await answerQuestion(Q1);

    expect(response.found).toBe(true);
    expect(trace.id).toBeUndefined();
    expect(console.error).toHaveBeenCalled(); // reported, not swallowed
  });
});

describe('askQuestion', () => {
  it('returns only the API response, without the trace', async () => {
    vi.mocked(generateText).mockResolvedValueOnce(fakeResult(answered([{ source: 1, quote: GOOD_QUOTE }])));

    const res = await askQuestion(Q1);

    expect(res).not.toHaveProperty('trace');
    expect(res.found).toBe(true);
  });
});

describe('answerQuestion: hybrid ranking and query translation (§10 A3)', () => {
  const HYBRID = { enabled: true, keywordWeight: 0.5 };
  const Q43 = "Comment la CCJA apprécie-t-elle l'existence d'une société de fait ?";
  const Q43_EN = 'How does the CCJA assess the existence of a de facto partnership?';
  const translated = (over: Partial<Translation> = {}): Translation => ({
    text: Q43_EN, lang: 'en', model: 'test-primary', inputTokens: 58, outputTokens: 14, costUsd: 0.00001, latencyMs: 640,
    ...over,
  });
  const reranked = [candidate('864', 0.627), candidate('867', 0.623)];

  beforeEach(() => {
    vi.mocked(rerankHybrid).mockResolvedValue(reranked);
    vi.mocked(generateText).mockResolvedValue(fakeResult(answered([{ source: 1, quote: GOOD_QUOTE }])));
  });

  it('off (ASK_HYBRID unset in the tests): no translation, the vector candidates as they are', async () => {
    await answerQuestion(Q43);

    expect(translateQuestion).not.toHaveBeenCalled();
    expect(rerankHybrid).not.toHaveBeenCalled();
    expect(vi.mocked(buildSources).mock.calls[0][0]).toEqual([candidate('2', 0.78), candidate('6', 0.71)]);
    expect(loggedRow()).toMatchObject({ translatedQuestion: null, translationModel: null });
  });

  it('on: translates after layer 1, ranks on both keyword searches, and sends the re-ranked candidates', async () => {
    vi.mocked(translateQuestion).mockResolvedValueOnce(translated());

    await answerQuestion(Q43, { hybrid: HYBRID });

    expect(translateQuestion).toHaveBeenCalledWith(Q43, 'fr');
    const [pool, queries, , weight] = vi.mocked(rerankHybrid).mock.calls[0];
    expect(pool).toBe(EMPTY_POOL);
    expect(queries).toEqual([{ text: Q43, lang: 'fr' }, { text: Q43_EN, lang: 'en' }]);
    expect(weight).toBe(0.5);
    expect(vi.mocked(buildSources).mock.calls[0][0]).toBe(reranked);
    expect(loggedRow()).toMatchObject({ translatedQuestion: Q43_EN, translationModel: 'test-primary' });
  });

  it('refused by layer 1: no translation, so nothing more to pay', async () => {
    retrieval(0.41);

    await answerQuestion('Quel est le taux de TVA au Cameroun ?', { hybrid: HYBRID });

    expect(translateQuestion).not.toHaveBeenCalled();
    expect(loggedRow()).toMatchObject({ stoppedAt: 'threshold', translatedQuestion: null, costUsd: null });
  });

  it('a failed translation is not an error: keyword search runs on the question alone', async () => {
    vi.mocked(translateQuestion).mockResolvedValueOnce(null);

    const { response } = await answerQuestion(Q43, { hybrid: HYBRID });

    expect(response.found).toBe(true);
    expect(vi.mocked(rerankHybrid).mock.calls[0][1]).toEqual([{ text: Q43, lang: 'fr' }]);
    expect(loggedRow()).toMatchObject({ translatedQuestion: null, translationModel: null });
  });

  it('both calls in the cost: tokens and dollars add up, the model column is the answering one', async () => {
    vi.mocked(translateQuestion).mockResolvedValueOnce(translated());

    await answerQuestion(Q43, { hybrid: HYBRID });

    const row = loggedRow();
    expect(row).toMatchObject({ model: 'test-primary', inputTokens: 3120 + 58, outputTokens: 210 + 14 });
    expect(row.costUsd).toBeGreaterThanOrEqual(0.00001);
  });

  it('an unusable translation is not searched, but was billed: its cost counts', async () => {
    vi.mocked(translateQuestion).mockResolvedValueOnce(translated({ text: null }));

    await answerQuestion(Q43, { hybrid: HYBRID });

    expect(vi.mocked(rerankHybrid).mock.calls[0][1]).toHaveLength(1);
    expect(loggedRow()).toMatchObject({ translatedQuestion: null, translationModel: 'test-primary', inputTokens: 3120 + 58 });
  });

  it("the answer fails after a translation: the row still carries the translation's cost", async () => {
    vi.mocked(translateQuestion).mockResolvedValueOnce(translated());
    vi.mocked(generateText).mockReset();
    vi.mocked(generateText).mockRejectedValue(new Error('overloaded'));

    await expect(answerQuestion(Q43, { hybrid: HYBRID })).rejects.toThrow();
    expect(loggedRow()).toMatchObject({ stoppedAt: 'error', inputTokens: 58, outputTokens: 14, costUsd: 0.00001 });
  });
});
