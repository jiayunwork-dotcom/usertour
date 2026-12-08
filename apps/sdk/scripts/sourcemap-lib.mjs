/**
 * Source-map publication policy and read-only audit for the @usertour/sdk
 * bundles.
 *
 * The two production targets (dist/<version>/es2020 and dist/<version>/legacy)
 * ship JavaScript maps that must stay debuggable: every script's
 * sourceMappingURL must resolve to a map that parses, its `mappings` must
 * decode back to real source indices / lines / columns, and the SDK's own
 * `apps/sdk/src` sources must remain embedded verbatim in `sourcesContent`.
 *
 * One hard rule from the release policy: source files that belong to a
 * workspace package under `<repo>/packages/**` whose package.json sets
 * `"private": true` must never have their source text published inside a
 * public map — neither as `sourcesContent` of an external `.map` nor inside
 * an inline data-URI map. Classification is by the package the source file
 * belongs to (nearest package.json), so a map mixing SDK and private-package
 * sources is judged entry by entry.
 *
 * This module is dependency-free (the VLQ decoder is implemented here) so the
 * smoke command, the build-time sanitizer and the node:test regression suite
 * all share exactly one classification/audit implementation.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Any artifact the audit reads into memory for map verification is rejected
 * at/above this size. 32 MiB is the agreed ceiling: a map (or referenced
 * source/script) that reaches it is itself a release failure and is reported
 * with its path instead of being parsed or printed.
 */
export const SOURCE_MAP_LIMIT_BYTES = 32 * 1024 * 1024;

const THIS_FILE = fileURLToPath(import.meta.url);
/** apps/sdk/scripts/sourcemap-lib.mjs -> apps/sdk/scripts */
export const SDK_SCRIPTS_DIR = dirname(THIS_FILE);
/** apps/sdk */
export const SDK_APP_DIR = dirname(SDK_SCRIPTS_DIR);
/** repository root (the workspace containing apps/ and packages/) */
export const DEFAULT_REPO_ROOT = resolve(SDK_APP_DIR, '..', '..');

const VLQ_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VLQ_VALUE = new Map([...VLQ_ALPHABET].map((ch, index) => [ch, index]));

/** A single audit finding. `file` is always a path safe to print; never source text. */
export function finding(code, message, extra = {}) {
  return { code, message, ...extra };
}

/**
 * Discover every workspace package manifest under `<repoRoot>/packages`.
 * The pnpm workspace globs are `packages/*` and `packages/radix/*`, so we
 * read one nesting level plus explicit top-level package dirs.
 */
export function discoverPackages(repoRoot = DEFAULT_REPO_ROOT) {
  const packagesDir = join(repoRoot, 'packages');
  const manifests = [];
  const seenDirs = new Set();

  const addManifest = (manifestPath) => {
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      return;
    }
    const dir = dirname(manifestPath);
    if (seenDirs.has(dir)) return;
    seenDirs.add(dir);
    manifests.push({
      dir,
      name: typeof pkg.name === 'string' ? pkg.name : null,
      private: pkg.private === true,
      manifestPath,
    });
  };

  let topEntries;
  try {
    topEntries = readdirSync(packagesDir, { withFileTypes: true });
  } catch {
    return manifests;
  }

  for (const entry of topEntries) {
    if (!entry.isDirectory() || entry.name === 'node_modules') continue;
    const topManifest = join(packagesDir, entry.name, 'package.json');
    if (existsSync(topManifest)) addManifest(topManifest);

    let nestedEntries;
    try {
      nestedEntries = readdirSync(join(packagesDir, entry.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const nested of nestedEntries) {
      if (!nested.isDirectory() || nested.name === 'node_modules') continue;
      addManifest(join(packagesDir, entry.name, nested.name, 'package.json'));
    }
  }

  // Longest directory prefix wins when a path could match nested manifests.
  manifests.sort((a, b) => b.dir.length - a.dir.length);
  return manifests;
}

/** Turn a map `sources` entry (relative path, file:// URL or webpack URL) into an absolute path. */
export function resolveSourcePath(source, mapDir) {
  let value = String(source);
  if (value.startsWith('file://')) {
    try {
      return fileURLToPath(value);
    } catch {
      value = value.slice('file://'.length);
    }
  }
  // webpack:///workspace/packages/... or webpack:///./src/...
  value = value.replace(/^webpack:\/\/\/?/, '');
  if (isAbsolute(value)) return value;
  return resolve(mapDir, value);
}

const toPosix = (p) => p.split('\\').join('/');

/**
 * Classify one map source entry.
 *
 * Returns `{ kind, absPath, package? }` where kind is one of:
 *  - `sdk`:        a file under apps/sdk/src (its content must stay embedded)
 *  - `private-package`: a file owned by a packages/** manifest with private:true
 *  - `public-package`:  a file owned by a non-private packages/** manifest
 *  - `other`:       node_modules, build output outside packages, etc.
 *
 * Classification is purely path/manifest based, so it keeps working after the
 * private package source directories are moved away for the release check.
 */
export function classifySource(source, mapDir, manifests, repoRoot = DEFAULT_REPO_ROOT) {
  const absPath = resolveSourcePath(source, mapDir);
  const normalized = toPosix(absPath);

  for (const manifest of manifests) {
    const root = toPosix(manifest.dir);
    if (normalized === root || normalized.startsWith(`${root}/`)) {
      return {
        kind: manifest.private ? 'private-package' : 'public-package',
        absPath,
        package: manifest,
      };
    }
  }

  const sdkSrcRoot = toPosix(join(repoRoot, 'apps', 'sdk', 'src'));
  if (normalized === sdkSrcRoot || normalized.startsWith(`${sdkSrcRoot}/`)) {
    return { kind: 'sdk', absPath };
  }

  // Unusual relative/URL forms that do not resolve against the map directory
  // (e.g. a bare `packages/<pkg>/...` entry): match the manifest's path
  // suffix under packages/ anywhere in the source text. Longest suffix first
  // (manifests are sorted by dir length), so packages/radix/context wins over
  // packages/radix.
  const packagesRoot = toPosix(join(repoRoot, 'packages'));
  const sourceTextPosix = toPosix(String(source)).replace(/^webpack:\/\/\/?/, '');
  for (const manifest of manifests) {
    const root = toPosix(manifest.dir);
    if (!root.startsWith(`${packagesRoot}/`)) continue;
    const suffix = root.slice(packagesRoot.length + 1);
    if (
      sourceTextPosix.includes(`/packages/${suffix}/`) ||
      sourceTextPosix.startsWith(`packages/${suffix}/`) ||
      sourceTextPosix === `packages/${suffix}`
    ) {
      return {
        kind: manifest.private ? 'private-package' : 'public-package',
        absPath,
        package: manifest,
      };
    }
  }

  // Bare-specifier fallback: match the owning package by name.
  const sourceText = String(source);
  for (const manifest of manifests) {
    if (!manifest.name) continue;
    if (sourceText === manifest.name || sourceText.includes(`${manifest.name}/`)) {
      return {
        kind: manifest.private ? 'private-package' : 'public-package',
        absPath,
        package: manifest,
      };
    }
  }

  return { kind: 'other', absPath };
}

function decodeVLQ(text, startPos) {
  let pos = startPos;
  let result = 0;
  let shift = 0;
  let digit;
  do {
    if (pos >= text.length) {
      throw new Error(`truncated VLQ value at character ${pos}`);
    }
    digit = VLQ_VALUE.get(text[pos]);
    if (digit === undefined) {
      throw new Error(`invalid VLQ character ${JSON.stringify(text[pos])} at position ${pos}`);
    }
    pos += 1;
    result |= (digit & 31) << shift;
    shift += 5;
  } while (digit & 32);
  const negative = result & 1;
  result = result >> 1;
  return [negative ? -result : result, pos];
}

/**
 * Decode a source map `mappings` string into segment records. Source index /
 * line / column / name deltas carry across lines (only generated column
 * resets per generated line), exactly as the Source Map v3 spec says.
 */
export function decodeSourceMapMappings(mappings) {
  const segments = [];
  const lines = String(mappings).split(';');
  let sourceIndex = 0;
  let sourceLine = 0;
  let sourceColumn = 0;
  let nameIndex = 0;

  for (let generatedLine = 0; generatedLine < lines.length; generatedLine += 1) {
    const text = lines[generatedLine];
    let pos = 0;
    let generatedColumn = 0;

    while (pos < text.length) {
      if (text[pos] === ',') {
        pos += 1;
        continue;
      }
      let value;
      [value, pos] = decodeVLQ(text, pos);
      generatedColumn += value;
      const segment = { generatedLine, generatedColumn };

      if (pos < text.length && text[pos] !== ',') {
        [value, pos] = decodeVLQ(text, pos);
        sourceIndex += value;
        segment.source = sourceIndex;

        [value, pos] = decodeVLQ(text, pos);
        sourceLine += value;
        segment.sourceLine = sourceLine;

        [value, pos] = decodeVLQ(text, pos);
        sourceColumn += value;
        segment.sourceColumn = sourceColumn;

        if (pos < text.length && text[pos] !== ',') {
          [value, pos] = decodeVLQ(text, pos);
          nameIndex += value;
          segment.name = nameIndex;
        }
      }
      segments.push(segment);
    }
  }
  return segments;
}

/** Extract the last `//# sourceMappingURL=...` (or legacy `//@`) reference. */
export function extractSourceMappingUrl(code) {
  const pattern = /\/\/[#@]\s*sourceMappingURL=([^\s'"]+)/g;
  let url = null;
  let match = pattern.exec(code);
  while (match !== null) {
    url = match[1];
    match = pattern.exec(code);
  }
  return url;
}

/** Resolve a sourceMappingURL value against the directory of its script. */
export function resolveMapReference(scriptPath, url) {
  if (url.startsWith('data:')) return { type: 'inline', url };
  if (/^https?:\/\//i.test(url) || url.startsWith('//')) {
    return { type: 'remote', url };
  }
  let value = url;
  // A cache-busting query/fragment does not name the on-disk map file.
  value = value.split('#')[0].split('?')[0];
  if (value.startsWith('file://')) {
    try {
      return { type: 'file', path: fileURLToPath(value) };
    } catch {
      value = value.slice('file://'.length);
    }
  }
  if (isAbsolute(value)) return { type: 'file', path: value };
  return { type: 'file', path: resolve(dirname(scriptPath), value) };
}

/** Parse a `data:application/json[;base64],...` inline source map. */
export function parseDataUriMap(url) {
  const comma = url.indexOf(',');
  if (comma === -1) throw new Error('data URI has no comma separator');
  const meta = url.slice('data:'.length, comma);
  const payload = url.slice(comma + 1);
  const text = /base64/i.test(meta)
    ? Buffer.from(payload, 'base64').toString('utf8')
    : decodeURIComponent(payload);
  return JSON.parse(text);
}

/**
 * Remove `sourcesContent` strings for sources owned by private packages.
 * Array slots are set to `null` (never spliced) so source indices stay
 * aligned with `sources` and `mappings`. Returns the list of stripped slots.
 * Used by the build-time sanitizer and by tests.
 */
export function stripPrivateSourcesContent(map, context) {
  const { mapDir, manifests, repoRoot = DEFAULT_REPO_ROOT } = context;
  const stripped = [];
  if (!map || !Array.isArray(map.sources) || !Array.isArray(map.sourcesContent)) {
    return stripped;
  }
  map.sources.forEach((source, index) => {
    const classification = classifySource(source, mapDir, manifests, repoRoot);
    const content = map.sourcesContent[index];
    if (
      classification.kind === 'private-package' &&
      typeof content === 'string' &&
      content.length > 0
    ) {
      map.sourcesContent[index] = null;
      stripped.push({
        index,
        source,
        packageName: classification.package?.name ?? null,
      });
    }
  });
  return stripped;
}

/**
 * Audit one parsed source map object. Never throws for policy violations:
 * every problem is returned as a finding with a printable file path.
 */
export function auditMap(map, context) {
  const {
    label,
    mapDir,
    manifests,
    repoRoot = DEFAULT_REPO_ROOT,
    limitBytes = SOURCE_MAP_LIMIT_BYTES,
  } = context;
  const findings = [];
  const add = (code, message, extra = {}) =>
    findings.push(finding(code, message, { file: label, ...extra }));

  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    add('map-invalid', `${label}: source map is not a JSON object`);
    return findings;
  }

  const sources = Array.isArray(map.sources) ? map.sources : null;
  if (!sources) {
    add('map-invalid', `${label}: source map has no "sources" array`);
  }
  let contents = null;
  if (map.sourcesContent !== undefined) {
    if (Array.isArray(map.sourcesContent)) {
      contents = map.sourcesContent;
    } else {
      add('map-invalid', `${label}: "sourcesContent" is not an array`);
    }
  }

  if (sources) {
    for (let index = 0; index < sources.length; index += 1) {
      const source = sources[index];
      let classification;
      try {
        classification = classifySource(source, mapDir, manifests, repoRoot);
      } catch (error) {
        add(
          'source-classify-error',
          `${label}: cannot classify source entry #${index} (${source}): ${error.message}`,
        );
        continue;
      }
      const content = contents ? contents[index] : undefined;

      // The 32 MiB ceiling applies to every ORIGINAL file the map references,
      // not only to the map artifact itself: a source file reaching the limit
      // is a release failure and is named. Stat only (no read of a giant
      // file). A missing path is ignored — private source trees may have been
      // moved away for the release verification scenario.
      let sourceTooLarge = false;
      try {
        const sourceStats = statSync(classification.absPath);
        if (sourceStats.isFile() && sourceStats.size >= limitBytes) {
          sourceTooLarge = true;
          add(
            'source-too-large',
            `${classification.absPath}: original source file is ${sourceStats.size} bytes, which reaches the ${limitBytes} byte (32 MiB) limit (referenced by ${label} entry #${index}: ${source})`,
            { source, sourceFile: classification.absPath, mapFile: label },
          );
        }
      } catch {
        // The referenced source is not present on disk; map data is still auditable.
      }

      if (classification.kind === 'private-package') {
        if (typeof content === 'string' && content.length > 0) {
          const owner =
            classification.package?.name ?? classification.package?.dir ?? 'private package';
          add(
            'private-source-in-map',
            `${label}: map embeds source text of private workspace package ${owner} in source entry #${index} (${source}); private packages under packages/ must not ship their sources in public maps`,
            { source, package: owner, mapFile: label },
          );
        }
      } else if (classification.kind === 'sdk') {
        if (typeof content !== 'string' || content.length === 0) {
          add(
            'sdk-source-missing',
            `${label}: SDK source entry #${index} (${source}) does not embed its sourcesContent; apps/sdk/src sources must remain debuggable`,
            { source },
          );
          continue;
        }
        if (sourceTooLarge) {
          continue;
        }
        let diskSource;
        try {
          diskSource = readFileSync(classification.absPath, 'utf8');
        } catch (error) {
          if (error.code === 'ENOENT') {
            add(
              'sdk-source-unreadable',
              `${label}: embedded SDK source ${source} cannot be verified against disk: ${classification.absPath} is missing`,
              { source, sourceFile: classification.absPath },
            );
          } else {
            add(
              'sdk-source-unreadable',
              `${label}: cannot read SDK source ${classification.absPath}: ${error.message}`,
              {
                source,
                sourceFile: classification.absPath,
              },
            );
          }
          continue;
        }
        if (diskSource !== content) {
          // This is the tamper tripwire: an entry whose name/line/column are
          // unchanged but whose content was replaced (e.g. with a private
          // package body) no longer matches the SDK source in the repo.
          add(
            'sdk-source-tampered',
            `${label}: sourcesContent for SDK source ${source} does not match the repository file ${classification.absPath}; the map entry was altered (for example private package source placed into an SDK-owned entry)`,
            { source, sourceFile: classification.absPath, mapFile: label },
          );
        }
      }
    }
  }

  if (typeof map.mappings === 'string') {
    let segments;
    try {
      segments = decodeSourceMapMappings(map.mappings);
    } catch (error) {
      add('map-mappings-invalid', `${label}: "mappings" cannot be decoded: ${error.message}`);
      return findings;
    }
    // Split each embedded source once; segment counts can be five figures and
    // repeatedly splitting the same content would be quadratic.
    const sourceLines = contents
      ? contents.map((content) => (typeof content === 'string' ? content.split('\n') : null))
      : null;
    let invalid = 0;
    for (const segment of segments) {
      if (segment.source === undefined) continue;
      if (
        !sources ||
        segment.source < 0 ||
        segment.source >= sources.length ||
        segment.sourceLine < 0 ||
        segment.sourceColumn < 0
      ) {
        invalid += 1;
        continue;
      }
      const lines = sourceLines ? sourceLines[segment.source] : null;
      if (lines) {
        if (
          segment.sourceLine >= lines.length ||
          segment.sourceColumn > lines[segment.sourceLine].length
        ) {
          invalid += 1;
        }
      }
    }
    if (invalid > 0) {
      add(
        'map-mappings-invalid',
        `${label}: ${invalid} decoded mapping segment(s) point outside the map's sources/lines/columns`,
      );
    }
  } else if (map.mappings !== undefined) {
    add('map-invalid', `${label}: "mappings" is not a string`);
  }

  return findings;
}

function walkJsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsFiles(path, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(path);
    }
  }
  return out;
}

/**
 * Audit every JavaScript script under `distRoot`: follow its sourceMappingURL
 * (external file or inline data URI), parse/verify the map and run the
 * publication policy. Read-only: never writes to dist.
 */
export function auditDist(distRoot, options = {}) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const manifests = options.manifests ?? discoverPackages(repoRoot);
  const limitBytes = options.limitBytes ?? SOURCE_MAP_LIMIT_BYTES;
  const findings = [];

  if (!existsSync(distRoot)) {
    return {
      findings: [finding('dist-missing', `dist root does not exist: ${distRoot}`)],
      jsFiles: [],
      manifests,
    };
  }

  const jsFiles = walkJsFiles(distRoot);
  for (const script of jsFiles) {
    let scriptStats;
    try {
      scriptStats = statSync(script);
    } catch (error) {
      findings.push(
        finding('script-unreadable', `${script}: cannot stat script: ${error.message}`, {
          file: script,
        }),
      );
      continue;
    }
    if (!scriptStats.isFile()) continue;
    if (scriptStats.size >= limitBytes) {
      findings.push(
        finding(
          'file-too-large',
          `${script}: script is ${scriptStats.size} bytes, which reaches the ${limitBytes} byte (32 MiB) limit`,
          { file: script, size: scriptStats.size },
        ),
      );
      continue;
    }

    let code;
    try {
      code = readFileSync(script, 'utf8');
    } catch (error) {
      findings.push(
        finding('script-unreadable', `${script}: cannot read script: ${error.message}`, {
          file: script,
        }),
      );
      continue;
    }

    const url = extractSourceMappingUrl(code);
    if (!url) {
      findings.push(
        finding(
          'map-reference-missing',
          `${script}: the script has no //# sourceMappingURL reference, so its map cannot be located`,
          { file: script },
        ),
      );
      continue;
    }

    const reference = resolveMapReference(script, url);

    if (reference.type === 'remote') {
      findings.push(
        finding(
          'map-remote',
          `${script}: sourceMappingURL points at a remote map (${url}); the on-disk release artifact must reference a map produced by this build`,
          { file: script, mapUrl: url },
        ),
      );
      continue;
    }

    if (reference.type === 'inline') {
      let map;
      try {
        map = parseDataUriMap(url);
      } catch (error) {
        findings.push(
          finding(
            'map-unparseable',
            `${script}: inline source map is missing or cannot be parsed: ${error.message}`,
            {
              file: script,
            },
          ),
        );
        continue;
      }
      if (Buffer.byteLength(url, 'utf8') >= limitBytes) {
        findings.push(
          finding('file-too-large', `${script}: inline source map reaches the 32 MiB limit`, {
            file: script,
          }),
        );
        continue;
      }
      findings.push(
        ...auditMap(map, {
          label: `${script} (inline source map)`,
          mapDir: dirname(script),
          manifests,
          repoRoot,
          limitBytes,
        }),
      );
      continue;
    }

    const mapFile = reference.path;
    let mapStats;
    try {
      mapStats = statSync(mapFile);
    } catch {
      findings.push(
        finding(
          'map-file-missing',
          `${script}: referenced source map is missing or unresolvable: ${mapFile} (sourceMappingURL=${url})`,
          { file: mapFile, script, mapUrl: url },
        ),
      );
      continue;
    }
    if (!mapStats.isFile()) {
      findings.push(
        finding('map-file-missing', `${script}: referenced source map is not a file: ${mapFile}`, {
          file: mapFile,
          script,
        }),
      );
      continue;
    }
    if (mapStats.size >= limitBytes) {
      findings.push(
        finding(
          'map-too-large',
          `${mapFile}: source map is ${mapStats.size} bytes, which reaches the ${limitBytes} byte (32 MiB) limit; refusing to parse`,
          { file: mapFile, script, size: mapStats.size },
        ),
      );
      continue;
    }

    let rawMap;
    try {
      rawMap = readFileSync(mapFile, 'utf8');
    } catch (error) {
      findings.push(
        finding('map-unparseable', `${mapFile}: cannot read source map: ${error.message}`, {
          file: mapFile,
          script,
        }),
      );
      continue;
    }

    let map;
    try {
      map = JSON.parse(rawMap);
    } catch (error) {
      findings.push(
        finding(
          'map-unparseable',
          `${mapFile}: source map cannot be parsed as JSON: ${error.message}`,
          {
            file: mapFile,
            script,
          },
        ),
      );
      continue;
    }

    findings.push(
      ...auditMap(map, {
        label: mapFile,
        mapDir: dirname(mapFile),
        manifests,
        repoRoot,
        limitBytes,
      }),
    );
  }

  return { findings, jsFiles, manifests };
}

/** Render findings as safe, source-free console lines. */
export function formatFindings(findings) {
  return findings.map((item) => `   [${item.code}] ${item.message}`);
}
