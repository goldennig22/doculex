import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateTextOnce } from '../../src/services/llm.service';
import { cleanTranslation, otherLanguage, translateQuestion } from '../../src/services/translation.service';

vi.mock('../../src/services/llm.service', () => ({ generateTextOnce: vi.fn() }));

// #43 of the eval set, asked in French; the AUSCGIE in the corpus is the English one
const Q43 = "Comment la CCJA apprécie-t-elle l'existence d'une société de fait ?";
const Q43_EN = 'How does the CCJA assess the existence of a de facto partnership?';
const reply = (text: string) => ({ text, usage: { inputTokens: 58, outputTokens: 14 }, modelName: 'claude-haiku-5-5' });

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('translateQuestion', () => {
  it('asks for the other language and returns the translation with its cost', async () => {
    vi.mocked(generateTextOnce).mockResolvedValueOnce(reply(Q43_EN));

    const t = await translateQuestion(Q43, 'fr');

    expect(t).toMatchObject({ text: Q43_EN, lang: 'en', model: 'claude-haiku-5-5', inputTokens: 58, outputTokens: 14 });
    expect(t?.costUsd).toBeCloseTo((58 * 0.1 + 14 * 0.5) / 1e6, 12);
    const [req] = vi.mocked(generateTextOnce).mock.calls[0];
    expect(req).toMatchObject({ prompt: Q43, timeoutMs: 3_000 });
    expect(req.system).toContain('from French to English');
  });

  it('a timeout or provider error is logged and gives null: nothing to count, nothing thrown', async () => {
    vi.mocked(generateTextOnce).mockRejectedValueOnce(new DOMException('timed out after 3000 ms', 'TimeoutError'));

    await expect(translateQuestion(Q43, 'fr')).resolves.toBeNull();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('timed out after 3000 ms'));
  });

  it('an unusable reply is ignored, but its cost is kept: it was billed', async () => {
    vi.mocked(generateTextOnce).mockResolvedValueOnce(reply('   '));

    const t = await translateQuestion(Q43, 'fr');

    expect(t).toMatchObject({ text: null, inputTokens: 58, outputTokens: 14 });
    expect(t?.costUsd).toBeGreaterThan(0);
  });
});

describe('cleanTranslation', () => {
  it('trims, and drops the quotes a model sometimes wraps the translation in', () => {
    expect(cleanTranslation(`  "${Q43_EN}"\n`)).toBe(Q43_EN);
    expect(cleanTranslation(`« Qu'est-ce qu'une société de fait ? »`)).toBe("Qu'est-ce qu'une société de fait ?");
  });

  it('null for an empty reply, or one far longer than any question', () => {
    expect(cleanTranslation('')).toBeNull();
    expect(cleanTranslation('x'.repeat(1_501))).toBeNull();
  });
});

it('otherLanguage', () => {
  expect(otherLanguage('fr')).toBe('en');
  expect(otherLanguage('en')).toBe('fr');
});
