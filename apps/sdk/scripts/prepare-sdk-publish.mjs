#!/usr/bin/env node
/**
 * Assemble the exact document root that Usertour's Docker image serves at
 * `/sdk/` (nginx `location /sdk/` -> `/usr/share/nginx/html/sdk/`).
 *
 * Runs after `vite build` and `sanitize-sourcemaps.mjs` in both SDK build
 * scripts, so each production build refreshes its format in the publish root:
 *
 *   apps/sdk/dist-publish/<version>/es2020/**   -> /sdk/<version>/es2020/**
 *   apps/sdk/dist-publish/<version>/legacy/**    -> /sdk/<version>/legacy/**
 *   apps/sdk/dist-publish/es2020/**              -> /sdk/es2020/**
 *   apps/sdk/dist-publish/legacy/**              -> /sdk/legacy/**
 *
 * `dist/stats.html` (the local visualizer report with the build checkout's
 * absolute paths) and any `dist/<older-version>/` directories are never
 * copied: only the current version's two format trees are read. Rebuilding a
 * single format refreshes that format's two mirrors and leaves the other
 * format's files untouched; a format with no current build has its trees
 * removed so its addresses cannot fall back to stale or foreign files.
 *
 * The Dockerfile copies `apps/sdk/dist-publish` straight into the nginx
 * html/sdk root; `pnpm smoke` audits the same tree read-only.
 *
 * Usage: node scripts/prepare-sdk-publish.mjs [sdkAppDir]
 *
 * The optional argument exists so the regression suite can point the same
 * code at a hermetic fixture. Production builds never pass it.
 */
import { resolve } from 'node:path';
import { SDK_APP_DIR, assemblePublish } from './sdk-publish-lib.mjs';

const sdkAppDir = process.argv[2] ? resolve(process.argv[2]) : SDK_APP_DIR;

const result = assemblePublish({ sdkAppDir });

console.log(`prepare-sdk-publish OK — ${result.publishRoot} for @usertour/sdk@${result.version}:`);
for (const format of result.formats) {
  if (format.state === 'published') {
    console.log(
      `  ${format.format}: ${format.files} file(s) mirrored to ${format.versionedDest} and ${format.unversionedDest}`,
    );
  } else {
    console.log(
      `  ${format.format}: no current build under dist/${result.version}; publish trees removed`,
    );
  }
}
for (const action of result.actions) {
  if (action.action === 'removed-stale-version') {
    console.log(`  removed non-current version directory: ${action.path}`);
  } else if (action.action === 'removed-report') {
    console.log(`  removed out-of-scope report from publish root: ${action.path}`);
  }
}
