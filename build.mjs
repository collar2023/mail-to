/**
 * Zero-dependency prebuilt output generator for `cf deploy --prebuilt`.
 * Copies the 4 pure-ESM worker modules into `.cloudflare/output/v1/`
 * matching Cloudflare Build Output Specification v1.
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const OUT_DIR = path.join(ROOT, '.cloudflare', 'output', 'v1');
const BUNDLE_DIR = path.join(OUT_DIR, 'workers', 'default', 'bundle');

const MODULES = ['index.js', 'solana.js', 'store.js', 'ui.js'];
const WORKER_NAME = process.env.WORKER_NAME || 'mail-to';
const DOMAINS = process.env.WORKER_NAME ? [] : ['to.aillm.net'];

fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(BUNDLE_DIR, { recursive: true });

let totalBytes = 0;
const modulesManifest = {};
for (const file of MODULES) {
  const src = path.join(ROOT, file);
  const dst = path.join(BUNDLE_DIR, file);
  fs.copyFileSync(src, dst);
  totalBytes += fs.statSync(dst).size;
  modulesManifest[file] = { type: 'esm' };
}

const configJson = {
  buildContext: { isPreview: false }
};

const workerConfigJson = {
  name: WORKER_NAME,
  compatibilityDate: '2026-01-01',
  observability: { enabled: true },
  ...(DOMAINS.length > 0 ? { domains: DOMAINS } : {}),
  env: {
    DB: {
      type: 'd1',
      id: '<YOUR_D1_DATABASE_ID>'
    },
    CONTENT_BUCKET: {
      type: 'r2',
      name: 'mail-to-payloads'
    },
    AUTHOR: { type: 'text', value: 'Fu Teng' },
    PROJECT_NAME: { type: 'text', value: 'Global Digital Information Delivery System' },
    COPYRIGHT_NOTICE: { type: 'text', value: 'Copyright (c) 2025-2026 Fu Teng. All rights reserved.' },
    SOLANA_TX_PROOF: {
      type: 'text',
      value: '54V4R8Avm7csgcgfpyvnskm8MqBgnnQc5o7mer4Lc94BCvTEmrSq9MLzTsvJo8R3erFSrXkBpYr47PexubRZeYVF'
    },
    MAIL_FROM: { type: 'text', value: 'Digital Delivery <system@mail.aillm.net>' },
    PUBLIC_ORIGIN: { type: 'text', value: 'https://to.aillm.net' },
    TURNSTILE_SITE_KEY: { type: 'text', value: '<YOUR_TURNSTILE_SITE_KEY>' }
  },
  manifest: {
    type: 'complete',
    mainModule: 'index.js',
    modules: modulesManifest
  }
};

fs.writeFileSync(path.join(OUT_DIR, 'config.json'), JSON.stringify(configJson));
fs.writeFileSync(
  path.join(OUT_DIR, 'workers', 'default', 'worker.config.json'),
  JSON.stringify(workerConfigJson)
);

console.log(`Built .cloudflare/output/v1/ for "${WORKER_NAME}" (${MODULES.length} ESM modules, ${(totalBytes / 1024).toFixed(1)} KB total)`);
