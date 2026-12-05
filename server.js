// node server.js  ->  UI: http://localhost:3000
//   JSON  : /home.json          (hero, india-top-10, search cards... - the API rows are NOT in it)
//   API   : /api/sections       (all 8 rows)   |   /api/<row-id>   (one row, e.g. /api/top-picks)
//   Scraper: /api/scraped       (all scraped items) | /api/scrape (trigger refresh)
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 3000;
const TMDB_API_KEY = process.env.TMDB_KEY || 'e6333b32409e02a4a6eba6fb7ff866bb';

/* ---------- TMDB ID Resolver & Cache ---------- */
const CACHE_FILE = path.join(__dirname, 'imdb_to_tmdb_cache.json');
let IMDB_TO_TMDB_CACHE = {};

try {
  if (fs.existsSync(CACHE_FILE)) {
    IMDB_TO_TMDB_CACHE = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
    console.log(`[TMDB Cache] Loaded ${Object.keys(IMDB_TO_TMDB_CACHE).length} cached ID mappings.`);
  }
} catch (e) {
  console.warn('[TMDB Cache] Could not load cache:', e.message);
}

let cacheDirty = false;
function saveCache(force = false) {
  if (!force && !cacheDirty) return;
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(IMDB_TO_TMDB_CACHE, null, 2), 'utf-8');
    cacheDirty = false;
  } catch (e) {
    console.warn('[TMDB Cache] Could not save cache:', e.message);
  }
}

const IN_FLIGHT_TMDB = new Map();

async function fetchJsonWithTimeout(url, timeoutMs = 5000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  return await res.json();
}

async function resolveTmdbId(playid, title, contentType, year, fallbackId) {
  if (!playid) return fallbackId;

  // Check cache first
  if (IMDB_TO_TMDB_CACHE[playid]) {
    return IMDB_TO_TMDB_CACHE[playid];
  }

  // Deduplicate concurrent lookups for the same playid
  if (IN_FLIGHT_TMDB.has(playid)) {
    return await IN_FLIGHT_TMDB.get(playid);
  }

  const lookupPromise = (async () => {
    // 1. Try TMDB find by IMDb external ID (e.g. tt36893729)
    if (/^tt\d+/i.test(playid)) {
      try {
        const url = `https://api.themoviedb.org/3/find/${playid}?api_key=${TMDB_API_KEY}&external_source=imdb_id`;
        const data = await fetchJsonWithTimeout(url, 5000);
        if (data) {
          const results = [...(data.movie_results || []), ...(data.tv_results || [])];
          if (results.length > 0 && results[0].id) {
            const tmdbId = results[0].id;
            IMDB_TO_TMDB_CACHE[playid] = tmdbId;
            cacheDirty = true;
            return tmdbId;
          }
        }
      } catch (err) {
        console.warn(`[TMDB Find] Error for ${playid}: ${err.message}`);
      }
    }

    // 2. Fallback: Search TMDB by clean title
    if (title) {
      try {
        const cleanTitle = title.replace(/\(.*?\)/g, '').trim();
        const mediaType = contentType === 'TV Show' ? 'tv' : 'movie';
        const yearParam = year ? (mediaType === 'tv' ? `&first_air_date_year=${year}` : `&primary_release_year=${year}`) : '';
        const url = `https://api.themoviedb.org/3/search/${mediaType}?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(cleanTitle)}${yearParam}`;
        const data = await fetchJsonWithTimeout(url, 5000);
        if (data && data.results && data.results.length > 0 && data.results[0].id) {
          const tmdbId = data.results[0].id;
          IMDB_TO_TMDB_CACHE[playid] = tmdbId;
          cacheDirty = true;
          return tmdbId;
        }
      } catch (err) {
        console.warn(`[TMDB Search] Error for ${title}: ${err.message}`);
      }
    }

    // 3. Fallback to original numeric id
    return fallbackId;
  })();

  IN_FLIGHT_TMDB.set(playid, lookupPromise);
  try {
    return await lookupPromise;
  } finally {
    IN_FLIGHT_TMDB.delete(playid);
  }
}

async function convertCardsBatch(cards, concurrency = 10) {
  if (!cards || !cards.length) return;
  const pending = cards.filter(c => c.playid && !IMDB_TO_TMDB_CACHE[c.playid]);
  if (pending.length > 0) {
    console.log(`[TMDB Converter] Converting ${pending.length} un-cached IDs of ${cards.length} total cards...`);
  }

  let idx = 0;
  async function worker() {
    while (idx < cards.length) {
      const current = cards[idx++];
      if (!current) break;
      if (current.playid) {
        current.id = await resolveTmdbId(current.playid, current.title, current.contentType, current.year, current.id);
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, cards.length) }, () => worker());
  await Promise.all(workers);
  saveCache();
}

/* ---------- Play4U Scraper Configuration & Implementation ---------- */
const ROW_SOURCES = {
  'netflix-originals': 'https://play4u.org/?cat=latest',
  'recommended-movies': 'https://play4u.org/?type=movie',
  'popular-trending': 'https://play4u.org/?industry=bollywood',
  'top-picks': 'https://play4u.org/',
  'action-thrillers': 'https://play4u.org/?genre=action',
  'scifi-fantasy': 'https://play4u.org/?type=series',
  'critically-acclaimed': 'https://play4u.org/?cat=latest',
  'animation-family': 'https://play4u.org/?genre=animation',
};

const SCRAPER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Referer': 'https://play4u.org/',
};

function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ');
}

// Fallback local paths if offline or remote is unreachable
const LOCAL_FALLBACK_PATHS = [
  path.join(__dirname, 'myweb.html'),
  '/home/batz/Desktop/ad blocerb/myweb.html',
];

function parseCardsFromHTML(htmlContent, sourceUrl = 'https://play4u.org') {
  const cards = [];
  const cardRegex = /<article\b[^>]*class="[^"]*poster-card[^"]*"[^>]*>([\s\S]*?)<\/article>/gi;
  let match;

  while ((match = cardRegex.exec(htmlContent)) !== null) {
    const cardTag = match[0].slice(0, match[0].indexOf('>') + 1);
    const cardInner = match[1];

    const getAttr = (tag, attr) => {
      const m = tag.match(new RegExp(attr + '="([^"]*)"', 'i'));
      return m ? decodeHtmlEntities(m[1].trim()) : '';
    };

    let title = getAttr(cardTag, 'data-title');
    if (!title) {
      const nameMatch = cardInner.match(/<[^>]*class="[^"]*poster-name[^"]*"[^>]*>([\s\S]*?)<\/[^>]+>/i);
      title = nameMatch ? decodeHtmlEntities(nameMatch[1].replace(/<[^>]+>/g, '').trim()) : '';
    }
    if (!title) continue;

    const yearStr = getAttr(cardTag, 'data-year');
    const year = parseInt(yearStr, 10) || new Date().getFullYear();

    const genresAttr = getAttr(cardTag, 'data-genres');
    const genres = genresAttr
      ? genresAttr.split(',').map(g => g.trim()).filter(Boolean).map(g => g.charAt(0).toUpperCase() + g.slice(1).toLowerCase())
      : [];

    const linkMatch =
      cardInner.match(/<a\b[^>]*class="[^"]*poster-link[^"]*"[^>]*href="([^"]*)"/i) ||
      cardInner.match(/<a\b[^>]*href="([^"]*)"/i);
    const href = linkMatch ? linkMatch[1].trim() : '';

    const imgMatch = cardInner.match(/<img\b[^>]*src="([^"]*)"/i);
    let image = imgMatch ? imgMatch[1].trim() : '';
    if (image.startsWith('//')) image = 'https:' + image;

    const ageMatch = cardInner.match(/<[^>]*class="[^"]*badge-age[^"]*"[^>]*>([\s\S]*?)<\/[^>]+>/i);
    const rating = ageMatch ? decodeHtmlEntities(ageMatch[1].replace(/<[^>]+>/g, '').trim()) : 'U/A 13+';

    let contentType = 'Movie';
    if (href.includes('/series/') || sourceUrl.includes('type=series')) {
      contentType = 'TV Show';
    } else if (href.includes('/watch/') || sourceUrl.includes('type=movie')) {
      contentType = 'Movie';
    }

    const idMatch = href.match(/tt(\d+)/i);
    const playid = idMatch ? idMatch[0] : (href.match(/\/watch\/([^\/?#]+)/)?.[1] || href.match(/\/series\/([^\/?#]+)/)?.[1] || '');
    const fallbackId = idMatch
      ? parseInt(idMatch[1], 10)
      : Math.abs([...(href || title)].reduce((a, c) => ((a << 5) - a + c.charCodeAt(0)) | 0, 0));

    // Use cached TMDB ID immediately if already resolved
    const id = (playid && IMDB_TO_TMDB_CACHE[playid]) ? IMDB_TO_TMDB_CACHE[playid] : fallbackId;

    const hue = [...String(title || id)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);

    // Exact server JSON format with playid added: id (TMDB), title, contentType, genres, rating, year, hue, image, playid
    cards.push({
      id,
      title,
      contentType,
      genres,
      rating,
      year,
      hue,
      image,
      playid,
    });
  }

  return cards;
}

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function fetchSourceHTML(source, retries = 2) {
  if (source.startsWith('http://') || source.startsWith('https://')) {
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(source, {
          headers: SCRAPER_HEADERS,
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          const err = new Error(`HTTP error ${res.status}`);
          if (attempt < retries && (res.status >= 500 || res.status === 429)) {
            lastErr = err;
            const retryAfterSec = parseInt(res.headers.get('retry-after') || '', 10);
            const waitMs = res.status === 429
              ? Math.min((Number.isFinite(retryAfterSec) ? retryAfterSec * 1000 : 1200 * (attempt + 1)), 5000)
              : 400 * (attempt + 1);
            await delay(waitMs);
            continue;
          }
          throw err;
        }
        return await res.text();
      } catch (err) {
        lastErr = err;
        if (attempt < retries) {
          await delay(500 * (attempt + 1));
          continue;
        }
      }
    }
    throw lastErr;
  } else if (fs.existsSync(source)) {
    return fs.readFileSync(source, 'utf-8');
  }
  throw new Error(`File or URL not found: ${source}`);
}

// Scrape page 1, and if cards finish on page 1, scrape page 2 and beyond; return all cards with no limits
async function scrapeUrlWithPagination(baseUrl, maxPages = 2) {
  const seenIds = new Set();
  const collected = [];

  for (let page = 1; page <= maxPages; page++) {
    const pageUrl = page === 1
      ? baseUrl
      : (baseUrl.includes('?') ? `${baseUrl}&page=${page}` : `${baseUrl}?page=${page}`);

    try {
      const html = await fetchSourceHTML(pageUrl);
      const cards = parseCardsFromHTML(html, pageUrl);
      if (!cards || cards.length === 0) break; // Finished: no cards on this page

      let addedThisPage = 0;
      for (const card of cards) {
        const uniqueKey = card.playid || card.id;
        if (!seenIds.has(uniqueKey)) {
          seenIds.add(uniqueKey);
          collected.push(card);
          addedThisPage++;
        }
      }
      if (addedThisPage === 0) break; // No new cards found
    } catch (err) {
      console.warn(`[Play4U Scraper] Remote fetch failed for ${pageUrl}: ${err.message}`);
      break;
    }
  }

  return collected;
}

let ALL_SCRAPED_ITEMS = [];
let activeScrapePromise = null;
let initialReadyPromise = null;
let resolveInitialReady = null;
let retryTimer = null;
let retryAttempt = 0;

/* ---------- Persistent Play4U Disk Cache & Pre-Serialized Responses ---------- */
const DATA_CACHE_FILE = path.join(__dirname, 'play4u_cache.json');
const REFRESH_COOLDOWN_MS = Number(process.env.REFRESH_COOLDOWN_MS || 10000);
let lastScrapeAt = 0;
let CACHED_SECTIONS_JSON = '';
let CACHED_SCRAPED_JSON = '';
const CACHED_ROW_JSON = new Map();

function rebuildResponseCache() {
  CACHED_SECTIONS_JSON = JSON.stringify(API_ROWS);
  const scraped = ALL_SCRAPED_ITEMS.length ? ALL_SCRAPED_ITEMS : API_ROWS.flatMap(r => r.items);
  CACHED_SCRAPED_JSON = JSON.stringify(scraped);
  for (const row of API_ROWS) {
    CACHED_ROW_JSON.set(row.id, JSON.stringify(row));
  }
}

let saveDataCacheQueue = Promise.resolve();
function saveDataCache() {
  saveDataCacheQueue = saveDataCacheQueue.then(async () => {
    try {
      const rows = {};
      for (const row of API_ROWS) {
        rows[row.id] = row.items;
      }
      const payload = JSON.stringify({
        updatedAt: lastScrapeAt || Date.now(),
        items: ALL_SCRAPED_ITEMS,
        rows,
      });
      const tmpFile = `${DATA_CACHE_FILE}.tmp`;
      await fs.promises.writeFile(tmpFile, payload, 'utf-8');
      await fs.promises.rename(tmpFile, DATA_CACHE_FILE);
    } catch (e) {
      console.warn('[Play4U Cache] Could not save data cache:', e.message);
    }
  });
  return saveDataCacheQueue;
}

function applyCachedTmdbIds(cards) {
  for (const card of cards) {
    if (card.playid && IMDB_TO_TMDB_CACHE[card.playid]) {
      card.id = IMDB_TO_TMDB_CACHE[card.playid];
    }
  }
}

function commitScrapedData(nextItems, nextRowResults) {
  ALL_SCRAPED_ITEMS = nextItems;
  for (const row of API_ROWS) {
    if (nextRowResults[row.id] && nextRowResults[row.id].length > 0) {
      row.items = nextRowResults[row.id];
    } else if (nextItems.length > 0 && row.items.length === 0) {
      if (row.id === 'animation-family') {
        const anim = nextItems.filter(i => i.genres.some(g => /animation|family|comedy/i.test(g)));
        if (anim.length > 0) row.items = anim;
      } else if (row.id === 'scifi-fantasy') {
        const tv = nextItems.filter(i => i.contentType === 'TV Show');
        if (tv.length > 0) row.items = tv;
      } else if (row.id === 'recommended-movies') {
        const movies = nextItems.filter(i => i.contentType === 'Movie');
        if (movies.length > 0) row.items = movies;
      } else {
        row.items = nextItems;
      }
    }
  }
  lastScrapeAt = Date.now();
  rebuildResponseCache();
  if (resolveInitialReady) {
    resolveInitialReady();
    resolveInitialReady = null;
    initialReadyPromise = null;
  }
}

function loadDataCache() {
  try {
    if (!fs.existsSync(DATA_CACHE_FILE)) return false;
    const raw = JSON.parse(fs.readFileSync(DATA_CACHE_FILE, 'utf-8'));
    if (!raw || !Array.isArray(raw.items) || raw.items.length === 0) return false;
    applyCachedTmdbIds(raw.items);
    const cachedRows = raw.rows && typeof raw.rows === 'object' ? raw.rows : {};
    for (const rowId of Object.keys(cachedRows)) {
      if (Array.isArray(cachedRows[rowId])) {
        applyCachedTmdbIds(cachedRows[rowId]);
      }
    }
    commitScrapedData(raw.items, cachedRows);
    if (raw.updatedAt) lastScrapeAt = Number(raw.updatedAt) || Date.now();
    console.log(`[Play4U Cache] Loaded ${ALL_SCRAPED_ITEMS.length} cached items from disk.`);
    return true;
  } catch (e) {
    console.warn('[Play4U Cache] Could not load data cache:', e.message);
    return false;
  }
}

function triggerBackgroundRefresh() {
  if (activeScrapePromise) return;
  if (hasScrapedData() && (Date.now() - lastScrapeAt) < REFRESH_COOLDOWN_MS) return;
  scrapeAllRows().catch(err => {
    console.warn('[Play4U Scraper] Background refresh failed:', err.message);
  });
}

async function runScrapeAllRows() {
  console.log('[Play4U Scraper] Scraping row pages with pagination from play4u.org...');
  const nextRowResults = {};
  const globalSeenIds = new Set();
  const nextItems = [];

  // Deduplicate identical source URLs and scrape with bounded concurrency to avoid 429 rate-limits
  const rowEntries = Object.entries(ROW_SOURCES);
  const uniqueUrls = [...new Set(rowEntries.map(([, url]) => url))];
  const urlResults = new Map();

  let urlIdx = 0;
  async function scrapeWorker() {
    while (urlIdx < uniqueUrls.length) {
      const baseUrl = uniqueUrls[urlIdx++];
      if (!baseUrl) break;
      try {
        const items = await scrapeUrlWithPagination(baseUrl, 2);
        urlResults.set(baseUrl, items);
      } catch (err) {
        console.warn(`[Play4U Scraper] Error scraping URL '${baseUrl}': ${err.message}`);
        urlResults.set(baseUrl, []);
      }
    }
  }

  const workerCount = Math.min(3, uniqueUrls.length);
  await Promise.all(Array.from({ length: workerCount }, () => scrapeWorker()));

  for (const [rowId, baseUrl] of rowEntries) {
    const sourceItems = urlResults.get(baseUrl) || [];
    const items = sourceItems.map(item => ({ ...item, genres: [...item.genres] }));
    nextRowResults[rowId] = items;
    for (const item of items) {
      const uniqueKey = item.playid || item.id;
      if (!globalSeenIds.has(uniqueKey)) {
        globalSeenIds.add(uniqueKey);
        nextItems.push(item);
      }
    }
    console.log(`[Play4U Scraper] Row '${rowId}' fetched ${items.length} cards from ${baseUrl} (+page=2)`);
  }

  // If remote fetch returned 0 items overall, try local fallback
  if (nextItems.length === 0) {
    for (const localPath of LOCAL_FALLBACK_PATHS) {
      if (fs.existsSync(localPath)) {
        try {
          console.log(`[Play4U Scraper] Using local fallback: ${localPath}`);
          const html = fs.readFileSync(localPath, 'utf-8');
          const cards = parseCardsFromHTML(html, 'https://play4u.org');
          for (const card of cards) {
            const uniqueKey = card.playid || card.id;
            if (!globalSeenIds.has(uniqueKey)) {
              globalSeenIds.add(uniqueKey);
              nextItems.push(card);
            }
          }
          if (nextItems.length > 0) break;
        } catch (e) {
          console.warn(`[Play4U Scraper] Failed to read fallback ${localPath}: ${e.message}`);
        }
      }
    }
  }

  if (nextItems.length === 0) {
    console.warn('[Play4U Scraper] Scraped 0 items from Play4U and local fallbacks.');
    if (resolveInitialReady) {
      resolveInitialReady();
      resolveInitialReady = null;
      initialReadyPromise = null;
    }
    retryAttempt++;
    const retryDelay = Math.min(10000 * retryAttempt, 60000);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => scrapeAllRows(), retryDelay);
    retryTimer.unref?.();
    return;
  }

  retryAttempt = 0;
  clearTimeout(retryTimer);

  // Resolve uncached TMDB IDs (wait up to 2.5s before serving API rows, finish any remainder in background)
  console.log(`[Play4U Scraper] Resolving TMDB IDs for ${nextItems.length} items...`);
  const tmdbPromise = convertCardsBatch(nextItems).then(() => {
    for (const rowId of Object.keys(nextRowResults)) {
      applyCachedTmdbIds(nextRowResults[rowId]);
    }
    applyCachedTmdbIds(ALL_SCRAPED_ITEMS);
  });

  await Promise.race([tmdbPromise, delay(2500)]);
  for (const rowId of Object.keys(nextRowResults)) {
    applyCachedTmdbIds(nextRowResults[rowId]);
  }
  commitScrapedData(nextItems, nextRowResults);
  saveDataCache();
  console.log(`[Play4U Scraper] Ready with ${nextItems.length} unique items across all rows.`);

  // Ensure any remaining background TMDB lookups finish and persist updated IDs to cache
  await tmdbPromise;
  rebuildResponseCache();
  await saveDataCache();
  console.log(`[Play4U Scraper] Finished loading all cards. Total unique items across all rows: ${ALL_SCRAPED_ITEMS.length}`);
}

function scrapeAllRows() {
  if (activeScrapePromise) return activeScrapePromise;
  if (!hasScrapedData() && !initialReadyPromise) {
    initialReadyPromise = new Promise(resolve => {
      resolveInitialReady = resolve;
    });
  }
  activeScrapePromise = runScrapeAllRows().finally(() => {
    activeScrapePromise = null;
  });
  return activeScrapePromise;
}

function hasScrapedData() {
  return ALL_SCRAPED_ITEMS.length > 0 || API_ROWS.some(r => r.items && r.items.length > 0);
}

async function waitForInitialData(maxWaitMs = 4500) {
  if (hasScrapedData()) return;
  const pending = initialReadyPromise || activeScrapePromise;
  if (!pending) return;
  await Promise.race([pending, delay(maxWaitMs)]);
}

/* ---------- API data containers (data populated ONLY from Play4U scraping) ---------- */
const API_ROWS = [
  { "id": "top-picks", "title": "Today’s Top Picks for You", "layout": "horizontalPosterCarousel", "items": [] },
  { "id": "netflix-originals", "title": "Only on Netflix", "layout": "horizontalPosterCarousel", "items": [] },
  { "id": "recommended-movies", "title": "Recommended Movies", "layout": "largePosterCarousel", "items": [] },
  { "id": "popular-trending", "title": "Popular & Trending Now", "layout": "horizontalPosterCarousel", "items": [] },
  { "id": "critically-acclaimed", "title": "Critically Acclaimed Hits", "layout": "horizontalPosterCarousel", "items": [] },
  { "id": "action-thrillers", "title": "Blockbuster Action & Thrillers", "layout": "horizontalPosterCarousel", "items": [] },
  { "id": "scifi-fantasy", "title": "Sci-Fi & Fantasy Epics", "layout": "horizontalPosterCarousel", "items": [] },
  { "id": "animation-family", "title": "Animation & Family Favorites", "layout": "horizontalPosterCarousel", "items": [] }
];

const API_IDS = API_ROWS.map(r => r.id);

const HTML = ['apple-tv-home.html', 'text/html; charset=utf-8'];
const JSN = ['apple_tv_home_fake_data.json', 'application/json; charset=utf-8'];
const FILES = { '/': HTML, '/apple-tv-home.html': HTML, '/home.json': JSN, '/apple_tv_home_fake_data.json': JSN };
const send = (res, code, type, body) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-cache' }); res.end(body); };
const sendJSON = (res, code, obj) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(obj));

// Load persisted Play4U cache immediately before accepting connections
loadDataCache();

http.createServer(async (req, res) => {
  try {
    res.setHeader('Access-Control-Allow-Origin', '*');           // lets the html be hosted elsewhere
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, HEAD');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const url = new URL(req.url, 'http://localhost').pathname.replace(/(.)\/+$/, '$1');

    // Trigger manual refresh of scraper
    if (url === '/api/scrape') {
      await scrapeAllRows();
      return sendJSON(res, 200, { success: true, count: ALL_SCRAPED_ITEMS.length, timestamp: new Date() });
    }

    // View all scraped items in server json format (instant cached response + background refresh)
    if (url === '/api/scraped') {
      if (hasScrapedData()) {
        triggerBackgroundRefresh();
        return send(res, 200, 'application/json; charset=utf-8', CACHED_SCRAPED_JSON || JSON.stringify(ALL_SCRAPED_ITEMS));
      }
      await waitForInitialData();
      return sendJSON(res, 200, ALL_SCRAPED_ITEMS.length ? ALL_SCRAPED_ITEMS : API_ROWS.flatMap(r => r.items));
    }

    if (url === '/api/sections') {
      if (hasScrapedData()) {
        triggerBackgroundRefresh();
        return send(res, 200, 'application/json; charset=utf-8', CACHED_SECTIONS_JSON || JSON.stringify(API_ROWS));
      }
      await waitForInitialData();
      return sendJSON(res, 200, API_ROWS);
    }
    if (url === '/api/status') {
      const isScraped = hasScrapedData();
      return sendJSON(res, 200, {
        status: isScraped ? 'ok' : 'scraping',
        ready: isScraped,
        refreshing: Boolean(activeScrapePromise),
        count: ALL_SCRAPED_ITEMS.length,
        lastUpdated: lastScrapeAt ? new Date(lastScrapeAt).toISOString() : null,
        port: PORT,
      });
    }
    if (url === '/api/client-status') {
      return sendJSON(res, 200, { received: true, port: PORT, timestamp: Date.now() });
    }
    if (url.startsWith('/api/')) {
      const rowId = url.slice(5);
      if (hasScrapedData()) {
        triggerBackgroundRefresh();
        const cachedRow = CACHED_ROW_JSON.get(rowId);
        if (cachedRow) return send(res, 200, 'application/json; charset=utf-8', cachedRow);
      }
      await waitForInitialData();
      const row = API_ROWS.find(r => r.id === rowId);
      return row ? sendJSON(res, 200, row) : sendJSON(res, 404, { error: 'unknown row', rows: API_IDS });
    }

    const f = FILES[url];
    if (!f) return send(res, 404, 'text/plain', 'Not found');
    if (f === HTML) triggerBackgroundRefresh();
    fs.readFile(path.join(__dirname, f[0]), (err, buf) => {    // read every request: edit the json, no restart needed
      if (err) return send(res, 500, 'text/plain', 'Cannot read ' + f[0]);
      if (f === JSN) {
        try { const j = JSON.parse(buf); j.sections = (j.sections || []).filter(s => !API_IDS.includes(s.id)); return sendJSON(res, 200, j); } // API rows never come from the json
        catch (e) { return send(res, 500, 'text/plain', 'Invalid JSON: ' + e.message); }
      }
      send(res, 200, f[1], buf);
    });
  } catch (err) {
    if (!res.headersSent) {
      sendJSON(res, 500, { success: false, error: err.message });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}).listen(PORT, () => {
  console.log('Kineflex running -> http://localhost:' + PORT + '  (json: /home.json, api: /api/sections)');
  // Automatically refresh from Play4U in the background on startup
  scrapeAllRows();
});
