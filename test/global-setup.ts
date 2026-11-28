import { dbTestEnvError } from './db-env';

// Runs once in the main process, before any suite: one clear message instead of every DB suite failing on its inserts.
export default function setup(): void {
  const error = dbTestEnvError(process.env);
  if (error) throw new Error(error);
}
