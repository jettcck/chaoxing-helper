#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const browserOnly = args.includes('--browser-only');
const includeAll = args.includes('--all');

const unitSuites = [
  'chaoxing-extension/test_core.js',
  'chaoxing-extension/test_shared.js',
  'chaoxing-extension/test_background.js',
  'chaoxing-extension/test_dom.js',
  'chaoxing-extension/test_video.js',
  'chaoxing-extension/test_popup.js',
  'chaoxing-extension/test_free_text.js'
];
const browserSuites = ['chaoxing-extension/test_document_browser.js'];

const suites = browserOnly ? browserSuites : (includeAll ? unitSuites.concat(browserSuites) : unitSuites);

// 自动探测常见全局/本机 node_modules 路径，减少手动拼接 NODE_PATH
const sep = path.delimiter;
const candidatePaths = [
  process.env.NODE_PATH || '',
  path.join(rootDir, 'node_modules'),
  'C:/Users/王锦楠/.workbuddy/binaries/node/workspace/node_modules',
  'C:/Users/王锦楠/Desktop/续火花/node_modules'
].filter((p) => p && (p.includes(sep) || fs.existsSync(p)));

const env = Object.assign({}, process.env, {
  NODE_PATH: candidatePaths.join(sep)
});

let failed = 0;
for (const suite of suites) {
  console.log(`\n=== Running ${suite} ===`);
  const res = spawnSync(process.execPath, [path.join(rootDir, suite)], {
    cwd: rootDir,
    env,
    stdio: 'inherit'
  });
  if (res.status !== 0) {
    console.error(`FAILED: ${suite} (exit ${res.status})`);
    failed = 1;
  }
}

process.exit(failed);
