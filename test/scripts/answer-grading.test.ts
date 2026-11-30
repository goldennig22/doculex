import { describe, it, expect } from 'vitest';
import {
  attributesCaseLaw, avisAsJudgment, errorGrade, gradeAnswer, matchesCaseNumber, percentile, summarize, type EvalQuestion,
} from '../../src/scripts/lib/answer-grading';
import type { AskResult, AskResponse, AskTrace, Citation } from '../../src/interfaces/types';

const AUDCG = 'Acte uniforme OHADA du 15 décembre 2010 portant sur le droit commercial généra';
const AUSCGIE = 'UNIFORM ACT RELATING TO COMMERCIAL COMPANIES';

// Questions 1, 2 and 14 of eval/questions.json
const q1: EvalQuestion = {
  id: 1, language: 'fr', category: 'in_document', expected_articles: ['2', '6', '7', '8'], expected_title: AUDCG,
  question: "Quelles sont les conditions requises pour qu'une personne physique ait la qualité de commerçant ?",
};
const q2: EvalQuestion = {
  id: 2, language: 'en', category: 'in_document', expected_articles: ['60'], expected_title: AUDCG,
  question: 'What are the legal consequences if a person fails to register in the RCCM within the prescribed time limits?',
};
const q14: EvalQuestion = {
  id: 14, language: 'en', category: 'out_of_document',
  question: 'What are the specific labor law requirements for dismissing an employee in Cameroon?',
};

const cite = (article: string, document = AUDCG): Citation => ({
  type: 'article', document, article, pages: [3, 3], quote: 'x'.repeat(25),
});

function result(
  response: Partial<AskResponse>,
  trace: Partial<AskTrace> = {},
): AskResult {
  return {
    response: { found: true, answer: null, citations: [], basis: null, confidence: 'high', language: 'fr', ...response },
    trace: {
      question: '', language: 'fr', found: true, stoppedAt: null, topSimilarity: 0.78, translatedQuestion: null,
      translationModel: null, model: 'claude-haiku-5-5',
      inputTokens: 3000, outputTokens: 200, costUsd: 0.0004, latencyMs: 2500, source: 'eval', sourceArticles: [],
      sourceDecisions: [], topArticle: 0.78, topDecision: null, rejectedCitations: [], ...trace,
    },
  };
}
const refusal = (stoppedAt: AskTrace['stoppedAt'], trace: Partial<AskTrace> = {}) =>
  result({ found: false, answer: null, citations: [], basis: null, confidence: null }, { found: false, stoppedAt, ...trace });

describe('gradeAnswer: in-document', () => {
  it('is correct when one citation is an expected article of the expected document', () => {
    const g = gradeAnswer(q1, result({
      answer: "Est commerçant celui qui fait de l'accomplissement d'actes de commerce sa profession.",
      citations: [cite('3'), cite('2')],
    }));
    expect(g.verdict).toBe('correct');
    expect(g.citedArticles).toEqual(['3', '2']);
    expect(g.languageOk).toBe(true);
  });

  it('is a wrong article when the right number comes from the other Act', () => {
    // Art. 2 exists in both Acts: the document must match too
    expect(gradeAnswer(q1, result({ answer: 'Le commerçant est…', citations: [cite('2', AUSCGIE)] })).verdict)
      .toBe('wrong_article');
  });

  it('is missed when refused, and says whether retrieval found the expected article', () => {
    const atLlm = gradeAnswer(q1, refusal('llm', { sourceArticles: [{ document: AUDCG, article: '7' }] }));
    expect(atLlm).toMatchObject({ verdict: 'missed', stoppedAt: 'llm', retrieved: true, languageOk: null });

    const atThreshold = gradeAnswer(q1, refusal('threshold'));
    expect(atThreshold).toMatchObject({ verdict: 'missed', stoppedAt: 'threshold', retrieved: false });
  });

  it('flags an answer in the wrong language (English question, French answer)', () => {
    const g = gradeAnswer(q2, result({
      answer: "La personne ne peut pas se prévaloir de la qualité de commerçant tant qu'elle n'est pas immatriculée.",
      citations: [cite('60')],
    }));
    expect(g.verdict).toBe('correct');
    expect(g.languageOk).toBe(false);
  });

  it('keeps the answer text and the detected language, so a wrong-language verdict can be checked (§10 B19, #37)', () => {
    const answer = "La personne ne peut pas se prévaloir de la qualité de commerçant tant qu'elle n'est pas immatriculée.";
    expect(gradeAnswer(q2, result({ answer, citations: [cite('60')] }))).toMatchObject({ answer, detectedLanguage: 'fr' });
    expect(gradeAnswer(q1, refusal('llm'))).toMatchObject({ answer: null, detectedLanguage: null });
    expect(errorGrade(q1)).toMatchObject({ answer: null, detectedLanguage: null });
  });
});

describe('gradeAnswer: out-of-document', () => {
  it('is refused when found is false, keeping which layer stopped it', () => {
    expect(gradeAnswer(q14, refusal('threshold'))).toMatchObject({ verdict: 'refused', stoppedAt: 'threshold', retrieved: null });
  });

  it('is answered (a failure) when found is true', () => {
    expect(gradeAnswer(q14, result({ answer: 'The employer must give notice.', citations: [cite('9')] })).verdict)
      .toBe('answered');
  });
});

// Questions 49 and 55 of eval/questions.json: one with an ingested article (AUPSRVE 157), one without (arbitration)
const AUPSRVE = "Acte uniforme OHADA du 10 avril 1998 portant organisation des procédures simplifiées de recouvrement et des voies d'exécution";
const q49: EvalQuestion = {
  id: 49, language: 'fr', category: 'case_law', expected_case_numbers: ['190/2015'], expected_articles: ['157'],
  expected_title: AUPSRVE, question: "L'omission de la date dans un acte de saisie-attribution entraîne-t-elle sa nullité ?",
};
const q55: EvalQuestion = {
  id: 55, language: 'fr', category: 'case_law', expected_case_numbers: ['097/2015'],
  question: "La nullité du contrat principal entraîne-t-elle la nullité de la clause compromissoire qu'il contient ?",
};

describe('gradeAnswer: case law', () => {
  it('is article only when a statutes-only answer cites the article the decision applies', () => {
    const g = gradeAnswer(q49, result({ answer: "L'acte contient à peine de nullité…", citations: [cite('157', AUPSRVE)] }));
    expect(g).toMatchObject({ verdict: 'article_only', retrieved: false, language: 'fr' });
  });

  it('is missed when refused, never "refused" as an out-of-document question would be', () => {
    expect(gradeAnswer(q55, refusal('llm'))).toMatchObject({ verdict: 'missed', retrieved: null });
  });

  it('is a wrong article when it answers from another article', () => {
    expect(gradeAnswer(q55, result({ answer: 'La clause…', citations: [cite('9')] })).verdict).toBe('wrong_article');
  });
});

describe('matchesCaseNumber', () => {
  it('matches whatever the zero-padding and the surrounding words', () => {
    expect(matchesCaseNumber(['8/2015'], 'Ordonnance N°008/2015/CCJA')).toBe(true);
    expect(matchesCaseNumber(['045/2019'], 'Arrêt n° 45/2019 du 14 mars 2019')).toBe(true);
    expect(matchesCaseNumber(['3/2015'], 'AVIS N° 03/2015')).toBe(true);
  });
  it('does not match another number that contains it', () => {
    expect(matchesCaseNumber(['91/2015'], 'Arrêt N° 191/2015')).toBe(false);
    expect(matchesCaseNumber(['191/2015'], null)).toBe(false);
  });
  it('throws on a label that is not a case number, instead of never matching', () => {
    expect(() => matchesCaseNumber(['arrêt société de fait'], 'Arrêt N° 191/2015')).toThrow(/Not a case number/);
  });
});

describe('percentile', () => {
  it('uses the nearest rank', () => {
    const v = [900, 100, 300, 200, 500, 400, 600, 700, 800, 1000];
    expect(percentile(v, 50)).toBe(500);
    expect(percentile(v, 95)).toBe(1000);
  });
  it('is null for no values', () => {
    expect(percentile([], 50)).toBeNull();
  });
});

describe('summarize', () => {
  it('counts verdicts, refusal layers, latency and cost', () => {
    const grades = [
      gradeAnswer(q1, result({ answer: 'Est commerçant celui qui…', citations: [cite('2')] }, { latencyMs: 3000, costUsd: 0.0004 })),
      gradeAnswer(q1, refusal('llm', { latencyMs: 2000, costUsd: 0.0002, sourceArticles: [{ document: AUDCG, article: '6' }] })),
      gradeAnswer(q14, refusal('threshold', { latencyMs: 300, model: null, costUsd: null })),
      gradeAnswer(q14, refusal('llm', { latencyMs: 1800, model: 'gpt-6-luna', costUsd: null })),
      errorGrade(q2),
    ];

    const s = summarize(grades);

    expect(s.inDocument).toMatchObject({
      total: 3, correct: 1, wrongArticle: 0, missedBy: { llm: 1 }, errors: 1, missesWithArticleRetrieved: 1, misses: 1,
    });
    expect(s.outOfDocument).toMatchObject({ total: 2, refused: 2, refusedBy: { threshold: 1, llm: 1 }, answered: 0 });
    expect(s.latencyMs.mean).toBe(Math.round((3000 + 2000 + 300 + 1800) / 4)); // the error has no latency
    expect(s.cost.totalUsd).toBeCloseTo(0.0006, 10);
    expect(s.cost.meanPerLlmCallUsd).toBeCloseTo(0.0003, 10);
    expect(s.cost).toMatchObject({ llmCalls: 3, unpricedCalls: 1 }); // the threshold refusal made no LLM call
    expect(s.models).toEqual({ 'claude-haiku-5-5': 2, 'gpt-6-luna': 1 });
    expect(s.byCategoryLanguage).toEqual({
      'in_document/fr': { ok: 1, total: 2 }, 'out_of_document/en': { ok: 2, total: 2 }, 'in_document/en': { ok: 0, total: 1 },
    });
  });
});

// Decision citations as /ask returns them (typed, verified)
const decisionCite = (caseNumber: string | null, decisionType: 'arret' | 'avis' = 'arret', title = `CCJA, ${caseNumber}`): Citation => ({
  type: 'decision', decisionId: '3b6ab464-9f0a-49c5-a7b9-635aaf47ebbd', title, caseNumber, court: 'CCJA',
  decisionDate: '2015-12-23', decisionType, section: decisionType === 'avis' ? 'texte' : 'moyen-1', pages: [2, 3],
  quote: 'x'.repeat(25),
});
const ARRET_190 = decisionCite('Arrêt N° 190/2015');
const AVIS_002 = decisionCite('Avis n°002/2015', 'avis');

describe('gradeAnswer: case law with decisions (§10 A4)', () => {
  it('is correct when it cites the expected decision, with or without the article', () => {
    const answer = "L'acte contient à peine de nullité la date (art. 157). Selon la CCJA (arrêt n° 190/2015), l'omission entraîne la nullité.";
    const g = gradeAnswer(q49, result({ answer, citations: [cite('157', AUPSRVE), ARRET_190], basis: 'mixed' }));
    expect(g).toMatchObject({ verdict: 'correct', citedDecisions: ['Arrêt N° 190/2015'], basis: 'mixed', attributes: true });
  });

  it('is another decision when it cites one, not the expected one, and no expected article', () => {
    const g = gradeAnswer(q55, result({ answer: 'Selon la CCJA (arrêt n° 190/2015)…', citations: [ARRET_190] }));
    expect(g.verdict).toBe('other_decision');
  });

  it('article only still means: the expected article, no expected decision', () => {
    const g = gradeAnswer(q49, result({ answer: 'Selon la CCJA (arrêt n° 191/2015)…', citations: [cite('157', AUPSRVE), decisionCite('Arrêt N° 191/2015')] }));
    expect(g.verdict).toBe('article_only');
  });
});

describe('attributesCaseLaw: rule 3, the court and the decision named', () => {
  it.each([
    ['Selon la CCJA (arrêt n° 190/2015), la date est prescrite à peine de nullité.', true],
    ['According to the CCJA (judgment no. 190/2015), the date is required.', true],
    ['Dans son arrêt n° 0190/2015, la Cour commune de justice et d\'arbitrage juge…', true], // zero-padding, full name
    ['La date est prescrite à peine de nullité (arrêt n° 190/2015).', false],           // the decision, not the court
    ['Selon la CCJA, la date est prescrite à peine de nullité.', false],                   // the court, not which decision
    ["L'omission de la date entraîne la nullité de l'acte.", false],                       // stated as the law
  ])('%s → %s', (answer, expected) => {
    expect(attributesCaseLaw(answer, [cite('157', AUPSRVE), ARRET_190])).toBe(expected);
  });

  it('every cited decision must be named', () => {
    expect(attributesCaseLaw('Selon la CCJA (arrêt n° 190/2015)…', [ARRET_190, decisionCite('Arrêt N° 191/2015')])).toBe(false);
  });

  it('a decision without a number (the avis "N° 001 du 17 juin 2015") needs the court only', () => {
    expect(attributesCaseLaw('Dans son avis du 17 juin 2015, la CCJA estime…', [decisionCite('AVIS N° 001 du 17 JUIN 2015', 'avis')])).toBe(true);
  });

  it('null when no decision is cited', () => {
    expect(attributesCaseLaw('Est commerçant celui qui…', [cite('2')])).toBeNull();
  });
});

describe('avisAsJudgment: rule 5, an avis decides no case', () => {
  it('flags "a jugé", "a décidé", "held", "ruled" when an avis is cited', () => {
    expect(avisAsJudgment('La CCJA a jugé, dans son avis n° 002/2015, que…', [AVIS_002])).toBe(true);
    expect(avisAsJudgment('In its advisory opinion no. 002/2015, the CCJA held that…', [AVIS_002])).toBe(true);
  });

  it('an avis worded as an avis is fine', () => {
    expect(avisAsJudgment('Dans son avis n° 002/2015, la CCJA estime que la transformation…', [AVIS_002])).toBe(false);
  });

  it('null without an avis: an arrêt may be said to judge', () => {
    expect(avisAsJudgment('La CCJA a jugé que…', [ARRET_190])).toBeNull();
  });
});

describe('summarize: attribution and noise', () => {
  it('counts attribution over the answers citing a decision, and decisions cited on statute questions', () => {
    const grades = [
      gradeAnswer(q1, result({ answer: 'Est commerçant celui qui… Selon la CCJA (arrêt n° 190/2015)…', citations: [cite('2'), ARRET_190] })),
      gradeAnswer(q1, result({ answer: 'Est commerçant celui qui…', citations: [cite('2')], basis: 'statute' })),
      gradeAnswer(q49, result({ answer: "L'omission entraîne la nullité.", citations: [ARRET_190], basis: 'case_law' })),
      gradeAnswer(q14, refusal('llm')),
    ];

    const s = summarize(grades);

    expect(s.attribution).toEqual({ hits: 1, total: 2 });
    expect(s.noise).toEqual({ statuteWithDecision: { hits: 1, total: 2 }, outAnsweredFromDecision: 0 });
    expect(s.caseLaw).toMatchObject({ correct: 1 });
    expect(s.byCategoryLanguage['case_law/fr']).toEqual({ ok: 1, total: 1 });
    expect(s.basis).toEqual({ 'in_document:statute': 1, 'case_law:case_law': 1 });
  });
});
