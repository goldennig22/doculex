import { describe, it, expect } from 'vitest';
import { LlmAnswer, MIN_QUOTE_CHARS, basisOf, checkCitations, userPrompt, verifyCitations } from '../../src/services/answer.service';
import { costUsd } from '../../src/config/prices';
import type { ArticleSource, Citation, DecisionSource } from '../../src/interfaces/types';

const TITLE = 'Acte uniforme OHADA du 15 décembre 2010 portant sur le droit commercial généra';

const art2: ArticleSource = {
  n: 1,
  documentId: 'doc-fr',
  documentTitle: TITLE,
  kind: 'article',
  articleRef: '2',
  actCode: 'AUDCG',
  actVersion: '2010',
  sectionPath: 'LIVRE I > TITRE I > CHAPITRE I',
  pageStart: 3,
  pageEnd: 3,
  content: "Est commerçant celui qui fait de l'accomplissement d'actes de commerce par nature sa profession.",
};
const art6: ArticleSource = {
  ...art2,
  n: 2,
  articleRef: '6',
  pageStart: 4,
  pageEnd: 5,
  content: "Nul ne peut accomplir des actes de commerce à titre de profession habituelle,\ns'il n'est juridiquement capable d'exercer le commerce.",
};

const answer = (citations: LlmAnswer['citations']): LlmAnswer => ({
  found: true,
  answer: "Est commerçant celui qui fait des actes de commerce sa profession (art. 2).",
  citations,
  confidence: 'high',
});

describe('verifyCitations', () => {
  it('maps a valid citation to document, article, pages and quote', () => {
    const quote = "fait de l'accomplissement d'actes de commerce";
    expect(verifyCitations(answer([{ source: 1, quote }]), [art2, art6])).toEqual([
      { type: 'article', document: TITLE, article: '2', pages: [3, 3], quote },
    ]);
  });

  it('drops a citation to a source number that was never sent', () => {
    const out = verifyCitations(answer([{ source: 7, quote: "fait de l'accomplissement d'actes de commerce" }]), [art2]);
    expect(out).toEqual([]);
  });

  it('drops a quote that is not in the cited source', () => {
    // real text from Art. 6, but attributed to source 1 (Art. 2)
    const out = verifyCitations(answer([{ source: 1, quote: "s'il n'est juridiquement capable" }]), [art2, art6]);
    expect(out).toEqual([]);
  });

  it('drops an empty quote and one too short to prove anything', () => {
    const out = verifyCitations(answer([{ source: 1, quote: '' }, { source: 1, quote: 'de commerce' }]), [art2]);
    expect(out).toEqual([]);
  });

  it(`accepts a quote of exactly ${MIN_QUOTE_CHARS} characters`, () => {
    const quote = "Est commerçant celui qui fait".slice(0, MIN_QUOTE_CHARS);
    expect(verifyCitations(answer([{ source: 1, quote }]), [art2])).toHaveLength(1);
  });

  it('ignores case, typographic apostrophes and line breaks', () => {
    // the source has a line break after "habituelle," and a straight apostrophe in "s'il"
    const quote = 'PROFESSION HABITUELLE, s’il n’est juridiquement';
    expect(verifyCitations(answer([{ source: 2, quote }]), [art2, art6])).toHaveLength(1);
  });

  it('keeps the valid citations when another one is dropped', () => {
    const out = verifyCitations(
      answer([
        { source: 1, quote: 'une phrase que le modèle a inventée de toutes pièces' },
        { source: 2, quote: "s'il n'est juridiquement capable" },
      ]),
      [art2, art6],
    );
    expect(out.map((c) => (c.type === 'article' ? c.article : c.section))).toEqual(['6']);
  });
});

describe('costUsd', () => {
  const prices = { 'test-model': { input: 1, output: 5 } }; // USD per million tokens

  it('prices input and output tokens per million', () => {
    // (2000 × 1 + 300 × 5) / 1e6
    expect(costUsd('test-model', 2000, 300, prices)).toBeCloseTo(0.0035, 10);
  });

  it('returns 0, not null, for zero tokens', () => {
    expect(costUsd('test-model', 0, 0, prices)).toBe(0);
  });

  it('returns null for a model without a price', () => {
    expect(costUsd('unknown-model', 2000, 300, prices)).toBeNull();
  });

  it('returns null when the provider did not report tokens', () => {
    expect(costUsd('test-model', undefined, 300, prices)).toBeNull();
    expect(costUsd('test-model', 2000, undefined, prices)).toBeNull();
  });
});

// Arrêt 191/2015, moyen-1, as published (anonymised), shortened with […]: the party's grievance, then the court's answer
const MOYEN_191 = [
  'Sur le moyen unique ;',
  "Attendu que le recourant reproche à l'arrêt entrepris d'avoir violé ou mal interprété ou",
  "mal appliqué l'article 864 de l'Acte uniforme relatif au droit des sociétés commerciales et du",
  "groupement d'intérêt économique […] ; que l'existence de la société de fait",
  "suppose les deux caractéristiques du contrat de société à savoir l'apport, l'affectio societatis ou",
  "le partage des bénéfices et pertes ; […] qu'ainsi les conditions spécifiques cumulatives de",
  "l'existence d'une société de fait ne sont pas réunies et il conclut à la cassation de l'arrêt querellé ;",
  'Mais attendu que les juges du fond, en appréciant les faits soumis à leur appréciation,',
  'ont pu déduire, souverainement, des éléments de preuve qui leur sont soumis […] un comportement non équivoque de',
  "s'associer en vue de la création d'une société de fait ; […] qu'il",
  "s'ensuit qu'en statuant comme elle l'a fait, la cour d'appel n'a pas commis le grief qui lui ai",
  'reproché ; qu\'il échet dès lors de rejeter le recours de X comme étant non fondé ;',
].join('\n');

const AUSCGIE = 'UNIFORM ACT RELATING TO COMMERCIAL COMPANIES AND ECONOMIC INTEREST GROUPS';
const art864: ArticleSource = {
  ...art2, n: 1, documentId: 'auscgie', documentTitle: AUSCGIE, articleRef: '864', actCode: 'AUSCGIE', actVersion: '1997',
  content: 'There is a de facto company when two or more natural or legal persons behave like partners without having formed a company.',
};
const arret191: DecisionSource = {
  kind: 'decision', n: 2, documentId: 'doc-191', documentTitle: 'CCJA, arrêt n° 191/2015', content: MOYEN_191,
  pageStart: 2, pageEnd: 3, decisionId: '7b7f1f8e-3f4a-4c2e-9d55-0a1b2c3d4e5f', caseNumber: 'Arrêt N° 191/2015',
  court: 'CCJA', decisionDate: '2015-12-17', decisionType: 'arret', section: 'moyen-1',
  interprets: [{ source: 1, articleRef: '864', actCode: 'AUSCGIE', decisionVersion: '2014', sourceVersion: '1997', sameVersion: false }],
};
const COURT = "un comportement non équivoque de s'associer en vue de la création d'une société de fait";
const PARTY = "les conditions spécifiques cumulatives de l'existence d'une société de fait ne sont pas réunies";

describe('checkCitations: typed citations', () => {
  it('maps an article and a decision citation to their own shapes', () => {
    const { citations, rejected } = checkCitations(answer([
      { source: 1, quote: 'behave like partners without having formed a company' },
      { source: 2, quote: COURT },
    ]), [art864, arret191]);
    expect(rejected).toEqual([]);
    expect(citations).toEqual([
      { type: 'article', document: AUSCGIE, article: '864', pages: [3, 3], quote: 'behave like partners without having formed a company' },
      {
        type: 'decision', decisionId: arret191.decisionId, title: 'CCJA, arrêt n° 191/2015', caseNumber: 'Arrêt N° 191/2015',
        court: 'CCJA', decisionDate: '2015-12-17', decisionType: 'arret', section: 'moyen-1', pages: [2, 3], quote: COURT,
      },
    ]);
  });

  it('drops a decision quote the court never wrote', () => {
    const { citations, rejected } = checkCitations(
      answer([{ source: 2, quote: "la société de fait exige un contrat écrit entre les associés" }]), [art864, arret191],
    );
    expect(citations).toEqual([]);
    expect(rejected).toEqual([{ source: 2, reason: 'not_in_source' }]);
  });

  it("drops a verbatim quote from the party's grievance: the court held the opposite", () => {
    const { citations, rejected } = checkCitations(answer([{ source: 2, quote: PARTY }]), [art864, arret191]);
    expect(citations).toEqual([]);
    expect(rejected).toEqual([{ source: 2, reason: 'party_argument' }]);
  });

  it('keeps the court\'s quote and drops the party\'s in the same answer', () => {
    const { citations, rejected } = checkCitations(
      answer([{ source: 2, quote: PARTY }, { source: 2, quote: COURT }]), [art864, arret191],
    );
    expect(citations.map((c) => c.quote)).toEqual([COURT]);
    expect(rejected).toEqual([{ source: 2, reason: 'party_argument' }]);
  });

  it('refuses a quote from a section where the court does not speak, even if one reaches the prompt', () => {
    const faits = { ...arret191, section: 'faits' };
    expect(checkCitations(answer([{ source: 2, quote: COURT }]), [art864, faits]).rejected)
      .toEqual([{ source: 2, reason: 'not_quotable' }]);
  });

  it('an article quote that happens to look like a grievance is never checked for one', () => {
    const odd = { ...art864, content: "Attendu que le recourant reproche à l'arrêt d'avoir violé la loi, sans plus." };
    expect(checkCitations(answer([{ source: 1, quote: "le recourant reproche à l'arrêt d'avoir violé" }]), [odd]).citations)
      .toHaveLength(1);
  });
});

describe('userPrompt: decision sources', () => {
  it('says what the decision is and which article in the prompt it applies, version gap included', () => {
    const prompt = userPrompt('Comment la CCJA apprécie-t-elle la société de fait ?', [art864, arret191], 'fr');
    expect(prompt).toContain('<source n="1" type="article"');
    expect(prompt).toContain('<source n="2" type="decision" court="CCJA" decision="Arrêt N° 191/2015" form="arrêt (judgment)"');
    expect(prompt).toContain('Applies: source 1 (article 864; the court applied the 2014 version, source 1 holds the 1997 text)');
  });

  it('an avis is labelled as an advisory opinion, not a judgment', () => {
    const avis = { ...arret191, caseNumber: 'Avis n°002/2015', decisionType: 'avis' as const, section: 'texte', interprets: [] };
    const prompt = userPrompt('q', [avis], 'fr');
    expect(prompt).toContain('form="avis (advisory opinion)"');
    expect(prompt).not.toContain('Applies:');
  });

  it('a quote mark in a title cannot break out of its attribute', () => {
    const odd = { ...arret191, caseNumber: 'Arrêt "spécial" n° 1/2015' };
    expect(userPrompt('q', [odd], 'fr')).toContain('decision="Arrêt &quot;spécial&quot; n° 1/2015"');
  });
});

describe('basisOf: read from the citations shown, after verification', () => {
  const article: Citation = { type: 'article', document: 'AUSCGIE', article: '864', pages: [188, 188], quote: 'act as partners without having formed' };
  const decision: Citation = {
    type: 'decision', decisionId: '3b6ab464-9f0a-49c5-a7b9-635aaf47ebbd', title: 'CCJA, Arrêt N° 191/2015, du 2015-12-23',
    caseNumber: 'Arrêt N° 191/2015', court: 'CCJA', decisionDate: '2015-12-23', decisionType: 'arret', section: 'moyen-1',
    pages: [2, 3], quote: "un comportement non équivoque de s'associer",
  };

  it.each([
    ['articles only', [article], 'statute'],
    ['decisions only', [decision], 'case_law'],
    ['both', [article, decision], 'mixed'],
    ['both, in any order', [decision, article, article], 'mixed'],
    ['no citation', [], null],
  ] as const)('%s → %s', (_label, citations, basis) => {
    expect(basisOf([...citations])).toBe(basis);
  });

  it('a decision quote dropped as a party argument leaves the answer on the statute alone', () => {
    const { citations } = checkCitations(answer([
      { source: 1, quote: 'behave like partners without having formed a company' },
      { source: 2, quote: PARTY },
    ]), [art864, arret191]);
    expect(basisOf(citations)).toBe('statute');
  });
});
