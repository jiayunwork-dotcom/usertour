/**
 * Publication layout contract for the @usertour/sdk `/sdk/` delivery.
 *
 * The Docker image serves one document root at `/sdk/` (nginx `location /sdk/`
 * with `alias /usr/share/nginx/html/sdk/`). Historically the Dockerfile built
 * the SDK twice and then copied BOTH `apps/sdk/dist` wholesale and the
 * contents of `apps/sdk/dist/<version>/` on top of the same root. That copy
 * scope had three release defects:
 *
 *  1. `rollup-plugin-visualizer` writes `dist/stats.html`, a local analysis
 *     report that embeds the build machine's checkout absolute paths
 *     (`/app/apps/sdk/src/...` in the image); copying `dist` published it at
 *     `/sdk/stats.html`.
 *  2. Every `dist/<older-version>/` directory left in the working tree was
 *     published too, so a rebuild on a machine with old builds delivered more
 *     than the current version.
 *  3. The unversioned addresses (`/sdk/es2020/usertour.js`,
 *     `/sdk/legacy/usertour.iife.js`) were a second, manually-copied tree with
 *     no gate proving it stayed byte-identical to the versioned addresses.
 *
 * This module is the single source of truth for the delivery layout. The build
 * write-path (`prepare-sdk-publish.mjs`) *assembles* a clean root
 * `apps/sdk/dist-publish/` from `apps/sdk/dist/<version>/<format>/`; the
 * Dockerfile copies that one directory; and `smoke-bundle.mjs` runs
 * `auditPublishTree` against the assembled root as a read-only release gate.
 * The same functions back the node:test regression suite with hermetic
 * fixtures. Dependency-free on purpose, like sourcemap-lib.mjs.
 *
 * Delivered layout (every path below is relative to `publishRoot`, which is
 * `/usr/share/nginx/html/sdk` in the image):
 *
 *   stats.html                         FORBIDDEN (local report only)
 *   <version>/es2020/**                versioned ES addresses
 *   <version>/legacy/**                versioned Legacy addresses
 *   es2020/**                          unversioned ES mirror of <version>/es2020
 *   legacy/**                          unversioned Legacy mirror of <version>/legacy
 *
 * A format whose current-version build is absent from `dist` has BOTH of its
 * trees removed from the publish root, so its addresses 404 instead of
 * serving an older version or the other format's files.
 */
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditDist, finding } from './sourcemap-lib.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
/** apps/sdk/scripts/sdk-publish-lib.mjs -> apps/sdk/scripts */
export const SDK_SCRIPTS_DIR = dirname(THIS_FILE);
/** apps/sdk */
export const SDK_APP_DIR = dirname(SDK_SCRIPTS_DIR);
/** repository root (the checkout containing apps/ and packages/) */
export const DEFAULT_REPO_ROOT = resolve(SDK_APP_DIR, '..', '..');

/**
 * The staging root the build assembles and the Dockerfile copies into the
 * nginx html/sdk root. It is a build artifact (git-ignored), never the source
 * `dist` tree that also holds the local stats report and old versions.
 */
export const PUBLISH_DIR_NAME = 'dist-publish';

/**
 * The two production formats. `entry` is the exact file name the nginx exact
 * locations and the install loader snippet pin at the unversioned address.
 */
export const SDK_FORMATS = [
  { id: 'es2020', entry: 'usertour.js' },
  { id: 'legacy', entry: 'usertour.iife.js' },
];

/**
 * Analysis reports that must never cross the publish boundary. The visualizer
 * plugin is configured with `filename: 'dist/stats.html'`; matching the
 * basename anywhere in the tree also catches a report accidentally nested by
 * a future config change.
 */
export const FORBIDDEN_REPORT_BASENAMES = new Set(['stats.html']);

/** Text-ish artifacts an absolute checkout path could hide inside. */
export const TEXT_SCAN_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.map',
  '.json',
  '.html',
  '.htm',
  '.svg',
  '.txt',
  '.xml',
]);

/** Version directory names as written by the build: 0.8.11, 1.2.3-rc.1 ... */
const VERSION_DIR_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/** Any artifact the path scan reads is rejected at/above this ceiling. */
export const PUBLISH_SCAN_LIMIT_BYTES = 32 * 1024 * 1024;

/** The smoke command may point the gate at a fixture/alternate root. */
export const PUBLISH_ROOT_ENV = 'SMOKE_PUBLISH_ROOT';

/** Read the SDK version from apps/sdk/package.json. */
export function readSdkVersion(sdkAppDir = SDK_APP_DIR) {
  const manifestPath = join(sdkAppDir, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read SDK version from ${manifestPath}: ${error.message}`);
  }
  if (!pkg || typeof pkg.version !== 'string' || pkg.version.length === 0) {
    throw new Error(`${manifestPath} has no string "version"`);
  }
  return pkg.version;
}

/**
 * Resolve the three on-disk roots the contract is built from. All parameters
 * are overridable so the regression suite can run against a hermetic fixture
 * monorepo.
 */
export function resolvePublishPaths(options = {}) {
  const sdkAppDir = options.sdkAppDir ?? SDK_APP_DIR;
  const version = options.version ?? readSdkVersion(sdkAppDir);
  const distVersionRoot = options.distVersionRoot ?? join(sdkAppDir, 'dist', version);
  const publishRoot =
    options.publishRoot || process.env[PUBLISH_ROOT_ENV] || join(sdkAppDir, PUBLISH_DIR_NAME);
  return { sdkAppDir, version, distVersionRoot, publishRoot: resolve(publishRoot) };
}

/** Recursively list every regular file under `root` (empty list if absent). */
export function listFilesRecursive(root) {
  const out = [];
  if (!existsSync(root)) return out;
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.push(path);
    }
  };
  walk(root);
  return out;
}

function listRelativeFiles(root) {
  const files = listFilesRecursive(root);
  return new Map(
    files.map((file) => [
      // POSIX-style relative key so mirrors on any platform compare alike.
      file
        .slice(root.length + 1)
        .split('\\')
        .join('/'),
      file,
    ]),
  );
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function isDirectory(path) {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Replace `dest` with an exact recursive copy of `src`. The destination is
 * removed first so a rebuild with new content hashes cannot leave stale
 * chunks behind (the old `vendor-x-OLDHASH.js` addresses must vanish).
 */
export function mirrorTree(src, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  let copied = 0;
  const copyNode = (source, target) => {
    const stats = statSync(source);
    if (stats.isDirectory()) {
      mkdirSync(target, { recursive: true });
      for (const entry of readdirSync(source, { withFileTypes: true })) {
        copyNode(join(source, entry.name), join(target, entry.name));
      }
      return;
    }
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    copied += 1;
  };
  if (isDirectory(src)) copyNode(src, dest);
  return { copied };
}

/**
 * Assemble the `/sdk/` document root from the current version's build output.
 * Write path only — invoked by scripts/prepare-sdk-publish.mjs after the
 * sanitizer and before smoke. Never reads or writes `dist` itself beyond
 * copying the two format trees out of it.
 *
 * Each present format is mirrored to BOTH `<publishRoot>/<version>/<fmt>`
 * (versioned addresses) and `<publishRoot>/<fmt>` (unversioned addresses).
 * Formats absent from `dist/<version>` have both trees removed, and version
 * directories other than the current one are deleted, so a dirty working
 * tree with old builds cannot leak into the release.
 */
export function assemblePublish(options = {}) {
  const paths = resolvePublishPaths(options);
  const { version, distVersionRoot, publishRoot } = paths;
  mkdirSync(publishRoot, { recursive: true });

  const actions = [];

  // Drop every top-level version directory that is not the current version.
  // `es2020`/`legacy` do not match VERSION_DIR_RE and are managed per format.
  for (const entry of readdirSync(publishRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (VERSION_DIR_RE.test(entry.name) && entry.name !== version) {
      const removed = join(publishRoot, entry.name);
      rmSync(removed, { recursive: true, force: true });
      actions.push({ action: 'removed-stale-version', path: removed });
    }
  }

  // The report is local analysis output. Remove a stray copy if an earlier
  // packaging attempt or manual `cp` left one in the staging root.
  for (const name of FORBIDDEN_REPORT_BASENAMES) {
    const report = join(publishRoot, name);
    if (existsSync(report)) {
      rmSync(report, { force: true });
      actions.push({ action: 'removed-report', path: report });
    }
  }

  const formats = [];
  for (const format of SDK_FORMATS) {
    const source = join(distVersionRoot, format.id);
    const versionedDest = join(publishRoot, version, format.id);
    const unversionedDest = join(publishRoot, format.id);
    if (isDirectory(source)) {
      const versioned = mirrorTree(source, versionedDest);
      mirrorTree(source, unversionedDest);
      formats.push({
        format: format.id,
        state: 'published',
        files: versioned.copied,
        versionedDest,
        unversionedDest,
      });
      actions.push({
        action: 'mirrored-format',
        format: format.id,
        files: versioned.copied,
        versionedDest,
        unversionedDest,
      });
    } else {
      // No current-version artifacts for this format: its addresses must 404
      // rather than fall back to a stale mirror or the other format.
      rmSync(versionedDest, { recursive: true, force: true });
      rmSync(unversionedDest, { recursive: true, force: true });
      formats.push({ format: format.id, state: 'absent' });
      actions.push({ action: 'absent-format-removed', format: format.id });
    }
  }

  return { ...paths, actions, formats };
}

/**
 * Scan the assembled publish root and return release-contract findings.
 * Read-only: never creates, rewrites or deletes anything. Every finding names
 * publish paths; no file contents are ever included in messages.
 *
 * Checks:
 *  - the root exists;
 *  - no visualizer report (stats.html) is inside the publish scope;
 *  - no non-current version directory is delivered;
 *  - for every published format the versioned and unversioned trees have the
 *    same relative file set and byte-identical contents (size + SHA-256);
 *  - the pinned entry files exist at both addresses;
 *  - no text artifact embeds the checkout's absolute root path;
 *  - every script's sourceMappingURL resolves to a valid audited map
 *    (delegated to auditDist over the delivery tree).
 */
export function auditPublishTree(publishRoot, options = {}) {
  const version = options.version ?? readSdkVersion(options.sdkAppDir ?? SDK_APP_DIR);
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const checkoutRoots =
    options.checkoutRoots ??
    [repoRoot, SDK_APP_DIR].filter((root, index, all) => root && all.indexOf(root) === index);
  const limitBytes = options.limitBytes ?? PUBLISH_SCAN_LIMIT_BYTES;

  const findings = [];
  const add = (code, message, extra = {}) =>
    findings.push(finding(code, message, { publishRoot, ...extra }));

  if (!existsSync(publishRoot)) {
    add(
      'publish-root-missing',
      `publish root does not exist: ${publishRoot} — run pnpm build:sdk and/or pnpm build:sdk:iife; their build chain assembles this tree with scripts/prepare-sdk-publish.mjs`,
    );
    return { findings, fileCount: 0, formats: [], mirrorPairs: 0 };
  }

  // 1) Forbidden report files anywhere in the delivery scope.
  for (const file of listFilesRecursive(publishRoot)) {
    const base = file.slice(file.lastIndexOf('/') + 1);
    if (FORBIDDEN_REPORT_BASENAMES.has(base)) {
      add(
        'publish-report-forbidden',
        `${file}: SDK analysis report (${base}) is inside the /sdk/ publish scope; stats.html is a local-only visualizer artifact that embeds the build checkout's absolute paths and must not be copied into the image — assemble dist-publish via prepare-sdk-publish.mjs and copy only that root`,
        { file, reportName: base },
      );
    }
  }

  // 2) Only the current version's versioned directory may be present.
  for (const entry of readdirSync(publishRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (VERSION_DIR_RE.test(entry.name) && entry.name !== version) {
      const stale = join(publishRoot, entry.name);
      add(
        'publish-stale-version',
        `${stale}: version directory ${entry.name} is not the current SDK version ${version}; the /sdk/ root must deliver only ${version} even when dist/ still holds older builds`,
        { file: stale, version: entry.name, currentVersion: version },
      );
    }
  }

  const formatSummaries = [];
  let mirrorPairs = 0;

  // 3) Per-format address-set parity and pinned entries.
  for (const format of SDK_FORMATS) {
    const unversionedRoot = join(publishRoot, format.id);
    const versionedRoot = join(publishRoot, version, format.id);
    const unversionedExists = isDirectory(unversionedRoot);
    const versionedExists = isDirectory(versionedRoot);

    if (!unversionedExists && !versionedExists) {
      formatSummaries.push({ format: format.id, state: 'absent' });
      continue;
    }
    if (!unversionedExists || !versionedExists) {
      add(
        'publish-mirror-tree-missing',
        `format ${format.id}: the two address sets must both exist — unversioned ${unversionedRoot} (URL /sdk/${format.id}/) ${unversionedExists ? 'exists' : 'is MISSING'}, versioned ${versionedRoot} (URL /sdk/${version}/${format.id}/) ${versionedExists ? 'exists' : 'is MISSING'}`,
        { format: format.id, unversionedRoot, versionedRoot },
      );
      formatSummaries.push({ format: format.id, state: 'incomplete' });
      continue;
    }

    const unversionedFiles = listRelativeFiles(unversionedRoot);
    const versionedFiles = listRelativeFiles(versionedRoot);

    for (const [rel, unvFile] of unversionedFiles) {
      const verFile = versionedFiles.get(rel);
      if (!verFile) {
        add(
          'publish-mirror-file-missing',
          `${unvFile}: file exists at the unversioned address (/sdk/${format.id}/${rel}) but the matching versioned file is missing at ${join(versionedRoot, rel)} (/sdk/${version}/${format.id}/${rel}); the two address sets must contain the same files`,
          { file: unvFile, otherFile: join(versionedRoot, rel), rel, format: format.id },
        );
        continue;
      }
      mirrorPairs += 1;
      let unvStats;
      let verStats;
      try {
        unvStats = statSync(unvFile);
        verStats = statSync(verFile);
      } catch (error) {
        add(
          'publish-mirror-unreadable',
          `cannot stat mirror pair ${unvFile} vs ${verFile}: ${error.message}`,
          { file: unvFile, otherFile: verFile },
        );
        continue;
      }
      if (unvStats.size !== verStats.size || sha256File(unvFile) !== sha256File(verFile)) {
        add(
          'publish-mirror-bytes-differ',
          `${unvFile} and ${verFile} are the same release file at two addresses but their bytes differ (unversioned ${unvStats.size} bytes vs versioned ${verStats.size} bytes); both mirrors must be copies of one build`,
          {
            file: unvFile,
            otherFile: verFile,
            rel,
            format: format.id,
            unversionedBytes: unvStats.size,
            versionedBytes: verStats.size,
          },
        );
      }
    }
    for (const [rel, verFile] of versionedFiles) {
      if (unversionedFiles.has(rel)) continue;
      add(
        'publish-mirror-file-missing',
        `${verFile}: file exists at the versioned address (/sdk/${version}/${format.id}/${rel}) but the matching unversioned file is missing at ${join(unversionedRoot, rel)} (/sdk/${format.id}/${rel}); the two address sets must contain the same files`,
        { file: verFile, otherFile: join(unversionedRoot, rel), rel, format: format.id },
      );
    }

    for (const [label, treeRoot] of [
      ['unversioned', unversionedRoot],
      ['versioned', versionedRoot],
    ]) {
      const entryPath = join(treeRoot, format.entry);
      if (!existsSync(entryPath)) {
        add(
          'publish-entry-missing',
          `${entryPath}: pinned ${format.id} entry ${format.entry} is missing from the ${label} address set (/sdk/${label === 'unversioned' ? format.id : `${version}/${format.id}`}/${format.entry})`,
          { file: entryPath, format: format.id, addressSet: label },
        );
      }
    }

    formatSummaries.push({
      format: format.id,
      state: 'published',
      files: unversionedFiles.size,
    });
  }

  // 4) No checkout absolute path may survive in a delivered text artifact.
  //    The visualizer report is the known carrier (excluded above); this scan
  //    is the tripwire for maps/bundles/CSS that embed the build checkout.
  for (const file of listFilesRecursive(publishRoot)) {
    const ext = file.slice(file.lastIndexOf('.')).toLowerCase();
    if (!TEXT_SCAN_EXTENSIONS.has(ext)) continue;
    let stats;
    try {
      stats = statSync(file);
    } catch {
      continue;
    }
    if (!stats.isFile() || stats.size >= limitBytes) continue;
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const root of checkoutRoots) {
      if (!root || !text.includes(root)) continue;
      add(
        'publish-absolute-path',
        `${file}: delivered artifact embeds the build checkout absolute path "${root}"; published /sdk/ files must use relative references only (the stats.html report that carries such paths is local-only and must be excluded)`,
        { file, checkoutRoot: root },
      );
      break;
    }
  }

  // 5) Source-map contract over the DELIVERY tree: every script's
  //    sourceMappingURL must resolve to an existing parseable map produced by
  //    this build, mappings must decode, and the publication policy holds.
  //    Reusing auditDist keeps one implementation with the build-time
  //    sanitizer and the source-map regression suite.
  const mapAudit = auditDist(publishRoot, { repoRoot });
  findings.push(...mapAudit.findings);

  return {
    findings,
    fileCount: listFilesRecursive(publishRoot).length,
    formats: formatSummaries,
    mirrorPairs,
    mapJsFiles: mapAudit.jsFiles.length,
  };
}

/** Render publish findings as safe, source-free console lines. */
export function formatPublishFindings(findings) {
  return findings.map((item) => `   [${item.code}] ${item.message}`);
}
