import { describe, it, expect } from 'vitest';
import {
  chunkByArticle,
  cleanPageText,
  documentWords,
  embeddingText,
  normalizeRef,
  selectHeadings,
  stripRepeatedLines
} from '../../../src/services/chunker.service';
import { PageText } from '../../../src/interfaces/types';

const HEADER = 'Acte uniforme relatif au droit commercial général – Journal Officiel OHADA';
const page = (n: number, body: string): PageText => ({
  page: n,
  text: `${HEADER}\n${body}\nPage ${n}`,
});

describe('normalizeRef', () => {
  it('turns 1er and premier into "1"', () => {
    expect(normalizeRef('1er')).toBe('1');
    expect(normalizeRef('premier')).toBe('1');
  });
  it('joins a suffix in lower case', () => {
    expect(normalizeRef('12', 'BIS')).toBe('12 bis');
  });
});

describe('stripRepeatedLines', () => {
  it('removes a header and a footer repeated on most pages', () => {
    const pages = [page(1, 'Article 1er\nTexte un.'), page(2, 'Suite du texte.'), page(3, 'Article 2\nTexte deux.')];
    const out = stripRepeatedLines(pages);
    for (const p of out) {
      expect(p.text.includes(HEADER)).toBe(false);
      expect(p.text.includes('Page ')).toBe(false);
    }
  });
  it('never removes article headings, even when every page starts with one', () => {
    const bodies = ['Le commerçant tient ses livres.', 'Le registre est public.', 'Le bail est renouvelable.'];
    const pages = bodies.map((b, i) => ({ page: i + 1, text: `Article ${i + 1}\n${b}` }));
    const out = stripRepeatedLines(pages);
    expect(out.map((p) => p.text)).toEqual(pages.map((p) => p.text));
  });
});

describe('selectHeadings', () => {
  it('ignores a mid-sentence reference', () => {
    const text = 'Article 1er\nconformément à l\'article 28 ci-dessous.\nArticle 2\nTexte.';
    expect(selectHeadings(text).map((h) => h.ref)).toEqual(['1', '2']);
  });
  it('ignores a reference that happens to start a line but breaks the sequence', () => {
    const text = 'Article 1er\nTexte renvoyant à\narticle 28 du présent Acte.\nArticle 2\nTexte.';
    expect(selectHeadings(text).map((h) => h.ref)).toEqual(['1', '2']);
  });
  it('skips a table of contents and starts at the last Article 1', () => {
    const text = 'SOMMAIRE\nArticle 1er\nArticle 2\nArticle 3\nTITRE I\nArticle 1er\nTexte.\nArticle 2\nTexte.';
    const heads = selectHeadings(text);
    expect(heads.map((h) => h.ref)).toEqual(['1', '2']);
    expect(text.slice(heads[0].index).startsWith('Article 1er\nTexte.')).toBe(true);
  });
  it('never returns the same article twice', () => {
    const text = 'Article 1er\nA.\nArticle 2\nB.\nArticle 2 bis\nC.\nArticle 2\nrenvoi.\nArticle 3\nD.';
    expect(selectHeadings(text).map((h) => h.ref)).toEqual(['1', '2', '2 bis', '3']);
  });
  it('accepts bis articles and hyphenated numbers', () => {
    const text = 'Article 1er\nA.\nArticle 1 bis\nB.\nArt. 2\nC.\nArticle 2-1\nD.';
    expect(selectHeadings(text).map((h) => h.ref)).toEqual(['1', '1 bis', '2', '2-1']);
  });
});

describe('selectHeadings: a block of articles printed out of order (§10 A5)', () => {
  const doc = (refs: Array<number | string>) => ['Article 1er\nDébut.', ...refs.map((r) => `Article ${r}\nTexte ${r}.`)].join('\n');
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

  it('AUPSRVE 1998 (a-mla.org): 235, 240…244, 236…239, 245 keeps all eleven', () => {
    const refs = [...range(2, 235), ...range(240, 244), ...range(236, 239), 245, 246];
    const heads = selectHeadings(doc(refs)).map((h) => h.ref);
    expect(heads.length).toBe(246);
    expect(new Set(heads)).toEqual(new Set(range(1, 246).map(String)));
    expect(heads.slice(235, 246)).toEqual(['240', '241', '242', '243', '244', '236', '237', '238', '239', '245', '246']); // text order
  });

  it('AUSCGIE 2014: 476, 485…493, 477…484, 494 (a jump the old rule refused) keeps everything after it', () => {
    const refs = [...range(2, 476), ...range(485, 493), ...range(477, 484), ...range(494, 500)];
    expect(selectHeadings(doc(refs)).map((h) => h.ref).sort((a, b) => +a - +b)).toEqual(range(1, 500).map(String));
  });

  it('each article\'s text still runs to the next heading in the text', () => {
    const text = doc([2, 3, 6, 4, 5, 7]);
    const heads = selectHeadings(text);
    const six = heads.findIndex((h) => h.ref === '6');
    expect(text.slice(heads[six].index, heads[six + 1].index)).toBe('Article 6\nTexte 6.\n');
  });

  it('a block followed by a run that does not fill the gap exactly: the old rule, unchanged', () => {
    // 2, 3, then 6, 7, then only 4 (5 missing), then 8: not a displaced block
    expect(selectHeadings(doc([2, 3, 6, 7, 4, 8])).map((h) => h.ref)).toEqual(['1', '2', '3', '6', '7', '8']);
  });

  it('an abrogated gap with nothing later stays a gap, and a stray line-start reference is not a block', () => {
    expect(selectHeadings(doc([2, 3, 7, 8])).map((h) => h.ref)).toEqual(['1', '2', '3', '7', '8']);
    const stray = 'Article 1er\nA.\nArticle 2\nB.\nArticle 6\nC.\nArticle 7\nD.\narticle 3 du présent Acte.\nArticle 8\nE.';
    expect(selectHeadings(stray).map((h) => h.ref)).toEqual(['1', '2', '6', '7', '8']);
  });
});

describe('running header glued to the first line (AUPSRVE PDF)', () => {
  const GLUED = 'Adopté le 10/04/1998 à Libreville (GABON)';
  const pages: PageText[] = [
    { page: 1, text: `ACTE UNIFORME\n${GLUED}Article 1er\nLe recouvrement d'une créance certaine.` },
    { page: 2, text: `ACTE UNIFORME\n${GLUED}Article 2\nLa procédure d'injonction de payer.` },
    { page: 3, text: `ACTE UNIFORME\n${GLUED}- soit à payer.\nArticle 3\nLa requête de\n` },
    { page: 4, text: `ACTE UNIFORME\n${GLUED}restitution du bien ;\nArticle 4\nL'acte contient :\n` },
    { page: 5, text: `ACTE UNIFORME\n${GLUED}4°) le décompte des sommes.\nPowered by TCPDF (www.tcpdf.org)` },
  ];

  it('puts the heading back at the start of its line', () => {
    expect(cleanPageText(`${GLUED}Article 67\nSi la saisie`)).toBe(`${GLUED}\nArticle 67\nSi la saisie`);
  });

  it('finds every article, and the header text ends up in none of them', () => {
    const chunks = chunkByArticle(pages);
    expect(chunks.map((c) => c.articleRef)).toEqual(['1', '2', '3', '4']);
    for (const c of chunks) {
      expect(c.content).not.toContain('GABON');
      expect(c.content).not.toContain('TCPDF');
    }
    expect(chunks[2].content).toContain('La requête de\nrestitution du bien ;');
    expect(chunks[3].content).toContain("L'acte contient :\n4°) le décompte des sommes.");
  });

  it('a page break never becomes a blank line (AUSCGIE 1997, art. 13: page number at the foot of p. 19)', () => {
    const chunks = chunkByArticle([
      { page: 18, text: 'Article 12\nTexte.' },
      { page: 19, text: 'Article 13\nThe articles shall state:\n9°) the amount of the registered capital;\n19\n' },
      { page: 20, text: '\n10°) the number and value of shares issued.\nArticle 14\nFin.' },
    ]);
    expect(chunks[1].content).toBe(
      'Article 13\nThe articles shall state:\n9°) the amount of the registered capital;\n10°) the number and value of shares issued.',
    );
    expect([chunks[1].pageStart, chunks[1].pageEnd]).toEqual([19, 20]);
  });

  it('leaves a parenthesis followed by a space alone', () => {
    expect(cleanPageText('le délai (trente jours) Le juge')).toBe('le délai (trente jours) Le juge');
  });
});

describe('chunkByArticle', () => {
  it('drops the preamble before the first article', () => {
    const chunks = chunkByArticle([{ page: 1, text: 'PRÉAMBULE\nLe Conseil des Ministres...\nArticle 1er\nTexte.' }]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].content.startsWith('Article 1er')).toBe(true);
  });

  it('records start and end page for an article that crosses a page break', () => {
    const chunks = chunkByArticle([
      { page: 14, text: 'Article 1er\nTexte court.\nArticle 2\nDébut de l\'article deux' },
      { page: 15, text: 'qui continue ici.\nArticle 3\nFin.' },
    ]);
    const art2 = chunks.find((c) => c.articleRef === '2')!;
    expect(art2.pageStart).toBe(14);
    expect(art2.pageEnd).toBe(15);
    expect(art2.content.includes('qui continue ici.')).toBe(true);
  });

  it('keeps the last article of the document', () => {
    const chunks = chunkByArticle([{ page: 1, text: 'Article 1er\nUn.\nArticle 2\nDeux, le dernier.' }]);
    expect(chunks.map((c) => c.articleRef)).toEqual(['1', '2']);
    expect(chunks[1].content.includes('le dernier')).toBe(true);
  });

  it('splits a long article into parts that keep the same articleRef', () => {
    const sentence = 'Le commerçant est tenu de tenir des livres comptables conformes aux règles en vigueur.\n';
    const longBody = sentence.repeat(60); // ~5,000 characters ≈ 1,300 tokens
    const chunks = chunkByArticle([{ page: 1, text: `Article 1er\n${longBody}Article 2\nCourt.` }]);
    const parts = chunks.filter((c) => c.articleRef === '1');
    expect(parts.length > 1).toBe(true);
    expect(parts.map((p) => p.part)).toEqual(parts.map((_, i) => i));
    expect(parts[1].content.startsWith('[Article 1, part 2]')).toBe(true);
    expect(parts[0].content.startsWith('Article 1er')).toBe(true);
    for (const p of parts) expect(p.tokenCount <= 800).toBe(true);
  });

  it('returns an empty array when there is no article', () => {
    expect(chunkByArticle([{ page: 1, text: 'Aucun article ici.' }])).toEqual([]);
  });
});

describe('cleanPageText', () => {
  it('joins a word cut by a hyphen at the end of a line', () => {
    expect(cleanPageText('sociétés commercia-\nles et uni-\nforme')).toBe('sociétés commerciales et uniforme');
  });
  it('keeps the hyphen of a real compound word', () => {
    expect(cleanPageText('personnes non-\ncommerçantes')).toBe('personnes non-commerçantes');
  });
  it('joins a prefix the document itself writes joined: "ex-⏎ploité" (AUDCG art. 141, §10 B20)', () => {
    const words = documentWords([{ page: 40, text: 'doit avoir ex-\nploité, pendant deux ans' }, { page: 41, text: 'le fonds exploité' }]);
    expect(cleanPageText('doit avoir ex-\nploité, pendant deux ans', words)).toBe('doit avoir exploité, pendant deux ans');
  });
  it('keeps the hyphen the document writes mid-line, even when the joined form also appears', () => {
    const words = documentWords([{ page: 1, text: 'any extra-judicial deed; an extrajudicial act; the extra-\njudicial' }]);
    expect(cleanPageText('the extra-\njudicial', words)).toBe('the extra-judicial');
  });
  it('falls back to the prefix rule when the document says nothing either way', () => {
    const words = documentWords([{ page: 1, text: 'personnes non-\ncommerçantes' }]);
    expect(cleanPageText('personnes non-\ncommerçantes', words)).toBe('personnes non-commerçantes');
  });
  it('chunkByArticle uses the whole document: the joined word may be on another page', () => {
    const chunks = chunkByArticle([
      { page: 40, text: 'Article 141\nLe loueur doit avoir ex-\nploité le fonds.' },
      { page: 41, text: 'Article 142\nLe fonds exploité est loué.' },
    ]);
    expect(chunks[0].content).toBe('Article 141\nLe loueur doit avoir exploité le fonds.');
  });
  it('turns bullet glyphs into dashes', () => {
    expect(cleanPageText('\uF0B7 de l’article 5')).toBe('- de l’article 5');
  });
  it('removes NUL and control characters that Postgres rejects', () => {
    expect(cleanPageText('Art.1.-\u0000 Tout\u0001 commerçant')).toBe('Art.1.- Tout commerçant');
  });
  it('removes lines that are only a page number or a roman tab marker', () => {
    expect(cleanPageText('fin de page.\n117\nIV\nsuite')).toBe('fin de page.\n\n\nsuite');
  });
});

describe('stripRepeatedLines with alternating headers', () => {
  it('removes headers that alternate between odd and even pages', () => {
    const odd = 'COMPILATION OF TREATIES AND UNIFORM ACTS';
    const even = 'UNIFORM ACT RELATING TO COMMERCIAL COMPANIES';
    const bodies = ['Alpha text.', 'Beta text.', 'Gamma text.', 'Delta text.', 'Epsilon text.', 'Zeta text.'];
    const pages = bodies.map((b, i) => ({ page: i + 1, text: `${i % 2 ? even : odd}\n${b}` }));
    const out = stripRepeatedLines(pages).map((p) => p.text.trim());
    expect(out).toEqual(bodies);
  });
});

describe('section path', () => {
  it('moves French headings from the end of an article to the next one', () => {
    const chunks = chunkByArticle([{
      page: 1,
      text: [
        'Art.5.- Les actes de commerce se prouvent par tous moyens.',
        'Chapitre 2 - Capacité d’exercer le commerce',
        'Art.6.- Nul ne peut accomplir des actes de commerce s’il n’est capable.',
      ].join('\n'),
    }]);
    const [art5, art6] = chunks;
    expect(art5.content.includes('Chapitre 2')).toBe(false);
    expect(art6.sectionPath).toBe('Chapitre 2 - Capacité d’exercer le commerce');
  });

  it('reads English headings that come right after the article line', () => {
    const chunks = chunkByArticle([{
      page: 1,
      text: [
        'ARTICLE 1', 'Scope text.',
        'PART 1', 'GENERAL PROVISIONS', 'BOOK 1', 'FORMATION OF A COMPANY',
        'ARTICLE 2', '', 'TITLE 1', 'DEFINITION OF THE COMPANY', '', 'A company shall be formed by two persons.',
        'ARTICLE 3', '', 'Section 1', 'Registered capital', '', 'The capital shall be one million.',
      ].join('\n'),
    }]);
    const [, art2, art3] = chunks;
    expect(art2.sectionPath).toBe('PART 1 GENERAL PROVISIONS > BOOK 1 FORMATION OF A COMPANY > TITLE 1 DEFINITION OF THE COMPANY');
    expect(art2.content).toBe('ARTICLE 2\nA company shall be formed by two persons.');
    expect(art3.sectionPath?.endsWith('TITLE 1 DEFINITION OF THE COMPANY > Section 1 Registered capital')).toBe(true);
    expect(art3.content).toBe('ARTICLE 3\nThe capital shall be one million.');
  });

  it('a new Livre clears the Titre and Chapitre below it', () => {
    const chunks = chunkByArticle([{
      page: 1,
      text: [
        'Livre 1 - Statut', 'Titre 1 - Commerçant', 'Chapitre 1 - Définition',
        'Art.1.- Un.',
        'Livre 2 - Registre',
        'Art.2.- Deux.',
      ].join('\n'),
    }]);
    expect(chunks[0].sectionPath).toBe('Livre 1 - Statut > Titre 1 - Commerçant > Chapitre 1 - Définition');
    expect(chunks[1].sectionPath).toBe('Livre 2 - Registre');
  });

  it('a one-line article followed by headings keeps them for the next article', () => {
    const chunks = chunkByArticle([{
      page: 1,
      text: 'Art.1.- Texte en une ligne.\nLivre 6 - Bail\nTitre 1 - Bail à usage professionnel\nArt.2.- Suite.',
    }]);
    expect(chunks[0].content).toBe('Art.1.- Texte en une ligne.');
    expect(chunks[0].sectionPath).toBe(null);
    expect(chunks[1].sectionPath).toBe('Livre 6 - Bail > Titre 1 - Bail à usage professionnel');
  });

  it('embeddingText puts the section path above the content', () => {
    expect(embeddingText({ sectionPath: 'Chapitre 2 - Capacité', content: 'Art.6.- …' })).toBe('Chapitre 2 - Capacité\nArt.6.- …');
    expect(embeddingText({ sectionPath: null, content: 'Art.1.- …' })).toBe('Art.1.- …');
  });
});