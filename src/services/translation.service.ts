import type { Lang } from '../interfaces/types';
import { costUsd } from '../config/prices';
import { generateTextOnce } from './llm.service';

// §10 A3: the question in the other language, for keyword search only. Vectors already cross languages (a French
// question finds the English AUSCGIE article); full-text search can't: "société de fait" shares no word with
// "de facto partnership". Translated after layer 1, so a refused question costs nothing more.
// Never needed for an answer: a failure is logged, and /ask goes on with the original question alone.

/** ~3 s: a person is waiting, and the answer itself may take up to 20 s. */
export const TRANSLATION_TIMEOUT_MS = 3_000;
/** Longer than any real question translated (1,000 characters at most, the route's limit), shorter than a rambling reply. */
const MAX_TRANSLATION_CHARS = 1_500;

const NAMES: Record<Lang, string> = { fr: 'French', en: 'English' };

export const otherLanguage = (lang: Lang): Lang => (lang === 'fr' ? 'en' : 'fr');

export const translationSystem = (from: Lang, to: Lang) =>
  `Translate the user's question about OHADA business law from ${NAMES[from]} to ${NAMES[to]}. ` +
  'Use the legal terms of the OHADA Uniform Acts in that language. Output only the translated question: no quotes, ' +
  'no comment, no answer.';

export type Translation = {
  /** null: the model answered, but not with a usable translation. Its cost still counts. */
  text: string | null;
  lang: Lang;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  latencyMs: number;
};

/** What the model returned, or null when it is unusable: empty, or too long to be a translation of the question. */
export function cleanTranslation(raw: string): string | null {
  const text = raw.trim().replace(/^["«“]\s*|\s*["»”]$/g, '').trim();
  if (text === '' || text.length > MAX_TRANSLATION_CHARS) return null;
  return text;
}

/**
 * The question in the other language. null when the call failed or timed out: nothing was billed, or nothing we
 * can count. Both failures are logged, never thrown.
 * Not a swallowed error: the brief is "failure logged and ignored", and /ask has a complete answer path without it.
 */
export async function translateQuestion(question: string, from: Lang): Promise<Translation | null> {
  const to = otherLanguage(from);
  const started = performance.now();
  let res: Awaited<ReturnType<typeof generateTextOnce>>;
  try {
    res = await generateTextOnce({
      label: '[translate]', system: translationSystem(from, to), prompt: question, timeoutMs: TRANSLATION_TIMEOUT_MS,
    });
  } catch (err) {
    console.warn(`[translate] failed, keyword search uses the original question only: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const latencyMs = Math.round(performance.now() - started);
  const text = cleanTranslation(res.text);
  if (text === null) console.warn(`[translate] unusable output (${res.text.length} characters), ignored`);
  return {
    text, lang: to, model: res.modelName, latencyMs,
    inputTokens: res.usage.inputTokens ?? null,
    outputTokens: res.usage.outputTokens ?? null,
    costUsd: costUsd(res.modelName, res.usage.inputTokens, res.usage.outputTokens),
  };
}
