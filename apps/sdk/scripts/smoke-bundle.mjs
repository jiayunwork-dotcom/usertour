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
// catch, but it must satisfy the same no-build-time-endpoint and source-map
// rules as the chunked es2020 build.
const STATIC_ONLY = process.argv.includes('--static-only');
if (!process.env.SMOKE_MODE) {
  // Static scan: no build-time endpoint machinery may survive in a shipped
  // bundle. Endpoint resolution is per-init() runtime config now: production
  // builds define neither import.meta.env.VITE_* nor __USERTOUR_DEV_ENV__ (the
  // dev-only .env fallback global), and usertour-env.ts's DEV branch is
  // statically dropped. Any of these names in the output means the build
  // pipeline re-introduced a build-time value path.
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
  const forbiddenTokens = ['VITE_', '__USERTOUR_DEV_ENV__'];
  const leaked = bundleFiles.filter((f) => {
    const src = readFileSync(f, 'utf8');
    return forbiddenTokens.some((token) => src.includes(token));
  });
  if (leaked.length > 0) {
    console.error(
      'SMOKE FAIL [env-vars] — build-time endpoint machinery found in the bundle (VITE_* / __USERTOUR_DEV_ENV__):',
    );
    for (const f of leaked) {
      const src = readFileSync(f, 'utf8');
      for (const token of forbiddenTokens) {
        const i = src.indexOf(token);
        if (i >= 0) {
          console.error(`   ${f} [${token}]`);
          console.error(`     ...${src.slice(Math.max(0, i - 40), i + 40)}...`);
        }
      }
    }
    console.error(
      '   Production builds must resolve WS_URI/ASSETS_URI at usertour.init() time only; see src/core/usertour-env.ts.',
    );
    process.exit(1);
  }
  // Static scan: no endpoint on this machine baked in as a fallback. Endpoints
  // come from window.USERTOURJS_ENV_VARS at init() (falling back to the page
  // origin), so a localhost/ws-local URL in the output can only be a leaked
  // developer .env value — a hosted customer page would then connect to the
  // visitor's own machine and load nothing.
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
        '   A production bundle must not bake in a local endpoint: release builds resolve WS_URI/ASSETS_URI at usertour.init() time, or set SMOKE_ALLOW_LOCAL_ENDPOINTS=1 for a local-only build.',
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
const pkg = JSON.parse(readFileSync(join(HERE, '../package.json'), 'utf8'));
const entry = join(HERE, `../dist/${pkg.version}/es2020/usertour.js`);
if (!existsSync(entry)) {
  console.error(`smoke: missing ${entry} — build the es2020 target first.`);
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
