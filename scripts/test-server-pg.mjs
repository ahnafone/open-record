#!/usr/bin/env node
// Runs the Postgres-backed sync tests (apps/server/src/routes/sync.spec.ts, the
// "postgres store" block). The suite runs migrations in TEST_DATABASE_URL and
// deletes the rows of its two fixed test user ids there, so:
//   - it reads TEST_DATABASE_URL, never DATABASE_URL (an exported DATABASE_URL
//     cannot start it, and `nx test server` never runs it);
//   - the database name must match /(test|scratch)/i unless ALLOW_PG_TESTS=1.
import { spawnSync } from 'node:child_process';

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  console.error(
    'test:server:pg needs TEST_DATABASE_URL pointing at a scratch Postgres database.\n' +
      '(DATABASE_URL is ignored on purpose.)',
  );
  process.exit(1);
}

let parsed;
try {
  parsed = new URL(url);
} catch {
  console.error('test:server:pg: TEST_DATABASE_URL is not a valid URL.');
  process.exit(1);
}
const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));

if (!/(test|scratch)/i.test(database) && process.env.ALLOW_PG_TESTS !== '1') {
  console.error(
    `test:server:pg refused: database "${database}" does not look like a scratch database ` +
      '(its name must match /(test|scratch)/i). Set ALLOW_PG_TESTS=1 to override.',
  );
  process.exit(1);
}

console.log(`test:server:pg target: ${parsed.host}/${database}`);
console.log('This runs migrations there and deletes rows of the fixed test accounts.');

const result = spawnSync(
  'npx',
  ['vitest', 'run', '--config', 'apps/server/vitest.config.mts', 'apps/server/src/routes/sync.spec.ts'],
  { stdio: 'inherit', env: process.env, shell: process.platform === 'win32' },
);
process.exit(result.status ?? 1);
