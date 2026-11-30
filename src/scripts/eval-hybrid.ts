// src/scripts/eval-hybrid.ts: §10 A3, hybrid search measured again, now with the question translated.
// Usage:
//   npm run ask:evaluate-hybrid
//   npm run ask:evaluate-hybrid -- --detail "hybrid + translation, w=0.5" --out eval/results/2026-11-30-hybrid.json
// Per question with an expected article: one embedding, one translation (a real call to the cheapest model, a few
// cents for the whole set), then every configuration ranks articles from the same vector and keyword hits, as /ask
// does after layer 1 (hybridArticles). Graded on the expected article's rank, same-language vs cross-language.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { eq } from 'drizzle-orm';
import { db, sql } from '../db/client';
import { documents } from '../db/schema';
import { embedQuery } from '../services/embeddings.service';
import { findCandidates, hybridArticles, type ArticleCandidate, type KeywordQuery } from '../services/ask-retrieval.service';
import { translateQuestion, type Translation } from '../services/translation.service';
import { langSchema } from '../utils/schemas';
import type { Lang } from '../interfaces/types';
import type { EvalQuestion } from './lib/answer-grading';
import { crossingOf, expectedRank, hits, percentile, type HybridGrade } from './lib/hybrid-grading';

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { detail: { type: 'string' }, out: { type: 'string' } },
  strict: true,
});

type Config = { label: string; keywords: (q: string, lang: Lang, t: Translation | null) => KeywordQuery[] | null; weight: number };

const CONFIGS: Config[] = [
  { label: 'vector only (v1)', keywords: () => null, weight: 0 },
  // What lost on 5 Nov: the question's words searched in both languages' full-text
  { label: 'hybrid, question in both languages, w=0.5', keywords: (q) => [{ text: q, lang: 'fr' }, { text: q, lang: 'en' }], weight: 0.5 },
  { label: 'hybrid, question in its language, w=0.5', keywords: (q, lang) => [{ text: q, lang }], weight: 0.5 },
  ...[0.25, 0.5, 1].map((weight): Config => ({
    label: `hybrid + translation, w=${weight}`,
    keywords: (q, lang, t) => [{ text: q, lang }, ...(t?.text ? [{ text: t.text, lang: t.lang }] : [])],
    weight,
  })),
];
if (values.detail && !CONFIGS.some((c) => c.label === values.detail)) {
  throw new Error(`--detail: no configuration "${values.detail}". One of: ${CONFIGS.map((c) => c.label).join(' | ')}`);
}

const { rag_test_questions: all } =
  JSON.parse(readFileSync('eval/questions.json', 'utf8')) as { rag_test_questions: EvalQuestion[] };
const questions = all.filter((q) => (q.expected_articles ?? []).length > 0);

const label = (a: ArticleCandidate) =>
  `${a.articleRef}${a.documentTitle.startsWith('UNIFORM') ? 'e' : a.documentTitle.includes('recouvrement') ? 'r' : 'f'}`;

async function main() {
  const acts = await db.select({ title: documents.title, language: documents.language })
    .from(documents).where(eq(documents.kind, 'statute'));
  const actLanguage = new Map(acts.map((a) => [a.title, langSchema.parse(a.language)]));

  const grades = new Map<string, HybridGrade[]>(CONFIGS.map((c) => [c.label, []]));
  const translations: { id: number; question: string; translation: Translation | null }[] = [];

  for (const q of questions) {
    const embedding = await embedQuery(q.question);
    const { articles } = await findCandidates(embedding, { withDecisions: false });
    const pool = { embedding, articles, decisions: [] };
    const translation = await translateQuestion(q.question, q.language);
    translations.push({ id: q.id, question: q.question, translation });
    const crossing = crossingOf(q, actLanguage);

    for (const c of CONFIGS) {
      const queries = c.keywords(q.question, q.language, translation);
      const ranked = queries === null ? articles : await hybridArticles(pool, queries, c.weight);
      const rank = expectedRank(q, ranked);
      grades.get(c.label)!.push({ id: q.id, language: q.language, crossing, rank });
      if (c.label === values.detail) {
        console.log(`#${q.id} ${q.language} ${crossing ?? '?'} art. ${q.expected_articles?.join(',')} rank=${rank ?? '-'}` +
          `  [${ranked.slice(0, 5).map(label).join(', ')}]${translation?.text ? `\n    → ${translation.text}` : ''}`);
      }
    }
  }

  const cell = (gs: HybridGrade[]) => { const h = hits(gs); return `${h.at3}/${h.total} · ${h.at5}/${h.total}`; };
  console.log(`\n${questions.length} questions with an expected article. Cells: Hit@3 · Hit@5 of the expected article ` +
    'among the ranked articles. same/cross: the question in the language of the Act that answers it, or the other.\n');
  console.log('| Configuration | All | Same language | Cross-language | Cross, FR question | Cross, EN question |');
  console.log('| --- | --- | --- | --- | --- | --- |');
  for (const c of CONFIGS) {
    const gs = grades.get(c.label)!;
    const cross = gs.filter((g) => g.crossing === 'cross');
    console.log(`| ${c.label} | ${cell(gs)} | ${cell(gs.filter((g) => g.crossing === 'same'))} | ${cell(cross)} ` +
      `| ${cell(cross.filter((g) => g.language === 'fr'))} | ${cell(cross.filter((g) => g.language === 'en'))} |`);
  }

  const done = translations.flatMap((t) => (t.translation ? [t.translation] : []));
  const latencies = done.map((t) => t.latencyMs);
  const cost = done.reduce((s, t) => s + (t.costUsd ?? 0), 0);
  console.log('\nTranslation (cheapest model): ' +
    `${done.filter((t) => t.text).length}/${translations.length} usable, ${translations.length - done.length} failed, ` +
    `${done.filter((t) => !t.text).length} unusable; latency p50 ${percentile(latencies, 50)} ms, ` +
    `p95 ${percentile(latencies, 95)} ms, max ${percentile(latencies, 100)} ms; ` +
    `cost $${cost.toFixed(5)} total, $${(cost / Math.max(1, done.length)).toFixed(6)} per question`);

  if (values.out) {
    writeFileSync(values.out, JSON.stringify({ configs: CONFIGS.map((c) => c.label), translations, grades: Object.fromEntries(grades) }, null, 2));
    console.log(`Written: ${values.out}`);
  }
}

main().finally(() => sql.end());
