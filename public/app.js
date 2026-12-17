// Raf — arayüz

const $ = s => document.querySelector(s);

const PLATFORMS = {
  steam: 'Steam',
  epic: 'Epic Games',
  ubisoft: 'Ubisoft Connect',
  ea: 'EA App',
  gog: 'GOG',
  xbox: 'Xbox / Game Pass',
  battlenet: 'Battle.net',
  playstation: 'PlayStation',
  switch: 'Switch',
  other: 'Diğer',
};
const STATUS = { queue: 'Sırada', playing: 'Oynuyorum', done: 'Bitti' };
const SORTS = {
  owned: { added: 'Son eklenen', name: 'Ada göre', score: 'Puana göre', short: 'Kısadan uzuna', long: 'Uzundan kısaya', year: 'Yeniden eskiye', old: 'Eskiden yeniye' },
  wishlist: { added: 'Son eklenen', price: 'Ucuzdan pahalıya', cut: 'En büyük indirim', score: 'Puana göre', short: 'Kısadan uzuna', name: 'Ada göre' },
};

// ------------------------------------------------------------ durum

const prefs = (() => {
  try { return JSON.parse(localStorage.getItem('raf.prefs')) || {}; } catch { return {}; }
})();
const state = {
  games: [],
  rates: null,
  config: { hasItadKey: false },
  loaded: false,
  syncing: false,
  tab: prefs.tab === 'wishlist' ? 'wishlist' : 'owned',
  sort: { owned: prefs.sortOwned || 'added', wishlist: prefs.sortWishlist || 'added' },
  status: 'all',
  plat: 'all',
  onlyCut: false,
  q: '',
  openId: null,
};
function savePrefs() {
  try {
    localStorage.setItem('raf.prefs', JSON.stringify({ tab: state.tab, sortOwned: state.sort.owned, sortWishlist: state.sort.wishlist }));
  } catch {}
}

// ------------------------------------------------------------ yardımcılar

async function api(path, { method = 'GET', body, signal } = {}) {
  const res = await fetch('/api/' + path, {
    method,
    signal,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Bir şeyler ters gitti');
  return data;
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf0 = new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 1 });
const nf2 = new Intl.NumberFormat('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function tl(n, precise = false) {
  if (n == null) return '—';
  if (n === 0) return 'Ücretsiz';
  return (precise || n < 100 ? nf2 : nf0).format(n) + ' ₺';
}
function money(m) {
  if (!m) return '';
  const sym = { USD: '$', EUR: '€', GBP: '£' }[m.currency];
  return sym ? sym + nf2.format(m.amount) : nf2.format(m.amount) + ' ' + m.currency;
}
const hours = h => (h == null ? null : (h < 10 ? nf1.format(h) : nf0.format(h)) + ' sa');
const scoreClass = s => (s == null ? 'none' : s >= 75 ? 'good' : s >= 50 ? 'mid' : 'bad');
// "PlayStation 4 · 90 inceleme" gibi, puanın nereden geldiğini anlatan kısa metin
function mcSource(mc) {
  if (!mc) return '';
  if (mc.manual) return 'elle girildi';
  return [mc.platform, mc.reviews ? `${mc.reviews} inceleme` : null].filter(Boolean).join(' · ');
}

function ago(ts) {
  if (!ts) return 'hiç';
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return 'az önce';
  if (m < 60) return `${m} dk önce`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} sa önce`;
  return `${Math.round(h / 24)} gün önce`;
}

const FALLBACK_TONES = ['#3b2c25', '#273430', '#2c2c3a', '#3a3224', '#36272e', '#25333a', '#33331f'];
const toneFor = t => FALLBACK_TONES[[...String(t)].reduce((a, c) => a + c.charCodeAt(0), 0) % FALLBACK_TONES.length];

function coverHTML(g) {
  const list = g.covers || [];
  if (!list.length) return fallbackCover(g.title);
  return `<div class="cover"><img src="${esc(list[0])}" alt="" loading="lazy" data-covers="${esc(JSON.stringify(list))}" data-i="0" data-title="${esc(g.title)}"></div>`;
}
const fallbackCover = title => `<div class="cover fallback" style="--fb:${toneFor(title)}"><span>${esc(title)}</span></div>`;

// Kapak yüklenemezse sıradaki adayı dene, hiçbiri yoksa tipografik kapak
document.addEventListener('error', e => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement)) return;
  if (img.dataset.covers) {
    const list = JSON.parse(img.dataset.covers);
    const i = Number(img.dataset.i) + 1;
    if (i < list.length) { img.dataset.i = i; img.src = list[i]; return; }
    img.closest('.cover').outerHTML = fallbackCover(img.dataset.title);
  } else if (img.dataset.alt && img.src !== img.dataset.alt) {
    img.src = img.dataset.alt;
  } else {
    img.style.visibility = 'hidden';
  }
}, true);

let toastTimer;
function toast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), isError ? 4500 : 2600);
}

const isLow = g => g.best && g.prices?.historyLowTRY != null && g.best.priceTRY <= g.prices.historyLowTRY * 1.005;

// ------------------------------------------------------------ görünüm

function visibleGames() {
  const tab = state.tab;
  let list = state.games.filter(g => g.list === tab);
  if (tab === 'owned') {
    // "Hepsi" biten oyunları göstermez; onlar yalnızca "Bitti" filtresinde
    list = list.filter(g => state.status === 'all' ? g.status !== 'done' : (g.status || 'queue') === state.status);
    if (state.plat !== 'all') list = list.filter(g => g.platforms?.includes(state.plat));
  } else if (state.onlyCut) {
    list = list.filter(g => g.best?.cut > 0);
  }
  if (state.q) {
    const q = state.q.toLocaleLowerCase('tr');
    list = list.filter(g => g.title.toLocaleLowerCase('tr').includes(q));
  }
  const INF = Infinity;
  const by = {
    added: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
    name: (a, b) => a.title.localeCompare(b.title, 'tr'),
    score: (a, b) => (b.metacritic?.score ?? -1) - (a.metacritic?.score ?? -1),
    short: (a, b) => (a.hltb?.main ?? INF) - (b.hltb?.main ?? INF),
    long: (a, b) => (b.hltb?.main ?? -1) - (a.hltb?.main ?? -1),
    year: (a, b) => (b.year ?? 0) - (a.year ?? 0),
    old: (a, b) => (a.year ?? INF) - (b.year ?? INF),
    price: (a, b) => (a.best?.priceTRY ?? INF) - (b.best?.priceTRY ?? INF),
    cut: (a, b) => (b.best?.cut ?? 0) - (a.best?.cut ?? 0),
  };
  return list.sort(by[state.sort[tab]] || by.added);
}

function render() {
  renderTabs();
  renderSummary();
  renderToolbar();
  renderGrid();
  renderFoot();
  if (state.openId) renderDrawer();
}

function renderTabs() {
  const n = l => state.games.filter(g => g.list === l).length;
  $('#countOwned').textContent = n('owned');
  $('#countWishlist').textContent = n('wishlist');
  document.querySelectorAll('.tab').forEach(t => t.setAttribute('aria-selected', String(t.dataset.tab === state.tab)));
  $('#settingsBtn').classList.toggle('alert', !state.config.hasItadKey);
}

function renderSummary() {
  const el = $('#summary');
  const list = state.games.filter(g => g.list === state.tab);
  if (!state.loaded || !list.length) { el.innerHTML = ''; return; }
  const sep = '<span class="sep">/</span>';
  const parts = [`<b>${list.length}</b> oyun`];

  if (state.tab === 'owned') {
    const playing = list.filter(g => g.status === 'playing').length;
    const left = list.filter(g => g.status !== 'done');
    const sum = left.reduce((a, g) => a + (g.hltb?.main || 0), 0);
    const scored = list.filter(g => g.metacritic?.score);
    if (playing) parts.push(`<b>${playing}</b> oynanıyor`);
    if (sum > 0) parts.push(`bitirmek için ≈ <b>${nf0.format(sum)} saat</b> <span style="color:var(--dim)">(günde 2 saatle ${nf0.format(Math.ceil(sum / 2))} gün)</span>`);
    if (scored.length) parts.push(`ort. Metascore <b>${Math.round(scored.reduce((a, g) => a + g.metacritic.score, 0) / scored.length)}</b>`);
  } else {
    const priced = list.filter(g => g.best);
    const total = priced.reduce((a, g) => a + g.best.priceTRY, 0);
    const cut = list.filter(g => g.best?.cut > 0).length;
    const lows = list.filter(isLow).length;
    if (priced.length) parts.push(`hepsi en ucuzundan <b>${tl(total)}</b>`);
    if (cut) parts.push(`<b>${cut}</b> indirimde`);
    if (lows) parts.push(`<b>${lows}</b> tarihi dipte`);
  }
  el.innerHTML = parts.join(sep);
}

let toolbarKey = '';
function renderToolbar() {
  const el = $('#toolbar');
  const list = state.games.filter(g => g.list === state.tab);
  if (!list.length) { el.innerHTML = ''; toolbarKey = ''; return; }

  const plats = [...new Set(list.flatMap(g => g.platforms || []))];
  const lastSync = Math.max(0, ...list.map(g => g.prices?.updatedAt || 0));
  const key = JSON.stringify([state.tab, state.sort, state.status, state.plat, state.onlyCut, plats, state.syncing, Math.floor(lastSync / 60000)]);
  if (key === toolbarKey) return; // arama kutusunun odağını korumak için gereksiz yere yeniden çizme
  toolbarKey = key;

  const chip = (attr, val, label, on) => `<button class="chip" data-${attr}="${val}" aria-pressed="${on}">${label}</button>`;
  const sortSel = `<label><span class="field-label">Sırala</span><select class="select" id="sortSel">${Object.entries(SORTS[state.tab]).map(([k, v]) => `<option value="${k}" ${state.sort[state.tab] === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>`;
  const filter = `<input class="filter-input" id="filterInput" type="search" placeholder="Listede ara" value="${esc(state.q)}">`;

  if (state.tab === 'owned') {
    el.innerHTML = `
      ${sortSel}
      <div class="chips">${chip('status', 'all', 'Hepsi', state.status === 'all')}${Object.entries(STATUS).map(([k, v]) => chip('status', k, v, state.status === k)).join('')}</div>
      ${plats.length > 1 ? `<div class="chips">${chip('plat', 'all', 'Tüm platformlar', state.plat === 'all')}${plats.map(p => chip('plat', p, PLATFORMS[p] || p, state.plat === p)).join('')}</div>` : ''}
      <span class="push">${filter}</span>`;
  } else {
    el.innerHTML = `
      ${sortSel}
      <div class="chips">${chip('cut', '1', 'Sadece indirimdekiler', state.onlyCut)}</div>
      ${filter}
      <span class="sync push">${state.syncing ? 'fiyatlar güncelleniyor…' : `fiyatlar ${ago(lastSync)}`}${state.syncing ? '' : ' · <button id="syncBtn">yenile</button>'}</span>`;
  }
}

function cardHTML(g, i) {
  const s = g.metacritic?.score ?? null;
  const delay = `style="animation-delay:${Math.min(i, 20) * 25}ms"`;
  const h = hours(g.hltb?.main);
  const meta = [g.year && `<span>${g.year}</span>`, h && `<span class="hl">${h}</span>`].filter(Boolean).join('');

  let extra = '';
  let stamp = '';
  let dot = '';
  if (g.list === 'owned') {
    if (g.status === 'playing' || g.status === 'done') dot = `<span class="status-dot ${g.status}">${STATUS[g.status]}</span>`;
    if (g.platforms?.length) extra = `<div class="plats">${g.platforms.map(p => `<span class="plat">${esc(PLATFORMS[p] || p)}</span>`).join('')}</div>`;
  } else {
    const b = g.best;
    if (b) {
      if (isLow(g)) stamp = `<span class="stamp">TARİHİ DİP</span>`;
      else if (b.cut > 0) stamp = `<span class="stamp low">-%${b.cut}</span>`;
      extra = `
        <span class="tag ${b.cut > 0 ? 'cut' : ''}"><span class="now">${tl(b.priceTRY)}</span>${b.cut > 0 && b.regularTRY ? `<span class="was">${tl(b.regularTRY)}</span>` : ''}</span>
        <span class="price-sub">${esc(b.shop)}${g.prices?.historyLowTRY != null ? ` · dip <b>${tl(g.prices.historyLowTRY)}</b>` : ''}</span>`;
    } else {
      extra = `<span class="tag none"><span class="now">${g.comingSoon ? 'Henüz çıkmadı' : g.prices ? 'Fiyat bulunamadı' : !state.config.hasItadKey && !g.steamAppId ? 'ITAD anahtarı gerekli' : 'Fiyat bekleniyor'}</span></span>`;
    }
  }

  return `
    <button class="card ${g.status === 'done' && g.list === 'owned' ? 'done' : ''}" data-open="${g.id}" ${delay}>
      <div class="cover-wrap">
        ${coverHTML(g)}
        <span class="score ${scoreClass(s)}" title="${esc(mcSource(g.metacritic) ? 'Metascore · ' + mcSource(g.metacritic) : 'Metascore')}">${s ?? 'tbd'}</span>
        ${stamp}${dot}
      </div>
      <div class="card-body">
        <h3>${esc(g.title)}</h3>
        ${meta ? `<div class="meta">${meta}</div>` : ''}
        ${extra}
      </div>
    </button>`;
}

function renderGrid() {
  const el = $('#grid');
  if (!state.loaded) {
    el.innerHTML = Array.from({ length: 6 }, () => `<div class="card skeleton"><div class="cover"></div><div class="line"></div><div class="line"></div></div>`).join('');
    return;
  }
  const all = state.games.filter(g => g.list === state.tab);
  if (!all.length) {
    const owned = state.tab === 'owned';
    el.innerHTML = `
      <div class="empty">
        <div class="shelf"><i></i><i></i><i></i></div>
        <h2>${owned ? 'Raf henüz boş.' : 'Alınacak bir şey yok.'}</h2>
        <p>${owned ? 'Sahip olduğun ama henüz oynamadığın oyunları ekle. Puanı, süresi ve kapağı otomatik gelir.' : 'Göz koyduğun oyunları ekle; Steam, Epic, Ubisoft ve diğer mağazalardaki Türkiye fiyatlarını yan yana gör.'}</p>
        <button class="btn primary" data-add>+ İlk oyunu ekle</button>
      </div>`;
    return;
  }
  const list = visibleGames();
  el.innerHTML = list.length ? list.map(cardHTML).join('') : `<div class="empty"><p>Bu filtreye uyan oyun yok.</p></div>`;
}

function renderFoot() {
  const r = state.rates;
  const rate = r ? `1 USD = ${nf2.format(r.USD)} ₺ · 1 EUR = ${nf2.format(r.EUR)} ₺ <span title="${esc(r.source)}">(${esc(String(r.date).slice(0, 16))})</span>` : 'Kur bilgisi alınamadı';
  $('#foot').innerHTML = `
    <span>${rate}</span>
    <span>${state.config.hasItadKey ? '' : '<a href="#" data-settings>Tüm mağazaların fiyatları için ITAD anahtarı ekle</a> · '}veri: Steam, IsThereAnyDeal, HowLongToBeat, Metacritic</span>`;
}

// ------------------------------------------------------------ çekmece

const drawer = $('#drawer');
const scrim = $('#scrim');
let drawerUi = { editing: false, buying: false, confirmDelete: false, busy: false };

function openDrawer(id) {
  state.openId = id;
  drawerUi = { editing: false, buying: false, confirmDelete: false, busy: false, buyPlats: [] };
  renderDrawer();
  scrim.hidden = false;
  document.body.classList.add('locked');
  requestAnimationFrame(() => { drawer.classList.add('open'); drawer.setAttribute('aria-hidden', 'false'); drawer.focus(); });
}
function closeDrawer() {
  state.openId = null;
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  scrim.hidden = true;
  document.body.classList.remove('locked');
}

function renderDrawer() {
  const g = state.games.find(x => x.id === state.openId);
  if (!g) return closeDrawer();
  const s = g.metacritic?.score ?? null;
  const sub = [g.year, g.developer, g.genres?.length ? g.genres.join(', ') : null].filter(Boolean).map(esc).join(' · ');
  const stat = (v, k, cls = '') => `<div class="stat ${cls}"><div class="v ${cls === 'mc' ? scoreClass(s) : ''}">${v ?? '<span style="color:var(--dim)">—</span>'}</div><div class="k">${k}</div></div>`;
  const hv = h => (h == null ? null : `${h < 10 ? nf1.format(h) : nf0.format(h)}<small>sa</small>`);

  const links = [
    g.links?.steam && `<a href="${esc(g.links.steam)}" target="_blank" rel="noopener">Steam</a>`,
    g.metacritic?.url && `<a href="${esc(g.metacritic.url)}" target="_blank" rel="noopener">Metacritic</a>`,
    g.hltb?.url && `<a href="${esc(g.hltb.url)}" target="_blank" rel="noopener">HowLongToBeat</a>`,
    g.links?.itad && `<a href="${esc(g.links.itad)}" target="_blank" rel="noopener">IsThereAnyDeal</a>`,
  ].filter(Boolean).join(' · ');

  const editRow = drawerUi.editing ? `
    <form class="edit-row" id="editForm">
      <input name="metascore" inputmode="numeric" placeholder="Metascore" value="${s ?? ''}" style="max-width:110px">
      <input name="hltbMain" inputmode="decimal" placeholder="Ana hikâye (saat)" value="${g.hltb?.main ?? ''}" style="max-width:150px">
      <input name="year" inputmode="numeric" placeholder="Yıl" value="${g.year ?? ''}" style="max-width:80px">
      <input name="hltbUrl" placeholder="ya da HowLongToBeat linki yapıştır">
      <button class="btn small primary" type="submit">Kaydet</button>
    </form>` : '';

  const warn = g.hltbFailed && !g.hltb?.main
    ? `<p class="hint warn">HowLongToBeat’ten süre alınamadı. “Düzelt”e basıp oyunun HLTB linkini yapıştırırsan oradan çekerim.</p>` : '';

  let listSection = '';
  if (g.list === 'owned') {
    const plats = g.platforms || [];
    listSection = `
      <div class="d-section">
        <h4 class="d-label">Durum</h4>
        <div class="seg">${Object.entries(STATUS).map(([k, v]) => `<button data-status="${k}" aria-pressed="${(g.status || 'queue') === k}">${v}</button>`).join('')}</div>
      </div>
      <div class="d-section">
        <h4 class="d-label">Nerede sahibim</h4>
        <div class="chips">${Object.entries(PLATFORMS).map(([k, v]) => `<button class="chip" data-plat-toggle="${k}" aria-pressed="${plats.includes(k)}">${v}</button>`).join('')}</div>
      </div>`;
  } else {
    listSection = `<div class="d-section">${pricesHTML(g)}</div>`;
    if (drawerUi.buying) {
      listSection += `
        <div class="d-section">
          <h4 class="d-label">Hangi platformdan aldın?</h4>
          <div class="chips">${Object.entries(PLATFORMS).map(([k, v]) => `<button class="chip" data-buy-plat="${k}" aria-pressed="${drawerUi.buyPlats.includes(k)}">${v}</button>`).join('')}</div>
          <div class="d-actions" style="margin-top:16px">
            <button class="btn primary small" data-act="confirm-buy">Oynanacaklara taşı</button>
            <button class="btn small" data-act="cancel-buy">Vazgeç</button>
          </div>
        </div>`;
    }
  }

  drawer.innerHTML = `
    <div class="d-hero">
      ${g.covers?.[0] ? `<div class="backdrop" style="background-image:url('${esc(g.covers[0])}')"></div>` : ''}
      <button class="icon-btn d-close" data-act="close" aria-label="Kapat">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>
      </button>
      ${coverHTML(g)}
      <div>
        <h2 class="d-title">${esc(g.title)}</h2>
        ${sub ? `<div class="d-sub">${sub}</div>` : ''}
      </div>
    </div>

    <div class="d-section">
      <h4 class="d-label"><span>Puan ve süre</span><button data-act="edit">${drawerUi.editing ? 'Kapat' : 'Düzelt'}</button></h4>
      <div class="stats">
        ${stat(s, 'Metascore', 'mc')}
        ${stat(hv(g.hltb?.main), 'Ana hikâye')}
        ${stat(hv(g.hltb?.plus), 'Ana + ekstra')}
        ${stat(hv(g.hltb?.completionist), '%100')}
      </div>
      ${mcLine(g.metacritic)}${warn}${editRow}
    </div>

    ${g.description ? `<div class="d-section"><p class="d-desc">${esc(g.description)}</p></div>` : ''}

    ${listSection}

    <div class="d-section">
      <div class="d-actions">
        ${g.list === 'wishlist' && !drawerUi.buying ? `<button class="btn primary small" data-act="buy">Satın aldım</button>` : ''}
        ${g.list === 'owned' ? `<button class="btn small" data-act="to-wishlist">Alınacaklara taşı</button>` : ''}
        <button class="btn small" data-act="refresh" ${drawerUi.busy ? 'disabled' : ''}>${drawerUi.busy ? 'Yenileniyor…' : 'Bilgileri yenile'}</button>
        <button class="btn small danger" data-act="delete">${drawerUi.confirmDelete ? 'Emin misin? Sil' : 'Sil'}</button>
      </div>
      ${links ? `<p class="hint">${links}</p>` : ''}
    </div>`;
}

// Metascore'un kaynağı + diğer platformların puanları
function mcLine(mc) {
  if (!mc?.score) return '';
  const src = mcSource(mc);
  const others = (mc.platforms || []).filter(p => p.name !== mc.platform);
  const otherTxt = others.length && !mc.manual
    ? ` <span style="color:var(--dim)">· diğerleri: ${others.map(p => `${esc(p.name)} ${p.score} (${p.reviews})`).join(', ')}</span>` : '';
  if (!src && !otherTxt) return '';
  return `<p class="hint">Metascore: ${esc(src || '—')}${!mc.manual && mc.platform && mc.platforms?.length > 1 ? ' (en çok incelenen platform)' : ''}${otherTxt}</p>`;
}

function pricesHTML(g) {
  const p = g.prices;
  if (!p) return `<h4 class="d-label">Fiyatlar</h4><p class="hint">Fiyatlar henüz alınmadı.</p>`;
  const deals = p.deals || [];
  const rows = deals.map((d, i) => `
    <tr class="${i === 0 && d.priceTRY != null ? 'best' : ''}">
      <td>${esc(d.shop)}</td>
      <td><b>${tl(d.priceTRY, true)}</b>${d.price?.currency !== 'TRY' ? `<span class="orig">${money(d.price)}</span>` : ''}</td>
      <td class="hide-sm">${d.cut > 0 ? tl(d.regularTRY, true) : '<span style="color:var(--dim)">—</span>'}</td>
      <td>${d.cut > 0 ? `<span class="cutp">-%${d.cut}</span>` : '<span style="color:var(--dim)">—</span>'}</td>
      <td class="hide-sm">${d.storeLowTRY != null ? tl(d.storeLowTRY, true) : '<span style="color:var(--dim)">—</span>'}</td>
      <td>${d.url ? `<a class="go" href="${esc(d.url)}" target="_blank" rel="noopener" title="Mağazaya git">↗</a>` : ''}</td>
    </tr>`).join('');

  return `
    <h4 class="d-label"><span>Türkiye fiyatları</span><span>${ago(p.updatedAt)}</span></h4>
    ${deals.length ? `
      <table class="prices">
        <thead><tr><th>Mağaza</th><th>Şimdi</th><th class="hide-sm">Normal</th><th>İndirim</th><th class="hide-sm">Mağaza dibi</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>` : `<p class="hint">${g.comingSoon ? 'Oyun henüz satışta değil.' : 'Hiçbir mağazada fiyat bulunamadı.'}</p>`}
    ${p.historyLowTRY != null ? `
      <div class="low-box">
        <span class="k">Tüm zamanların en düşüğü<br><span style="font-size:12px;color:var(--dim)">Türkiye, tüm mağazalar</span></span>
        <span class="v">${tl(p.historyLowTRY, true)}${p.historyLow?.currency !== 'TRY' ? `<span class="orig" style="display:block;font-size:11px;font-weight:400;color:var(--dim);text-align:right">${money(p.historyLow)}</span>` : ''}</span>
      </div>` : ''}
    ${!state.config.hasItadKey ? `<p class="hint">Şu an sadece Steam fiyatı görünüyor. Epic, Ubisoft, GOG, Microsoft Store ve diğerleri ile en düşük fiyat geçmişi için <a href="#" data-settings>ücretsiz IsThereAnyDeal anahtarı ekle</a>.</p>` : ''}
    <p class="hint" style="color:var(--dim)">Dolar ve euro fiyatları güncel kurla TL’ye çevrilir.</p>`;
}

async function patchGame(id, body, msg) {
  try {
    const { game } = await api('games/' + id, { method: 'PATCH', body });
    replaceGame(game);
    if (msg) toast(msg);
  } catch (e) { toast(e.message, true); }
}
function replaceGame(game) {
  const i = state.games.findIndex(g => g.id === game.id);
  if (i >= 0) state.games[i] = game; else state.games.unshift(game);
  render();
}

drawer.addEventListener('click', async e => {
  const g = state.games.find(x => x.id === state.openId);
  if (!g) return;
  const t = e.target.closest('button, a');
  if (!t) return;

  if (t.matches('[data-settings]')) { e.preventDefault(); return openSettings(); }
  if (t.dataset.status) return patchGame(g.id, { status: t.dataset.status });
  if (t.dataset.platToggle) {
    const set = new Set(g.platforms || []);
    set.has(t.dataset.platToggle) ? set.delete(t.dataset.platToggle) : set.add(t.dataset.platToggle);
    return patchGame(g.id, { platforms: [...set] });
  }
  if (t.dataset.buyPlat) {
    const k = t.dataset.buyPlat;
    drawerUi.buyPlats = drawerUi.buyPlats.includes(k) ? drawerUi.buyPlats.filter(x => x !== k) : [...drawerUi.buyPlats, k];
    return renderDrawer();
  }

  switch (t.dataset.act) {
    case 'close': return closeDrawer();
    case 'edit': drawerUi.editing = !drawerUi.editing; return renderDrawer();
    case 'buy':
      drawerUi.buying = true;
      drawerUi.buyPlats = guessPlatform(g.best?.shop);
      renderDrawer();
      return drawer.scrollTo({ top: drawer.scrollHeight, behavior: 'smooth' });
    case 'cancel-buy': drawerUi.buying = false; return renderDrawer();
    case 'confirm-buy':
      await patchGame(g.id, { list: 'owned', platforms: drawerUi.buyPlats }, 'Oynanacaklara taşındı. İyi oyunlar!');
      return closeDrawer();
    case 'to-wishlist':
      await patchGame(g.id, { list: 'wishlist' }, 'Alınacaklara taşındı');
      return closeDrawer();
    case 'refresh':
      drawerUi.busy = true; renderDrawer();
      try { const { game } = await api(`games/${g.id}/refresh`, { method: 'POST' }); drawerUi.busy = false; replaceGame(game); toast('Bilgiler güncellendi'); }
      catch (err) { drawerUi.busy = false; renderDrawer(); toast(err.message, true); }
      return;
    case 'delete':
      if (!drawerUi.confirmDelete) { drawerUi.confirmDelete = true; return renderDrawer(); }
      try {
        await api('games/' + g.id, { method: 'DELETE' });
        state.games = state.games.filter(x => x.id !== g.id);
        closeDrawer(); render(); toast(`${g.title} silindi`);
      } catch (err) { toast(err.message, true); }
  }
});

drawer.addEventListener('submit', async e => {
  if (e.target.id !== 'editForm') return;
  e.preventDefault();
  const g = state.games.find(x => x.id === state.openId);
  const f = new FormData(e.target);
  const body = {};
  const ms = f.get('metascore').trim();
  const hm = f.get('hltbMain').trim();
  const yr = f.get('year').trim();
  const url = f.get('hltbUrl').trim();
  if (ms !== String(g.metacritic?.score ?? '')) body.metascore = ms || null;
  if (url) body.hltbUrl = url;
  else if (hm !== String(g.hltb?.main ?? '')) body.hltbMain = hm || null;
  if (yr !== String(g.year ?? '')) body.year = yr;
  if (!Object.keys(body).length) { drawerUi.editing = false; return renderDrawer(); }
  drawerUi.editing = false;
  await patchGame(g.id, body, 'Kaydedildi');
});

function guessPlatform(shop = '') {
  const s = shop.toLowerCase();
  if (s.includes('steam')) return ['steam'];
  if (s.includes('epic')) return ['epic'];
  if (s.includes('ubisoft')) return ['ubisoft'];
  if (s.includes('gog')) return ['gog'];
  if (s.includes('microsoft')) return ['xbox'];
  if (s.includes('blizzard')) return ['battlenet'];
  return [];
}

scrim.addEventListener('click', closeDrawer);

// ------------------------------------------------------------ oyun ekleme

const addModal = $('#addModal');
const input = $('#searchInput');
const resultsEl = $('#results');
const stepSearch = $('#stepSearch');
const stepConfirm = $('#stepConfirm');
let results = [];
let active = 0;
let searchCtl = null;
let searchTimer = null;
let pick = null;

function openAdd() {
  if (state.openId) closeDrawer();
  stepSearch.hidden = false;
  stepConfirm.hidden = true;
  input.value = '';
  results = [];
  resultsEl.innerHTML = '';
  addModal.showModal();
  input.focus();
}

input.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = input.value.trim();
  if (q.length < 2) { resultsEl.innerHTML = ''; results = []; return; }
  searchTimer = setTimeout(() => runSearch(q), 260);
});

async function runSearch(q) {
  searchCtl?.abort();
  searchCtl = new AbortController();
  if (!results.length) resultsEl.innerHTML = `<li class="note">Aranıyor…</li>`;
  try {
    const d = await api('search?q=' + encodeURIComponent(q), { signal: searchCtl.signal });
    results = d.results;
    active = 0;
    renderResults();
  } catch (e) {
    if (e.name !== 'AbortError') resultsEl.innerHTML = `<li class="note">Arama yapılamadı: ${esc(e.message)}</li>`;
  }
}

function renderResults() {
  if (!results.length) { resultsEl.innerHTML = `<li class="note">Sonuç yok. Adı farklı yazmayı dene (İngilizce adıyla aramak genelde daha iyi sonuç verir).</li>`; return; }
  resultsEl.innerHTML = results.map((r, i) => `
    <li class="result ${i === active ? 'active' : ''}" data-i="${i}">
      <img class="thumb" src="${esc(r.thumb || r.thumbAlt || '')}" data-alt="${esc(r.thumbAlt || '')}" alt="" loading="lazy">
      <div style="min-width:0">
        <div class="t">${esc(r.title)}</div>
        <div class="s">${r.sources.join(' · ')}</div>
      </div>
      <div class="r">
        ${r.already ? `<span class="badge">${r.already === 'owned' ? 'rafta' : 'listede'}</span>` : ''}
        ${r.metascore ? `<span class="ms" style="background:var(--${scoreClass(r.metascore)})">${r.metascore}</span>` : ''}
      </div>
    </li>`).join('');
}

function setActive(i) {
  active = (i + results.length) % results.length;
  resultsEl.querySelectorAll('.result').forEach((el, j) => el.classList.toggle('active', j === active));
  resultsEl.querySelector('.result.active')?.scrollIntoView({ block: 'nearest' });
}

input.addEventListener('keydown', e => {
  if (!results.length) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 1); }
  if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1); }
  if (e.key === 'Enter') { e.preventDefault(); choose(results[active]); }
});
resultsEl.addEventListener('mousemove', e => {
  const li = e.target.closest('.result');
  if (li && Number(li.dataset.i) !== active) setActive(Number(li.dataset.i));
});
resultsEl.addEventListener('click', e => {
  const li = e.target.closest('.result');
  if (li) choose(results[Number(li.dataset.i)]);
});

function choose(r) {
  pick = { ...r, list: state.tab, platforms: r.steamAppId ? ['steam'] : [] };
  renderConfirm();
  stepSearch.hidden = true;
  stepConfirm.hidden = false;
  stepConfirm.querySelector('[data-act="add"]')?.focus();
}

function renderConfirm(working = false) {
  const owned = pick.list === 'owned';
  stepConfirm.innerHTML = `
    <div class="confirm">
      <div class="cover"><img src="${esc(pick.thumb || pick.thumbAlt || '')}" data-alt="${esc(pick.thumbAlt || '')}" alt=""></div>
      <div>
        <h2>${esc(pick.title)}</h2>
        ${working ? `
          <div class="working">
            <span class="on">Bilgiler toplanıyor</span>
            <span>Steam ve IsThereAnyDeal’den künye ve kapak</span>
            <span>Metacritic puanı, HowLongToBeat süresi</span>
            ${owned ? '' : '<span>Türkiye fiyatları ve en düşük fiyat</span>'}
          </div>` : `
          <div class="group">
            <h4 class="d-label">Nereye?</h4>
            <div class="seg">
              <button data-list="owned" aria-pressed="${owned}">Oynanacaklar</button>
              <button data-list="wishlist" aria-pressed="${!owned}">Alınacaklar</button>
            </div>
          </div>
          ${owned ? `
            <div class="group">
              <h4 class="d-label">Nerede sahibim</h4>
              <div class="chips">${Object.entries(PLATFORMS).map(([k, v]) => `<button class="chip" data-pick-plat="${k}" aria-pressed="${pick.platforms.includes(k)}">${v}</button>`).join('')}</div>
            </div>` : ''}
          ${pick.already ? `<p class="hint warn">Bu oyun zaten ${pick.already === 'owned' ? 'Oynanacaklar' : 'Alınacaklar'} listende.</p>` : ''}
          <div class="actions">
            <button class="btn primary" data-act="add">Ekle</button>
            <button class="btn" data-act="back">Geri</button>
          </div>`}
      </div>
    </div>`;
}

stepConfirm.addEventListener('click', async e => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.dataset.list) { pick.list = t.dataset.list; return renderConfirm(); }
  if (t.dataset.pickPlat) {
    const k = t.dataset.pickPlat;
    pick.platforms = pick.platforms.includes(k) ? pick.platforms.filter(x => x !== k) : [...pick.platforms, k];
    return renderConfirm();
  }
  if (t.dataset.act === 'back') {
    stepConfirm.hidden = true; stepSearch.hidden = false; input.focus(); return;
  }
  if (t.dataset.act === 'add') {
    renderConfirm(true);
    try {
      const { game } = await api('games', {
        method: 'POST',
        body: { title: pick.title, steamAppId: pick.steamAppId, itadId: pick.itadId, thumb: pick.thumb, list: pick.list, platforms: pick.list === 'owned' ? pick.platforms : [] },
      });
      state.games.unshift(game);
      state.tab = game.list;
      savePrefs();
      addModal.close();
      render();
      toast(`${game.title} eklendi`);
    } catch (err) {
      renderConfirm();
      toast(err.message, true);
    }
  }
});

addModal.addEventListener('click', e => {
  if (e.target === addModal || e.target.closest('[data-close]')) addModal.close();
});

// ------------------------------------------------------------ ayarlar

const settingsModal = $('#settingsModal');

function openSettings() {
  const has = state.config.hasItadKey;
  settingsModal.innerHTML = `
    <form id="settingsForm">
      <h2>Fiyat kaynağı</h2>
      <p>Steam fiyatları anahtarsız gelir. Epic Games, Ubisoft Store, GOG, Microsoft Store, Fanatical, GreenManGaming gibi mağazaların Türkiye fiyatları ve <b>tüm zamanların en düşük fiyatı</b> için ücretsiz bir IsThereAnyDeal anahtarı gerekir.</p>
      <ol>
        <li><a href="https://isthereanydeal.com/" target="_blank" rel="noopener">isthereanydeal.com</a>’da ücretsiz hesap aç.</li>
        <li><a href="https://isthereanydeal.com/apps/my/" target="_blank" rel="noopener">Apps → My Apps</a> sayfasında yeni bir uygulama oluştur.</li>
        <li>Verilen <b>API Key</b>’i aşağıya yapıştır.</li>
      </ol>
      <input name="itadKey" placeholder="${has ? 'Kayıtlı anahtar var (değiştirmek için yenisini yapıştır)' : 'API anahtarı'}" autocomplete="off" spellcheck="false">
      <p class="err" id="settingsErr">${has ? '<span class="ok">● Anahtar kayıtlı, tüm mağazalar aktif.</span>' : ''}</p>
      <div class="row">
        ${has ? '<button class="btn danger" type="button" data-act="remove">Anahtarı kaldır</button>' : ''}
        <button class="btn" type="button" data-act="cancel">Kapat</button>
        <button class="btn primary" type="submit">Kaydet</button>
      </div>
    </form>`;
  settingsModal.showModal();
}

async function saveConfig(itadKey) {
  const err = $('#settingsErr');
  err.textContent = itadKey ? 'Anahtar deneniyor, fiyatlar çekiliyor…' : '';
  try {
    const d = await api('config', { method: 'POST', body: { itadKey } });
    Object.assign(state, { games: d.games, rates: d.rates, config: d.config });
    settingsModal.close();
    toolbarKey = '';
    render();
    toast(itadKey ? 'Anahtar kaydedildi, tüm mağazalar aktif' : 'Anahtar kaldırıldı');
  } catch (e) {
    err.textContent = e.message;
  }
}

settingsModal.addEventListener('submit', e => {
  e.preventDefault();
  const key = new FormData(e.target).get('itadKey').trim();
  if (!key) return settingsModal.close();
  saveConfig(key);
});
settingsModal.addEventListener('click', e => {
  if (e.target === settingsModal) return settingsModal.close();
  const t = e.target.closest('[data-act]');
  if (t?.dataset.act === 'cancel') settingsModal.close();
  if (t?.dataset.act === 'remove') saveConfig('');
});

// ------------------------------------------------------------ genel olaylar

document.querySelector('.tabs').addEventListener('click', e => {
  const t = e.target.closest('.tab');
  if (!t || t.dataset.tab === state.tab) return;
  state.tab = t.dataset.tab;
  state.status = 'all'; state.plat = 'all'; state.onlyCut = false; state.q = '';
  savePrefs();
  render();
});

$('#toolbar').addEventListener('click', async e => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.dataset.status) state.status = t.dataset.status;
  else if (t.dataset.plat) state.plat = t.dataset.plat;
  else if (t.dataset.cut) state.onlyCut = !state.onlyCut;
  else if (t.id === 'syncBtn') return syncPrices(true);
  else return;
  render();
});
$('#toolbar').addEventListener('change', e => {
  if (e.target.id === 'sortSel') { state.sort[state.tab] = e.target.value; savePrefs(); render(); }
});
$('#toolbar').addEventListener('input', e => {
  if (e.target.id === 'filterInput') { state.q = e.target.value.trim(); renderGrid(); }
});

$('#grid').addEventListener('click', e => {
  if (e.target.closest('[data-add]')) return openAdd();
  const c = e.target.closest('[data-open]');
  if (c) openDrawer(c.dataset.open);
});
$('#addBtn').addEventListener('click', openAdd);
$('#settingsBtn').addEventListener('click', openSettings);
$('#foot').addEventListener('click', e => {
  if (e.target.closest('[data-settings]')) { e.preventDefault(); openSettings(); }
});

document.addEventListener('keydown', e => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName);
  if (e.key === '/' && !typing && !addModal.open && !settingsModal.open) { e.preventDefault(); openAdd(); }
  if (e.key === 'Escape' && state.openId && !addModal.open && !settingsModal.open) closeDrawer();
});

// ------------------------------------------------------------ başlangıç

async function syncPrices(force = false) {
  if (state.syncing) return;
  state.syncing = true;
  renderToolbar();
  try {
    const d = await api('prices', { method: 'POST', body: { force } });
    Object.assign(state, { games: d.games, rates: d.rates, config: d.config });
    if (force) toast('Fiyatlar güncellendi');
  } catch (e) {
    if (force) toast(e.message, true);
  } finally {
    state.syncing = false;
    render();
  }
}

async function boot() {
  render();
  try {
    const d = await api('state');
    Object.assign(state, { games: d.games, rates: d.rates, config: d.config, loaded: true });
  } catch (e) {
    state.loaded = true;
    toast('Sunucuya bağlanılamadı. server.js çalışıyor mu?', true);
  }
  render();
  const stale = state.games.some(g => g.list === 'wishlist' && (!g.prices || Date.now() - g.prices.updatedAt > 6 * 3600 * 1000));
  if (stale) syncPrices(false);
}

boot();
