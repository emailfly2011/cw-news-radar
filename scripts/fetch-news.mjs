#!/usr/bin/env node
/**
 * CommonWealth News Radar — Scheme A Zero-Dependency Crawler (Node.js 22+)
 *
 * Fetches public news from data/sources_pool.json via:
 *   1. Direct RSS / Atom feeds (when configured)
 *   2. Anue (cnyes) public news API (for news.cnyes.com categories)
 *   3. Google News Taiwan RSS (site: queries, reliable fallback for JS-rendered sites)
 *   4. Lightweight HTML listing fallback (e.g. TCFA / peoplenews / editorial listings)
 *
 * Outputs deduplicated 7-day rolling feed to data/articles.json with `channel: "web"`.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const POOL_PATH = path.join(ROOT_DIR, 'data', 'sources_pool.json');
const OUT_PATH = path.join(ROOT_DIR, 'data', 'articles.json');

const USER_AGENT =
  'Mozilla/5.0 (compatible; CWNewsRadarBot/2.3; +https://github.com) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FETCH_TIMEOUT_MS = 12000;
const CONCURRENCY = 5;

function decodeEntities(str) {
  if (!str) return '';
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function stripHtml(html) {
  if (!html) return '';
  return decodeEntities(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeKey(str) {
  return (str || '')
    .trim()
    .normalize('NFKC')
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function makeId(url, title) {
  return (
    'art_' +
    crypto
      .createHash('sha1')
      .update((url || '') + '::' + normalizeKey(title))
      .digest('hex')
      .slice(0, 14)
  );
}

/**
 * Extract journalist / author name from RSS creator tags or common Taiwan editorial bylines.
 */
function extractByline(rawAuthor, text, defaultAuthor = '') {
  const cleanedAuthor = stripHtml(rawAuthor || '')
    .replace(/^(記者|撰文|文|作者|整理|編譯|By)[：:／/\s]+/i, '')
    .trim();
  if (cleanedAuthor && cleanedAuthor.length <= 28 && !/^https?:\/\//i.test(cleanedAuthor)) {
    return cleanedAuthor;
  }

  const hay = text || '';
  const patterns = [
    /(?:記者|撰文者?|作者)[：:／/\s]{0,2}([\u4e00-\u9fff]{2,4}(?:[、,，][\u4e00-\u9fff]{2,4})?)(?=[／/\s（(：:報導撰訊，。]|$)/,
    /(?:^|[\s｜|【])文[：:／/]\s*([\u4e00-\u9fff]{2,4}(?:[、,，][\u4e00-\u9fff]{2,4})?)/,
    /【(?:記者|文)[／/]?([\u4e00-\u9fff]{2,4})/,
    /\bBy\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2})\b/
  ];
  for (const re of patterns) {
    const m = hay.match(re);
    if (m && m[1]) return m[1].trim();
  }
  return defaultAuthor || '';
}

function parseDateMs(raw, fallbackMs) {
  if (!raw) return fallbackMs;
  if (typeof raw === 'number') {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const ts = Date.parse(String(raw).trim());
  if (!Number.isNaN(ts) && ts > 0) return ts;
  // Support YYYY/MM/DD or YYYY.MM.DD
  const m = String(raw).match(/(\d{4})[./-](\d{1,2})[./-](\d{1,2})/);
  if (m) {
    const d = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - 8 * 3600 * 1000;
    if (!Number.isNaN(d)) return d;
  }
  return fallbackMs;
}

async function fetchWithTimeout(url, accept = '*/*') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: accept,
        'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8'
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const buf = await res.arrayBuffer();
    // Handle legacy Big5 Taiwan pages (e.g. tcfa.org.tw) gracefully
    let encoding = 'utf-8';
    if (contentType.includes('big5') || contentType.includes('ms950')) {
      encoding = 'big5';
    }
    let text = new TextDecoder(encoding, { fatal: false }).decode(buf);
    if (encoding === 'utf-8' && /charset\s*=\s*["']?big5/i.test(text.slice(0, 1500))) {
      try {
        text = new TextDecoder('big5', { fatal: false }).decode(buf);
      } catch (_) {}
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

function extractTag(block, tagNames) {
  for (const tag of tagNames) {
    const escaped = tag.replace(':', '\\:');
    const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i');
    const m = block.match(re);
    if (m && m[1]) return m[1].trim();
  }
  return '';
}

function extractAtomLink(block) {
  const m =
    block.match(/<link[^>]+rel=["']alternate["'][^>]+href=["']([^"']+)["']/i) ||
    block.match(/<link[^>]+href=["']([^"']+)["']/i);
  return m ? decodeEntities(m[1]).trim() : '';
}

function parseRssOrAtom(xml, source, isGoogleNews = false) {
  const items = [];
  const now = Date.now();
  const blocks = [
    ...(xml.match(/<item\b[\s\S]*?<\/item>/gi) || []),
    ...(xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || [])
  ];

  for (const block of blocks) {
    let title = stripHtml(extractTag(block, ['title']));
    if (!title) continue;
    if (isGoogleNews) {
      // Strip trailing " - 經濟日報" outlet suffix added by Google News
      title = title.replace(/\s+-\s+[^-]{2,24}$/, '').trim();
    }
    const rawLink = stripHtml(extractTag(block, ['link'])) || extractAtomLink(block);
    const link = rawLink.trim();
    if (!link || !/^https?:\/\//i.test(link)) continue;

    const rawDesc = extractTag(block, ['description', 'summary', 'content:encoded', 'content']);
    let summary = stripHtml(rawDesc);
    if (isGoogleNews && summary === title) summary = '';
    if (summary.length > 260) summary = summary.slice(0, 257) + '...';

    const rawDate = extractTag(block, ['pubDate', 'published', 'updated', 'dc:date']);
    const publishedAt = parseDateMs(rawDate, now);
    const rawCreator = extractTag(block, ['dc:creator', 'author', 'creator']);
    const author = extractByline(rawCreator, `${title} ${summary}`, source.defaultAuthor || '');

    items.push({
      id: makeId(link, title),
      channel: 'web',
      title,
      summary,
      sourceName: source.name,
      sourceDomain: source.domain,
      author,
      url: link,
      publishedAt
    });
  }
  return items;
}

async function fetchCnyesCategory(source) {
  const cat = source.cnyesCategory;
  if (!cat) return [];
  const apiUrl = `https://api.cnyes.com/media/api/v1/newslist/category/${encodeURIComponent(cat)}?limit=30`;
  const raw = await fetchWithTimeout(apiUrl, 'application/json');
  const json = JSON.parse(raw);
  const rows = json?.items?.data || [];
  const out = [];
  for (const row of rows) {
    const title = stripHtml(row.title || '');
    if (!title) continue;
    const url = `https://news.cnyes.com/news/id/${row.newsId}`;
    const summary = stripHtml(row.summary || row.content || '').slice(0, 260);
    const publishedAt = parseDateMs(row.publishAt, Date.now());
    const author = extractByline('', `${title} ${summary}`, source.defaultAuthor || '');
    out.push({
      id: makeId(url, title),
      channel: 'web',
      title,
      summary,
      sourceName: source.name,
      sourceDomain: source.domain,
      author,
      url,
      publishedAt
    });
  }
  return out;
}

async function fetchHtmlListFallback(source) {
  const html = await fetchWithTimeout(source.url, 'text/html,application/xhtml+xml');
  const out = [];
  const seen = new Set();
  const anchorRe = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  const now = Date.now();
  let idx = 0;

  while ((m = anchorRe.exec(html)) !== null && out.length < 25) {
    let href = decodeEntities(m[1]).trim();
    const title = stripHtml(m[2]);
    if (!href || title.length < 10 || title.length > 140) continue;
    if (/^(javascript:|mailto:|tel:)/i.test(href)) continue;

    try {
      href = new URL(href, source.url).toString();
    } catch (_) {
      continue;
    }

    const host = new URL(href).hostname.replace(/^www\./, '').toLowerCase();
    if (!host.endsWith(source.domain)) continue;
    if (/\/(login|register|member|privacy|about|contact|tag|search|category)\b/i.test(href)) continue;

    const dedup = normalizeKey(title);
    if (seen.has(dedup)) continue;
    seen.add(dedup);

    // Look near anchor for a YYYY-MM-DD / YYYY/MM/DD date
    const nearby = html.slice(Math.max(0, m.index - 220), Math.min(html.length, m.index + 320));
    const dateMatch = nearby.match(/20\d{2}[./-]\d{1,2}[./-]\d{1,2}/);
    const publishedAt = dateMatch ? parseDateMs(dateMatch[0], now - idx * 600000) : now - idx * 600000;
    idx++;

    out.push({
      id: makeId(href, title),
      channel: 'web',
      title,
      summary: '',
      sourceName: source.name,
      sourceDomain: source.domain,
      author: extractByline('', title, source.defaultAuthor || ''),
      url: href,
      publishedAt
    });
  }
  return out;
}

function parseRocDateTimeMs(dateRaw, timeRaw, fallbackMs) {
  const dStr = String(dateRaw || '').replace(/\D/g, '');
  let year, month, day;
  if (dStr.length === 7) {
    // ROC format: e.g. 1151224 -> 2026-12-24
    year = Number(dStr.slice(0, 3)) + 1911;
    month = Number(dStr.slice(3, 5));
    day = Number(dStr.slice(5, 7));
  } else if (dStr.length === 8) {
    year = Number(dStr.slice(0, 4));
    month = Number(dStr.slice(4, 6));
    day = Number(dStr.slice(6, 8));
  } else {
    return fallbackMs;
  }

  const tStr = String(timeRaw || '').replace(/\D/g, '').padStart(6, '0');
  const hh = Number(tStr.slice(0, 2)) || 0;
  const mm = Number(tStr.slice(2, 4)) || 0;
  const ss = Number(tStr.slice(4, 6)) || 0;
  // Taiwan Standard Time is UTC+8
  const ts = Date.UTC(year, month - 1, day, hh - 8, mm, ss);
  return Number.isNaN(ts) ? fallbackMs : ts;
}

function parseMopsRecords(rows, source) {
  const now = Date.now();
  const out = [];
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const code = String(row['公司代號'] || row.SecuritiesCompanyCode || row.Code || '').trim();
    const company = String(row['公司名稱'] || row.CompanyName || row.Name || '').trim();
    const subject = stripHtml(row['主旨'] || row.Subject || row.Title || '');
    if (!subject) continue;

    const clause = String(row['符合條款'] || row.Clause || '').trim();
    const desc = stripHtml(row['說明'] || row.Description || '');
    const speakDate = row['發言日期'] || row.Date || row['出表日期'] || '';
    const speakTime = row['發言時間'] || row.Time || '';
    const publishedAt = parseRocDateTimeMs(speakDate, speakTime, now);

    const marketLabel = source.mopsMarket ? `${source.mopsMarket}重訊` : '重訊';
    const prefix = company
      ? `[${marketLabel}] ${company}${code ? `(${code})` : ''}：`
      : `[${marketLabel}] `;
    const title = prefix + subject;

    const summaryParts = [];
    if (clause) summaryParts.push(`符合條款：${clause}`);
    if (desc) summaryParts.push(desc);
    const summary = summaryParts.join('｜').slice(0, 260);

    const portalUrl = source.url || 'https://mops.twse.com.tw/mops/#/web/t05sr01_1';
    out.push({
      id: makeId(`${portalUrl}#${code}_${speakDate}_${speakTime}`, title),
      channel: 'web',
      title,
      summary,
      sourceName: source.name,
      sourceDomain: source.domain,
      author: '',
      url: portalUrl,
      publishedAt
    });
  }
  return out;
}

async function fetchMopsOpenApi(source) {
  if (!source.mopsApi) return [];
  const raw = await fetchWithTimeout(source.mopsApi, 'application/json');
  const rows = JSON.parse(raw);
  return parseMopsRecords(rows, source);
}

async function crawlSource(source) {
  const collected = [];
  const errors = [];

  // 0. Official TWSE / TPEx MOPS OpenAPI (Listed & OTC Material Information)
  if (source.mopsApi) {
    try {
      const rows = await fetchMopsOpenApi(source);
      collected.push(...rows);
    } catch (err) {
      errors.push(`mops-openapi: ${err.message}`);
    }
  }

  // 1. Anue JSON API
  if (source.cnyesCategory) {
    try {
      const rows = await fetchCnyesCategory(source);
      collected.push(...rows);
    } catch (err) {
      errors.push(`cnyes-api: ${err.message}`);
    }
  }

  // 2. Direct RSS Feeds
  for (const rssUrl of source.rssUrls || []) {
    try {
      const xml = await fetchWithTimeout(rssUrl, 'application/rss+xml, application/xml, text/xml');
      const rows = parseRssOrAtom(xml, source, false);
      collected.push(...rows);
      if (rows.length > 0) break;
    } catch (err) {
      errors.push(`rss(${rssUrl}): ${err.message}`);
    }
  }

  // 3. Google News Taiwan RSS (site: query)
  if (collected.length < 5 && source.gnewsQuery) {
    try {
      const gUrl =
        `https://news.google.com/rss/search?q=${encodeURIComponent(source.gnewsQuery + ' when:7d')}` +
        `&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`;
      const xml = await fetchWithTimeout(gUrl, 'application/rss+xml, application/xml, text/xml');
      const rows = parseRssOrAtom(xml, source, true);
      collected.push(...rows);
    } catch (err) {
      errors.push(`gnews: ${err.message}`);
    }
  }

  // 4. HTML Listing Fallback (when RSS + Google News returned few/no items)
  if (collected.length === 0 && source.htmlFallback) {
    try {
      const rows = await fetchHtmlListFallback(source);
      collected.push(...rows);
    } catch (err) {
      errors.push(`html: ${err.message}`);
    }
  }

  return {
    id: source.id,
    name: source.name,
    domain: source.domain,
    count: collected.length,
    ok: collected.length > 0,
    error: collected.length === 0 ? errors.join(' | ') || 'no items' : null,
    articles: collected
  };
}

async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await worker(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => next()));
  return results;
}

async function main() {
  const pool = JSON.parse(await fs.readFile(POOL_PATH, 'utf8'));
  const sources = pool.sources || [];
  const retentionDays = pool.retentionDays || 7;
  const maxArticles = pool.maxArticles || 1200;
  const now = Date.now();
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;

  console.log(`[CW Radar Crawler] Starting crawl for ${sources.length} sources...`);
  const results = await runPool(sources, CONCURRENCY, crawlSource);

  // Merge existing recent articles so brief transient site errors don't wipe prior hits
  let previousArticles = [];
  try {
    const existing = JSON.parse(await fs.readFile(OUT_PATH, 'utf8'));
    if (existing.mode === 'live' && Array.isArray(existing.articles)) {
      previousArticles = existing.articles;
    }
  } catch (_) {}

  const dedupMap = new Map();
  let freshCount = 0;
  let okSources = 0;

  for (const res of results) {
    if (res.ok) okSources++;
    for (const art of res.articles) {
      if (!art.title || !art.url) continue;
      if (art.publishedAt < cutoff) continue;
      const key = `${normalizeKey(art.title)}::${art.sourceDomain}`;
      if (!dedupMap.has(key)) {
        dedupMap.set(key, art);
        freshCount++;
      } else {
        // Enrich author/summary if the duplicate has better metadata
        const cur = dedupMap.get(key);
        if (!cur.author && art.author) cur.author = art.author;
        if (!cur.summary && art.summary) cur.summary = art.summary;
      }
    }
  }

  for (const oldArt of previousArticles) {
    if (!oldArt || !oldArt.title || (oldArt.publishedAt || 0) < cutoff) continue;
    const key = `${normalizeKey(oldArt.title)}::${oldArt.sourceDomain || ''}`;
    if (!dedupMap.has(key)) {
      dedupMap.set(key, oldArt);
    }
  }

  const finalArticles = Array.from(dedupMap.values())
    .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0))
    .slice(0, maxArticles);

  // Preserve seed mode if crawler ran in a network-isolated environment with 0 reachable sources
  const isLive = okSources > 0 && finalArticles.length > 0;
  const payload = {
    version: 1,
    mode: isLive ? 'live' : 'seed',
    generatedAt: now,
    generatedAtIso: new Date(now).toISOString(),
    okSources,
    totalSources: sources.length,
    totalArticles: finalArticles.length,
    sourceStats: results.map((r) => ({
      id: r.id,
      name: r.name,
      domain: r.domain,
      count: r.count,
      ok: r.ok,
      error: r.error
    })),
    articles: finalArticles
  };

  await fs.mkdir(path.dirname(OUT_PATH), { recursive: true });
  await fs.writeFile(OUT_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');

  console.log(
    `[CW Radar Crawler] Done: ${okSources}/${sources.length} sources OK, ${freshCount} fresh, ${finalArticles.length} total saved (mode=${payload.mode}).`
  );
}

main().catch((err) => {
  console.error('[CW Radar Crawler] Fatal error:', err);
  process.exit(1);
});
