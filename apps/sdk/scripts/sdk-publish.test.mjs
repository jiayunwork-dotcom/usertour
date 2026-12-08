/**
 * Regression tests for the SDK `/sdk/` publication contract.
 *
 * Run with: pnpm --filter @usertour/sdk run test:publish
 * (or: node --test scripts/sdk-publish.test.mjs)
 *
 * The suite builds a small fake monorepo under os.tmpdir() and exercises the
 * exact release scenarios the smoke `[publish]` gate enforces against the
 * tree the Dockerfile serves at /sdk/:
 *
 *  - assemblePublish mirrors the current version's es2020 + legacy trees to
 *    both the versioned (<version>/<format>) and unversioned (<format>)
 *    address sets, byte-identical, and never copies dist/stats.html or old
 *    version directories;
 *  - the sanitizer + assembly + audit chain is green on a hermetic build;
 *  - stats.html inside the publish scope, a stale version directory, a
 *    missing entry map, and byte/missing mirror pairs are hard findings that
 *    name the relevant publish paths and never print report/source contents;
 *  - rebuilding one format refreshes its two mirrors while the other format's
 *    bytes stay untouched; a format with no current build is removed from
 *    both address sets;
 *  - the Dockerfile copies only apps/sdk/dist-publish into html/sdk;
 *  - when the real built publish tree exists, auditPublishTree and a full
 *    `pnpm smoke` run pass (the same command the release verification runs).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SDK_APP_DIR,
  SDK_FORMATS,
  PUBLISH_DIR_NAME,
  assemblePublish,
  auditPublishTree,
  readSdkVersion,
} from './sdk-publish-lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const PREPARE_CLI = join(HERE, 'prepare-sdk-publish.mjs');
const SANITIZER = join(HERE, 'sanitize-sourcemaps.mjs');
const SMOKE = join(HERE, 'smoke-bundle.mjs');

const PRIVATE_SECRET =
  'export const PRIVATE_PACKAGE_BODY_MARKER = "super-secret-private-source";\n';
const SDK_SOURCE = 'export const SDK_SOURCE_BODY = "sdk-source-that-must-match";\n';
const REPORT_SECRET = 'ABSOLUTE_CHECKOUT_MARKER /tmp/should-never-be-printed\n';

const tempRoots = [];

after(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

/** Minimal valid v3 map with one segment at (0,0) -> source 0 (0,0). */
function fixtureMap(overrides = {}) {
  return {
    version: 3,
    sources: ['../../../src/index.ts', '../../../../../packages/private-one/src/secret.ts'],
    sourcesContent: [SDK_SOURCE, PRIVATE_SECRET],
    mappings: 'AAAA',
    ...overrides,
  };
}

/**
 * Create a fixture SDK app + current-version dist with both formats. Each
 * format gets an entry script/map plus a hashed chunk pair, mirroring the
 * real chunked build. `withReport` plants dist/stats.html exactly where
 * rollup-plugin-visualizer writes it.
 */
function makeFixtureRepo({ version = '1.2.3', withReport = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'usertour-publish-test-'));
  tempRoots.push(root);

  mkdirSync(join(root, 'packages', 'private-one', 'src'), { recursive: true });
  writeFileSync(
    join(root, 'packages', 'private-one', 'package.json'),
    JSON.stringify({ name: '@fixture/private-one', version: '1.0.0', private: true }, null, 2),
  );
  writeFileSync(join(root, 'packages', 'private-one', 'src', 'secret.ts'), PRIVATE_SECRET);

  const sdkApp = join(root, 'apps', 'sdk');
  mkdirSync(join(sdkApp, 'src'), { recursive: true });
  writeFileSync(join(sdkApp, 'package.json'), JSON.stringify({ name: '@usertour/sdk', version }));
  writeFileSync(join(sdkApp, 'src', 'index.ts'), SDK_SOURCE);
  // The hashed icons chunk map points at an SDK source that must exist on disk.
  writeFileSync(join(sdkApp, 'src', 'icons.ts'), SDK_SOURCE);

  const distVersion = join(sdkApp, 'dist', version);
  const esDir = join(distVersion, 'es2020');
  const legacyDir = join(distVersion, 'legacy');
  mkdirSync(esDir, { recursive: true });
  mkdirSync(legacyDir, { recursive: true });

  // ES entry + a hashed icons chunk (the manualChunks vendor-icons split).
  writeBundlePair(esDir, 'usertour.js', 'usertour.js.map', fixtureMap());
  writeBundlePair(
    esDir,
    'vendor-icons-a1b2c3.js',
    'vendor-icons-a1b2c3.js.map',
    fixtureMap({ sources: ['../../../src/icons.ts'], sourcesContent: [SDK_SOURCE] }),
  );
  mkdirSync(join(esDir, 'css'), { recursive: true });
  writeFileSync(join(esDir, 'css', 'index.css'), ':root{--x:1}\n');
  writeFileSync(join(esDir, 'css', 'usertour.css'), '.usertour{display:none}\n');

  // Legacy is one pinned entry name (+ its map); it may also carry chunks.
  writeBundlePair(legacyDir, 'usertour.iife.js', 'usertour.iife.js.map', fixtureMap());

  if (withReport) {
    writeFileSync(
      join(sdkApp, 'dist', 'stats.html'),
      `<!doctype html><html><body>${REPORT_SECRET}</body></html>`,
    );
  }

  return {
    root,
    sdkApp,
    version,
    distVersion,
    esDir,
    legacyDir,
    publishRoot: join(sdkApp, PUBLISH_DIR_NAME),
  };
}

function writeBundlePair(dir, jsName, mapName, map) {
  writeFileSync(join(dir, mapName), JSON.stringify(map));
  writeFileSync(
    join(dir, jsName),
    `/* ${jsName} bundle */\nconst boot = true;\n//# sourceMappingURL=${mapName}\n`,
  );
}

function auditFixture(ctx, options = {}) {
  return auditPublishTree(ctx.publishRoot, {
    version: ctx.version,
    repoRoot: ctx.root,
    checkoutRoots: [ctx.root],
    ...options,
  });
}

function codes(result) {
  return result.findings.map((f) => f.code);
}

function runPrepare(sdkAppDir) {
  return execFileSync(process.execPath, [PREPARE_CLI, sdkAppDir], { encoding: 'utf8' });
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

test('readSdkVersion reads the app manifest', () => {
  assert.equal(
    readSdkVersion(SDK_APP_DIR),
    JSON.parse(readFileSync(join(SDK_APP_DIR, 'package.json'), 'utf8')).version,
  );
});

test('assembly mirrors both formats to versioned and unversioned trees and excludes the report', () => {
  const ctx = makeFixtureRepo();
  const result = assemblePublish({ sdkAppDir: ctx.sdkApp });

  assert.equal(result.publishRoot, ctx.publishRoot);
  assert.equal(result.formats.map((f) => f.state).join(','), 'published,published');

  // Four address trees exist.
  for (const p of [
    join(ctx.publishRoot, ctx.version, 'es2020'),
    join(ctx.publishRoot, ctx.version, 'legacy'),
    join(ctx.publishRoot, 'es2020'),
    join(ctx.publishRoot, 'legacy'),
  ]) {
    assert.ok(existsSync(p), `expected ${p}`);
  }

  // The local report stays in dist but never enters the publish root.
  assert.ok(existsSync(join(ctx.sdkApp, 'dist', 'stats.html')), 'local stats.html must remain');
  assert.ok(!existsSync(join(ctx.publishRoot, 'stats.html')), 'stats.html must not be published');
  assert.ok(!existsSync(join(ctx.publishRoot, 'dist', 'stats.html')));

  // Every file pair across the two address sets is byte-identical.
  const relFiles = [
    'usertour.js',
    'usertour.js.map',
    'vendor-icons-a1b2c3.js',
    'vendor-icons-a1b2c3.js.map',
    'css/index.css',
    'css/usertour.css',
  ];
  for (const rel of relFiles) {
    const a = join(ctx.publishRoot, ctx.version, 'es2020', rel);
    const b = join(ctx.publishRoot, 'es2020', rel);
    assert.ok(existsSync(a), `versioned ${rel}`);
    assert.ok(existsSync(b), `unversioned ${rel}`);
    assert.ok(readFileSync(a).equals(readFileSync(b)), `bytes differ for ${rel}`);
  }
  const legacyEntryV = join(ctx.publishRoot, ctx.version, 'legacy', 'usertour.iife.js');
  const legacyEntryU = join(ctx.publishRoot, 'legacy', 'usertour.iife.js');
  assert.ok(readFileSync(legacyEntryV).equals(readFileSync(legacyEntryU)));

  // The CLI wrapper reports success and the same layout.
  const cliOutput = runPrepare(ctx.sdkApp);
  assert.match(cliOutput, /prepare-sdk-publish OK/);
  assert.match(cliOutput, /es2020: 6 file\(s\) mirrored/);
  assert.match(cliOutput, /legacy: 2 file\(s\) mirrored/);
});

test('sanitize -> assemble -> audit is green on a hermetic two-format build', () => {
  const ctx = makeFixtureRepo();
  // The fixture maps embed the private package source; the build chain
  // sanitizes dist first, exactly like package.json's build scripts.
  const sanitizeOutput = execFileSync(process.execPath, [SANITIZER, ctx.distVersion, ctx.root], {
    encoding: 'utf8',
  });
  assert.match(sanitizeOutput, /sanitize-sourcemaps OK/);

  assemblePublish({ sdkAppDir: ctx.sdkApp });
  const result = auditFixture(ctx);
  assert.deepEqual(
    codes(result),
    [],
    result.findings.map((f) => `[${f.code}] ${f.message}`).join('\n'),
  );
  assert.equal(result.formats.length, SDK_FORMATS.length);
  assert.ok(result.mirrorPairs >= 8, `expected mirrored pairs, got ${result.mirrorPairs}`);
});

test('stats.html inside the publish scope is a hard finding naming the publish path', () => {
  const ctx = makeFixtureRepo();
  assemblePublish({ sdkAppDir: ctx.sdkApp });

  // Simulate the OLD Docker copy scope: the report landed at the /sdk root
  // and, like rollup-plugin-visualizer output on the build machine, embeds
  // the checkout's absolute path.
  const rogueReport = join(ctx.publishRoot, 'stats.html');
  const checkoutPath = join(ctx.root, 'apps', 'sdk', 'src', 'usertour.ts');
  writeFileSync(rogueReport, `<html>${REPORT_SECRET}checkout=${checkoutPath}</html>`);

  const result = auditFixture(ctx);
  const reportFindings = result.findings.filter((f) => f.code === 'publish-report-forbidden');
  assert.equal(reportFindings.length, 1);
  assert.match(reportFindings[0].message, /stats\.html/);
  assert.match(reportFindings[0].message, new RegExp(escapeRegExp(rogueReport)));

  const pathFindings = result.findings.filter((f) => f.code === 'publish-absolute-path');
  assert.ok(pathFindings.length >= 1, 'report absolute path should also be flagged');
  assert.match(pathFindings[0].message, /ABSOLUTE_CHECKOUT|checkout absolute path/);

  // Output must name paths but never leak the report body/marker.
  const rendered = result.findings.map((f) => f.message).join('\n');
  assert.ok(!rendered.includes('ABSOLUTE_CHECKOUT_MARKER'), 'gate printed report contents');
  assert.ok(!rendered.includes('super-secret-private-source'), 'gate printed source');
});

test('a stale non-current version directory in the publish root is rejected', () => {
  const ctx = makeFixtureRepo({ version: '1.2.3' });
  assemblePublish({ sdkAppDir: ctx.sdkApp });

  const staleDir = join(ctx.publishRoot, '0.9.0', 'es2020');
  mkdirSync(staleDir, { recursive: true });
  writeFileSync(join(staleDir, 'usertour.js'), '/* old */\n');

  const result = auditFixture(ctx);
  const stale = result.findings.find((f) => f.code === 'publish-stale-version');
  assert.ok(stale, 'expected publish-stale-version finding');
  assert.match(stale.message, /0\.9\.0/);
  assert.match(stale.message, /1\.2\.3/);
  assert.match(stale.message, new RegExp(escapeRegExp(join(ctx.publishRoot, '0.9.0'))));
});

test('byte differences and missing mirror files name both publish paths', () => {
  const ctx = makeFixtureRepo();
  assemblePublish({ sdkAppDir: ctx.sdkApp });

  // Tamper only the unversioned ES entry: the two addresses now disagree.
  const unvEntry = join(ctx.publishRoot, 'es2020', 'usertour.js');
  writeFileSync(unvEntry, `${readFileSync(unvEntry, 'utf8')}\n/* rebuilt differently */\n`);

  let result = auditFixture(ctx);
  const diff = result.findings.find((f) => f.code === 'publish-mirror-bytes-differ');
  assert.ok(diff, `expected byte-diff finding, got ${codes(result).join(',')}`);
  assert.match(diff.message, /usertour\.js/);
  assert.match(
    diff.message,
    new RegExp(escapeRegExp(join(ctx.publishRoot, 'es2020', 'usertour.js'))),
  );
  assert.match(
    diff.message,
    new RegExp(escapeRegExp(join(ctx.publishRoot, '1.2.3', 'es2020', 'usertour.js'))),
  );

  // Remove one mirrored chunk from the unversioned set only.
  rmSync(join(ctx.publishRoot, 'es2020', 'vendor-icons-a1b2c3.js'));
  result = auditFixture(ctx);
  const missing = result.findings.find((f) => f.code === 'publish-mirror-file-missing');
  assert.ok(missing, `expected mirror-missing finding, got ${codes(result).join(',')}`);
  assert.match(missing.message, /vendor-icons-a1b2c3\.js/);
  assert.match(missing.message, /\/sdk\/es2020\//);
  assert.match(missing.message, /\/sdk\/1\.2\.3\/es2020\//);
});

test('an entry whose referenced map is missing is reported on the publish tree', () => {
  const ctx = makeFixtureRepo({ withReport: false });
  assemblePublish({ sdkAppDir: ctx.sdkApp });

  // Replace BOTH copies of the legacy entry with one referencing a map that
  // does not exist (keeps mirror parity so the map gate is the only failure).
  for (const tree of [
    join(ctx.publishRoot, 'legacy'),
    join(ctx.publishRoot, ctx.version, 'legacy'),
  ]) {
    writeFileSync(
      join(tree, 'usertour.iife.js'),
      '/* legacy entry */\n//# sourceMappingURL=gone.js.map\n',
    );
    rmSync(join(tree, 'usertour.iife.js.map'), { force: true });
  }

  const result = auditFixture(ctx);
  const missingMaps = result.findings.filter((f) => f.code === 'map-file-missing');
  assert.ok(
    missingMaps.length >= 2,
    `expected missing-map findings for both mirrors, got ${codes(result).join(',')}`,
  );
  for (const findingItem of missingMaps) {
    assert.match(findingItem.message, /gone\.js\.map/);
    assert.match(findingItem.message, /usertour\.iife\.js/);
  }
});

test('absolute checkout paths in delivered artifacts are rejected with the file path', () => {
  const ctx = makeFixtureRepo();
  assemblePublish({ sdkAppDir: ctx.sdkApp });
  const leak = join(ctx.publishRoot, 'es2020', 'vendor-icons-a1b2c3.js');
  writeFileSync(
    leak,
    `${readFileSync(leak, 'utf8')}\nconst BUILD_DIR = ${JSON.stringify(join(ctx.root, 'apps', 'sdk'))};\n`,
  );
  // Keep the versioned mirror identical so only the path scan fires.
  writeFileSync(
    join(ctx.publishRoot, ctx.version, 'es2020', 'vendor-icons-a1b2c3.js'),
    readFileSync(leak),
  );

  const result = auditFixture(ctx);
  const pathFinding = result.findings.find((f) => f.code === 'publish-absolute-path');
  assert.ok(pathFinding, `expected absolute-path finding, got ${codes(result).join(',')}`);
  assert.match(pathFinding.message, /vendor-icons-a1b2c3\.js/);
  assert.match(pathFinding.checkoutRoot, new RegExp(escapeRegExp(ctx.root)));
});

test('rebuilding one format refreshes both its mirrors and leaves the other format bytes', () => {
  const ctx = makeFixtureRepo();
  assemblePublish({ sdkAppDir: ctx.sdkApp });

  const legacyUnv = join(ctx.publishRoot, 'legacy', 'usertour.iife.js');
  const legacyVer = join(ctx.publishRoot, ctx.version, 'legacy', 'usertour.iife.js');
  const legacyHashBefore = sha256(legacyUnv);
  assert.equal(sha256(legacyVer), legacyHashBefore);

  // Simulate an es2020-only rebuild with new content hashes: old chunk gone,
  // new chunk present, entry bytes changed. The legacy dist tree is untouched.
  rmSync(join(ctx.esDir, 'vendor-icons-a1b2c3.js'));
  rmSync(join(ctx.esDir, 'vendor-icons-a1b2c3.js.map'));
  writeBundlePair(
    ctx.esDir,
    'vendor-icons-b2d3e4.js',
    'vendor-icons-b2d3e4.js.map',
    fixtureMap({ sources: ['../../../src/icons.ts'], sourcesContent: [SDK_SOURCE] }),
  );
  writeFileSync(
    join(ctx.esDir, 'usertour.js'),
    '/* usertour.js bundle REBUILT */\nconst boot = 2;\n//# sourceMappingURL=usertour.js.map\n',
  );
  writeFileSync(join(ctx.esDir, 'usertour.js.map'), JSON.stringify(fixtureMap()));

  assemblePublish({ sdkAppDir: ctx.sdkApp });

  for (const tree of [
    join(ctx.publishRoot, 'es2020'),
    join(ctx.publishRoot, ctx.version, 'es2020'),
  ]) {
    assert.ok(existsSync(join(tree, 'vendor-icons-b2d3e4.js')), 'new chunk delivered');
    assert.ok(!existsSync(join(tree, 'vendor-icons-a1b2c3.js')), 'old hashed chunk removed');
    assert.match(readFileSync(join(tree, 'usertour.js'), 'utf8'), /REBUILT/);
  }
  assert.ok(
    readFileSync(join(ctx.publishRoot, 'es2020', 'usertour.js')).equals(
      readFileSync(join(ctx.publishRoot, ctx.version, 'es2020', 'usertour.js')),
    ),
  );
  // The other format's files keep their exact bytes and name.
  assert.equal(sha256(legacyUnv), legacyHashBefore);
  assert.equal(sha256(legacyVer), legacyHashBefore);
  assert.ok(existsSync(join(ctx.publishRoot, 'legacy', 'usertour.iife.js')));
});

test('a format with no current build is removed from both address sets, even after a prior assembly', () => {
  const ctx = makeFixtureRepo();
  assemblePublish({ sdkAppDir: ctx.sdkApp });
  assert.ok(existsSync(join(ctx.publishRoot, 'legacy')));

  // Simulate a checkout where only es2020 current artifacts exist.
  rmSync(ctx.legacyDir, { recursive: true, force: true });
  const result = assemblePublish({ sdkAppDir: ctx.sdkApp });
  const legacyAction = result.formats.find((f) => f.format === 'legacy');
  assert.equal(legacyAction.state, 'absent');

  assert.ok(!existsSync(join(ctx.publishRoot, 'legacy')), 'unversioned legacy tree removed');
  assert.ok(
    !existsSync(join(ctx.publishRoot, ctx.version, 'legacy')),
    'versioned legacy tree removed',
  );
  // es2020 still delivered at both addresses.
  assert.ok(existsSync(join(ctx.publishRoot, 'es2020', 'usertour.js')));
  assert.ok(existsSync(join(ctx.publishRoot, ctx.version, 'es2020', 'usertour.js')));

  const audit = auditFixture(ctx);
  assert.deepEqual(
    codes(audit).filter((c) => c.startsWith('publish-')),
    [],
    audit.findings.map((f) => `[${f.code}] ${f.message}`).join('\n'),
  );
});

test('assembly cleans a stale report and old version left in the staging root', () => {
  const ctx = makeFixtureRepo();
  mkdirSync(ctx.publishRoot, { recursive: true });
  writeFileSync(join(ctx.publishRoot, 'stats.html'), 'stale report');
  mkdirSync(join(ctx.publishRoot, '0.0.1', 'es2020'), { recursive: true });
  writeFileSync(join(ctx.publishRoot, '0.0.1', 'es2020', 'usertour.js'), 'old');

  assemblePublish({ sdkAppDir: ctx.sdkApp });

  assert.ok(!existsSync(join(ctx.publishRoot, 'stats.html')));
  assert.ok(!existsSync(join(ctx.publishRoot, '0.0.1')));
  assert.ok(existsSync(join(ctx.publishRoot, ctx.version, 'es2020', 'usertour.js')));
});

test('audit fails clearly when the publish root has never been assembled', () => {
  const root = mkdtempSync(join(tmpdir(), 'usertour-publish-missing-'));
  tempRoots.push(root);
  const missing = join(root, PUBLISH_DIR_NAME);
  const result = auditPublishTree(missing, {
    version: '1.0.0',
    repoRoot: root,
    checkoutRoots: [root],
  });
  assert.ok(codes(result).includes('publish-root-missing'));
  assert.match(result.findings[0].message, new RegExp(escapeRegExp(missing)));
});

test('Dockerfile copies only the assembled dist-publish root into the SDK web root', () => {
  const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
  const copyDirectives = dockerfile
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('COPY'));

  assert.ok(
    copyDirectives.some(
      (line) => line === 'COPY --from=builder /app/apps/sdk/dist-publish /usr/share/nginx/html/sdk',
    ),
    `expected a COPY of apps/sdk/dist-publish into html/sdk; directives: ${copyDirectives.join(' | ')}`,
  );
  assert.ok(
    !copyDirectives.some(
      (line) => line.includes('/app/apps/sdk/dist ') && line.endsWith('/usr/share/nginx/html/sdk'),
    ),
    'Dockerfile must no longer copy apps/sdk/dist wholesale into the SDK web root',
  );
  assert.ok(
    !dockerfile.includes('/sdk-dist'),
    'the old /sdk-dist overlay staging must be gone from the Dockerfile',
  );
  assert.ok(
    !/cp -r apps\/sdk\/dist\/\$\{?SDK_VERSION\}?\/\*/.test(dockerfile),
    'Dockerfile must not copy dist/<version>/* into a separate /sdk-dist location anymore',
  );
});

test(
  'the real built publish tree passes auditPublishTree',
  { skip: !existsSync(join(SDK_APP_DIR, PUBLISH_DIR_NAME)) },
  () => {
    const version = readSdkVersion(SDK_APP_DIR);
    const publishRoot = join(SDK_APP_DIR, PUBLISH_DIR_NAME);
    const result = auditPublishTree(publishRoot, { version });
    assert.deepEqual(
      codes(result),
      [],
      result.findings.map((f) => `[${f.code}] ${f.message}`).join('\n'),
    );
  },
);

test(
  'a standalone `pnpm smoke` against the real built publish tree exits 0',
  { skip: !existsSync(join(SDK_APP_DIR, PUBLISH_DIR_NAME, 'es2020', 'usertour.js')) },
  () => {
    const run = spawnSync(process.execPath, [SMOKE], {
      cwd: SDK_APP_DIR,
      encoding: 'utf8',
      timeout: 180_000,
    });
    assert.equal(
      run.status,
      0,
      `smoke exited ${run.status}\n--- stdout ---\n${run.stdout ?? ''}\n--- stderr ---\n${run.stderr ?? ''}`,
    );
    assert.match(run.stdout ?? '', /smoke OK \[publish\]/);
    assert.match(run.stdout ?? '', /smoke OK \[normal\]/);
    assert.match(run.stdout ?? '', /smoke OK \[no-storage\]/);
  },
);

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
