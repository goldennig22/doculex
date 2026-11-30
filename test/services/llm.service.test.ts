import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateText, NoObjectGeneratedError } from 'ai';
import { z } from 'zod';
import {
  attemptTimeoutMs, cheapestModel, FallbackChainError, generateObjectWithFallback, generateTextOnce, invalidOutputOf, MIN_ATTEMPT_MS,
} from '../../src/services/llm.service';
import { noObject, outage } from '../fixtures/ccja-judgment';

// Never call an LLM. `Output` stays real: llm.service uses it.
vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  generateText: vi.fn(),
}));
// The test models (vitest.config.ts): the second is the cheapest, so generateTextOnce must pick it
vi.mock('../../src/config/prices', () => ({
  PRICES_PER_MTOK: {
    'test-primary': { input: 1, output: 5 }, 'test-second': { input: 0.1, output: 0.5 }, 'test-fallback': { input: 1, output: 5 },
  },
}));

type GenArgs = Parameters<typeof generateText>[0];
const gen = vi.mocked(generateText);
const ok = (answer: string) => ({ output: { answer }, usage: { inputTokens: 1, outputTokens: 1 } }) as unknown as Awaited<ReturnType<typeof generateText>>;

/** A model that never answers: rejects only when its abort signal fires, and records when that was. */
const abortedAt: number[] = [];
const hang = (args: GenArgs) => new Promise<never>((_resolve, reject) => {
  args.abortSignal?.addEventListener('abort', () => {
    abortedAt.push(Date.now());
    reject(args.abortSignal?.reason);
  });
});

const REQUEST = {
  label: '[test]', system: 's', prompt: 'p', schema: z.object({ answer: z.string() }),
  deadlineMs: 20_000, maxAttemptMs: 12_000,
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers();
  abortedAt.length = 0;
});
afterEach(() => vi.useRealTimers());

describe('attemptTimeoutMs', () => {
  it('gives the next model the cap, or what is left of the deadline if that is less', () => {
    expect(attemptTimeoutMs(20_000, 0, 12_000)).toBe(12_000);
    expect(attemptTimeoutMs(20_000, 12_000, 12_000)).toBe(8_000);
  });

  it('gives nothing when less than MIN_ATTEMPT_MS is left, or the deadline has passed', () => {
    expect(attemptTimeoutMs(20_000, 20_000 - MIN_ATTEMPT_MS + 1, 12_000)).toBe(0);
    expect(attemptTimeoutMs(20_000, 25_000, 12_000)).toBe(0);
  });
});

describe('generateObjectWithFallback: one deadline for the whole chain', () => {
  it('worst case: three hanging models give up by the deadline, and the third is never asked', async () => {
    gen.mockImplementation(hang);
    const start = Date.now();
    const run = generateObjectWithFallback(REQUEST);
    const settled = expect(run).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(30_000);
    await settled;
    expect(abortedAt.map((t) => t - start)).toEqual([12_000, 20_000]);
    expect(gen).toHaveBeenCalledTimes(2);
  });

  it('a primary that fails fast leaves the next model the full cap', async () => {
    gen.mockRejectedValueOnce(new Error('overloaded')).mockImplementationOnce(hang).mockResolvedValueOnce(ok('third'));
    const start = Date.now();
    const run = generateObjectWithFallback(REQUEST);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(run).resolves.toMatchObject({ output: { answer: 'third' }, modelName: 'test-fallback' });
    expect(abortedAt.map((t) => t - start)).toEqual([12_000]); // the second model had 12 s; the third got the last 8 s
  });

  it('when every model fails, throws one error that keeps and classifies every attempt', async () => {
    gen.mockRejectedValueOnce(noObject()).mockRejectedValueOnce(outage('down')).mockRejectedValueOnce(outage('also down'));
    const err: unknown = await generateObjectWithFallback(REQUEST).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FallbackChainError);
    expect((err as FallbackChainError).attempts.map((a) => [a.model, a.kind])).toEqual([
      ['test-primary', 'invalid_output'], ['test-second', 'provider'], ['test-fallback', 'provider'],
    ]);
    expect((err as Error).message).toMatch(/test-primary: invalid output.*test-second: down.*test-fallback: also down/s);
  });

  it('stops at once when the caller aborts', async () => {
    gen.mockImplementation(hang);
    const controller = new AbortController();
    const run = generateObjectWithFallback({ ...REQUEST, signal: controller.signal });
    const settled = expect(run).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort(new Error('job expired'));
    await settled;
    expect(gen).toHaveBeenCalledTimes(1);
  });
});

describe('invalidOutputOf', () => {
  const chain = (...kinds: Array<'invalid_output' | 'provider'>) => new FallbackChainError('[test]', kinds.map((kind, i) => ({
    model: `m${i}`, kind, error: kind === 'invalid_output' ? noObject() : outage(),
  })));

  it('finds unusable output from any model, not only the last', () => {
    expect(NoObjectGeneratedError.isInstance(invalidOutputOf(chain('invalid_output', 'provider', 'provider')))).toBe(true);
    expect(NoObjectGeneratedError.isInstance(invalidOutputOf(chain('provider', 'invalid_output')))).toBe(true);
  });

  it('is undefined when every model had a provider error, or for an unrelated error', () => {
    expect(invalidOutputOf(chain('provider', 'provider', 'provider'))).toBeUndefined();
    expect(invalidOutputOf(new Error('job expired'))).toBeUndefined();
  });

  it('accepts a bare NoObjectGeneratedError', () => {
    expect(NoObjectGeneratedError.isInstance(invalidOutputOf(noObject()))).toBe(true);
  });
});

describe('cheapestModel', () => {
  const models = [{ name: 'primary' }, { name: 'second' }, { name: 'fallback' }];

  it('picks the lowest price for the call, weighing input and output', () => {
    const prices = { primary: { input: 1, output: 5 }, second: { input: 0.1, output: 8 }, fallback: { input: 0.5, output: 4 } };
    expect(cheapestModel(models, prices, 60, 40).name).toBe('fallback'); // 220 vs 326 vs 180
    expect(cheapestModel(models, prices, 10_000, 1).name).toBe('second'); // long input, short output
  });

  it('on a tie, keeps chain order: today all three cost the same, so the primary', () => {
    const same = { input: 0.1, output: 0.5 };
    expect(cheapestModel(models, { primary: same, second: same, fallback: same }, 60, 40).name).toBe('primary');
  });

  it('skips a model with no price, and throws when none has one', () => {
    expect(cheapestModel(models, { fallback: { input: 9, output: 9 } }, 60, 40).name).toBe('fallback');
    expect(() => cheapestModel(models, {}, 60, 40)).toThrow(/No price/);
  });
});

describe('generateTextOnce: one attempt, then the caller decides', () => {
  it('returns the text from a single call with no SDK retry', async () => {
    gen.mockResolvedValueOnce({ text: 'What is a de facto partnership?', usage: { inputTokens: 52, outputTokens: 9 } } as unknown as Awaited<ReturnType<typeof generateText>>);

    const res = await generateTextOnce({ label: '[t]', system: 's', prompt: 'p', timeoutMs: 3_000 });

    expect(res).toMatchObject({ text: 'What is a de facto partnership?', usage: { inputTokens: 52 }, modelName: 'test-second' });
    expect(gen).toHaveBeenCalledTimes(1);
    expect(gen.mock.calls[0][0]).toMatchObject({ maxRetries: 0 });
  });

  it('aborts at the timeout and throws, without trying another model', async () => {
    gen.mockImplementation(hang);
    const pending = expect(generateTextOnce({ label: '[t]', system: 's', prompt: 'p', timeoutMs: 3_000 })).rejects.toThrow(/timed out/);

    await vi.advanceTimersByTimeAsync(3_000);

    await pending;
    expect(gen).toHaveBeenCalledTimes(1);
  });
});
