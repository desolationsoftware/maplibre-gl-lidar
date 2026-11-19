// CI-only overlay for the caltopo branch. Run in the CI checkout, never committed back.
//
// caltopo is an npm workspace member of the sarsoft repo (see 961e27f), so its package.json
// has no devDependencies and its tsconfig.json differs from upstream's. Upstream's CI steps
// (npm ci, npm test, npm run build, npm run build:examples) therefore can't run as-is here.
// This script restores just enough of upstream's setup for them to:
//
//   1. devDependencies: copied from upstream's package.json (this fork's `main`, which tracks
//      opengeos/maplibre-gl-lidar), so they never drift from upstream. The versions are pinned
//      by caltopo's package-lock.json, so `npm ci` stays reproducible.
//   2. tsconfig.json: `"ignoreDeprecations": "6.0"`, which upstream sets and caltopo removed.
//      Without it TypeScript 6 rejects caltopo's `moduleResolution: "node"` and `baseUrl`.
//
// Usage: node .github/ci/overlay.mjs <path to upstream package.json>

import { readFileSync, writeFileSync } from 'node:fs';

const [upstreamPackagePath] = process.argv.slice(2);
if (!upstreamPackagePath) {
  console.error('usage: node overlay.mjs <path to upstream package.json>');
  process.exit(2);
}

// 1. devDependencies
const upstream = JSON.parse(readFileSync(upstreamPackagePath, 'utf8'));
if (!upstream.devDependencies || Object.keys(upstream.devDependencies).length === 0) {
  console.error('upstream package.json has no devDependencies');
  process.exit(1);
}
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
pkg.devDependencies = upstream.devDependencies;
writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
console.log(`package.json: added ${Object.keys(upstream.devDependencies).length} devDependencies`);

// 2. tsconfig.json (JSON with comments, so edit it as text)
const tsconfig = readFileSync('tsconfig.json', 'utf8');
if (/"ignoreDeprecations"/.test(tsconfig)) {
  console.log('tsconfig.json: ignoreDeprecations already set');
} else {
  const patched = tsconfig.replace(/^(\s*)"baseUrl":/m, '$1"ignoreDeprecations": "6.0",\n$1"baseUrl":');
  if (patched === tsconfig) {
    console.error('tsconfig.json: could not find "baseUrl" to anchor ignoreDeprecations');
    process.exit(1);
  }
  writeFileSync('tsconfig.json', patched);
  console.log('tsconfig.json: added ignoreDeprecations 6.0');
}
