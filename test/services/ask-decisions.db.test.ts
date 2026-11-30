import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { generateText } from 'ai';
import { eq, inArray } from 'drizzle-orm';
import { db, sql } from '../../src/db/client';
import { apiKeys, chunks, decisions, documents } from '../../src/db/schema';
import { embedDocuments, embedQuery } from '../../src/services/embeddings.service';
import { createApiKey } from '../../src/services/api-keys.service';
import { ingestDecision } from '../../src/services/decisions.service';
import { runEmbedDecision } from '../../src/jobs/embed-decision.job';
import { answerQuestion } from '../../src/services/ask.service';
import { DEFAULT_MIX, type MixOptions } from '../../src/services/ask-retrieval.service';
import type { LlmAnswer } from '../../src/services/answer.service';

// /ask with decisions, against real Postgres: what reaches the prompt. The LLM and the embedding provider are mocked
// (the prompt is read from the generateText call); queries rows are not written.
vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  generateText: vi.fn(),
}));
vi.mock('../../src/services/embeddings.service', () => ({
  embedQuery: vi.fn(),
  embedDocuments: vi.fn(),
  EMBEDDING_MODEL: 'test-model',
  DIMENSIONS: 1536,
}));
vi.mock('../../src/jobs/queue', () => ({
  enqueueExtraction: vi.fn(), enqueueAnonymisation: vi.fn(), enqueueEmbedding: vi.fn(), enqueueCitationLinking: vi.fn(),
}));
vi.mock('../../src/services/queries.service', () => ({ storeQuery: vi.fn().mockResolvedValue(undefined) }));

const DIMS = 1536;
const AXIS = 720; // apart from the axes the other suites use: they run in parallel on the same database
const vector = (weights: Record<number, number>) => Array.from({ length: DIMS }, (_, j) => weights[j] ?? 0);
const QUESTION = vector({ [AXIS]: 1 });

const JUDGMENT = [
  "La Cour Commune de Justice et d'Arbitrage a rendu l'Arrêt suivant :",
  "Sur le recours formé par la Société Alpha SA en cassation de l'arrêt de la Cour d'appel du Littoral ;",
  "Attendu, selon l'arrêt attaqué, que la Société Alpha SA a assigné la Société Gamma SARL en paiement ;",
  "Sur le premier moyen, tiré de la violation de l'article 7 de l'Acte uniforme portant sur le droit commercial général",
  "Attendu qu'il est fait grief à l'arrêt d'avoir retenu la qualité de commerçant d'un mineur ; Mais attendu que le défendeur était émancipé ;",
  'PAR CES MOTIFS :',
  'Rejette le pourvoi.',
  'Ainsi fait, jugé et prononcé.',
].join('\n');
const STATUTE_TEXT = "Le mineur, sauf s'il est émancipé, ne peut avoir la qualité de commerçant ni effectuer des actes de commerce.";

// quota_margin with margin 0: a decision counts when it beats the best article (0.8 here)
const MIX: MixOptions = { ...DEFAULT_MIX, strategy: 'quota_margin', margin: 0 };

const llmSays = (output: LlmAnswer) => vi.mocked(generateText).mockResolvedValueOnce(
  { output, usage: { inputTokens: 900, outputTokens: 60 } } as unknown as Awaited<ReturnType<typeof generateText>>);
const promptSent = (): string => {
  expect(generateText).toHaveBeenCalledTimes(1);
  const [call] = vi.mocked(generateText).mock.calls[0];
  return String((call as { prompt: unknown }).prompt);
};

describe.skipIf(!process.env.RUN_DB_TESTS)('/ask with decisions: what reaches the prompt', () => {
  let contributorId = '';
  let reviewerId = '';
  let decisionId = '';
  const documentIds: string[] = [];

  beforeAll(async () => {
    contributorId = (await createApiKey('contributor', 'test-ask-contributor')).id;
    reviewerId = (await createApiKey('reviewer', 'test-ask-reviewer')).id;

    // A statute article at similarity 0.8 to the question: enough to pass layer 1 (MIN_SIMILARITY 0.6)
    const [statute] = await db.insert(documents)
      .values({ kind: 'statute', title: 'AUDCG (test ask)', language: 'fr' }).returning({ id: documents.id });
    documentIds.push(statute.id);
    await db.insert(chunks).values({
      documentId: statute.id, articleRef: '7', part: 0, pageStart: 2, pageEnd: 2, lang: 'fr', content: STATUTE_TEXT,
      embedding: vector({ [AXIS]: 0.8, [AXIS + 1]: 0.6 }),
    });

    // Every section of the decision is AT the question (similarity 1.0), except the dispositif
    vi.mocked(embedDocuments).mockImplementation(async (texts: string[]) =>
      texts.map((t) => (t.includes('Rejette le pourvoi') ? vector({ [AXIS + 2]: 1 }) : QUESTION)));
    const stored = await ingestDecision(
      { text: JUDGMENT, title: 'CCJA, arrêt de test (ask)', language: 'fr', sourceName: 'test', caseNumber: 'Arrêt N° 999/2015' },
      contributorId,
    );
    decisionId = stored.id;
    documentIds.push(stored.documentId);
    await runEmbedDecision(stored.documentId);
  });

  afterAll(async () => {
    if (documentIds.length) await db.delete(documents).where(inArray(documents.id, documentIds)); // cascades
    await db.delete(apiKeys).where(inArray(apiKeys.id, [contributorId, reviewerId].filter(Boolean)));
    await sql.end();
  });

  beforeEach(() => {
    vi.mocked(generateText).mockReset();
    vi.mocked(embedQuery).mockResolvedValue(QUESTION);
  });

  it('a draft at similarity 1.0 never reaches the prompt, nor lets the question through layer 1', async () => {
    llmSays({ found: true, answer: 'Non.', citations: [{ source: 1, quote: 'ne peut avoir la qualité de commerçant' }], confidence: 'high' });

    const { trace } = await answerQuestion('Un mineur peut-il être commerçant ?', { mix: MIX });

    const prompt = promptSent();
    expect(prompt).toContain(STATUTE_TEXT);
    expect(prompt).not.toContain('type="decision"');
    expect(prompt).not.toContain('Mais attendu que le défendeur était émancipé');
    expect(trace.topSimilarity).toBeCloseTo(0.8);
    expect(trace.topDecision ?? 0).toBeLessThan(0.99);
    expect(trace.sourceDecisions).toEqual([]);
  });

  it('once published: in the prompt after the article, with its quotable section; its faits never', async () => {
    await db.update(decisions)
      .set({
        status: 'published', publishedAt: new Date(), reviewedBy: reviewerId, court: 'CCJA', decisionDate: '2015-12-17',
        captionText: null, anonymisationStatus: 'done',
      })
      .where(eq(decisions.id, decisionId));
    llmSays({
      found: true, answer: 'Selon la CCJA, un mineur émancipé peut être commerçant.', confidence: 'high',
      citations: [
        { source: 1, quote: "sauf s'il est émancipé, ne peut avoir" },
        { source: 2, quote: 'le défendeur était émancipé' },
        { source: 2, quote: "retenu la qualité de commerçant d'un mineur" }, // the grievance
      ],
    });

    const { response, trace } = await answerQuestion('Un mineur peut-il être commerçant ?', { mix: MIX });

    const prompt = promptSent();
    expect(prompt.indexOf('<source n="1" type="article"')).toBeGreaterThanOrEqual(0);
    expect(prompt).toContain('<source n="2" type="decision" court="CCJA" decision="Arrêt N° 999/2015" form="arrêt (judgment)"');
    expect(prompt).toContain('Mais attendu que le défendeur était émancipé');
    expect(prompt).not.toContain('a assigné la Société Gamma SARL'); // faits: matched at 1.0, but never sent

    expect(trace).toMatchObject({
      topDecision: expect.closeTo(1, 5),
      sourceDecisions: [{ caseNumber: 'Arrêt N° 999/2015', section: 'moyen-1' }],
      rejectedCitations: [{ source: 2, reason: 'party_argument' }],
    });
    expect(response.citations.map((c) => c.type)).toEqual(['article', 'decision']);
    expect(response.basis).toBe('mixed');
    expect(response.citations[1]).toMatchObject({ type: 'decision', decisionId, section: 'moyen-1', decisionType: 'arret' });
  });
});
