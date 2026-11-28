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

function saveCache() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(IMDB_TO_TMDB_CACHE, null, 2), 'utf-8');
  } catch (e) {
    console.warn('[TMDB Cache] Could not save cache:', e.message);
  }
}

async function resolveTmdbId(playid, title, contentType, year, fallbackId) {
  if (!playid) return fallbackId;

  // Check cache first
  if (IMDB_TO_TMDB_CACHE[playid]) {
    return IMDB_TO_TMDB_CACHE[playid];
  }

  // 1. Try TMDB find by IMDb external ID (e.g. tt36893729)
  if (/^tt\d+/i.test(playid)) {
    try {
      const url = `https://api.themoviedb.org/3/find/${playid}?api_key=${TMDB_API_KEY}&external_source=imdb_id`;
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (res.ok) {
        const data = await res.json();
        const results = [...(data.movie_results || []), ...(data.tv_results || [])];
        if (results.length > 0 && results[0].id) {
          const tmdbId = results[0].id;
          IMDB_TO_TMDB_CACHE[playid] = tmdbId;
          saveCache();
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
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (res.ok) {
        const data = await res.json();
        if (data.results && data.results.length > 0 && data.results[0].id) {
          const tmdbId = data.results[0].id;
          IMDB_TO_TMDB_CACHE[playid] = tmdbId;
          saveCache();
          return tmdbId;
        }
      }
    } catch (err) {
      console.warn(`[TMDB Search] Error for ${title}: ${err.message}`);
    }
  }

  // 3. Fallback to original numeric id
  return fallbackId;
}

async function convertCardsBatch(cards, concurrency = 6) {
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
  'Accept-Encoding': 'identity',
};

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
      return m ? m[1].trim() : '';
    };

    let title = getAttr(cardTag, 'data-title');
    if (!title) {
      const nameMatch = cardInner.match(/<[^>]*class="[^"]*poster-name[^"]*"[^>]*>([\s\S]*?)<\/[^>]+>/i);
      title = nameMatch ? nameMatch[1].replace(/<[^>]+>/g, '').trim() : '';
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
    const rating = ageMatch ? ageMatch[1].replace(/<[^>]+>/g, '').trim() : 'U/A 13+';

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

async function fetchSourceHTML(source) {
  if (source.startsWith('http://') || source.startsWith('https://')) {
    const res = await fetch(source, { headers: SCRAPER_HEADERS });
    if (!res.ok) throw new Error(`HTTP error ${res.status}`);
    return await res.text();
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

async function scrapeAllRows() {
  console.log('[Play4U Scraper] Scraping row pages with pagination from play4u.org...');
  const rowResults = {};
  const globalSeenIds = new Set();
  ALL_SCRAPED_ITEMS = [];

  // Scrape each row's designated URL with page 1 + page 2 pagination in parallel
  const rowEntries = Object.entries(ROW_SOURCES);
  await Promise.all(
    rowEntries.map(async ([rowId, baseUrl]) => {
      try {
        const items = await scrapeUrlWithPagination(baseUrl, 2);
        rowResults[rowId] = items;
        for (const item of items) {
          const uniqueKey = item.playid || item.id;
          if (!globalSeenIds.has(uniqueKey)) {
            globalSeenIds.add(uniqueKey);
            ALL_SCRAPED_ITEMS.push(item);
          }
        }
        console.log(`[Play4U Scraper] Row '${rowId}' fetched ${items.length} cards from ${baseUrl} (+page=2)`);
      } catch (err) {
        console.warn(`[Play4U Scraper] Error scraping row '${rowId}': ${err.message}`);
      }
    })
  );

  // If remote fetch returned 0 items overall, try local fallback
  if (ALL_SCRAPED_ITEMS.length === 0) {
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
              ALL_SCRAPED_ITEMS.push(card);
            }
          }
          if (ALL_SCRAPED_ITEMS.length > 0) break;
        } catch (e) {
          console.warn(`[Play4U Scraper] Failed to read fallback ${localPath}: ${e.message}`);
        }
      }
    }
  }

  // Convert all IMDb / Play4U IDs to real TMDB IDs before sending into HTML
  console.log(`[Play4U Scraper] Resolving TMDB IDs for ${ALL_SCRAPED_ITEMS.length} items...`);
  await convertCardsBatch(ALL_SCRAPED_ITEMS);
  for (const rowId of Object.keys(rowResults)) {
    await convertCardsBatch(rowResults[rowId]);
  }

  // Populate API_ROWS sending ALL cards without limits
  for (const row of API_ROWS) {
    if (rowResults[row.id] && rowResults[row.id].length > 0) {
      // Send ALL scraped cards from backend (unlimited, no slicing)
      row.items = rowResults[row.id];
    } else if (ALL_SCRAPED_ITEMS.length > 0) {
      // If row has no specific results, provide matched items or fallback from all scraped items
      if (row.id === 'animation-family') {
        const anim = ALL_SCRAPED_ITEMS.filter(i => i.genres.some(g => /animation|family|comedy/i.test(g)));
        if (anim.length > 0) row.items = anim;
      }
    }
  }

  console.log(`[Play4U Scraper] Finished loading all cards. Total unique items across all rows: ${ALL_SCRAPED_ITEMS.length}`);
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

http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');           // lets the html be hosted elsewhere
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, HEAD');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://localhost').pathname.replace(/(.)\/+$/, '$1');

  // Trigger manual refresh of scraper
  if (url === '/api/scrape') {
    scrapeAllRows().then(() => {
      sendJSON(res, 200, { success: true, count: ALL_SCRAPED_ITEMS.length, timestamp: new Date() });
    }).catch(err => {
      sendJSON(res, 500, { success: false, error: err.message });
    });
    return;
  }

  // View all scraped items in server json format
  if (url === '/api/scraped') {
    return sendJSON(res, 200, ALL_SCRAPED_ITEMS.length ? ALL_SCRAPED_ITEMS : API_ROWS.flatMap(r => r.items));
  }

  if (url === '/api/sections') return sendJSON(res, 200, API_ROWS);
  if (url === '/api/status') {
    const isScraped = ALL_SCRAPED_ITEMS.length > 0 || API_ROWS.some(r => r.items && r.items.length > 0);
    return sendJSON(res, 200, { status: isScraped ? 'ok' : 'scraping', ready: isScraped, count: ALL_SCRAPED_ITEMS.length, port: PORT });
  }
  if (url === '/api/client-status') {
    return sendJSON(res, 200, { received: true, port: PORT, timestamp: Date.now() });
  }
  if (url.startsWith('/api/')) {
    const row = API_ROWS.find(r => r.id === url.slice(5));
    return row ? sendJSON(res, 200, row) : sendJSON(res, 404, { error: 'unknown row', rows: API_IDS });
  }

  const f = FILES[url];
  if (!f) return send(res, 404, 'text/plain', 'Not found');
  fs.readFile(path.join(__dirname, f[0]), (err, buf) => {    // read every request: edit the json, no restart needed
    if (err) return send(res, 500, 'text/plain', 'Cannot read ' + f[0]);
    if (f === JSN) {
      try { const j = JSON.parse(buf); j.sections = (j.sections || []).filter(s => !API_IDS.includes(s.id)); return sendJSON(res, 200, j); } // API rows never come from the json
      catch (e) { return send(res, 500, 'text/plain', 'Invalid JSON: ' + e.message); }
    }
    send(res, 200, f[1], buf);
  });
}).listen(PORT, () => {
  console.log('Kineflex running -> http://localhost:' + PORT + '  (json: /home.json, api: /api/sections)');
  // Automatically scrape on server startup with pagination and unlimited cards
  scrapeAllRows();
});
