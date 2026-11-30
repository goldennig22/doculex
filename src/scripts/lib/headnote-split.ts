import { ohadataHeadnoteEnd } from '../../services/decision-chunker.service';

// Splits the Ohadata headnote off a chunk stored before the chunker knew about it (split-headnotes.ts). Pure.
//
// Name mentions point into the chunk by offset (name_mentions.start/end, on the placeholder). The ones in the
// headnote move to the new chunk with the same offsets; the ones after it stay, shifted by what was cut off.
// A mention across the boundary can't be moved: the chunk is skipped and reported.

export type MentionSpan = { id: string; start: number; end: number };
export type CitationText = { id: string; rawText: string };

export type HeadnoteSplit = {
  headnote: string;
  body: string;
  /** Characters cut from the front of the chunk: the headnote and the blank space after it. */
  shift: number;
  mentions: { id: string; to: 'headnote' | 'body'; start: number; end: number }[];
  /** Citations found only in the headnote ("ARTICLE 44 REGLEMENT DE PROCEDURE DE LA CCJA"): they move with it. */
  citationsToHeadnote: string[];
};

export type HeadnoteSplitResult = { split: HeadnoteSplit } | { skip: string };

export function planHeadnoteSplit(
  content: string, mentions: MentionSpan[], citations: CitationText[],
): HeadnoteSplitResult {
  const cut = ohadataHeadnoteEnd(content);
  if (cut === 0) return { skip: 'no Ohadata headnote' };

  const headnote = content.slice(0, cut).trimEnd();
  const rest = content.slice(cut);
  const body = rest.trim();
  if (body === '') return { skip: 'nothing after the headnote' };
  const shift = cut + (rest.length - rest.trimStart().length);

  const moved: HeadnoteSplit['mentions'] = [];
  for (const m of mentions) {
    if (m.end <= headnote.length) moved.push({ id: m.id, to: 'headnote', start: m.start, end: m.end });
    else if (m.start >= shift && m.end - shift <= body.length) {
      moved.push({ id: m.id, to: 'body', start: m.start - shift, end: m.end - shift });
    } else return { skip: `name mention ${m.id} [${m.start}-${m.end}] crosses the headnote boundary (${cut})` };
  }

  const citationsToHeadnote = citations
    .filter((c) => headnote.includes(c.rawText) && !body.includes(c.rawText))
    .map((c) => c.id);

  return { split: { headnote, body, shift, mentions: moved, citationsToHeadnote } };
}

/** "CCJA > Ord. n° 006/2015 > Procédure" → "CCJA > Ord. n° 006/2015 > Sommaire (Ohadata)". */
export const headnotePath = (sectionPath: string | null, label: string): string => {
  if (!sectionPath) return label;
  const i = sectionPath.lastIndexOf(' > ');
  return i === -1 ? label : `${sectionPath.slice(0, i)} > ${label}`;
};
