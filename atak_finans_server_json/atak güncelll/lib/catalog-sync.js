'use strict';
/**
 * Marka kataloğu senkronizasyonu (İstikbal / Beko).
 *
 * Katalog, ERP ürün listesinden ayrı dosyalarda tutulur: data/catalog/<kaynak>.json
 * Böylece binlerce vitrin ürünü store.json'u şişirmez ve stok/satış verisine dokunmaz.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CATALOG_DIR = path.join(ROOT, 'data', 'catalog');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SOURCES = {
  istikbal: {
    brand: 'İstikbal',
    label: 'İstikbal',
    sitemapIndex: 'https://www.istikbal.com.tr/sitemap.xml',
    productPattern: /\/urun\//,
    // robots.txt: Crawl-delay: 30
    minDelayMs: 30000
  },
  beko: {
    brand: 'Beko',
    label: 'Beko',
    sitemapIndex: 'https://www.beko.com.tr/sitemap.xml',
    productPattern: /\/p\/|\/urun\//,
    minDelayMs: 5000
  }
};

const CATEGORY_RULES = [
  [/yatak-odasi|yatak-odas|gardrop|sifonyer|komodin/, 'yatak-odasi'],
  [/yatak|baza|baslik|uyku|sleep/, 'yatak-odasi'],
  [/koltuk|kanepe|berjer|puf|cek-yat|cekyat|oturma/, 'oturma-grubu'],
  [/yemek-odasi|masa|sandalye|vitrin|konsol/, 'yemek-odasi'],
  [/genc-oda|cocuk|ranza/, 'genc-odasi'],
  [/bahce|balkon/, 'bahce-mobilyasi'],
  [/hali|perde|nevresim|yorgan|yastik|tekstil/, 'ev-tekstili'],
  [/buzdolab|dondurucu/, 'buzdolabi'],
  [/camasir-makin|kurutma/, 'camasir-makinesi'],
  [/bulasik/, 'bulasik-makinesi'],
  [/firin|ocak|ankastre|davlumbaz|set-ustu/, 'pisiriciler'],
  [/klima|isitici|kombi/, 'klima'],
  [/televizyon|\btv\b|soundbar/, 'tv-elektronik'],
  [/supurge|blender|mikser|kettle|tost|kahve|air-fryer|fritoz/, 'kucuk-ev-aletleri']
];

function ensureDir() {
  fs.mkdirSync(CATALOG_DIR, { recursive: true });
}

function catalogPath(source) {
  return path.join(CATALOG_DIR, `${source}.json`);
}

const STATE_PATH = path.join(CATALOG_DIR, 'durum.json');

// Marka fiyatları her gün değişiyor: bu yaştan eski fiyat yayınlanmaz, "fiyat sorunuz" gösterilir.
function priceTtlHours() {
  const h = Number(process.env.ATAK_CATALOG_PRICE_TTL_HOURS || 36);
  return Number.isFinite(h) && h > 0 ? h : 36;
}

// Ayrıştırma hatası çoğu zaman saçma rakam üretir ("12 ay taksit" -> 12). Aralık dışı fiyat kaydedilmez.
const PRICE_MIN = Number(process.env.ATAK_CATALOG_PRICE_MIN || 100);
const PRICE_MAX = Number(process.env.ATAK_CATALOG_PRICE_MAX || 5000000);

function isSanePrice(n) {
  const v = Number(n);
  return Number.isFinite(v) && v >= PRICE_MIN && v <= PRICE_MAX;
}

/** Bir ürün için yayınlanabilir fiyat: panelden girilen fiyat her zaman geçerli, çekilen fiyat yaşlanınca gizlenir. */
function priceInfo(item, ttlHours = priceTtlHours()) {
  const manual = Number(item.manualPrice || 0);
  if (manual > 0) return { price: manual, status: 'manual', ageHours: 0 };

  const price = Number(item.listPrice || 0);
  if (!price) return { price: 0, status: 'none', ageHours: null };

  const at = Date.parse(item.priceAt || '');
  if (!Number.isFinite(at)) return { price: 0, status: 'stale', ageHours: null };

  const ageHours = Math.round(((Date.now() - at) / 3600000) * 10) / 10;
  if (ageHours > ttlHours) return { price: 0, status: 'stale', ageHours };
  return { price, status: 'fresh', ageHours };
}

function readState() {
  try {
    const data = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function writeState(source, patch) {
  ensureDir();
  const all = readState();
  all[source] = { ...(all[source] || {}), ...patch };
  const tmp = `${STATE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 1));
  fs.renameSync(tmp, STATE_PATH);
  return all[source];
}

// Katalog dosyaları MB boyutunda; her istekte yeniden ayrıştırmamak için mtime'a bakan önbellek
const cache = new Map();

function readCatalog(source) {
  const file = catalogPath(source);
  let mtime = 0;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return { source, updatedAt: '', items: [] };
  }
  const hit = cache.get(source);
  if (hit && hit.mtime === mtime) return hit.data;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const value = Array.isArray(data.items) ? data : { source, updatedAt: '', items: [] };
    cache.set(source, { mtime, data: value });
    return value;
  } catch {
    return { source, updatedAt: '', items: [] };
  }
}

function writeCatalog(source, items) {
  ensureDir();
  const payload = { source, updatedAt: new Date().toISOString(), count: items.length, items };
  const tmp = `${catalogPath(source)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload));
  fs.renameSync(tmp, catalogPath(source));
  return payload;
}

// Boş ya da yarım gelen veri mevcut kataloğu ezmesin: eski dosya olduğu gibi kalır.
const MIN_KEEP_RATIO = Number(process.env.ATAK_CATALOG_MIN_RATIO || 0.6);

function publishCatalog(source, items, previousCount) {
  if (!items.length) return { ok: false, reason: 'bos-veri', count: 0, previousCount };
  if (previousCount >= 5 && items.length < previousCount * MIN_KEEP_RATIO) {
    return { ok: false, reason: 'eksik-veri', count: items.length, previousCount };
  }
  const saved = writeCatalog(source, items);
  return { ok: true, count: saved.count, updatedAt: saved.updatedAt, previousCount };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function getText(url, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'tr-TR,tr;q=0.9'
      }
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

// Sitemap adresleri ASCII olduğu için ürün adlarındaki Türkçe harfler kaybolur.
// Ürün sayfası okunabildiğinde gerçek ad kullanılır; okunamadığında bu sözlük devreye girer.
const TR_WORDS = {
  takimi: 'Takımı', takim: 'Takım', uclu: 'Üçlü', ikili: 'İkili', tekli: 'Tekli', dortlu: 'Dörtlü',
  baslik: 'Başlık', basligi: 'Başlığı', yatak: 'Yatak', baza: 'Baza', sandikli: 'Sandıklı',
  surgulu: 'Sürgülü', kapakli: 'Kapaklı', acik: 'Açık', koyu: 'Koyu', cevizi: 'Cevizi', ceviz: 'Ceviz',
  masasi: 'Masası', masa: 'Masa', sandalye: 'Sandalye', sandalyesi: 'Sandalyesi', dolabi: 'Dolabı', dolap: 'Dolap',
  cekyat: 'Çekyat', 'cek-yat': 'Çekyat', berjer: 'Berjer', koltuk: 'Koltuk', kanepe: 'Kanepe', puf: 'Puf',
  genc: 'Genç', cocuk: 'Çocuk', odasi: 'Odası', oda: 'Oda', yemek: 'Yemek', mutfak: 'Mutfak',
  gardirop: 'Gardırop', sifonyer: 'Şifonyer', komodin: 'Komodin', aynali: 'Aynalı', aynasi: 'Aynası',
  kirmizi: 'Kırmızı', yesil: 'Yeşil', mor: 'Mor', pembe: 'Pembe', turuncu: 'Turuncu', bej: 'Bej',
  siyah: 'Siyah', beyaz: 'Beyaz', gri: 'Gri', mavi: 'Mavi', krem: 'Krem', antrasit: 'Antrasit',
  buzdolabi: 'Buzdolabı', camasir: 'Çamaşır', bulasik: 'Bulaşık', makinesi: 'Makinesi', firin: 'Fırın',
  supurge: 'Süpürge', isitici: 'Isıtıcı', televizyon: 'Televizyon', kopya: ''
};

function slugToName(slug) {
  return String(slug || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map(w => {
      const key = w.toLowerCase();
      if (key in TR_WORDS) return TR_WORDS[key];
      if (/^\d+x\d+$/i.test(w)) return w.toLowerCase();
      return w.charAt(0).toLocaleUpperCase('tr-TR') + w.slice(1);
    })
    .filter(Boolean)
    .join(' ');
}

function guessCategory(slug) {
  const s = String(slug || '').toLowerCase();
  for (const [re, cat] of CATEGORY_RULES) if (re.test(s)) return cat;
  return 'diger';
}

function codeFromUrl(url, prefix) {
  const slug = String(url).split('/').filter(Boolean).pop() || '';
  return `${prefix}-${slug.toUpperCase()}`.slice(0, 80);
}

function parsePrice(raw) {
  if (raw == null) return 0;
  let s = String(raw).replace(/[^\d.,]/g, '');
  if (!s) return 0;
  if (s.includes(',') && s.includes('.')) s = s.replace(/\./g, '').replace(',', '.');
  else if (s.includes(',')) s = s.replace(',', '.');
  const n = Number(s);
  // Marka sitesindeki fiyat aynen taşınır; kuruş varsa korunur
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
}

/** Sitemap index -> alt sitemap adresleri */
function parseSitemapIndex(xml) {
  return [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map(m => m[1]);
}

/** Ürün sitemap'i -> { url, images[], lastmod } kayıtları */
function parseProductSitemap(xml, productPattern) {
  const out = [];
  for (const block of xml.split('<url>').slice(1)) {
    const loc = (block.match(/<loc>\s*([^<\s]+)\s*<\/loc>/) || [])[1];
    if (!loc || !productPattern.test(loc)) continue;
    const images = [...block.matchAll(/<image:loc>\s*([^<\s]+)\s*<\/image:loc>/g)]
      .map(m => m[1])
      .filter(u => !/logo|banner|emptyname|placeholder/i.test(u));
    const lastmod = (block.match(/<lastmod>\s*([^<\s]+)\s*<\/lastmod>/) || [])[1] || '';
    out.push({ url: loc, images, lastmod });
  }
  return out;
}

/** Ürün sayfasından ad / fiyat / açıklama çıkar (JSON-LD, og:, IdeaSoft kalıpları) */
function parseProductPage(html) {
  const result = { name: '', price: 0, oldPrice: 0, description: '', images: [], specs: [] };
  if (!html || html.length < 400) return result;

  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    let data;
    try {
      data = JSON.parse(m[1].trim());
    } catch {
      continue;
    }
    const nodes = Array.isArray(data) ? data : [data, ...(Array.isArray(data['@graph']) ? data['@graph'] : [])];
    for (const node of nodes) {
      if (!node || String(node['@type'] || '').toLowerCase() !== 'product') continue;
      result.name = result.name || String(node.name || '');
      result.description = result.description || String(node.description || '');
      const img = node.image;
      if (img) result.images.push(...(Array.isArray(img) ? img : [img]).map(String));
      const offers = Array.isArray(node.offers) ? node.offers[0] : node.offers;
      if (offers) result.price = result.price || parsePrice(offers.price || offers.lowPrice);
    }
  }

  const meta = (prop) => (html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)`, 'i')) || [])[1] || '';
  result.name = result.name || meta('og:title');
  result.description = result.description || meta('og:description');
  result.price = result.price || parsePrice(meta('product:price:amount'));
  const ogImage = meta('og:image');
  if (ogImage) result.images.push(ogImage);

  if (!result.price) {
    const candidates = [
      /data-product-price=["']([\d.,]+)/i,
      /"productPrice"\s*:\s*"?([\d.,]+)/i,
      /id=["']product-price["'][^>]*>\s*([\d.,]+)/i,
      /class=["'][^"']*product-price[^"']*["'][^>]*>\s*([\d.,]+)/i
    ];
    for (const re of candidates) {
      const hit = html.match(re);
      if (hit) {
        result.price = parsePrice(hit[1]);
        if (result.price) break;
      }
    }
  }

  for (const row of html.matchAll(/<tr[^>]*>\s*<t[dh][^>]*>([^<]{2,60})<\/t[dh]>\s*<td[^>]*>([^<]{1,120})<\/td>/g)) {
    const name = row[1].replace(/\s+/g, ' ').trim();
    const value = row[2].replace(/\s+/g, ' ').trim();
    if (name && value && result.specs.length < 60) result.specs.push({ name, value });
  }

  result.images = [...new Set(result.images.filter(u => /^https?:\/\//.test(u)))].slice(0, 12);
  return result;
}

function mergeItem(previous, incoming) {
  const base = previous || {};
  // Fiyat yalnızca bu turda gerçekten okunduysa tazelenir; okunamadıysa eski fiyat kalır ama yaşı ilerler.
  const fetched = isSanePrice(incoming.listPrice);
  const price = fetched ? Number(incoming.listPrice) : Number(base.listPrice || 0);
  const priceAt = fetched ? new Date().toISOString() : (base.priceAt || '');
  return {
    code: incoming.code,
    name: incoming.name || base.name || '',
    brand: incoming.brand || base.brand || '',
    category: incoming.category || base.category || 'diger',
    url: incoming.url || base.url || '',
    images: incoming.images && incoming.images.length ? incoming.images : base.images || [],
    listPrice: price,
    description: incoming.description || base.description || '',
    specifications: incoming.specifications && incoming.specifications.length ? incoming.specifications : base.specifications || [],
    lastmod: incoming.lastmod || base.lastmod || '',
    priceAt,
    priceSource: fetched ? 'site' : base.priceSource || '',
    syncedAt: new Date().toISOString(),
    // Panelden elle düzenlenen alanlar korunur
    manualName: base.manualName || '',
    manualPrice: base.manualPrice || 0,
    hidden: base.hidden === true
  };
}

/**
 * Bir kaynağı senkronize eder.
 * opts: { limit, delayMs, detail, maxSitemaps, log, onProgress }
 */
async function syncSource(source, opts = {}) {
  const cfg = SOURCES[source];
  if (!cfg) throw new Error(`Bilinmeyen katalog kaynağı: ${source}`);

  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const limit = Number(opts.limit || 0) || Infinity;
  const detail = opts.detail !== false;
  const delayMs = Math.max(Number(opts.delayMs || 0) || cfg.minDelayMs, detail ? 1000 : 0);

  const started = Date.now();
  const mode = detail ? 'detay' : 'liste';
  const stats = { source, mode, started: new Date(started).toISOString(), listed: 0, fetched: 0, priced: 0, blocked: 0, failed: 0, rejectedPrice: 0 };

  const fail = (message) => {
    stats.error = message;
    stats.published = false;
    log(`HATA ${message} — mevcut katalog korundu, fiyatlar yaşlandıkça gizlenir`);
    writeState(source, { lastRunAt: new Date().toISOString(), lastRunMode: mode, lastError: message, lastErrorAt: new Date().toISOString(), lastStats: stats });
    return stats;
  };

  const index = await getText(cfg.sitemapIndex).catch(e => ({ ok: false, status: 0, text: '', err: e.message }));
  if (!index.ok) {
    return fail(`Sitemap alınamadı (HTTP ${index.status || 0})`);
  }

  let sitemaps = parseSitemapIndex(index.text).filter(u => /\.xml/i.test(u));
  if (!sitemaps.length) sitemaps = [cfg.sitemapIndex];
  if (opts.maxSitemaps) sitemaps = sitemaps.slice(0, Number(opts.maxSitemaps));
  log(`${sitemaps.length} sitemap bulundu`);

  const records = [];
  for (const sm of sitemaps) {
    if (records.length >= limit) break;
    const res = await getText(sm).catch(() => ({ ok: false, status: 0, text: '' }));
    if (!res.ok) {
      stats.failed += 1;
      continue;
    }
    records.push(...parseProductSitemap(res.text, cfg.productPattern));
  }

  const seen = new Set();
  const unique = records.filter(r => (seen.has(r.url) ? false : seen.add(r.url)));
  stats.listed = unique.length;
  log(`${unique.length} ürün adresi listelendi`);
  if (!unique.length) return fail('Sitemap ürün adresi vermedi (boş veri)');

  const previous = readCatalog(source);
  const byCode = new Map(previous.items.map(i => [i.code, i]));

  // Her gece aynı ilk N ürün yenilenmesin: gün sırasına göre kayan pencere
  const windowSize = limit === Infinity ? unique.length : Math.min(limit, unique.length);
  let offset = Number(opts.offset || 0);
  if (opts.rotate && unique.length > windowSize) {
    const dayNo = Math.floor(Date.now() / 86400000);
    offset = (dayNo * windowSize) % unique.length;
  }
  const order = offset
    ? [...unique.slice(offset), ...unique.slice(0, offset)].slice(0, windowSize)
    : unique.slice(0, windowSize);
  if (offset) log(`pencere: ${offset}. üründen itibaren ${order.length} kayıt`);

  for (let i = 0; i < order.length; i += 1) {
    const rec = order[i];
    const slug = rec.url.split('/').filter(Boolean).pop() || '';
    const code = codeFromUrl(rec.url, source === 'istikbal' ? 'IST' : 'BEKO');
    let incoming = {
      code,
      name: slugToName(slug),
      brand: cfg.brand,
      category: guessCategory(slug),
      url: rec.url,
      images: rec.images.slice(0, 12),
      listPrice: 0,
      lastmod: rec.lastmod
    };

    if (detail) {
      try {
        const page = await getText(rec.url);
        if (!page.ok || page.text.length < 1200) {
          stats.blocked += 1;
        } else {
          const parsed = parseProductPage(page.text);
          if (parsed.name) incoming.name = parsed.name.replace(/\s*[-|·]\s*İstikbal.*$/i, '').trim() || incoming.name;
          if (parsed.price && isSanePrice(parsed.price)) {
            incoming.listPrice = parsed.price;
            stats.priced += 1;
          } else if (parsed.price) {
            stats.rejectedPrice += 1;
            log(`fiyat yok sayıldı (${parsed.price}) ${rec.url}`);
          }
          if (parsed.description) incoming.description = parsed.description;
          if (parsed.specs.length) incoming.specifications = parsed.specs;
          if (parsed.images.length) incoming.images = [...new Set([...incoming.images, ...parsed.images])].slice(0, 12);
        }
      } catch {
        stats.failed += 1;
      }
      if (delayMs && i < order.length - 1) await sleep(delayMs);
    }

    byCode.set(code, mergeItem(byCode.get(code), incoming));
    stats.fetched += 1;
    if (typeof opts.onProgress === 'function' && stats.fetched % 25 === 0) {
      opts.onProgress({ ...stats, total: order.length });
    }
  }

  const items = [...byCode.values()].sort((a, b) => a.name.localeCompare(b.name, 'tr'));
  const saved = publishCatalog(source, items, previous.items.length);
  stats.total = saved.count;
  stats.published = saved.ok;
  stats.durationMs = Date.now() - started;
  stats.finished = new Date().toISOString();

  if (!saved.ok) {
    stats.error = saved.reason === 'bos-veri'
      ? 'Veri boş geldi — katalog güncellenmedi'
      : `Veri eksik geldi (${saved.count}/${saved.previousCount}) — katalog güncellenmedi`;
    log(`HATA ${stats.error}`);
    writeState(source, {
      lastRunAt: stats.finished, lastRunMode: mode, lastError: stats.error, lastErrorAt: stats.finished, lastStats: stats
    });
    return stats;
  }

  // Detay turunda hiç fiyat okunamadıysa fiyat tarafı başarılı sayılmaz; yaşlanan fiyatlar gizlenir.
  const priceOk = detail && stats.priced > 0;
  const patch = {
    lastRunAt: stats.finished, lastRunMode: mode, lastOkAt: stats.finished, lastStats: stats, lastError: '', lastErrorAt: ''
  };
  if (priceOk) patch.lastPriceOkAt = stats.finished;
  if (detail && !stats.priced) {
    patch.lastError = `Hiç fiyat okunamadı (${stats.blocked} sayfa engellendi) — fiyatlar gizli kalacak`;
    patch.lastErrorAt = stats.finished;
    log(`UYARI ${patch.lastError}`);
  }
  writeState(source, patch);

  log(`bitti · ${stats.fetched} ürün işlendi · ${stats.priced} fiyat · ${stats.blocked} engellendi · katalog ${saved.count}`);
  return stats;
}

/** Beko: ürün adresi başına mevcut commerce-sync servisini kullanır. */
async function syncBekoViaService(urls, opts = {}) {
  const endpoint = opts.endpoint || process.env.COMMERCE_SYNC_URL || 'http://127.0.0.1:3200/api/sync/beko';
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const previous = readCatalog('beko');
  const byCode = new Map(previous.items.map(i => [i.code, i]));
  const stats = { source: 'beko', listed: urls.length, fetched: 0, priced: 0, failed: 0 };

  for (const url of urls) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
      const p = data.product || {};
      const code = p.code ? `BEKO-${String(p.code).toLocaleUpperCase('tr-TR')}` : codeFromUrl(url, 'BEKO');
      const price = parsePrice(p.price ?? p.bekoPrice);
      byCode.set(code, mergeItem(byCode.get(code), {
        code,
        name: String(p.name || ''),
        brand: String(p.brand || 'Beko'),
        category: p.category ? String(p.category) : guessCategory(url),
        url,
        images: Array.isArray(p.images) ? p.images.slice(0, 12) : [],
        listPrice: price,
        description: String(p.description || ''),
        specifications: Array.isArray(p.specifications) ? p.specifications.slice(0, 60) : []
      }));
      stats.fetched += 1;
      if (price) stats.priced += 1;
    } catch (e) {
      stats.failed += 1;
      log(`hata ${url}: ${e.message}`);
    }
    if (opts.delayMs) await sleep(opts.delayMs);
  }

  const items = [...byCode.values()].sort((a, b) => a.name.localeCompare(b.name, 'tr'));
  const saved = publishCatalog('beko', items, previous.items.length);
  stats.total = saved.count;
  stats.published = saved.ok;
  const now = new Date().toISOString();
  if (!saved.ok) {
    stats.error = saved.reason === 'bos-veri'
      ? 'Veri boş geldi — katalog güncellenmedi'
      : `Veri eksik geldi (${saved.count}/${saved.previousCount}) — katalog güncellenmedi`;
    log(`HATA ${stats.error}`);
    writeState('beko', { lastRunAt: now, lastRunMode: 'servis', lastError: stats.error, lastErrorAt: now, lastStats: stats });
    return stats;
  }
  writeState('beko', {
    lastRunAt: now, lastRunMode: 'servis', lastOkAt: now, lastStats: stats,
    ...(stats.priced > 0 ? { lastPriceOkAt: now, lastError: '', lastErrorAt: '' } : { lastError: 'Hiç fiyat okunamadı — fiyatlar gizli kalacak', lastErrorAt: now })
  });
  return stats;
}

/**
 * Vitrin için: tüm kaynakların kataloğu, filtreli ve sayfalı.
 * Fiyat yalnızca tazeyse yayınlanır; yaşlanan fiyat 0 döner ve vitrinde "fiyat sorunuz" görünür.
 */
function listCatalog({ source = '', category = '', q = '', page = 1, per = 24, onlyPriced = false, onlyWithImage = true } = {}) {
  const sources = source ? [source] : Object.keys(SOURCES);
  const ttl = priceTtlHours();
  let items = [];
  for (const s of sources) items = items.concat(readCatalog(s).items.map(i => ({ ...i, source: s })));

  items = items.filter(i => !i.hidden);
  if (onlyWithImage) items = items.filter(i => (i.images || []).length > 0);
  if (category) items = items.filter(i => i.category === category);
  if (q) {
    const needle = String(q).toLocaleLowerCase('tr-TR');
    items = items.filter(i => `${i.name} ${i.brand} ${i.code}`.toLocaleLowerCase('tr-TR').includes(needle));
  }

  const priced = items.map(i => ({ item: i, p: priceInfo(i, ttl) }));
  const fresh = priced.filter(x => x.p.price > 0).length;
  const stale = priced.filter(x => x.p.status === 'stale').length;
  const visible = onlyPriced ? priced.filter(x => x.p.price > 0) : priced;

  const perPage = Math.min(Math.max(Number(per) || 24, 1), 60);
  const pageNo = Math.max(Number(page) || 1, 1);
  const total = visible.length;
  const slice = visible.slice((pageNo - 1) * perPage, pageNo * perPage).map(({ item: i, p }) => ({
    code: i.code,
    name: i.manualName || i.name,
    brand: i.brand,
    category: i.category,
    image: (i.images || [])[0] || '',
    images: (i.images || []).slice(0, 6),
    price: p.price,
    priceStatus: p.status,
    priceAgeHours: p.ageHours,
    source: i.source,
    url: i.url
  }));

  return {
    total,
    page: pageNo,
    per: perPage,
    pages: Math.ceil(total / perPage) || 1,
    items: slice,
    meta: {
      priceTtlHours: ttl,
      withPrice: fresh,
      stalePrice: stale,
      note: stale > 0 && fresh === 0
        ? 'Fiyatlar güncellenemedi; güncel fiyat için bize sorun.'
        : ''
    }
  };
}

function catalogSummary() {
  const ttl = priceTtlHours();
  const state = readState();
  return Object.keys(SOURCES).map(s => {
    const c = readCatalog(s);
    const st = state[s] || {};
    const withImage = c.items.filter(i => (i.images || []).length).length;
    let withPrice = 0;
    let stalePrice = 0;
    for (const i of c.items) {
      const p = priceInfo(i, ttl);
      if (p.price > 0) withPrice += 1;
      else if (p.status === 'stale') stalePrice += 1;
    }
    const lastPriceOkAt = st.lastPriceOkAt || '';
    const priceAgeHours = lastPriceOkAt
      ? Math.round(((Date.now() - Date.parse(lastPriceOkAt)) / 3600000) * 10) / 10
      : null;
    return {
      source: s,
      label: SOURCES[s].label,
      count: c.items.length,
      withImage,
      withPrice,
      stalePrice,
      updatedAt: c.updatedAt,
      priceTtlHours: ttl,
      lastRunAt: st.lastRunAt || '',
      lastOkAt: st.lastOkAt || '',
      lastPriceOkAt,
      priceAgeHours,
      priceStale: priceAgeHours != null ? priceAgeHours > ttl : withPrice === 0,
      lastError: st.lastError || '',
      lastErrorAt: st.lastErrorAt || ''
    };
  });
}

module.exports = {
  syncSource, syncBekoViaService, listCatalog, catalogSummary, readCatalog, writeCatalog, publishCatalog,
  readState, writeState, priceInfo, priceTtlHours, isSanePrice,
  SOURCES, parseProductPage, parsePrice, slugToName, guessCategory
};
