const fs = require('fs');
const path = require('path');
const axios = require('axios');
const cheerio = require('cheerio');

// ===== ตั้งค่าตาม server.js =====
const BASE_URL = 'https://rongyok.com';
const UA = 'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';

const OUTPUT_M3U = path.join(__dirname, 'shortseries.m3u');
const LAST_RUN_FILE = path.join(__dirname, '.last_run_shortseries');
const MAX_SERIES = 50;
const MAX_PAGES = 10;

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

// ===== กันรันซ้ำสัปดาห์ละ 1 ครั้ง =====
function getWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}
const currentWeek = getWeekKey();
if (process.env.FORCE_RUN !== 'true' && fs.existsSync(LAST_RUN_FILE)) {
  const lastRun = fs.readFileSync(LAST_RUN_FILE, 'utf8').trim();
  if (lastRun === currentWeek) {
    console.log(`ข้ามการรัน: สัปดาห์นี้ (${currentWeek}) รันไปแล้ว`);
    process.exit(0);
  }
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
    const langText = $el.find('.lang-badge').text().trim();
    let lang = '';
    if (langText.includes('พากย์')) lang = 'dub';
    else if (langText.includes('ซับ')) lang = 'sub';

    metas.push({ slug, name, poster, lang });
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
  console.log('เริ่มดึงข้อมูล Shortseries (RongYok) แบบจำกัด 50 เรื่อง...');

  const CATS = ['/category/all/', '/category/thai/', '/category/sub/', '/category/new/', '/category/popular/'];
  const allSeries = [];
  const seenSlugs = new Set();

  for (const cat of CATS) {
    if (allSeries.length >= MAX_SERIES) break;
    console.log(`\n=== หมวด: ${cat} ===`);
    for (let page = 1; page <= MAX_PAGES; page++) {
      if (allSeries.length >= MAX_SERIES) break;
      console.log(`  หน้า ${page}...`);
      const { metas, hasNext } = await fetchCatalogPage(cat, page);
      for (const m of metas) {
        if (seenSlugs.has(m.slug)) continue;
        seenSlugs.add(m.slug);
        allSeries.push({ ...m, category: cat });
        if (allSeries.length >= MAX_SERIES) break;
      }
      if (!hasNext) break;
    }
  }

  const limited = allSeries.slice(0, MAX_SERIES);
  console.log(`\nพบซีรีส์ทั้งหมด ${limited.length} เรื่อง (จำกัด ${MAX_SERIES})`);

  const m3uLines = ['#EXTM3U'];
  let streamCount = 0;

  for (let i = 0; i < limited.length; i++) {
    const s = limited[i];
    const meta = await fetchMeta(s.slug);
    if (!meta || !meta.episodes.length) {
      console.log(`ข้าม: ${s.name} (ไม่พบตอน)`);
      continue;
    }

    console.log(`ดึง ${s.name} (${meta.total} ตอน)...`);

    for (const ep of meta.episodes) {
      const stream = await fetchStream(s.slug, ep.ep);
      if (stream) {
        // รูปแบบเดียวกับตัวอย่าง series.m3u
        m3uLines.push(`#EXTINF:-1 tvg-logo="${meta.poster}" group-title="${meta.name}",${ep.title}`);
        m3uLines.push(`#EXTVLCOPT:http-referer=${BASE_URL}/`);
        m3uLines.push(stream.url);
        m3uLines.push(''); // เว้นบรรทัดระหว่างเรื่อง/ตอน
        streamCount++;
      } else {
        console.log(`  ข้าม ${ep.title} (ไม่พบวิดีโอ)`);
      }
      await new Promise(r => setTimeout(r, 200));
    }
  }

  // ===== เขียน M3U =====
  fs.writeFileSync(OUTPUT_M3U, m3uLines.join('\n') + '\n', 'utf8');

  // ===== บันทึกวันที่รัน =====
  fs.writeFileSync(LAST_RUN_FILE, currentWeek, 'utf8');

  console.log(`\nบันทึก ${streamCount} ตอนจาก ${limited.length} เรื่อง`);
  console.log(`- M3U: ${OUTPUT_M3U}`);
  console.log(`บันทึกสัปดาห์ที่รัน: ${currentWeek}`);
}

main().catch(err => {
  console.error('เกิดข้อผิดพลาด:', err);
  process.exit(1);
});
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
    const langText = $el.find('.lang-badge').text().trim();
    let lang = '';
    if (langText.includes('พากย์')) lang = 'dub';
    else if (langText.includes('ซับ')) lang = 'sub';

    metas.push({ slug, name, poster, lang });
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

// ===== Helpers =====
function safeFileName(name) {
  return name
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 80);
}

// ===== Main =====
async function main() {
  console.log('เริ่มดึงข้อมูล Shortseries (RongYok) แบบจำกัด 50 เรื่อง...');

  const CATS = ['/category/all/', '/category/thai/', '/category/sub/', '/category/new/', '/category/popular/'];
  const allSeries = [];
  const seenSlugs = new Set();

  for (const cat of CATS) {
    if (allSeries.length >= MAX_SERIES) break;
    console.log(`\n=== หมวด: ${cat} ===`);
    for (let page = 1; page <= MAX_PAGES; page++) {
      if (allSeries.length >= MAX_SERIES) break;
      console.log(`  หน้า ${page}...`);
      const { metas, hasNext } = await fetchCatalogPage(cat, page);
      for (const m of metas) {
        if (seenSlugs.has(m.slug)) continue;
        seenSlugs.add(m.slug);
        allSeries.push({ ...m, category: cat });
        if (allSeries.length >= MAX_SERIES) break;
      }
      if (!hasNext) break;
    }
  }

  const limited = allSeries.slice(0, MAX_SERIES);
  console.log(`\nพบซีรีส์ทั้งหมด ${limited.length} เรื่อง (จำกัด ${MAX_SERIES})`);

  // เตรียมโฟลเดอร์
  if (!fs.existsSync(SERIES_DIR)) fs.mkdirSync(SERIES_DIR, { recursive: true });

  const m3uLines = ['#EXTM3U'];
  const seriesData = [];
  let streamCount = 0;

  for (let i = 0; i < limited.length; i++) {
    const s = limited[i];
    const meta = await fetchMeta(s.slug);
    if (!meta || !meta.episodes.length) {
      console.log(`ข้าม: ${s.name} (ไม่พบตอน)`);
      continue;
    }

    console.log(`ดึง ${s.name} (${meta.total} ตอน)...`);
    const collectedEps = [];

    for (const ep of meta.episodes) {
      const stream = await fetchStream(s.slug, ep.ep);
      if (stream) {
        // M3U: รูปแบบเดียวกับตัวอย่าง
        m3uLines.push(`#EXTINF:-1 tvg-logo="${meta.poster}" group-title="${meta.name}",${ep.title}`);
        m3uLines.push(`#EXTVLCOPT:http-referer=${BASE_URL}/`);
        m3uLines.push(stream.url);
        m3uLines.push('');

        collectedEps.push({ title: ep.title, url: stream.url });
        streamCount++;
      } else {
        console.log(`  ข้าม ${ep.title} (ไม่พบวิดีโอ)`);
      }
      await new Promise(r => setTimeout(r, 200));
    }

    if (collectedEps.length) {
      seriesData.push({
        name: meta.name,
        poster: meta.poster,
        category: s.category,
        slug: s.slug,
        episodes: collectedEps
      });
    }
  }

  // ===== เขียน M3U =====
  fs.writeFileSync(OUTPUT_M3U, m3uLines.join('\n') + '\n', 'utf8');

  // ===== เขียนไฟล์ JSON ต่อเรื่อง (shortseries/<slug>.json) =====
  for (const s of seriesData) {
    const fileName = safeFileName(s.slug) + '.json';
    const filePath = path.join(SERIES_DIR, fileName);
    const seriesJson = {
      name: s.name,
      author: '@Thep36572',
      image: s.poster,
      url: `${RAW_BASE}/shortseries/${encodeURIComponent(fileName)}`,
      groups: s.episodes.map(ep => ({
        name: ep.title,
        image: s.poster,
        url: ep.url,
        import: false
      }))
    };
    fs.writeFileSync(filePath, JSON.stringify(seriesJson, null, 2), 'utf8');
  }

  // ===== เขียน W3U root (shortseries.w3u) =====
  const w3uRoot = {
    name: 'Shortseries RongYok',
    author: '@Thep36572',
    image: seriesData[0] ? seriesData[0].poster : '',
    url: `${RAW_BASE}/shortseries.w3u`,
    groups: seriesData.map(s => {
      const fileName = safeFileName(s.slug) + '.json';
      return {
        name: s.name,
        image: s.poster,
        url: `${RAW_BASE}/shortseries/${encodeURIComponent(fileName)}`,
        import: false
      };
    })
  };
  fs.writeFileSync(OUTPUT_W3U, JSON.stringify(w3uRoot, null, 2), 'utf8');

  // ===== บันทึกวันที่รัน =====
  fs.writeFileSync(LAST_RUN_FILE, currentWeek, 'utf8');

  console.log(`\nบันทึก ${streamCount} ตอนจาก ${seriesData.length} เรื่อง`);
  console.log(`- M3U: ${OUTPUT_M3U}`);
  console.log(`- W3U root: ${OUTPUT_W3U}`);
  console.log(`- JSON ต่อเรื่อง: ${SERIES_DIR}/ (${seriesData.length} ไฟล์)`);
  console.log(`บันทึกสัปดาห์ที่รัน: ${currentWeek}`);
}

main().catch(err => {
  console.error('เกิดข้อผิดพลาด:', err);
  process.exit(1);
});
