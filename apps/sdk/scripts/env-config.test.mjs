/**
 * Runtime regression tests for per-init() endpoint configuration.
 *
 * Run with: pnpm --filter @usertour/sdk run test:env
 * (or: node --test --test-force-exit scripts/env-config.test.mjs)
 *
 * The behavioral assertions run the BUILT production es2020 bundle in JSDOM
 * inside a CHILD PROCESS per case (see env-config-runner.mjs): the bundle
 * caches window at module scope like every browser bundle, so process-level
 * isolation is what gives each case a clean registry, a clean DOM and fresh
 * SDK singletons. A final in-process test statically checks that no
 * build-time endpoint machinery (VITE_* names, the dev-only global, local
 * URLs) appears in any shipped JS artifact.
 *
 * The behaviors covered:
 *  1. Loading the SDK alone opens no WebSocket and requests no stylesheet.
 *  2. init() resolves WS_URI / ASSETS_URI from window.USERTOURJS_ENV_VARS,
 *     validates them, and freezes the selection for the round.
 *  3. Unset/empty fields fall back to the page origin (WS_URI) and
 *     <origin>/sdk (ASSETS_URI); path prefixes are preserved.
 *  4. Any invalid field makes init() throw, with zero requests for that round.
 *  5. reset() cancels queued stylesheet work and reconnects; only the next
 *     init() picks up a changed global.
 *
 * --test-force-exit mirrors the runner's own process.exit: with no real
 * server, Socket.IO's engine keeps retry timers on the event loop.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = join(HERE, 'env-config-runner.mjs');
const pkg = JSON.parse(readFileSync(join(HERE, '../package.json'), 'utf8'));
const ES_ENTRY = join(HERE, `../dist/${pkg.version}/es2020/usertour.js`);

const skip = !existsSync(ES_ENTRY)
  ? 'es2020 bundle not built (run pnpm build:sdk first)'
  : undefined;

/** Spawn one isolated scenario; the runner exits 0/1 itself. */
const runScenario = (name, extraArgs) =>
  execFileSync(
    process.execPath,
    [RUNNER, name, ...(extraArgs ? [JSON.stringify(extraArgs)] : [])],
    { encoding: 'utf8', timeout: 60_000 },
  );

const expectOk = (name, extraArgs) => {
  const output = runScenario(name, extraArgs);
  assert.ok(output.includes(`ok - ${name}`), `scenario runner failed:\n${output}`);
};

const cases = [
  ['load-alone-opens-nothing'],
  ['defaults-to-page-origin'],
  ['empty-values-take-defaults'],
  // One isolated process per WS_URI shape so the module-scoped window cache
  // cannot bleed one case's endpoint into the next.
  [
    'ws-uri-scheme-and-path-prefix',
    { wsUri: 'https://server.example.net/tunnel/' },
    'https with path prefix',
  ],
  [
    'ws-uri-scheme-and-path-prefix',
    { wsUri: 'http://server.example.net:8080/root' },
    'http with port and path prefix',
  ],
  [
    'ws-uri-scheme-and-path-prefix',
    { wsUri: 'wss://socket.example.org/realtime' },
    'wss with path prefix',
  ],
  ['ws-uri-scheme-and-path-prefix', { wsUri: 'ws://socket.example.org:9000' }, 'ws with port'],
  ['assets-uri-path-prefix-for-css'],
  ['global-change-mid-session-is-ignored'],
  ['reset-then-init-adopts-new-global'],
  // Every invalid spelling gets its own clean process and must fail before a
  // single connection or stylesheet request is made.
  [
    'invalid-field-throws-with-no-requests',
    { envVars: { WS_URI: '/relative-only' } },
    'relative WS_URI',
  ],
  [
    'invalid-field-throws-with-no-requests',
    { envVars: { WS_URI: 'not-a-url' } },
    'unparseable WS_URI',
  ],
  [
    'invalid-field-throws-with-no-requests',
    { envVars: { WS_URI: 'ftp://server.example.com/' } },
    'wrong WS_URI scheme',
  ],
  [
    'invalid-field-throws-with-no-requests',
    { envVars: { WS_URI: 'https://' } },
    'originless WS_URI',
  ],
  [
    'invalid-field-throws-with-no-requests',
    { envVars: { ASSETS_URI: 'ws://assets.example.com/' } },
    'wrong ASSETS_URI scheme',
  ],
  [
    'invalid-field-throws-with-no-requests',
    { envVars: { ASSETS_URI: 12345 } },
    'non-string ASSETS_URI',
  ],
  [
    'invalid-field-throws-with-no-requests',
    { envVars: { ASSETS_URI: 'relative/sdk' } },
    'relative ASSETS_URI',
  ],
  [
    'invalid-field-throws-with-no-requests',
    { envVars: { WS_URI: '', ASSETS_URI: 'javascript:alert(1)' } },
    'javascript: ASSETS_URI',
  ],
  [
    'same-token-init-with-broken-global-keeps-frozen-round',
    undefined,
    'same-token init ignores a broken global swap until reset',
  ],
  [
    'new-token-init-with-broken-global-throws-with-no-requests',
    undefined,
    'new-token init validates the global and throws without requests',
  ],
  ['identify-after-bare-reset-makes-no-asset-request'],
  ['reset-cancels-queued-round-requests'],
];

for (const [name, extraArgs, label] of cases) {
  test(`env config: ${label ?? name}`, { skip }, () => {
    expectOk(name, extraArgs);
  });
}

test(
  'every shipped JS artifact omits build-time endpoint values and the dev global',
  {
    skip: !existsSync(join(HERE, `../dist/${pkg.version}`)) ? 'dist not built' : undefined,
  },
  () => {
    const distRoot = join(HERE, `../dist/${pkg.version}`);
    const bundles = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (entry.name.endsWith('.js')) bundles.push(p);
      }
    };
    walk(distRoot);
    assert.ok(bundles.length > 0, 'expected at least one built bundle');

    for (const file of bundles) {
      const src = readFileSync(file, 'utf8');
      assert.ok(
        !src.includes('__USERTOUR_DEV_ENV__'),
        `${file} must not contain the dev-only env global name`,
      );
      assert.ok(!src.includes('VITE_WS_URI'), `${file} must not contain VITE_WS_URI`);
      assert.ok(!src.includes('VITE_ASSETS_URI'), `${file} must not contain VITE_ASSETS_URI`);
      assert.ok(
        !/\b(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])\b/.test(src),
        `${file} must not bake in a local endpoint`,
      );
    }
  },
);
