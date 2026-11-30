import { describe, it, expect } from 'vitest';
import { crossingOf, expectedRank, hits, percentile, type HybridGrade } from '../../src/scripts/lib/hybrid-grading';
import type { EvalQuestion } from '../../src/scripts/lib/answer-grading';

const AUDCG = 'Acte uniforme OHADA du 15 décembre 2010 portant sur le droit commercial généra';
const AUSCGIE = 'UNIFORM ACT RELATING TO COMMERCIAL COMPANIES AND ECONOMIC INTEREST GROUPS';
const ACTS = new Map([[AUDCG, 'fr' as const], [AUSCGIE, 'en' as const]]);
const q = (over: Partial<EvalQuestion>): EvalQuestion => ({
  id: 1, language: 'fr', category: 'in_document', question: '…', expected_articles: ['864'], expected_title: AUSCGIE, ...over,
});

describe('crossingOf', () => {
  it('compares the question with the language of the Act that answers it', () => {
    expect(crossingOf(q({ language: 'fr', expected_title: AUSCGIE }), ACTS)).toBe('cross');
    expect(crossingOf(q({ language: 'en', expected_title: AUSCGIE }), ACTS)).toBe('same');
    expect(crossingOf(q({ language: 'en', expected_title: AUDCG }), ACTS)).toBe('cross');
  });

  it('null when the question names no Act, or one not ingested', () => {
    expect(crossingOf(q({ expected_title: undefined }), ACTS)).toBeNull();
    expect(crossingOf(q({ expected_title: 'Acte uniforme sur le droit de l\'arbitrage' }), ACTS)).toBeNull();
  });
});

describe('expectedRank', () => {
  const list = [
    { articleRef: '864', documentTitle: AUDCG }, // same number, other Act: not the one expected
    { articleRef: '868', documentTitle: AUSCGIE },
    { articleRef: '864', documentTitle: AUSCGIE },
  ];
  it('1-based rank of the expected article in the expected Act', () => {
    expect(expectedRank(q({}), list)).toBe(3);
    expect(expectedRank(q({ expected_articles: ['865'] }), list)).toBeNull();
  });
});

describe('hits and percentile', () => {
  const g = (rank: number | null): HybridGrade => ({ id: 1, language: 'fr', crossing: 'same', rank });
  it('counts Hit@3 and Hit@5', () => {
    expect(hits([g(1), g(3), g(4), g(6), g(null)])).toEqual({ at3: 2, at5: 3, total: 5 });
  });
  it('nearest-rank percentile', () => {
    expect(percentile([900, 400, 700, 1200], 50)).toBe(700);
    expect(percentile([900, 400, 700, 1200], 95)).toBe(1200);
    expect(percentile([], 50)).toBeNull();
  });
});
