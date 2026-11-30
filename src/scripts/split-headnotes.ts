// One-off, after the chunker learned the Ohadata headnote (§10 A2, step 3): decisions stored before that have the
// editor's headnote at the start of their first chunk ("procedure" for an ordonnance, "texte" for an avis), where
// /ask could quote it as the court's words. This moves it into its own "sommaire" chunk, never quoted.
//
// Edits the stored, already anonymised text in place instead of chunking the PDF again, which would undo the
// anonymisation and the review. Name mentions and citations move with their text (lib/headnote-split.ts). The two
// changed chunks lose their embedding and are embedded again: a real, paid call (a few cents at most).
// Idempotent: a chunk that no longer starts with "Ohadata J-…" is not touched.
//   npm run decisions:split-headnotes            dry run: what would be cut, per decision
//   npm run decisions:split-headnotes -- --apply
//   production: docker compose exec app node dist/scripts/split-headnotes.js [--apply]
import { parseArgs } from 'node:util';
import { and, eq, inArray } from 'drizzle-orm';
import { db, sql } from '../db/client';
import { chunks, decisionCitations, nameMentions } from '../db/schema';
import { langSchema } from '../utils/schemas';
import { sectionLabel } from '../services/decision-chunker.service';
import { estimateTokens } from '../services/chunker.service';
import { embedMissingChunks } from '../services/decisions.service';
import { headnotePath, planHeadnoteSplit } from './lib/headnote-split';

type Target = {
  chunkId: string; documentId: string; decisionId: string; caseNumber: string | null; status: string;
  articleRef: string; content: string; sectionPath: string | null; pageStart: number; lang: string;
};

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { apply: { type: 'boolean', default: false } } });

  const targets = await sql<Target[]>`
    SELECT c.id AS "chunkId", c.document_id AS "documentId", x.id AS "decisionId", x.case_number AS "caseNumber",
           x.status, c.article_ref AS "articleRef", c.content, c.section_path AS "sectionPath",
           c.page_start AS "pageStart", c.lang
    FROM chunks c JOIN decisions x ON x.document_id = c.document_id
    WHERE c.part = 0 AND c.content ~* '^\\s*ohadata\\s' AND c.article_ref <> 'sommaire'
      AND NOT EXISTS (SELECT 1 FROM chunks s WHERE s.document_id = c.document_id AND s.article_ref = 'sommaire')
    ORDER BY x.case_number`;
  if (targets.length === 0) {
    console.log('No chunk starts with an Ohadata headnote: nothing to do.');
    return;
  }

  let applied = 0;
  for (const t of targets) {
    const mentions = await db.select({ id: nameMentions.id, start: nameMentions.start, end: nameMentions.end })
      .from(nameMentions).where(eq(nameMentions.chunkId, t.chunkId));
    const citations = await db.select({ id: decisionCitations.id, rawText: decisionCitations.rawText })
      .from(decisionCitations).where(eq(decisionCitations.chunkId, t.chunkId));
    const result = planHeadnoteSplit(t.content, mentions, citations);

    const name = `${t.caseNumber ?? t.decisionId} [${t.status}] ${t.articleRef}`;
    if ('skip' in result) {
      console.log(`${name}\n  skipped: ${result.skip}`);
      continue;
    }
    const s = result.split;
    const toHeadnote = s.mentions.filter((m) => m.to === 'headnote').length;
    console.log(`${name}\n  headnote: ${s.headnote.length} chars, ends ${JSON.stringify(s.headnote.slice(-50))}`
      + `\n  ${t.articleRef} now starts ${JSON.stringify(s.body.slice(0, 50))}`
      + `\n  name mentions: ${toHeadnote} to the headnote, ${s.mentions.length - toHeadnote} shifted by ${s.shift};`
      + ` citations to the headnote: ${s.citationsToHeadnote.length}`);
    if (!values.apply) continue;

    const label = sectionLabel('sommaire', langSchema.parse(t.lang));
    await db.transaction(async (tx) => {
      const [headnote] = await tx.insert(chunks).values({
        documentId: t.documentId, articleRef: 'sommaire', part: 0, pageStart: t.pageStart, pageEnd: t.pageStart,
        lang: t.lang, content: s.headnote, sectionPath: headnotePath(t.sectionPath, label),
        tokenCount: estimateTokens(s.headnote),
      }).returning({ id: chunks.id });
      // Only if the chunk is still the text this plan was made from
      const updated = await tx.update(chunks)
        .set({ content: s.body, tokenCount: estimateTokens(s.body), embedding: null, embeddingModel: null })
        .where(and(eq(chunks.id, t.chunkId), eq(chunks.content, t.content)))
        .returning({ id: chunks.id });
      if (updated.length !== 1) throw new Error(`${name}: the chunk changed while the script ran, nothing written`);
      for (const m of s.mentions) {
        await tx.update(nameMentions)
          .set({ chunkId: m.to === 'headnote' ? headnote.id : t.chunkId, start: m.start, end: m.end })
          .where(eq(nameMentions.id, m.id));
      }
      if (s.citationsToHeadnote.length > 0) {
        await tx.update(decisionCitations).set({ chunkId: headnote.id })
          .where(inArray(decisionCitations.id, s.citationsToHeadnote));
      }
    });
    const { embedded, stale } = await embedMissingChunks(t.documentId);
    console.log(`  written; embedded ${embedded} chunk(s)${stale ? `, ${stale} changed meanwhile (the job will retry)` : ''}`);
    applied++;
  }
  console.log(values.apply
    ? `\n${applied} of ${targets.length} decision(s) split.`
    : `\nDry run: ${targets.length} decision(s). Run with --apply to write.`);
}

main()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
