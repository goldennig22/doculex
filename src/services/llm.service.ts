import { generateText, NoObjectGeneratedError, Output, type LanguageModelUsage } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import type { z } from 'zod';
import { env } from '../config/env';
import { PRICES_PER_MTOK } from '../config/prices';

const anthropic = createAnthropic({ apiKey: env.ANTHROPIC_API_KEY });
const openAI = createOpenAI({ apiKey: env.OPENAI_API_KEY });
const google = createGoogleGenerativeAI({ apiKey: env.GEMINI_API_KEY });

// Tried in order: if Anthropic is down or times out, OpenAI answers, then Gemini
const MODELS = [
  { name: env.LLM_MODEL, model: anthropic(env.LLM_MODEL) },
  { name: env.LLM_2ND_MODEL, model: openAI(env.LLM_2ND_MODEL) },
  { name: env.LLM_FALLBACK_MODEL, model: google(env.LLM_FALLBACK_MODEL) },
];

export type StructuredRequest<OUT> = {
  /** Prefix of the warning logged when a model fails: "[ask]", "[extract]" */
  label: string;
  system: string;
  prompt: string;
  schema: z.ZodType<OUT>;
  /** The whole chain, every model and SDK retry included: nothing runs past it. */
  deadlineMs: number;
  /** Cap on one model's attempt, so a model that hangs leaves time for the next one. */
  maxAttemptMs: number;
  /** Aborts the whole chain, e.g. the pg-boss job's signal when the job expires or the worker stops. */
  signal?: AbortSignal;
};

/** One model's failed attempt. invalid_output: it answered, but not in the schema. provider: timeout, 429, 5xx… */
export type AttemptFailure = { model: string; kind: 'invalid_output' | 'provider'; error: unknown };

/** Thrown when every model in the chain failed (or the deadline left no time for the rest). */
export class FallbackChainError extends Error {
  constructor(label: string, readonly attempts: AttemptFailure[]) {
    const detail = attempts.map((a) => `${a.model}: ${a.kind === 'invalid_output' ? 'invalid output' : messageOf(a.error)}`);
    super(`${label} every model failed: ${detail.join('; ')}`);
    this.name = 'FallbackChainError';
  }
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const classify = (err: unknown): AttemptFailure['kind'] =>
  NoObjectGeneratedError.isInstance(err) ? 'invalid_output' : 'provider';

/**
 * The unusable output in a failed chain, from any model, or undefined when every failure was the provider's.
 * The jobs send a decision to manual handling on unusable output (a retry would mostly pay for the same failure)
 * and let pg-boss retry otherwise.
 */
export function invalidOutputOf(err: unknown): NoObjectGeneratedError | undefined {
  if (NoObjectGeneratedError.isInstance(err)) return err;
  if (!(err instanceof FallbackChainError)) return undefined;
  const found = err.attempts.find((a) => a.kind === 'invalid_output')?.error;
  return NoObjectGeneratedError.isInstance(found) ? found : undefined;
}

/** Below this, a model isn't worth asking: it would almost surely time out. */
export const MIN_ATTEMPT_MS = 1_000;

/** Time the next model gets: the cap, or what is left before the deadline if less; 0 when under MIN_ATTEMPT_MS. */
export function attemptTimeoutMs(deadline: number, now: number, maxAttemptMs: number): number {
  const ms = Math.min(maxAttemptMs, deadline - now);
  return ms >= MIN_ATTEMPT_MS ? ms : 0;
}

/** Like AbortSignal.timeout, but on setTimeout, so it can be cleared (and fake timers drive it in tests). */
function timeoutSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException(`timed out after ${ms} ms`, 'TimeoutError')), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/**
 * Structured output with the three-model fallback, under one deadline for the whole chain. When every model
 * fails, throws a FallbackChainError with every attempt classified (see invalidOutputOf). A model is skipped
 * when too little time is left.
 * An abort from `signal` stops the chain at once and rethrows that abort: no point asking the next model for a
 * job that is gone.
 */
export async function generateObjectWithFallback<OUT>(req: StructuredRequest<OUT>): Promise<{
  output: OUT; usage: LanguageModelUsage; modelName: string;
}> {
  const deadline = Date.now() + req.deadlineMs;
  const failures: AttemptFailure[] = [];
  for (const m of MODELS) {
    const ms = attemptTimeoutMs(deadline, Date.now(), req.maxAttemptMs);
    if (ms === 0) {
      console.warn(`${req.label} ${m.name} skipped: the chain's ${req.deadlineMs} ms deadline is (nearly) reached`);
      break;
    }
    const timeout = timeoutSignal(ms);
    try {
      const res = await generateText({
        model: m.model,
        system: req.system,
        prompt: req.prompt,
        output: Output.object({ schema: req.schema }),
        maxRetries: 1,
        abortSignal: req.signal ? AbortSignal.any([timeout.signal, req.signal]) : timeout.signal,
      });
      // Read inside the try: an output that fails the schema throws here, and the next model gets a chance
      return { output: res.output, usage: res.usage, modelName: m.name };
    } catch (err) {
      if (req.signal?.aborted) throw err;
      failures.push({ model: m.name, kind: classify(err), error: err });
      console.warn(`${req.label} ${m.name} failed: ${messageOf(err)}`);
    } finally {
      timeout.clear();
    }
  }
  throw new FallbackChainError(req.label, failures);
}

/**
 * The model with the lowest price per call of `inputTokens` in and `outputTokens` out, among those with a price;
 * the first in chain order on a tie (today all three cost the same, so the primary). Throws when none has a price:
 * "the cheapest" would then be a guess.
 */
export function cheapestModel<M extends { name: string }>(
  models: M[], prices: Record<string, { input: number; output: number }>, inputTokens: number, outputTokens: number,
): M {
  let best: { m: M; cost: number } | null = null;
  for (const m of models) {
    const p = prices[m.name];
    if (!p) continue;
    const cost = inputTokens * p.input + outputTokens * p.output;
    if (best === null || cost < best.cost) best = { m, cost };
  }
  if (best === null) throw new Error(`No price for any of ${models.map((m) => m.name).join(', ')} (config/prices.ts)`);
  return best.m;
}

/** A translation: ~60 tokens in (instruction and question), ~40 out. */
const SHORT_CALL = { inputTokens: 60, outputTokens: 40 };

export type TextRequest = {
  label: string;
  system: string;
  prompt: string;
  /** One attempt on the cheapest model, no retry, no fallback: the caller can go on without the answer. */
  timeoutMs: number;
};

/** Plain text from the cheapest model, one attempt. Throws on timeout or a provider error: the caller decides. */
export async function generateTextOnce(req: TextRequest): Promise<{
  text: string; usage: Pick<LanguageModelUsage, 'inputTokens' | 'outputTokens'>; modelName: string;
}> {
  const m = cheapestModel(MODELS, PRICES_PER_MTOK, SHORT_CALL.inputTokens, SHORT_CALL.outputTokens);
  const timeout = timeoutSignal(req.timeoutMs);
  try {
    const res = await generateText({
      model: m.model, system: req.system, prompt: req.prompt, maxRetries: 0, abortSignal: timeout.signal,
    });
    return { text: res.text, usage: res.usage, modelName: m.name };
  } finally {
    timeout.clear();
  }
}
