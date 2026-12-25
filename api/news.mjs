/**
 * News Radar — Vercel Serverless Live News API (/api/news)
 *
 * - Normal load (GET /api/news):
 *     Returns fresh 33-source news cached at Vercel Edge CDN for 15 minutes
 *     (s-maxage=900, stale-while-revalidate=1800) so page loads are instant
 *     and data is NEVER stale for hours.
 * - Force refresh (GET /api/news?force=1):
 *     Bypasses CDN cache and crawls all 33 sources live on demand (with a
 *     12-second server-side coalescing guard matching the UI 15s cooldown).
 */

import fs from 'node:fs/promises';
import { crawlAllSources } from '../scripts/crawler-core.mjs';

const POOL_URL = new URL('../data/sources_pool.json', import.meta.url);
const BASELINE_URL = new URL('../data/articles.json', import.meta.url);

const WARM_TTL_MS = 15 * 60 * 1000; // 15 minutes
const FORCE_MIN_GAP_MS = 12 * 1000; // 12 seconds coalescing protection

let cachedPayload = null;
let inFlightPromise = null;

async function runCrawlOnce() {
  const prevArticles = cachedPayload?.articles || [];
  const payload = await crawlAllSources({
    poolPath: POOL_URL,
    baselinePath: BASELINE_URL,
    previousArticles: prevArticles,
    concurrency: 12,
    timeoutMs: 6500,
    sourceTag: 'vercel-live-api'
  });

  if (payload.mode === 'live' && payload.articles.length > 0) {
    cachedPayload = payload;
    return payload;
  }

  // Fallback to warm cache or bundled articles.json if outbound network failed completely
  if (cachedPayload && cachedPayload.articles.length > 0) {
    return cachedPayload;
  }
  try {
    const raw = await fs.readFile(BASELINE_URL, 'utf8');
    return JSON.parse(raw);
  } catch (_) {
    return payload;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const url = new URL(req.url || '/api/news', 'https://cw-news-radar.vercel.app');
  const force = url.searchParams.get('force') === '1';
  const now = Date.now();

  try {
    let payload = null;

    if (cachedPayload) {
      const age = now - (cachedPayload.generatedAt || 0);
      if (!force && age < WARM_TTL_MS) {
        payload = cachedPayload;
      } else if (force && age < FORCE_MIN_GAP_MS) {
        payload = cachedPayload;
      }
    }

    if (!payload) {
      if (!inFlightPromise) {
        inFlightPromise = runCrawlOnce().finally(() => {
          inFlightPromise = null;
        });
      }
      payload = await inFlightPromise;
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (force) {
      res.setHeader('Cache-Control', 'no-store, max-age=0');
    } else {
      res.setHeader('Cache-Control', 'public, s-maxage=900, stale-while-revalidate=1800');
    }

    if (req.method === 'HEAD') {
      return res.status(200).end();
    }
    return res.status(200).json(payload);
  } catch (err) {
    try {
      const raw = await fs.readFile(BASELINE_URL, 'utf8');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, s-maxage=120');
      return res.status(200).send(raw);
    } catch (_) {
      return res.status(500).json({ error: err?.message || 'Crawler error' });
    }
  }
}
