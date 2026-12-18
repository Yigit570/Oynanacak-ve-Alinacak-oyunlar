// Raf — oynanacak ve alınacak oyunlar.
// Bağımlılıksız Node sunucusu: arayüzü sunar, dış kaynaklardan veri çeker, veriyi data/ altında saklar.

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const DATA_DIR = process.env.RAF_DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'games.json');
const CFG_FILE = path.join(DATA_DIR, 'config.json');
const PORT = Number(process.env.PORT) || 4321;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const ITAD = 'https://api.isthereanydeal.com';
const PRICE_TTL = 6 * 60 * 60 * 1000; // fiyatlar 6 saatte bir tazelenir

// ---------------------------------------------------------------- depolama

let db = { games: [] };
let cfg = { itadKey: process.env.ITAD_KEY || '' };
let writeChain = Promise.resolve();

async function loadAll() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try { db = JSON.parse(await fs.readFile(DB_FILE, 'utf8')); } catch { db = { games: [] }; }
  if (!Array.isArray(db.games)) db.games = [];
  try { cfg = { ...cfg, ...JSON.parse(await fs.readFile(CFG_FILE, 'utf8')) }; } catch {}
}

function writeJSON(file, obj) {
  writeChain = writeChain.then(async () => {
    const tmp = file + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(obj, null, 2), 'utf8');
    await fs.rename(tmp, file);
  }).catch(err => console.error('Kaydetme hatası:', err));
  return writeChain;
}
const saveDb = () => writeJSON(DB_FILE, db);
const saveCfg = () => writeJSON(CFG_FILE, cfg);

// ---------------------------------------------------------------- http yardımcıları

class HttpError extends Error {
  constructor(status, url) { super(`HTTP ${status} — ${url.replace(/key=[^&]+/, 'key=***')}`); this.status = status; }
}

async function request(url, { method = 'GET', headers = {}, body, timeout = 12000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', ...headers },
    body,
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new HttpError(res.status, url);
  return res;
}
const getJSON = async (url, opts) => (await request(url, { ...opts, headers: { Accept: 'application/json', ...opts?.headers } })).json();
const getText = async (url, opts) => (await request(url, opts)).text();

const norm = s => String(s || '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[™®©]/g, '').replace(/&/g, 'and')
  .replace(/[^a-z0-9]+/g, ' ').trim();

const yearOf = v => {
  const m = String(v ?? '').match(/\b(19[7-9]\d|20\d{2})\b/);
  return m ? Number(m[1]) : null;
};

// ---------------------------------------------------------------- döviz kuru

let rates = null; // { date, source, rates: {USD:1, TRY:.., EUR:..} }
let ratesAt = 0;

async function getRates() {
  if (rates && Date.now() - ratesAt < 60 * 60 * 1000) return rates;
  try {
    const d = await getJSON('https://api.frankfurter.dev/v1/latest?base=USD');
    rates = { date: d.date, source: 'Avrupa Merkez Bankası (frankfurter)', rates: { ...d.rates, USD: 1 } };
    ratesAt = Date.now();
  } catch {
    try {
      const d = await getJSON('https://open.er-api.com/v6/latest/USD');
      rates = { date: d.time_last_update_utc, source: 'exchangerate-api', rates: { ...d.rates, USD: 1 } };
      ratesAt = Date.now();
    } catch (e) {
      console.warn('Kur alınamadı:', e.message);
    }
  }
  return rates;
}

function toTRY(money) {
  if (!money || money.amount == null) return null;
  const cur = money.currency || 'USD';
  if (cur === 'TRY') return money.amount;
  const r = rates?.rates;
  if (!r?.TRY || !r[cur]) return null;
  return (money.amount / r[cur]) * r.TRY;
}

// ---------------------------------------------------------------- arama

async function searchSteam(q) {
  const d = await getJSON(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(q)}&cc=tr&l=english`);
  const junk = /\b(soundtrack|ost|artbook|art book|wallpapers?|dedicated server|playtest|demo)\b/i;
  return (d.items || []).filter(i => i.type === 'app' && !junk.test(i.name)).map(i => ({
    title: i.name,
    steamAppId: i.id,
    thumb: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${i.id}/library_600x900.jpg`,
    thumbAlt: i.tiny_image,
    metascore: Number(i.metascore) || null,
    sources: ['Steam'],
  }));
}

async function searchItad(q) {
  if (!cfg.itadKey) return [];
  const d = await getJSON(`${ITAD}/games/search/v1?key=${cfg.itadKey}&title=${encodeURIComponent(q)}&results=15`);
  return d.filter(g => !g.type || g.type === 'game').map(g => ({
    title: g.title,
    itadId: g.id,
    thumb: g.assets?.boxart || g.assets?.banner300 || null,
    sources: ['ITAD'],
  }));
}

async function search(q) {
  const [steam, itad] = await Promise.allSettled([searchSteam(q), searchItad(q)]);
  const out = steam.status === 'fulfilled' ? steam.value : [];
  for (const g of itad.status === 'fulfilled' ? itad.value : []) {
    const twin = out.find(s => norm(s.title) === norm(g.title));
    if (twin) { twin.itadId ||= g.itadId; twin.sources.push('ITAD'); twin.thumbAlt ||= g.thumb; }
    else out.push(g);
  }
  return out.slice(0, 14);
}

// ---------------------------------------------------------------- HowLongToBeat

const HLTB = 'https://howlongtobeat.com';
const HLTB_PAUSE = 30 * 60 * 1000;
let hltbToken = null;
let hltbTokenAt = 0;
let hltbPausedUntil = 0;

// HLTB'nin önündeki bot kontrolü ("Client Challenge") sunucudan gelen istekleri durdurabiliyor:
// o zaman JSON ya da oyun sayfası yerine JavaScript çalıştırmayı isteyen bir HTML sayfası döner.
class HltbBlocked extends Error {
  constructor() { super('HowLongToBeat sunucudan gelen istekleri bot kontrolüne takıyor'); }
}
const hltbChallenged = text => /<title>Client Challenge<\/title>|\/_fs-ch-/.test(text);

async function hltbJSON(url, opts) {
  const text = await getText(url, { ...opts, headers: { Accept: 'application/json', Referer: HLTB + '/', ...opts?.headers } });
  if (hltbChallenged(text)) throw new HltbBlocked();
  try { return JSON.parse(text); }
  catch { throw new Error(`HowLongToBeat JSON yerine başka bir şey döndürdü (${url.split('?')[0]})`); }
}

async function hltbSearch(title) {
  const terms = String(title).replace(/[™®©:]/g, ' ').split(/\s+/).filter(Boolean);
  const body = JSON.stringify({
    searchType: 'games',
    searchTerms: terms,
    searchPage: 1,
    size: 20,
    searchOptions: {
      games: {
        userId: 0, platform: '', sortCategory: 'popular', rangeCategory: 'main',
        rangeTime: { min: null, max: null },
        gameplay: { perspective: '', flow: '', genre: '' },
        year: '', modifier: '',
      },
      users: { sortCategory: 'postcount' },
      lists: { sortCategory: 'follows' },
      filter: '', sort: 0, randomizer: 0,
    },
    useCache: true,
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    if (!hltbToken || Date.now() - hltbTokenAt > 10 * 60 * 1000 || attempt > 0) {
      const init = await hltbJSON(`${HLTB}/api/search/site/init?t=${Date.now()}`);
      hltbToken = init.token;
      hltbTokenAt = Date.now();
    }
    try {
      const d = await hltbJSON(`${HLTB}/api/search/site`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-auth-token': hltbToken },
        body,
      });
      return d.data || [];
    } catch (e) {
      if (e.status !== 403 || attempt > 0) throw e;
    }
  }
  return [];
}

function hltbFromRecord(r) {
  const h = s => (Number(s) > 0 ? Math.round(Number(s) / 360) / 10 : null); // saniye → saat (1 ondalık)
  return {
    id: r.game_id,
    name: r.game_name,
    main: h(r.comp_main),
    plus: h(r.comp_plus),
    completionist: h(r.comp_100),
    image: r.game_image ? `${HLTB}/games/${r.game_image}` : null,
    url: `${HLTB}/game/${r.game_id}`,
    year: yearOf(r.release_world),
  };
}

async function hltbFind(title, steamAppId) {
  if (process.env.RAF_NO_HLTB_SEARCH || Date.now() < hltbPausedUntil) return { failed: true };
  let results;
  try { results = await hltbSearch(title); }
  catch (e) {
    if (e instanceof HltbBlocked) {
      // Her oyunda aynı engele çarpıp konsolu doldurmamak için bir süre hiç denemiyoruz.
      hltbPausedUntil = Date.now() + HLTB_PAUSE;
      console.warn(`${e.message}; HLTB araması ${HLTB_PAUSE / 60000} dakika duraklatıldı. Süreyi oyunun “Düzelt” penceresinden elle girebilirsin.`);
    } else {
      console.warn('HLTB araması başarısız:', e.message);
    }
    return { failed: true };
  }
  if (!results.length) return null;
  const n = norm(title);
  const best =
    (steamAppId && results.find(r => Number(r.profile_steam) === Number(steamAppId))) ||
    results.find(r => norm(r.game_name) === n) ||
    results.find(r => norm(r.game_alias) === n) ||
    results.find(r => norm(r.game_name).startsWith(n)) ||
    results[0];
  return hltbFromRecord(best);
}

// Kullanıcı HLTB linkini yapıştırınca: herkese açık oyun sayfasındaki veriyi okur.
async function hltbFromPage(input) {
  const id = String(input).match(/(\d{2,})/)?.[1];
  if (!id) throw new Error('Geçerli bir HowLongToBeat linki ya da oyun numarası değil');
  const html = await getText(`${HLTB}/game/${id}`);
  if (hltbChallenged(html)) throw new Error('HowLongToBeat şu an sunucudan gelen istekleri engelliyor. Ana hikâye süresini elle girebilirsin.');
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  const g = m && JSON.parse(m[1])?.props?.pageProps?.game?.data?.game?.[0];
  if (!g) throw new Error('HowLongToBeat sayfası okunamadı');
  return hltbFromRecord(g);
}

// ---------------------------------------------------------------- Metacritic

const ROMAN = { 2: 'ii', 3: 'iii', 4: 'iv', 5: 'v', 6: 'vi', 7: 'vii', 8: 'viii', 9: 'ix' };
const slugify = t => String(t)
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[™®©'’]/g, '').replace(/&/g, 'and')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// Steam/ITAD'nin verdiği Metacritic linkinden oyunun slug'ını çıkarır.
// "metacritic.com/game/pc/batman-arkham-knight" (eski) ya da "metacritic.com/game/batman-arkham-knight/critic-reviews/" (yeni)
function metacriticSlugFromUrl(url) {
  const parts = String(url || '').split('?')[0].match(/metacritic\.com\/game\/([^#]+)/i)?.[1]?.split('/').filter(Boolean);
  if (!parts?.length) return null;
  const OLD_PLATFORMS = /^(pc|playstation-\d|xbox-one|xbox-360|xbox-series-x|switch|nintendo-switch|ps\d|wii-u|3ds)$/;
  if (parts.length > 1 && OLD_PLATFORMS.test(parts[0])) return parts[1];
  return parts[0];
}

// Nuxt'un sayfaya gömdüğü (devalue biçimindeki) veriyi çözer.
function decodeNuxt(html) {
  const m = html.match(/<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  const arr = JSON.parse(m[1]);
  const memo = new Map();
  const WRAP = new Set(['Reactive', 'ShallowReactive', 'Ref', 'ShallowRef', 'EmptyRef']);
  const res = i => {
    if (typeof i !== 'number') return i;
    if (memo.has(i)) return memo.get(i);
    const v = arr[i];
    if (Array.isArray(v)) {
      if (WRAP.has(v[0])) { const r = res(v[1]); memo.set(i, r); return r; }
      const out = []; memo.set(i, out);
      for (const x of v) out.push(res(x));
      return out;
    }
    if (v && typeof v === 'object') {
      const out = {}; memo.set(i, out);
      for (const k in v) out[k] = res(v[k]);
      return out;
    }
    return v;
  };
  return { arr, res };
}

// Oyun sayfasını okur; puanı en çok eleştirmen incelemesi alan platformdan seçer.
function parseMetacritic(html, slug) {
  const lead = {
    score: Number(html.match(/"aggregateRating"\s*:\s*\{[^}]*?"ratingValue"\s*:\s*(\d+)/)?.[1]) || null,
    reviews: Number(html.match(/"aggregateRating"\s*:\s*\{[^}]*?"reviewCount"\s*:\s*(\d+)/)?.[1]) || null,
  };
  const year = yearOf(html.match(/"datePublished"\s*:\s*"([^"]+)"/)?.[1]);

  let platforms = [];
  try {
    const nuxt = decodeNuxt(html);
    if (nuxt) {
      const candidates = [];
      nuxt.arr.forEach((v, i) => {
        if (v && typeof v === 'object' && !Array.isArray(v) && 'platforms' in v && 'criticScoreSummary' in v && 'slug' in v) {
          candidates.push(nuxt.res(i));
        }
      });
      const game = candidates.find(c => c.slug === slug) || candidates.find(c => c.platforms?.some(p => p?.criticScoreSummary));
      platforms = (game?.platforms || [])
        .map(p => ({
          name: p?.name,
          slug: p?.slug,
          lead: Boolean(p?.isLeadPlatform),
          score: Number(p?.criticScoreSummary?.score) || null,
          reviews: Number(p?.criticScoreSummary?.reviewCount) || 0,
        }))
        .filter(p => p.name && p.score != null);
    }
  } catch (e) { console.warn('Metacritic platform verisi çözülemedi:', e.message); }

  const best = platforms.sort((a, b) => b.reviews - a.reviews || Number(b.lead) - Number(a.lead))[0];
  if (best) {
    return {
      score: best.score,
      platform: best.name,
      reviews: best.reviews,
      platforms: platforms.map(({ name, score, reviews }) => ({ name, score, reviews })),
      url: `https://www.metacritic.com/game/${slug}/`,
      year,
    };
  }
  if (lead.score) return { score: lead.score, platform: null, reviews: lead.reviews, platforms: [], url: `https://www.metacritic.com/game/${slug}/`, year };
  return null;
}

async function metacriticFetch(slug) {
  try {
    return parseMetacritic(await getText(`https://www.metacritic.com/game/${slug}/`), slug);
  } catch { return null; } // 404 vb.
}

// Önce bilinen slug'ları (Steam/ITAD linkinden), sonra addan türetilen tahminleri dener.
async function metacriticFind(title, knownUrls = []) {
  const base = slugify(title);
  const slugs = new Set([
    ...knownUrls.map(metacriticSlugFromUrl),
    base,
    base.replace(/-(\d)$/, (_, d) => '-' + (ROMAN[d] || d)),
    base.replace(/-(\d)-/, (_, d) => '-' + (ROMAN[d] || d) + '-'),
    base.replace(/-(game-of-the-year|goty|definitive|complete|remastered|deluxe)(-edition)?$/, ''),
  ].filter(Boolean));
  for (const slug of slugs) {
    const r = await metacriticFetch(slug);
    if (r) return r;
  }
  return null;
}

// ---------------------------------------------------------------- zenginleştirme

const steamCover = id => `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${id}/library_600x900_2x.jpg`;
const stripTags = s => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();

async function steamDetails(appid) {
  try {
    const d = await getJSON(`https://store.steampowered.com/api/appdetails?appids=${appid}&cc=tr&l=turkish`);
    return d?.[appid]?.success ? d[appid].data : null;
  } catch { return null; }
}

async function itadLookup(g) {
  if (!cfg.itadKey || g.itadId) return g.itadId || null;
  try {
    const q = g.steamAppId ? `appid=${g.steamAppId}` : `title=${encodeURIComponent(g.title)}`;
    const d = await getJSON(`${ITAD}/games/lookup/v1?key=${cfg.itadKey}&${q}`);
    return d.found ? d.game.id : null;
  } catch { return null; }
}

async function itadInfo(id) {
  if (!cfg.itadKey || !id) return null;
  try { return await getJSON(`${ITAD}/games/info/v2?key=${cfg.itadKey}&id=${id}`); } catch { return null; }
}

// Seçilen oyunun tüm bilgilerini toplar. `base` mevcut kaydı (yenilemede) taşır.
async function enrich(base) {
  const g = { ...base };
  g.itadId = await itadLookup(g);

  let [info, steam, hltb] = await Promise.all([
    itadInfo(g.itadId),
    g.steamAppId ? steamDetails(g.steamAppId) : null,
    g.hltbLocked ? null : hltbFind(g.title, g.steamAppId),
  ]);

  if (!g.steamAppId && info?.appid) {
    g.steamAppId = info.appid;
    steam = await steamDetails(g.steamAppId);
  }

  // Metascore: Metacritic sayfasından, en çok inceleme alan platformun puanı.
  // Sayfa okunamazsa Steam/ITAD'nin verdiği (PC) puan yedek olarak kullanılır.
  const itadMc = info?.reviews?.find(r => r.source === 'Metascore');
  const knownUrls = [g.metacritic?.url, steam?.metacritic?.url, itadMc?.url?.trim()].filter(Boolean);
  let mc = g.metacriticLocked ? null : await metacriticFind(g.title, knownUrls);
  if (!mc && steam?.metacritic?.score) mc = { score: steam.metacritic.score, platform: 'PC', url: steam.metacritic.url?.split('?')[0] };
  if (!mc && itadMc?.score) mc = { score: itadMc.score, platform: 'PC', reviews: itadMc.count || null, url: itadMc.url?.trim() };
  if (!g.metacriticLocked) {
    g.metacritic = mc
      ? { score: mc.score, url: mc.url || null, platform: mc.platform || null, reviews: mc.reviews || null, platforms: mc.platforms || [] }
      : (g.metacritic || null);
  }

  if (hltb && !hltb.failed) g.hltb = hltb;
  g.hltbFailed = Boolean(hltb?.failed) && !g.hltb;

  const released = info?.releaseDate || null;
  g.year = g.yearLocked ? g.year
    : (yearOf(released) || yearOf(steam?.release_date?.date) || g.hltb?.year || mc?.year || g.year || null);
  g.released = released || g.released || null;
  g.comingSoon = Boolean(steam?.release_date?.coming_soon);

  g.developer = steam?.developers?.[0] || info?.developers?.[0]?.name || g.developer || null;
  g.genres = steam?.genres?.map(x => x.description).slice(0, 3) || info?.tags?.slice(0, 3) || g.genres || [];
  g.description = stripTags(steam?.short_description) || g.description || null;
  g.links = {
    steam: g.steamAppId ? `https://store.steampowered.com/app/${g.steamAppId}/` : null,
    itad: info?.urls?.game?.trim() || null,
  };

  const covers = [
    g.steamAppId && steamCover(g.steamAppId),
    info?.assets?.boxart,
    g.hltb?.image,
    base.thumb,
    steam?.header_image,
  ].filter(Boolean);
  g.covers = [...new Set(covers)];
  delete g.thumb;

  g.enrichedAt = Date.now();
  return g;
}

// ---------------------------------------------------------------- fiyatlar

async function refreshPrices(games) {
  if (!games.length) return;
  const found = new Map();

  const withItad = cfg.itadKey ? games.filter(g => g.itadId) : [];
  for (let i = 0; i < withItad.length; i += 150) {
    const ids = withItad.slice(i, i + 150).map(g => g.itadId);
    try {
      const d = await getJSON(`${ITAD}/games/prices/v3?key=${cfg.itadKey}&country=TR&vouchers=false&capacity=0`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ids),
      });
      for (const item of d) {
        found.set(item.id, {
          source: 'itad',
          historyLow: item.historyLow?.all || null,
          deals: (item.deals || []).map(x => ({
            shop: x.shop?.name, shopId: x.shop?.id,
            price: x.price, regular: x.regular, cut: x.cut || 0,
            storeLow: x.storeLow || null, url: x.url?.trim(), expiry: x.expiry || null,
          })),
        });
      }
    } catch (e) { console.warn('ITAD fiyatları alınamadı:', e.message); }
  }

  // ITAD yoksa (ya da cevap vermediyse) en azından Steam Türkiye fiyatı
  const steamOnly = games.filter(g => g.steamAppId && !found.has(g.itadId));
  for (let i = 0; i < steamOnly.length; i += 50) {
    const chunk = steamOnly.slice(i, i + 50);
    try {
      const d = await getJSON(`https://store.steampowered.com/api/appdetails?appids=${chunk.map(g => g.steamAppId).join(',')}&cc=tr&filters=price_overview`);
      for (const g of chunk) {
        const po = d?.[g.steamAppId]?.data?.price_overview;
        found.set('steam:' + g.steamAppId, {
          source: 'steam',
          historyLow: null,
          deals: po ? [{
            shop: 'Steam', shopId: 61,
            price: { amount: po.final / 100, currency: po.currency },
            regular: { amount: po.initial / 100, currency: po.currency },
            cut: po.discount_percent || 0, storeLow: null,
            url: `https://store.steampowered.com/app/${g.steamAppId}/`,
          }] : [],
        });
      }
    } catch (e) { console.warn('Steam fiyatları alınamadı:', e.message); }
  }

  for (const g of games) {
    const p = found.get(g.itadId) || found.get('steam:' + g.steamAppId);
    if (p) g.prices = { ...p, updatedAt: Date.now() };
  }
}

// ---------------------------------------------------------------- sunum (TL hesaplanmış)

function present(g) {
  const out = { ...g };
  if (g.prices) {
    const deals = g.prices.deals.map(d => ({
      ...d,
      priceTRY: toTRY(d.price),
      regularTRY: toTRY(d.regular),
      storeLowTRY: toTRY(d.storeLow),
    })).sort((a, b) => (a.priceTRY ?? Infinity) - (b.priceTRY ?? Infinity));
    out.prices = { ...g.prices, deals, historyLowTRY: toTRY(g.prices.historyLow) };
    out.best = deals.find(d => d.priceTRY != null) || null;
  }
  return out;
}

async function state() {
  await getRates();
  return {
    games: db.games.map(present),
    rates: rates ? { date: rates.date, source: rates.source, USD: rates.rates.TRY, EUR: rates.rates.TRY / rates.rates.EUR } : null,
    config: { hasItadKey: Boolean(cfg.itadKey) },
  };
}

// ---------------------------------------------------------------- API

const LISTS = new Set(['owned', 'wishlist']);
const STATUSES = new Set(['queue', 'playing', 'done']);

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 1e6) throw new Error('Gövde çok büyük'); }
  return raw ? JSON.parse(raw) : {};
}

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const findGame = id => db.games.find(g => g.id === id);

async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean).slice(1); // ['games', id, 'refresh']
  const m = req.method;

  if (m === 'GET' && parts[0] === 'state') return send(res, 200, await state());

  if (m === 'GET' && parts[0] === 'search') {
    const q = (url.searchParams.get('q') || '').trim();
    if (q.length < 2) return send(res, 200, { results: [] });
    const existing = db.games.map(g => ({ id: g.id, list: g.list, steamAppId: g.steamAppId, itadId: g.itadId }));
    const results = (await search(q)).map(r => ({
      ...r,
      already: existing.find(e => (r.steamAppId && e.steamAppId === r.steamAppId) || (r.itadId && e.itadId === r.itadId))?.list || null,
    }));
    return send(res, 200, { results });
  }

  if (m === 'POST' && parts[0] === 'games' && !parts[1]) {
    const b = await readBody(req);
    if (!b.title) return send(res, 400, { error: 'Oyun adı eksik' });
    const list = LISTS.has(b.list) ? b.list : 'wishlist';
    let g = {
      id: crypto.randomUUID(),
      list,
      title: String(b.title).slice(0, 200),
      steamAppId: Number(b.steamAppId) || null,
      itadId: b.itadId || null,
      thumb: b.thumb || null,
      platforms: Array.isArray(b.platforms) ? b.platforms.slice(0, 12) : [],
      status: 'queue',
      addedAt: Date.now(),
    };
    g = await enrich(g);
    if (list === 'wishlist') await refreshPrices([g]);
    db.games.unshift(g);
    await saveDb();
    await getRates();
    return send(res, 201, { game: present(g) });
  }

  if (parts[0] === 'games' && parts[1]) {
    const g = findGame(parts[1]);
    if (!g) return send(res, 404, { error: 'Oyun bulunamadı' });

    if (m === 'DELETE' && !parts[2]) {
      db.games = db.games.filter(x => x !== g);
      await saveDb();
      return send(res, 200, { ok: true });
    }

    if (m === 'PATCH' && !parts[2]) {
      const b = await readBody(req);
      if (LISTS.has(b.list) && b.list !== g.list) {
        g.list = b.list;
        if (b.list === 'owned') { g.status = 'queue'; g.boughtAt = Date.now(); }
        if (b.list === 'wishlist') await refreshPrices([g]);
      }
      if (Array.isArray(b.platforms)) g.platforms = b.platforms.slice(0, 12);
      if (STATUSES.has(b.status)) g.status = b.status;
      if ('metascore' in b) {
        const s = b.metascore === null || b.metascore === '' ? null : Math.max(0, Math.min(100, Math.round(Number(b.metascore))));
        g.metacritic = s == null || Number.isNaN(s) ? null : { url: g.metacritic?.url || null, score: s, platform: null, reviews: null, platforms: g.metacritic?.platforms || [], manual: true };
        g.metacriticLocked = true;
      }
      if ('hltbMain' in b) {
        const h = b.hltbMain === null || b.hltbMain === '' ? null : Math.max(0, Number(String(b.hltbMain).replace(',', '.')));
        g.hltb = { ...(g.hltb || {}), main: h == null || Number.isNaN(h) ? null : Math.round(h * 10) / 10 };
        g.hltbLocked = true;
        g.hltbFailed = false;
      }
      if (b.hltbUrl) {
        try { g.hltb = await hltbFromPage(b.hltbUrl); g.hltbLocked = true; g.hltbFailed = false; }
        catch (e) { return send(res, 400, { error: e.message }); }
        if (g.hltb.image && !g.covers?.includes(g.hltb.image)) g.covers = [...(g.covers || []), g.hltb.image];
      }
      if ('year' in b) {
        g.year = yearOf(b.year);
        g.yearLocked = true;
      }
      await saveDb();
      return send(res, 200, { game: present(g) });
    }

    if (m === 'POST' && parts[2] === 'refresh') {
      const fresh = await enrich(g);
      Object.assign(g, fresh);
      if (g.list === 'wishlist') await refreshPrices([g]);
      await saveDb();
      return send(res, 200, { game: present(g) });
    }
  }

  if (m === 'POST' && parts[0] === 'prices') {
    const b = await readBody(req);
    const all = db.games.filter(g => g.list === 'wishlist');
    const targets = b.force ? all : all.filter(g => !g.prices || Date.now() - g.prices.updatedAt > PRICE_TTL);
    await refreshPrices(targets);
    if (targets.length) await saveDb();
    return send(res, 200, { updated: targets.length, ...(await state()) });
  }

  if (m === 'POST' && parts[0] === 'config') {
    const b = await readBody(req);
    const key = String(b.itadKey || '').trim();
    if (key) {
      try { await getJSON(`${ITAD}/games/search/v1?key=${encodeURIComponent(key)}&title=portal&results=1`); }
      catch (e) { return send(res, 400, { error: e.status === 403 ? 'Anahtar geçersiz görünüyor' : 'IsThereAnyDeal’e ulaşılamadı' }); }
    }
    cfg.itadKey = key;
    await saveCfg();
    // Anahtar yeni eklendiyse, eksik ITAD kimliklerini tamamla ve fiyatları tazele
    if (key) {
      const wish = db.games.filter(g => g.list === 'wishlist');
      for (const g of wish) if (!g.itadId) g.itadId = await itadLookup(g);
      await refreshPrices(wish);
      await saveDb();
    }
    return send(res, 200, await state());
  }

  return send(res, 404, { error: 'Bilinmeyen istek' });
}

// ---------------------------------------------------------------- statik dosyalar

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bulunamadı');
  }
}

// ---------------------------------------------------------------- başlat

// Eski sürümde eklenen oyunların puanı PC'ye göreydi: bir kereliğine platform bazlı puanla güncelle.
async function migrateMetascores() {
  const todo = db.games.filter(g => !g.metacriticLocked && !Array.isArray(g.metacritic?.platforms));
  if (!todo.length) return;
  console.log(`  ${todo.length} oyunun Metascore'u en çok incelenen platforma göre güncelleniyor…`);
  for (const g of todo) {
    const mc = await metacriticFind(g.title, [g.metacritic?.url].filter(Boolean));
    g.metacritic = mc
      ? { score: mc.score, url: mc.url, platform: mc.platform || null, reviews: mc.reviews || null, platforms: mc.platforms || [] }
      : { ...(g.metacritic || {}), platforms: [] }; // bulunamadıysa eskisini koru, tekrar denemesin
    if (!g.metacritic.score) g.metacritic = null;
  }
  await saveDb();
  console.log('  Metascore güncellemesi bitti.');
}

await loadAll();
getRates();
migrateMetascores().catch(e => console.warn('Metascore güncellemesi yarıda kaldı:', e.message));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    return await serveStatic(res, url.pathname);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'Sunucu hatası: ' + e.message });
  }
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.error(`\n  ${PORT} portu kullanımda. Raf zaten açık olabilir: http://localhost:${PORT}\n`);
  else console.error(e);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  Raf hazır →  http://localhost:${PORT}\n  Kapatmak için: Ctrl + C\n`);
});
