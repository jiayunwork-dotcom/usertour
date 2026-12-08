#!/usr/bin/env node
/**
 * Build-time source-map sanitizer for the @usertour/sdk production bundles.
 *
 * Runs after `vite build` and before the smoke check. For every source map
 * under the target dist tree it removes embedded `sourcesContent` entries
 * whose source file belongs to a workspace package marked `private: true` in
 * its package.json. `sources`, `mappings` and every other map field are left
 * untouched, so the maps stay fully debuggable (original file + line/column
 * resolution) while private package source text never reaches the published
 * artifacts. Inline data-URI maps in *.js files are sanitized too.
 *
 * The smoke command (scripts/smoke-bundle.mjs -> sourcemap-lib.auditDist)
 * independently re-checks the result on disk; this script is the write path,
 * the smoke check is the read-only gate.
 *
 * Usage: node scripts/sanitize-sourcemaps.mjs [distRoot] [repoRoot]
 *
 * repoRoot defaults to the checkout containing apps/ and packages/; the extra
 * argument exists so the regression suite can point the same code at a
 * hermetic fixture monorepo. Production builds never pass it.
 */
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_REPO_ROOT,
  SDK_APP_DIR,
  discoverPackages,
  extractSourceMappingUrl,
  parseDataUriMap,
  stripPrivateSourcesContent,
} from './sourcemap-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(SDK_APP_DIR, 'package.json'), 'utf8'));
const distRoot = process.argv[2] ?? join(here, `../dist/${pkg.version}`);
const repoRoot = process.argv[3] ? resolve(process.argv[3]) : DEFAULT_REPO_ROOT;

const manifests = discoverPackages(repoRoot);

function walkFiles(dir, predicate, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(path, predicate, out);
    } else if (entry.isFile() && predicate(path)) {
      out.push(path);
    }
  }
  return out;
}

let mapFilesChanged = 0;
let inlineMapsChanged = 0;
let strippedEntries = 0;

function writeFileAtomic(path, contents) {
  const tmp = `${path}.sanitize-tmp`;
  writeFileSync(tmp, contents);
  renameSync(tmp, path);
}

// 1) External .map files.
const mapFiles = walkFiles(distRoot, (p) => p.endsWith('.js.map') || p.endsWith('.map'));
for (const mapFile of mapFiles) {
  const raw = readFileSync(mapFile, 'utf8');
  let map;
  try {
    map = JSON.parse(raw);
  } catch (error) {
    console.error(
      `sanitize-sourcemaps: refusing to rewrite unparseable map ${mapFile}: ${error.message}`,
    );
    process.exit(1);
  }
  const stripped = stripPrivateSourcesContent(map, {
    mapDir: dirname(mapFile),
    manifests,
    repoRoot,
  });
  if (stripped.length === 0) continue;
  writeFileAtomic(mapFile, JSON.stringify(map));
  mapFilesChanged += 1;
  strippedEntries += stripped.length;
  const owners = [...new Set(stripped.map((s) => s.packageName).filter(Boolean))];
  console.log(
    `sanitize-sourcemaps: ${mapFile} — nulled ${stripped.length} private source-content entr(y/ies)${
      owners.length ? ` (${owners.join(', ')})` : ''
    }`,
  );
}

// 2) Inline source maps inside *.js files (the production builds emit external
//    maps today, but the policy must hold for inline maps as well).
const jsFiles = walkFiles(distRoot, (p) => p.endsWith('.js'));
for (const jsFile of jsFiles) {
  const code = readFileSync(jsFile, 'utf8');
  const url = extractSourceMappingUrl(code);
  if (!url || !url.startsWith('data:')) continue;

  let map;
  try {
    map = parseDataUriMap(url);
  } catch (error) {
    console.error(`sanitize-sourcemaps: cannot parse inline map in ${jsFile}: ${error.message}`);
    process.exit(1);
  }
  const stripped = stripPrivateSourcesContent(map, {
    mapDir: dirname(jsFile),
    manifests,
    repoRoot,
  });
  if (stripped.length === 0) continue;

  const newUrl = `data:application/json;base64,${Buffer.from(JSON.stringify(map), 'utf8').toString('base64')}`;
  const nextCode = code.replace(url, () => newUrl);
  writeFileAtomic(jsFile, nextCode);
  inlineMapsChanged += 1;
  strippedEntries += stripped.length;
  console.log(
    `sanitize-sourcemaps: ${jsFile} — sanitized inline map, nulled ${stripped.length} private source-content entr(y/ies)`,
  );
}

console.log(
  `sanitize-sourcemaps OK — ${mapFilesChanged} external map(s), ${inlineMapsChanged} inline map(s) rewritten; ${strippedEntries} private source-content slot(s) removed under ${distRoot}`,
);
