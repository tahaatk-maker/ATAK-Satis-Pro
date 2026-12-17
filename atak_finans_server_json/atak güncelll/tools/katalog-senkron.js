#!/usr/bin/env node
'use strict';
/**
 * Günlük katalog senkronizasyonu (cron için).
 *
 *   node tools/katalog-senkron.js istikbal --limit=300 --delay=30000 --sira
 *   node tools/katalog-senkron.js istikbal --liste          (sadece adres+fotoğraf, hızlı)
 *   node tools/katalog-senkron.js beko --limit=200
 *
 * Çıktı: data/catalog/<kaynak>.json  ·  log: data/catalog/senkron.log
 */

const fs = require('fs');
const path = require('path');
const catalogSync = require('../lib/catalog-sync');

const args = process.argv.slice(2);
const source = (args.find(a => !a.startsWith('-')) || 'istikbal').toLowerCase();
const flag = (name, fallback) => {
  const hit = args.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.split('=')[1] : fallback;
};
const has = name => args.includes(`--${name}`);

const LOG_PATH = path.join(__dirname, '..', 'data', 'catalog', 'senkron.log');

function writeLog(line) {
  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
  fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} [${source}] ${line}\n`);
}

(async () => {
  if (!catalogSync.SOURCES[source]) {
    console.error(`Bilinmeyen kaynak: ${source}. Seçenekler: ${Object.keys(catalogSync.SOURCES).join(', ')}`);
    process.exit(2);
  }

  const opts = {
    limit: Number(flag('limit', 400)),
    delayMs: Number(flag('delay', 0)) || undefined,
    maxSitemaps: Number(flag('sitemap', 0)) || undefined,
    detail: !has('liste'),
    rotate: has('sira'),
    offset: Number(flag('offset', 0)) || 0,
    log: m => {
      console.log(m);
      writeLog(m);
    }
  };

  try {
    const stats = await catalogSync.syncSource(source, opts);
    writeLog(`ozet listelenen=${stats.listed} islenen=${stats.fetched} fiyatli=${stats.priced} fiyat_reddedilen=${stats.rejectedPrice || 0} engel=${stats.blocked} hata=${stats.failed} katalog=${stats.total || 0} yayin=${stats.published === false ? 'hayir' : 'evet'}`);
    console.log(JSON.stringify(stats, null, 1));

    if (stats.published === false) {
      console.error(`HATA: Katalog güncellenmedi — ${stats.error || 'veri doğrulamadan geçmedi'}. Eski katalog korundu; fiyatlar ${catalogSync.priceTtlHours()} saati geçince vitrinde gizlenir.`);
      process.exit(4);
    }
    if (stats.blocked && stats.blocked === stats.fetched) {
      console.error('UYARI: Tüm ürün sayfaları engellendi. Sunucu IP adresi markanın bot korumasına takılıyor olabilir.');
      process.exit(3);
    }
    if (opts.detail && !stats.priced) {
      console.error('UYARI: Hiç fiyat okunamadı. Vitrinde fiyat yerine "fiyat sorunuz" görünecek.');
      process.exit(3);
    }
  } catch (e) {
    writeLog(`HATA ${e.message}`);
    console.error('Senkronizasyon hatası:', e.message);
    process.exit(1);
  }
})();
