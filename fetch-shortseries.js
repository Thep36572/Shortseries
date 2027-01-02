const fs = require('fs');
const path = require('path');
const axios = require('axios');
const cheerio = require('cheerio');

// ===== ตั้งค่าตาม server.js =====
const BASE_URL = 'https://rongyok.com';
const UA = 'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';

const OUTPUT_M3U = path.join(__dirname, 'shortseries.m3u');
const SEEN_FILE = path.join(__dirname, '.seen_slugs_shortseries.json');
const FIRST_RUN_COUNT = 100;
const MAX_PAGES_FIRST = 10;
const MAX_PAGES_NEXT = 1;

// ===== Cookie Jar =====
let cookieJar = '';
function saveCookies(setCookie) {
  if (!setCookie) return;
  const arr = Array.isArray(setCookie) ? setCookie : [setCookie];
  const map = new Map();
  cookieJar.split('; ').filter(Boolean).forEach(c => {
    const i = c.indexOf('='); if (i > 0) map.set(c.slice(0, i), c.slice(i + 1));
  });
  arr.forEach(c => {
    const part = c.split(';')[0]; const i = part.indexOf('=');
    if (i > 0) map.set(part.slice(0, i), part.slice(i + 1));
  });
  cookieJar = Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

// ===== State: seen slugs =====
function loadSeen() {
  try { return JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8')); }
  catch { return []; }
}
function saveSeen(list) {
  fs.writeFileSync(SEEN_FILE, JSON.stringify(list, null, 2), 'utf8');
}

// ===== HTTP =====
async function fetchHtml(url) {
  const headers = {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'th-TH,th;q=0.9,en;q=0.8',
    'Referer': BASE_URL + '/',
    'Cookie': cookieJar
  };
  try {
    const res = await axios.get(url, { headers, timeout: 20000, maxRedirects: 5, validateStatus: () => true });
    saveCookies(res.headers && res.headers['set-cookie']);
    return typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
  } catch (e) {
    console.log('[fetch err]', url, e.message);
    return '';
  }
}

async function fetchJson(url, referer) {
  const headers = {
    'User-Agent': UA,
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'th-TH,th;q=0.9,en;q=0.8',
    'Referer': referer || (BASE_URL + '/'),
    'X-Requested-With': 'XMLHttpRequest',
    'Cookie': cookieJar
  };
  try {
    const res = await axios.get(url, { headers, timeout: 20000, maxRedirects: 5, validateStatus: () => true });
    saveCookies(res.headers && res.headers['set-cookie']);
    return res.data;
  } catch (e) {
    console.log('[fetchJson err]', url, e.message);
    return null;
  }
}

// ===== Catalog =====
async function fetchCatalogPage(cat, page) {
  const url = page > 1 ? BASE_URL + cat + 'page/' + page + '/' : BASE_URL + cat;
  const html = await fetchHtml(url);
  const $ = cheerio.load(html);
  const metas = [];
  const seen = new Set();

  $('.movie-card').each((_, el) => {
    const $el = $(el);
    const a = $el.find('a[href^="/series/"]').first();
    const href = a.attr('href');
    if (!href) return;
    const slug = href.split('/').filter(Boolean).pop();
    if (!slug || seen.has(slug)) return;
    seen.add(slug);

    const imgTag = $el.find('img').first();
    let poster = imgTag.attr('src') || '';
    if (poster.startsWith('/')) poster = BASE_URL + poster;

    const name = $el.find('.movie-tag').text().trim() || imgTag.attr('alt') || slug;
    metas.push({ slug, url: href, name, poster });
  });

  const hasNext = $('nav.cat-pager a[rel="next"]').length > 0;
  return { metas, hasNext };
}

// ===== Meta =====
async function fetchMeta(slug) {
  const html = await fetchHtml(BASE_URL + '/watch/?series_id=' + slug);
  const m = html.match(/const\s+seriesData\s*=\s*(\{[\s\S]*?\});/);
  if (!m) return null;
  let seriesData;
  try { seriesData = JSON.parse(m[1]); } catch { return null; }

  let displayTitle = seriesData.title || slug;
  if (displayTitle.toLowerCase().endsWith('th')) displayTitle = displayTitle.slice(0, -2).trim() + ' พากย์ไทย';
  else if (displayTitle.toLowerCase().endsWith('sub')) displayTitle = displayTitle.slice(0, -3).trim() + ' ซับไทย';

  const episodes = (seriesData.episodes || []).map(ep => ({
    ep: String(ep.episode_number),
    id: String(ep.id),
    title: 'EP' + ep.episode_number
  }));

  let poster = seriesData.poster_url || seriesData.jpg_url || '';
  if (poster && !poster.startsWith('http')) poster = BASE_URL + '/' + poster.replace(/^\/+/, '');

  return { slug, name: displayTitle, poster, total: episodes.length, episodes };
}

// ===== Stream =====
async function fetchStream(slug, ep) {
  const pageUrl = BASE_URL + '/watch/?series_id=' + slug + '&ep=' + ep;
  const url = BASE_URL + '/watch/playseries.php?series_id=' + encodeURIComponent(slug) + '&ep=' + encodeURIComponent(ep);
  const data = await fetchJson(url, pageUrl);
  if (data && data.ok && data.video_url) {
    return { url: data.video_url, referer: pageUrl };
  }
  return null;
}

// ===== Main =====
async function main() {
  const seen = loadSeen();
  const isFirstRun = seen.length === 0 && !fs.existsSync(OUTPUT_M3U);
  const limit = isFirstRun ? FIRST_RUN_COUNT : Infinity;
  const maxPages = isFirstRun ? MAX_PAGES_FIRST : MAX_PAGES_NEXT;

  console.log(`=== ${isFirstRun ? 'ครั้งแรก (ดึง ' + FIRST_RUN_COUNT + ' เรื่อง)' : 'ครั้งต่อไป (ดึงหน้าแรก + merge)'} ===`);

  const CATS = ['/category/all/', '/category/thai/', '/category/sub/', '/category/new/', '/category/popular/'];
  const newSeries = [];
  const seenSet = new Set(seen);

  for (const cat of CATS) {
    if (isFirstRun && newSeries.length >= limit) break;
    for (let page = 1; page <= maxPages; page++) {
      const { metas, hasNext } = await fetchCatalogPage(cat, page);
      for (const m of metas) {
        if (seenSet.has(m.slug)) continue;
        seenSet.add(m.slug);
        newSeries.push({ ...m, category: cat });
        if (isFirstRun && newSeries.length >= limit) break;
      }
      if (isFirstRun && newSeries.length >= limit) break;
      if (!hasNext) break;
    }
  }

  console.log(`พบซีรีส์ใหม่ ${newSeries.length} เรื่อง`);

  const newLines = [];
  let ok = 0;

  for (let i = 0; i < newSeries.length; i++) {
    const s = newSeries[i];
    console.log(`[${i + 1}/${newSeries.length}] ${s.name}`);
    const meta = await fetchMeta(s.slug);
    if (!meta || !meta.episodes.length) {
      console.log(`  ข้าม: ไม่พบตอน`);
      continue;
    }

    for (const ep of meta.episodes) {
      const stream = await fetchStream(s.slug, ep.ep);
      if (stream) {
        newLines.push(`#EXTINF:-1 tvg-logo="${meta.poster}" group-title="${meta.name}",${ep.title}`);
        newLines.push(`#EXTVLCOPT:http-referer=${BASE_URL}/`);
        newLines.push(stream.url);
        newLines.push('');
        ok++;
      }
      await new Promise(r => setTimeout(r, 200));
    }
  }

  let oldLines = [];
  if (fs.existsSync(OUTPUT_M3U)) {
    const old = fs.readFileSync(OUTPUT_M3U, 'utf8').trim().split('\n');
    oldLines = old.filter(l => l !== '#EXTM3U');
  }

  const merged = ['#EXTM3U', ...oldLines, ...newLines];
  fs.writeFileSync(OUTPUT_M3U, merged.join('\n') + '\n', 'utf8');
  saveSeen(Array.from(seenSet));

  console.log(`\n✅ merge สำเร็จ: เพิ่ม ${ok} ตอนใหม่`);
  console.log(`- M3U: ${OUTPUT_M3U}`);
  console.log(`- seen: ${SEEN_FILE} (${seenSet.size} slug)`);
}

main().catch(err => {
  console.error('เกิดข้อผิดพลาด:', err);
  process.exit(1);
});
