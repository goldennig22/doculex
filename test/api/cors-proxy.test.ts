import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { buildApp as BuildApp } from '../../src/app';
import { webOriginSchema } from '../../src/config/env';

// CORS for the web frontend (WEB_ORIGIN) and the proxy chain in front of the API (TRUST_PROXY), §10 item 17.
// env.ts is parsed when first imported, so each case builds the app from a fresh module graph with its own variables.
const WEB = 'https://web.example';
const ID = '8d1f0c2e-4b7a-4e19-9c3d-5a6b7c8d9e0f';

async function appWith(vars: Record<string, string | undefined>): Promise<FastifyInstance> {
  vi.resetModules();
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const { buildApp } = await vi.importActual<{ buildApp: typeof BuildApp }>('../../src/app');
  const up = async () => ({ status: 'up' as const, latencyMs: 1 });
  const app = buildApp({ checks: { database: up, llm: up } });
  app.get('/test/ip', async (req: FastifyRequest) => ({ ip: req.ip })); // what the rate limits key on
  await app.ready();
  return app;
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  delete process.env.WEB_ORIGIN;
  delete process.env.TRUST_PROXY;
});

describe('webOriginSchema', () => {
  it('accepts an exact origin', () => {
    expect(webOriginSchema.parse('https://web.example')).toBe('https://web.example');
    expect(webOriginSchema.parse('http://localhost:3001')).toBe('http://localhost:3001');
  });
  it('refuses a wildcard, a path, a trailing slash or a bare host', () => {
    for (const bad of ['*', 'https://web.example/', 'https://web.example/app', 'web.example', 'https://*.example']) {
      expect(webOriginSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe('CORS', () => {
  it('answers the preflight for WEB_ORIGIN, with x-api-key allowed', async () => {
    app = await appWith({ WEB_ORIGIN: WEB });
    const res = await app.inject({
      method: 'OPTIONS', url: `/api/decisions/${ID}`,
      headers: { origin: WEB, 'access-control-request-method': 'PATCH', 'access-control-request-headers': 'x-api-key,content-type' },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(WEB);
    expect(String(res.headers['access-control-allow-headers']).toLowerCase()).toContain('x-api-key');
    expect(String(res.headers['access-control-allow-methods'])).toContain('PATCH');
  });

  it('echoes the origin on a real request, and varies on it', async () => {
    app = await appWith({ WEB_ORIGIN: WEB });
    const res = await app.inject({ method: 'GET', url: '/api/health', headers: { origin: WEB } });
    expect(res.headers['access-control-allow-origin']).toBe(WEB);
    expect(String(res.headers.vary)).toMatch(/origin/i);
  });

  it('gives any other origin nothing, never a wildcard', async () => {
    app = await appWith({ WEB_ORIGIN: WEB });
    for (const origin of ['https://evil.example', 'https://web.example.evil.example', 'null']) {
      const res = await app.inject({ method: 'GET', url: '/api/health', headers: { origin } });
      expect(res.headers['access-control-allow-origin'], origin).toBeUndefined();
    }
  });

  it('without WEB_ORIGIN, no CORS header at all', async () => {
    app = await appWith({ WEB_ORIGIN: undefined });
    const res = await app.inject({ method: 'GET', url: '/api/health', headers: { origin: WEB } });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('TRUST_PROXY with a second hop (nginx → Next.js server → API)', () => {
  const NGINX = '172.28.50.1'; // the Docker gateway, as the API sees nginx
  const NEXT = '172.28.50.20'; // the Next.js container, pinned
  const ipOf = async (remoteAddress: string, xff?: string) => (await app!.inject({
    method: 'GET', url: '/test/ip', remoteAddress, headers: xff ? { 'x-forwarded-for': xff } : {},
  })).json().ip;

  it('the real client is req.ip whether Next forwards nginx\'s header as is or appends nginx', async () => {
    app = await appWith({ TRUST_PROXY: `${NGINX},${NEXT}` });
    expect(await ipOf(NEXT, '203.0.113.7')).toBe('203.0.113.7');
    expect(await ipOf(NEXT, `203.0.113.7, ${NGINX}`)).toBe('203.0.113.7');
    expect(await ipOf(NGINX, '203.0.113.8')).toBe('203.0.113.8'); // a request nginx sends straight to the API
  });

  it('only the listed addresses are believed: another container cannot choose its IP', async () => {
    app = await appWith({ TRUST_PROXY: `${NGINX},${NEXT}` });
    expect(await ipOf('172.28.50.30', '1.2.3.4')).toBe('172.28.50.30');
  });

  it('with only nginx trusted (today), every request through Next shares Next\'s address: the shared-bucket risk', async () => {
    app = await appWith({ TRUST_PROXY: NGINX });
    expect(await ipOf(NEXT, '203.0.113.7')).toBe(NEXT);
  });
});
