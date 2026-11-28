import { describe, expect, it } from 'vitest';
import { dbTestEnvError } from './db-env';

const TEST = 'postgres://doculex:doculex@localhost:5433/doculex_test';
const DEV = 'postgres://doculex:doculex@localhost:5433/doculex';

describe('dbTestEnvError', () => {
  it('lets the run through when the DB tests are off', () => {
    expect(dbTestEnvError({ DATABASE_URL: DEV })).toBeNull();
  });

  it('lets the run through with a separate test database', () => {
    expect(dbTestEnvError({ RUN_DB_TESTS: '1', TEST_DATABASE_URL: TEST, DATABASE_URL: DEV })).toBeNull();
    expect(dbTestEnvError({ RUN_DB_TESTS: '1', TEST_DATABASE_URL: TEST })).toBeNull(); // CI: no DATABASE_URL at test time
  });

  it('fails when RUN_DB_TESTS is set without TEST_DATABASE_URL', () => {
    expect(dbTestEnvError({ RUN_DB_TESTS: '1', DATABASE_URL: DEV })).toMatch(/TEST_DATABASE_URL is not/);
  });

  it('refuses the dev database, however it is spelled', () => {
    expect(dbTestEnvError({ RUN_DB_TESTS: '1', TEST_DATABASE_URL: DEV, DATABASE_URL: DEV })).toMatch(/same database/);
    expect(dbTestEnvError({
      RUN_DB_TESTS: '1',
      TEST_DATABASE_URL: 'postgres://other:pw@127.0.0.1:5433/doculex',
      DATABASE_URL: DEV,
    })).toMatch(/same database/);
    expect(dbTestEnvError({
      RUN_DB_TESTS: '1',
      TEST_DATABASE_URL: 'postgres://u:p@db.example/doculex',
      DATABASE_URL: 'postgres://u:p@DB.example:5432/doculex',
    })).toMatch(/same database/);
  });

  it('rejects a test URL that is not a URL', () => {
    expect(dbTestEnvError({ RUN_DB_TESTS: '1', TEST_DATABASE_URL: 'doculex_test' })).toMatch(/not a valid URL/);
  });
});
