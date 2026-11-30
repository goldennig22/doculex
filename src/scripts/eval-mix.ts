// src/scripts/eval-mix.ts: which mix strategy should fill /ask's 5 sources (§10 A2). Retrieval only, no LLM.
// Usage:
//   npm run ask:evaluate-mix
//   npm run ask:evaluate-mix -- --detail "quota_floor 0.68 · quotable" --out eval/results/2026-11-30-mix.json
// One embedding per question (62 calls); every configuration is scored from that same vector, so the rows of the
// table differ only by the strategy. --detail prints each question's sources for one configuration.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { sql } from '../db/client';
import { embedQuery } from '../services/embeddings.service';
import {
  DEFAULT_MIX, findCandidates, mixSources, topSimilarityOf, type Candidate, type Candidates,
} from '../services/ask-retrieval.service';
import type { EvalQuestion } from './lib/answer-grading';
import { env } from '../config/env';
import {
  gradeMix, separation, showRatio, summarise, sweepThresholds, type MixConfig, type MixGrade, type Ratio,
} from './lib/mix-grading';

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { detail: { type: 'string' }, out: { type: 'string' } },
  strict: true,
});

const FLOORS = [0.65, 0.68, 0.7];
const MARGINS = [0, 0.015, 0.03];
const CONFIGS: MixConfig[] = [
  { label: 'statutes (v1)', strategy: 'statutes', quotableOnly: true },
  ...[false, true].flatMap((quotableOnly): MixConfig[] => {
    const sections = quotableOnly ? 'select quotable' : 'select all, send quotable';
    return [
      { label: `ranked · ${sections}`, strategy: 'ranked', quotableOnly },
      { label: `quota · ${sections}`, strategy: 'quota', quotableOnly },
      ...FLOORS.map((floor): MixConfig => ({
        label: `quota_floor ${floor.toFixed(2)} · ${sections}`, strategy: 'quota_floor', quotableOnly, floor,
      })),
      ...MARGINS.map((margin): MixConfig => ({
        label: `quota_margin +${margin.toFixed(3)} · ${sections}`, strategy: 'quota_margin', quotableOnly, margin,
      })),
    ];
  }),
];
// Layer 1 is measured for v1 and the two settings kept on 30 Nov (A and B)
const THRESHOLD_CONFIGS = [
  'statutes (v1)', 'quota_margin +0.030 · select all, send quotable', 'quota_floor 0.65 · select all, send quotable',
];
const THRESHOLDS = Array.from({ length: 16 }, (_, i) => Math.round((0.55 + i * 0.01) * 100) / 100);

if (values.detail && !CONFIGS.some((c) => c.label === values.detail)) {
  throw new Error(`--detail: no configuration "${values.detail}". One of: ${CONFIGS.map((c) => c.label).join(' | ')}`);
}

const { rag_test_questions: questions } =
  JSON.parse(readFileSync('eval/questions.json', 'utf8')) as { rag_test_questions: EvalQuestion[] };

const label = (s: Candidate): string => s.kind === 'article'
  ? `${s.articleRef}${s.documentTitle.startsWith('UNIFORM') ? 'e' : s.documentTitle.includes('recouvrement') ? 'r' : 'f'}`
  : `[${s.caseNumber?.match(/\d+\/\d{4}/)?.[0] ?? '?'} ${s.section}]`;

type QuestionTrace = {
  id: number; category: string; language: string;
  topArticle: number; topDecisionQuotable: number; topDecisionAll: number;
};

async function main() {
  const grades = new Map<string, MixGrade[]>(CONFIGS.map((c) => [c.label, []]));
  const traces: QuestionTrace[] = [];

  for (const q of questions) {
    const embedding = await embedQuery(q.question);
    const [quotable, all] = await Promise.all([
      findCandidates(embedding, { withDecisions: true, selectOn: 'quotable' }),
      findCandidates(embedding, { withDecisions: true, selectOn: 'all' }),
    ]);
    traces.push({
      id: q.id, category: q.category, language: q.language,
      topArticle: quotable.topArticle, topDecisionQuotable: quotable.topDecision ?? 0, topDecisionAll: all.topDecision ?? 0,
    });

    for (const config of CONFIGS) {
      const c: Candidates = config.quotableOnly ? quotable : all;
      const opts = { ...DEFAULT_MIX, strategy: config.strategy, floor: config.floor, margin: config.margin };
      const sources = mixSources(c.articles, c.decisions, opts);
      const grade = gradeMix(q, sources, topSimilarityOf(c.articles, c.decisions, opts));
      grades.get(config.label)!.push(grade);
      if (config.label === values.detail) {
        const mark = (hit: boolean | null) => (hit === null ? '' : hit ? ' ✓' : ' ✗');
        console.log(`#${q.id} ${q.category}/${q.language} top=${grade.top.toFixed(3)} ` +
          `art${mark(grade.articleHit)} dec${mark(grade.decisionHit)}  [${sources.map(label).join(', ')}]`);
      }
    }
  }

  const lang = (gs: MixGrade[], l: string) => gs.filter((g) => g.language === l);
  const cell = (r: Ratio, fr: Ratio, en: Ratio) => `${showRatio(r)} (${showRatio(fr)} · ${showRatio(en)})`;

  console.log('\nCells: total (fr · en). Noise: questions with at least one decision among the 5 sources.\n');
  console.log('| Configuration | In-doc: article | Case law: decision | Case law: article | Noise in-doc | Noise out-of-doc |');
  console.log('| --- | --- | --- | --- | --- | --- |');
  for (const config of CONFIGS) {
    const gs = grades.get(config.label)!;
    const [s, fr, en] = [summarise(gs), summarise(lang(gs, 'fr')), summarise(lang(gs, 'en'))];
    console.log(`| ${config.label} | ${cell(s.statuteArticle, fr.statuteArticle, en.statuteArticle)} ` +
      `| ${cell(s.caseDecision, fr.caseDecision, en.caseDecision)} | ${cell(s.caseArticle, fr.caseArticle, en.caseArticle)} ` +
      `| ${showRatio(s.statuteWithDecision)} | ${showRatio(s.outWithDecision)} |`);
  }

  console.log(`\nLayer 1 (MIN_SIMILARITY, now ${env.MIN_SIMILARITY}): refused answerable questions, and out-of-document ` +
    'questions that reach the LLM. Cells: in-doc refused · case law refused · out-of-doc passing.\n');
  console.log(`| Threshold | ${THRESHOLD_CONFIGS.join(' | ')} |`);
  console.log(`| --- |${THRESHOLD_CONFIGS.map(() => ' --- |').join('')}`);
  const sweeps = THRESHOLD_CONFIGS.map((l) => sweepThresholds(grades.get(l)!, THRESHOLDS));
  THRESHOLDS.forEach((t, i) => {
    const cells = sweeps.map((rows) => {
      const r = rows[i];
      return `${showRatio(r.blockedStatute)} · ${showRatio(r.blockedCaseLaw)} · ${showRatio(r.outPassing)}`;
    });
    console.log(`| ${t.toFixed(2)}${t === env.MIN_SIMILARITY ? ' (now)' : ''} | ${cells.join(' | ')} |`);
  });
  console.log('');
  for (const l of THRESHOLD_CONFIGS) {
    const { lowestAnswerable: lo, highestOut: hi } = separation(grades.get(l)!);
    const show = (e: typeof lo) => (e ? `#${e.id} (${e.language}) ${e.top.toFixed(3)}` : '–');
    console.log(`${l}: lowest answerable ${show(lo)}, highest out-of-document ${show(hi)}`);
  }

  if (values.out) {
    writeFileSync(values.out, JSON.stringify({ configs: CONFIGS, traces, grades: Object.fromEntries(grades) }, null, 2));
    console.log(`\nWritten: ${values.out}`);
  }
}

main().finally(() => sql.end());
