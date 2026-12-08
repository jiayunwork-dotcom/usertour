/**
 * Regression tests for the SDK source-map publication policy.
 *
 * Run with: pnpm --filter @usertour/sdk run test:sourcemaps
 * (or: node --test scripts/sourcemap-audit.test.mjs)
 *
 * The suite builds a small fake monorepo under os.tmpdir() so it can exercise
 * the exact scenarios the release smoke gate must survive: private package
 * sources embedded in external/inline maps, an SDK entry whose content was
 * swapped for private body, a missing map reference, an unparseable map, the
 * 32 MiB ceiling, and moving private package source directories away while the
 * sanitized artifacts keep passing. It also audits the real built dist when
 * present.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SOURCE_MAP_LIMIT_BYTES,
  DEFAULT_REPO_ROOT,
  auditDist,
  classifySource,
  decodeSourceMapMappings,
  discoverPackages,
  extractSourceMappingUrl,
  formatFindings,
  stripPrivateSourcesContent,
} from './sourcemap-lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SANITIZER = join(HERE, 'sanitize-sourcemaps.mjs');

const PRIVATE_SECRET =
  'export const PRIVATE_PACKAGE_BODY_MARKER = "super-secret-private-source";\n';
const SDK_SOURCE = 'export const SDK_SOURCE_BODY = "sdk-source-that-must-match";\n';
const PUBLIC_SOURCE = 'export const PUBLIC_PACKAGE_SOURCE = "public-package";\n';

const tempRoots = [];

function makeFixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'usertour-map-test-'));
  tempRoots.push(root);

  // Workspace packages: one private, one public (and a nested radix-style one).
  mkdirSync(join(root, 'packages', 'private-one', 'src'), { recursive: true });
  writeFileSync(
    join(root, 'packages', 'private-one', 'package.json'),
    JSON.stringify({ name: '@fixture/private-one', version: '1.0.0', private: true }, null, 2),
  );
  writeFileSync(join(root, 'packages', 'private-one', 'src', 'secret.ts'), PRIVATE_SECRET);

  mkdirSync(join(root, 'packages', 'public-one', 'src'), { recursive: true });
  writeFileSync(
    join(root, 'packages', 'public-one', 'package.json'),
    JSON.stringify({ name: '@fixture/public-one', version: '1.0.0' }, null, 2),
  );
  writeFileSync(join(root, 'packages', 'public-one', 'src', 'open.ts'), PUBLIC_SOURCE);

  mkdirSync(join(root, 'packages', 'radix', 'ctx', 'src'), { recursive: true });
  writeFileSync(
    join(root, 'packages', 'radix', 'ctx', 'package.json'),
    JSON.stringify({ name: '@fixture/react-ctx' }, null, 2),
  );
  writeFileSync(join(root, 'packages', 'radix', 'ctx', 'src', 'index.ts'), PUBLIC_SOURCE);

  // SDK app + published dist layout mirroring apps/sdk/dist/<version>/<format>.
  const sdkSrc = join(root, 'apps', 'sdk', 'src');
  mkdirSync(sdkSrc, { recursive: true });
  writeFileSync(join(sdkSrc, 'index.ts'), SDK_SOURCE);

  const esDir = join(root, 'apps', 'sdk', 'dist', '1.2.3', 'es2020');
  mkdirSync(esDir, { recursive: true });

  return { root, esDir };
}

/** Relative source entries exactly like Rollup/Vite emit them. */
function fixtureMap(overrides = {}) {
  return {
    version: 3,
    sources: [
      '../../../src/index.ts',
      '../../../../../packages/private-one/src/secret.ts',
      '../../../../../packages/public-one/src/open.ts',
      '../../../../../packages/radix/ctx/src/index.ts',
    ],
    sourcesContent: [SDK_SOURCE, PRIVATE_SECRET, PUBLIC_SOURCE, PUBLIC_SOURCE],
    // Four zero deltas on generated line 0 -> one segment at (0,0) -> source 0 (0,0).
    mappings: 'AAAA',
    ...overrides,
  };
}

function writeBundle(dir, { jsName = 'usertour.js', mapName = 'usertour.js.map', map, url } = {}) {
  const mapPath = join(dir, mapName);
  if (map !== undefined) writeFileSync(mapPath, JSON.stringify(map));
  const reference = url ?? (mapName ? `${mapName}` : null);
  const jsPath = join(dir, jsName);
  writeFileSync(
    jsPath,
    `/* bundle */\nconst boot = true;\n${reference ? `//# sourceMappingURL=${reference}\n` : ''}`,
  );
  return { jsPath, mapPath };
}

function auditFixture(root, distDir = join(root, 'apps', 'sdk', 'dist', '1.2.3')) {
  const manifests = discoverPackages(root);
  return auditDist(distDir, { repoRoot: root, manifests });
}

function codes(result) {
  return result.findings.map((f) => f.code);
}

function runSanitizer(distRoot, repoRoot) {
  return execFileSync(process.execPath, [SANITIZER, distRoot, repoRoot], { encoding: 'utf8' });
}

after(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

test('classifySource assigns ownership by nearest package.json, including nested radix packages', () => {
  const manifests = discoverPackages(DEFAULT_REPO_ROOT);
  const mapDir = '/workspace/apps/sdk/dist/0.8.11/es2020';

  assert.equal(
    classifySource('../../../../../packages/widget/src/index.ts', mapDir, manifests).kind,
    'private-package',
  );
  assert.equal(
    classifySource('../../../../../packages/types/dist/index.mjs', mapDir, manifests).package.name,
    '@usertour/types',
  );
  const radix = classifySource(
    '../../../../../packages/radix/context/src/index.ts',
    mapDir,
    manifests,
  );
  assert.equal(radix.kind, 'public-package');
  assert.equal(radix.package.name, '@usertour/react-context');

  assert.equal(classifySource('../../../src/usertour.ts', mapDir, manifests).kind, 'sdk');
  assert.equal(
    classifySource(
      '../../../../../node_modules/.pnpm/react@18.2.0/node_modules/react/index.js',
      mapDir,
      manifests,
    ).kind,
    'other',
  );
  // Unusual source URL forms still classify by the packages/<pkg> path suffix.
  assert.equal(
    classifySource('packages/widget/src/index.ts', '/some/other/map/dir', manifests).kind,
    'private-package',
  );
  assert.equal(
    classifySource('webpack:///packages/icons/src/icon.tsx', mapDir, manifests).kind,
    'private-package',
  );
  assert.equal(
    classifySource('packages/radix/context/src/index.ts', mapDir, manifests).package.name,
    '@usertour/react-context',
  );
});

test('VLQ decoder reads source index/line/column deltas', () => {
  const segments = decodeSourceMapMappings('AAAA');
  assert.equal(segments.length, 1);
  assert.deepEqual(
    [
      segments[0].generatedLine,
      segments[0].generatedColumn,
      segments[0].source,
      segments[0].sourceLine,
      segments[0].sourceColumn,
    ],
    [0, 0, 0, 0, 0],
  );
});

test('audit fails when a map embeds a private package source', () => {
  const { root, esDir } = makeFixtureRepo();
  writeBundle(esDir, { map: fixtureMap() });

  const result = auditFixture(root);
  const privateFindings = result.findings.filter((f) => f.code === 'private-source-in-map');
  assert.equal(privateFindings.length, 1);
  assert.match(privateFindings[0].message, /private-one/);
  assert.match(privateFindings[0].message, /usertour\.js\.map/);
  // The report must name the offending file but never contain the source body.
  const report = formatFindings(result.findings).join('\n');
  assert.match(report, /usertour\.js\.map/);
  assert.ok(!report.includes(PRIVATE_SECRET.trim()), 'audit output leaked private source text');
});

test('build sanitizer strips private content and the audit then passes', () => {
  const { root, esDir } = makeFixtureRepo();
  const { mapPath } = writeBundle(esDir, { map: fixtureMap() });

  const distRoot = join(root, 'apps', 'sdk', 'dist', '1.2.3');
  const output = runSanitizer(distRoot, root);
  assert.match(output, /sanitize-sourcemaps OK/);
  assert.match(output, /private-one/);

  const sanitized = JSON.parse(readFileSync(mapPath, 'utf8'));
  assert.equal(sanitized.sourcesContent[1], null, 'private slot must be nulled, not spliced');
  assert.equal(sanitized.sourcesContent[0], SDK_SOURCE, 'SDK content must be preserved');
  assert.equal(sanitized.sources.length, 4, 'sources indices must stay aligned');
  assert.equal(sanitized.mappings, 'AAAA', 'mappings must be untouched');

  const result = auditFixture(root, distRoot);
  assert.deepEqual(codes(result), [], formatFindings(result.findings).join('\n'));
});

test('stripping is idempotent and reusable via the library API', () => {
  const { root } = makeFixtureRepo();
  const manifests = discoverPackages(root);
  const map = fixtureMap();
  const first = stripPrivateSourcesContent(map, {
    mapDir: join(root, 'apps', 'sdk', 'dist', '1.2.3', 'es2020'),
    manifests,
    repoRoot: root,
  });
  assert.equal(first.length, 1);
  assert.equal(map.sourcesContent[1], null);
  const second = stripPrivateSourcesContent(map, {
    mapDir: join(root, 'apps', 'sdk', 'dist', '1.2.3', 'es2020'),
    manifests,
    repoRoot: root,
  });
  assert.equal(second.length, 0);
});

test('private body placed into an SDK-owned entry is reported on that map', () => {
  const { root, esDir } = makeFixtureRepo();
  writeBundle(esDir, { map: fixtureMap() });
  runSanitizer(join(root, 'apps', 'sdk', 'dist', '1.2.3'), root);

  // Tamper: keep the SDK entry name and mapping positions, replace only its
  // embedded content with the private package body.
  const mapPath = join(esDir, 'usertour.js.map');
  const tampered = JSON.parse(readFileSync(mapPath, 'utf8'));
  tampered.sourcesContent[0] = PRIVATE_SECRET;
  writeFileSync(mapPath, JSON.stringify(tampered));

  const result = auditFixture(root);
  const tamperFindings = result.findings.filter((f) => f.code === 'sdk-source-tampered');
  assert.equal(tamperFindings.length, 1);
  assert.match(tamperFindings[0].message, /usertour\.js\.map/);
  assert.match(tamperFindings[0].message, /index\.ts/);
  const report = formatFindings(result.findings).join('\n');
  assert.ok(!report.includes(PRIVATE_SECRET.trim()), 'audit output leaked the injected body');
});

test('missing referenced map and unparseable map are hard failures naming files', () => {
  const { root, esDir } = makeFixtureRepo();

  // Script references a map that was never written.
  writeBundle(esDir, { map: undefined, mapName: 'gone.js.map' });
  const missing = auditFixture(root);
  assert.ok(codes(missing).includes('map-file-missing'));
  assert.match(
    missing.findings.find((f) => f.code === 'map-file-missing').message,
    /gone\.js\.map/,
  );
  assert.match(missing.findings.find((f) => f.code === 'map-file-missing').message, /usertour\.js/);

  // A second format dir with a corrupt map.
  const legacyDir = join(root, 'apps', 'sdk', 'dist', '1.2.3', 'legacy');
  mkdirSync(legacyDir, { recursive: true });
  writeBundle(legacyDir, { mapName: 'usertour.js.map' });
  writeFileSync(join(legacyDir, 'usertour.js.map'), '{this is not json');
  const corrupt = auditFixture(root);
  assert.ok(codes(corrupt).includes('map-unparseable'));
  assert.match(
    corrupt.findings.find((f) => f.code === 'map-unparseable').message,
    /legacy\/usertour\.js\.map/,
  );
});

test('a map reaching 32 MiB is rejected and named', () => {
  const { root, esDir } = makeFixtureRepo();
  const { mapPath } = writeBundle(esDir, { map: fixtureMap() });
  // Sparse truncation: reports the size without allocating 32 MiB of blocks.
  truncateSync(mapPath, SOURCE_MAP_LIMIT_BYTES);

  const result = auditFixture(root);
  const tooLarge = result.findings.find((f) => f.code === 'map-too-large');
  assert.ok(tooLarge, 'expected map-too-large finding');
  assert.match(tooLarge.message, /32 MiB/);
  assert.match(tooLarge.file, /usertour\.js\.map/);
});

test('an original source file reaching 32 MiB is rejected and named', () => {
  const { root, esDir } = makeFixtureRepo();
  writeBundle(esDir, { map: fixtureMap() });
  // Replace the SDK source on disk with a sparse 32 MiB+ file; the map still
  // carries the small embedded copy, so the size gate must fire on the file.
  truncateSync(join(root, 'apps', 'sdk', 'src', 'index.ts'), SOURCE_MAP_LIMIT_BYTES + 1);

  const result = auditFixture(root);
  const tooLarge = result.findings.find((f) => f.code === 'source-too-large');
  assert.ok(tooLarge, `expected source-too-large finding, got: ${codes(result).join(',')}`);
  assert.match(tooLarge.message, /32 MiB/);
  assert.match(tooLarge.sourceFile, /apps\/sdk\/src\/index\.ts/);
  assert.match(tooLarge.mapFile, /usertour\.js\.map/);
});

test('moving private package source directories away still passes sanitized artifacts', () => {
  const { root, esDir } = makeFixtureRepo();
  writeBundle(esDir, { map: fixtureMap() });
  runSanitizer(join(root, 'apps', 'sdk', 'dist', '1.2.3'), root);

  // Release verification scenario: keep apps/sdk/src and every package.json
  // manifest, move only the private packages' source trees away.
  renameSync(
    join(root, 'packages', 'private-one', 'src'),
    join(root, 'packages', 'private-one', 'src.moved'),
  );
  assert.ok(!existsSync(join(root, 'packages', 'private-one', 'src', 'secret.ts')));

  const result = auditFixture(root);
  assert.deepEqual(codes(result), [], formatFindings(result.findings).join('\n'));
});

test('inline data-URI maps obey the same private-source rule and can be sanitized', () => {
  const { root } = makeFixtureRepo();
  const inlineDir = join(root, 'apps', 'sdk', 'dist', '1.2.3', 'legacy');
  mkdirSync(inlineDir, { recursive: true });
  const inlineMap = fixtureMap();
  const dataUrl = `data:application/json;base64,${Buffer.from(JSON.stringify(inlineMap)).toString('base64')}`;
  const jsPath = join(inlineDir, 'usertour.js');
  writeFileSync(jsPath, `/*! iife */\n//# sourceMappingURL=${dataUrl}\n`);

  const before = auditFixture(root);
  assert.ok(codes(before).includes('private-source-in-map'));
  assert.match(
    before.findings.find((f) => f.code === 'private-source-in-map').message,
    /inline source map/,
  );

  const output = runSanitizer(join(root, 'apps', 'sdk', 'dist', '1.2.3'), root);
  assert.match(output, /inline map/);

  const after = auditFixture(root);
  assert.deepEqual(codes(after), [], formatFindings(after.findings).join('\n'));
  const rewritten = readFileSync(jsPath, 'utf8');
  const url = extractSourceMappingUrl(rewritten);
  assert.ok(url.startsWith('data:application/json;base64,'));
  const decoded = JSON.parse(Buffer.from(url.split(',')[1], 'base64').toString('utf8'));
  assert.equal(decoded.sourcesContent[1], null);
});

test(
  'the real built SDK dist passes the audit when artifacts exist',
  { skip: !existsSync(join(HERE, '../dist')) },
  () => {
    const pkg = JSON.parse(readFileSync(join(HERE, '../package.json'), 'utf8'));
    const distRoot = join(HERE, `../dist/${pkg.version}`);
    const result = auditDist(distRoot);
    assert.deepEqual(codes(result), [], formatFindings(result.findings).join('\n'));
  },
);
