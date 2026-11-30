import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import type { MIX_STRATEGIES } from '../config/env';
import { db } from '../db/client';
import { decisionCitations, decisions, documents } from '../db/schema';
import type {
  ArticleSource, DecisionSource, DecisionType, Interpretation, Lang, SearchResult, Source,
} from '../interfaces/types';
import { PART_LABEL } from './decision-chunker.service';
import { embedQuery } from './embeddings.service';
import {
  bestQuotableSections, chunkSimilarities, dedupeByArticle, getArticleParts, rrf, searchableDocuments, searchByEmbedding,
  searchByKeywords, searchDecisionSections, type DecisionSectionHit,
} from './search.service';

// What /ask puts in its prompt: statute articles and published decisions, retrieved SEPARATELY, then mixed.
//
// Why separately: in one ranked list, decisions crowd articles out (27 Nov: expected article in the top 5 went from
// 9/12 to 6/12). A judgment quotes the article it applies, so its sections sit close to the same questions, and one
// relevant decision brings its neighbours along. Question #43 (société de fait), 30 Nov:
//   articles   868 0.633, 865 0.630, 864 0.627 (expected), 867 0.623, 854 0.619
//   decisions  191/2015 moyen-1 0.770 (expected), 068/2015 0.642, Avis 002/2015 0.637, 194/2015 0.635, 190/2015 0.635
//   ranked      → 5 decisions, 0 articles: 864 is lost and 4 sources are off-topic
//   quota       → 868, 865, 864 + 191/2015, 068/2015 (one off-topic decision)
//   quota_floor → 868, 865, 864, 867 + 191/2015 with a floor of 0.68: 068/2015's slot goes back to an article
// Measured over 62 questions (npm run ask:evaluate-mix, eval/results/2026-11-30-mix-62q.txt); the strategy is
// ASK_MIX.

export type MixStrategy = (typeof MIX_STRATEGIES)[number];

export type ArticleCandidate = { kind: 'article'; similarity: number } & Omit<SearchResult, 'similarity'>;
/**
 * `section`/`similarity`: the decision's best section, which decides whether it gets a place.
 * `quoteSection`: the section sent to the model, always quotable. The same as `section` unless the decision won
 * through its faits or procedure.
 */
export type DecisionCandidate = { kind: 'decision'; quoteSection: string } & DecisionSectionHit;
export type Candidate = ArticleCandidate | DecisionCandidate;

export type MixOptions = {
  strategy: MixStrategy;
  /** Sources in the prompt, articles and decisions together (5, as in v1). */
  total: number;
  /** quota strategies: at most this many decisions (2); unused slots go to articles. */
  decisionSlots: number;
  /** quota_floor only: a decision below it is not a candidate at all. */
  floor?: number;
  /** quota_margin only: a decision must score at least this much above the best article to be a candidate. */
  margin?: number;
};

export const DEFAULT_MIX: Omit<MixOptions, 'strategy' | 'floor' | 'margin'> = { total: 5, decisionSlots: 2 };

// ─── Pure (unit-tested, no database) ─────────────────────────────────────────

const bySimilarity = <T extends { similarity: number }>(items: T[]): T[] =>
  [...items].sort((a, b) => b.similarity - a.similarity);

/**
 * Keeps the best section of each decision: a decision is one source, never two of its moyens side by side.
 * Per decision, not per section: dedupeByArticle would treat moyen-1 and moyen-2 of one judgment as two sources.
 */
export function dedupeByDecision<T extends { decisionId: string; similarity: number }>(hits: T[]): T[] {
  const seen = new Set<string>();
  return bySimilarity(hits).filter((h) => {
    if (seen.has(h.decisionId)) return false;
    seen.add(h.decisionId);
    return true;
  });
}

/**
 * The decisions a strategy may use at all: none for statutes, those at or above the floor for quota_floor, those
 * beating the best article by `margin` for quota_margin.
 * Why a margin: the decisions are in French, so an English question scores ~0.05 lower against all of them and a fixed
 * floor drops English case law first (30 Nov, floor 0.68: 10/10 French, 2/10 English). The gap between the best
 * decision and the best article doesn't depend on the language: ≤ +0.007 on every statute question, ≤ +0.010 on every
 * out-of-document one, ≥ +0.015 on 15 of 20 case-law questions.
 */
function eligibleDecisions(
  articles: ArticleCandidate[], decisions: DecisionCandidate[], { strategy, floor, margin }: MixOptions,
): DecisionCandidate[] {
  switch (strategy) {
    case 'statutes':
      return [];
    case 'ranked':
    case 'quota':
      return decisions;
    case 'quota_floor':
      if (floor === undefined) throw new Error('quota_floor needs a floor');
      return decisions.filter((d) => d.similarity >= floor);
    case 'quota_margin': {
      if (margin === undefined) throw new Error('quota_margin needs a margin');
      const bar = Math.max(0, ...articles.map((a) => a.similarity)) + margin;
      return decisions.filter((d) => d.similarity >= bar);
    }
  }
}

/**
 * The sources of the prompt. Inputs: one entry per article and per decision (deduped), in any order.
 * - statutes: the `total` best articles.
 * - ranked: articles and decisions by raw similarity. Comparable: same model, same query vector.
 * - quota strategies: up to `decisionSlots` eligible decisions; every other slot is an article; if articles run out,
 *   decisions fill the rest.
 * Order of the result: ranked keeps the similarity order; the quotas put articles first, then decisions, which is
 * also the order the answer must follow (the article, then the court's reading of it).
 */
export function mixSources(
  articles: ArticleCandidate[], decisions: DecisionCandidate[], opts: MixOptions,
  { keepArticleOrder = false }: { keepArticleOrder?: boolean } = {},
): Candidate[] {
  // keepArticleOrder: the articles come ranked already (hybrid, fuseArticles). ranked still merges by similarity.
  const arts = keepArticleOrder ? articles : bySimilarity(articles);
  const decs = bySimilarity(eligibleDecisions(articles, decisions, opts));

  if (opts.strategy === 'statutes') return arts.slice(0, opts.total);
  if (opts.strategy === 'ranked') return bySimilarity<Candidate>([...arts, ...decs]).slice(0, opts.total);

  const nDecisions = Math.min(opts.decisionSlots, decs.length);
  const nArticles = Math.min(opts.total - nDecisions, arts.length);
  const nFill = Math.min(opts.total - nDecisions - nArticles, decs.length - nDecisions);
  return [...arts.slice(0, nArticles), ...decs.slice(0, nDecisions + nFill)];
}

/**
 * The similarity layer 1 compares with MIN_SIMILARITY: the best candidate the strategy could put in the prompt.
 * For quota_floor and quota_margin, a decision that isn't eligible doesn't count: it can't reach the prompt, so it
 * must not let a question through either. 0 when there is nothing at all.
 */
export function topSimilarityOf(articles: ArticleCandidate[], decisions: DecisionCandidate[], opts: MixOptions): number {
  return Math.max(
    0, ...articles.map((a) => a.similarity), ...eligibleDecisions(articles, decisions, opts).map((d) => d.similarity),
  );
}

/** A keyword search: the question as asked, or its translation, each in its own language. */
export type KeywordQuery = { text: string; lang: Lang };

/** An article of the fused ranking; similarity null when only keyword search found it (chunkSimilarities fills it). */
export type FusedArticle = Omit<ArticleCandidate, 'similarity'> & { similarity: number | null };

const articleKey = (a: { documentId: string; articleRef: string }) => `${a.documentId}::${a.articleRef}`;

/**
 * Hybrid ranking of articles: reciprocal rank fusion of the vector list (weight 1) and each keyword list (weight
 * `keywordWeight`), per article, not per chunk, so a long article's parts don't vote twice. An article in several
 * lists keeps its vector similarity. Pure.
 *
 * Why the translation is a list of its own, #43 asked in French: "société de fait" matches nothing in the English
 * AUSCGIE (French full-text over English text), so the French keyword list holds AUDCG articles only; "de facto
 * partnership", in English, finds art. 864 and 865. Without it, a cross-language question gets keyword lists that can
 * only pull the wrong Act up: what made hybrid lose on 5 Nov (README, "Why hybrid lost").
 */
export function fuseArticles(vector: ArticleCandidate[], keyword: SearchResult[][], keywordWeight: number): FusedArticle[] {
  const perArticle = (list: { documentId: string; articleRef: string }[]) => {
    const seen = new Set<string>();
    return list.flatMap((h) => (seen.has(articleKey(h)) ? [] : (seen.add(articleKey(h)), [{ id: articleKey(h) }])));
  };
  const fused = rrf([perArticle(vector), ...keyword.map(perArticle)], { weights: [1, ...keyword.map(() => keywordWeight)] });

  const fromVector = new Map(vector.map((a) => [articleKey(a), a]));
  const fromKeywords = new Map<string, SearchResult>(); // the best-ranked chunk of each article, over all lists
  for (const h of keyword.flat()) if (!fromKeywords.has(articleKey(h))) fromKeywords.set(articleKey(h), h);

  return fused.map(({ id }): FusedArticle => {
    const v = fromVector.get(id);
    if (v) return v;
    const h = fromKeywords.get(id)!;
    return {
      kind: 'article', similarity: null, id: h.id, articleRef: h.articleRef, pageStart: h.pageStart, content: h.content,
      documentTitle: h.documentTitle, documentId: h.documentId,
    };
  });
}

/** From how the decision is cited: "Avis n°002/2015", "Ordonnance N°008/2015/CCJA", "Arrêt Avant-Dire-Droit n° 084/2015". */
export function decisionTypeOf(caseNumber: string | null, title: string): DecisionType {
  const label = `${caseNumber ?? ''} ${title}`.trim();
  if (/^avis\b/i.test(label) || /\bavis\s+(?:consultatif\s+)?n[°o]/i.test(label)) return 'avis';
  if (/^ordonnance\b/i.test(label) || /\bordonnance\s+n[°o]/i.test(label)) return 'ordonnance';
  if (/^arr[êe]t\b/i.test(label) || /\barr[êe]t\b[^,]{0,30}n[°o]/i.test(label) || /^(?:judgment|ruling)\b/i.test(label)) {
    return 'arret';
  }
  return 'autre';
}

/** A decision's link to an article (decision_citations, reviewers' 'low' ones excluded). */
export type CitedArticle = { actCode: string; actVersion: string | null; articleRef: string };

/**
 * The articles in the prompt that a decision applies. Matched on act and article number, whatever the version, and
 * the version difference is reported instead of hidden: 191/2015 applies AUSCGIE 2014 art. 864, the prompt holds the
 * 1997 art. 864. A strict version match would leave every AUSCGIE decision unlinked until the 2014 text is ingested.
 * One entry per article source: two links to the same article (191/2015 has two) are one interpretation, of the same
 * version if any of them is.
 */
export function linkInterpretations(cited: CitedArticle[], articles: ArticleSource[]): Interpretation[] {
  const byN = new Map<number, Interpretation>();
  for (const c of cited) {
    for (const a of articles) {
      if (a.actCode !== c.actCode || a.articleRef !== c.articleRef) continue;
      const sameVersion = c.actVersion !== null && c.actVersion === a.actVersion;
      const prev = byN.get(a.n);
      if (prev?.sameVersion) continue;
      if (prev && !sameVersion && prev.decisionVersion !== null) continue; // keep the first version stated
      byN.set(a.n, {
        source: a.n, articleRef: a.articleRef, actCode: c.actCode,
        decisionVersion: c.actVersion, sourceVersion: a.actVersion, sameVersion,
      });
    }
  }
  return [...byN.values()].sort((x, y) => x.source - y.source);
}

type Part = { documentId: string; articleRef: string; pageStart: number; pageEnd: number; content: string; sectionPath: string | null };
export type DecisionDetails = {
  decisionId: string; title: string; caseNumber: string | null; court: string | null; decisionDate: string | null;
};
export type SourceData = {
  articleParts: Part[];
  decisionParts: Part[];
  acts: Map<string, { actCode: string | null; actVersion: string | null }>;
  /** Published decisions only: a decision missing here was unpublished after retrieval and is left out. */
  details: Map<string, DecisionDetails>;
  cited: Map<string, CitedArticle[]>;
};

const joinParts = (own: Part[]) => own.map((p) => p.content.replace(PART_LABEL, '')).join('\n');

/**
 * The numbered sources, in the candidates' order. Pure: buildSources fetches `data`. A candidate whose text or
 * details didn't come back (unpublished meanwhile) is left out, and the numbers stay 1, 2, 3… without a gap.
 */
export function assembleSources(candidates: Candidate[], data: SourceData): Source[] {
  const sources: Source[] = [];
  const articles: ArticleSource[] = [];

  for (const c of candidates) {
    if (c.kind === 'article') {
      const own = data.articleParts.filter((p) => p.documentId === c.documentId && p.articleRef === c.articleRef);
      if (own.length === 0) continue;
      const act = data.acts.get(c.documentId);
      const s: ArticleSource = {
        kind: 'article', n: sources.length + 1, documentId: c.documentId, documentTitle: c.documentTitle,
        articleRef: c.articleRef, sectionPath: own[0].sectionPath, pageStart: own[0].pageStart,
        pageEnd: own.at(-1)!.pageEnd, content: joinParts(own),
        actCode: act?.actCode ?? null, actVersion: act?.actVersion ?? null,
      };
      sources.push(s);
      articles.push(s);
    } else {
      const own = data.decisionParts.filter((p) => p.documentId === c.documentId && p.articleRef === c.quoteSection);
      const d = data.details.get(c.decisionId);
      if (own.length === 0 || !d) continue;
      const s: DecisionSource = {
        kind: 'decision', n: sources.length + 1, documentId: c.documentId, documentTitle: d.title,
        decisionId: c.decisionId, caseNumber: d.caseNumber, court: d.court, decisionDate: d.decisionDate,
        decisionType: decisionTypeOf(d.caseNumber, d.title), section: c.quoteSection,
        pageStart: own[0].pageStart, pageEnd: own.at(-1)!.pageEnd, content: joinParts(own), interprets: [],
      };
      sources.push(s);
    }
  }
  // Interpretations point at article numbers, which are only final once every source is placed
  for (const s of sources) {
    if (s.kind === 'decision') s.interprets = linkInterpretations(data.cited.get(s.decisionId) ?? [], articles);
  }
  return sources;
}

// ─── Queries ─────────────────────────────────────────────────────────────────

/** Chunks fetched before deduping: a long article or a long decision has several, and each keeps only its best. */
const ARTICLE_CHUNKS = 20;
const DECISION_CHUNKS = 40;

export type Candidates = {
  articles: ArticleCandidate[];
  decisions: DecisionCandidate[];
  topArticle: number;
  /** null: decisions weren't searched (strategy 'statutes'). */
  topDecision: number | null;
};

/**
 * Both kinds for one query vector, deduped.
 * selectOn 'all' (what /ask uses, chosen on 30 Nov): a decision competes with its best section, whatever it is, and
 *   is then sent with its best quotable section; one without any is dropped. 15/20 case-law decisions against 13/20
 *   when ranking on quotable sections only: two English questions find their decision through its faits.
 * selectOn 'quotable': ranked on quotable sections only (kept for the eval).
 */
export async function findCandidates(
  embedding: number[],
  { withDecisions, selectOn = 'all' }: { withDecisions: boolean; selectOn?: 'all' | 'quotable' },
): Promise<Candidates> {
  const [chunkHits, decisionHits] = await Promise.all([
    searchByEmbedding(embedding, ARTICLE_CHUNKS, { kinds: ['statute'] }),
    withDecisions
      ? searchDecisionSections(embedding, DECISION_CHUNKS, { quotableOnly: selectOn === 'quotable' })
      : Promise.resolve([]),
  ]);
  const articles = dedupeByArticle(chunkHits)
    .map(({ similarity, ...h }): ArticleCandidate => ({ kind: 'article', similarity: similarity ?? 0, ...h }));

  const best = dedupeByDecision(decisionHits);
  const quotable = selectOn === 'all'
    ? await bestQuotableSections(embedding, best.map((d) => d.decisionId))
    : new Map(best.map((d) => [d.decisionId, { section: d.section, similarity: d.similarity }]));
  const decisions = best.flatMap((d): DecisionCandidate[] => {
    const q = quotable.get(d.decisionId);
    return q ? [{ kind: 'decision', ...d, quoteSection: q.section }] : [];
  });

  return {
    articles,
    decisions,
    topArticle: articles[0]?.similarity ?? 0,
    topDecision: withDecisions ? (decisions[0]?.similarity ?? 0) : null,
  };
}

/** What a re-ranking after layer 1 needs: the query vector and the vector candidates, both kinds. */
export type CandidatePool = { embedding: number[]; articles: ArticleCandidate[]; decisions: DecisionCandidate[] };

export type Retrieval = {
  candidates: Candidate[]; topSimilarity: number; topArticle: number; topDecision: number | null; pool: CandidatePool;
};

/** One embedding call, both searches, the mix. What /ask runs before layer 1. */
export async function retrieve(question: string, mix: MixOptions): Promise<Retrieval> {
  const embedding = await embedQuery(question);
  const found = await findCandidates(embedding, { withDecisions: mix.strategy !== 'statutes' });
  return {
    candidates: mixSources(found.articles, found.decisions, mix),
    topSimilarity: topSimilarityOf(found.articles, found.decisions, mix),
    topArticle: found.topArticle,
    topDecision: found.topDecision,
    pool: { embedding, articles: found.articles, decisions: found.decisions },
  };
}

/** Keyword hits per query: as many as the vector list has article chunks. */
const KEYWORD_HITS = 20;

/**
 * The articles in hybrid order (fuseArticles), each with a real cosine similarity: the vector one, or computed for
 * the chunk keyword search found. Statutes only: decisions keep their vector ranking.
 */
export async function hybridArticles(
  pool: CandidatePool, queries: KeywordQuery[], keywordWeight: number,
): Promise<ArticleCandidate[]> {
  const lists = await Promise.all(queries.map((q) => searchByKeywords(q.text, KEYWORD_HITS, q.lang, { kinds: ['statute'] })));
  const fused = fuseArticles(pool.articles, lists, keywordWeight);
  const sims = await chunkSimilarities(pool.embedding, fused.filter((f) => f.similarity === null).map((f) => f.id));
  return fused.flatMap((f): ArticleCandidate[] => {
    const similarity = f.similarity ?? sims.get(f.id);
    return similarity === undefined ? [] : [{ ...f, similarity }]; // unpublished meanwhile: left out
  });
}

/** The sources after a hybrid re-ranking: the same mix, articles in hybrid order. */
export async function rerankHybrid(
  pool: CandidatePool, queries: KeywordQuery[], mix: MixOptions, keywordWeight: number,
): Promise<Candidate[]> {
  const articles = await hybridArticles(pool, queries, keywordWeight);
  return mixSources(articles, pool.decisions, mix, { keepArticleOrder: true });
}

/**
 * The text and details of each candidate, then the numbered sources. Every query repeats the visibility rule
 * (searchableDocuments): a decision unpublished between the search and here never reaches the prompt.
 */
export async function buildSources(candidates: Candidate[]): Promise<Source[]> {
  const arts = candidates.filter((c): c is ArticleCandidate => c.kind === 'article');
  const decs = candidates.filter((c): c is DecisionCandidate => c.kind === 'decision');
  const decisionIds = decs.map((d) => d.decisionId);

  const [articleParts, decisionParts, actRows, detailRows, citedRows] = await Promise.all([
    getArticleParts(arts.map((a) => ({ documentId: a.documentId, articleRef: a.articleRef })), { kinds: ['statute'] }),
    getArticleParts(decs.map((d) => ({ documentId: d.documentId, articleRef: d.quoteSection })), { kinds: ['decision'] }),
    arts.length === 0 ? [] : db
      .select({ documentId: documents.id, actCode: documents.actCode, actVersion: documents.actVersion })
      .from(documents)
      .where(inArray(documents.id, [...new Set(arts.map((a) => a.documentId))])),
    decisionIds.length === 0 ? [] : db
      .select({
        decisionId: decisions.id, title: documents.title, caseNumber: decisions.caseNumber, court: decisions.court,
        decisionDate: decisions.decisionDate,
      })
      .from(decisions)
      .innerJoin(documents, eq(documents.id, decisions.documentId))
      .where(and(inArray(decisions.id, decisionIds), searchableDocuments(['decision']))),
    decisionIds.length === 0 ? [] : db
      .select({
        decisionId: decisionCitations.decisionId, actCode: decisionCitations.actCode,
        actVersion: decisionCitations.actVersion, articleRef: decisionCitations.articleRef,
      })
      .from(decisionCitations)
      .where(and(
        inArray(decisionCitations.decisionId, decisionIds),
        ne(decisionCitations.confidence, 'low'), // waiting for a reviewer, or removed by one: never shown
        isNotNull(decisionCitations.actCode),
      )),
  ]);

  const cited = new Map<string, CitedArticle[]>();
  for (const r of citedRows) {
    if (r.actCode === null) continue; // the WHERE excludes it; this narrows the type
    cited.set(r.decisionId, [...(cited.get(r.decisionId) ?? []), { ...r, actCode: r.actCode }]);
  }
  return assembleSources(candidates, {
    articleParts,
    decisionParts,
    acts: new Map(actRows.map((r) => [r.documentId, r])),
    details: new Map(detailRows.map((r) => [r.decisionId, r])),
    cited,
  });
}
