import { describe, it, expect } from 'vitest';
import { isPartyArgument, partyZones } from '../../src/services/party-argument';

// Each text follows a published decision's wording (30 Nov), shortened.

// 191/2015: dismissed, "Mais attendu"
const REJET = "Attendu que le recourant reproche à l'arrêt entrepris d'avoir violé l'article 864 ; qu'ainsi les conditions " +
  "de la société de fait ne sont pas réunies ; Mais attendu que les juges du fond ont pu déduire un comportement non " +
  "équivoque de s'associer ; que la cour d'appel n'a pas commis le grief qui lui est reproché ; qu'il échet de rejeter le recours ;";

// 004/2016 and 195/2015: quashed, "Attendu en effet"
const CASSATION = "Attendu qu'il est fait grief à l'arrêt déféré d'avoir violé les dispositions susvisées en retenant " +
  "que l'opposition était tardive ; Attendu en effet que le juge d'appel, en faisant un distinguo entre décisions, a violé la loi ;";

// 189/2015: "Vu l'article…" BEFORE the grievance is the court's heading, not its answer
const VU_FIRST = "Vu l'article 1er de l'Acte uniforme ; Attendu que la demanderesse au pourvoi fait grief à l'arrêt " +
  "attaqué d'avoir violé l'article 1er en admettant une créance contestée ; Attendu qu'aux termes de l'article 1er, " +
  "le recours à la procédure d'injonction de payer suppose une créance certaine ;";

// 001/2016: the court answers by restating the lower court's reasoning, then censuring it
const POUR_INFIRMER = "Attendu qu'au soutien de son recours, la requérante reproche à la Cour d'appel de n'avoir pas " +
  "indiqué les éléments du dossier ; Attendu que pour infirmer le jugement entrepris, l'arrêt querellé s'est limité à " +
  "énoncer des éléments non contestés ; qu'en statuant ainsi, le juge d'appel a insuffisamment motivé sa décision ;";

// 101/2015: after the court's answer on the moyen, the respondent's arguments on the merits, then the court again
const TWO_PARTIES = "Attendu que NIGER GAZ reproche à la Cour d'appel d'avoir fait droit à la demande ; Vu les " +
  "dispositions de l'article 166 ; Attendu qu'il échet de casser l'arrêt ; Attendu que pour demander l'infirmation de " +
  "l'ordonnance, la SONIHY soutient que l'exploit est nul faute de mentions ; Attendu qu'aux termes de l'article 157, " +
  "l'acte de saisie contient à peine de nullité l'indication du créancier ;";

const zoneText = (text: string) => {
  const t = text.toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ').trim();
  return partyZones(text).map((z) => t.slice(z.start, z.end).trim());
};

describe('partyZones', () => {
  it('rejet: from the grievance to "Mais attendu"', () => {
    const [zone, ...rest] = zoneText(REJET);
    expect(rest).toEqual([]);
    expect(zone.startsWith('attendu que le recourant reproche')).toBe(true);
    expect(zone.endsWith('ne sont pas réunies ;')).toBe(true);
  });

  it('cassation: "Attendu en effet" closes the zone', () => {
    expect(partyZones(CASSATION)).toMatchObject([{ closed: true }]);
    expect(zoneText(CASSATION)[0]).not.toContain('en effet');
  });

  it('a "Vu" before the grievance does not close anything; the court\'s "aux termes de" does', () => {
    const [zone] = zoneText(VU_FIRST);
    expect(zone.startsWith('attendu que la demanderesse')).toBe(true);
    expect(zone).not.toContain('aux termes');
  });

  it('"Attendu que pour infirmer…, l\'arrêt" is the court taking over', () => {
    expect(partyZones(POUR_INFIRMER)).toMatchObject([{ closed: true }]);
    expect(zoneText(POUR_INFIRMER)[0]).not.toContain('pour infirmer');
  });

  it('two parties in one section: two zones, the court in between and after', () => {
    const zones = zoneText(TWO_PARTIES);
    expect(zones).toHaveLength(2);
    expect(zones[0]).toContain('niger gaz reproche');
    expect(zones[1]).toContain('la sonihy soutient');
  });

  it("the court's own \"le grief qui lui est reproché\" does not open a zone", () => {
    expect(partyZones(REJET)).toHaveLength(1);
  });

  it('no answer marker after the grievance: the zone runs to the end (fail closed)', () => {
    const text = "Attendu qu'il est fait grief à l'arrêt d'avoir violé l'article 7 ; que la cour a statué ultra petita ;";
    expect(partyZones(text)).toMatchObject([{ closed: false }]);
    expect(isPartyArgument(text, 'que la cour a statué ultra petita')).toBe(true);
  });

  it('a section with no party at all (a ground raised by the court itself, an avis, a dispositif) has no zone', () => {
    expect(partyZones("Sur le moyen soulevé d'office, tiré de la violation de l'article 61 ; Attendu que cet article dispose…"))
      .toEqual([]);
    expect(partyZones('Sur la première question La transformation d\'une société est l\'opération par laquelle…')).toEqual([]);
  });
});

describe('isPartyArgument', () => {
  it("the party's words are, the court's are not", () => {
    expect(isPartyArgument(REJET, 'les conditions de la société de fait ne sont pas réunies')).toBe(true);
    expect(isPartyArgument(REJET, "un comportement non équivoque de s'associer")).toBe(false);
  });

  it('a quote straddling the boundary carries party words, so it is the party\'s', () => {
    expect(isPartyArgument(REJET, 'ne sont pas réunies ; Mais attendu que les juges du fond')).toBe(true);
  });

  it('a phrase found in both voices is kept: the court said it too', () => {
    const text = "Attendu que le recourant reproche à l'arrêt d'avoir violé l'article 864 de l'Acte uniforme ; " +
      "Mais attendu que l'article 864 de l'Acte uniforme n'exige pas d'écrit ;";
    expect(isPartyArgument(text, "l'article 864 de l'Acte uniforme")).toBe(false);
  });

  it('typographic apostrophes and line breaks in the quote change nothing', () => {
    expect(isPartyArgument(REJET, 'les conditions de la société\nde fait ne sont pas réunies')).toBe(true);
    expect(isPartyArgument(REJET, 'un comportement non équivoque de s’associer')).toBe(false);
  });

  it('the respondent\'s argument after the court\'s first answer is a party\'s too', () => {
    expect(isPartyArgument(TWO_PARTIES, "l'exploit est nul faute de mentions")).toBe(true);
    expect(isPartyArgument(TWO_PARTIES, "l'acte de saisie contient à peine de nullité")).toBe(false);
  });

  it('a quote that is not in the text is not a party argument (quote verification rejects it)', () => {
    expect(isPartyArgument(REJET, 'une phrase absente du texte')).toBe(false);
  });
});
