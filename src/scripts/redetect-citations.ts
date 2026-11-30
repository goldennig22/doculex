// Runs citation linking again for decisions already linked, after a detector or act-table fix. The same job as the
// queue runs: rule and LLM links are replaced, a reviewer's are kept, then everything is graded again. Decisions not
// anonymised yet are refused (the LLM pass would read clear names). The LLM is called only for references the rules
// leave without an act: a real, paid call for those.
//   npm run decisions:redetect-citations -- --case "101/2015"
//   npm run decisions:redetect-citations -- --id <uuid> [--id <uuid> …]
//   npm run decisions:redetect-citations -- --all
//   production: docker compose exec app node dist/scripts/redetect-citations.js --case …
import { parseArgs } from 'node:util';
import { sql } from '../db/client';
import { redetectCitations } from '../jobs/link-citations.job';

type Target = { id: string; caseNumber: string | null };

async function targets(values: { id?: string[]; case?: string; all?: boolean }): Promise<Target[]> {
  const chosen = [values.id?.length ? 'id' : null, values.case ? 'case' : null, values.all ? 'all' : null].filter(Boolean);
  if (chosen.length !== 1) throw new Error('Usage: exactly one of --id <uuid> (repeatable), --case "<part of the case number>", --all');
  if (values.id?.length) {
    return sql<Target[]>`SELECT id, case_number AS "caseNumber" FROM decisions WHERE id = ANY(${values.id}::uuid[])`;
  }
  if (values.case) {
    return sql<Target[]>`SELECT id, case_number AS "caseNumber" FROM decisions WHERE case_number ILIKE ${`%${values.case}%`}`;
  }
  return sql<Target[]>`SELECT id, case_number AS "caseNumber" FROM decisions WHERE status <> 'rejected' ORDER BY created_at`;
}

/** "high 3, medium 1, low 2": the decision's links by confidence. */
async function linkCounts(decisionId: string): Promise<string> {
  const rows = await sql<{ confidence: string; n: number }[]>`
    SELECT confidence, count(*)::int AS n FROM decision_citations WHERE decision_id = ${decisionId} GROUP BY 1 ORDER BY 1`;
  return rows.map((r) => `${r.confidence} ${r.n}`).join(', ') || 'none';
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { id: { type: 'string', multiple: true }, case: { type: 'string' }, all: { type: 'boolean' } },
  });
  const list = await targets(values);
  if (list.length === 0) throw new Error('No decision matches');

  let cost = 0;
  for (const d of list) {
    const before = await linkCounts(d.id);
    const result = await redetectCitations(d.id);
    if (result.status === 'done') cost += result.costUsd ?? 0;
    const detail = result.status === 'done'
      ? `${result.citations} link(s), ${result.sentToLlm} sent to the LLM, ${result.resolvedByLlm} resolved by it`
      : `skipped: ${result.reason}`;
    console.log(`${d.caseNumber ?? d.id}\n  ${detail}\n  before: ${before}\n  after:  ${await linkCounts(d.id)}`);
  }
  console.log(`\n${list.length} decision(s); LLM cost $${cost.toFixed(5)}`);
}

main()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
