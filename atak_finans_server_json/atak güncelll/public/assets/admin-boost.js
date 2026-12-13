/* ATAK_ADMIN_BOOST=fix-v283 — evrensel arama, canlı admin.js'e dokunmadan */
(function(){
  'use strict';
  const $ = (s, r=document) => r.querySelector(s);
  const money = (n) => {
    const v = Number(n||0);
    try { return v.toLocaleString('tr-TR', {maximumFractionDigits:0}) + ' ₺'; }
    catch(_) { return v + ' ₺'; }
  };

  const COMMANDS = [
    {k:'satış kasa pos', title:'Satış Merkezi', sub:'Yeni fiş aç', tab:'salesCenter', icon:'₺'},
    {k:'müşteri kart excel', title:'Müşteriler', sub:'Kart, Excel aktar, VKN', tab:'customersPage', icon:'👤'},
    {k:'tahsilat ödeme senet', title:'Müşteri Ödemeleri', sub:'Tahsilat ve vadesi geçen', tab:'customerPayments', icon:'◎'},
    {k:'takip sipariş', title:'Satış Takibi', sub:'Sipariş durumu', tab:'salesTracking', icon:'🚚'},
    {k:'stok depo', title:'Stok Merkezi', sub:'Giriş, sayım, transfer', tab:'stockCenter', icon:'▣'},
    {k:'maaş prim avans para', title:'Para & Maaş', sub:'Bordro ve prim', tab:'moneyCenter', icon:'💰'},
    {k:'finans cari kasa banka', title:'Finans & Cari', sub:'Kasa ve banka', tab:'financeCenter', icon:'₺'},
    {k:'fatura e-fatura', title:'Faturalar', sub:'e-Fatura ekranı', tab:'invoiceCenter', icon:'▤'},
    {k:'ürün katalog', title:'Tüm Ürünler', sub:'Stoklu ürün kartları', tab:'products', icon:'▦'},
    {k:'bekleyen iş görev', title:'Bekleyen İşler', sub:'Bugünkü uyarılar', tab:'tasksCenter', icon:'◎'},
    {k:'onay iptal iade', title:'Yönetici Onayları', sub:'İptal / iade talepleri', tab:'managerApprovals', icon:'✅'},
    {k:'dashboard ana', title:'Dashboard', sub:'Günün özeti', tab:'dashboard', icon:'⌂'}
  ];

  let timer = 0, seq = 0, active = -1, rows = [];

  function wrap(){
    const input = $('#globalSearch');
    if(!input) return null;
    let box = $('#quickSearchWrap');
    if(!box){
      box = input.closest('.v4-search-wrap') || input.parentElement;
      if(box) box.id = 'quickSearchWrap';
    }
    if(box && !$('#quickSearchPanel', box)){
      const kbd = document.createElement('kbd');
      kbd.className = 'qs-kbd';
      kbd.textContent = /Mac|iPhone|iPad/.test(navigator.platform||'') ? '⌘K' : 'Ctrl K';
      box.appendChild(kbd);
      const panel = document.createElement('div');
      panel.id = 'quickSearchPanel';
      panel.className = 'qs-panel hidden';
      panel.setAttribute('role','listbox');
      box.appendChild(panel);
    }
    input.setAttribute('placeholder','Müşteri, ürün, satış veya ekran — Ctrl+K');
    input.setAttribute('autocomplete','off');
    return {input, panel: $('#quickSearchPanel'), wrap: box};
  }

  function hide(){
    const p = $('#quickSearchPanel');
    if(p) p.classList.add('hidden');
    active = -1;
  }
  function show(){
    const p = $('#quickSearchPanel');
    if(p) p.classList.remove('hidden');
  }

  function goTabSafe(id){
    if(typeof goTab === 'function') goTab(id);
  }

  function openCustomer(id){
    goTabSafe('customersPage');
    const tryOpen = (n) => {
      if(typeof selectCustomerPage === 'function'){
        selectCustomerPage(id);
        return;
      }
      if(n<20) setTimeout(()=>tryOpen(n+1), 80);
    };
    setTimeout(()=>tryOpen(0), 60);
  }

  function openProduct(id){
    goTabSafe('products');
    const el = $('#adminSearch');
    const name = (window.store?.products||[]).find(p=>String(p.id)===String(id) || String(p.code)===String(id));
    if(el && name){
      el.value = name.name || name.code || '';
      if(typeof renderProducts === 'function') renderProducts();
    }
    if(name && typeof editProduct === 'function'){
      setTimeout(()=>editProduct(name.id), 120);
    }
  }

  function openSale(ref){
    goTabSafe('salesTracking');
    const el = $('#salesTrackingSearch');
    if(el){
      el.value = ref || '';
      el.dispatchEvent(new Event('input', {bubbles:true}));
    }
  }

  function run(item){
    hide();
    if(!item) return;
    if(item.kind==='customer') return openCustomer(item.id);
    if(item.kind==='product') return openProduct(item.id);
    if(item.kind==='sale') return openSale(item.ref);
    if(item.kind==='cmd') return goTabSafe(item.tab);
  }

  function paint(list, hint){
    const panel = $('#quickSearchPanel');
    if(!panel) return;
    rows = list;
    active = list.length ? 0 : -1;
    if(!list.length){
      panel.innerHTML = `<div class="qs-empty">${hint||'Sonuç yok. Başka bir kelime deneyin.'}</div>`;
      show();
      return;
    }
    let html = '', last = '';
    list.forEach((it,i)=>{
      if(it.sec !== last){ html += `<div class="qs-sec">${it.sec}</div>`; last = it.sec; }
      const ico = it.kind==='customer'?'M':it.kind==='sale'?'S':it.kind==='product'?'Ü':'→';
      const cls = it.kind==='sale'?'sale':it.kind==='product'?'prod':it.kind==='cmd'?'go':'';
      html += `<button type="button" class="qs-row${i===0?' on':''}" data-i="${i}" role="option">
        <i class="${cls}">${it.icon||ico}</i>
        <div><b>${esc(it.title)}</b><small>${esc(it.sub||'')}</small></div>
        ${it.meta?`<em>${esc(it.meta)}</em>`:''}
      </button>`;
    });
    html += `<div class="qs-hint">Enter ile aç · ↑↓ gezin · Esc kapat</div>`;
    panel.innerHTML = html;
    panel.querySelectorAll('.qs-row').forEach(btn=>{
      btn.addEventListener('mousedown', e => { e.preventDefault(); run(rows[Number(btn.dataset.i)]); });
    });
    show();
  }

  function esc(v){
    return String(v==null?'':v).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  }

  function highlight(i){
    active = i;
    const panel = $('#quickSearchPanel');
    if(!panel) return;
    panel.querySelectorAll('.qs-row').forEach((el,idx)=>el.classList.toggle('on', idx===i));
    const on = panel.querySelector('.qs-row.on');
    if(on) on.scrollIntoView({block:'nearest'});
  }

  function commands(term){
    const q = String(term||'').trim().toLocaleLowerCase('tr-TR');
    return COMMANDS.filter(c => !q || c.k.includes(q) || c.title.toLocaleLowerCase('tr-TR').includes(q))
      .slice(0,8)
      .map(c => ({kind:'cmd', sec:'Ekranlar', title:c.title, sub:c.sub, tab:c.tab, icon:c.icon}));
  }

  let catalogCache = null;
  function productList(){
    if(window.store && Array.isArray(window.store.products) && window.store.products.length) return window.store.products;
    return catalogCache || [];
  }
  function productHits(term){
    const q = String(term||'').trim().toLocaleLowerCase('tr-TR');
    if(q.length<2) return [];
    return productList().filter(p => `${p.code||''} ${p.name||''} ${p.brand||''} ${p.barcode||''}`.toLocaleLowerCase('tr-TR').includes(q))
      .slice(0,8)
      .map(p => ({
        kind:'product', sec:'Ürünler', id:p.id||p.code, title:p.name||p.code,
        sub:[p.brand,p.code].filter(Boolean).join(' · '),
        meta: Number(p.cashPrice||p.listPrice||0)>0 ? money(p.cashPrice||p.listPrice) : ''
      }));
  }

  function saleHits(term){
    const q = String(term||'').trim().toLocaleLowerCase('tr-TR');
    const list = Array.isArray(window.salesTrackingRows) ? window.salesTrackingRows : [];
    if(!q || !list.length) return [];
    return list.filter(r => `${r.reference||r.ref||r.id||''} ${r.customerName||r.customer||''} ${r.salespersonName||''}`.toLocaleLowerCase('tr-TR').includes(q))
      .slice(0,6)
      .map(r => ({
        kind:'sale', sec:'Satışlar',
        ref: r.reference||r.ref||r.id,
        title: r.customerName||r.customer||r.reference||'Satış',
        sub: [r.reference||r.ref, r.date, r.salespersonName].filter(Boolean).join(' · '),
        meta: money(r.total||r.amount)
      }));
  }

  async function search(term){
    const my = ++seq;
    const q = String(term||'').trim();
    if(q.length<2){
      paint(commands(''), 'Ekran kısayolları — yazmaya başlayın');
      return;
    }
    const local = [...commands(q), ...productHits(q), ...saleHits(q)];
    paint(local, 'Aranıyor…');
    let customers = [];
    try{
      if(typeof api === 'function'){
        const d = await api('/web-api/admin/customers/search?q='+encodeURIComponent(q)+'&limit=8');
        customers = (d.rows||d.customers||d.items||[]).slice(0,8).map(c=>({
          kind:'customer', sec:'Müşteriler', id:c.id,
          title: c.name||c.companyName||c.customerCode||'Müşteri',
          sub: [c.phone, c.customerCode||c.rapidCustAccount, c.taxNo||c.tckn].filter(Boolean).join(' · '),
          meta: c.balance!=null ? money(c.balance) : ''
        }));
      }
    }catch(_){}
    if(my!==seq) return;
    if(typeof api === 'function'){
      if(!window.salesTrackingRows){
        api('/web-api/admin/sales-tracking').then(d=>{
          window.salesTrackingRows = d.rows||[];
          if(my===seq) search(term);
        }).catch(()=>{});
      }
      if(!catalogCache && !(window.store && window.store.products && window.store.products.length)){
        api('/web-api/admin/sales-catalog').then(d=>{
          catalogCache = d.products||[];
          if(my===seq) search(term);
        }).catch(()=>{});
      }
    }
    const merged = [...customers, ...productHits(q), ...saleHits(q), ...commands(q)].slice(0,24);
    paint(merged, 'Eşleşme yok. Ekran adını veya müşteri telefonunu deneyin.');
  }

  function bind(){
    const ui = wrap();
    if(!ui) return;
    const {input} = ui;

    // Eski davranış: her tuşta Ürünler sekmesine atıyordu. Kapat.
    input.oninput = () => {
      clearTimeout(timer);
      const val = input.value;
      timer = setTimeout(()=>search(val), 160);
    };
    input.onfocus = () => search(input.value);
    input.addEventListener('keydown', e=>{
      const open = $('#quickSearchPanel') && !$('#quickSearchPanel').classList.contains('hidden');
      if(e.key==='Escape'){ hide(); input.blur(); return; }
      if(!open) return;
      if(e.key==='ArrowDown'){ e.preventDefault(); highlight(Math.min(rows.length-1, active+1)); }
      if(e.key==='ArrowUp'){ e.preventDefault(); highlight(Math.max(0, active-1)); }
      if(e.key==='Enter'){ e.preventDefault(); run(rows[active]||rows[0]); }
    });
    document.addEventListener('click', e=>{
      if(!e.target.closest('#quickSearchWrap')) hide();
    });
    document.addEventListener('keydown', e=>{
      if((e.ctrlKey||e.metaKey) && String(e.key||'').toLowerCase()==='k'){
        e.preventDefault();
        input.focus();
        input.select();
        search(input.value);
      }
    });
  }

  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
