(function () {
  'use strict';

  var LOCAL = /^(127\.0\.0\.1|localhost)$/.test(location.hostname);
  var API_BASE = LOCAL ? 'http://127.0.0.1:3300' : 'https://panel.atakhome.com.tr';
  var WA = '905433585060';

  var CATS = [
    { id: '', name: 'Tümü' },
    { id: 'oturma-grubu', name: 'Oturma grubu' },
    { id: 'yatak-odasi', name: 'Yatak odası & yatak' },
    { id: 'yemek-odasi', name: 'Yemek odası' },
    { id: 'genc-odasi', name: 'Genç & çocuk odası' },
    { id: 'buzdolabi', name: 'Buzdolabı' },
    { id: 'camasir-makinesi', name: 'Çamaşır & kurutma' },
    { id: 'bulasik-makinesi', name: 'Bulaşık makinesi' },
    { id: 'pisiriciler', name: 'Fırın & ocak' },
    { id: 'klima', name: 'Klima' },
    { id: 'tv-elektronik', name: 'TV & elektronik' },
    { id: 'kucuk-ev-aletleri', name: 'Küçük ev aletleri' },
    { id: 'ev-tekstili', name: 'Ev tekstili' },
    { id: 'bahce-mobilyasi', name: 'Bahçe mobilyası' },
    { id: 'diger', name: 'Diğer' }
  ];

  var state = { cat: '', source: '', q: '', page: 1 };

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function waLink(name) {
    return 'https://wa.me/' + WA + '?text=' + encodeURIComponent('Merhaba, "' + name + '" ürünü için fiyat ve stok bilgisi alabilir miyim?');
  }

  function readUrl() {
    var p = new URLSearchParams(location.search);
    state.cat = p.get('cat') || '';
    state.source = p.get('marka') || '';
    state.q = p.get('q') || '';
    state.page = Number(p.get('sayfa') || 1) || 1;
    document.getElementById('q').value = state.q;
  }

  function writeUrl() {
    var p = new URLSearchParams();
    if (state.cat) p.set('cat', state.cat);
    if (state.source) p.set('marka', state.source);
    if (state.q) p.set('q', state.q);
    if (state.page > 1) p.set('sayfa', String(state.page));
    var qs = p.toString();
    history.replaceState(null, '', location.pathname + (qs ? '?' + qs : ''));
  }

  function catName(id) {
    var hit = CATS.find(function (c) { return c.id === id; });
    return hit ? hit.name : 'Ürünler';
  }

  function renderSide() {
    document.getElementById('catList').innerHTML = CATS.map(function (c) {
      return '<li><button type="button" data-cat="' + esc(c.id) + '"' + (c.id === state.cat ? ' class="on"' : '') + '>' + esc(c.name) + '</button></li>';
    }).join('');
    document.querySelectorAll('#brandList button').forEach(function (b) {
      b.classList.toggle('on', (b.dataset.source || '') === state.source);
    });
  }

  // Kataloğu boş olan marka (ör. henüz bağlanmamış Beko) listede görünmesin
  function renderBrands() {
    fetch(API_BASE + '/web-api/public/catalog/summary', { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var live = (data.sources || []).filter(function (s) { return s.withImage > 0; });
        if (live.length < 2) {
          var list = document.getElementById('brandList');
          var head = list.previousElementSibling;
          list.style.display = 'none';
          if (head && head.tagName === 'H2') head.style.display = 'none';
        }
      })
      .catch(function () {});
  }

  function skeleton() {
    document.getElementById('grid').innerHTML = new Array(8).fill('<div class="skel"></div>').join('');
    document.getElementById('pager').innerHTML = '';
  }

  function money(n) {
    var v = Number(n);
    return v.toLocaleString('tr-TR', { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 }) + ' ₺';
  }

  // Fiyat ancak panelden taze geldiyse gösterilir; eski/eksik fiyat yerine her zaman "fiyat sorunuz"
  function card(p) {
    var price = p.price > 0
      ? money(p.price) + '<small>Peşin fiyat · taksit için sorun</small>'
      : 'Fiyat için sorun<small>' + (p.priceStatus === 'stale' ? 'Fiyat güncelleniyor' : 'Aynı gün cevap') + '</small>';
    return '<article class="pc">' +
      '<div class="ph"><img src="' + esc(p.image) + '" alt="' + esc(p.name) + '" loading="lazy" onerror="this.style.display=\'none\'"></div>' +
      '<div class="bd"><div class="br">' + esc(p.brand || '') + '</div>' +
      '<h3>' + esc(p.name) + '</h3>' +
      '<div class="pr">' + price + '</div>' +
      '<a class="btn btn-wa" href="' + esc(waLink(p.name)) + '" target="_blank" rel="noopener">WhatsApp ile sor</a>' +
      '</div></article>';
  }

  function renderPager(data) {
    var pages = data.pages || 1;
    if (pages < 2) { document.getElementById('pager').innerHTML = ''; return; }
    var cur = data.page;
    var nums = [];
    for (var i = 1; i <= pages; i += 1) {
      if (i <= 2 || i > pages - 2 || Math.abs(i - cur) <= 1) nums.push(i);
      else if (nums[nums.length - 1] !== '…') nums.push('…');
    }
    document.getElementById('pager').innerHTML =
      '<button type="button" data-page="' + (cur - 1) + '"' + (cur === 1 ? ' disabled' : '') + '>‹</button>' +
      nums.map(function (n) {
        return n === '…'
          ? '<button type="button" disabled>…</button>'
          : '<button type="button" data-page="' + n + '"' + (n === cur ? ' class="on"' : '') + '>' + n + '</button>';
      }).join('') +
      '<button type="button" data-page="' + (cur + 1) + '"' + (cur === pages ? ' disabled' : '') + '>›</button>';
  }

  function load() {
    skeleton();
    renderSide();
    document.getElementById('pageTitle').textContent = state.q ? '"' + state.q + '" için sonuçlar' : catName(state.cat);
    document.getElementById('crumbCat').textContent = state.q ? 'Arama' : catName(state.cat);

    var p = new URLSearchParams({ page: state.page, per: 24 });
    if (state.cat) p.set('cat', state.cat);
    if (state.source) p.set('source', state.source);
    if (state.q) p.set('q', state.q);

    fetch(API_BASE + '/web-api/public/catalog?' + p.toString(), { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data || !data.items) throw new Error('katalog yok');
        document.getElementById('resultInfo').textContent =
          data.total.toLocaleString('tr-TR') + ' ürün' + (data.pages > 1 ? ' · sayfa ' + data.page + '/' + data.pages : '');
        var warn = document.getElementById('priceWarn');
        var note = (data.meta && data.meta.note) || '';
        warn.textContent = note;
        warn.hidden = !note;
        document.getElementById('grid').innerHTML = data.items.length
          ? data.items.map(card).join('')
          : '<div class="empty"><b>Bu filtrede ürün bulunamadı</b>Aramayı değiştirin ya da WhatsApp\'tan sorun.</div>';
        renderPager(data);
      })
      .catch(function () {
        document.getElementById('priceWarn').hidden = true;
        document.getElementById('resultInfo').textContent = 'Katalog şu anda yüklenemedi.';
        document.getElementById('grid').innerHTML =
          '<div class="empty"><b>Ürün listesi geçici olarak kapalı</b>Aradığınız ürünü WhatsApp\'tan yazın, hemen dönelim.</div>';
      });

    writeUrl();
  }

  document.addEventListener('click', function (e) {
    var catBtn = e.target.closest('[data-cat]');
    if (catBtn) { state.cat = catBtn.dataset.cat; state.page = 1; load(); return; }
    var srcBtn = e.target.closest('[data-source]');
    if (srcBtn) { state.source = srcBtn.dataset.source; state.page = 1; load(); return; }
    var pageBtn = e.target.closest('[data-page]');
    if (pageBtn && !pageBtn.disabled) {
      state.page = Number(pageBtn.dataset.page) || 1;
      load();
      scrollTo({ top: 0, behavior: 'smooth' });
    }
  });

  document.getElementById('searchForm').addEventListener('submit', function (e) {
    e.preventDefault();
    state.q = document.getElementById('q').value.trim();
    state.page = 1;
    load();
  });

  addEventListener('scroll', function () {
    document.getElementById('hdr').classList.toggle('small', scrollY > 120);
  }, { passive: true });

  document.getElementById('yr').textContent = new Date().getFullYear();
  readUrl();
  renderBrands();
  load();
})();
