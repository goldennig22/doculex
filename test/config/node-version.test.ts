import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// One Node major everywhere: local (.nvmrc), npm (engines), the image (Dockerfile) and CI.
const root = path.resolve(__dirname, '../..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const json = (file: string) => JSON.parse(read(file)) as { engines?: { node?: string } };

// ">=22.12.0" -> [22, 12, 0]
const lowerBound = (range: string): number[] => {
  const m = range.match(/>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) throw new Error(`no lower bound in "${range}"`);
  return [m[1], m[2], m[3]].map((n) => Number(n ?? 0));
};
const atLeast = (a: number[], b: number[]) => a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] >= b[2];

describe('Node version pins', () => {
  const nvmrc = read('.nvmrc').trim();
  const engines = json('package.json').engines?.node ?? '';

  it('.nvmrc holds only the major version', () => {
    expect(nvmrc).toMatch(/^\d+$/);
  });

  it('engine-strict is an npm setting, in .npmrc', () => {
    expect(read('.npmrc')).toMatch(/^engine-strict=true$/m);
  });

  it('the Dockerfile and CI use the .nvmrc major', () => {
    const fromLines = [...read('Dockerfile').matchAll(/^FROM node:(\d+)/gm)].map((m) => m[1]);
    expect(fromLines.length).toBeGreaterThan(0);
    expect(new Set(fromLines)).toEqual(new Set([nvmrc]));
    expect(read('.gitlab-ci.yml')).toMatch(new RegExp(`image: node:${nvmrc}-`));
  });

  it('engines stay inside that major and meet pg-boss', () => {
    expect(engines).toMatch(new RegExp(`<\\s*${Number(nvmrc) + 1}\\b`));
    expect(lowerBound(engines)[0]).toBe(Number(nvmrc));
    const pgBoss = json('node_modules/pg-boss/package.json').engines?.node ?? '';
    expect(atLeast(lowerBound(engines), lowerBound(pgBoss))).toBe(true);
  });

  it('the lockfile root agrees with package.json', () => {
    const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, { engines?: { node?: string } }> };
    expect(lock.packages[''].engines?.node).toBe(engines);
  });
});
