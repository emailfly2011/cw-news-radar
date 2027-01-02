#!/usr/bin/env node
/**
 * News Radar — Scheduled CLI Crawler (Node.js 22+)
 *
 * Wraps scripts/crawler-core.mjs and writes the deduplicated 7-day rolling feed
 * to data/articles.json (used as GitHub Actions backup & Vercel baseline archive).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crawlAllSources } from './crawler-core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const POOL_PATH = path.join(ROOT_DIR, 'data', 'sources_pool.json');
const OUT_PATH = path.join(ROOT_DIR, 'data', 'articles.json');

async function main() {
  console.log('[News Radar Crawler] Starting scheduled crawl...');
  const payload = await crawlAllSources({
    poolPath: POOL_PATH,
    baselinePath: OUT_PATH,
    concurrency: 6,
    timeoutMs: 12000,
    sourceTag: 'github-actions'
  });

  await fs.mkdir(path.dirname(OUT_PATH), { recursive: true });
  await fs.writeFile(OUT_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');

  console.log(
    `[News Radar Crawler] Done: ${payload.okSources}/${payload.totalSources} sources OK, ${payload.okReporters || 0}/${payload.totalReporters || 0} reporters OK, ${payload.freshCount} fresh, ${payload.totalArticles} total saved (mode=${payload.mode}).`
  );
}

main().catch((err) => {
  console.error('[News Radar Crawler] Fatal error:', err);
  process.exit(1);
});
