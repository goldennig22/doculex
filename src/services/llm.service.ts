import { generateText, Output, type LanguageModelUsage } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import type { z } from 'zod';
import { env } from '../config/env';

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
 * Structured output with the three-model fallback, under one deadline for the whole chain. Throws the last
 * model's error when all fail, so callers can tell a provider failure (APICallError, timeout) from unusable
 * output (NoObjectGeneratedError). A model is skipped when too little time is left.
 * An abort from `signal` stops the chain at once: no point asking the next model for a job that is gone.
 */
export async function generateObjectWithFallback<OUT>(req: StructuredRequest<OUT>): Promise<{
  output: OUT; usage: LanguageModelUsage; modelName: string;
}> {
  const deadline = Date.now() + req.deadlineMs;
  let lastError: unknown;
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
      lastError = err;
      console.warn(`${req.label} ${m.name} failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      timeout.clear();
    }
  }
  throw lastError;
}
