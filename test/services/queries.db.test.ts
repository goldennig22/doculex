import { afterAll, describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import { db, sql } from '../../src/db/client';
import { queries } from '../../src/db/schema';
import { storeQuery } from '../../src/services/queries.service';
import type { UserQuery } from '../../src/interfaces/types';

const ROW: UserQuery = {
  question: 'Quel est le taux de TVA au Cameroun ?', language: 'fr', found: false, stoppedAt: 'threshold',
  topSimilarity: 0.41, topArticle: 0.41, topDecision: null, translatedQuestion: null, translationModel: null,
  model: null, inputTokens: null, outputTokens: null, costUsd: null, latencyMs: 120, source: 'eval',
};

describe.skipIf(!process.env.RUN_DB_TESTS)('queries.source against Postgres (§10 B21)', () => {
  const ids: string[] = [];
  afterAll(async () => {
    if (ids.length) await db.delete(queries).where(inArray(queries.id, ids));
  });

  it('stores where the question came from', async () => {
    const id = await storeQuery(ROW);
    ids.push(id);
    const [row] = await sql<{ source: string }[]>`SELECT source FROM queries WHERE id = ${id}`;
    expect(row.source).toBe('eval');
  });

  it("defaults to 'api' for a row written without it", async () => {
    const [row] = await sql<{ id: string; source: string }[]>`
      INSERT INTO queries (question, language, found, latency_ms) VALUES ('q', 'fr', false, 1) RETURNING id, source`;
    ids.push(row.id);
    expect(row.source).toBe('api');
  });

  it('accepts only api and eval', async () => {
    await expect(sql`INSERT INTO queries (question, language, found, latency_ms, source) VALUES ('q', 'fr', false, 1, 'demo')`)
      .rejects.toThrow(/invalid input value for enum query_source/);
  });
});
