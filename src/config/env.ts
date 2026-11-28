import { z } from 'zod';
import dotenv from "dotenv";

dotenv.config();

/** An exact origin, as browsers send it: "https://web.example". No wildcard, path or trailing slash. */
// The URL parser accepts "*" in a host ("https://*.example"), so it is refused by name.
export const webOriginSchema = z.url().refine((u) => !u.includes('*') && URL.canParse(u) && new URL(u).origin === u, {
  message: 'An exact origin like https://web.example (scheme and host, no path, no trailing slash, no wildcard)',
});

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default('127.0.0.1'), // the Docker image sets 0.0.0.0; the published port is bound to the VPS's 127.0.0.1
  DATABASE_URL: z.string().min(1),
  LLM_PROVIDER: z.enum(['openai', 'anthropic','google']).default('google'),
  OPENAI_API_KEY: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  ADMIN_API_KEY: z.string().min(32),
  // Keys the HMAC of each anonymised name (name_mentions.original_hash). Kept outside the database, so a database
  // leak alone can't reverse the hashes by trying every surname. Changing it breaks the publish-time leak check
  // of the decisions still in review.
  ANONYMISATION_HMAC_KEY: z.string().min(32),
  EMBEDDING_MODEL: z.string(),
  EMBEDDING_PARALLEL_CALLS: z.coerce.number().default(2),
  LLM_MODEL: z.string(),
  LLM_2ND_MODEL: z.string(),
  LLM_FALLBACK_MODEL: z.string(),
  MIN_SIMILARITY: z.coerce.number(),
  // Addresses of the proxies in front of the app, as it sees them, comma-separated: the Docker gateway (nginx) and,
  // once the frontend ships, the Next.js container's fixed IP. Never a subnet: whoever sends from a listed address
  // chooses req.ip, which is what the rate limits count (deploy/README.md, "Behind a second proxy").
  TRUST_PROXY: z.string().optional(),
  // The web frontend's origin, allowed by CORS. Unset: no CORS headers at all (the API is then same-origin only).
  WEB_ORIGIN: webOriginSchema.optional(),
  // Where a report on a decision is announced: the text is POSTed as the body (an ntfy topic URL works as is).
  // Treat it as a secret: an ntfy topic is readable by anyone who knows its name.
  NOTIFY_URL: z.url().optional(),
}).refine((e) => e.NODE_ENV !== 'production' || e.NOTIFY_URL !== undefined, {
  // A takedown nobody hears about leaves a decision offline for good: refuse to boot without it
  message: 'NOTIFY_URL is required in production (reports on decisions are sent there)',
  path: ['NOTIFY_URL'],
});

export const env = EnvSchema.parse(process.env);