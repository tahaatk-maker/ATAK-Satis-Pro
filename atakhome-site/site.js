(function () {
  'use strict';

  var WA = '905433585060';
  var API = '/web-api/public';

  var CATS = [
    { key: 'beyaz-esya', name: 'Beyaz Eşya', desc: 'Buzdolabı, çamaşır, bulaşık', img: '/img/cam-ceyiz.jpg' },
    { key: 'mobilya', name: 'Mobilya', desc: 'Oturma grubu, yatak odası', img: '/img/urun-kanepe.jpg' },
    { key: 'klima', name: 'Klima', desc: 'Montaj dahil kurulum', img: '/img/cam-klima.jpg' },
    { key: 'tv-elektronik', name: 'TV & Elektronik', desc: '4K televizyon, ses sistemi', img: '/img/cam-tv.jpg' },
    { key: 'ceyiz', name: 'Çeyiz Paketleri', desc: 'Beyaz eşya + mobilya birlikte', img: '/img/hero.jpg' },
    { key: 'kucuk-ev-aletleri', name: 'Küçük Ev Aletleri', desc: 'Mutfak ve kişisel bakım', img: '/img/urun-klima.jpg' }
  ];

  var SHOWCASE = [
    { name: 'No-frost buzdolabı', brand: 'Beko', meta: 'Geniş hacim · A++ sınıfı', img: '/img/urun-buzdolabi.jpg' },
    { name: 'Duvar tipi klima', brand: 'Beko', meta: 'Montaj ve keşif dahil', img: '/img/urun-klima.jpg' },
    { name: '4K televizyon', brand: 'Grundig', meta: 'Askı seti hediye', img: '/img/urun-tv.jpg' },
    { name: 'L köşe koltuk', brand: 'İstikbal', meta: 'Yataklı, sandıklı', img: '/img/urun-kanepe.jpg' }
  ];

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function waLink(text) {
    return 'https://wa.me/' + WA + '?text=' + encodeURIComponent('Merhaba, ' + text + ' hakkında bilgi almak istiyorum.');
  }

  function money(n) {
    return Number(n).toLocaleString('tr-TR') + ' ₺';
  }

  function renderCats() {
    document.getElementById('catGrid').innerHTML = CATS.map(function (c) {
      return '<a class="cat" href="' + esc(waLink(c.name)) + '" target="_blank" rel="noopener">' +
        '<img src="' + esc(c.img) + '" alt="" loading="lazy">' +
        '<div class="cat-in"><b>' + esc(c.name) + '</b><span>' + esc(c.desc) + '</span><i>Fiyat sor →</i></div></a>';
    }).join('');
  }

  function card(p) {
    var price = Number(p.price || 0) > 0
      ? money(p.price) + '<small>Peşin fiyat · taksit seçenekleri mevcut</small>'
      : 'Fiyat için sorun<small>Güncel stok ve kampanyayı iletelim</small>';
    return '<article class="pcard">' +
      '<div class="pic"><img src="' + esc(p.img) + '" alt="' + esc(p.name) + '" loading="lazy"></div>' +
      '<div class="body">' +
      '<div class="brand">' + esc(p.brand || 'Atak Home') + '</div>' +
      '<h3>' + esc(p.name) + '</h3>' +
      (p.meta ? '<div class="meta">' + esc(p.meta) + '</div>' : '') +
      '<div class="price">' + price + '</div>' +
      '<a class="btn btn-wa" href="' + esc(waLink(p.name)) + '" target="_blank" rel="noopener">WhatsApp ile sor</a>' +
      '</div></article>';
  }

  function renderProds(list) {
    document.getElementById('prodGrid').innerHTML = list.map(card).join('');
  }

  // Panelden gelen ürünlerden yalnızca fotoğrafı olanlar siteye çıkar;
  // fotoğrafsız 400+ stok kaydı vitrini bozmasın.
  function fromApi(data) {
    var products = (data && data.products) || [];
    return products
      .filter(function (p) { return p.image || (p.images && p.images[0]); })
      .sort(function (a, b) { return (b.featured ? 1 : 0) - (a.featured ? 1 : 0); })
      .slice(0, 8)
      .map(function (p) {
        return {
          name: p.name || 'Ürün',
          brand: p.brand || '',
          meta: p.code || '',
          img: p.image || p.images[0],
          price: Number(p.salePrice || p.cashPrice || p.listPrice || 0)
        };
      });
  }

  renderCats();
  renderProds(SHOWCASE);

  fetch(API, { headers: { Accept: 'application/json' } })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (data) {
      var list = fromApi(data);
      if (list.length >= 4) renderProds(list);
    })
    .catch(function () { /* vitrin içeriği zaten yüklü */ });

  var hdr = document.getElementById('hdr');
  addEventListener('scroll', function () {
    hdr.classList.toggle('small', scrollY > 120);
  }, { passive: true });

  document.getElementById('yr').textContent = new Date().getFullYear();
})();
