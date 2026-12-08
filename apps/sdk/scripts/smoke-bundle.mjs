#!/usr/bin/env node
/**
 * Post-build runtime smoke: import the built CHUNKED es2020 bundle and assert
 * the SDK actually BOOTS (`window.usertour` appears).
 *
 * Guards the class of failure where tsc, unit tests and `vite build` are all
 * green but the bundle dies at module init — e.g. a cross-chunk import cycle
 * turning an enum consumed as a top-level computed key into `undefined`
 * (vendor-base exists for exactly that; see vite.config.ts). Two things are
 * deliberate: (1) it runs the CHUNKED es build — the legacy IIFE inlines
 * everything into one file and cannot exhibit chunk-ordering bugs; (2) it uses
 * node's native ESM loader, so static-import evaluation order is the real
 * thing, not a re-implementation.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { auditDist, formatFindings } from './sourcemap-lib.mjs';
import { auditPublishTree, resolvePublishPaths } from './sdk-publish-lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);

// Parent mode: first a static scan, then the boot check twice — a normal DOM,
// then one where ANY localStorage access THROWS (sandboxed iframe / strict
// privacy policies). A logger or cache touching storage unguarded at module
// scope kills the whole SDK in exactly those pages, and the normal pass can't
// see it.
//
// `--static-only` runs the static scan alone. The legacy IIFE build uses it:
// its bundle is one file, so it has no chunk order for the boot check to
// catch, but it bakes in the same env values the scan guards.
const STATIC_ONLY = process.argv.includes('--static-only');
if (!process.env.SMOKE_MODE) {
  // Static scan: no bundle file may contain the string `VITE_`. When a
  // `VITE_*` var has a value at build time, vite substitutes the value and the
  // NAME disappears from the output; the name surviving means the var was
  // undefined and `import.meta.env.VITE_X` compiled to `({}).VITE_X` —
  // runtime `undefined`. That is how the published 0.7.9 (built without
  // apps/sdk/.env) shipped with the WS_URI and ASSETS_URI production
  // fallbacks silently gone: CSS resolved to `<page-origin>/undefined/...`.
  const pkgVersion = JSON.parse(readFileSync(join(HERE, '../package.json'), 'utf8')).version;
  const distRoot = join(HERE, `../dist/${pkgVersion}`);
  const bundleFiles = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) bundleFiles.push(p);
    }
  };
  if (existsSync(distRoot)) walk(distRoot);
  if (STATIC_ONLY && bundleFiles.length === 0) {
    console.error(`smoke: no bundle under ${distRoot} — build first.`);
    process.exit(1);
  }
  const leaked = bundleFiles.filter((f) => readFileSync(f, 'utf8').includes('VITE_'));
  if (leaked.length > 0) {
    console.error('SMOKE FAIL [env-vars] — unreplaced VITE_* env vars in the bundle:');
    for (const f of leaked) {
      const src = readFileSync(f, 'utf8');
      const i = src.indexOf('VITE_');
      console.error(`   ${f}`);
      console.error(`     ...${src.slice(Math.max(0, i - 40), i + 40)}...`);
    }
    console.error(
      '   Build with apps/sdk/.env present (see .env.example) so every VITE_* var has a value.',
    );
    process.exit(1);
  }
  // Static scan: no endpoint on this machine baked in as a fallback. `vite
  // build` reads .env.production over .env; without it, a developer's .env
  // (pointing at localhost) gives the bundle a WS_URI / ASSETS_URI that a
  // hosted customer page, which sets no USERTOURJS_ENV_VARS, would use: the
  // SDK connects to the visitor's own machine and loads nothing.
  // SMOKE_ALLOW_LOCAL_ENDPOINTS=1 lets a local build (for the e2e suite) pass.
  const LOCAL_ENDPOINT = /\b(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])\b/;
  if (process.env.SMOKE_ALLOW_LOCAL_ENDPOINTS !== '1') {
    const local = bundleFiles
      .map((f) => ({ f, m: readFileSync(f, 'utf8').match(LOCAL_ENDPOINT) }))
      .filter(({ m }) => m);
    if (local.length > 0) {
      console.error('SMOKE FAIL [local-endpoint] — a local endpoint is baked into the bundle:');
      for (const { f, m } of local) {
        const src = readFileSync(f, 'utf8');
        console.error(`   ${f}`);
        console.error(`     ...${src.slice(Math.max(0, m.index - 40), m.index + 60)}...`);
      }
      console.error(
        '   Build for release with apps/sdk/.env.production present, or set SMOKE_ALLOW_LOCAL_ENDPOINTS=1 for a local-only build.',
      );
      process.exit(1);
    }
  }

  // Source-map publication audit (read-only; never touches dist). Runs over
  // EVERY format present under dist/<version>, so building only es2020 or only
  // legacy still checks whatever is on disk. It enforces the release contract:
  //  - each script's sourceMappingURL must point at a map produced by this
  //    build that exists and parses (external file or inline data URI);
  //  - map mappings must decode to real source indices and line/columns, and
  //    apps/sdk/src sources must be embedded verbatim (a content swap inside
  //    an SDK-owned entry — even with unchanged name/line/column — fails);
  //  - no source entry owned by a packages/** package with private:true may
  //    carry sourcesContent (entry-by-entry, maps mixing SDK and private
  //    sources included);
  //  - any artifact reaching the 32 MiB ceiling is reported and rejected.
  // All output here is paths/codes only — never source text.
  const sourceMapAudit = auditDist(distRoot);
  if (sourceMapAudit.findings.length > 0) {
    console.error('SMOKE FAIL [sourcemaps] — published source-map audit failed:');
    for (const line of formatFindings(sourceMapAudit.findings)) console.error(line);
    console.error(
      '   Fix the build so referenced maps resolve and private workspace package sources are stripped ' +
        '(scripts/sanitize-sourcemaps.mjs runs automatically after vite build), then rebuild.',
    );
    process.exit(1);
  }
  console.log(
    `smoke OK [sourcemaps] — ${sourceMapAudit.jsFiles.length} script(s) under ${distRoot}: maps resolve, mappings locate original files/lines/columns, SDK sources embedded, no private-package source content.`,
  );

  // Publish-scope gate. Everything above audits the raw build tree under
  // dist/<version>; this block audits the tree the Dockerfile actually copies
  // into /usr/share/nginx/html/sdk (apps/sdk/dist-publish, assembled by
  // scripts/prepare-sdk-publish.mjs at the end of each production build). It
  // is the check that answers what the public /sdk/ addresses deliver:
  //  - dist/stats.html (visualizer report with the checkout's absolute
  //    paths) and any other report must not be in the publish scope;
  //  - only the current version's versioned tree may be delivered (old
  //    dist/<old-version> directories left on disk stay out);
  //  - the versioned and unversioned address sets must be the same files
  //    with byte-identical contents (entries, chunks, CSS, icons chunk, maps);
  //  - every delivered script's referenced map must resolve inside the tree;
  //  - no delivered text artifact may embed this checkout's absolute path.
  // Read-only: the gate never writes to dist or dist-publish and prints only
  // paths/codes — never report or source contents.
  const publishPaths = resolvePublishPaths({ version: pkgVersion });
  const publishAudit = auditPublishTree(publishPaths.publishRoot, { version: pkgVersion });
  if (publishAudit.findings.length > 0) {
    console.error(
      'SMOKE FAIL [publish] — the files the /sdk/ release would deliver failed the publication contract:',
    );
    for (const line of formatFindings(publishAudit.findings)) console.error(line);
    console.error(
      '   Rebuild with `pnpm build:sdk` and `pnpm build:sdk:iife` so prepare-sdk-publish.mjs reassembles',
    );
    console.error(
      `   ${publishPaths.publishRoot}; the Dockerfile copies only that root to /usr/share/nginx/html/sdk.`,
    );
    process.exit(1);
  }
  const mirrorSummary = publishAudit.formats
    .filter((f) => f.state === 'published')
    .map((f) => `${f.format}:${f.files} file(s)`)
    .join(', ');
  console.log(
    `smoke OK [publish] — ${publishAudit.fileCount} file(s) under ${publishPaths.publishRoot} (${mirrorSummary || 'no formats published'}); no stats report, no non-current version, no checkout absolute path; ${publishAudit.mirrorPairs} versioned/unversioned mirror pair(s) byte-identical; ${publishAudit.mapJsFiles} delivered script(s) have resolving maps.`,
  );

  if (STATIC_ONLY) {
    console.log(`smoke OK [static] — ${bundleFiles.length} bundle files scanned.`);
    process.exit(0);
  }
  for (const mode of ['normal', 'no-storage']) {
    execFileSync(process.execPath, [SELF], {
      stdio: 'inherit',
      env: { ...process.env, SMOKE_MODE: mode },
    });
  }
  process.exit(0);
}
const NO_STORAGE = process.env.SMOKE_MODE === 'no-storage';
// Boot the file the stable unversioned address `/sdk/es2020/usertour.js`
// delivers — the es2020 mirror inside the assembled publish root — so the
// chunk/graph and map resolution exercised here are exactly the delivery
// tree the publish gate verified byte-for-byte against the versioned copy.
const publishRoot = resolvePublishPaths().publishRoot;
const entry = join(publishRoot, 'es2020', 'usertour.js');
if (!existsSync(entry)) {
  console.error(
    `smoke: missing ${entry} — run pnpm build:sdk (the build chain assembles the publish root via scripts/prepare-sdk-publish.mjs) first.`,
  );
  process.exit(1);
}

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://smoke.local/',
  pretendToBeVisual: true,
});
const jsdomWindow = dom.window;
const throwSecurity = () => {
  throw new jsdomWindow.DOMException('Storage is disabled in this context', 'SecurityError');
};
// In no-storage mode, wrap the window so touching localStorage/sessionStorage
// throws exactly like a sandboxed iframe does; everything else passes through.
const w = NO_STORAGE
  ? new Proxy(jsdomWindow, {
      get(target, key) {
        if (key === 'localStorage' || key === 'sessionStorage') throwSecurity();
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    })
  : jsdomWindow;

// Browser globals the bundle touches at module init. jsdom's window carries
// most; define lazily and tolerate node's own read-only globals (navigator).
const expose = {
  window: w,
  document: jsdomWindow.document,
  location: jsdomWindow.location,
  history: jsdomWindow.history,
  getComputedStyle: jsdomWindow.getComputedStyle.bind(jsdomWindow),
  HTMLElement: jsdomWindow.HTMLElement,
  HTMLIFrameElement: jsdomWindow.HTMLIFrameElement,
  Element: jsdomWindow.Element,
  Node: jsdomWindow.Node,
  CustomEvent: jsdomWindow.CustomEvent,
  MutationObserver: jsdomWindow.MutationObserver,
  requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 16),
  cancelAnimationFrame: clearTimeout,
};
for (const [k, v] of Object.entries(expose)) {
  try {
    if (!(k in globalThis) || globalThis[k] == null) globalThis[k] = v;
  } catch {}
}
for (const storageKey of ['localStorage', 'sessionStorage']) {
  try {
    if (NO_STORAGE) {
      Object.defineProperty(globalThis, storageKey, { get: throwSecurity, configurable: true });
    } else if (!(storageKey in globalThis) || globalThis[storageKey] == null) {
      globalThis[storageKey] = jsdomWindow[storageKey];
    }
  } catch {}
}
// Shims for APIs jsdom lacks; put them on window too (bundle may read either).
const shims = {
  matchMedia: () => ({
    matches: false,
    media: '',
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  }),
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  IntersectionObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  },
  WebSocket: class {
    close() {}
    send() {}
    addEventListener() {}
    removeEventListener() {}
  },
};
for (const [k, v] of Object.entries(shims)) {
  jsdomWindow[k] ??= v;
  try {
    globalThis[k] ??= v;
  } catch {}
}

try {
  await import(pathToFileURL(entry).href);
} catch (e) {
  console.error(`SMOKE FAIL [${process.env.SMOKE_MODE}] — bundle threw during module evaluation:`);
  console.error(
    '  ',
    String(e?.stack ?? e)
      .split('\n')
      .slice(0, 4)
      .join('\n   '),
  );
  process.exit(1);
}

// Boot is synchronous module init + microtasks; give timers a beat.
await new Promise((r) => setTimeout(r, 300));

if (typeof w.usertour === 'undefined' || w.usertour === null) {
  console.error(
    `SMOKE FAIL [${process.env.SMOKE_MODE}] — bundle evaluated but window.usertour never appeared.`,
  );
  process.exit(1);
}
console.log(
  `smoke OK [${process.env.SMOKE_MODE}] — chunked es2020 bundle boots; window.usertour is present.`,
);
process.exit(0);
