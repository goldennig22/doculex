import { describe, it, expect } from 'vitest';
import { headnotePath, planHeadnoteSplit } from '../../src/scripts/lib/headnote-split';

// Ord. 005/2015's first chunk as stored (anonymised), shortened: a placeholder in the headnote ("Me X"), another after
const HEADNOTE = 'Ohadata J-16-203\nPOURVOI EN CASSATION – DESISTEMENT – DONNE ACTE\n'
  + "Il résulte de l'article 44 quater du Règlement de procédure de la CCJA que le demandeur peut se désister.\n"
  + 'ARTICLE 44 QUATER REGLEMENT DE PROCEDURE DE LA CCJA\n'
  + "CCJA, Ord. n° 005/2015 du 19 octobre 2015 ; P. n° 144/2015/PC : Me\nX c/ La Société Génération Nouvelle Assurances Côte d'Ivoire.";
const BODY = "ORDONNANCE N° 005/2015/CCJA\nL'an deux mille quinze ;\nVu la requête de Maître X, avocat ;";
const CONTENT = `${HEADNOTE}\n${BODY}`;
const at = (text: string, from = 0) => {
  const start = CONTENT.indexOf(text, from);
  return { start, end: start + text.length };
};

describe('planHeadnoteSplit', () => {
  const inHeadnote = { id: 'm1', start: at('X c/').start, end: at('X c/').start + 1 };
  const afterIt = { id: 'm2', start: CONTENT.indexOf('Maître X') + 7, end: CONTENT.indexOf('Maître X') + 8 };

  it('cuts after the reference line; the body starts with the court', () => {
    const r = planHeadnoteSplit(CONTENT, [], []);
    if (!('split' in r)) throw new Error(r.skip);
    expect(r.split.headnote).toBe(HEADNOTE);
    expect(r.split.body).toBe(BODY);
    expect(r.split.shift).toBe(HEADNOTE.length + 1);
  });

  it('keeps every placeholder pointing at "X": a mention in the headnote moves with it, one after it shifts', () => {
    const r = planHeadnoteSplit(CONTENT, [inHeadnote, afterIt], []);
    if (!('split' in r)) throw new Error(r.skip);
    const [m1, m2] = r.split.mentions;
    expect(m1).toMatchObject({ id: 'm1', to: 'headnote' });
    expect(r.split.headnote.slice(m1.start, m1.end)).toBe('X');
    expect(m2).toMatchObject({ id: 'm2', to: 'body' });
    expect(r.split.body.slice(m2.start, m2.end)).toBe('X');
  });

  it('moves a citation found only in the headnote; one also in the body stays', () => {
    const r = planHeadnoteSplit(CONTENT, [], [
      { id: 'c1', rawText: 'ARTICLE 44 QUATER REGLEMENT DE PROCEDURE DE LA CCJA' },
      { id: 'c2', rawText: 'Ord. n° 005/2015' },
      { id: 'c3', rawText: 'ORDONNANCE N° 005/2015' },
    ]);
    if (!('split' in r)) throw new Error(r.skip);
    expect(r.split.citationsToHeadnote).toEqual(['c1', 'c2']);
  });

  it('skips a chunk with a mention across the boundary, one without a headnote, one that is only a headnote', () => {
    const across = { id: 'm3', start: HEADNOTE.length - 3, end: HEADNOTE.length + 4 };
    expect(planHeadnoteSplit(CONTENT, [across], [])).toMatchObject({ skip: expect.stringContaining('crosses') });
    expect(planHeadnoteSplit(BODY, [], [])).toEqual({ skip: 'no Ohadata headnote' });
    expect(planHeadnoteSplit(HEADNOTE, [], [])).toEqual({ skip: 'nothing after the headnote' });
  });
});

describe('headnotePath', () => {
  it('replaces the last segment of the section path', () => {
    expect(headnotePath('CCJA > Ord. n° 005/2015 > Procédure', 'Sommaire (Ohadata)')).toBe('CCJA > Ord. n° 005/2015 > Sommaire (Ohadata)');
    expect(headnotePath(null, 'Sommaire (Ohadata)')).toBe('Sommaire (Ohadata)');
  });
});
