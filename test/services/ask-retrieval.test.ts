import { describe, it, expect } from 'vitest';
import {
  DEFAULT_MIX, assembleSources, decisionTypeOf, dedupeByDecision, fuseArticles, linkInterpretations, mixSources, topSimilarityOf,
  type SourceData,
  type ArticleCandidate, type DecisionCandidate, type MixOptions,
} from '../../src/services/ask-retrieval.service';
import { isQuotableSection } from '../../src/services/decision-chunker.service';
import type { ArticleSource, SearchResult } from '../../src/interfaces/types';

// Question #43's real candidates (30 Nov), see the header of ask-retrieval.service.ts
const AUSCGIE = 'UNIFORM ACT RELATING TO COMMERCIAL COMPANIES AND ECONOMIC INTEREST GROUPS';
const art = (articleRef: string, similarity: number): ArticleCandidate => ({
  kind: 'article', similarity, id: `chunk-${articleRef}`, articleRef, pageStart: 1, content: '',
  documentTitle: AUSCGIE, documentId: 'auscgie',
});
const dec = (caseNumber: string, section: string, similarity: number, decisionId = caseNumber): DecisionCandidate => ({
  kind: 'decision', similarity, chunkId: `${decisionId}-${section}`, decisionId, documentId: `doc-${decisionId}`,
  title: caseNumber, caseNumber, section, quoteSection: section,
});

const ARTICLES = [art('868', 0.633), art('865', 0.63), art('864', 0.627), art('867', 0.623), art('854', 0.619)];
const DECISIONS = [
  dec('191/2015', 'moyen-1', 0.77), dec('068/2015', 'faits', 0.642), dec('Avis 002/2015', 'texte', 0.637),
  dec('194/2015', 'faits', 0.635), dec('190/2015', 'faits', 0.635),
];
const opts = (strategy: MixOptions['strategy'], floor?: number): MixOptions => ({ ...DEFAULT_MIX, strategy, floor });
const refs = (sources: ReturnType<typeof mixSources>) =>
  sources.map((s) => (s.kind === 'article' ? s.articleRef : s.caseNumber));

describe('dedupeByDecision', () => {
  it('keeps the best section of each decision, whatever order they come in', () => {
    const hits = [
      dec('191/2015', 'faits', 0.698), dec('068/2015', 'faits', 0.642), dec('191/2015', 'moyen-1', 0.77),
    ];
    expect(dedupeByDecision(hits).map((d) => [d.caseNumber, d.section])).toEqual([
      ['191/2015', 'moyen-1'], ['068/2015', 'faits'],
    ]);
  });

  it('two moyens of one judgment are one source, not two', () => {
    const hits = [dec('100/2015', 'moyen-1', 0.7), dec('100/2015', 'moyen-2', 0.69)];
    expect(dedupeByDecision(hits)).toHaveLength(1);
  });
});

describe('mixSources on question #43', () => {
  it('statutes: the 5 best articles, as v1', () => {
    expect(refs(mixSources(ARTICLES, DECISIONS, opts('statutes')))).toEqual(['868', '865', '864', '867', '854']);
  });

  it('ranked: one strong decision brings four weak ones, and every article is crowded out', () => {
    expect(refs(mixSources(ARTICLES, DECISIONS, opts('ranked'))))
      .toEqual(['191/2015', '068/2015', 'Avis 002/2015', '194/2015', '190/2015']);
  });

  it('quota: 3 articles first, then 2 decisions', () => {
    expect(refs(mixSources(ARTICLES, DECISIONS, opts('quota')))).toEqual(['868', '865', '864', '191/2015', '068/2015']);
  });

  it('quota_floor: a decision under the floor gives its slot back to an article', () => {
    expect(refs(mixSources(ARTICLES, DECISIONS, opts('quota_floor', 0.68))))
      .toEqual(['868', '865', '864', '867', '191/2015']);
  });

  it('quota_floor: with no decision over the floor, it is statutes only', () => {
    expect(refs(mixSources(ARTICLES, DECISIONS, opts('quota_floor', 0.9))))
      .toEqual(refs(mixSources(ARTICLES, DECISIONS, opts('statutes'))));
  });

  it('quota: decisions fill the slots articles can\'t', () => {
    expect(refs(mixSources(ARTICLES.slice(0, 1), DECISIONS, opts('quota'))))
      .toEqual(['868', '191/2015', '068/2015', 'Avis 002/2015', '194/2015']);
  });

  it('quota_floor without a floor is a programming error, not statutes-only', () => {
    expect(() => mixSources(ARTICLES, DECISIONS, opts('quota_floor'))).toThrow(/floor/);
  });

  // Best article 0.633: a margin of +0.015 sets the bar at 0.648, so 191/2015 (0.770) is in, 068/2015 (0.642) is out
  it('quota_margin: a decision must beat the best article by the margin', () => {
    const margin = (m: number): MixOptions => ({ ...DEFAULT_MIX, strategy: 'quota_margin', margin: m });
    expect(refs(mixSources(ARTICLES, DECISIONS, margin(0.015)))).toEqual(['868', '865', '864', '867', '191/2015']);
    expect(refs(mixSources(ARTICLES, DECISIONS, margin(0)))).toEqual(['868', '865', '864', '191/2015', '068/2015']);
    expect(refs(mixSources(ARTICLES, DECISIONS, margin(0.2)))).toEqual(['868', '865', '864', '867', '854']);
  });

  it('quota_margin: the bar moves with the question, a fixed floor does not', () => {
    // An English question against French decisions: everything ~0.05 lower, same gap. Floor 0.68 drops it, margin keeps it
    const lower = (d: DecisionCandidate) => ({ ...d, similarity: d.similarity - 0.05 });
    const enArticles = ARTICLES.map((a) => ({ ...a, similarity: a.similarity - 0.05 }));
    const enDecisions = DECISIONS.map(lower);
    expect(refs(mixSources(enArticles, enDecisions, opts('quota_floor', 0.73)))).not.toContain('191/2015');
    expect(refs(mixSources(enArticles, enDecisions, { ...DEFAULT_MIX, strategy: 'quota_margin', margin: 0.015 })))
      .toContain('191/2015');
  });

  it('quota_margin without a margin is a programming error', () => {
    expect(() => mixSources(ARTICLES, DECISIONS, opts('quota_margin'))).toThrow(/margin/);
  });
});

describe('topSimilarityOf: what layer 1 compares with MIN_SIMILARITY', () => {
  it('statutes: the best article, decisions ignored', () => {
    expect(topSimilarityOf(ARTICLES, DECISIONS, opts('statutes'))).toBe(0.633);
  });

  it('ranked and quota: the best of both', () => {
    expect(topSimilarityOf(ARTICLES, DECISIONS, opts('quota'))).toBe(0.77);
  });

  it('quota_floor: a decision under the floor can\'t let a question through', () => {
    const weak = [dec('068/2015', 'faits', 0.642)];
    expect(topSimilarityOf([art('1', 0.5)], weak, opts('quota_floor', 0.68))).toBe(0.5);
  });

  it('quota_margin: a decision under the bar can\'t let a question through', () => {
    const weak = [dec('068/2015', 'faits', 0.642)];
    expect(topSimilarityOf(ARTICLES, weak, { ...DEFAULT_MIX, strategy: 'quota_margin', margin: 0.015 })).toBe(0.633);
  });

  it('0 with nothing found', () => {
    expect(topSimilarityOf([], [], opts('ranked'))).toBe(0);
  });
});

describe('isQuotableSection', () => {
  it('accepts the sections where the court speaks', () => {
    for (const ref of ['moyen-1', 'moyen-12', 'competence', 'recevabilite', 'dispositif', 'texte']) {
      expect(isQuotableSection(ref), ref).toBe(true);
    }
  });

  it("refuses the parties' story, the lower court's dispositif, the Ohadata headnote and the rest", () => {
    for (const ref of ['faits', 'procedure', 'sommaire', 'evocation', 'depens', 'moyen', 'moyen-1x', 'dispositif-2']) {
      expect(isQuotableSection(ref), ref).toBe(false);
    }
  });
});

describe('decisionTypeOf: from the case numbers in the database', () => {
  it.each([
    ['Arrêt N° 191/2015', 'arret'],
    ['Arrêt Avant-Dire-Droit n° 084/2015', 'arret'],
    ['Arrêt n° 100/2015 du 23 juillet 2015', 'arret'],
    ['Avis n°002/2015', 'avis'],
    ['AVIS N° 03/2015', 'avis'],
    ['Ordonnance N°008/2015/CCJA', 'ordonnance'],
  ] as const)('%s → %s', (caseNumber, type) => {
    expect(decisionTypeOf(caseNumber, 'CCJA')).toBe(type);
  });

  it('falls back on the title, then on "autre"', () => {
    expect(decisionTypeOf(null, 'CCJA, avis n° 1/2017 du 31 mai 2017')).toBe('avis');
    expect(decisionTypeOf(null, 'Cour suprême, décision du 3 mars 2016')).toBe('autre');
  });

  it('"avis" inside a judgment\'s title does not make it an avis', () => {
    expect(decisionTypeOf('Arrêt N° 045/2019', 'Arrêt sur avis de saisie')).toBe('arret');
  });
});

const artSource = (n: number, articleRef: string, actCode: string | null, actVersion: string | null): ArticleSource => ({
  kind: 'article', n, documentId: `doc-${actCode}`, documentTitle: AUSCGIE, articleRef, sectionPath: null,
  pageStart: 1, pageEnd: 1, content: '', actCode, actVersion,
});

describe('linkInterpretations', () => {
  // 191/2015's links: two medium links to AUSCGIE 2014 art. 864, two to the Traité. The prompt has AUSCGIE 1997.
  const CITED_191 = [
    { actCode: 'TRAITE', actVersion: null, articleRef: '13' },
    { actCode: 'AUSCGIE', actVersion: '2014', articleRef: '864' },
    { actCode: 'AUSCGIE', actVersion: '2014', articleRef: '864' },
  ];

  it('links on act and article, says the versions differ, once per article source', () => {
    const sources = [artSource(1, '868', 'AUSCGIE', '1997'), artSource(2, '864', 'AUSCGIE', '1997')];
    expect(linkInterpretations(CITED_191, sources)).toEqual([{
      source: 2, articleRef: '864', actCode: 'AUSCGIE', decisionVersion: '2014', sourceVersion: '1997', sameVersion: false,
    }]);
  });

  it('same version when the court applied the text in the prompt', () => {
    const [link] = linkInterpretations([{ actCode: 'AUPSRVE', actVersion: '1998', articleRef: '157' }],
      [artSource(1, '157', 'AUPSRVE', '1998')]);
    expect(link.sameVersion).toBe(true);
  });

  it('prefers a same-version link when the decision cites the article twice with different versions', () => {
    const cited = [
      { actCode: 'AUSCGIE', actVersion: '2014', articleRef: '864' },
      { actCode: 'AUSCGIE', actVersion: '1997', articleRef: '864' },
    ];
    expect(linkInterpretations(cited, [artSource(1, '864', 'AUSCGIE', '1997')])[0])
      .toMatchObject({ sameVersion: true, decisionVersion: '1997' });
  });

  it('an unknown version is never "the same"', () => {
    const [link] = linkInterpretations([{ actCode: 'AUSCGIE', actVersion: null, articleRef: '864' }],
      [artSource(1, '864', 'AUSCGIE', '1997')]);
    expect(link).toMatchObject({ sameVersion: false, decisionVersion: null });
  });

  it('same number, other act: no link (article 13 of the Traité is not article 13 of the AUDCG)', () => {
    expect(linkInterpretations(CITED_191, [artSource(1, '13', 'AUDCG', '2010')])).toEqual([]);
  });

  it('a statute without act_code links to nothing', () => {
    expect(linkInterpretations(CITED_191, [artSource(1, '864', null, null)])).toEqual([]);
  });
});

describe('assembleSources', () => {
  const part = (documentId: string, articleRef: string, content: string, pageStart = 1, pageEnd = pageStart) =>
    ({ documentId, articleRef, content, pageStart, pageEnd, sectionPath: null });
  const a864 = art('864', 0.627);
  const d191 = { ...dec('Arrêt N° 191/2015', 'faits', 0.77, 'dec-191'), documentId: 'doc-191', quoteSection: 'moyen-1' };
  const data = (over: Partial<SourceData> = {}): SourceData => ({
    articleParts: [part('auscgie', '864', 'There is a de facto company…', 120)],
    decisionParts: [
      part('doc-191', 'moyen-1', 'Sur le moyen unique ;', 2),
      part('doc-191', 'moyen-1', '[Sur le moyen unique ;, part 2]\nfondé ;', 3),
    ],
    acts: new Map([['auscgie', { actCode: 'AUSCGIE', actVersion: '1997' }]]),
    details: new Map([['dec-191', {
      decisionId: 'dec-191', title: 'CCJA, arrêt n° 191/2015', caseNumber: 'Arrêt N° 191/2015', court: 'CCJA',
      decisionDate: '2015-12-17',
    }]]),
    cited: new Map([['dec-191', [{ actCode: 'AUSCGIE', actVersion: '2014', articleRef: '864' }]]]),
    ...over,
  });

  it('numbers articles then decisions, joins parts, sends the quotable section and links the article', () => {
    const [article, decision] = assembleSources([a864, d191], data());
    expect(article).toMatchObject({ kind: 'article', n: 1, articleRef: '864', actCode: 'AUSCGIE', actVersion: '1997' });
    expect(decision).toMatchObject({
      kind: 'decision', n: 2, decisionId: 'dec-191', section: 'moyen-1', decisionType: 'arret', court: 'CCJA',
      content: 'Sur le moyen unique ;\nfondé ;', pageStart: 2, pageEnd: 3,
      interprets: [{ source: 1, articleRef: '864', sameVersion: false }],
    });
  });

  it('a decision unpublished since the search (no details back) is left out, with no gap in the numbers', () => {
    const sources = assembleSources([d191, a864], data({ details: new Map() }));
    expect(sources.map((s) => [s.kind, s.n])).toEqual([['article', 1]]);
  });

  it('a decision whose section text did not come back is left out too', () => {
    expect(assembleSources([a864, d191], data({ decisionParts: [] })).map((s) => s.kind)).toEqual(['article']);
  });
});

describe('fuseArticles: hybrid ranking of #43, with its real keyword hits (30 Nov)', () => {
  const AUDCG = 'Acte uniforme OHADA du 15 décembre 2010 portant sur le droit commercial généra';
  const hit = (articleRef: string, doc: 'auscgie' | 'audcg', part = 0): SearchResult => ({
    id: `kw-${doc}-${articleRef}-${part}`, articleRef, pageStart: 1, content: '',
    documentTitle: doc === 'auscgie' ? AUSCGIE : AUDCG, documentId: doc,
  });
  // "société de fait" in French full-text: AUDCG articles only, the AUSCGIE in the corpus being English
  const FRENCH = ['48', '64', '35', '288', '109'].map((a) => hit(a, 'audcg'));
  // Its translation, "de facto partnership", in English: the whole chapter
  const ENGLISH = ['867', '868', '864', '866', '865'].map((a) => hit(a, 'auscgie'));
  const order = (fused: ReturnType<typeof fuseArticles>) => fused.map((f) => `${f.articleRef}${f.documentId === 'audcg' ? 'f' : 'e'}`);

  it('without keyword lists, the vector order is kept', () => {
    expect(order(fuseArticles(ARTICLES, [], 0.5))).toEqual(['868e', '865e', '864e', '867e', '854e']);
  });

  it('an article both lists agree on moves up: 867, 4th by vector, 1st in English, passes 864 and 854', () => {
    const fused = order(fuseArticles(ARTICLES, [FRENCH, ENGLISH], 0.5));
    expect(fused.indexOf('867e')).toBeLessThan(fused.indexOf('864e'));
    expect(fused.slice(0, 5)).toEqual(expect.arrayContaining(['868e', '865e', '864e', '867e']));
    expect(fused.slice(0, 5)).not.toContain('48f'); // one list alone, at half weight, doesn't beat the vector top 5
  });

  it('a keyword-only article comes without a similarity, to be computed; vector articles keep theirs', () => {
    const fused = fuseArticles(ARTICLES, [ENGLISH], 0.5);
    expect(fused.find((f) => f.articleRef === '866')).toMatchObject({ similarity: null, id: 'kw-auscgie-866-0' });
    expect(fused.find((f) => f.articleRef === '864')).toMatchObject({ similarity: 0.627, id: 'chunk-864' });
  });

  it('per article, not per chunk: two parts of 866 in one list vote once', () => {
    const twice = fuseArticles(ARTICLES, [[hit('866', 'auscgie', 0), hit('866', 'auscgie', 1)]], 0.5);
    expect(twice.filter((f) => f.articleRef === '866')).toHaveLength(1);
    const once = fuseArticles(ARTICLES, [[hit('866', 'auscgie', 0)]], 0.5);
    expect(order(twice)).toEqual(order(once));
  });

  it('the same number in two Acts is two articles', () => {
    const fused = fuseArticles([art('35', 0.6)], [[hit('35', 'audcg')]], 0.5);
    expect(order(fused)).toEqual(['35e', '35f']);
  });
});

describe('mixSources: keepArticleOrder', () => {
  it('keeps the hybrid order of the articles instead of sorting them by similarity', () => {
    const hybridOrder = [art('867', 0.623), art('868', 0.633), art('864', 0.627)];
    const m = { ...DEFAULT_MIX, strategy: 'statutes' as const, total: 2 };
    expect(refs(mixSources(hybridOrder, [], m, { keepArticleOrder: true }))).toEqual(['867', '868']);
    expect(refs(mixSources(hybridOrder, [], m))).toEqual(['868', '864']);
  });
});
