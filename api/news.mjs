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
import { crawlAllSources, crawlReportersList } from '../scripts/crawler-core.mjs';

const POOL_URL = new URL('../data/sources_pool.json', import.meta.url);
const BASELINE_URL = new URL('../data/articles.json', import.meta.url);

const WARM_TTL_MS = 15 * 60 * 1000; // 15 minutes
const CUSTOM_REP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const FORCE_MIN_GAP_MS = 12 * 1000; // 12 seconds coalescing protection
const MAX_CUSTOM_REPORTERS = 15;

let cachedPayload = null;
let inFlightPromise = null;
const customRepCache = new Map();

function sanitizeCustomReporters(rawParam) {
  if (!rawParam || typeof rawParam !== 'string' || rawParam.length > 4000) return [];
  let parsed;
  try {
    parsed = JSON.parse(rawParam);
  } catch (_) {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const out = [];
  const seen = new Set();
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim().slice(0, 20);
    if (!name) continue;
    const siteName = String(item.siteName || '').trim().slice(0, 30);
    let siteDomain = String(item.siteDomain || '')
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .split('/')[0];
    if (siteDomain && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(siteDomain)) {
      siteDomain = '';
    }
    let authorUrl = String(item.authorUrl || '').trim().slice(0, 240);
    if (authorUrl && !/^https:\/\//i.test(authorUrl)) {
      authorUrl = '';
    }
    const dedupKey = `${name.toLowerCase()}::${siteDomain}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({
      id: String(item.id || `custom_${out.length + 1}`).slice(0, 40),
      name,
      siteName,
      siteDomain,
      authorUrl
    });
    if (out.length >= MAX_CUSTOM_REPORTERS) break;
  }
  return out;
}

async function handleCustomReportersMode(req, res, url, force) {
  const customList = sanitizeCustomReporters(url.searchParams.get('reporters') || '');
  const now = Date.now();

  if (customList.length === 0) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      version: 1,
      mode: 'live',
      source: 'vercel-custom-reporters',
      generatedAt: now,
      okReporters: 0,
      totalReporters: 0,
      reporterStats: [],
      articles: []
    });
  }

  const cacheKey = JSON.stringify(
    customList.map((r) => [r.name.toLowerCase(), r.siteDomain, r.authorUrl]).sort()
  );
  const cached = customRepCache.get(cacheKey);
  if (cached) {
    const age = now - (cached.generatedAt || 0);
    if ((!force && age < CUSTOM_REP_TTL_MS) || (force && age < FORCE_MIN_GAP_MS)) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader(
        'Cache-Control',
        force ? 'no-store, max-age=0' : 'public, s-maxage=600, stale-while-revalidate=900'
      );
      return res.status(200).json(cached);
    }
  }

  const result = await crawlReportersList(customList, {
    concurrency: 4,
    timeoutMs: 6000,
    retentionDays: 7
  });

  const payload = {
    version: 1,
    mode: 'live',
    source: 'vercel-custom-reporters',
    generatedAt: now,
    generatedAtIso: new Date(now).toISOString(),
    okReporters: result.okReporters,
    totalReporters: result.totalReporters,
    totalArticles: result.articles.length,
    reporterStats: result.reporterStats,
    articles: result.articles
  };

  if (customRepCache.size >= 40) {
    const oldestKey = customRepCache.keys().next().value;
    if (oldestKey) customRepCache.delete(oldestKey);
  }
  customRepCache.set(cacheKey, payload);

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader(
    'Cache-Control',
    force ? 'no-store, max-age=0' : 'public, s-maxage=600, stale-while-revalidate=900'
  );
  if (req.method === 'HEAD') return res.status(200).end();
  return res.status(200).json(payload);
}

async function runCrawlOnce() {
  const prevArticles = cachedPayload?.articles || [];
  const payload = await crawlAllSources({
    poolPath: POOL_URL,
    baselinePath: BASELINE_URL,
    previousArticles: prevArticles,
    concurrency: 12,
    reporterConcurrency: 5,
    timeoutMs: 6000,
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
  const mode = url.searchParams.get('mode') || '';
  const now = Date.now();

  try {
    if (mode === 'reporters') {
      return await handleCustomReportersMode(req, res, url, force);
    }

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
