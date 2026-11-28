// Guards the Postgres suites (RUN_DB_TESTS): they insert and delete fixtures, so they need their own database.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** host:port/dbname, so two spellings of one database compare equal ("localhost" vs "127.0.0.1", default port). */
function databaseKey(url: string): string {
  const u = new URL(url);
  const host = LOCAL_HOSTS.has(u.hostname) ? 'localhost' : u.hostname.toLowerCase();
  return `${host}:${u.port || '5432'}${u.pathname}`;
}

/** Why the DB tests must not run with this environment, or null when they may (or aren't asked for). */
export function dbTestEnvError(env: NodeJS.ProcessEnv): string | null {
  if (!env.RUN_DB_TESTS) return null;

  const testUrl = env.TEST_DATABASE_URL;
  if (!testUrl) {
    return 'RUN_DB_TESTS is set but TEST_DATABASE_URL is not. Point TEST_DATABASE_URL at a separate, migrated database ' +
      '(e.g. postgres://doculex:doculex@localhost:5433/doculex_test), or unset RUN_DB_TESTS.';
  }
  if (!URL.canParse(testUrl)) return 'TEST_DATABASE_URL is not a valid URL.';

  const devUrl = env.DATABASE_URL;
  if (devUrl && URL.canParse(devUrl) && databaseKey(devUrl) === databaseKey(testUrl)) {
    return 'TEST_DATABASE_URL is the same database as DATABASE_URL. The DB tests insert and delete rows: ' +
      'use a separate database, never the dev one.';
  }
  return null;
}
