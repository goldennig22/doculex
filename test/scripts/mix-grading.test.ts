import { describe, it, expect } from 'vitest';
import { gradeMix, separation, summarise, sweepThresholds, type MixGrade } from '../../src/scripts/lib/mix-grading';
import type { EvalQuestion } from '../../src/scripts/lib/answer-grading';
import type { ArticleCandidate, DecisionCandidate } from '../../src/services/ask-retrieval.service';

const AUDCG = 'Acte uniforme OHADA du 15 décembre 2010 portant sur le droit commercial généra';
const AUSCGIE = 'UNIFORM ACT RELATING TO COMMERCIAL COMPANIES AND ECONOMIC INTEREST GROUPS';

const art = (articleRef: string, documentTitle = AUSCGIE): ArticleCandidate => ({
  kind: 'article', similarity: 0.6, id: articleRef, articleRef, pageStart: 1, content: '', documentTitle,
  documentId: documentTitle,
});
const dec = (caseNumber: string): DecisionCandidate => ({
  kind: 'decision', similarity: 0.7, chunkId: caseNumber, decisionId: caseNumber, documentId: caseNumber,
  title: caseNumber, caseNumber, section: 'moyen-1', quoteSection: 'moyen-1',
});

// Shapes of questions 1, 14 and 43 of eval/questions.json
const q1: EvalQuestion = {
  id: 1, language: 'fr', category: 'in_document', expected_articles: ['2', '6'], expected_title: AUDCG, question: '…',
};
const q14: EvalQuestion = { id: 14, language: 'en', category: 'out_of_document', question: '…' };
const q43: EvalQuestion = {
  id: 43, language: 'fr', category: 'case_law', expected_case_numbers: ['191/2015'], expected_articles: ['864'],
  question: '…',
};

describe('gradeMix', () => {
  it('case law: the decision and the article, each checked on its own', () => {
    expect(gradeMix(q43, [art('864'), dec('Arrêt N° 191/2015')], 0.77))
      .toMatchObject({ articleHit: true, decisionHit: true, decisions: 1, top: 0.77 });
    expect(gradeMix(q43, [art('868'), dec('Arrêt N° 068/2015')], 0.64))
      .toMatchObject({ articleHit: false, decisionHit: false });
  });

  it('a decision never counts as the expected article, even if its section is named like one', () => {
    const lookalike = { ...dec('Arrêt N° 191/2015'), section: '864' };
    expect(gradeMix(q43, [lookalike], 0.7).articleHit).toBe(false);
  });

  it('the expected title is checked: article 2 of another Act is a miss', () => {
    expect(gradeMix(q1, [art('2', AUSCGIE)], 0.7).articleHit).toBe(false);
    expect(gradeMix(q1, [art('2', AUDCG)], 0.7).articleHit).toBe(true);
  });

  it('null where the question expects nothing', () => {
    expect(gradeMix(q14, [art('1')], 0.5)).toMatchObject({ articleHit: null, decisionHit: null });
    expect(gradeMix(q1, [art('2', AUDCG)], 0.7).decisionHit).toBeNull();
  });
});

describe('summarise', () => {
  it('counts noise as questions with any decision, not as decisions', () => {
    const grades = [
      gradeMix(q1, [art('2', AUDCG), dec('A 1/2015'), dec('A 2/2015')], 0.7),
      gradeMix({ ...q1, id: 2 }, [art('9', AUDCG)], 0.7),
      gradeMix(q14, [dec('A 3/2015')], 0.5),
      gradeMix(q43, [art('864'), dec('Arrêt N° 191/2015')], 0.77),
    ];
    expect(summarise(grades)).toEqual({
      statuteArticle: { hits: 1, total: 2 },
      caseDecision: { hits: 1, total: 1 },
      caseArticle: { hits: 1, total: 1 },
      statuteWithDecision: { hits: 1, total: 2 },
      outWithDecision: { hits: 1, total: 1 },
    });
  });
});

describe('layer 1 under a strategy', () => {
  const g = (id: number, category: MixGrade['category'], top: number, language: MixGrade['language'] = 'fr'): MixGrade => ({
    id, category, language, top, articleHit: null, decisionHit: null, decisions: 0,
  });
  const grades = [
    g(1, 'in_document', 0.72), g(2, 'in_document', 0.61, 'en'),
    g(43, 'case_law', 0.59), g(44, 'case_law', 0.69),
    g(14, 'out_of_document', 0.52, 'en'), g(15, 'out_of_document', 0.62),
  ];

  it('counts the answerable questions refused and the out-of-document ones let through, at each threshold', () => {
    const [at60, at62] = sweepThresholds(grades, [0.6, 0.62]);
    expect(at60).toMatchObject({
      blockedStatute: { hits: 0, total: 2 }, blockedCaseLaw: { hits: 1, total: 2 }, outPassing: { hits: 1, total: 2 },
    });
    expect(at62).toMatchObject({ blockedStatute: { hits: 1, total: 2 }, outPassing: { hits: 1, total: 2 } });
  });

  it('a question exactly at the threshold passes (layer 1 refuses top < MIN_SIMILARITY)', () => {
    expect(sweepThresholds(grades, [0.62])[0].outPassing.hits).toBe(1);
  });

  it('names the closest calls on each side', () => {
    expect(separation(grades)).toEqual({
      lowestAnswerable: { id: 43, language: 'fr', top: 0.59 },
      highestOut: { id: 15, language: 'fr', top: 0.62 },
    });
  });
});
