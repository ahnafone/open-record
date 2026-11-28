// Bundles the server with esbuild. Workspace libs (tsconfig path aliases) are
// inlined, npm packages stay external, and the generated package.json records
// exactly which ones the host must resolve at runtime.
import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const outdir = resolve(root, 'dist/apps/server');
const rootPkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

/** Runtime npm packages the server imports. Add new server deps here. */
// qrcode stays external: esbuild cannot bundle its Node entry (dynamic require of "fs").
const runtimeDeps = [
  'fastify',
  '@fastify/cors',
  '@fastify/rate-limit',
  '@fastify/static',
  '@fastify/websocket',
  '@fastify/multipart',
  'bonjour-service',
  'castv2-client',
  'jose',
  'postgres',
  'qrcode',
];

const missing = runtimeDeps.filter((d) => !rootPkg.dependencies?.[d]);
if (missing.length) {
  throw new Error(`Missing in root package.json dependencies: ${missing.join(', ')}`);
}

/** Version of `dep` installed in the workspace node_modules. */
function installedVersion(dep) {
  const pkg = resolve(root, 'node_modules', dep, 'package.json');
  return JSON.parse(readFileSync(pkg, 'utf8')).version;
}

mkdirSync(outdir, { recursive: true });

await build({
  entryPoints: [resolve(here, 'src/main.ts')],
  outfile: resolve(outdir, 'main.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  sourcemap: true,
  tsconfig: resolve(here, 'tsconfig.app.json'),
  external: runtimeDeps.flatMap((d) => [d, `${d}/*`]),
  logLevel: 'info',
});

writeFileSync(
  resolve(outdir, 'package.json'),
  JSON.stringify(
    {
      name: 'open-record-server',
      private: true,
      type: 'module',
      main: 'main.mjs',
      engines: { node: '>=24' },
      // Exact installed versions (not the root ranges) so a staged install
      // (desktop app, container) gets what the workspace was tested with.
      dependencies: Object.fromEntries(
        runtimeDeps.map((d) => [d, installedVersion(d)]),
      ),
      // Same security pins as the workspace (e.g. protobufjs under castv2-client),
      // so the staged lockfile resolves the patched transitive versions. Only plain
      // version overrides are copied; `file:` / nested overrides are workspace-only.
      overrides: Object.fromEntries(
        Object.entries(rootPkg.overrides ?? {}).filter(
          ([, spec]) => typeof spec === 'string' && !spec.startsWith('file:'),
        ),
      ),
    },
    null,
    2,
  ) + '\n',
);
