/**
 * News Radar — Zero-Dependency Crawler Core (Node.js 22+)
 *
 * Shared by both:
 *   - scripts/fetch-news.mjs (GitHub Actions scheduled backup -> data/articles.json)
 *   - api/news.mjs (Vercel Serverless Live API -> /api/news)
 *
 * Fetches public news from data/sources_pool.json via:
 *   0. Official TWSE / TPEx MOPS OpenAPI (Listed & OTC Material Information)
 *   1. Anue (cnyes) public news JSON API
 *   2. Direct RSS / Atom feeds
 *   3. Google News Taiwan RSS (site: queries)
 *   4. Lightweight HTML listing fallback (Big5-aware)
 */

import fs from 'node:fs/promises';
import crypto from 'node:crypto';

const USER_AGENT =
  'Mozilla/5.0 (compatible; NewsRadarBot/2.3; +https://cw-news-radar.vercel.app) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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
  const m = String(raw).match(/(\d{4})[./-](\d{1,2})[./-](\d{1,2})/);
  if (m) {
    const d = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - 8 * 3600 * 1000;
    if (!Number.isNaN(d)) return d;
  }
  return fallbackMs;
}

async function fetchWithTimeout(url, accept = '*/*', timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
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

function mergeAuthor(existing, incoming) {
  const a = String(existing || '').trim();
  const b = String(incoming || '').trim();
  if (!a) return b;
  if (!b) return a;
  const aNorm = normalizeKey(a);
  const bNorm = normalizeKey(b);
  if (aNorm.includes(bNorm)) return a;
  if (bNorm.includes(aNorm)) return b;
  return `${a}、${b}`;
}

function extractGNewsSource(block) {
  const m = block.match(/<source\b([^>]*)>([\s\S]*?)<\/source>/i);
  if (!m) return { name: '', domain: '' };
  const attrs = m[1] || '';
  const name = stripHtml(m[2] || '').trim();
  const urlMatch = attrs.match(/\burl=["']([^"']+)["']/i);
  let domain = '';
  if (urlMatch && urlMatch[1]) {
    try {
      domain = new URL(decodeEntities(urlMatch[1])).hostname.replace(/^www\./, '').toLowerCase();
    } catch (_) {}
  }
  return { name, domain };
}

function isJunkGNewsTitle(title) {
  const clean = String(title || '').trim();
  if (clean.length < 6) return true;
  if (/^(?:財經|產經|證券|股市|生活|美食|旅遊|政治|社會|兩岸|國際|首頁|新聞|最新|焦點|總覽|專欄|作者|記者|商周|商業周刊|今周刊|經濟日報|工商時報|聯合報|聯合新聞網|數位時代|天下雜誌|遠見雜誌|親子天下|自由財經|自由時報|鉅亨網|食力|名廚|民報)(?:\s*[-｜|].{0,24})?$/.test(clean)) {
    return true;
  }
  if (/^(?:聯合報|經濟日報|工商時報|天下雜誌|商業周刊|今周刊|數位時代)[｜|]/.test(clean)) {
    return true;
  }
  return false;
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
      title = title.replace(/\s+-\s+[^-]{2,24}$/, '').trim();
      if (isJunkGNewsTitle(title)) continue;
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
    let author = extractByline(rawCreator, `${title} ${summary}`, source.defaultAuthor || '');
    if (source.forceAuthor && source.defaultAuthor) {
      author = mergeAuthor(author, source.defaultAuthor);
    }

    let sourceName = source.name || '';
    let sourceDomain = (source.domain || '').trim().toLowerCase();
    if (isGoogleNews && (!sourceDomain || !sourceName || sourceName === '不限網站')) {
      const gSrc = extractGNewsSource(block);
      if (!sourceDomain && gSrc.domain) sourceDomain = gSrc.domain;
      if ((!sourceName || sourceName === '不限網站') && gSrc.name) sourceName = gSrc.name;
    }

    items.push({
      id: makeId(link, title),
      channel: source.channel || 'web',
      title,
      summary,
      sourceName: sourceName || sourceDomain || '公開媒體',
      sourceDomain,
      author,
      url: link,
      publishedAt
    });
  }
  return items;
}

async function fetchCnyesCategory(source, timeoutMs) {
  const cat = source.cnyesCategory;
  if (!cat) return [];
  const apiUrl = `https://api.cnyes.com/media/api/v1/newslist/category/${encodeURIComponent(cat)}?limit=30`;
  const raw = await fetchWithTimeout(apiUrl, 'application/json', timeoutMs);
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

async function fetchHtmlListFallback(source, timeoutMs) {
  const html = await fetchWithTimeout(source.url, 'text/html,application/xhtml+xml', timeoutMs);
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

async function fetchMopsOpenApi(source, timeoutMs) {
  if (!source.mopsApi) return [];
  const raw = await fetchWithTimeout(source.mopsApi, 'application/json', timeoutMs);
  const rows = JSON.parse(raw);
  return parseMopsRecords(rows, source);
}

async function crawlSource(source, timeoutMs) {
  const collected = [];
  const errors = [];

  if (source.mopsApi) {
    try {
      const rows = await fetchMopsOpenApi(source, timeoutMs);
      collected.push(...rows);
    } catch (err) {
      errors.push(`mops-openapi: ${err.message}`);
    }
  }

  if (source.cnyesCategory) {
    try {
      const rows = await fetchCnyesCategory(source, timeoutMs);
      collected.push(...rows);
    } catch (err) {
      errors.push(`cnyes-api: ${err.message}`);
    }
  }

  for (const rssUrl of source.rssUrls || []) {
    try {
      const xml = await fetchWithTimeout(rssUrl, 'application/rss+xml, application/xml, text/xml', timeoutMs);
      const rows = parseRssOrAtom(xml, source, false);
      collected.push(...rows);
      if (rows.length > 0) break;
    } catch (err) {
      errors.push(`rss(${rssUrl}): ${err.message}`);
    }
  }

  if (collected.length < 5 && source.gnewsQuery) {
    try {
      const gUrl =
        `https://news.google.com/rss/search?q=${encodeURIComponent(source.gnewsQuery + ' when:7d')}` +
        `&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`;
      const xml = await fetchWithTimeout(gUrl, 'application/rss+xml, application/xml, text/xml', timeoutMs);
      const rows = parseRssOrAtom(xml, source, true);
      collected.push(...rows);
    } catch (err) {
      errors.push(`gnews: ${err.message}`);
    }
  }

  if (collected.length === 0 && source.htmlFallback) {
    try {
      const rows = await fetchHtmlListFallback(source, timeoutMs);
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

function isSafePublicAuthorUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (!host || !host.includes('.')) return false;
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) {
      return false;
    }
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':')) return false;
    return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host);
  } catch (_) {
    return false;
  }
}

async function fetchAuthorPageHtml(reporter, timeoutMs, cutoff) {
  if (!isSafePublicAuthorUrl(reporter.authorUrl)) return [];
  const html = await fetchWithTimeout(reporter.authorUrl, 'text/html,application/xhtml+xml', timeoutMs);
  const out = [];
  const seen = new Set();
  const anchorRe = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const baseHost = new URL(reporter.authorUrl).hostname.replace(/^www\./, '').toLowerCase();
  const targetDomain = (reporter.siteDomain || baseHost).trim().toLowerCase().replace(/^www\./, '');
  const now = Date.now();
  let m;

  while ((m = anchorRe.exec(html)) !== null && out.length < 20) {
    let href = decodeEntities(m[1]).trim();
    const title = stripHtml(m[2]);
    if (!href || title.length < 10 || title.length > 140) continue;
    if (/^(javascript:|mailto:|tel:)/i.test(href)) continue;

    try {
      href = new URL(href, reporter.authorUrl).toString();
    } catch (_) {
      continue;
    }

    const host = new URL(href).hostname.replace(/^www\./, '').toLowerCase();
    if (targetDomain && !host.endsWith(targetDomain)) continue;
    if (/\/(login|register|member|privacy|about|contact|tag|search|category|author|authors|reporter|subscribe)\b/i.test(href)) {
      continue;
    }

    const nearby = html.slice(Math.max(0, m.index - 280), Math.min(html.length, m.index + 380));
    const dateMatch = nearby.match(/20\d{2}[./-]\d{1,2}[./-]\d{1,2}/);
    if (!dateMatch) continue;
    const publishedAt = parseDateMs(dateMatch[0], 0);
    if (!publishedAt || publishedAt < cutoff || publishedAt > now + 24 * 60 * 60 * 1000) continue;

    const dedup = normalizeKey(title);
    if (seen.has(dedup)) continue;
    seen.add(dedup);

    out.push({
      id: makeId(href, title),
      channel: 'reporter',
      title,
      summary: '',
      sourceName: reporter.siteName || targetDomain || '公開媒體',
      sourceDomain: targetDomain,
      author: reporter.name,
      url: href,
      publishedAt
    });
  }
  return out;
}

function buildReporterGnewsQuery(name, domain, explicitQuery = '') {
  if (explicitQuery && String(explicitQuery).trim()) {
    return String(explicitQuery).trim();
  }
  const cleanName = String(name || '').trim();
  const cleanDomain = String(domain || '').trim().toLowerCase();
  const quotedName = `"${cleanName}"`;

  if (!cleanDomain) {
    return quotedName;
  }
  if (cleanDomain === 'ctee.com.tw' || cleanDomain.endsWith('.ctee.com.tw')) {
    return `site:${cleanDomain} "工商時報 ${cleanName}"`;
  }
  if (
    cleanDomain === 'udn.com' ||
    cleanDomain.endsWith('.udn.com') ||
    cleanDomain === 'ltn.com.tw' ||
    cleanDomain.endsWith('.ltn.com.tw') ||
    cleanDomain === 'news.cnyes.com'
  ) {
    return `site:${cleanDomain} "記者${cleanName}"`;
  }
  if (cleanDomain === 'cna.com.tw' || cleanDomain.endsWith('.cna.com.tw')) {
    return `site:${cleanDomain} "中央社記者${cleanName}"`;
  }
  if (cleanDomain === 'vogue.com.tw' || cleanDomain.endsWith('.vogue.com.tw')) {
    return `site:${cleanDomain}/article ${quotedName}`;
  }
  return `site:${cleanDomain} ${quotedName}`;
}

export async function crawlReporter(reporter, timeoutMs = 6000, cutoff = 0) {
  const name = String(reporter?.name || '').trim();
  const domain = String(reporter?.siteDomain || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split('/')[0];
  const siteName = String(reporter?.siteName || '').trim();
  const authorUrl = String(reporter?.authorUrl || '').trim();

  if (!name) {
    return { id: reporter?.id || '', name: '', domain, count: 0, ok: false, error: 'empty name', articles: [] };
  }

  const collected = [];
  const errors = [];
  const gnewsQuery = buildReporterGnewsQuery(name, domain, reporter.gnewsQuery);

  const syntheticSource = {
    name: siteName && siteName !== '不限網站' ? siteName : domain || '公開媒體',
    domain,
    defaultAuthor: name,
    forceAuthor: true,
    channel: 'reporter'
  };

  try {
    const gUrl =
      `https://news.google.com/rss/search?q=${encodeURIComponent(gnewsQuery + ' when:7d')}` +
      `&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`;
    const xml = await fetchWithTimeout(gUrl, 'application/rss+xml, application/xml, text/xml', timeoutMs);
    const rows = parseRssOrAtom(xml, syntheticSource, true);
    collected.push(...rows);
  } catch (err) {
    errors.push(`gnews: ${err.message}`);
  }

  if (collected.length < 3 && authorUrl && isSafePublicAuthorUrl(authorUrl)) {
    try {
      const htmlRows = await fetchAuthorPageHtml(
        { name, siteName, siteDomain: domain, authorUrl },
        timeoutMs,
        cutoff
      );
      collected.push(...htmlRows);
    } catch (err) {
      errors.push(`author-html: ${err.message}`);
    }
  }

  const filtered = cutoff > 0 ? collected.filter((a) => (a.publishedAt || 0) >= cutoff) : collected;

  return {
    id: reporter.id || `rep_${normalizeKey(name)}`,
    name,
    domain,
    count: filtered.length,
    ok: filtered.length > 0,
    error: filtered.length === 0 ? errors.join(' | ') || 'no items' : null,
    articles: filtered
  };
}

export async function crawlReportersList(
  reporters,
  { concurrency = 4, timeoutMs = 6000, retentionDays = 7 } = {}
) {
  const list = Array.isArray(reporters) ? reporters : [];
  const now = Date.now();
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  if (list.length === 0) {
    return {
      okReporters: 0,
      totalReporters: 0,
      reporterStats: [],
      articles: []
    };
  }

  const results = await runPool(list, concurrency, (rep) => crawlReporter(rep, timeoutMs, cutoff));
  const dedupMap = new Map();
  let okReporters = 0;

  for (const res of results) {
    if (res.ok) okReporters++;
    for (const art of res.articles) {
      if (!art.title || !art.url) continue;
      if ((art.publishedAt || 0) < cutoff) continue;
      const key = `${normalizeKey(art.title)}::${art.sourceDomain || ''}`;
      if (!dedupMap.has(key)) {
        dedupMap.set(key, art);
      } else {
        const cur = dedupMap.get(key);
        cur.author = mergeAuthor(cur.author, art.author);
        if (!cur.summary && art.summary) cur.summary = art.summary;
      }
    }
  }

  const articles = Array.from(dedupMap.values()).sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
  return {
    okReporters,
    totalReporters: list.length,
    reporterStats: results.map((r) => ({
      id: r.id,
      name: r.name,
      domain: r.domain,
      count: r.count,
      ok: r.ok,
      error: r.error
    })),
    articles
  };
}

export async function crawlAllSources({
  poolPath,
  baselinePath = null,
  previousArticles = [],
  concurrency = 8,
  reporterConcurrency = 4,
  timeoutMs = 8000,
  sourceTag = 'vercel-api'
}) {
  const pool = JSON.parse(await fs.readFile(poolPath, 'utf8'));
  const sources = pool.sources || [];
  const reporters = pool.reporters || [];
  const retentionDays = pool.retentionDays || 7;
  const maxArticles = pool.maxArticles || 2000;
  const now = Date.now();
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;

  const [results, reporterResults] = await Promise.all([
    runPool(sources, concurrency, (src) => crawlSource(src, timeoutMs)),
    reporters.length > 0
      ? runPool(reporters, reporterConcurrency, (rep) => crawlReporter(rep, Math.min(timeoutMs, 6500), cutoff))
      : Promise.resolve([])
  ]);

  let baseline = Array.isArray(previousArticles) ? previousArticles : [];
  if (baseline.length === 0 && baselinePath) {
    try {
      const existing = JSON.parse(await fs.readFile(baselinePath, 'utf8'));
      if (existing.mode === 'live' && Array.isArray(existing.articles)) {
        baseline = existing.articles;
      }
    } catch (_) {}
  }

  const dedupMap = new Map();
  let freshCount = 0;
  let okSources = 0;
  let okReporters = 0;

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
        const cur = dedupMap.get(key);
        cur.author = mergeAuthor(cur.author, art.author);
        if (!cur.summary && art.summary) cur.summary = art.summary;
      }
    }
  }

  for (const res of reporterResults) {
    if (res.ok) okReporters++;
    for (const art of res.articles) {
      if (!art.title || !art.url) continue;
      if (art.publishedAt < cutoff) continue;
      const key = `${normalizeKey(art.title)}::${art.sourceDomain || ''}`;
      if (!dedupMap.has(key)) {
        dedupMap.set(key, art);
        freshCount++;
      } else {
        const cur = dedupMap.get(key);
        cur.author = mergeAuthor(cur.author, art.author);
        if (!cur.summary && art.summary) cur.summary = art.summary;
      }
    }
  }

  for (const oldArt of baseline) {
    if (!oldArt || !oldArt.title || (oldArt.publishedAt || 0) < cutoff) continue;
    const key = `${normalizeKey(oldArt.title)}::${oldArt.sourceDomain || ''}`;
    if (!dedupMap.has(key)) {
      dedupMap.set(key, oldArt);
    } else {
      const cur = dedupMap.get(key);
      cur.author = mergeAuthor(cur.author, oldArt.author);
      if (!cur.summary && oldArt.summary) cur.summary = oldArt.summary;
    }
  }

  const allSorted = Array.from(dedupMap.values())
    .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
  let finalArticles;
  if (allSorted.length <= maxArticles) {
    finalArticles = allSorted;
  } else {
    const isAuthored = (a) => a.channel === 'reporter' || Boolean(a.author && a.author.trim());
    const authored = allSorted.filter(isAuthored);
    const general = allSorted.filter((a) => !isAuthored(a));
    const keptAuthored = authored.slice(0, Math.min(authored.length, Math.floor(maxArticles * 0.5)));
    const remainingSlots = Math.max(0, maxArticles - keptAuthored.length);
    finalArticles = [...keptAuthored, ...general.slice(0, remainingSlots)]
      .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
  }

  const isLive = (okSources > 0 || okReporters > 0) && finalArticles.length > 0;
  return {
    version: 1,
    mode: isLive ? 'live' : 'seed',
    source: sourceTag,
    generatedAt: now,
    generatedAtIso: new Date(now).toISOString(),
    okSources,
    totalSources: sources.length,
    okReporters,
    totalReporters: reporters.length,
    freshCount,
    totalArticles: finalArticles.length,
    sourceStats: results.map((r) => ({
      id: r.id,
      name: r.name,
      domain: r.domain,
      count: r.count,
      ok: r.ok,
      error: r.error
    })),
    reporterStats: reporterResults.map((r) => ({
      id: r.id,
      name: r.name,
      domain: r.domain,
      count: r.count,
      ok: r.ok,
      error: r.error
    })),
    articles: finalArticles
  };
}
