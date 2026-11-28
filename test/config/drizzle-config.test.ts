import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// drizzle-kit loads drizzle.config.ts from the working directory; CI has no .env there.
describe('drizzle.config.ts', () => {
  const emptyDir = mkdtempSync(path.join(tmpdir(), 'doculex-no-env-'));
  afterAll(() => rmSync(emptyDir, { recursive: true, force: true }));

  it('loads in a directory without a .env file', () => {
    const tsxCli = require.resolve('tsx/cli');
    const config = path.resolve(__dirname, '../../drizzle.config.ts');
    const run = spawnSync(process.execPath, [tsxCli, config], { cwd: emptyDir, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
  }, 30_000);
});
