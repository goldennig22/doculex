import { norm } from '../utils/text';

// Who is speaking in a decision section. A moyen holds two voices in one chunk (decision-chunker.service.ts):
//
//   Attendu que le recourant reproche à l'arrêt entrepris d'avoir violé […] l'article 864 […] ; qu'ainsi les
//   conditions spécifiques cumulatives de l'existence d'une société de fait ne sont pas réunies […] ;   ← the PARTY
//   Mais attendu que les juges du fond […] ont pu déduire, souverainement, […] un comportement non équivoque de
//   s'associer en vue de la création d'une société de fait ; […] qu'il échet dès lors de rejeter le recours […] ;  ← the COURT
//                                                                     (Arrêt 191/2015, moyen-1, question #43)
//
// The first quote is verbatim, long enough and matches #43 better than the court's words, so quote verification
// alone would accept "selon la CCJA, les conditions ne sont pas réunies": the opposite of the holding.
//
// A party zone starts at an "Attendu" clause that reports a party's argument (OPENER) and ends at the first sign of
// the court's answer after it (ANSWER). "Mais attendu" alone covers 7 of the 17 published moyens (30 Nov): a quashed
// judgment answers with "Attendu en effet" or "Vu l'article…". With an opener and no answer marker, the zone runs to
// the end of the section: dropping a good quote is better than putting words in the court's mouth.

/**
 * An "Attendu que …" (not "Mais attendu") whose clause, before the next ";", says a party argues: the grievance
 * ("fait grief", "reproche", "le moyen est pris de", "au soutien de son recours") or the other side's answer
 * ("conclut", "soutient", "fait valoir", "sollicite"). Runs on norm()ed text: lower case, one apostrophe.
 */
const OPENER = /(?<!mais )attendu ?,? ?(?:que|qu')[^;]{0,150}?(?:fait grief|reproch|est pris de|au soutien de son (?:recours|pourvoi)|conclut|soutient|fait valoir|sollicite)/g;

/**
 * The court taking over. "Vu l'article…" only counts after an opener (Arrêt 189/2015 starts its moyen with one).
 * English markers follow the CCJA's English judgments' wording; no English decision is published yet (30 Nov).
 */
const ANSWER = new RegExp([
  "mais attendu",
  "attendu ?,? ?en effet",
  "(?:^|[;.:] ?)vu (?:l'article|les articles|les dispositions)",
  "attendu qu'en (?:statuant|retenant|se déterminant|l'espèce|l'état)",
  "attendu qu'aux termes d",
  "attendu qu'il (?:résulte|ressort) de (?:ce|cet|ces) (?:texte|article|dispositions)",
  // Cassation: the court restates the lower court's reasoning, then censures it ("qu'en statuant ainsi…"). 001/2016
  "attendu que,? pour [^;]{0,80}?, (?:l'arrêt|la cour d'appel|le juge|le premier juge|les juges)",
  "but whereas", "whereas indeed", "whereas,? however",
].join('|'), 'g');

const EN_OPENER = /whereas[^;]{0,150}?(?:complain|criticis|contend|argue|submit)/g;

export type PartyZone = {
  /** Offsets in norm(text). */
  start: number;
  end: number;
  /** false: no answer marker after the opener, so the zone runs to the end of the section. */
  closed: boolean;
};

function nextMatch(pattern: RegExp, text: string, from: number): RegExpExecArray | null {
  pattern.lastIndex = from;
  return pattern.exec(text);
}

/** The party's zones in a section, on norm(text). A section can hold several moyens, so several zones. */
export function partyZones(text: string): PartyZone[] {
  const t = norm(text);
  const zones: PartyZone[] = [];
  let from = 0;
  for (;;) {
    const fr = nextMatch(OPENER, t, from);
    const en = nextMatch(EN_OPENER, t, from);
    const opener = fr && en ? (fr.index <= en.index ? fr : en) : fr ?? en;
    if (!opener) return zones;
    const answer = nextMatch(ANSWER, t, opener.index + opener[0].length);
    if (!answer) {
      zones.push({ start: opener.index, end: t.length, closed: false });
      return zones;
    }
    zones.push({ start: opener.index, end: answer.index, closed: true });
    from = answer.index + answer[0].length;
  }
}

/**
 * Is this quote the party's words rather than the court's? True when EVERY place the quote appears overlaps a party
 * zone, a quote straddling the boundary included. A phrase that also appears in the court's part ("l'article 864 de
 * l'Acte uniforme") is the court's too, so it is kept. A quote that isn't in the text at all is not a party argument:
 * quote verification rejects it for that reason.
 */
export function isPartyArgument(sectionText: string, quote: string): boolean {
  const t = norm(sectionText);
  const q = norm(quote);
  if (q.length === 0) return false;
  const zones = partyZones(sectionText);
  if (zones.length === 0) return false;

  let found = false;
  for (let i = t.indexOf(q); i !== -1; i = t.indexOf(q, i + 1)) {
    found = true;
    const inParty = zones.some((z) => i < z.end && i + q.length > z.start);
    if (!inParty) return false;
  }
  return found;
}
