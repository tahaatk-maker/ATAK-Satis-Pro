'use strict';

const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const compression = require('compression');
const multer = require('multer');
const XLSX = require('xlsx');
const { parse } = require('csv-parse/sync');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { runBekoSync } = require('./lib/beko-sync');
const qnbSolist = require('./qnb-solist-adapter');
const customerExcel = require('./customer-excel-import');
const invoicePrint = require('./lib/invoice-print');
const invoicePaymentNote = require('./lib/invoice-payment-note');
const branchLock = require('./lib/branch-lock');
const customerComms = require('./lib/customer-comms');
const salaryProrate = require('./lib/salary-prorate');
const autoBackupLib = require('./lib/auto-backup');
const rapid360 = require('./lib/rapid360-einvoice');
const atakGetE = require('./lib/atak-geteinvoices');
const digitalPlanet = require('./lib/digital-planet');
const rapidSalesXml = require('./lib/rapid360-sales-xml');
const rapidSalesFetch = require('./lib/rapid360-sales-fetch');
const rapidSalesCatalog = require('./lib/rapid360-sales-catalog');
const rapidSalesBridge = require('./lib/rapid360-sales-bridge');
const rapidRobot = require('./lib/rapid360-robot');
const d365Auth = require('./lib/rapid360-d365-auth');
const personName = require('./lib/person-name');
const customerCode = require('./lib/customer-code');
const customerDedupe = require('./lib/customer-dedupe');
const customerSearch = require('./lib/customer-search');
const stockCost = require('./lib/stock-cost');
const appMail = require('./lib/mail');
const passwordReset = require('./lib/password-reset');
const staffEmail = require('./lib/staff-email');
const purchaseCsv = require('./lib/purchase-csv');
const istikbalCategory = require('./lib/istikbal-category');
const sessionActor = require('./lib/session-actor');
const stockDecrease = require('./lib/stock-decrease');
const catalogSync = require('./lib/catalog-sync');

const app = express();
const ROOT = __dirname;
function loadEnvFile(){
  const p=path.join(ROOT,'.env');
  if(!fs.existsSync(p))return;
  // ATAK_OWNER_ONLY / MFA: .env son değer kazanır (PM2 dump'taki 1'i ezmek için)
  const forceKeys=new Set(['ATAK_OWNER_ONLY','ATAK_MFA_ENABLED']);
  for(const rawLine of fs.readFileSync(p,'utf8').replace(/^\uFEFF/,'').split(/\n/)){
    let t=String(rawLine||'').trim();
    if(!t||t.startsWith('#'))continue;
    t=t.replace(/^export\s+/,'');
    const m=t.match(/^([A-Z0-9_]+)\s*=\s*(.*)$/);
    if(!m)continue;
    const key=m[1];
    let val=String(m[2]||'').trim();
    if((val.startsWith('"')&&val.endsWith('"'))||(val.startsWith("'")&&val.endsWith("'")))val=val.slice(1,-1);
    if(process.env[key]!=null && !forceKeys.has(key))continue;
    process.env[key]=val;
  }
}
loadEnvFile();
const PORT = Number(process.env.PORT || 3100);
const STORE_FILE = 'store.json';
const STORE_PATH = path.join(ROOT, 'data', STORE_FILE);
const BACKUP_DIR = path.join(ROOT, 'data', 'backups');
const autoBackup = autoBackupLib.create({
  storePath: STORE_PATH,
  backupDir: BACKUP_DIR
});
const STORE_SEARCH_DIRS = Array.from(new Set([
  path.join(ROOT, 'data'),
  BACKUP_DIR,
  '/root/atak-v10/data',
  '/root/atak-v10/data/backups',
  '/root/atakhome-platform/data',
  '/root/atakhome-platform/data/backups',
]));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
const dynamicsUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
const customerExcelUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
function excelTooBigMessage(){
  return 'Dosya 50 MB’dan küçük olmalı. CSV veya Excel’i Alış Faturaları ekranından yükleyin.';
}
function customerExcelFile(req,res,next){
  customerExcelUpload.single('file')(req,res,err=>{
    if(!err)return next();
    const tooBig=err.code==='LIMIT_FILE_SIZE';
    return res.status(tooBig?413:400).json({error:tooBig?excelTooBigMessage():'Excel yüklenemedi: '+(err.message||'dosya hatası')});
  });
}
function excelFile(req,res,next){
  dynamicsUpload.single('file')(req,res,err=>{
    if(!err)return next();
    const tooBig=err.code==='LIMIT_FILE_SIZE';
    return res.status(tooBig?413:400).json({error:tooBig?excelTooBigMessage():'Dosya yüklenemedi: '+(err.message||'yükleme hatası')});
  });
}
const trainingUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 80 * 1024 * 1024 } });
const COMMERCE_SYNC_URL = process.env.COMMERCE_SYNC_URL || 'http://127.0.0.1:3200/api/sync/beko';
/** Resmi satıcı bilgileri — senet + satış sözleşmesinde sabit */
const ATAK_COMPANY = {
  legalName: 'ATAK EV GEREÇLERİ PAZ. TİC. LTD. ŞTİ.',
  shortName: 'ATAK EV GEREÇLERİ',
  taxOffice: 'Sarıyer',
  taxNo: '0940148218',
  address: 'Ferahevler Mah. Adnan Kahveci Cad. No:109 Sarıyer / İstanbul'
};
/** Varsayılan: personel girişi açık. Sadece yönetici için ATAK_OWNER_ONLY=1 */
function ownerOnlyEnabled(){ return String(process.env.ATAK_OWNER_ONLY ?? '0').trim() === '1'; }
function ownerUsernames(){
  return String(process.env.ATAK_OWNER_USERNAMES || 'admin,taha')
    .split(/[,;\s]+/).map(x=>x.trim().toLocaleLowerCase('tr-TR')).filter(Boolean);
}
function adminPassword(){ return String(process.env.ADMIN_PASSWORD || 'AtakHome2026!'); }
function allowedIps(){
  return String(process.env.ATAK_ALLOWED_IPS || '')
    .split(/[,;\s]+/).map(x=>x.trim()).filter(Boolean);
}
function clientIp(req){
  const xf=String(req.headers['x-forwarded-for']||'').split(',')[0].trim();
  return String(xf||req.ip||req.socket?.remoteAddress||'').replace(/^::ffff:/,'');
}
function ipAllowed(req){
  const list=allowedIps();
  if(!list.length)return true;
  const ip=clientIp(req);
  return list.some(a=>a==='*'||a===ip);
}
function isOwnerUsername(username=''){
  const u=String(username||'').trim().toLocaleLowerCase('tr-TR');
  if(!u)return false;
  return ownerUsernames().includes(u) || u==='admin';
}
function isOwnerActor(req){
  if(req.session?.systemOwner===true)return true;
  const u=req.session?.user || req.session?.staffUser;
  if(!u)return false;
  if(String(u.id||'')==='system-owner')return true;
  if(String(u.role||'').toLowerCase()==='owner')return true;
  return isOwnerUsername(u.username);
}
function ownerLockMessage(){
  return 'Sistem şu an sadece yöneticiye açıktır. Erişim engellendi.';
}
const loginFailMap=new Map();
function loginRateLimited(key=''){
  const k=String(key||'unknown');
  const now=Date.now();
  let row=loginFailMap.get(k);
  if(!row||now-row.t>15*60*1000)row={n:0,t:now};
  row.n+=1; row.t=row.t||now;
  loginFailMap.set(k,row);
  return row.n>10;
}
function loginBlocked(key=''){
  const k=String(key||'unknown');
  const row=loginFailMap.get(k);
  if(!row)return false;
  if(Date.now()-row.t>15*60*1000){ loginFailMap.delete(k); return false; }
  return row.n>10;
}
function clearLoginFails(key=''){ loginFailMap.delete(String(key||'unknown')); }
const dmsOkMap=new Map();
function dmsTooMany(ip=''){
  const k=String(ip||'unknown');
  const now=Date.now();
  let row=dmsOkMap.get(k);
  if(!row||now-row.t>60*1000)row={n:0,t:now};
  row.n+=1;
  dmsOkMap.set(k,row);
  return row.n>120;
}

/** KDV: beyaz eşya %20; X30 TR / yazar kasa %10; İstikbal mobilya %10 */
function resolveVatRate(p={}){
  const cat=String(p.category||'').toLocaleLowerCase('tr-TR');
  const brand=String(p.brand||'').toLocaleLowerCase('tr-TR');
  const text=`${p.code||''} ${p.name||''} ${p.searchName||''} ${p.itemCode||''} ${p.barcode||''} ${p.dynamicsName||''}`
    .toLocaleLowerCase('tr-TR')
    .replace(/\s+/g,' ')
    .trim();
  const compact=text.replace(/\s/g,'');
  // Yazar kasa / X30 TR → %10
  if(cat==='yazar-kasa' || cat==='yazarkasa') return 10;
  if(/\bx30\s*tr\b/.test(text) || compact.includes('x30tr') || /yazar\s*kasa/.test(text) || compact.includes('yazarkasa')) return 10;
  // İstikbal mobilya / alt kategoriler → %10
  if(cat==='mobilya'||cat.startsWith('istikbal-')) return 10;
  if(brand.includes('istikbal')) return 10;
  if((p.tags||[]).map(t=>String(t).toLocaleLowerCase('tr-TR')).includes('mobilya')) return 10;
  // Beyaz eşya ve diğer tüm ürünler → %20
  return 20;
}

function brandNameKey(name){
  return String(name||'').trim().toLocaleLowerCase('tr-TR');
}
function collapseDuplicateBrands(list){
  const rows=Array.isArray(list)?list:[];
  const keep=[];
  const seen=new Map();
  rows.forEach((b,i)=>{
    const name=String(b&&b.name||'').trim()||'Marka';
    const key=brandNameKey(name);
    const row={
      id:String(b&&b.id||slug(name)||crypto.randomUUID()),
      name,
      active:!b||b.active!==false,
      sort:Number(b&&b.sort!=null?b.sort:i)||0,
      logo:String(b&&b.logo||'')
    };
    if(key==='istikbal')row.id='istikbal';
    if(seen.has(key)){
      const prev=seen.get(key);
      if(!prev.logo&&row.logo)prev.logo=row.logo;
      if(row.id==='istikbal')prev.id='istikbal';
      return;
    }
    seen.set(key,row);
    keep.push(row);
  });
  return keep;
}
function ensureStore(store) {
  store.settings ||= { siteName:'Atak Home', tagline:'Eviniz için her şey', whatsapp:'905433585060', phone:'02122232871', email:'tarabyabeko@gmail.com', address:ATAK_COMPANY.address };
  // Resmi şirket bilgileri (senet + sözleşme)
  store.settings.companyLegalName = ATAK_COMPANY.legalName;
  store.settings.taxOffice = ATAK_COMPANY.taxOffice;
  store.settings.taxNo = ATAK_COMPANY.taxNo;
  if(!String(store.settings.address||'').trim() || /Tarabya/i.test(String(store.settings.address||'')) || String(store.settings.address||'').trim()==='Sarıyer / İstanbul'){
    store.settings.address = ATAK_COMPANY.address;
  }
  store.categories = Array.isArray(store.categories) ? store.categories : [];
  store.products = Array.isArray(store.products) ? store.products : [];
  store.campaigns = Array.isArray(store.campaigns) ? store.campaigns : [];
  store.banners = Array.isArray(store.banners) ? store.banners : [];
  store.syncLogs = Array.isArray(store.syncLogs) ? store.syncLogs : [];
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.users = Array.isArray(store.users) ? store.users : [];
  store.passwordResets = Array.isArray(store.passwordResets) ? store.passwordResets : [];
  store.settings.mailDomain = staffEmail.normalizeDomain(store.settings.mailDomain||staffEmail.DEFAULT_DOMAIN);
  store.settings.sms = (store.settings.sms && typeof store.settings.sms==='object') ? store.settings.sms : {
    enabled:false,
    provider:'generic',
    endpoint:'',
    method:'POST',
    contentType:'form',
    username:'',
    password:'',
    originator:'',
    phoneFormat:'national10',
    successRule:'auto',
    fieldUsername:'username',
    fieldPassword:'password',
    fieldOriginator:'originator',
    fieldNumbers:'numbers',
    fieldMessage:'message',
    extraJson:'',
    bodyTemplate:'',
    overdueTemplate:'Sayin {ad}, Atak Pazarlama: vadesi gecmis {geciken} odemeniz bulunuyor. Bilgi: 0212 223 28 71',
    missedTemplate:'Sayin {ad}, sizi aradik ancak ulasamadik. Atak Pazarlama: {telefon}'
  };
  // Eski Corvass-only kayıtları genel altyapıya taşı
  if(store.settings.sms && !store.settings.sms.provider){
    store.settings.sms.provider=/corvass/i.test(String(store.settings.sms.endpoint||''))?'corvass':'generic';
  }
  store.smsLogs = Array.isArray(store.smsLogs) ? store.smsLogs : [];
  customerComms.ensure(store);
  store.trainingVideos = Array.isArray(store.trainingVideos) ? store.trainingVideos : [];
  store.brands = Array.isArray(store.brands) ? store.brands : [];
  store.sales = Array.isArray(store.sales) ? store.sales : [];
  store.orders = Array.isArray(store.orders) ? store.orders : [];
  store.stores = Array.isArray(store.stores) ? store.stores : [];
  store.staff = Array.isArray(store.staff) ? store.staff : [];
  store.turnovers = Array.isArray(store.turnovers) ? store.turnovers : [];
  store.announcements = Array.isArray(store.announcements) ? store.announcements : [];
  store.announcementReads = Array.isArray(store.announcementReads) ? store.announcementReads : [];
  store.warehouses = Array.isArray(store.warehouses) ? store.warehouses : [];
  store.stockMovements = Array.isArray(store.stockMovements) ? store.stockMovements : [];
  store.productStocks = Array.isArray(store.productStocks) ? store.productStocks : [];
  store.financeAccounts = Array.isArray(store.financeAccounts) ? store.financeAccounts : [];
  store.customers = Array.isArray(store.customers) ? store.customers : [];
  if(!Number.isFinite(Number(store.customerCodeSeq)) || Number(store.customerCodeSeq) < 0) store.customerCodeSeq = 0;
  store.financeTransactions = Array.isArray(store.financeTransactions) ? store.financeTransactions : [];
  store.receivables = Array.isArray(store.receivables) ? store.receivables : [];
  store.promissoryNotes = Array.isArray(store.promissoryNotes) ? store.promissoryNotes : [];
  store.promissorySettings ||= {creditorName:ATAK_COMPANY.legalName,paymentPlace:'İstanbul',issuePlace:'İstanbul',prefix:'ATAK',defaultInstallments:1,firstDueDays:30,intervalMonths:1,copies:1,footer:'',nextSenetNo:1};
  // Senet/sözleşmede "Atak Home" yasak — her zaman resmi ünvan
  store.promissorySettings.creditorName = ATAK_COMPANY.legalName;
  if(!Number.isFinite(Number(store.promissorySettings.nextSenetNo))||Number(store.promissorySettings.nextSenetNo)<1)store.promissorySettings.nextSenetNo=1;
  store.invoiceIntegration ||= {provider:'qnb-solist',environment:'test',enabled:false,companyVkn:ATAK_COMPANY.taxNo,companyTitle:ATAK_COMPANY.legalName,companyTaxOffice:ATAK_COMPANY.taxOffice,companyAddress:ATAK_COMPANY.address,companyCity:'İstanbul',companyDistrict:'Sarıyer',companyPhone:'',companyEmail:'',mersisNo:'',senderAlias:'',webServiceUrl:'',username:'',password:'',draftMode:true,autoDetectType:true,gbAlias:'',pkAlias:'',efaturaSeries:'ATK',earsivSeries:'ATA',efaturaNext:1,earsivNext:1};
  if(store.invoiceIntegration && !store.invoiceIntegration.provider)store.invoiceIntegration.provider='qnb-solist';
  if(!String(store.invoiceIntegration.companyVkn||'').trim())store.invoiceIntegration.companyVkn=ATAK_COMPANY.taxNo;
  if(!String(store.invoiceIntegration.companyTitle||'').trim())store.invoiceIntegration.companyTitle=ATAK_COMPANY.legalName;
  // Seri: e-Fatura = ATK, e-Arşiv = ATA (GIB 3 harf + yıl + 9 hane)
  if(!String(store.invoiceIntegration.efaturaSeries||'').trim())store.invoiceIntegration.efaturaSeries='ATK';
  if(!String(store.invoiceIntegration.earsivSeries||'').trim())store.invoiceIntegration.earsivSeries='ATA';
  if(!Number.isFinite(Number(store.invoiceIntegration.efaturaNext))||Number(store.invoiceIntegration.efaturaNext)<1)store.invoiceIntegration.efaturaNext=1;
  if(!Number.isFinite(Number(store.invoiceIntegration.earsivNext))||Number(store.invoiceIntegration.earsivNext)<1)store.invoiceIntegration.earsivNext=1;
  store.invoiceIntegration.rapid360 = store.invoiceIntegration.rapid360 && typeof store.invoiceIntegration.rapid360==='object' ? store.invoiceIntegration.rapid360 : {};
  {
    const rz=store.invoiceIntegration.rapid360;
    const wasChairman=rapid360.isChairmanMuleConsume(rz);
    if(wasChairman){
      store.invoiceIntegration.rapid360=rapid360.sanitizeConsumeConfig(rz);
      store.__disableChairmanConsume=true;
    }
    if(!String(store.invoiceIntegration.rapid360.systemId||'').trim())store.invoiceIntegration.rapid360.systemId='1';
    if(store.invoiceIntegration.rapid360.addReturns==null)store.invoiceIntegration.rapid360.addReturns=true;
    if(!String(store.invoiceIntegration.rapid360.salesStore||'').trim())store.invoiceIntegration.rapid360.salesStore='340334';
    if(!String(store.invoiceIntegration.rapid360.salesCompany||'').trim())store.invoiceIntegration.rapid360.salesCompany='2521';
  }
  {
    const seeded=atakGetE.ensureConfig(store.invoiceIntegration.atakDms, store.invoiceIntegration.rapid360);
    store.invoiceIntegration.atakDms=seeded.cfg;
    if(seeded.generated)store.__atakDmsSeeded=true;
  }

  store.dealerSettings ||= [
    {id:'atak-beko',name:'Atak Beko',marginDividePct:25,commissionPct:0.50,cashMaxDiscountPct:10,cardMaxDiscountPct:5,active:true},
    {id:'atak-istikbal',name:'Atak İstikbal',marginDividePct:35,commissionPct:0.50,cashMaxDiscountPct:10,cardMaxDiscountPct:5,active:true}
  ];

  store.cancellationRequests = Array.isArray(store.cancellationRequests) ? store.cancellationRequests : [];
  store.invoiceQueue = Array.isArray(store.invoiceQueue) ? store.invoiceQueue : [];
  store.invoiceInbox = Array.isArray(store.invoiceInbox) ? store.invoiceInbox : [];
  {
    const dropAll=!!store.__disableChairmanConsume;
    const purged=rapid360.purgeForeignInbox(store,{dropAllRapid360:dropAll});
    if(purged.removed>0)store.__purgeChairmanInbox=purged.removed;
  }
  store.invoiceAppResponses = Array.isArray(store.invoiceAppResponses) ? store.invoiceAppResponses : [];
  store.purchaseInvoices = Array.isArray(store.purchaseInvoices) ? store.purchaseInvoices : [];
  store.stockReceipts = Array.isArray(store.stockReceipts) ? store.stockReceipts : [];
  store.suppliers = Array.isArray(store.suppliers) ? store.suppliers : [];
  if(!store.suppliers.length){
    store.suppliers.push(
      {id:'arcelik',name:'Arçelik A.Ş.',active:true},
      {id:'istikbal-tedarik',name:'İstikbal / Doğtaş',active:true},
      {id:'diger-tedarik',name:'Diğer Tedarikçi',active:true}
    );
  }
  if(!store.financeAccounts.length){
    store.financeAccounts.push(
      {id:'merkez-kasa',name:'Merkez Kasa',type:'cash',storeId:store.stores[0]?.id||'',active:true,openingBalance:0,createdAt:new Date().toISOString()},
      {id:'qnb-banka',name:'QNB Banka',type:'bank',storeId:'',active:true,openingBalance:0,createdAt:new Date().toISOString()}
    );
  }

  if(!store.warehouses.length){
    const firstStore=store.stores[0];
    store.warehouses.push({id:'ana-depo',name:'Ana Depo',code:'ANA',storeId:firstStore?.id||'',active:true,createdAt:new Date().toISOString()});
  }

  if(!store.stores.length) store.stores.push({id:'atak-tarabya',name:'Atak Tarabya',code:'TRB',active:true,address:'Sarıyer / İstanbul',createdAt:new Date().toISOString()});

  // KDV kuralları için temel kategoriler / markalar
  const ensureCat=(id,name,sort)=>{
    if(!(store.categories||[]).some(c=>c.id===id||String(c.name||'').toLocaleLowerCase('tr-TR')===name.toLocaleLowerCase('tr-TR'))){
      store.categories.push({id,name,active:true,sort,description:''});
    }
  };
  ensureCat('yazar-kasa','Yazar Kasa',90);
  ensureCat('mobilya','Mobilya',50);
  ensureCat('beyaz-esya','Beyaz Eşya',10);
  try{istikbalCategory.ensureFurnitureCategories(store)}catch(_){}
  if(!(store.brands||[]).some(b=>/istikbal/i.test(b.name||''))){
    store.brands.push({id:'istikbal',name:'İstikbal',active:true,sort:(store.brands||[]).length,logo:''});
  }
  store.categories = store.categories.map((c,i)=>({ id:c.id||slug(c.name)||crypto.randomUUID(), name:c.name||'Kategori', active:c.active!==false, sort:Number(c.sort??i), description:c.description||'', tags:Array.isArray(c.tags)?c.tags:[] }));
  store.brands = collapseDuplicateBrands(store.brands);
  // İstikbal: kategori boş/Diğer ise Mobilya’ya al — alt kategori (Yatak Odası vb.) korunur
  const mobilyaCat=(store.categories||[]).find(c=>c.id==='mobilya'||String(c.name||'').toLocaleLowerCase('tr-TR')==='mobilya');
  const mobilyaId=mobilyaCat?.id||'mobilya';
  if(!mobilyaCat)store.categories.push({id:'mobilya',name:'Mobilya',active:true,sort:50,description:'',tags:['istikbal','mobilya','furniture']});
  let istikbalFixed=0;
  store.products = store.products.map(p=>{
    const row={
      tags:[], campaignId:'', barcode:'', purchasePrice:0, listPrice:Number(p.oldPrice||p.bekoPrice||0),
      cashPrice:Number(p.salePrice||0), cardPrice:Number(p.salePrice||0), minimumSalePrice:0,
      ...p
    };
    const brand=String(row.brand||'').toLocaleLowerCase('tr-TR');
    const tags=(row.tags||[]).map(t=>String(t).toLocaleLowerCase('tr-TR'));
    const isIstikbal=/istikbal/.test(brand)||tags.includes('istikbal');
    if(isIstikbal){
      row.vatRate=10;
      const cat=String(row.category||'').trim();
      const catLow=cat.toLocaleLowerCase('tr-TR');
      const keep=cat&&catLow!=='diger'&&catLow!=='diğer'&&catLow!=='other';
      if(!keep){
        row.category=mobilyaId;
        istikbalFixed++;
      }
    }
    row.vatRate=resolveVatRate(row);
    return row;
  });
  if(istikbalFixed>0)store.__istikbalCategoryFixed=istikbalFixed;
  // Tek sefer (v2): Mobilya kategorisindeki alış (purchasePrice) sıfırla — ürün kartı kalır
  store.metaFlags=(store.metaFlags&&typeof store.metaFlags==='object')?store.metaFlags:{};
  if(!store.metaFlags.clearMobilyaPurchase_v2){
    const mobilyaIds=new Set(
      (store.categories||[])
        .filter(c=>String(c.id||'').toLocaleLowerCase('tr-TR')==='mobilya'||/mobilya/i.test(String(c.name||'')))
        .map(c=>String(c.id).toLocaleLowerCase('tr-TR'))
    );
    mobilyaIds.add('mobilya');
    mobilyaIds.add(String(mobilyaId).toLocaleLowerCase('tr-TR'));
    let cleared=0;
    for(const p of (store.products||[])){
      const cat=String(p.category||'').toLocaleLowerCase('tr-TR');
      const brand=String(p.brand||'').toLocaleLowerCase('tr-TR');
      const isMobilya=mobilyaIds.has(cat)||cat==='mobilya'||/mobilya/.test(cat);
      // Mobilya kategorisi VEYA İstikbal markası (ekranda Mobilya altında görünenler)
      if(!isMobilya&&!/istikbal/.test(brand))continue;
      if(!(normalizeNumber(p.purchasePrice)>0)&&!p.purchasePriceSource)continue;
      p.purchasePrice=0;
      p.purchasePriceSource='manual-zero';
      p.purchasePriceUpdatedAt=new Date().toISOString();
      p.updatedAt=new Date().toISOString();
      cleared++;
    }
    store.metaFlags.clearMobilyaPurchase_v1=true;
    store.metaFlags.clearMobilyaPurchase_v2=true;
    store.metaFlags.clearMobilyaPurchase_v2_at=new Date().toISOString();
    store.metaFlags.clearMobilyaPurchase_v2_count=cleared;
    store.__mobilyaPurchaseCleared=cleared;
  }
  store.campaigns = store.campaigns.map((c,i)=>({ id:c.id||crypto.randomUUID(), title:c.title||'Kampanya', subtitle:c.subtitle||'', label:c.label||'FIRSAT', startDate:c.startDate||'', endDate:c.endDate||'', active:c.active!==false, homepage:c.homepage!==false, sort:Number(c.sort??i), productIds:Array.isArray(c.productIds)?c.productIds:[] }));
  if (!store.banners.length) store.banners.push({ id:crypto.randomUUID(), headline:'Evinizi sadece döşemeyin. Yaşatın.', subheadline:'Beko ürünleri, mobilya, klima, TV ve ev yaşam çözümleri Atak Home’da.', ctaText:'Ürünleri keşfet', ctaUrl:'#products', desktopImage:'', mobileImage:'', active:true, sort:0 });
  // Personel kartı ↔ kullanıcı: aynı kullanıcı adında mağaza/maaş tek kayda taşınır
  for(const st of (store.staff||[])){
    const uname=String(st.username||'').toLocaleLowerCase('tr-TR');
    if(!uname)continue;
    const u=(store.users||[]).find(x=>String(x.username||'').toLocaleLowerCase('tr-TR')===uname);
    if(!u)continue;
    if(!u.storeId && st.storeId)u.storeId=st.storeId;
    if(!(Number(u.salaryMonthly||0)>0) && Number(st.salaryMonthly||0)>0)u.salaryMonthly=st.salaryMonthly;
    if(!u.hireDate && st.hireDate)u.hireDate=salaryProrate.normalizeHireDate(st.hireDate);
    st.userId=u.id;
    if(u.storeId)st.storeId=u.storeId;
    if(Number(u.salaryMonthly||0)>0)st.salaryMonthly=u.salaryMonthly;
    if(u.hireDate)st.hireDate=salaryProrate.normalizeHireDate(u.hireDate);
  }
  return store;
}
function storeFileSize(p){
  try{
    const st=fs.statSync(p);
    return st.isFile()?st.size:0;
  }catch{ return 0; }
}
function listStoreCandidates(){
  const out=[];
  for(const dir of STORE_SEARCH_DIRS){
    if(!fs.existsSync(dir))continue;
    let names=[];
    try{ names=fs.readdirSync(dir); }catch{ continue; }
    for(const name of names){
      if(name===STORE_FILE || name.startsWith(STORE_FILE+'.bak-') || /^store-\d{8}-\d{6}-/.test(name)) out.push(path.join(dir,name));
    }
  }
  return out;
}
function bestExistingStorePath(){
  let best='';
  let bestSize=-1;
  let bestMtime=0;
  for(const p of listStoreCandidates()){
    try{
      const st=fs.statSync(p);
      if(!st.isFile() || st.size<200)continue;
      if(st.size>bestSize || (st.size===bestSize && st.mtimeMs>bestMtime)){
        best=p; bestSize=st.size; bestMtime=st.mtimeMs;
      }
    }catch{}
  }
  return best;
}
function recoverStoreFile(){
  if(storeFileSize(STORE_PATH)>=200)return true;
  const src=bestExistingStorePath();
  if(!src)return false;
  fs.mkdirSync(path.dirname(STORE_PATH),{recursive:true});
  if(path.resolve(src)!==path.resolve(STORE_PATH)){
    fs.copyFileSync(src,STORE_PATH);
    console.warn('[store] recovered from',src,'->',STORE_PATH);
  }
  return storeFileSize(STORE_PATH)>=200;
}
/** Canlı store çok küçüldüyse (müşteri kaybı) en büyük yedeği geri al — kod değişmez. */
function recoverIfLiveIsTiny(){
  const live=storeFileSize(STORE_PATH);
  const src=bestExistingStorePath();
  if(!src)return false;
  let srcSize=0;
  try{srcSize=fs.statSync(src).size}catch(_){return false}
  // 5MB+ yedek var, canlı < %40 ve < 3MB → felaket (boş/yeni store)
  // Ürün silindikten sonra müşteriler duruyorsa GERİ YÜKLEME (ürünler geri gelmesin)
  if(!(srcSize>=5*1024*1024 && live>=0 && live<3*1024*1024 && live<srcSize*0.4))return false;
  try{
    const liveObj=JSON.parse(fs.readFileSync(STORE_PATH,'utf8'));
    const liveCust=Array.isArray(liveObj.customers)?liveObj.customers.length:0;
    if(liveCust>=500){
      console.warn('[store] tiny skip — live has',liveCust,'customers; not replacing with larger backup');
      return false;
    }
  }catch(_){}
  if(path.resolve(src)===path.resolve(STORE_PATH))return false;
  try{
    const bak=`${STORE_PATH}.bak-tiny-${new Date().toISOString().replace(/[:.]/g,'-')}`;
    if(live>=200)fs.copyFileSync(STORE_PATH,bak);
    fs.copyFileSync(src,STORE_PATH);
    console.warn('[store] live tiny',live,'restored from',src,'size',srcSize);
    storeMem=null;storeMemMtime=-1;
    return true;
  }catch(e){
    console.error('[store] tiny-restore fail',e.message||e);
    return false;
  }
}
let storeMem=null;
let storeMemMtime=-1;
function storeFileMtime(){
  try{return fs.statSync(STORE_PATH).mtimeMs}catch(_){return -1}
}
function readStore(){
  if(storeFileSize(STORE_PATH)<200) recoverStoreFile();
  if(storeFileSize(STORE_PATH)<200){
    throw new Error('store.json eksik: '+STORE_PATH+' (yedek kopya da bulunamadi)');
  }
  const mtime=storeFileMtime();
  if(storeMem&&storeMemMtime===mtime)return storeMem;
  const s=ensureStore(JSON.parse(fs.readFileSync(STORE_PATH,'utf8')));
  if(s.__istikbalCategoryFixed){
    const n=s.__istikbalCategoryFixed;
    delete s.__istikbalCategoryFixed;
    try{
      const t=`${STORE_PATH}.tmp`;
      fs.writeFileSync(t,JSON.stringify(s,null,2),'utf8');
      fs.renameSync(t,STORE_PATH);
      console.log(`[istikbal] ${n} ürün Mobilya kategorisine taşındı`);
    }catch(e){console.error('[istikbal] kategori kaydı yazılamadı',e.message)}
  }
  if(s.__mobilyaPurchaseCleared!=null){
    const n=s.__mobilyaPurchaseCleared;
    delete s.__mobilyaPurchaseCleared;
    try{
      const t=`${STORE_PATH}.tmp`;
      fs.writeFileSync(t,JSON.stringify(s,null,2),'utf8');
      fs.renameSync(t,STORE_PATH);
      console.log(`[mobilya] ${n} ürün alış maliyeti sıfırlandı`);
    }catch(e){console.error('[mobilya] alış sıfırlama kaydı yazılamadı',e.message)}
  }
  if(s.__atakDmsSeeded){
    delete s.__atakDmsSeeded;
    try{
      const t=`${STORE_PATH}.tmp`;
      fs.writeFileSync(t,JSON.stringify(s,null,2),'utf8');
      fs.renameSync(t,STORE_PATH);
      console.log('[atak-dms] geteinvoices anahtarları üretildi');
    }catch(e){console.error('[atak-dms] anahtar kaydı yazılamadı',e.message)}
  }
  if(s.__disableChairmanConsume){
    delete s.__disableChairmanConsume;
    try{
      const t=`${STORE_PATH}.tmp`;
      fs.writeFileSync(t,JSON.stringify(s,null,2),'utf8');
      fs.renameSync(t,STORE_PATH);
      console.log('[rapid360] başkan Rapid360 tüketimi kapatıldı');
    }catch(e){console.error('[rapid360] başkan hesabı kaydı yazılamadı',e.message)}
  }
  if(s.__purgeChairmanInbox!=null){
    const n=s.__purgeChairmanInbox;
    delete s.__purgeChairmanInbox;
    try{
      const t=`${STORE_PATH}.tmp`;
      fs.writeFileSync(t,JSON.stringify(s,null,2),'utf8');
      fs.renameSync(t,STORE_PATH);
      console.log(`[rapid360] yabancı gelen fatura silindi: ${n}`);
    }catch(e){console.error('[rapid360] gelen kutu temizliği yazılamadı',e.message)}
  }
  storeMem=s;
  storeMemMtime=storeFileMtime();
  return s;
}
function writeStore(store){
  if(store){
    delete store.__custSearch;
    delete store.__balMap;
  }
  const clean={...ensureStore(store)};
  delete clean.__istikbalCategoryFixed;
  delete clean.__mobilyaPurchaseCleared;
  delete clean.__atakDmsSeeded;
  delete clean.__disableChairmanConsume;
  delete clean.__purgeChairmanInbox;
  delete clean.__custSearch;
  delete clean.__balMap;
  const t=`${STORE_PATH}.tmp`;
  fs.writeFileSync(t,JSON.stringify(clean),'utf8');
  fs.renameSync(t,STORE_PATH);
  storeMem=store||clean;
  storeMemMtime=storeFileMtime();
}
function normalizeNumber(value){
  if(value===null||value===undefined||value==='') return 0;
  if(typeof value==='number') return Number.isFinite(value)?value:0;
  let raw=String(value).trim()
    .replace(/[\u200b\u200c\u200d\ufeff]/g,'')
    .replace(/\s/g,'')
    .replace(/[₺€£¥]/g,'')
    .replace(/\uFFFD/g,'') // bozuk ₺ (CSV'de ? veya �)
    .replace(/^[^\d\-(]+/,'') // baştaki para birimi / çöp
    .replace(/(TRY|TL|USD|EUR|\$)/gi,'');
  if(!raw) return 0;
  // Muhasebe negatif: (1.234,56)
  let neg=false;
  if(/^\(.*\)$/.test(raw)){neg=true;raw=raw.slice(1,-1)}
  // TR: 8.853,51  |  US/Excel raw:false: 8,853.51  |  sade: 8853,51 / 8853.51
  if(/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(raw)){
    const n=Number(raw.replace(/\./g,'').replace(',','.'));
    return (Number.isFinite(n)?n:0)*(neg?-1:1);
  }
  if(/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(raw)){
    const n=Number(raw.replace(/,/g,''));
    return (Number.isFinite(n)?n:0)*(neg?-1:1);
  }
  if(raw.includes(',')&&raw.includes('.')){
    // Son ayırıcı ondalık kabul et
    const lastComma=raw.lastIndexOf(','), lastDot=raw.lastIndexOf('.');
    const n=lastComma>lastDot
      ?Number(raw.replace(/\./g,'').replace(',','.'))
      :Number(raw.replace(/,/g,''));
    return (Number.isFinite(n)?n:0)*(neg?-1:1);
  }
  const n=Number(raw.replace(',','.'));
  return (Number.isFinite(n)?n:0)*(neg?-1:1);
}
/** SAP/İstikbal stok miktarı: 2,000 → 2 (ondalık), US binlik 2,000 ile karışmasın diye kısa sol taraf */
function normalizeSapQty(value){
  if(value===null||value===undefined||value==='')return 0;
  if(typeof value==='number')return Number.isFinite(value)?value:0;
  const raw=String(value).trim().replace(/\s/g,'');
  // 2,000 / 12,500 → SAP ondalık (TR)
  if(/^\d{1,6},\d{3}$/.test(raw)&&!raw.includes('.')){
    const n=Number(raw.replace(',','.'));
    return Number.isFinite(n)?n:0;
  }
  return normalizeNumber(value);
}
function slug(input){ return String(input||'').toLocaleLowerCase('tr-TR').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/ı/g,'i').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,''); }
function calculateSalePrice(p){ const base=Number(p.bekoPrice||0),v=Number(p.priceValue||0); if(p.priceMode==='percent_down')return Math.max(0,Math.round(base*(1-v/100))); if(p.priceMode==='percent_up')return Math.max(0,Math.round(base*(1+v/100))); if(p.priceMode==='fixed_down')return Math.max(0,Math.round(base-v)); if(p.priceMode==='fixed_up')return Math.max(0,Math.round(base+v)); if(p.priceMode==='manual')return Math.max(0,Math.round(v||p.salePrice||base)); return Math.max(0,Math.round(base)); }
function sanitizeProduct(row,current={}){
  const p={...current};
  p.id=current.id||crypto.randomUUID();
  p.code=String(row.code??current.code??'').trim(); p.name=String(row.name??current.name??'').trim();
  p.itemCode=String(row.itemCode??current.itemCode??'').trim();
  p.searchName=String(row.searchName??current.searchName??'').trim();
  p.dynamicsName=String(row.dynamicsName??current.dynamicsName??'').trim();
  p.dynamicsProductId=String(row.dynamicsProductId??current.dynamicsProductId??'').trim();
  p.brand=String(row.brand??current.brand??'Beko').trim(); p.category=slug(row.category??current.category??'diger');
  p.barcode=String(row.barcode??current.barcode??'').trim();
  p.purchasePrice=normalizeNumber(row.purchasePrice??current.purchasePrice??0);
  p.listPrice=normalizeNumber(row.listPrice??current.listPrice??row.oldPrice??current.oldPrice??row.bekoPrice??current.bekoPrice??0);
  p.cashPrice=normalizeNumber(row.cashPrice??current.cashPrice??row.salePrice??current.salePrice??0);
  p.cardPrice=normalizeNumber(row.cardPrice??current.cardPrice??row.salePrice??current.salePrice??0);
  p.minimumSalePrice=normalizeNumber(row.minimumSalePrice??current.minimumSalePrice??0);
  p.vatRate=resolveVatRate(p);
  p.bekoPrice=normalizeNumber(row.bekoPrice??current.bekoPrice); p.oldPrice=normalizeNumber(row.oldPrice??current.oldPrice??p.bekoPrice);
  p.priceMode=String(row.priceMode??current.priceMode??'same'); p.priceValue=normalizeNumber(row.priceValue??current.priceValue??0);
  p.stock=Math.max(0,Math.round(normalizeNumber(row.stock??current.stock))); p.active=row.active===undefined?(current.active??true):Boolean(row.active);
  p.featured=row.featured===undefined?(current.featured??false):Boolean(row.featured); p.image=String(row.image??current.image??'');
  p.images=Array.isArray(row.images)?row.images.filter(Boolean):(current.images||[]);
  p.description=String(row.description??current.description??'');
  p.specifications=Array.isArray(row.specifications)?row.specifications:(current.specifications||[]);
  p.documents=Array.isArray(row.documents)?row.documents:(current.documents||[]);
  p.sourceUrl=String(row.sourceUrl??current.sourceUrl??'');
  p.tags=Array.isArray(row.tags)?row.tags.map(String):Array.isArray(current.tags)?current.tags:[];
  p.campaignId=String(row.campaignId??current.campaignId??''); p.updatedAt=new Date().toISOString();
  p.salePrice=calculateSalePrice(p);
  if(!p.cashPrice) p.cashPrice=p.salePrice;
  if(!p.cardPrice) p.cardPrice=p.salePrice;
  return p;
}
function audit(store,action,entity,details={}){ store.auditLogs.unshift({id:crypto.randomUUID(),date:new Date().toISOString(),actor:'Yönetici',action,entity,details}); store.auditLogs=store.auditLogs.slice(0,300); }
function isCampaignLive(c){ const now=new Date(); if(!c.active)return false; if(c.startDate&&new Date(c.startDate)>now)return false; if(c.endDate&&new Date(c.endDate+'T23:59:59')<now)return false; return true; }


function normalizeImportPrice(value){
  let n=normalizeNumber(value);
  if(Number.isFinite(n)&&n>=1000000&&Math.round(n)%100===0)n=n/100;
  return Math.round((Number(n)||0)*100)/100;
}
function cleanImportDocuments(items){
  const allow=/kullanım kılavuzu|kullanma kılavuzu|enerji etiketi|ürün bilgi formu|ürün belgesi|teknik föy|teknik katalog/i;
  const block=/çerez|cookie|kvkk|gizlilik|aydınlatma|hizmet talebi|buradan|руководство|bedienungsanleitung|user guide/i;
  const seen=new Set();
  return(Array.isArray(items)?items:[]).map(x=>({title:String(x?.title||'Ürün Belgesi').trim(),url:String(x?.url||'').trim()}))
  .filter(x=>x.url&&allow.test(x.title)&&!block.test(x.title))
  .filter(x=>{if(seen.has(x.url))return false;seen.add(x.url);return true}).slice(0,15);
}
function deriveImportCode(product){
  const current=String(product?.code||'').trim();
  if(current&&!/^\d{8,}$/.test(current))return current;
  const text=String(product?.name||'').toUpperCase();
  for(const pattern of [/\b([A-Z]{1,7}\s+\d{3,7}\s+[A-Z])\b/,/\b([A-Z]{1,7}\s+\d{3,7})\b/]){
    const m=text.match(pattern);if(m)return m[1].replace(/\s+/g,' ').trim();
  }
  return current;
}
function normalizeImportedProduct(product){
  const images=[...new Set((Array.isArray(product?.images)?product.images:[]).filter(Boolean))].slice(0,20);
  const price=normalizeImportPrice(product?.price??product?.bekoPrice);
  return{...product,code:deriveImportCode(product),brand:String(product?.brand||'Beko').trim(),name:String(product?.name||'').trim(),category:String(product?.category||'').trim(),bekoPrice:price,oldPrice:price,listPrice:price,cashPrice:price,cardPrice:price,price,images,image:images[0]||String(product?.image||''),specifications:(Array.isArray(product?.specifications)?product.specifications:[]).filter(x=>x?.name&&x?.value).slice(0,250),documents:cleanImportDocuments(product?.documents),description:String(product?.description||'').trim(),sourceUrl:String(product?.sourceUrl||'').trim()};
}
async function fetchImportedBekoProduct(url){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),100000);
  try{
    const response=await fetch(COMMERCE_SYNC_URL,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url}),signal:controller.signal});
    const text=await response.text();let data;
    try{data=JSON.parse(text)}catch{throw new Error('Beko veri servisi JSON yerine geçersiz cevap verdi')}
    if(!response.ok||!data.success)throw new Error(data.error||`Beko veri servisi HTTP ${response.status}`);
    return normalizeImportedProduct(data.product||{});
  }finally{clearTimeout(timer)}
}


const STAFF_DEFAULT_SCREENS=[
  'screen_finance','screen_uninvoiced','screen_customer_payments','screen_money_center','screen_customers',
  'screen_sales_center','screen_sales_tracking','screen_my_sales','screen_invoice_center','screen_training'
];
const PERMISSION_CATALOG=[
  {id:'dashboard_view',name:'Dashboard görüntüle',group:'Genel'},
  {id:'screen_training',name:'Eğitim videoları',group:'Genel'},
  {id:'screen_finance',name:'Finans & Cari (ana)',group:'Finans & Cari'},
  {id:'screen_uninvoiced',name:'Faturalar',group:'e-Fatura'},
  {id:'screen_customer_payments',name:'Müşteri Ödemeleri',group:'Finans & Cari'},
  {id:'screen_money_center',name:'Para & Maaş',group:'Finans & Cari'},
  {id:'screen_customers',name:'Müşteriler',group:'Finans & Cari'},
  {id:'screen_sales_center',name:'Satış Merkezi',group:'Finans & Cari'},
  {id:'screen_sales_tracking',name:'Satış Takibi',group:'Finans & Cari'},
  {id:'screen_my_sales',name:'Satışlarım & Primim',group:'Finans & Cari'},
  {id:'screen_staff_sales_report',name:'Personel Satış Raporu',group:'Finans & Cari'},
  {id:'screen_manager_approvals',name:'Yönetici Onayları',group:'Finans & Cari'},
  {id:'screen_profit',name:'Kâr & Maliyet',group:'Finans & Cari'},
  {id:'screen_reports',name:'Raporlar',group:'Finans & Cari'},
  {id:'screen_invoice_center',name:'Faturalar',group:'Finans & Cari'},
  {id:'orders_manage',name:'Satış kaydı yap (POS API)',group:'Satış işlemleri'},
  {id:'sale_docs',name:'Sözleşme / Senet bas',group:'Satış işlemleri'},
  {id:'sale_offer',name:'Teklif WhatsApp / PDF',group:'Satış işlemleri'},
  {id:'sale_invoice_qnb',name:'Fatura kes (QNB)',group:'Satış işlemleri'},
  {id:'sale_deduct_stock',name:'Satışta stok düş',group:'Satış işlemleri'},
  {id:'products_view',name:'Ürün görüntüle',group:'Ürün & Stok'},
  {id:'products_manage',name:'Ürün yönet',group:'Ürün & Stok'},
  {id:'stock_view',name:'Stok bak (personel listesi)',group:'Ürün & Stok'},
  {id:'stock_manage',name:'Stok yönet',group:'Ürün & Stok'},
  {id:'screen_stock_in',name:'Stok girişi (ayrı ekran)',group:'Ürün & Stok'},
  {id:'customers_manage',name:'Müşteri kartı düzenle',group:'Finans işlemleri'},
  {id:'finance_view',name:'Finans verisi görüntüle',group:'Finans işlemleri'},
  {id:'finance_manage',name:'Finans yönet (tahsilat/masraf)',group:'Finans işlemleri'},
  {id:'invoices_manage',name:'Fatura kuyruğu yönet',group:'Finans işlemleri'},
  {id:'orders_view',name:'Sipariş görüntüle',group:'Diğer'},
  {id:'marketing_manage',name:'Pazarlama yönet',group:'Diğer'},
  {id:'sync_manage',name:'Senkron yönet',group:'Sistem'},
  {id:'users_manage',name:'Kullanıcı / yetki yönet',group:'Sistem'},
  {id:'settings_manage',name:'Ayarlar',group:'Sistem'},
  {id:'reports_view',name:'Ciro kanalları / rapor',group:'Sistem'},
  {id:'foundation_manage',name:'Foundation yönetimi',group:'Sistem'},
  {id:'web_manage',name:'Web sitesi yönet',group:'Sistem'}
];
const ROLE_PRESETS={
  owner:{name:'Sahip / Tam Yetki',permissions:['*']},
  admin:{name:'Yönetici',permissions:[
    'dashboard_view','products_manage','marketing_manage','finance_manage','sync_manage','users_manage',
    'orders_manage','sale_docs','sale_offer','sale_invoice_qnb','sale_deduct_stock','customers_manage','invoices_manage',
    ...STAFF_DEFAULT_SCREENS,'screen_staff_sales_report','screen_manager_approvals','screen_profit','screen_reports','stock_manage','screen_stock_in','foundation_manage','settings_manage','reports_view'
  ]},
  super_admin:{name:'Süper Admin',permissions:['*']},
  sales:{name:'Satış Personeli',permissions:[
    'dashboard_view','products_view','orders_manage','customers_manage','finance_view',
    'sale_docs','sale_offer',
    ...STAFF_DEFAULT_SCREENS
    // Personel Satış Raporu + Yönetici Onayları varsayılan KAPALI — istenirse kullanıcı kartından açılır
  ]},
  warehouse:{name:'Depo',permissions:['dashboard_view','products_view','stock_manage','stock_view','screen_stock_in','orders_view','screen_sales_tracking']},
  accounting:{name:'Muhasebe',permissions:[
    'dashboard_view','finance_manage','finance_view','orders_view','invoices_manage','sale_invoice_qnb',
    'screen_finance','screen_uninvoiced','screen_customer_payments','screen_money_center','screen_customers','screen_invoice_center','screen_my_sales','screen_profit','screen_reports'
  ]},
  service:{name:'Servis',permissions:['dashboard_view','orders_view','screen_sales_tracking']},
  viewer:{name:'Sadece Görüntüleme',permissions:['dashboard_view','products_view','orders_view']}
};
function sanitizePermissions(list,role){
  const preset=ROLE_PRESETS[role]?.permissions||ROLE_PRESETS.viewer.permissions;
  if(!Array.isArray(list)||!list.length)return preset.slice();
  if(list.includes('*'))return ['*'];
  const allowed=new Set(PERMISSION_CATALOG.map(p=>p.id));
  const cleaned=[...new Set(list.map(String).filter(p=>allowed.has(p)))];
  return cleaned.length?cleaned:preset.slice();
}
function staffCanInvoice(req){
  return actorHasPermission(req,'sale_invoice_qnb')||actorHasPermission(req,'finance_manage')||actorHasPermission(req,'invoices_manage')
    ||actorHasPermission(req,'screen_sales_center')||actorHasPermission(req,'orders_manage');
}
const INVOICE_CENTER_VIEW_PERMS=[
  'screen_invoice_center','invoices_manage','sale_invoice_qnb','screen_uninvoiced','finance_manage',
  'orders_manage','screen_sales_center'
];
function staffRoleGetsInvoiceScreen(role){
  return ['sales','accounting','admin','owner','super_admin'].includes(String(role||'').toLowerCase());
}
function staffListGetsInvoiceScreen(permissions,role){
  const p=Array.isArray(permissions)?permissions:[];
  if(p.includes('*')||p.includes('screen_invoice_center'))return false;
  if(staffRoleGetsInvoiceScreen(role))return true;
  return p.includes('orders_manage')||p.includes('screen_sales_center')||p.includes('screen_uninvoiced')
    ||p.includes('finance_manage')||p.includes('invoices_manage')||p.includes('sale_invoice_qnb')||p.includes('finance_view');
}
function grantInvoiceScreenOnList(permissions,role){
  const p=Array.isArray(permissions)?permissions.slice():[];
  if(p.includes('*')||p.includes('screen_invoice_center'))return p;
  if(staffListGetsInvoiceScreen(p,role))p.push('screen_invoice_center');
  return p;
}
function grantStaffInvoiceScreenInPlace(user){
  if(!user)return user;
  user.permissions=grantInvoiceScreenOnList(user.permissions,user.role);
  return user;
}
function staffCanViewInvoiceCenter(req){
  return INVOICE_CENTER_VIEW_PERMS.some(p=>actorHasPermission(req,p));
}
function staffSeesAllInvoices(req){
  if(!isStaffPortalReq(req))return true;
  return actorIsManager(req)||actorHasPermission(req,'invoices_manage')||actorHasPermission(req,'finance_manage');
}
function staffCanDeductStock(req){
  return actorHasPermission(req,'sale_deduct_stock')||actorHasPermission(req,'stock_manage');
}
function hashPassword(password,salt=crypto.randomBytes(16).toString('hex')){
  return`${salt}:${crypto.scryptSync(String(password),salt,64).toString('hex')}`;
}
function generateStaffPassword(){
  const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const buf=crypto.randomBytes(10);
  let out='';
  for(const b of buf)out+=alphabet[b%alphabet.length];
  return out;
}
function verifyPassword(password,stored){
  const [salt,hash]=String(stored||'').split(':');
  if(!salt||!hash)return false;
  const calculated=crypto.scryptSync(String(password),salt,64),expected=Buffer.from(hash,'hex');
  return expected.length===calculated.length&&crypto.timingSafeEqual(expected,calculated);
}
function currentSessionUser(req){
  return sessionActor.currentSessionUser(req);
}
function hasPermission(req,permission){
  if(req.session?.systemOwner===true)return true;
  const permissions=currentSessionUser(req)?.permissions||[];
  return permissions.includes('*')||permissions.includes(permission);
}
function requirePermission(permission){
  return(req,res,next)=>{
    if(req.session?.admin!==true)return res.status(401).json({error:'Oturum gerekli'});
    if(hasPermission(req,permission))return next();
    return res.status(403).json({error:'Bu işlem için yetkiniz yok'});
  };
}
function currentActor(req){
  return sessionActor.currentActor(req);
}
function applyReviewActor(row,req){
  const a=currentActor(req);
  row.reviewedBy=sessionActor.actorDisplayName(a,'Yönetici');
  row.reviewedById=a?.id||'';
  row.reviewedAt=new Date().toISOString();
}
/** Satış tutarı: total yoksa customerDelta / amount */
function saleAmount(tx={}){
  if(tx.total!=null && tx.total!==''){
    const n=Number(tx.total);
    if(Number.isFinite(n))return n;
  }
  const cd=Number(tx.customerDelta);
  if(Number.isFinite(cd) && cd!==0)return Math.abs(cd);
  const a=Number(tx.amount);
  return Number.isFinite(a)?Math.abs(a):0;
}

function actorHasPermission(req,permission){
  const actor=currentActor(req);
  if(!actor)return false;
  const permissions=Array.isArray(actor.permissions)?actor.permissions:[];
  return permissions.includes('*') || permissions.includes(permission);
}

function denyIfOwnerLocked(req,res){
  if(!ownerOnlyEnabled())return false;
  if(isOwnerActor(req))return false;
  if(req.session){
    try{
      delete req.session.admin;
      delete req.session.systemOwner;
      delete req.session.user;
      delete req.session.staffUser;
    }catch(_){}
  }
  res.status(403).json({error:ownerLockMessage(),ownerOnly:true});
  return true;
}
function requireAdminOrStaff(permission){
  return (req,res,next)=>{
    if(req.session?.admin===true){
      if(denyIfOwnerLocked(req,res))return;
      return next();
    }
    if(!req.session?.staffUser)return res.status(401).json({error:'Oturum gerekli'});
    if(denyIfOwnerLocked(req,res))return;
    if(!actorHasPermission(req,permission))
      return res.status(403).json({error:'Bu işlem için yetkiniz yok'});
    next();
  };
}
function requireAdminOrStaffAny(...permissions){
  return (req,res,next)=>{
    if(req.session?.admin===true){
      if(denyIfOwnerLocked(req,res))return;
      return next();
    }
    if(!req.session?.staffUser)return res.status(401).json({error:'Oturum gerekli'});
    if(denyIfOwnerLocked(req,res))return;
    if(permissions.some(p=>actorHasPermission(req,p)))
      return next();
    return res.status(403).json({error:'Bu işlem için yetkiniz yok'});
  };
}
function actorIsManager(req){
  const a=currentActor(req);
  if(!a)return Boolean(req.session?.systemOwner===true);
  if(req.session?.systemOwner===true)return true;
  const role=String(a.role||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\s+/g,'_');
  if(['owner','admin','super_admin','superadmin','yonetici','manager'].includes(role))return true;
  const roleName=String(a.roleName||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
  if(roleName.includes('owner')||roleName.includes('admin')||roleName.includes('yonetici')||roleName.includes('sahip'))return true;
  const perms=Array.isArray(a.permissions)?a.permissions:[];
  // Yönetici Onayları yetkisi de yönetici sayılır
  return perms.includes('*')
    ||perms.includes('finance_manage')
    ||perms.includes('users_manage')
    ||perms.includes('customers_manage')
    ||perms.includes('screen_manager_approvals')
    ||perms.includes('cancellations_approve');
}
function actorCanSeeAllStaffSales(req){
  return actorIsManager(req)
    ||actorHasPermission(req,'screen_staff_sales_report')
    ||actorHasPermission(req,'sales_reports_view');
}
function txBelongsToActor(tx,actor){
  if(!tx||!actor)return false;
  const id=String(actor.id||'');
  const name=String(actor.name||'').trim().toLocaleLowerCase('tr-TR');
  const username=String(actor.username||'').trim().toLocaleLowerCase('tr-TR');
  if(id&&(String(tx.salespersonId||'')===id||String(tx.createdById||'')===id||String(tx.createdBy||'')===id))return true;
  const by=String(tx.createdBy||'').trim().toLocaleLowerCase('tr-TR');
  const sp=String(tx.salespersonName||'').trim().toLocaleLowerCase('tr-TR');
  if(name&&(by===name||sp===name||by.includes(name)||sp.includes(name)))return true;
  if(username&&(by===username||sp===username))return true;
  return false;
}
function dealerBrandKey(dealerOrTx=''){
  // id / name / satış kaydı — İstikbal / Beko ayrımı
  let blob='';
  if(dealerOrTx && typeof dealerOrTx==='object'){
    blob=[
      dealerOrTx.dealerId,dealerOrTx.dealerName,dealerOrTx.dealer,
      ...(Array.isArray(dealerOrTx.items)?dealerOrTx.items.map(i=>`${i.brand||''} ${i.productName||''} ${i.productCode||''}`):[])
    ].join(' ');
  }else{
    blob=String(dealerOrTx||'');
  }
  const d=blob.toLocaleLowerCase('tr-TR');
  if(d.includes('istikbal'))return 'istikbal';
  if(d.includes('beko'))return 'beko';
  return 'other';
}
function buildSalesCiro(salesRows){
  const brand={beko:0,istikbal:0,other:0,total:0,count:0};
  const byPerson=new Map();
  for(const t of salesRows||[]){
    if(rapidSalesCatalog.isOpenRapidSale(t))continue;
    const amount=saleAmount(t);
    const key=dealerBrandKey(t);
    brand[key]=(brand[key]||0)+amount;
    brand.total+=amount;
    brand.count+=1;
    const pid=String(t.salespersonId||t.salespersonName||t.createdBy||'unknown');
    const pname=String(t.salespersonName||t.createdBy||'Personel');
    if(!byPerson.has(pid))byPerson.set(pid,{id:pid,name:pname,beko:0,istikbal:0,other:0,total:0,count:0});
    const row=byPerson.get(pid);
    row[key]=(row[key]||0)+amount;
    row.total+=amount;
    row.count+=1;
  };
  const round=n=>Math.round(Number(n||0)*100)/100;
  return{
    brand:{beko:round(brand.beko),istikbal:round(brand.istikbal),other:round(brand.other),total:round(brand.total),count:brand.count},
    personnel:[...byPerson.values()].map(x=>({...x,beko:round(x.beko),istikbal:round(x.istikbal),other:round(x.other),total:round(x.total)})).sort((a,b)=>b.total-a.total)
  };
}
function monthBounds(month=''){
  const m=String(month||'').trim();
  if(!/^\d{4}-\d{2}$/.test(m)){
    const d=new Date();
    const fallback=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
    return monthBounds(fallback);
  }
  const [y,mo]=m.split('-').map(Number);
  const from=`${m}-01`;
  const last=new Date(y,mo,0).getDate();
  const to=`${m}-${String(last).padStart(2,'0')}`;
  return{month:m,from,to};
}
/** Satış tarihi: date yoksa createdAt; TR formatını da ISO'ya çevir */
function txDateKey(tx){
  const raw=String(tx?.date||tx?.createdAt||'').trim();
  if(!raw)return '';
  const iso=raw.slice(0,10);
  if(/^\d{4}-\d{2}-\d{2}$/.test(iso))return iso;
  const tr=raw.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})/);
  if(tr)return `${tr[3]}-${tr[2].padStart(2,'0')}-${tr[1].padStart(2,'0')}`;
  const d=new Date(raw);
  if(!Number.isNaN(d.getTime())){
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  }
  return '';
}
function isStaffPortalReq(req){
  // Personel girişi varsa personel portalıdır (admin=true owner bypass'ı staffPortal'ı bozmasın)
  return Boolean(req.session?.staffUser);
}
function buildMonthSalesPrim(salesRows=[],pendingMap=new Map()){
  const round=n=>Math.round(Number(n||0)*100)/100;
  let gross=0,grossCount=0,cancelled=0,cancelledCount=0,returned=0,returnedCount=0,net=0,netCount=0,prim=0,primLost=0;
  const rows=(salesRows||[]).filter(t=>!rapidSalesCatalog.isOpenRapidSale(t)).map(t=>{
    const amount=saleAmount(t);
    const commission=Number(t.commissionAmount||0);
    const isCancelled=Boolean(t.cancelled);
    const cancelKind=String(t.cancelKind||t.requestKind||'').toLowerCase()==='return'?'return':'cancel';
    const pend=pendingMap.get(String(t.id))||null;
    gross+=amount;grossCount+=1;
    if(isCancelled){
      if(cancelKind==='return'){returned+=amount;returnedCount+=1}else{cancelled+=amount;cancelledCount+=1}
      primLost+=Number(t.cancelledCommissionAmount!=null?t.cancelledCommissionAmount:commission);
    }else{
      net+=amount;netCount+=1;prim+=commission;
    }
    return{
      id:t.id,
      reference:t.reference||'',
      date:txDateKey(t)||String(t.date||'').slice(0,10),
      customerId:t.customerId||'',
      customerName:t.customerName||'',
      dealerId:t.dealerId||'',
      dealerName:t.dealerName||'',
      salespersonId:t.salespersonId||'',
      salespersonName:t.salespersonName||t.createdBy||'',
      total:round(amount),
      commissionPct:Number(t.commissionPct||0),
      commissionAmount:round(commission),
      cancelled:isCancelled,
      cancelKind:isCancelled?cancelKind:'',
      cancelReason:t.cancelReason||'',
      cancelledAt:t.cancelledAt||'',
      pendingRequest:pend?{id:pend.id,requestKind:pend.requestKind||pend.targetType||'cancel',reason:pend.reason||'',requestedAt:pend.requestedAt||'',requestedByName:pend.requestedByName||''}:null
    };
  }).sort((a,b)=>String(b.date).localeCompare(String(a.date)));
  return{
    summary:{
      grossSales:round(gross),
      grossCount,
      cancelledSales:round(cancelled),
      cancelledCount,
      returnedSales:round(returned),
      returnedCount,
      deductedSales:round(cancelled+returned),
      deductedCount:cancelledCount+returnedCount,
      netSales:round(net),
      netCount,
      primEarned:round(prim),
      primLost:round(primLost),
      primNet:round(prim)
    },
    rows
  };
}

function publicUser(user,store){
  const branch=(store?.stores||[]).find(s=>String(s.id)===String(user.storeId||''));
  return{
    id:user.id,name:user.name,username:user.username,email:user.email||'',
    role:user.role,roleName:ROLE_PRESETS[user.role]?.name||user.role,
    permissions:user.permissions||[],active:user.active!==false,
    storeId:user.storeId||'',storeName:branch?.name||'',
    brand:branchLock.personBrand({id:user.id,role:user.role,storeId:user.storeId},store?.stores||[]),
    salaryMonthly:Math.round(Number(user.salaryMonthly||0)*100)/100,
    hireDate:salaryProrate.normalizeHireDate(user.hireDate),
    createdAt:user.createdAt||'',updatedAt:user.updatedAt||''
  };
}
function normalizeLoginUsername(v){
  return String(v||'').trim().toLocaleLowerCase('tr-TR');
}
function sanitizeUserUsername(raw,fallbackName){
  let u=normalizeLoginUsername(raw)
    .normalize('NFD').replace(/[\u0300-\u036f]/g,'')
    .replace(/ı/g,'i').replace(/[^a-z0-9._-]+/g,'.')
    .replace(/^[._-]+|[._-]+$/g,'');
  if(!u||u.length<3){
    u=slug(fallbackName||'personel').replace(/-/g,'.')||'personel';
  }
  if(u.length<3)u=('per'+u).slice(0,40);
  return u.slice(0,40);
}
function uniqueUserUsername(s,desired,ignoreId){
  const used=new Set((s.users||[])
    .filter(x=>String(x.id)!==String(ignoreId||''))
    .map(x=>normalizeLoginUsername(x.username)));
  let cand=desired||'personel',i=2;
  while(used.has(cand)){
    const suf=String(i++);
    cand=((desired||'personel').slice(0,Math.max(1,40-suf.length-1))+'.'+suf).slice(0,40);
  }
  return cand;
}
function findUserForStaff(s,st){
  const uname=normalizeLoginUsername(st.username);
  if(uname){
    const byUser=s.users.find(x=>normalizeLoginUsername(x.username)===uname);
    if(byUser)return byUser;
  }
  if(st.userId){
    const byLink=s.users.find(x=>String(x.id)===String(st.userId));
    if(byLink)return byLink;
  }
  if(st.id){
    const byId=s.users.find(x=>String(x.id)===String(st.id));
    if(byId)return byId;
  }
  const nname=String(st.name||'').trim().toLocaleLowerCase('tr-TR');
  if(nname){
    const matches=(s.users||[]).filter(x=>String(x.name||'').trim().toLocaleLowerCase('tr-TR')===nname);
    if(matches.length===1)return matches[0];
  }
  return null;
}
function promoteStaffToUsers(s){
  s.users=Array.isArray(s.users)?s.users:[];
  s.staff=Array.isArray(s.staff)?s.staff:[];
  let n=0;
  for(const st of s.staff){
    if(!st||(!String(st.name||'').trim()&&!String(st.username||'').trim()))continue;
    let u=findUserForStaff(s,st);
    if(u){
      if(!u.storeId && st.storeId)u.storeId=st.storeId;
      if(!(Number(u.salaryMonthly||0)>0) && Number(st.salaryMonthly||0)>0)u.salaryMonthly=st.salaryMonthly;
      if(!u.hireDate && st.hireDate)u.hireDate=salaryProrate.normalizeHireDate(st.hireDate);
      if(!u.passwordHash && st.passwordHash)u.passwordHash=st.passwordHash;
      if(u.active===undefined)u.active=st.active!==false;
      st.userId=u.id;
      if(!st.username)st.username=u.username;
      continue;
    }
    const username=uniqueUserUsername(s,sanitizeUserUsername(st.username,st.name));
    const role=ROLE_PRESETS[st.role]?String(st.role):'sales';
    u={
      id:String(st.id||crypto.randomUUID()),
      name:st.name||username,
      username,
      email:'',
      role,
      permissions:sanitizePermissions(ROLE_PRESETS[role]?.permissions||[],role),
      active:st.active!==false,
      passwordHash:st.passwordHash||'',
      storeId:String(st.storeId||''),
      salaryMonthly:Math.round(Number(st.salaryMonthly||0)*100)/100,
      hireDate:salaryProrate.normalizeHireDate(st.hireDate),
      createdAt:st.createdAt||new Date().toISOString(),
      updatedAt:new Date().toISOString(),
      promotedFromStaff:true
    };
    s.users.push(u);
    st.userId=u.id;
    if(!st.username)st.username=username;
    n++;
  }
  return n;
}
function syncStaffFromUser(s,user){
  if(!user||!user.username)return null;
  const uname=String(user.username).toLocaleLowerCase('tr-TR');
  let row=(s.staff||[]).find(v=>String(v.username||'').toLocaleLowerCase('tr-TR')===uname || String(v.userId||'')===String(user.id));
  const data={
    userId:user.id,name:user.name,username:uname,
    storeId:String(user.storeId||''),
    role:String(user.role||'staff'),
    active:user.active!==false,
    salaryMonthly:Math.round(Number(user.salaryMonthly||0)*100)/100,
    hireDate:salaryProrate.normalizeHireDate(user.hireDate),
    updatedAt:new Date().toISOString()
  };
  if(row){
    Object.assign(row,data);
    if(user.passwordHash)row.passwordHash=user.passwordHash;
  }else{
    row={id:user.id,createdAt:user.createdAt||new Date().toISOString(),passwordHash:user.passwordHash||'',...data};
    s.staff.push(row);
  }
  return row;
}
function peopleForPayroll(s){
  // Tek kaynak: kullanıcılar. Eski staff kaydı (kullanıcısı olmayan) da listede kalır.
  const out=[],seen=new Set();
  for(const u of (s.users||[]).filter(x=>x.active!==false)){
    seen.add(String(u.username||'').toLocaleLowerCase('tr-TR'));
    const branch=(s.stores||[]).find(st=>String(st.id)===String(u.storeId||''));
    out.push({
      id:u.id,name:u.name,username:u.username,storeId:u.storeId||'',
      storeName:branch?.name||'',active:true,role:u.role||'',
      salaryMonthly:Math.round(Number(u.salaryMonthly||0)*100)/100,
      hireDate:salaryProrate.normalizeHireDate(u.hireDate)
    });
  }
  for(const st of (s.staff||[]).filter(x=>x.active!==false)){
    const key=String(st.username||'').toLocaleLowerCase('tr-TR');
    if(key&&seen.has(key))continue;
    seen.add(key||String(st.id));
    const branch=(s.stores||[]).find(v=>String(v.id)===String(st.storeId||''));
    out.push({
      id:st.id,name:st.name,username:st.username,storeId:st.storeId||'',
      storeName:branch?.name||'',active:true,role:st.role||'',
      salaryMonthly:Math.round(Number(st.salaryMonthly||0)*100)/100,
      hireDate:salaryProrate.normalizeHireDate(st.hireDate)
    });
  }
  return out;
}

function smtpConfig(s){
  return appMail.smtpConfig(s?.settings?.smtp, process.env);
}
async function sendAppMail(s,{to,subject,text,html}){
  return appMail.sendAppMail(smtpConfig(s),{to,subject,text,html});
}

function smsProviderPresets(){
  return{
    generic:{
      id:'generic',label:'Genel HTTP (tüm firmalar)',
      endpoint:'',method:'POST',contentType:'form',phoneFormat:'national10',successRule:'auto',
      fields:{username:'username',password:'password',originator:'originator',numbers:'numbers',message:'message'},
      extra:{},bodyTemplate:'',hint:'Firmanın verdiği API adresini ve alan adlarını yazın. Form / JSON / Query destekler.'
    },
    corvass:{
      id:'corvass',label:'Corvass',
      endpoint:'https://sms.corvass.net/http',method:'POST',contentType:'form',phoneFormat:'national10',successRule:'auto',
      fields:{username:'username',password:'password',originator:'originator',numbers:'numbers',message:'message'},
      extra:{action:'0',messageType:'B',recipientType:'BIREYSEL'},bodyTemplate:'',hint:'Corvass panel kullanıcı / şifre / originator.'
    },
    netgsm:{
      id:'netgsm',label:'Netgsm',
      endpoint:'https://api.netgsm.com.tr/sms/send/get',method:'GET',contentType:'query',phoneFormat:'national10',successRule:'netgsm',
      fields:{username:'usercode',password:'password',originator:'msgheader',numbers:'gsmno',message:'message'},
      extra:{},bodyTemplate:'',hint:'Netgsm usercode / şifre / msgheader (gönderici).'
    },
    iletimerkezi:{
      id:'iletimerkezi',label:'İleti Merkezi (HTTP)',
      endpoint:'https://api.iletimerkezi.com/v1/send-sms/get',method:'GET',contentType:'query',phoneFormat:'with90',successRule:'auto',
      fields:{username:'username',password:'password',originator:'sender',numbers:'receipents',message:'text'},
      extra:{},bodyTemplate:'',hint:'İleti Merkezi kullanıcı / şifre / sender. Endpoint firmanızdan farklıysa Genel HTTP seçin.'
    },
    mutlucell:{
      id:'mutlucell',label:'Mutlucell',
      endpoint:'https://smsgw.mutlucell.com/smsgw-ws/sndblkex',method:'POST',contentType:'form',phoneFormat:'national10',successRule:'auto',
      fields:{username:'ka',password:'pwd',originator:'org',numbers:'numara',message:'mesaj'},
      extra:{},bodyTemplate:'',hint:'Mutlucell ka / pwd / org alanları. Farklıysa Genel HTTP ile düzenleyin.'
    },
    custom:{
      id:'custom',label:'Özel şablon (ileri)',
      endpoint:'',method:'POST',contentType:'json',phoneFormat:'national10',successRule:'auto',
      fields:{username:'username',password:'password',originator:'from',numbers:'to',message:'text'},
      extra:{},bodyTemplate:'{"user":"{username}","pass":"{password}","from":"{originator}","to":"{numbers}","message":"{message}"}',
      hint:'Body şablonunda {username} {password} {originator} {numbers} {message} kullanın.'
    }
  };
}
function smsDefaultOverdueTemplate(){
  return 'Sayin {ad}, Atak Pazarlama: vadesi gecmis {geciken} odemeniz bulunuyor. Bilgi: 0212 223 28 71';
}
function smsDefaultMissedTemplate(){
  return 'Sayin {ad}, sizi aradik ancak ulasamadik. Atak Pazarlama: {telefon}';
}
function smsConfig(s){
  const fromStore=(s?.settings?.sms&&typeof s.settings.sms==='object')?s.settings.sms:{};
  const presets=smsProviderPresets();
  let provider=String(process.env.SMS_PROVIDER||fromStore.provider||'').trim().toLowerCase();
  if(!provider){
    provider=/corvass/i.test(String(fromStore.endpoint||''))?'corvass':'generic';
  }
  if(!presets[provider])provider='generic';
  const preset=presets[provider];
  const endpoint=String(process.env.SMS_ENDPOINT||fromStore.endpoint||preset.endpoint||'').trim();
  const method=String(process.env.SMS_METHOD||fromStore.method||preset.method||'POST').trim().toUpperCase()==='GET'?'GET':'POST';
  const contentType=String(process.env.SMS_CONTENT_TYPE||fromStore.contentType||preset.contentType||'form').trim().toLowerCase();
  const ct=['form','json','query'].includes(contentType)?contentType:'form';
  const username=String(process.env.SMS_USERNAME||fromStore.username||'').trim();
  const password=String(process.env.SMS_PASSWORD||fromStore.password||'').trim();
  const originator=String(process.env.SMS_ORIGINATOR||fromStore.originator||'').trim();
  const phoneFormat=String(fromStore.phoneFormat||preset.phoneFormat||'national10').trim();
  const successRule=String(fromStore.successRule||preset.successRule||'auto').trim();
  const fields={
    username:String(fromStore.fieldUsername||preset.fields.username||'username').trim()||'username',
    password:String(fromStore.fieldPassword||preset.fields.password||'password').trim()||'password',
    originator:String(fromStore.fieldOriginator||preset.fields.originator||'originator').trim()||'originator',
    numbers:String(fromStore.fieldNumbers||preset.fields.numbers||'numbers').trim()||'numbers',
    message:String(fromStore.fieldMessage||preset.fields.message||'message').trim()||'message'
  };
  let extra={...(preset.extra||{})};
  // Eski Corvass recipientType alanı
  if(fromStore.recipientType&&provider==='corvass')extra.recipientType=String(fromStore.recipientType).toUpperCase()==='TACIR'?'TACIR':'BIREYSEL';
  const extraRaw=String(fromStore.extraJson||'').trim();
  if(extraRaw){
    try{
      const parsed=JSON.parse(extraRaw);
      if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))extra={...extra,...parsed};
    }catch(_){/* ignore bad json */}
  }
  const bodyTemplate=String(fromStore.bodyTemplate!=null?fromStore.bodyTemplate:(preset.bodyTemplate||''));
  const overdueTemplate=String(fromStore.overdueTemplate||smsDefaultOverdueTemplate());
  const missedTemplate=String(fromStore.missedTemplate||smsDefaultMissedTemplate());
  const enabled=(String(process.env.SMS_ENABLED||'')==='1')||fromStore.enabled===true;
  return{
    enabled:Boolean(enabled&&endpoint&&username&&password&&originator),
    provider,endpoint,method,contentType:ct,username,password,originator,
    phoneFormat,successRule,fields,extra,bodyTemplate,overdueTemplate,missedTemplate,
    label:preset.label
  };
}
function normalizeTrMobile(phone,format='national10'){
  let d=String(phone||'').replace(/\D+/g,'');
  if(!d)return '';
  if(d.startsWith('00'))d=d.slice(2);
  if(d.startsWith('90')&&d.length>=12)d=d.slice(2);
  if(d.startsWith('0')&&d.length===11)d=d.slice(1);
  if(!(d.length===10&&d.startsWith('5')))return '';
  const mode=String(format||'national10');
  if(mode==='with90')return '90'+d;
  if(mode==='with0')return '0'+d;
  return d;
}
function moneySms(v){
  return Number(v||0).toLocaleString('tr-TR',{minimumFractionDigits:2,maximumFractionDigits:2})+' TL';
}
function customerOverdueSnapshot(s,customerId){
  const today=todayISO();
  const notes=(s.promissoryNotes||[])
    .filter(n=>String(n.customerId)===String(customerId)&&!['paid','cancelled'].includes(String(n.status||'open')))
    .map(n=>{
      const remain=Math.round(Math.max(0,Number(n.amount||0)-Number(n.paidAmount||0))*100)/100;
      const overdue=remain>0.009&&String(n.dueDate||'')<today;
      return{...n,remain,overdue};
    });
  const overdueNotes=notes.filter(n=>n.overdue);
  const overdueAmount=Math.round(overdueNotes.reduce((a,n)=>a+n.remain,0)*100)/100;
  const openAmount=Math.round(notes.reduce((a,n)=>a+n.remain,0)*100)/100;
  const balance=Math.round(Number(customerBalance(s,customerId)||0)*100)/100;
  return{overdueAmount,overdueCount:overdueNotes.length,openAmount,balance,overdueNotes};
}
function renderSmsTemplate(tpl,vars){
  return String(tpl||'').replace(/\{(ad|geciken|bakiye|acik|firma|telefon)\}/gi,(_,k)=>{
    const key=String(k||'').toLocaleLowerCase('tr-TR');
    return vars[key]!=null?String(vars[key]):'';
  }).replace(/\s+/g,' ').trim();
}
function fillSmsPlaceholders(tpl,vars){
  return String(tpl||'').replace(/\{(username|password|originator|numbers|message)\}/gi,(_,k)=>{
    const key=String(k||'').toLowerCase();
    return vars[key]!=null?String(vars[key]):'';
  });
}
function httpSmsRequest(urlStr,{method='POST',contentType='form',fields={},timeoutMs=25000}={}){
  return new Promise((resolve,reject)=>{
    let u;
    try{u=new URL(urlStr)}catch(e){return reject(new Error('SMS endpoint geçersiz'))}
    const lib=u.protocol==='http:'?require('http'):require('https');
    const m=String(method||'POST').toUpperCase()==='GET'?'GET':'POST';
    const ct=String(contentType||'form').toLowerCase();
    let path=u.pathname||'/';
    let payload='';
    const headers={
      'Accept':'*/*',
      'User-Agent':'ATAK-ERP-SMS/1.0'
    };
    if(m==='GET'||ct==='query'){
      const q=new URLSearchParams();
      for(const [k,v] of Object.entries(fields||{})){
        if(k==null||k==='')continue;
        q.append(String(k),v==null?'':String(v));
      }
      const qs=q.toString();
      path=path+(u.search?(u.search+(qs?'&'+qs:'')):(qs?'?'+qs:''));
    }else if(ct==='json'){
      payload=JSON.stringify(fields||{});
      headers['Content-Type']='application/json; charset=utf-8';
      headers['Content-Length']=Buffer.byteLength(payload);
      path=path+(u.search||'');
    }else{
      const body=new URLSearchParams();
      for(const [k,v] of Object.entries(fields||{})){
        if(k==null||k==='')continue;
        body.append(String(k),v==null?'':String(v));
      }
      payload=body.toString();
      headers['Content-Type']='application/x-www-form-urlencoded; charset=utf-8';
      headers['Content-Length']=Buffer.byteLength(payload);
      path=path+(u.search||'');
    }
    const req=lib.request({
      protocol:u.protocol,hostname:u.hostname,port:u.port||(u.protocol==='http:'?80:443),
      path,method:m,headers,timeout:timeoutMs
    },res=>{
      const chunks=[];
      res.on('data',c=>chunks.push(c));
      res.on('end',()=>{
        resolve({statusCode:Number(res.statusCode||0),body:Buffer.concat(chunks).toString('utf8')});
      });
    });
    req.on('timeout',()=>{req.destroy();reject(new Error('SMS API zaman aşımı'))});
    req.on('error',err=>reject(err));
    if(m!=='GET'&&payload)req.write(payload);
    req.end();
  });
}
function parseSmsProviderResponse(raw,successRule='auto'){
  const body=String(raw||'').trim();
  const rule=String(successRule||'auto');
  if(rule==='http')return{ok:true,code:'http',message:'Gönderildi',raw:body};
  if(rule.startsWith('contains:')){
    const needle=rule.slice('contains:'.length);
    const ok=body.toLocaleLowerCase('tr-TR').includes(String(needle).toLocaleLowerCase('tr-TR'));
    return{ok,code:ok?'ok':'missing',message:ok?'Gönderildi':`Yanıtta beklenen ifade yok: ${needle}`,raw:body};
  }
  if(!body)return{ok:false,code:'empty',message:'Boş SMS yanıtı',raw:body};

  if(rule==='netgsm'){
    const code=(body.match(/^(\d{2})/)||[])[1]||'';
    const ok=['00','01','02'].includes(code);
    return{ok,code:code||body.slice(0,20),message:ok?'Gönderildi':`Netgsm kodu: ${body.slice(0,80)}`,raw:body};
  }

  const map={};
  for(const line of body.split(/\r?\n/)){
    const i=line.indexOf('=');
    if(i>0)map[line.slice(0,i).trim().toLowerCase()]=line.slice(i+1).trim();
  }
  if(map.statuscode!=null||map.status!=null){
    const code=String(map.statuscode!=null?map.statuscode:map.status);
    const n=Number(code);
    const ok=rule==='zero'?code==='0':(code==='0'||(Number.isFinite(n)&&n>=0));
    return{ok,code,message:map.message||(ok?'Gönderildi':'SMS hatası'),raw:body,messageIds:map.messageids||''};
  }
  if(body.startsWith('{')||body.startsWith('[')){
    try{
      const j=JSON.parse(body);
      const code=String(j.statusCode??j.status??j.code??j.responseCode??'');
      const n=Number(code);
      const ok=j.success===true||j.ok===true||code==='0'||code==='00'||(Number.isFinite(n)&&n>=0&&rule!=='zero')||(rule==='zero'&&code==='0');
      return{ok,code:code||(ok?'0':'-1'),message:j.message||j.status||j.description||(ok?'Gönderildi':'SMS hatası'),raw:body};
    }catch(_){/* fallthrough */}
  }
  const m=body.match(/^(-?\d+)/);
  if(m){
    const n=Number(m[1]);
    const ok=rule==='zero'?n===0:n>=0;
    return{ok,code:String(n),message:ok?'Gönderildi':`SMS hata kodu: ${n}`,raw:body};
  }
  const low=body.toLocaleLowerCase('tr-TR');
  if(/basar|success|\bok\b|accepted|submitted/.test(low))return{ok:true,code:'0',message:'Gönderildi',raw:body};
  if(/error|hata|fail|invalid|yetkisiz|unauthorized/.test(low))return{ok:false,code:'error',message:body.slice(0,180),raw:body};
  // auto: HTTP zaten 2xx ise bilinmeyen metni yumuşak başarı sayma — çağıran HTTP ile birlikte karar verir
  return{ok:rule==='auto',code:'unknown',message:body.slice(0,180)||'SMS yanıtı',raw:body};
}
async function sendProviderSms(s,{to,message}){
  const cfg=smsConfig(s);
  if(!cfg.enabled)throw new Error('SMS kapalı veya ayar eksik. Ayarlar → SMS: endpoint, kullanıcı, şifre ve gönderici adını girin.');
  const number=normalizeTrMobile(to,cfg.phoneFormat);
  if(!number)throw new Error('Geçerli cep telefonu yok (05xx…)');
  const text=String(message||'').trim();
  if(!text)throw new Error('SMS metni boş');
  if(text.length>640)throw new Error('SMS metni çok uzun (max 640 karakter)');

  const vars={username:cfg.username,password:cfg.password,originator:cfg.originator,numbers:number,message:text};
  let fields={};
  if(String(cfg.bodyTemplate||'').trim()){
    const filled=fillSmsPlaceholders(cfg.bodyTemplate,vars);
    if(cfg.contentType==='json'){
      try{fields=JSON.parse(filled)}catch(e){throw new Error('SMS body şablonu geçerli JSON değil')}
    }else{
      // şablon querystring gibi: a=1&b=2 veya tek gövde değilse alan map’e düş
      if(filled.includes('=')&&filled.includes('&')){
        const sp=new URLSearchParams(filled);
        for(const [k,v] of sp.entries())fields[k]=v;
      }else{
        // düz metin gövde — alan adı "body" olarak değil, form’da message yerine tüm şablon
        fields=Object.fromEntries(Object.entries(cfg.fields).map(([role,name])=>[name,vars[role]||'']));
        Object.assign(fields,cfg.extra||{});
      }
    }
  }else{
    fields={
      [cfg.fields.username]:cfg.username,
      [cfg.fields.password]:cfg.password,
      [cfg.fields.originator]:cfg.originator,
      [cfg.fields.numbers]:number,
      [cfg.fields.message]:text,
      ...(cfg.extra||{})
    };
  }
  const resp=await httpSmsRequest(cfg.endpoint,{method:cfg.method,contentType:cfg.contentType,fields});
  if(resp.statusCode>=400)throw new Error(`SMS API HTTP ${resp.statusCode}: ${String(resp.body||'').slice(0,120)}`);
  const parsed=parseSmsProviderResponse(resp.body,cfg.successRule);
  // auto + unknown body: HTTP 2xx ise kabul et
  if(!parsed.ok && !(cfg.successRule==='auto'&&parsed.code==='unknown'&&resp.statusCode>=200&&resp.statusCode<300))
    throw new Error(parsed.message||'SMS gönderilemedi');
  return{ok:true,to:number,provider:cfg.provider,code:parsed.code||String(resp.statusCode),raw:parsed.raw||resp.body,messageIds:parsed.messageIds||''};
}
function pushSmsLog(s,row){
  s.smsLogs=Array.isArray(s.smsLogs)?s.smsLogs:[];
  const rec={
    id:crypto.randomUUID(),
    at:new Date().toISOString(),
    ...row
  };
  s.smsLogs.unshift(rec);
  s.smsLogs=s.smsLogs.slice(0,500);
  return rec;
}
function actorForReq(req){
  return currentSessionUser(req)||currentActor(req);
}
function mirrorSmsToCustomer(s,customer,log,actor){
  if(!customer||!log)return;
  customerComms.recordSms(s,customer,{
    result:log.ok===false?'failed':'sent',
    phone:log.phone||customer.phone||'',
    message:log.message||'',
    note:log.error||'',
    actor:actor||{name:log.actor},
    smsLogId:log.id,
    provider:log.provider||'',
    ok:log.ok!==false
  });
}
function publicBaseUrl(req){
  const env=String(process.env.PUBLIC_BASE_URL||'').trim().replace(/\/$/,'');
  if(env)return env;
  const proto=String(req.headers['x-forwarded-proto']||req.protocol||'https').split(',')[0].trim();
  const host=String(req.headers['x-forwarded-host']||req.headers.host||'panel.atakhome.com.tr').split(',')[0].trim();
  return `${proto}://${host}`;
}

/** Giriş kodu (e-posta OTP) + tarayıcı tanıma (varsayılan 6 saat) */
function mfaEnabled(){
  // Varsayılan KAPALI — SMTP/mail kurulana kadar giriş kodu istenmez.
  // Açmak için .env: ATAK_MFA_ENABLED=1
  return String(process.env.ATAK_MFA_ENABLED ?? '0').trim() === '1';
}
function mfaTrustMs(){
  const h=Number(process.env.ATAK_MFA_TRUST_HOURS || 6);
  return Math.max(1, Number.isFinite(h)?h:6) * 60 * 60 * 1000;
}
const MFA_COOKIE='atak_trusted';
const MFA_CODE_TTL_MS=10*60*1000;
const mfaChallenges=new Map();
function mfaSecret(){ return String(process.env.SESSION_SECRET||'CHANGE-ME-SET-IN-ENV'); }
function parseCookies(req){
  const out={};
  for(const part of String(req.headers.cookie||'').split(';')){
    const i=part.indexOf('=');
    if(i<1)continue;
    const k=part.slice(0,i).trim();
    let v=part.slice(i+1).trim();
    try{v=decodeURIComponent(v)}catch(_){}
    out[k]=v;
  }
  return out;
}
function safeEqualStr(a,b){
  const ba=Buffer.from(String(a||''));
  const bb=Buffer.from(String(b||''));
  if(ba.length!==bb.length)return false;
  return crypto.timingSafeEqual(ba,bb);
}
function maskEmail(email=''){
  const s=String(email||'').trim();
  const at=s.indexOf('@');
  if(at<1)return '***';
  const u=s.slice(0,at),d=s.slice(at+1);
  const show=u.length<=2?u.slice(0,1):u.slice(0,2);
  return `${show}***@${d}`;
}
function resolveLoginEmail(s,username,isOwnerLogin){
  const envMail=String(process.env.ATAK_OWNER_EMAIL||'').trim();
  if(envMail && (isOwnerLogin || isOwnerUsername(username)))return envMail;
  const user=(s.users||[]).find(x=>String(x.username||'').toLocaleLowerCase('tr-TR')===String(username||'').toLocaleLowerCase('tr-TR'));
  if(user && String(user.email||'').trim())return String(user.email).trim();
  if(isOwnerLogin){
    if(envMail)return envMail;
    const cfg=smtpConfig(s);
    return String(cfg.from||cfg.user||'').trim();
  }
  return '';
}
function isTrustedDevice(req,username,portal){
  const raw=parseCookies(req)[MFA_COOKIE]||'';
  const dot=raw.lastIndexOf('.');
  if(dot<1)return false;
  const payload=raw.slice(0,dot),sig=raw.slice(dot+1);
  const expect=crypto.createHmac('sha256',mfaSecret()).update(payload).digest('base64url');
  if(!safeEqualStr(sig,expect))return false;
  let data;
  try{data=JSON.parse(Buffer.from(payload,'base64url').toString('utf8'))}catch(_){return false}
  if(!data||data.p!==portal)return false;
  if(String(data.u||'').toLocaleLowerCase('tr-TR')!==String(username||'').toLocaleLowerCase('tr-TR'))return false;
  if(!Number(data.e)||Number(data.e)<Date.now())return false;
  return true;
}
function setTrustedDeviceCookie(res,username,portal){
  const exp=Date.now()+mfaTrustMs();
  const payload=Buffer.from(JSON.stringify({u:String(username||'').toLocaleLowerCase('tr-TR'),p:portal,e:exp}),'utf8').toString('base64url');
  const sig=crypto.createHmac('sha256',mfaSecret()).update(payload).digest('base64url');
  const value=encodeURIComponent(`${payload}.${sig}`);
  const maxAge=Math.max(60,Math.floor((exp-Date.now())/1000));
  const secure=process.env.NODE_ENV==='production'?'; Secure':'';
  res.append('Set-Cookie',`${MFA_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}
function purgeMfaChallenges(){
  const now=Date.now();
  for(const [id,row] of mfaChallenges){
    if(!row||Number(row.expiresAt)<now)mfaChallenges.delete(id);
  }
}
function applyMfaSession(req,data){
  if(data.type==='admin-owner'){
    req.session.admin=true;req.session.systemOwner=true;delete req.session.user;delete req.session.staffUser;
    return currentSessionUser(req);
  }
  if(data.type==='admin-user'){
    req.session.admin=true;
    req.session.systemOwner=!!data.systemOwner;
    req.session.user=data.user;
    delete req.session.staffUser;
    return data.user;
  }
  if(data.type==='staff-owner'){
    req.session.staffUser=data.user;
    req.session.admin=true;req.session.systemOwner=true;delete req.session.user;
    return data.user;
  }
  if(data.type==='staff-user'){
    delete req.session.admin;delete req.session.systemOwner;delete req.session.user;
    req.session.staffUser=data.user;
    return data.user;
  }
  throw new Error('Oturum tipi geçersiz');
}
async function issueMfaOrFinish(req,res,{portal,username,email,sessionData}){
  const finish=()=>{
    const user=applyMfaSession(req,sessionData);
    return res.json({ok:true,user,ownerOnly:ownerOnlyEnabled(),mfaRequired:false,trusted:isTrustedDevice(req,username,portal)});
  };
  // Varsayılan kapalı (ATAK_MFA_ENABLED=1 + SMTP ile açılır)
  if(!mfaEnabled())return finish();
  if(isTrustedDevice(req,username,portal))return finish();
  const s=readStore();
  if(!smtpConfig(s).enabled){
    console.warn('[MFA] SMTP kapalı — kod atlandı:', username);
    return finish();
  }
  const to=String(email||'').trim();
  if(!to.includes('@')){
    console.warn('[MFA] E-posta yok — kod atlandı:', username);
    return finish();
  }
  purgeMfaChallenges();
  const code=String(100000+crypto.randomInt(900000));
  const id=crypto.randomBytes(18).toString('hex');
  const codeHash=crypto.createHash('sha256').update(`${code}:${mfaSecret()}`).digest('hex');
  const hours=Math.round(mfaTrustMs()/3600000);
  mfaChallenges.set(id,{
    id,portal,username:String(username||'').toLocaleLowerCase('tr-TR'),
    email:to,codeHash,expiresAt:Date.now()+MFA_CODE_TTL_MS,attempts:0,sessionData
  });
  try{
    await sendAppMail(s,{
      to,
      subject:`ATAK giriş kodu · ${code}`,
      text:`Giriş kodunuz: ${code}\n\n10 dakika geçerli. Bu tarayıcı ${hours} saat boyunca tanınır; sonra tekrar kod istenir.\nTalebi siz yapmadıysanız yok sayın.\n`,
      html:`<p style="font-family:Arial,sans-serif">ATAK giriş kodunuz:</p>
        <p style="font-size:28px;letter-spacing:6px;font-weight:800;font-family:monospace">${code}</p>
        <p style="color:#666;font-size:13px">10 dakika geçerli. Bu tarayıcı <b>${hours} saat</b> tanınır; süre dolunca yeniden kod istenir.</p>`
    });
  }catch(e){
    mfaChallenges.delete(id);
    return res.status(400).json({error:e.message||'Giriş kodu maili gönderilemedi'});
  }
  return res.json({
    ok:true,mfaRequired:true,challengeId:id,
    emailHint:maskEmail(to),trustHours:hours,
    message:`Kod ${maskEmail(to)} adresine gönderildi. Bu tarayıcı ${hours} saat hatırlanır.`
  });
}
function verifyMfaChallenge(req,res,{portal,challengeId,code}){
  purgeMfaChallenges();
  const failKey=`mfa:${clientIp(req)}:${portal}`;
  if(loginRateLimited(failKey))return res.status(429).json({error:'Çok fazla deneme. 15 dk sonra tekrar deneyin.'});
  const id=String(challengeId||'').trim();
  const rawCode=String(code||'').trim().replace(/\s/g,'');
  const row=mfaChallenges.get(id);
  if(!row||row.portal!==portal){
    return res.status(400).json({error:'Kod oturumu bulunamadı. Şifreyle tekrar giriş yapın.'});
  }
  if(Number(row.expiresAt)<Date.now()){
    mfaChallenges.delete(id);
    return res.status(400).json({error:'Kodun süresi doldu. Şifreyle tekrar giriş yapın.'});
  }
  row.attempts=(row.attempts||0)+1;
  if(row.attempts>8){
    mfaChallenges.delete(id);
    return res.status(429).json({error:'Çok fazla hatalı kod. Tekrar giriş yapın.'});
  }
  const expect=crypto.createHash('sha256').update(`${rawCode}:${mfaSecret()}`).digest('hex');
  if(!safeEqualStr(expect,row.codeHash)){
    return res.status(401).json({error:'Kod yanlış'});
  }
  mfaChallenges.delete(id);
  clearLoginFails(failKey);
  const user=applyMfaSession(req,row.sessionData);
  setTrustedDeviceCookie(res,row.username,portal);
  return res.json({ok:true,user,ownerOnly:ownerOnlyEnabled(),mfaRequired:false,trusted:true,trustHours:Math.round(mfaTrustMs()/3600000)});
}

function staffSession(req){return req.session?.staffUser||null}
function cleanMoney(v){return Math.max(0,Math.round(normalizeNumber(v)*100)/100)}
function publicStaff(x,store){
  const branch=(store.stores||[]).find(s=>s.id===x.storeId);
  return{id:x.id,name:x.name,username:x.username,role:x.role||'staff',storeId:x.storeId,storeName:branch?.name||'Mağaza',active:x.active!==false,salaryMonthly:Math.round(Number(x.salaryMonthly||0)*100)/100,hireDate:salaryProrate.normalizeHireDate(x.hireDate)};
}
function todayISO(){return new Date().toISOString().slice(0,10)}
/** Satışı yapan personelden mağazayı bul — ciro artık elle girilmiyor, satıştan türetiliyor */
function resolveSaleStore(s,tx){
  const people=peopleForPayroll(s);
  const byId=String(tx.salespersonId||'')||String(tx.createdById||'');
  let member=byId?people.find(x=>String(x.id)===byId):null;
  if(!member)member=people.find(x=>txBelongsToActor(tx,x));
  if(!member){
    const staffList=s.staff||[];
    member=byId?staffList.find(x=>String(x.id)===byId):null;
    if(!member)member=staffList.find(x=>txBelongsToActor(tx,x));
  }
  if(member){
    const branch=(s.stores||[]).find(v=>String(v.id)===String(member.storeId));
    return{storeId:member.storeId||'',storeName:branch?.name||'Mağaza atanmamış',staffId:member.id,staffName:member.name};
  }
  return{
    storeId:'',
    storeName:'Mağaza atanmamış',
    staffId:String(tx.salespersonId||tx.createdById||''),
    staffName:String(tx.salespersonName||tx.createdBy||'Bilinmiyor')
  };
}
/** Gün + mağaza + personel bazında otomatik ciro satırları (POS satışlarından) */
function buildAutoTurnovers(s,{days=30}={}){
  const round=n=>Math.round(Number(n||0)*100)/100;
  const today=todayISO();
  const from=new Date(`${today}T12:00:00`);
  from.setDate(from.getDate()-(Math.max(1,days)-1));
  const fromKey=from.toISOString().slice(0,10);
  const map=new Map();
  for(const t of (s.financeTransactions||[])){
    if(t.kind!=='sale'||t.cancelled)continue;
    if(rapidSalesCatalog.isOpenRapidSale(t))continue;
    const date=txDateKey(t);
    if(!date||date<fromKey||date>today)continue;
    const who=resolveSaleStore(s,t);
    const key=`${date}::${who.storeId}::${who.staffId||who.staffName}`;
    if(!map.has(key)){
      map.set(key,{
        id:key,date,storeId:who.storeId,storeName:who.storeName,
        staffId:who.staffId,staffName:who.staffName,
        grossAmount:0,returnAmount:0,netAmount:0,orderCount:0,
        beko:0,istikbal:0,other:0,source:'auto'
      });
    }
    const row=map.get(key);
    const amount=saleAmount(t);
    const gross=Number(t.grossTotal!=null&&t.grossTotal!==''?t.grossTotal:amount)||0;
    row.grossAmount+=gross;
    row.netAmount+=amount;
    row.orderCount+=1;
    row[dealerBrandKey(t)]+=amount;
  }
  return [...map.values()].map(r=>({
    ...r,
    grossAmount:round(r.grossAmount),
    netAmount:round(r.netAmount),
    beko:round(r.beko),istikbal:round(r.istikbal),other:round(r.other)
  })).sort((a,b)=>String(b.date).localeCompare(String(a.date))||String(a.storeName).localeCompare(String(b.storeName),'tr'));
}
function foundationSummary(s,date=todayISO()){
  const round=n=>Math.round(Number(n||0)*100)/100;
  let total=0,count=0,beko=0,istikbal=0;
  const soldStores=new Set();
  for(const t of (s.financeTransactions||[])){
    if(t.kind!=='sale'||t.cancelled)continue;
    if(rapidSalesCatalog.isOpenRapidSale(t))continue;
    if(txDateKey(t)!==date)continue;
    const amount=saleAmount(t);
    total+=amount;count+=1;
    const b=dealerBrandKey(t);
    if(b==='beko')beko+=amount;else if(b==='istikbal')istikbal+=amount;
    const who=resolveSaleStore(s,t);
    if(who.storeId)soldStores.add(who.storeId);
  }
  const activeStores=s.stores.filter(x=>x.active!==false);
  return{
    date,
    totalTurnover:round(total),
    saleCount:count,
    entryCount:count,
    beko:round(beko),
    istikbal:round(istikbal),
    storeCount:activeStores.length,
    completedStores:soldStores.size,
    source:'auto',
    missingStores:activeStores.filter(x=>!soldStores.has(x.id)).map(x=>({id:x.id,name:x.name}))
  };
}


function stockKey(productCode,warehouseId){return`${String(productCode).trim().toLocaleUpperCase('tr-TR')}::${warehouseId}`}
function findStockRow(s,productCode,warehouseId){
  const code=String(productCode||'').trim().toLocaleUpperCase('tr-TR');
  const wh=String(warehouseId||'');
  const key=stockKey(code,wh);
  let row=(s.productStocks||[]).find(x=>x.key===key);
  if(row)return row;
  // Eski kayıtlar "KOD|depo" veya küçük harf key kullanmış olabilir
  row=(s.productStocks||[]).find(x=>
    String(x.productCode||'').trim().toLocaleUpperCase('tr-TR')===code &&
    String(x.warehouseId||'')===wh
  )||null;
  if(row)row.key=key;
  return row;
}
function currentStock(s,productCode,warehouseId){
  return findStockRow(s,productCode,warehouseId);
}
function setStock(s,productCode,warehouseId,quantity){
  const code=String(productCode||'').trim().toLocaleUpperCase('tr-TR');
  const key=stockKey(code,warehouseId),now=new Date().toISOString();
  let row=findStockRow(s,code,warehouseId);
  if(row){row.key=key;row.productCode=code;row.quantity=Math.max(0,Math.round(Number(quantity)||0));row.updatedAt=now}
  else{row={id:crypto.randomUUID(),key,productCode:code,warehouseId,quantity:Math.max(0,Math.round(Number(quantity)||0)),reserved:0,createdAt:now,updatedAt:now};s.productStocks.push(row)}
  return row;
}
function ensureStockRow(s,productCode,warehouseId){
  return currentStock(s,productCode,warehouseId)||setStock(s,productCode,warehouseId,0);
}
function availableStockQty(s,productCode,warehouseId){
  const row=currentStock(s,productCode,warehouseId);
  return Math.max(0,Number(row?.quantity||0)-Number(row?.reserved||0));
}
function adjustReserved(s,{productCode,warehouseId,quantity,type='reserve',reference='',note='',user='Admin'}){
  const code=String(productCode||'').trim().toLocaleUpperCase('tr-TR');
  const delta=Math.round(Number(quantity)||0);
  if(!delta)return null;
  const row=ensureStockRow(s,code,warehouseId);
  const beforeReserved=Number(row.reserved||0);
  const afterReserved=Math.max(0,beforeReserved+delta);
  if(delta>0){
    const available=Number(row.quantity||0)-beforeReserved;
    if(available<delta)throw new Error(`${code} için seçilen depoda yalnızca ${Math.max(0,available)} adet satılabilir stok var`);
  }
  row.reserved=afterReserved;
  row.updatedAt=new Date().toISOString();
  const movement={
    id:crypto.randomUUID(),productCode:code,warehouseId,type,quantity:0,
    before:Number(row.quantity||0),after:Number(row.quantity||0),
    reservedBefore:beforeReserved,reservedAfter:afterReserved,reservedDelta:delta,
    reference:String(reference||''),note:String(note||''),user,createdAt:new Date().toISOString()
  };
  s.stockMovements.unshift(movement);
  return{stock:row,movement};
}
function consumeReservedToSale(s,{productCode,warehouseId,quantity,reference='',note='',user='Admin'}){
  const qty=Math.max(0,Math.round(Number(quantity)||0));
  if(!qty)return null;
  const row=ensureStockRow(s,productCode,warehouseId);
  const reserved=Number(row.reserved||0);
  const release=Math.min(reserved,qty);
  if(release>0){
    adjustReserved(s,{productCode,warehouseId,quantity:-release,type:'reserve_consume',reference,note:note||'Rezerv teslimatta düşüldü',user});
  }
  return addStockMovement(s,{productCode,warehouseId,type:'sale',quantity:-qty,reference,note,user});
}
function addStockMovement(s,{productCode,warehouseId,type,quantity,reference='',note='',user='Admin'}){
  const code=String(productCode||'').trim().toLocaleUpperCase('tr-TR');
  const current=currentStock(s,code,warehouseId);
  const before=Number(current?.quantity||0);
  const delta=Math.round(Number(quantity)||0);
  const after=Math.max(0,before+delta);
  const stock=setStock(s,code,warehouseId,after);
  const movement={id:crypto.randomUUID(),productCode:code,warehouseId,type,quantity:delta,before,after,reference:String(reference||''),note:String(note||''),user,createdAt:new Date().toISOString()};
  s.stockMovements.unshift(movement);
  return{stock,movement};
}
function decreaseStockInStore(s,{productCode,warehouseId,quantity,note='',user='Admin',reference='Stok düşüm'}){
  const code=String(productCode||'').trim();
  const wh=String(warehouseId||'').trim();
  if(!code||!wh)throw new Error('Ürün ve depo zorunludur');
  const row=currentStock(s,code,wh);
  const plan=stockDecrease.plannedDecrease(row?.quantity||0,row?.reserved||0,quantity);
  if(!plan.ok)throw new Error(plan.error);
  return addStockMovement(s,{
    productCode:code,warehouseId:wh,type:'adjustment',quantity:plan.delta,
    reference,note:note||'Tek kalem stok düşümü',user
  });
}


function accountBalance(s,accountId){
  const account=s.financeAccounts.find(x=>x.id===accountId);
  const opening=Number(account?.openingBalance||0);
  const movement=s.financeTransactions.reduce((sum,t)=>{
    if(t.accountId===accountId)sum+=Number(t.amount||0);
    if(t.counterAccountId===accountId)sum-=Number(t.amount||0);
    return sum;
  },0);
  return Math.round((opening+movement)*100)/100;
}
function customerBalanceMap(s){
  const txs=s.financeTransactions||[];
  if(s.__balMap&&s.__balMap.n===txs.length)return s.__balMap.map;
  const map=new Map();
  for(const t of txs){
    const id=String(t.customerId||'');
    if(!id)continue;
    map.set(id,(map.get(id)||0)+Number(t.customerDelta||0));
  }
  for(const [k,v] of map)map.set(k,Math.round(v*100)/100);
  s.__balMap={n:txs.length,map};
  return map;
}
function customerBalance(s,customerId){
  return customerBalanceMap(s).get(String(customerId))||0;
}
function financeSnapshot(s){
  const accounts=s.financeAccounts.filter(x=>x.active!==false).map(x=>({...x,balance:accountBalance(s,x.id)}));
  const cash=accounts.filter(x=>x.type==='cash').reduce((a,x)=>a+x.balance,0);
  const bank=accounts.filter(x=>x.type==='bank').reduce((a,x)=>a+x.balance,0);
  const receivable=s.customers.filter(x=>x.active!==false).reduce((a,x)=>a+Math.max(0,customerBalance(s,x.id)),0);
  const today=todayISO();
  const todayIncome=s.financeTransactions.filter(x=>x.date===today&&x.amount>0&&x.kind!=='transfer').reduce((a,x)=>a+Number(x.amount||0),0);
  const todayExpense=s.financeTransactions.filter(x=>x.date===today&&x.amount<0).reduce((a,x)=>a+Math.abs(Number(x.amount||0)),0);
  return{cash,bank,total:cash+bank,receivable,todayIncome,todayExpense,accounts};
}
function financeTx(s,data){
  const row={id:crypto.randomUUID(),date:String(data.date||todayISO()).slice(0,10),kind:String(data.kind||'income'),
    accountId:String(data.accountId||''),counterAccountId:String(data.counterAccountId||''),customerId:String(data.customerId||''),
    amount:Math.round(Number(data.amount||0)*100)/100,customerDelta:Math.round(Number(data.customerDelta||0)*100)/100,
    category:String(data.category||''),description:String(data.description||''),reference:String(data.reference||''),
    createdBy:String(data.createdBy||'Admin'),createdById:String(data.createdById||''),createdAt:new Date().toISOString()};
  s.financeTransactions.unshift(row); return row;
}

app.set('trust proxy',1); app.use(helmet({contentSecurityPolicy:false})); app.use(compression()); app.use(express.json({limit:'8mb'})); app.use(express.urlencoded({extended:true}));
app.use((req,res,next)=>{
  if(!/^\/web-api\/rapid360-bridge\//.test(req.path)) return next();
  const allow=rapidSalesBridge.corsOrigin(req.headers.origin);
  if(allow){
    res.setHeader('Access-Control-Allow-Origin',allow);
    res.setHeader('Vary','Origin');
    res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers','Content-Type');
  }
  if(req.method==='OPTIONS') return res.status(204).end();
  next();
});
app.use(session({
  name:'atakhome.sid',
  secret:process.env.SESSION_SECRET||'CHANGE-ME-SET-IN-ENV',
  resave:false,
  saveUninitialized:false,
  cookie:{httpOnly:true,sameSite:'lax',secure:process.env.NODE_ENV==='production',maxAge:12*60*60*1000}
}));
app.use((req,res,next)=>{
  if(req.path==='/health'||atakGetE.PUBLIC_PATHS.includes(req.path))return next();
  if(!ipAllowed(req)){
    const wantsHtml=String(req.headers.accept||'').includes('text/html');
    if(wantsHtml)return res.status(403).type('html').send('<!doctype html><meta charset="utf-8"><title>Erişim Engeli</title><body style="font-family:Arial;padding:40px"><h1>Erişim engellendi</h1><p>Bu panel yalnızca yetkili IP üzerinden açılır.</p></body>');
    return res.status(403).json({error:'IP erişimi engellendi'});
  }
  next();
});
function requireAdmin(req,res,next){
  if(req.session?.admin!==true)return res.status(401).json({error:'Oturum gerekli'});
  if(denyIfOwnerLocked(req,res))return;
  next();
}
function requireStaff(req,res,next){
  if(!staffSession(req))return res.status(401).json({error:'Personel oturumu gerekli'});
  if(denyIfOwnerLocked(req,res))return;
  next();
}
app.use('/assets',express.static(path.join(ROOT,'public','assets'),{
  maxAge:0,etag:true,lastModified:true,fallthrough:true,
  setHeaders(res,filePath){
    if(/\.(js|css|html)$/i.test(filePath)){
      res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma','no-cache');
    }
  }
}));
app.use('/web-admin-assets',express.static(path.join(ROOT,'public','assets'),{
  maxAge:0,etag:true,lastModified:true,fallthrough:true,
  setHeaders(res,filePath){
    if(/\.(js|css|html)$/i.test(filePath)){
      res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma','no-cache');
    }
  }
}));
app.use('/docs',express.static(path.join(ROOT,'public','docs'),{maxAge:'1h',fallthrough:true}));
app.use('/uploads',express.static(path.join(ROOT,'public','uploads'),{
  maxAge:'1h',etag:true,lastModified:true,fallthrough:true,
  setHeaders(res,filePath){
    if(/\.(mp4|webm|mov)$/i.test(filePath)){
      res.setHeader('Cache-Control','public, max-age=3600');
      res.setHeader('Accept-Ranges','bytes');
    }
  }
}));
app.get('/health',(req,res)=>{
  let productCount=-1,brandCount=-1,categoryCount=-1,customerCount=-1;
  try{
    const s=readStore();
    productCount=(s.products||[]).length;
    brandCount=(s.brands||[]).length;
    categoryCount=(s.categories||[]).length;
    customerCount=(s.customers||[]).length;
  }catch(_){}
  res.json({
    ok:true,
    service:'atakhome-erp-v2',
    version:'6.3.280-fiyat-tazelik',
    build:'fix-v283',
    ownerOnly:ownerOnlyEnabled(),
    storeOk:storeFileSize(STORE_PATH)>=200,
    productCount,
    brandCount,
    categoryCount,
    customerCount,
    backup:autoBackup.status(),
    mfa:mfaEnabled(),
    mfaTrustHours:Math.round(mfaTrustMs()/3600000),
    company:ATAK_COMPANY.legalName,
    time:new Date().toISOString()
  });
});
function handleAtakGetEInvoices(req,res){
  const ip=clientIp(req);
  const failKey=`dms:${ip}`;
  if(loginBlocked(failKey)){
    const fail=atakGetE.failBody('Unauthorized',429);
    return res.status(429).json(fail.body);
  }
  if(dmsTooMany(ip)){
    const fail=atakGetE.failBody('Unauthorized',429);
    return res.status(429).json(fail.body);
  }
  try{
    const s=readStore();
    const cfg=atakGetE.ensureConfig((s.invoiceIntegration||{}).atakDms,(s.invoiceIntegration||{}).rapid360).cfg;
    const ipGate=atakGetE.ipAllowedForDms(cfg,ip);
    if(!ipGate.ok){
      loginRateLimited(failKey);
      const fail=atakGetE.failBody('Unauthorized',403);
      return res.status(403).json(fail.body);
    }
    const auth=atakGetE.authenticate(cfg,req.query||{});
    if(!auth.ok){
      loginRateLimited(failKey);
      const fail=atakGetE.failBody('Unauthorized',auth.status);
      return res.status(fail.status).json(fail.body);
    }
    clearLoginFails(failKey);
    return res.json(atakGetE.buildResponse(s,auth.cfg,req.query||{}));
  }catch(e){
    const fail=atakGetE.failBody('Unauthorized',500);
    return res.status(fail.status).json(fail.body);
  }
}
app.get(atakGetE.PATH,handleAtakGetEInvoices);
app.get(atakGetE.PATH_ALIAS,handleAtakGetEInvoices);
function publicProduct(p){
  const sale=calculateSalePrice(p);
  return {
    id:p.id,code:p.code,name:p.name,brand:p.brand,category:p.category,
    image:p.image||'',images:Array.isArray(p.images)?p.images.slice(0,8):[],
    description:String(p.description||'').slice(0,800),
    salePrice:sale,cashPrice:p.cashPrice||sale,cardPrice:p.cardPrice||sale,
    listPrice:p.listPrice||p.oldPrice||0,oldPrice:p.oldPrice||0,
    stock:p.stock,featured:!!p.featured,tags:p.tags||[],campaignId:p.campaignId||''
  };
}
app.get('/web-api/public',(req,res)=>{ const s=readStore(); res.json({settings:{
  siteName:s.settings.siteName,tagline:s.settings.tagline,whatsapp:s.settings.whatsapp,
  phone:s.settings.phone,email:s.settings.email,address:s.settings.address
},categories:s.categories.filter(c=>c.active).sort((a,b)=>a.sort-b.sort),products:s.products.filter(p=>p.active).map(publicProduct),campaigns:s.campaigns.filter(isCampaignLive).sort((a,b)=>a.sort-b.sort),banners:s.banners.filter(b=>b.active).sort((a,b)=>a.sort-b.sort)}); });
// Marka kataloğu (İstikbal / Beko) — vitrin sitesi başka alan adından okuduğu için CORS'a açık
app.use('/web-api/public/catalog',(req,res,next)=>{
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Access-Control-Allow-Methods','GET,OPTIONS');
  // Fiyat her gün değiştiği için kısa önbellek: yaşlanan fiyat uzun süre takılı kalmasın
  res.setHeader('Cache-Control','public, max-age=120');
  if(req.method==='OPTIONS')return res.sendStatus(204);
  next();
});
app.get('/web-api/public/catalog',(req,res)=>{
  try{
    res.json({ok:true,...catalogSync.listCatalog({
      source:String(req.query.source||''),category:String(req.query.cat||''),q:String(req.query.q||''),
      page:req.query.page,per:req.query.per,onlyPriced:String(req.query.priced||'')==='1'
    })});
  }catch(e){res.status(500).json({ok:false,error:e.message})}
});
app.get('/web-api/public/catalog/summary',(req,res)=>{
  try{res.json({ok:true,sources:catalogSync.catalogSummary()})}
  catch(e){res.status(500).json({ok:false,error:e.message})}
});
app.get('/web-api/admin/catalog-sync/status',requireAdmin,(req,res)=>{
  const s=readStore();
  const sources=catalogSync.catalogSummary();
  const warnings=sources
    .filter(x=>x.count>0&&(x.lastError||x.priceStale))
    .map(x=>`${x.label}: ${x.lastError||`fiyatlar ${x.priceTtlHours} saatten eski — vitrinde gizlendi`}`);
  res.json({ok:true,state:s.catalogSyncState||{running:false},sources,warnings,runs:catalogSync.readState()});
});
app.post('/web-api/admin/catalog-sync/start',requireAdmin,(req,res)=>{
  const s=readStore();
  if(s.catalogSyncState?.running)return res.status(409).json({error:'Katalog senkronizasyonu zaten çalışıyor'});
  const source=String(req.body?.source||'istikbal');
  if(!catalogSync.SOURCES[source])return res.status(400).json({error:'Geçersiz kaynak'});
  const opts={
    limit:Number(req.body?.limit||300),
    delayMs:Number(req.body?.delayMs||0)||undefined,
    maxSitemaps:Number(req.body?.maxSitemaps||0)||undefined,
    rotate:req.body?.rotate===true,
    detail:req.body?.detail!==false
  };
  s.catalogSyncState={running:true,source,startedAt:new Date().toISOString(),log:[]};
  writeStore(s);
  res.status(202).json({ok:true,message:`${catalogSync.SOURCES[source].label} kataloğu güncelleniyor`});
  setImmediate(async()=>{
    const lines=[];
    const log=m=>{lines.push(`${new Date().toISOString()} ${m}`);console.log('[KATALOG]',source,m)};
    try{
      const stats=await catalogSync.syncSource(source,{...opts,log});
      const cur=readStore();
      cur.catalogSyncState={running:false,source,finishedAt:new Date().toISOString(),stats,log:lines.slice(-40)};
      writeStore(cur);
    }catch(e){
      console.error('[KATALOG HATA]',e);
      const cur=readStore();
      cur.catalogSyncState={running:false,source,finishedAt:new Date().toISOString(),error:e.message,log:lines.slice(-40)};
      writeStore(cur);
    }
  });
});

app.post('/web-api/admin/site-settings',requireAdmin,(req,res)=>{
  const s=readStore(),x=req.body||{};
  s.settings=s.settings||{};
  if(x.siteName!=null)s.settings.siteName=String(x.siteName).trim()||s.settings.siteName;
  if(x.tagline!=null)s.settings.tagline=String(x.tagline).trim();
  if(x.phone!=null)s.settings.phone=String(x.phone).replace(/\s/g,'');
  if(x.whatsapp!=null)s.settings.whatsapp=String(x.whatsapp).replace(/\D/g,'');
  if(x.email!=null)s.settings.email=String(x.email).trim();
  if(x.address!=null)s.settings.address=String(x.address).trim();
  audit(s,'Web sitesi ayarları güncellendi','Web Sitesi');
  writeStore(s);
  res.json({ok:true,settings:s.settings});
});
app.post('/web-api/login',async(req,res)=>{
  try{
    const username=String(req.body.username||'').trim().toLocaleLowerCase('tr-TR'),password=String(req.body.password||'');
    const failKey=`admin:${clientIp(req)}:${username||'admin'}`;
    if(loginRateLimited(failKey))return res.status(429).json({error:'Çok fazla deneme. 15 dk sonra tekrar deneyin.'});
    const s=readStore();
    if((!username||username==='admin')&&password===adminPassword()){
      clearLoginFails(failKey);
      const email=resolveLoginEmail(s,'admin',true);
      return await issueMfaOrFinish(req,res,{
        portal:'admin',username:'admin',email,
        sessionData:{type:'admin-owner'}
      });
    }
    const user=(s.users||[]).find(x=>x.active!==false&&String(x.username||'').toLocaleLowerCase('tr-TR')===username);
    if(!user||!verifyPassword(password,user.passwordHash))return res.status(401).json({error:'Kullanıcı adı veya şifre yanlış'});
    if(ownerOnlyEnabled() && !isOwnerUsername(user.username) && String(user.role||'').toLowerCase()!=='owner'){
      return res.status(403).json({error:ownerLockMessage(),ownerOnly:true});
    }
    clearLoginFails(failKey);
    const preset=ROLE_PRESETS[user.role]||ROLE_PRESETS.viewer;
    const sessionUser={...publicUser(user,s),permissions:user.permissions?.length?user.permissions:preset.permissions};
    return await issueMfaOrFinish(req,res,{
      portal:'admin',username:user.username,email:resolveLoginEmail(s,user.username,isOwnerUsername(user.username)||String(user.role||'').toLowerCase()==='owner'),
      sessionData:{type:'admin-user',systemOwner:String(user.role||'').toLowerCase()==='owner',user:sessionUser}
    });
  }catch(e){res.status(500).json({error:e.message||'Giriş başarısız'})}
});
app.post('/web-api/login/verify-mfa',(req,res)=>{
  try{
    verifyMfaChallenge(req,res,{portal:'admin',challengeId:req.body?.challengeId,code:req.body?.code});
  }catch(e){res.status(500).json({error:e.message||'Kod doğrulanamadı'})}
});
app.post('/web-api/logout',(req,res)=>req.session.destroy(()=>res.json({ok:true})));
app.get('/web-api/me',(req,res)=>{
  const authed=req.session?.admin===true;
  if(authed && ownerOnlyEnabled() && !isOwnerActor(req)){
    delete req.session.admin; delete req.session.systemOwner; delete req.session.user;
    return res.json({authenticated:false,user:null,ownerOnly:true});
  }
  res.json({authenticated:authed,user:currentSessionUser(req),ownerOnly:ownerOnlyEnabled()});
});
function publicAdminStore(s){
  return {
    ...s,
    customers:[],
    customerCount:(s.customers||[]).filter(c=>c.active!==false&&!c.deletedAt).length,
    financeTransactions:[],
    promissoryNotes:[],
    customerComms:[],
    smsLogs:[],
    invoiceQueue:[],
    auditLogs:(s.auditLogs||[]).slice(0,20),
    staff:(s.staff||[]).map(x=>publicStaff(x,s)),
    users:[],
    stores:s.stores||[],
    security:{ownerOnly:ownerOnlyEnabled(),ownerUsernames:ownerUsernames()}
  };
}
app.get('/web-api/admin/store',requireAdmin,(req,res)=>{
  const s=readStore();
  if(promoteStaffToUsers(s)>0)writeStore(s);
  const out=publicAdminStore(s);
  out.users=hasPermission(req,'users_manage')?(s.users||[]).map(u=>publicUser(u,s)):[];
  res.json(out);
});



app.get('/web-api/admin/roles',requireAdmin,(req,res)=>res.json({
  roles:Object.entries(ROLE_PRESETS).map(([id,x])=>({id,name:x.name,permissions:x.permissions})),
  permissions:PERMISSION_CATALOG
}));
app.post('/web-api/admin/user',requirePermission('users_manage'),(req,res)=>{
  const s=readStore(),x=req.body||{},username=String(x.username||'').trim().toLocaleLowerCase('tr-TR'),name=String(x.name||'').trim(),role=ROLE_PRESETS[x.role]?String(x.role):'viewer';
  const email=String(x.email||'').trim().toLocaleLowerCase('tr-TR');
  if(!username||!name)return res.status(400).json({error:'Ad ve kullanıcı adı zorunludur'});
  if(!/^[a-z0-9._-]{3,40}$/.test(username))return res.status(400).json({error:'Kullanıcı adı uygun değil'});
  if(email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return res.status(400).json({error:'E-posta geçersiz'});
  if((s.users||[]).some(u=>u.id!==x.id&&String(u.username).toLocaleLowerCase('tr-TR')===username))return res.status(409).json({error:'Bu kullanıcı adı zaten kullanılıyor'});
  if(email && (s.users||[]).some(u=>u.id!==x.id&&String(u.email||'').toLocaleLowerCase('tr-TR')===email))return res.status(409).json({error:'Bu e-posta başka kullanıcıda kayıtlı'});
  let user=(s.users||[]).find(u=>String(u.id)===String(x.id));const now=new Date().toISOString();
  const permissions=sanitizePermissions(x.permissions,role);
  if(user){user.name=name;user.username=username;user.email=email;user.role=role;user.active=x.active!==false;user.permissions=permissions;if(String(x.password||'').trim())user.passwordHash=hashPassword(x.password);user.updatedAt=now}
  else{if(!String(x.password||'').trim())return res.status(400).json({error:'Yeni kullanıcı için şifre zorunludur'});user={id:crypto.randomUUID(),name,username,email,role,permissions,active:x.active!==false,passwordHash:hashPassword(x.password),createdAt:now,updatedAt:now};s.users.push(user)}
  if(x.storeId!=null)user.storeId=String(x.storeId||'');
  if(x.salaryMonthly!=null && x.salaryMonthly!=='')user.salaryMonthly=Math.round(Number(x.salaryMonthly||0)*100)/100;
  if(x.hireDate!=null){
    const hd=salaryProrate.normalizeHireDate(x.hireDate);
    if(String(x.hireDate||'').trim() && !hd)return res.status(400).json({error:'İşe başlama tarihi geçersiz (YYYY-AA-GG)'});
    user.hireDate=hd;
  }
  syncStaffFromUser(s,user);
  audit(s,x.id?'Kullanıcı güncellendi':'Kullanıcı eklendi',username,{role,permissions,email,storeId:user.storeId||''});writeStore(s);res.json({ok:true,user:publicUser(user,s)});
});
app.delete('/web-api/admin/user/:id',requirePermission('users_manage'),(req,res)=>{
  const s=readStore(),id=String(req.params.id||'').trim();
  const idx=(s.users||[]).findIndex(x=>String(x.id)===id);
  if(idx<0)return res.status(404).json({error:'Kullanıcı bulunamadı'});
  const user=s.users[idx];
  const force=req.query.force==='1'||req.body?.force===true;
  if(force){
    s.users.splice(idx,1);
    audit(s,'Kullanıcı silindi',user.username,{role:user.role});
    writeStore(s);
    return res.json({ok:true,deleted:true});
  }
  user.active=false;user.updatedAt=new Date().toISOString();
  audit(s,'Kullanıcı pasife alındı',user.username,{role:user.role});
  writeStore(s);
  res.json({ok:true,softDeleted:true,canForceDelete:true,message:'Kullanıcı pasife alındı. Tekrar Sil ile kalıcı silebilirsiniz.'});
});

app.get('/web-api/admin/staff-emails',requirePermission('users_manage'),(req,res)=>{
  const s=readStore();
  const domain=staffEmail.normalizeDomain(s.settings?.mailDomain||staffEmail.DEFAULT_DOMAIN);
  const users=(s.users||[]).filter(u=>u.active!==false);
  res.json({
    ok:true,
    domain,
    missing:users.filter(u=>!String(u.email||'').trim()).length,
    rows:staffEmail.preview(users,domain)
  });
});
app.post('/web-api/admin/staff-emails',requirePermission('users_manage'),(req,res)=>{
  try{
    const s=readStore(),x=req.body||{};
    const result=staffEmail.applyAssignments(s,{
      domain:x.domain,
      fillMissing:false,
      items:x.items
    });
    audit(s,'Personel e-posta güncellendi',result.domain,{updated:result.updated,fillMissing:false});
    writeStore(s);
    const users=(s.users||[]).filter(u=>u.active!==false);
    res.json({
      ok:true,
      ...result,
      missing:users.filter(u=>!String(u.email||'').trim()).length,
      rows:staffEmail.preview(users,result.domain)
    });
  }catch(e){
    res.status(400).json({error:e.message||'E-posta kaydedilemedi'});
  }
});

app.post('/web-api/admin/staff-send-login',requirePermission('users_manage'),async(req,res)=>{
  const s=readStore();
  if(!smtpConfig(s).enabled){
    return res.status(400).json({error:'E-posta (SMTP) kapalı. Ayarlar → E-posta’dan kaydedin, sonra tekrar deneyin.'});
  }
  const all=req.body?.all===true;
  const id=String(req.body?.userId||'').trim();
  const users=(s.users||[]).filter(u=>u&&u.active!==false&&(all||String(u.id)===id));
  if(!users.length)return res.status(404).json({error:'Kullanıcı bulunamadı'});
  const origin=appMail.panelOrigin(req,process.env);
  const loginUrl=`${origin}/personel`;
  let sent=0,skipped=0;
  const errors=[];
  for(const user of users){
    const email=String(user.email||'').trim();
    if(!email){skipped++;continue}
    const password=generateStaffPassword();
    const name=String(user.name||user.username||'').replace(/[<>&]/g,m=>({'<':'&lt;','>':'&gt;','&':'&amp;'}[m]));
    try{
      await sendAppMail(s,{
        to:email,
        subject:'ATAK · Personel giriş şifresi',
        text:`Merhaba ${user.name||user.username},\n\nPersonel paneli: ${loginUrl}\nKullanıcı adı: ${user.username||''}\nŞifre: ${password}\n\nBu mail kutunuza düştüyse giriş yapabilirsiniz.\n`,
        html:`<p>Merhaba <b>${name}</b>,</p>
          <p>Personel girişi: <a href="${loginUrl}">${loginUrl}</a></p>
          <p>Kullanıcı adı: <b>${String(user.username||'')}</b><br>Şifre: <b>${password}</b></p>
          <p style="color:#666;font-size:12px">Bu şifre yeni üretildi. Eski şifre geçersiz olur.</p>`
      });
      user.passwordHash=hashPassword(password);
      user.updatedAt=new Date().toISOString();
      const st=(s.staff||[]).find(x=>String(x.userId)===String(user.id)||String(x.username||'').toLocaleLowerCase('tr-TR')===String(user.username||'').toLocaleLowerCase('tr-TR'));
      if(st){st.passwordHash=user.passwordHash;st.email=email}
      sent++;
    }catch(e){
      errors.push(`${user.username||user.name}: ${e.message||'mail gitmedi'}`);
    }
  }
  audit(s,'Personel şifre maili',all?'toplu':(users[0]?.username||''),{sent,skipped,errors});
  writeStore(s);
  if(!sent&&errors.length)return res.status(400).json({error:errors[0]});
  const parts=[`${sent} kişiye şifre maili gitti`];
  if(skipped)parts.push(`${skipped} kişide e-posta yok (atlandı)`);
  if(errors.length)parts.push(`hata: ${errors.join('; ')}`);
  res.json({ok:true,sent,skipped,errors,message:parts.join(' · ')});
});

app.get('/web-api/admin/mail-settings',requirePermission('settings_manage'),(req,res)=>{
  const s=readStore(),cfg=smtpConfig(s),raw=s.settings.smtp||{};
  res.json({settings:{
    enabled:cfg.enabled,
    host:raw.host||'smtp.hostinger.com',
    port:Number(raw.port||587)||587,
    secure:raw.secure===true||Number(raw.port||0)===465,
    user:raw.user||'',
    pass:raw.pass?'••••••••':'',
    from:raw.from||'',
    configured:cfg.enabled
  }});
});
app.post('/web-api/admin/mail-settings',requirePermission('settings_manage'),(req,res)=>{
  const s=readStore(),x=req.body||{},cur=s.settings.smtp||{};
  const passIn=String(x.pass||'');
  const keepPass=passIn===''||passIn==='••••••••';
  const user=String(x.user||'').trim();
  const pass=keepPass?String(cur.pass||''):passIn.replace(/\s+/g,'');
  const from=String(x.from||user||'').trim();
  const port=Number(x.port||587)||587;
  const hasCreds=Boolean(user&&pass);
  s.settings.smtp={
    enabled:x.enabled===false?false:(x.enabled===true||hasCreds),
    host:String(x.host||'smtp.hostinger.com').trim()||'smtp.hostinger.com',
    port,
    secure:x.secure===true||port===465,
    user,
    pass,
    from
  };
  audit(s,'SMTP ayarları kaydedildi',s.settings.smtp.user||'-',{enabled:s.settings.smtp.enabled,host:s.settings.smtp.host});
  writeStore(s);
  const cfg=smtpConfig(s);
  res.json({ok:true,configured:cfg.enabled});
});
app.post('/web-api/admin/mail-settings/test',requirePermission('settings_manage'),async(req,res)=>{
  try{
    const s=readStore();
    const to=String(req.body?.to||smtpConfig(s).user||'').trim();
    if(!to)return res.status(400).json({error:'Test için alıcı e-posta girin'});
    await sendAppMail(s,{to,subject:'ATAK · SMTP test',text:'E-posta ayarı çalışıyor. Personel şifre sıfırlama mailleri bu adresten gidecek.'});
    res.json({ok:true,to});
  }catch(e){res.status(400).json({error:e.message||'Mail gönderilemedi'})}
});

app.get('/web-api/admin/sms-settings',requirePermission('settings_manage'),(req,res)=>{
  const s=readStore(),cfg=smsConfig(s),raw=s.settings.sms||{};
  const presets=Object.values(smsProviderPresets()).map(p=>({
    id:p.id,label:p.label,endpoint:p.endpoint,method:p.method,contentType:p.contentType,
    phoneFormat:p.phoneFormat,successRule:p.successRule,fields:p.fields,extra:p.extra,
    bodyTemplate:p.bodyTemplate||'',hint:p.hint||''
  }));
  res.json({
    settings:{
      enabled:raw.enabled===true,
      provider:raw.provider||cfg.provider||'generic',
      endpoint:raw.endpoint||cfg.endpoint||'',
      method:raw.method||cfg.method||'POST',
      contentType:raw.contentType||cfg.contentType||'form',
      username:raw.username||'',
      password:raw.password?'••••••••':'',
      originator:raw.originator||'',
      phoneFormat:raw.phoneFormat||cfg.phoneFormat||'national10',
      successRule:raw.successRule||cfg.successRule||'auto',
      fieldUsername:raw.fieldUsername||cfg.fields.username,
      fieldPassword:raw.fieldPassword||cfg.fields.password,
      fieldOriginator:raw.fieldOriginator||cfg.fields.originator,
      fieldNumbers:raw.fieldNumbers||cfg.fields.numbers,
      fieldMessage:raw.fieldMessage||cfg.fields.message,
      extraJson:raw.extraJson||'',
      bodyTemplate:raw.bodyTemplate||'',
      overdueTemplate:raw.overdueTemplate||cfg.overdueTemplate,
      missedTemplate:raw.missedTemplate||cfg.missedTemplate,
      configured:cfg.enabled,
      providerLabel:cfg.label||''
    },
    presets,
    recent:(s.smsLogs||[]).slice(0,20)
  });
});
app.post('/web-api/admin/sms-settings',requirePermission('settings_manage'),(req,res)=>{
  const s=readStore(),x=req.body||{},cur=s.settings.sms||{};
  const passIn=String(x.password||'');
  const keepPass=passIn===''||passIn==='••••••••';
  const tpl=String(x.overdueTemplate||cur.overdueTemplate||'').trim();
  const missedTpl=String(x.missedTemplate||cur.missedTemplate||'').trim();
  const provider=String(x.provider||cur.provider||'generic').trim().toLowerCase();
  const presets=smsProviderPresets();
  const safeProvider=presets[provider]?provider:'generic';
  let extraJson=String(x.extraJson!=null?x.extraJson:(cur.extraJson||'')).trim();
  if(extraJson){
    try{JSON.parse(extraJson)}catch(_){return res.status(400).json({error:'Ek parametreler geçerli JSON olmalı (ör. {"key":"val"})'})}
  }
  s.settings.sms={
    enabled:x.enabled===true,
    provider:safeProvider,
    endpoint:String(x.endpoint!=null?x.endpoint:(cur.endpoint||'')).trim(),
    method:String(x.method||cur.method||'POST').trim().toUpperCase()==='GET'?'GET':'POST',
    contentType:['form','json','query'].includes(String(x.contentType||cur.contentType||'form').toLowerCase())
      ?String(x.contentType||cur.contentType||'form').toLowerCase():'form',
    username:String(x.username!=null?x.username:(cur.username||'')).trim(),
    password:keepPass?String(cur.password||''):passIn,
    originator:String(x.originator!=null?x.originator:(cur.originator||'')).trim(),
    phoneFormat:['national10','with90','with0'].includes(String(x.phoneFormat||cur.phoneFormat||'national10'))
      ?String(x.phoneFormat||cur.phoneFormat||'national10'):'national10',
    successRule:String(x.successRule||cur.successRule||'auto').trim()||'auto',
    fieldUsername:String(x.fieldUsername||cur.fieldUsername||'').trim(),
    fieldPassword:String(x.fieldPassword||cur.fieldPassword||'').trim(),
    fieldOriginator:String(x.fieldOriginator||cur.fieldOriginator||'').trim(),
    fieldNumbers:String(x.fieldNumbers||cur.fieldNumbers||'').trim(),
    fieldMessage:String(x.fieldMessage||cur.fieldMessage||'').trim(),
    extraJson,
    bodyTemplate:String(x.bodyTemplate!=null?x.bodyTemplate:(cur.bodyTemplate||'')),
    overdueTemplate:tpl||smsDefaultOverdueTemplate(),
    missedTemplate:missedTpl||smsDefaultMissedTemplate()
  };
  audit(s,'SMS ayarları kaydedildi',s.settings.sms.provider||'-',{enabled:s.settings.sms.enabled,originator:s.settings.sms.originator,endpoint:s.settings.sms.endpoint});
  writeStore(s);
  res.json({ok:true,configured:smsConfig(s).enabled,provider:s.settings.sms.provider});
});
app.post('/web-api/admin/sms-settings/test',requirePermission('settings_manage'),async(req,res)=>{
  try{
    const s=readStore();
    const to=String(req.body?.to||'').trim();
    if(!to)return res.status(400).json({error:'Test için cep telefonu girin'});
    const message=String(req.body?.message||'ATAK · SMS test. Sistem baglantisi calisiyor.').trim();
    const r=await sendProviderSms(s,{to,message});
    pushSmsLog(s,{type:'test',customerId:'',customerName:'',phone:r.to,message,ok:true,code:r.code,provider:r.provider,actor:'Yönetici'});
    audit(s,'SMS test gönderildi',r.to,{code:r.code,provider:r.provider});
    writeStore(s);
    res.json({ok:true,to:r.to,code:r.code,provider:r.provider});
  }catch(e){
    try{
      const s=readStore();
      pushSmsLog(s,{type:'test',customerId:'',customerName:'',phone:normalizeTrMobile(req.body?.to)||String(req.body?.to||''),message:String(req.body?.message||''),ok:false,error:e.message||'hata',actor:'Yönetici'});
      writeStore(s);
    }catch(_){}
    res.status(400).json({error:e.message||'SMS gönderilemedi'});
  }
});

app.post('/web-api/admin/customer/:id/sms',requireAdminOrStaffAny('finance_manage','customers_manage','orders_manage'),async(req,res)=>{
  try{
    const s=readStore();
    const customer=(s.customers||[]).find(c=>String(c.id)===String(req.params.id));
    if(!customer)return res.status(404).json({error:'Müşteri bulunamadı'});
    const type=String(req.body?.type||'custom').trim().toLowerCase();
    const phoneOverride=String(req.body?.phone||'').trim();
    const prep=prepareCustomerSms(s,customer,{
      type:type==='overdue'?'overdue':(type==='missed'?'missed':'custom'),
      message:String(req.body?.message||''),
      phone:phoneOverride
    });
    const cfg=smsConfig(s);
    if(!prep.ok)return res.status(400).json({error:prep.error||'SMS hazırlanamadı'});
    const previewOnly=req.body?.preview===true;
    if(previewOnly){
      return res.json({
        ok:true,preview:true,type:prep.type,phone:normalizeTrMobile(prep.phone,cfg.phoneFormat)||prep.phone,message:prep.message,
        overdueAmount:prep.snap.overdueAmount,balance:prep.snap.balance,configured:cfg.enabled
      });
    }
    const r=await sendProviderSms(s,{to:prep.phone,message:prep.message});
    const actor=actorForReq(req);
    const log=pushSmsLog(s,{
      type:prep.type==='overdue'?'overdue':(prep.type==='missed'?'missed':'custom'),
      customerId:customer.id,
      customerName:customer.name||'',
      phone:r.to,
      message:prep.message,
      ok:true,
      code:r.code,
      provider:r.provider,
      actor:actor?.name||actor?.username||'Kullanıcı'
    });
    mirrorSmsToCustomer(s,customer,log,actor);
    audit(s,prep.type==='overdue'?'Gecikme SMS gönderildi':(prep.type==='missed'?'Ulaşılamadı SMS gönderildi':'Özel SMS gönderildi'),customer.name||customer.id,{phone:r.to,code:r.code,provider:r.provider});
    writeStore(s);
    res.json({ok:true,to:r.to,type:prep.type,message:prep.message,code:r.code,provider:r.provider,overdueAmount:prep.snap.overdueAmount,balance:prep.snap.balance});
  }catch(e){
    try{
      const s=readStore();
      const customer=(s.customers||[]).find(c=>String(c.id)===String(req.params.id));
      const actor=actorForReq(req);
      const log=pushSmsLog(s,{
        type:String(req.body?.type||'custom'),
        customerId:req.params.id,
        customerName:customer?.name||'',
        phone:normalizeTrMobile(req.body?.phone||customer?.phone)||String(req.body?.phone||customer?.phone||''),
        message:String(req.body?.message||''),
        ok:false,
        error:e.message||'hata',
        actor:actor?.name||'Kullanıcı'
      });
      if(customer)mirrorSmsToCustomer(s,customer,log,actor);
      writeStore(s);
    }catch(_){}
    res.status(400).json({error:e.message||'SMS gönderilemedi'});
  }
});

function prepareCustomerSms(s,customer,{type='custom',message='',phone=''}={}){
  const cfg=smsConfig(s);
  const snap=customerOverdueSnapshot(s,customer.id);
  const to=String(phone||customer.phone||'').trim();
  let text='';
  if(type==='overdue'){
    if(snap.overdueAmount<=0.009&&Number(snap.balance||0)<=0.009)
      return{ok:false,error:'Geciken senet / cari borç yok',customer,snap,phone:to};
    const geciken=snap.overdueAmount>0.009?snap.overdueAmount:Math.max(0,snap.balance);
    text=renderSmsTemplate(cfg.overdueTemplate,{
      ad:customer.name||'Musteri',
      geciken:moneySms(geciken),
      bakiye:moneySms(Math.max(0,snap.balance)),
      acik:moneySms(snap.openAmount),
      firma:ATAK_COMPANY.shortName||'Atak Pazarlama',
      telefon:String(s.settings?.phone||'0212 223 28 71')
    });
    if(message&&String(message).trim())text=String(message).trim();
  }else if(type==='missed'){
    text=renderSmsTemplate(cfg.missedTemplate,{
      ad:customer.name||'Musteri',
      firma:ATAK_COMPANY.shortName||'Atak Pazarlama',
      telefon:String(s.settings?.phone||'0212 223 28 71')
    });
  }else{
    text=String(message||'').trim();
    if(!text)return{ok:false,error:'Özel SMS metni zorunlu',customer,snap,phone:to};
  }
  if(!normalizeTrMobile(to,cfg.phoneFormat)&&!normalizeTrMobile(to))
    return{ok:false,error:'Geçerli cep yok',customer,snap,phone:to,message:text};
  return{ok:true,customer,snap,phone:to,message:text,type};
}

app.post('/web-api/admin/sms-bulk',requireAdminOrStaffAny('finance_manage','customers_manage','orders_manage'),async(req,res)=>{
  try{
    const s=readStore();
    const cfg=smsConfig(s);
    if(!cfg.enabled)return res.status(400).json({error:'SMS kapalı veya ayar eksik. Ayarlar → SMS'});
    const type=String(req.body?.type||'overdue').trim().toLowerCase()==='custom'?'custom':'overdue';
    const customMessage=String(req.body?.message||'').trim();
    if(type==='custom'&&!customMessage)return res.status(400).json({error:'Toplu özel SMS için metin zorunlu'});
    let ids=[...new Set((Array.isArray(req.body?.customerIds)?req.body.customerIds:[]).map(x=>String(x||'').trim()).filter(Boolean))];
    if(!ids.length){
      const filter=String(req.body?.filter||'overdue');
      const board=buildCustomerPaymentsBoard(s,{filter,q:String(req.body?.q||'')});
      ids=(board.rows||[]).map(r=>String(r.customerId));
    }
    if(!ids.length)return res.status(400).json({error:'Gönderilecek müşteri seçilmedi'});
    if(ids.length>150)return res.status(400).json({error:'Tek seferde en fazla 150 müşteri (şimdi: '+ids.length+')'});
    const dryRun=req.body?.preview===true||req.body?.dryRun===true;
    const actor=currentSessionUser(req)||currentActor(req);
    const actorName=actor?.name||actor?.username||'Kullanıcı';
    const results=[];
    let sent=0,failed=0,skipped=0;
    for(const id of ids){
      const customer=(s.customers||[]).find(c=>String(c.id)===id&&c.active!==false);
      if(!customer){
        skipped++;
        results.push({customerId:id,ok:false,skipped:true,error:'Müşteri yok'});
        continue;
      }
      const prep=prepareCustomerSms(s,customer,{type,message:type==='custom'?customMessage:''});
      if(!prep.ok){
        skipped++;
        results.push({customerId:id,customerName:customer.name||'',phone:prep.phone||customer.phone||'',ok:false,skipped:true,error:prep.error});
        continue;
      }
      if(dryRun){
        results.push({customerId:id,customerName:customer.name||'',phone:prep.phone,ok:true,preview:true,message:prep.message});
        continue;
      }
      try{
        const r=await sendProviderSms(s,{to:prep.phone,message:prep.message});
        sent++;
        const log=pushSmsLog(s,{
          type:type==='overdue'?'overdue_bulk':'custom_bulk',
          customerId:customer.id,
          customerName:customer.name||'',
          phone:r.to,
          message:prep.message,
          ok:true,
          code:r.code,
          provider:r.provider,
          actor:actorName
        });
        mirrorSmsToCustomer(s,customer,log,actor);
        results.push({customerId:id,customerName:customer.name||'',phone:r.to,ok:true,code:r.code});
      }catch(err){
        failed++;
        const log=pushSmsLog(s,{
          type:type==='overdue'?'overdue_bulk':'custom_bulk',
          customerId:customer.id,
          customerName:customer.name||'',
          phone:prep.phone,
          message:prep.message,
          ok:false,
          error:err.message||'hata',
          actor:actorName
        });
        mirrorSmsToCustomer(s,customer,log,actor);
        results.push({customerId:id,customerName:customer.name||'',phone:prep.phone,ok:false,error:err.message||'hata'});
      }
    }
    if(!dryRun){
      audit(s,'Toplu SMS',`${type} · ${sent} OK / ${failed} hata / ${skipped} atlandı`,{type,sent,failed,skipped,total:ids.length,provider:cfg.provider});
      writeStore(s);
    }
    res.json({ok:true,preview:dryRun,type,total:ids.length,sent,failed,skipped,results:results.slice(0,150)});
  }catch(e){
    res.status(400).json({error:e.message||'Toplu SMS başarısız'});
  }
});

function defaultTrainingCatalog(){
  const row=(o)=>({
    builtin:true,status:'planned',url:'',duration:'',sort:100,active:true,
    ...o
  });
  return [
    row({id:'personel-panel',category:'operasyon',title:'Personel ekranı — butonların anlatımı',screen:'personel',screenLabel:'Personel Paneli',
      description:'Personel girişi, ana sayfadaki kutular, satış adımları, tahsilat, cari ve prim ekranı.',
      url:'/assets/egitim/personel-panel.mp4',status:'ready',duration:'~78 sn',staff:true,sort:5}),
    row({id:'sms-gateway',category:'iletisim',title:'SMS Gateway ve Toplu SMS',screen:'settings',screenLabel:'Ayarlar → SMS · Müşteri Ödemeleri',
      description:'Adım adım: Netgsm seçimi, API kullanıcı adı ve şifre girişi, kaydetme ve test SMS.',
      url:'/assets/egitim/sms-gateway.mp4',status:'ready',duration:'~74 sn',sort:10}),
    row({id:'dashboard',category:'operasyon',title:'Dashboard ve hızlı aksiyonlar',screen:'dashboard',screenLabel:'Dashboard',
      description:'Hızlı aksiyon butonlarına tıklayarak Satış ve Tahsilat ekranlarına geçiş.',
      url:'/assets/egitim/dashboard.mp4',status:'ready',duration:'~42 sn',sort:20}),
    row({id:'sales-center',category:'satis',title:'Satış Merkezi',screen:'salesCenter',screenLabel:'Satış Merkezi',
      description:'Baştan sona satış: müşteri seçimi → ürün → nakit ödeme → makbuz.',
      url:'/assets/egitim/sales-center.mp4',status:'ready',duration:'~68 sn',sort:30}),
    row({id:'sales-tracking',category:'satis',title:'Satış Takibi',screen:'salesTracking',screenLabel:'Satış Takibi',
      description:'Durum filtreleri, arama ve satış aşamaları: Sipariş Alındı’dan Teslim Edildi’ye.',
      url:'/assets/egitim/sales-tracking.mp4',status:'ready',duration:'~31 sn',sort:40}),
    row({id:'customers',category:'finans',title:'Müşteri kartı ve cari',screen:'customersPage',screenLabel:'Müşteriler',
      description:'Müşteri arama, cari kartı, Bilgileri Düzenle ve Gecikme / Özel SMS panelleri.',
      url:'/assets/egitim/customers.mp4',status:'ready',duration:'~72 sn',sort:50}),
    row({id:'customer-payments',category:'finans',title:'Müşteri Ödemeleri (tahsilat)',screen:'customerPayments',screenLabel:'Müşteri Ödemeleri',
      description:'Filtre sekmeleri, satır seçimi, toplu SMS ve 50 TL nakit tahsilat girişi.',
      url:'/assets/egitim/customer-payments.mp4',status:'ready',duration:'~41 sn',sort:60}),
    row({id:'finance-center',category:'finans',title:'Finans ve Cari Merkezi',screen:'financeCenter',screenLabel:'Finans & Cari',
      description:'Kasa ve banka özetleri, Ödeme Al ile tahsilat, kasa-banka para transferi.',
      url:'/assets/egitim/finance-center.mp4',status:'ready',duration:'~33 sn',sort:70}),
    row({id:'finance-reports',category:'finans',title:'Finans Raporları',screen:'financeReports',screenLabel:'Finans Raporları',
      description:'Dönem seçimi, Hesap Bakiyeleri ve Müşteri Cari sekmeleri, Excel indirme.',
      url:'/assets/egitim/finance-reports.mp4',status:'ready',duration:'~18 sn',sort:80}),
    row({id:'stock-center',category:'stok',title:'Stok Merkezi',screen:'stockCenter',screenLabel:'Stok Merkezi',
      description:'Fatura no ile stok girişi (adet eklenir), sayım (adet düzeltilir) ve depolar arası transfer.',
      url:'/assets/egitim/stock-center.mp4',status:'ready',duration:'~19 sn',sort:90}),
    row({id:'purchase-invoices',category:'stok',title:'Alış Faturaları',screen:'purchaseInvoices',screenLabel:'Alış Faturaları',
      description:'Manuel tek fatura: tedarikçi seçimi, fatura kalemi ve birim fiyat girişi.',
      url:'/assets/egitim/purchase-invoices.mp4',status:'ready',duration:'~33 sn',sort:100}),
    row({id:'products',category:'stok',title:'Ürün kartları ve fiyatlar',screen:'products',screenLabel:'Tüm Ürünler',
      description:'Ürün arama, ürün kartı ve alış / liste / nakit / kart fiyatlarının düzenlenmesi.',
      url:'/assets/egitim/products.mp4',status:'ready',duration:'~43 sn',sort:110}),
    row({id:'invoice-center',category:'efatura',title:'Faturalar',screen:'invoiceCenter',screenLabel:'Faturalar',
      description:'Atak fatura kuyruğu, Rapid360 gelen kutusu ve geteinvoices.',
      url:'/assets/egitim/invoice-center.mp4',status:'ready',duration:'~21 sn',sort:120}),
    row({id:'approvals',category:'yonetim',title:'Yönetici Onayları',screen:'managerApprovals',screenLabel:'Yönetici Onayları',
      description:'Personel iptal ve düzenleme taleplerinin onay veya ret akışı.',
      url:'/assets/egitim/approvals.mp4',status:'ready',duration:'~14 sn',sort:130}),
    row({id:'users',category:'yonetim',title:'Kullanıcılar ve yetkiler',screen:'users',screenLabel:'Kullanıcılar & Yetkiler',
      description:'Yeni kullanıcı: ad, kullanıcı adı ve şifre girişi, rol ile yetki verme.',
      url:'/assets/egitim/users.mp4',status:'ready',duration:'~60 sn',sort:140}),
    row({id:'settings-overview',category:'yonetim',title:'Sistem Ayarları genel',screen:'settings',screenLabel:'Ayarlar',
      description:'Kasa & Banka, Senet, Bayi / Prim, E-posta ve SMS sekmelerinin gezintisi.',
      url:'/assets/egitim/settings-overview.mp4',status:'ready',duration:'~40 sn',sort:150}),
    row({id:'profit-reports',category:'rapor',title:'Kâr, prim ve raporlar',screen:'profitCenter',screenLabel:'Kâr & Maliyet / Raporlar',
      description:'Net satış, maliyet, brüt ve net kâr; dönem seçimi ve envanter maliyeti.',
      url:'/assets/egitim/profit-reports.mp4',status:'ready',duration:'~15 sn',sort:160})
  ];
}
function trainingCategories(){
  return[
    {id:'all',label:'Tümü'},
    {id:'iletisim',label:'SMS / İletişim'},
    {id:'operasyon',label:'Operasyon'},
    {id:'satis',label:'Satış'},
    {id:'finans',label:'Finans & Cari'},
    {id:'stok',label:'Ürün & Stok'},
    {id:'efatura',label:'e-Fatura'},
    {id:'yonetim',label:'Yönetim'},
    {id:'rapor',label:'Raporlar'},
    {id:'diger',label:'Diğer'}
  ];
}
function listTrainingVideos(s){
  const builtins=defaultTrainingCatalog();
  const custom=Array.isArray(s.trainingVideos)?s.trainingVideos:[];
  const byId=new Map();
  for(const b of builtins)byId.set(b.id,{...b});
  for(const c of custom){
    if(!c||!c.id)continue;
    const prev=byId.get(c.id)||{};
    byId.set(String(c.id),{
      ...prev,
      ...c,
      id:String(c.id),
      builtin:Boolean(prev.builtin&&!c.uploaded),
      uploaded:Boolean(c.uploaded||prev.uploaded),
      active:c.active!==false
    });
  }
  return[...byId.values()]
    .filter(v=>v.active!==false)
    .sort((a,b)=>Number(a.sort||999)-Number(b.sort||999)||String(a.title||'').localeCompare(String(b.title||''),'tr'));
}
function publicTrainingVideo(v){
  return{
    id:v.id,
    title:v.title||'',
    category:v.category||'diger',
    screen:v.screen||'',
    screenLabel:v.screenLabel||'',
    description:v.description||'',
    url:v.url||'',
    status:v.url? (v.status==='planned'?'ready':(v.status||'ready')) :(v.status||'planned'),
    duration:v.duration||'',
    sort:Number(v.sort||999),
    staff:Boolean(v.staff),
    builtin:Boolean(v.builtin),
    uploaded:Boolean(v.uploaded),
    createdAt:v.createdAt||'',
    updatedAt:v.updatedAt||''
  };
}

app.get('/web-api/admin/training',requireAdminOrStaffAny('screen_training','settings_manage','dashboard_view'),(req,res)=>{
  const s=readStore();
  const videos=listTrainingVideos(s).map(publicTrainingVideo);
  res.json({
    ok:true,
    categories:trainingCategories(),
    videos,
    ready:videos.filter(v=>v.status==='ready'&&v.url).length,
    planned:videos.filter(v=>v.status!=='ready'||!v.url).length,
    canManage:Boolean(isSystemManager(req)||hasPermission(req,'settings_manage'))
  });
});
// Personel paneli: sadece personele açılan eğitim videosu
app.get('/foundation-api/training',requireStaff,(req,res)=>{
  const s=readStore();
  const videos=listTrainingVideos(s)
    .filter(v=>v.staff===true&&v.url)
    .map(publicTrainingVideo);
  res.json({ok:true,videos});
});
app.post('/web-api/admin/training',requirePermission('settings_manage'),(req,res)=>{
  const s=readStore(),x=req.body||{};
  const id=String(x.id||crypto.randomUUID()).trim();
  if(!String(x.title||'').trim())return res.status(400).json({error:'Başlık zorunlu'});
  s.trainingVideos=Array.isArray(s.trainingVideos)?s.trainingVideos:[];
  const idx=s.trainingVideos.findIndex(v=>String(v.id)===id);
  const prev=idx>=0?s.trainingVideos[idx]:{};
  const row={
    ...prev,
    id,
    title:String(x.title||'').trim(),
    category:String(x.category||'diger').trim()||'diger',
    screen:String(x.screen||'').trim(),
    screenLabel:String(x.screenLabel||'').trim(),
    description:String(x.description||'').trim(),
    url:String(x.url!=null?x.url:(prev.url||'')).trim(),
    status:String(x.status|| (String(x.url||prev.url||'').trim()?'ready':'planned')),
    duration:String(x.duration||'').trim(),
    sort:Number(x.sort!=null?x.sort:(prev.sort||200))||200,
    active:x.active!==false,
    uploaded:Boolean(prev.uploaded||x.uploaded),
    updatedAt:new Date().toISOString(),
    createdAt:prev.createdAt||new Date().toISOString()
  };
  if(idx>=0)s.trainingVideos[idx]=row; else s.trainingVideos.push(row);
  audit(s,'Eğitim videosu kaydedildi',row.title,{id:row.id,status:row.status});
  writeStore(s);
  res.json({ok:true,video:publicTrainingVideo(listTrainingVideos(s).find(v=>v.id===id)||row)});
});
app.post('/web-api/admin/training/upload',requirePermission('settings_manage'),trainingUpload.single('file'),(req,res)=>{
  try{
    if(!req.file)return res.status(400).json({error:'Video dosyası seçilmedi'});
    const allowed=new Set(['video/mp4','video/webm','video/quicktime']);
    if(!allowed.has(req.file.mimetype)&&!/\.(mp4|webm|mov)$/i.test(req.file.originalname||''))
      return res.status(400).json({error:'Yalnızca MP4 / WEBM / MOV yükleyin'});
    const ext=/\.webm$/i.test(req.file.originalname||'')?'.webm':(/\.(mov|qt)$/i.test(req.file.originalname||'')?'.mov':'.mp4');
    const uploadDir=path.join(ROOT,'public','uploads','egitim');
    fs.mkdirSync(uploadDir,{recursive:true});
    const filename=`egitim-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
    fs.writeFileSync(path.join(uploadDir,filename),req.file.buffer);
    const url=`/uploads/egitim/${filename}`;
    const s=readStore();
    s.trainingVideos=Array.isArray(s.trainingVideos)?s.trainingVideos:[];
    const id=String(req.body?.id||crypto.randomUUID());
    const title=String(req.body?.title||req.file.originalname||'Eğitim videosu').trim();
    const idx=s.trainingVideos.findIndex(v=>String(v.id)===id);
    const prev=idx>=0?s.trainingVideos[idx]:{};
    const row={
      ...prev,
      id,
      title,
      category:String(req.body?.category||prev.category||'diger'),
      screen:String(req.body?.screen||prev.screen||''),
      screenLabel:String(req.body?.screenLabel||prev.screenLabel||''),
      description:String(req.body?.description||prev.description||''),
      url,
      status:'ready',
      duration:String(req.body?.duration||prev.duration||''),
      sort:Number(req.body?.sort||prev.sort||200)||200,
      active:true,
      uploaded:true,
      createdAt:prev.createdAt||new Date().toISOString(),
      updatedAt:new Date().toISOString()
    };
    if(idx>=0)s.trainingVideos[idx]=row; else s.trainingVideos.push(row);
    audit(s,'Eğitim videosu yüklendi',row.title,{id:row.id,url});
    writeStore(s);
    res.json({ok:true,url,video:publicTrainingVideo(row)});
  }catch(e){
    res.status(400).json({error:e.message||'Video yüklenemedi'});
  }
});
app.delete('/web-api/admin/training/:id',requirePermission('settings_manage'),(req,res)=>{
  const s=readStore();
  const id=String(req.params.id||'');
  const builtins=new Set(defaultTrainingCatalog().map(v=>v.id));
  s.trainingVideos=Array.isArray(s.trainingVideos)?s.trainingVideos:[];
  const idx=s.trainingVideos.findIndex(v=>String(v.id)===id);
  if(idx<0){
    if(builtins.has(id)){
      // built-in gizle
      s.trainingVideos.push({id,active:false,updatedAt:new Date().toISOString(),title:id});
      writeStore(s);
      return res.json({ok:true,hidden:true});
    }
    return res.status(404).json({error:'Video bulunamadı'});
  }
  const row=s.trainingVideos[idx];
  if(row.uploaded&&row.url&&String(row.url).startsWith('/uploads/egitim/')){
    const fp=path.join(ROOT,'public',String(row.url).replace(/^\//,''));
    try{if(fs.existsSync(fp))fs.unlinkSync(fp)}catch(_){}
  }
  if(builtins.has(id)){
    s.trainingVideos[idx]={...row,active:false,url:'',status:'planned',updatedAt:new Date().toISOString()};
  }else{
    s.trainingVideos.splice(idx,1);
  }
  audit(s,'Eğitim videosu silindi/gizlendi',row.title||id,{id});
  writeStore(s);
  res.json({ok:true});
});

// Personel + yönetim: şifremi unuttum
async function handleForgotPassword(req,res){
  const s=readStore();
  const key=String(req.body?.username||req.body?.email||'').trim().toLocaleLowerCase('tr-TR');
  const failKey=`forgot:${clientIp(req)}:${key||'-'}`;
  if(loginRateLimited(failKey))return res.status(429).json({error:'Çok fazla deneme. 15 dk sonra tekrar deneyin.'});
  const okMsg={ok:true,message:'Eşleşen hesap ve e-posta varsa sıfırlama linki gönderildi. Gelen kutusu / spam klasörünü kontrol edin.'};
  if(!key)return res.json(okMsg);
  const user=passwordReset.findResetUser(s,key);
  const email=passwordReset.resetEmailOf(user);
  if(!user||!email)return res.json(okMsg);
  if(!smtpConfig(s).enabled){
    return res.status(400).json({error:'E-posta gönderimi kapalı. Yönetici: Ayarlar → E-posta’ya Gmail ve uygulama şifresi kaydedin, SMTP açık işaretleyin.'});
  }
  const issued=passwordReset.issueResetToken(s,user);
  writeStore(s);
  const origin=appMail.panelOrigin(req,process.env);
  const link=appMail.resetUrl(origin,issued.token);
  try{
    await sendAppMail(s,{
      to:email,
      subject:'ATAK · Şifre sıfırlama',
      text:`Merhaba ${user.name||user.username},\n\nŞifrenizi sıfırlamak için 1 saat geçerli link:\n${link}\n\nBu talebi siz yapmadıysanız yok sayın.\n`,
      html:`<p>Merhaba <b>${String(user.name||user.username||'').replace(/[<>&]/g,m=>({ '<':'&lt;','>':'&gt;','&':'&amp;' }[m]))}</b>,</p>
        <p>Şifrenizi sıfırlamak için butona tıklayın (1 saat geçerli):</p>
        <p><a href="${link}" style="display:inline-block;padding:12px 18px;background:#9a3412;color:#fff;text-decoration:none;border-radius:10px;font-weight:700">Şifreyi Sıfırla</a></p>
        <p style="color:#666;font-size:12px">Link çalışmazsa bunu tarayıcıya yapıştırın:<br>${link}</p>`
    });
    audit(s,'Şifre sıfırlama maili gönderildi',user.username,{email,portal:issued.portal});
    writeStore(s);
  }catch(e){
    return res.status(400).json({error:e.message||'Mail gönderilemedi'});
  }
  res.json(okMsg);
}
function handleResetPassword(req,res){
  try{
    const s=readStore();
    const user=passwordReset.consumeResetToken(s,req.body?.token,req.body?.password,hashPassword);
    audit(s,'Şifre sıfırlandı (mail linki)',user.username,{});
    writeStore(s);
    res.json({ok:true,message:'Şifre güncellendi. Giriş yapabilirsiniz.'});
  }catch(e){
    res.status(400).json({error:e.message||'Şifre güncellenemedi'});
  }
}
app.post('/foundation-api/forgot-password',handleForgotPassword);
app.post('/web-api/forgot-password',handleForgotPassword);
app.post('/foundation-api/reset-password',handleResetPassword);
app.post('/web-api/reset-password',handleResetPassword);

// ===== ATAK HOME PLATFORM V3.0 FOUNDATION =====
app.get('/foundation-api/public',(req,res)=>{
  const s=readStore();
  res.json({siteName:s.settings.siteName,stores:s.stores.filter(x=>x.active!==false).map(x=>({id:x.id,name:x.name}))});
});
app.post('/foundation-api/login',async(req,res)=>{
  try{
    const s=readStore(),username=String(req.body?.username||'').trim().toLocaleLowerCase('tr-TR'),password=String(req.body?.password||'');
    const failKey=`staff:${clientIp(req)}:${username||'admin'}`;
    if(loginRateLimited(failKey))return res.status(429).json({error:'Çok fazla deneme. 15 dk sonra tekrar deneyin.'});

    let user=(s.users||[]).find(x=>
      x.active!==false &&
      String(x.username||'').trim().toLocaleLowerCase('tr-TR')===username
    );
    const st=(s.staff||[]).find(x=>
      x.active!==false &&
      String(x.username||'').trim().toLocaleLowerCase('tr-TR')===username
    );
    if(st && verifyPassword(password,st.passwordHash)){
      if(!user){
        promoteStaffToUsers(s);
        writeStore(s);
        user=(s.users||[]).find(x=>String(x.id)===String(st.userId||st.id))
          ||(s.users||[]).find(x=>String(x.username||'').trim().toLocaleLowerCase('tr-TR')===username);
      }else if(!verifyPassword(password,user.passwordHash)){
        user.passwordHash=st.passwordHash;
        writeStore(s);
      }
    }

    if(user && verifyPassword(password,user.passwordHash)){
      // aşağıda normal personel oturumu
    }else if((!username||username==='admin') && password===adminPassword()){
      clearLoginFails(failKey);
      const branch=(s.stores||[]).find(x=>x.active!==false)||(s.stores||[])[0];
      const staffUser={
        id:'system-owner',name:'Sistem Yöneticisi',username:'admin',role:'owner',roleName:'Sahip / Tam Yetki',
        permissions:['*'],storeId:branch?.id||'',storeName:branch?.name||'Mağaza',active:true
      };
      return await issueMfaOrFinish(req,res,{
        portal:'staff',username:'admin',email:resolveLoginEmail(s,'admin',true),
        sessionData:{type:'staff-owner',user:staffUser}
      });
    }else if(!user||!verifyPassword(password,user.passwordHash)){
      return res.status(401).json({error:'Kullanıcı adı veya şifre yanlış'});
    }
    if(ownerOnlyEnabled() && !isOwnerUsername(user.username) && String(user.role||'').toLowerCase()!=='owner'){
      return res.status(403).json({error:ownerLockMessage(),ownerOnly:true});
    }

    const branch=(s.stores||[]).find(x=>String(x.id)===String(user.storeId||'')) ||
                 (s.stores||[]).find(x=>x.active!==false) ||
                 (s.stores||[])[0];

    clearLoginFails(failKey);
    const role=String(user.role||'staff');
    const presetPerms=ROLE_PRESETS[role]?.permissions||[];
    const rawPerms=Array.isArray(user.permissions)?user.permissions:[];
    let permissions=rawPerms.length?rawPerms.slice():presetPerms.slice();
    if(permissions.includes('orders_manage') || permissions.includes('screen_sales_center')){
      if(!permissions.some(p=>String(p).startsWith('sale_'))){
        permissions=[...new Set([...permissions,'sale_docs','sale_offer'])];
      }
      if(!permissions.some(p=>String(p).startsWith('screen_'))){
        permissions=[...new Set([...permissions, ...STAFF_DEFAULT_SCREENS])];
      }
    }
    permissions=grantInvoiceScreenOnList(permissions,role);
    if(rawPerms.length && staffListGetsInvoiceScreen(rawPerms,role) && Array.isArray(user.permissions) && !user.permissions.includes('*') && !user.permissions.includes('screen_invoice_center')){
      user.permissions=[...user.permissions,'screen_invoice_center'];
      user.updatedAt=new Date().toISOString();
      writeStore(s);
    }
    const staffUser={
      id:user.id,
      name:user.name,
      username:user.username,
      role:role||'staff',
      roleName:(typeof ROLE_PRESETS!=='undefined' && ROLE_PRESETS[role]?.name)||role||'Personel',
      permissions,
      storeId:user.storeId||branch?.id||'',
      storeName:branch?.name||'Mağaza',
      brand:branchLock.lockBrandForActor(s,user),
      active:user.active!==false
    };
    return await issueMfaOrFinish(req,res,{
      portal:'staff',username:user.username,
      email:resolveLoginEmail(s,user.username,isOwnerUsername(user.username)||String(user.role||'').toLowerCase()==='owner'),
      sessionData:{type:'staff-user',user:staffUser}
    });
  }catch(e){res.status(500).json({error:e.message||'Giriş başarısız'})}
});
app.post('/foundation-api/login/verify-mfa',(req,res)=>{
  try{
    verifyMfaChallenge(req,res,{portal:'staff',challengeId:req.body?.challengeId,code:req.body?.code});
  }catch(e){res.status(500).json({error:e.message||'Kod doğrulanamadı'})}
});
app.post('/foundation-api/logout',(req,res)=>{
  delete req.session.staffUser;
  delete req.session.admin;
  delete req.session.systemOwner;
  delete req.session.user;
  res.json({ok:true});
});
app.get('/foundation-api/me',(req,res)=>{
  if(staffSession(req) && ownerOnlyEnabled() && !isOwnerActor(req)){
    delete req.session.staffUser;
    return res.json({authenticated:false,user:null,ownerOnly:true});
  }
  const u=staffSession(req);
  if(u)grantStaffInvoiceScreenInPlace(u);
  let user=u;
  if(u){
    const s=readStore();
    user={...u,brand:branchLock.lockBrandForActor(s,u)};
    if(!user.storeName){
      const branch=(s.stores||[]).find(st=>String(st.id)===String(u.storeId||''));
      if(branch)user.storeName=branch.name||'';
    }
  }
  res.json({authenticated:Boolean(u),user,ownerOnly:ownerOnlyEnabled()});
});
app.get('/foundation-api/dashboard',requireStaff,(req,res)=>{
  const s=readStore(),u=staffSession(req),date=todayISO();
  // Ciro elle girilmiyor: personelin kendi satışlarından hesaplanır
  const own=buildAutoTurnovers(s,{days:30})
    .filter(x=>String(x.staffId)===String(u.id))
    .slice(0,14);
  const announcements=s.announcements.filter(x=>x.active!==false&&(!x.storeId||x.storeId===u.storeId)&&(!x.endDate||x.endDate>=date))
    .map(x=>({...x,read:s.announcementReads.some(r=>r.announcementId===x.id&&r.staffId===u.id)}))
    .sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
  res.json({user:u,today:own.find(x=>x.date===date)||null,history:own,announcements,turnoverSource:'auto'});
});
/** Elle ciro girişi kaldırıldı — satışlar POS'tan giriliyor, ciro otomatik hesaplanıyor */
app.post('/foundation-api/turnover',requireStaff,(req,res)=>{
  res.status(410).json({
    error:'Ciro girişi kaldırıldı. Satışı Satış Merkezi’nden girin; ciro ve prim otomatik hesaplanır.',
    turnoverSource:'auto'
  });
});
app.post('/foundation-api/announcement/:id/read',requireStaff,(req,res)=>{
  const s=readStore(),u=staffSession(req);
  if(!s.announcementReads.some(x=>x.announcementId===req.params.id&&x.staffId===u.id))s.announcementReads.unshift({id:crypto.randomUUID(),announcementId:req.params.id,staffId:u.id,readAt:new Date().toISOString()});
  writeStore(s);res.json({ok:true});
});

app.get('/web-api/admin/foundation',requireAdmin,(req,res)=>{
  const s=readStore();
  if(promoteStaffToUsers(s)>0)writeStore(s);
  const days=Math.min(180,Math.max(1,Math.round(Number(req.query.days)||30)));
  res.json({
    stores:s.stores,
    staff:peopleForPayroll(s).map(x=>({...x,storeName:x.storeName||publicStaff(x,s).storeName})),
    turnovers:buildAutoTurnovers(s,{days}),
    turnoverSource:'auto',
    turnoverDays:days,
    announcements:s.announcements,
    announcementReads:s.announcementReads,
    summary:foundationSummary(s)
  });
});
app.post('/web-api/admin/store-location',requireAdmin,(req,res)=>{
  const s=readStore(),x=req.body||{},name=String(x.name||'').trim();
  if(!name)return res.status(400).json({error:'Mağaza adı zorunludur'});
  let row=s.stores.find(v=>v.id===x.id);
  const data={name,code:String(x.code||'').trim().toUpperCase(),address:String(x.address||''),active:x.active!==false,updatedAt:new Date().toISOString()};
  if(row)Object.assign(row,data);else{row={id:slug(name)||crypto.randomUUID(),createdAt:new Date().toISOString(),...data};if(s.stores.some(v=>v.id===row.id))row.id=`${row.id}-${Date.now()}`;s.stores.push(row)}
  audit(s,'Mağaza kaydedildi',row.name);writeStore(s);res.json({ok:true,row});
});
app.post('/web-api/admin/staff-member',requireAdmin,(req,res)=>{
  const s=readStore(),x=req.body||{},name=String(x.name||'').trim(),username=String(x.username||'').trim().toLocaleLowerCase('tr-TR');
  if(!name||!username||!x.storeId)return res.status(400).json({error:'Ad, kullanıcı adı ve mağaza zorunludur'});
  if(s.staff.some(v=>v.id!==x.id&&String(v.username).toLocaleLowerCase('tr-TR')===username))return res.status(409).json({error:'Kullanıcı adı kullanımda'});
  let row=s.staff.find(v=>v.id===x.id);
  if(!row&&!String(x.password||'').trim())return res.status(400).json({error:'Yeni personel için şifre zorunludur'});
  const data={name,username,storeId:String(x.storeId),role:String(x.role||'staff'),active:x.active!==false,updatedAt:new Date().toISOString()};
  if(x.salaryMonthly!=null && x.salaryMonthly!=='')data.salaryMonthly=Math.round(Number(x.salaryMonthly||0)*100)/100;
  if(x.hireDate!=null){
    const hd=salaryProrate.normalizeHireDate(x.hireDate);
    if(String(x.hireDate||'').trim() && !hd)return res.status(400).json({error:'İşe başlama tarihi geçersiz (YYYY-AA-GG)'});
    data.hireDate=hd;
  }
  if(row){Object.assign(row,data);if(String(x.password||'').trim())row.passwordHash=hashPassword(x.password)}
  else{row={id:crypto.randomUUID(),createdAt:new Date().toISOString(),passwordHash:hashPassword(x.password),salaryMonthly:Math.round(Number(x.salaryMonthly||0)*100)/100,...data};s.staff.push(row)}
  promoteStaffToUsers(s);
  const linked=findUserForStaff(s,row);
  if(linked){
    linked.name=row.name;linked.username=row.username;linked.storeId=row.storeId;linked.active=row.active!==false;
    if(row.passwordHash)linked.passwordHash=row.passwordHash;
    if(row.salaryMonthly!=null)linked.salaryMonthly=row.salaryMonthly;
    if(row.hireDate!=null)linked.hireDate=row.hireDate;
    linked.updatedAt=row.updatedAt;
    row.userId=linked.id;
  }
  audit(s,'Personel kaydedildi',row.name,{storeId:row.storeId});writeStore(s);res.json({ok:true,row:publicStaff(row,s)});
});
app.post('/web-api/admin/announcement',requireAdmin,(req,res)=>{
  const s=readStore(),x=req.body||{},title=String(x.title||'').trim(),message=String(x.message||'').trim();
  if(!title||!message)return res.status(400).json({error:'Başlık ve mesaj zorunludur'});
  let row=s.announcements.find(v=>v.id===x.id);
  const data={title,message,type:String(x.type||'info'),storeId:String(x.storeId||''),endDate:String(x.endDate||''),active:x.active!==false,updatedAt:new Date().toISOString()};
  if(row)Object.assign(row,data);else{row={id:crypto.randomUUID(),createdAt:new Date().toISOString(),...data};s.announcements.unshift(row)}
  audit(s,'Duyuru kaydedildi',row.title);writeStore(s);res.json({ok:true,row});
});
app.delete('/web-api/admin/announcement/:id',requireAdmin,(req,res)=>{
  const s=readStore();s.announcements=s.announcements.filter(x=>x.id!==req.params.id);s.announcementReads=s.announcementReads.filter(x=>x.announcementId!==req.params.id);writeStore(s);res.json({ok:true});
});
app.get('/web-api/admin/backup',requireAdmin,(req,res)=>{
  if(storeFileSize(STORE_PATH)<200)return res.status(404).json({error:'store.json yok'});
  const raw=fs.readFileSync(STORE_PATH);
  const stamp=new Date().toISOString().replace(/[:.]/g,'-');
  res.setHeader('Content-Type','application/json');
  res.setHeader('Content-Disposition',`attachment; filename="atakhome-yedek-canli-${stamp}.json"`);
  res.send(raw);
});
app.get('/web-api/admin/backups',requireAdmin,(req,res)=>{
  res.json({ok:true,...autoBackup.status(),items:autoBackup.list()});
});
app.post('/web-api/admin/backups',requireAdmin,(req,res)=>{
  const row=autoBackup.take({reason:'manual',force:true});
  if(!row.ok)return res.status(400).json({error:row.error||'Yedek alınamadı'});
  try{
    const s=readStore();
    audit(s,'Elle yedek alındı',row.file,{size:row.size});
    writeStore(s);
  }catch(_){}
  res.json({ok:true,...row,items:autoBackup.list(),status:autoBackup.status()});
});
app.get('/web-api/admin/backups/:file',requireAdmin,(req,res)=>{
  const full=autoBackup.filePath(req.params.file);
  if(!full)return res.status(404).json({error:'Yedek bulunamadı'});
  res.setHeader('Content-Type','application/json');
  res.setHeader('Content-Disposition',`attachment; filename="${path.basename(full)}"`);
  res.sendFile(full);
});


// ===== V3.1 STOK & DEPO =====

app.delete('/web-api/admin/warehouse/:id',requireAdmin,(req,res)=>{
  const s=readStore(),row=s.warehouses.find(w=>w.id===req.params.id&&!w.deletedAt);
  if(!row)return res.status(404).json({error:'Depo bulunamadı'});
  const related=(s.productStocks||[]).filter(x=>x.warehouseId===row.id);
  const physical=related.reduce((a,x)=>a+Number(x.quantity||0),0);
  const reserved=related.reduce((a,x)=>a+Number(x.reserved||0),0);
  if(physical>0||reserved>0)return res.status(400).json({error:`${row.name} silinemez. Depoda ${physical} fiziksel, ${reserved} rezerve stok var. Önce stokları başka depoya aktarın.`});
  row.active=false;row.deletedAt=new Date().toISOString();row.updatedAt=row.deletedAt;
  audit(s,'Depo silindi',row.name,{warehouseId:row.id});writeStore(s);res.json({ok:true,row});
});


app.get('/web-api/admin/sales-catalog',requireAdminOrStaff('orders_manage'),(req,res)=>{
  const s=readStore();
  const products=(s.products||[])
    .filter(p=>p.active!==false)
    .map(p=>{
      const cash=Number(p.cashPrice||0),card=Number(p.cardPrice||0),sale=Number(p.salePrice||p.price||0);
      const list=Number(p.listPrice||p.bekoPrice||p.oldPrice||0);
      const price=cash||sale||card||list||0;
      return{
        code:p.code,
        name:p.name||p.code,
        itemCode:p.itemCode||'',
        searchName:p.searchName||p.code||'',
        brand:p.brand||'',
        category:p.category||'',
        cashPrice:cash||price,
        cardPrice:card||price,
        listPrice:list||price,
        salePrice:sale||price,
        price,
        image:p.image||''
      };
    });
  const categories=(s.categories||[])
    .filter(c=>c.active!==false)
    .map(c=>({id:c.id,name:c.name}))
    .sort((a,b)=>String(a.name).localeCompare(String(b.name),'tr'));
  // Küçük cari listelerinde satış ekranı fallback araması için (10k+ ise boş)
  const allCustomers=(s.customers||[]).filter(c=>c.active!==false);
  const customers=allCustomers.length<=500?allCustomers.map(c=>({
    id:c.id,name:c.name,phone:c.phone||'',taxNo:c.taxNo||'',tckn:c.tckn||'',
    companyName:c.companyName||'',taxOffice:c.taxOffice||'',city:c.city||'',
    district:c.district||'',address:c.address||'',
    email:c.email||'',balance:customerBalance(s,c.id),active:true,
    guarantor:normalizeGuarantor(c.guarantor)
  })).sort((a,b)=>String(a.name).localeCompare(String(b.name),'tr')):[];
  const accounts=(s.financeAccounts||[]).filter(a=>a.active!==false).map(a=>({
    id:a.id,name:a.name,type:a.type,storeId:a.storeId||'',active:true,brand:branchLock.accountBrand(a,s.stores||[])
  }));
  const warehouses=(s.warehouses||[]).filter(w=>w.active!==false).map(w=>({
    id:w.id,name:w.name,code:w.code||'',storeId:w.storeId||'',active:true,brand:branchLock.warehouseBrand(w,s.stores||[])
  }));
  const dealerSettings=(s.dealerSettings||[]).map(d=>({...d,brand:branchLock.dealerBrand(d)}));
  const stores=(s.stores||[]).map(st=>({id:st.id,name:st.name,code:st.code||'',active:st.active!==false,brand:branchLock.storeBrand(st)}));
  const stocks=(s.productStocks||[]).map(x=>({
    productCode:x.productCode,warehouseId:x.warehouseId,
    quantity:Number(x.quantity||0),reserved:Number(x.reserved||0),
    available:Math.max(0,Number(x.quantity||0)-Number(x.reserved||0))
  }));
  res.json({ok:true,products,categories,dealerSettings,customers,customerTotal:allCustomers.length,accounts,warehouses,stores,stocks});
});

app.get('/web-api/admin/stock-center',requireAdminOrStaffAny('stock_manage','stock_view','screen_stock_in'),(req,res)=>{
  const s=readStore();
  const isAdmin=req.session?.admin===true;
  const canReceive=isAdmin||actorHasPermission(req,'stock_manage')||actorHasPermission(req,'screen_stock_in');
  const canManage=isAdmin||actorHasPermission(req,'stock_manage');
  const products=(s.products||[]).map(p=>{
    const row={code:p.code,name:p.name,itemCode:p.itemCode||'',searchName:p.searchName||'',brand:p.brand,category:p.category,image:p.image,active:p.active!==false};
    if(canReceive)row.purchasePrice=Number(p.purchasePrice||0);
    return row;
  });
  const stocks=s.productStocks.map(x=>{
    const product=products.find(p=>String(p.code).toLocaleUpperCase('tr-TR')===String(x.productCode).toLocaleUpperCase('tr-TR'));
    const warehouse=s.warehouses.find(w=>w.id===x.warehouseId);
    return{...x,productName:product?.name||x.productCode,warehouseName:warehouse?.name||'Depo',available:Math.max(0,Number(x.quantity||0)-Number(x.reserved||0))};
  });
  const receipts=canReceive?(s.stockReceipts||[]).filter(r=>!r.reverted).slice(0,80).map(r=>{
    const warehouse=s.warehouses.find(w=>w.id===r.warehouseId);
    return{
      id:r.id,date:r.date,invoiceNo:r.invoiceNo,warehouseId:r.warehouseId,
      warehouseName:warehouse?.name||'Depo',note:r.note||'',createdBy:r.createdBy||'',createdAt:r.createdAt,
      items:(r.items||[]).map(i=>({productCode:i.productCode,productName:i.productName,quantity:i.quantity,unitCost:i.unitCost,newPurchasePrice:i.newPurchasePrice}))
    };
  }):[];
  res.json({warehouses:s.warehouses,products,stocks,movements:s.stockMovements.slice(0,500),receipts,canReceive,canManage,categories:(s.categories||[]).filter(c=>c.active!==false).map(c=>({id:c.id,name:c.name}))});
});
app.post('/web-api/admin/warehouse',requireAdmin,(req,res)=>{
  const s=readStore(),x=req.body||{},name=String(x.name||'').trim();
  if(!name)return res.status(400).json({error:'Depo adı zorunludur'});
  let row=s.warehouses.find(v=>v.id===x.id);
  const data={name,code:String(x.code||'').trim().toUpperCase(),storeId:String(x.storeId||''),active:x.active!==false,updatedAt:new Date().toISOString()};
  if(row)Object.assign(row,data);else{row={id:slug(name)||crypto.randomUUID(),createdAt:new Date().toISOString(),...data};if(s.warehouses.some(v=>v.id===row.id))row.id=`${row.id}-${Date.now()}`;s.warehouses.push(row)}
  audit(s,'Depo kaydedildi',row.name,{storeId:row.storeId});writeStore(s);res.json({ok:true,row});
});
app.post('/web-api/admin/stock-adjust',requireAdmin,(req,res)=>{
  const s=readStore(),x=req.body||{},productCode=String(x.productCode||'').trim(),warehouseId=String(x.warehouseId||'');
  if(!productCode||!warehouseId)return res.status(400).json({error:'Ürün ve depo zorunludur'});
  const openingCost=normalizeNumber(x.unitCost||x.openingCost||0);
  if(openingCost>0 && stockCost.productQtyTotal(s,productCode)>0){
    return res.status(400).json({error:'Sayımda maliyet girilmez. Maliyet, stok girişinde fatura numarası ile yazılır.'});
  }
  const target=Math.max(0,Math.round(normalizeNumber(x.quantity)));
  const current=Number(currentStock(s,productCode,warehouseId)?.quantity||0);
  const delta=target-current;
  const result=addStockMovement(s,{productCode,warehouseId,type:'adjustment',quantity:delta,reference:String(x.reference||'Sayım'),note:String(x.note||''),user:currentActor(req)?.name||'Admin'});
  if(openingCost>0){
    const product=stockCost.findProductInStore(s,productCode);
    if(product){
      product.purchasePrice=openingCost;
      product.purchasePriceSource='opening-count';
      product.purchasePriceUpdatedAt=new Date().toISOString();
      product.updatedAt=new Date().toISOString();
    }
  }
  audit(s,'Stok sayımı',productCode,{warehouseId,before:current,after:target,openingCost:openingCost||undefined});writeStore(s);res.json({ok:true,...result});
});
app.post('/web-api/admin/stock-decrease',requireAdminOrStaffAny('stock_manage','screen_stock_in','products_manage'),(req,res)=>{
  try{
    const s=readStore(),x=req.body||{};
    const warehouseId=String(x.warehouseId||'').trim() || (()=>{
      const code=String(x.productCode||'').trim().toLocaleUpperCase('tr-TR');
      const hits=(s.productStocks||[]).filter(r=>String(r.productCode||'').toLocaleUpperCase('tr-TR')===code && Number(r.quantity||0)>0);
      return hits.length===1?String(hits[0].warehouseId||''):'';
    })();
    if(!(s.warehouses||[]).some(w=>String(w.id)===warehouseId&&w.active!==false&&!w.deletedAt)){
      return res.status(400).json({error:'Geçerli bir depo seçiniz'});
    }
    const result=decreaseStockInStore(s,{
      productCode:x.productCode,
      warehouseId,
      quantity:x.quantity,
      note:String(x.note||'').trim(),
      user:currentActor(req)?.name||'Admin',
      reference:String(x.reference||'Stok düşüm')
    });
    audit(s,'Stok düşümü',String(x.productCode||''),{warehouseId,quantity:Number(x.quantity||0),after:result.stock?.quantity});
    writeStore(s);
    res.json({ok:true,...result});
  }catch(e){
    res.status(400).json({error:e.message||'Stok düşülemedi'});
  }
});
app.post('/web-api/admin/stock-receipt',requireAdminOrStaffAny('stock_manage','screen_stock_in'),(req,res)=>{
  try{
    const s=readStore(),x=req.body||{};
    const warehouseId=String(x.warehouseId||'').trim();
    if(!(s.warehouses||[]).some(w=>String(w.id)===warehouseId&&w.active!==false)){
      return res.status(400).json({error:'Geçerli bir depo seçiniz'});
    }
    const items=Array.isArray(x.items)&&x.items.length?x.items:[{
      productCode:x.productCode,quantity:x.quantity,unitCost:x.unitCost
    }];
    const prepared=stockCost.prepareStockReceipt(s,{invoiceNo:x.invoiceNo,warehouseId,items});
    stockCost.applyPreparedCosts(s,prepared);
    const actor=currentActor(req)?.name||'Personel';
    for(const line of prepared.items){
      addStockMovement(s,{
        productCode:line.productCode,warehouseId,type:'purchase',quantity:line.quantity,
        reference:prepared.invoiceNo,note:String(x.note||'Stok girişi'),user:actor
      });
    }
    const receipt=stockCost.recordStockReceipt(s,prepared,{note:String(x.note||'').trim(),actor});
    audit(s,'Stok girişi',prepared.invoiceNo,{
      warehouseId,
      products:prepared.items.map(i=>i.productCode),
      qty:prepared.items.reduce((a,i)=>a+i.quantity,0)
    });
    writeStore(s);
    res.json({ok:true,receipt,items:prepared.items});
  }catch(e){
    res.status(400).json({error:e.message||'Stok girişi kaydedilemedi'});
  }
});
app.post('/web-api/admin/stock-transfer',requireAdmin,(req,res)=>{
  const s=readStore(),x=req.body||{},productCode=String(x.productCode||'').trim(),from=String(x.fromWarehouseId||''),to=String(x.toWarehouseId||''),qty=Math.max(1,Math.round(normalizeNumber(x.quantity)));
  if(!productCode||!from||!to||from===to)return res.status(400).json({error:'Ürün, kaynak depo ve farklı hedef depo zorunludur'});
  const available=availableStockQty(s,productCode,from);
  if(available<qty)return res.status(400).json({error:`Kaynak depoda yalnızca ${available} adet satılabilir stok var`});
  const ref=`TR-${Date.now()}`;
  addStockMovement(s,{productCode,warehouseId:from,type:'transfer_out',quantity:-qty,reference:ref,note:String(x.note||''),user:currentActor(req)?.name||'Admin'});
  addStockMovement(s,{productCode,warehouseId:to,type:'transfer_in',quantity:qty,reference:ref,note:String(x.note||''),user:currentActor(req)?.name||'Admin'});
  audit(s,'Depolar arası transfer',productCode,{from,to,qty,ref});writeStore(s);res.json({ok:true,reference:ref});
});
/** Tüm (veya bir deponun) fiziksel stoklarını 0 yap — hareket kaydı bırakır */
app.post('/web-api/admin/stock-zero',requireAdmin,(req,res)=>{
  try{
    if(String(req.body?.confirm||'')!=='ZERO'){
      return res.status(400).json({error:'Onay için confirm=ZERO gönderin'});
    }
    const s=readStore();
    const warehouseId=String(req.body?.warehouseId||'').trim();
    const actor=currentActor(req)?.name||'Admin';
    let cleared=0,units=0,reservedCleared=0;
    for(const row of (s.productStocks||[])){
      if(warehouseId&&String(row.warehouseId)!==warehouseId)continue;
      const qty=Number(row.quantity||0);
      const reserved=Number(row.reserved||0);
      if(qty>0){
        addStockMovement(s,{
          productCode:row.productCode,warehouseId:row.warehouseId,type:'inventory_zero',
          quantity:-qty,reference:'STOK-SIFIR',note:'Toplu stok sıfırlama',user:actor
        });
        cleared++;units+=qty;
      }
      if(reserved>0){
        row.reserved=0;row.updatedAt=new Date().toISOString();
        reservedCleared+=reserved;
      }
    }
    if(!warehouseId){
      for(const p of (s.products||[])){
        if(Number(p.stock||0)!==0){p.stock=0;p.updatedAt=new Date().toISOString()}
      }
    }
    audit(s,'Stoklar sıfırlandı',warehouseId||'Tümü',{cleared,units,reservedCleared});
    writeStore(s);
    res.json({ok:true,cleared,units,reservedCleared,warehouseId:warehouseId||null});
  }catch(e){
    res.status(400).json({error:e.message||'Stok sıfırlanamadı'});
  }
});
function parseStockImportRows(buffer,originalName=''){
  const name=String(originalName||'').toLocaleLowerCase('tr-TR');
  const isExcel=/\.xlsx?$/.test(name)||(!name&&buffer?.[0]===0x50&&buffer?.[1]===0x4b);
  const rows=[];
  const pushFromMatrix=(matrix)=>{
    if(!Array.isArray(matrix)||matrix.length<2)return;
    const cols=stockCost.countImportColumns(matrix[0]);
    if(cols.codeIndex<0||cols.qtyIndex<0)return;
    for(const line of matrix.slice(1)){
      const cells=Array.isArray(line)?line:[];
      const code=String(cells[cols.codeIndex]??'').trim();
      if(!code||/^kategori$/i.test(code))continue;
      const raw=cells[cols.qtyIndex];
      if(raw===''||raw==null)continue;
      const qty=Math.max(0,Math.round(normalizeNumber(raw)));
      const unitCost=cols.costIndex>=0?Math.max(0,normalizeNumber(cells[cols.costIndex])):0;
      rows.push({code,qty,unitCost});
    }
  };
  if(isExcel){
    const wb=XLSX.read(buffer,{type:'buffer',cellDates:false});
    for(const sheetName of wb.SheetNames||[]){
      if(/^talimat/i.test(String(sheetName)))continue;
      const ws=wb.Sheets[sheetName];
      if(!ws)continue;
      pushFromMatrix(XLSX.utils.sheet_to_json(ws,{header:1,defval:'',raw:false}));
    }
  }else{
    const text=purchaseCsv.bufferText(buffer);
    const lines=text.split(/\r?\n/).filter(Boolean);
    if(lines.length<2)return rows;
    const start=purchaseCsv.headerIndex(lines);
    const delimiter=purchaseCsv.detectDelim(lines[start]||lines[0]);
    pushFromMatrix(lines.slice(start).map(line=>line.split(delimiter).map(x=>x.trim().replace(/^"|"$/g,''))));
  }
  // Aynı kod birden fazla satırdaysa son adet geçerli
  const map=new Map();
  for(const r of rows)map.set(r.code.toLocaleUpperCase('tr-TR'),r);
  return [...map.values()];
}

app.post('/web-api/admin/stock-import',requireAdmin,excelFile,(req,res)=>{
  try{
    if(!req.file)return res.status(400).json({error:'Excel/CSV dosyası seçilmedi'});
    const warehouseId=String(req.body?.warehouseId||'');
    if(!warehouseId)return res.status(400).json({error:'Depo seçilmelidir'});
    const parsed=parseStockImportRows(req.file.buffer,req.file.originalname||'');
    if(!parsed.length)return res.status(400).json({error:'Dosyada Ürün Kodu + Adet dolu satır bulunamadı. Adet sütununu doldurun.'});
    const s=readStore();let imported=0,skipped=0,updatedCatalog=0,costsUpdated=0;
    const now=new Date().toISOString();
    for(const {code,qty,unitCost} of parsed){
      const product=s.products.find(p=>String(p.code||'').toLocaleLowerCase('tr-TR')===code.toLocaleLowerCase('tr-TR'));
      if(!product){skipped++;continue}
      const current=Number(currentStock(s,code,warehouseId)?.quantity||0);
      addStockMovement(s,{productCode:code,warehouseId,type:'import',quantity:qty-current,reference:'Excel/CSV Stok Aktarımı',note:'Toplu stok aktarımı',user:currentActor(req)?.name||'Admin'});
      if(Number(product.stock||0)!==qty){product.stock=qty;product.updatedAt=now;updatedCatalog++}
      const cost=Number(unitCost||0);
      if(cost>0){
        product.purchasePrice=cost;
        product.purchasePriceSource='count-import';
        product.purchasePriceUpdatedAt=now;
        product.updatedAt=now;
        costsUpdated++;
      }
      imported++;
    }
    audit(s,'Excel/CSV stok aktarımı',warehouseId,{imported,skipped,updatedCatalog,costsUpdated});writeStore(s);res.json({ok:true,imported,skipped,updatedCatalog,costsUpdated});
  }catch(error){res.status(500).json({error:error.message||'Stok aktarımı başarısız'})}
});

app.get('/web-api/admin/products-stock-excel',requireAdmin,(req,res)=>{
  try{
    const s=readStore();
    const catFilter=String(req.query.category||'all');
    const status=String(req.query.status||'all');
    const term=String(req.query.q||'').toLocaleLowerCase('tr-TR').trim();
    const cats=Object.fromEntries((s.categories||[]).map(c=>[c.id,c.name]));
    let list=(s.products||[]).filter(p=>{
      if(catFilter!=='all'&&p.category!==catFilter)return false;
      if(status==='active'&&!p.active)return false;
      if(status==='passive'&&p.active)return false;
      if(status==='featured'&&!p.featured)return false;
      if(term&&!`${p.code||''} ${p.name||''} ${p.brand||''} ${p.barcode||''}`.toLocaleLowerCase('tr-TR').includes(term))return false;
      return true;
    });
    list=list.slice().sort((a,b)=>{
      const ca=String(cats[a.category]||a.category||'');
      const cb=String(cats[b.category]||b.category||'');
      const c=ca.localeCompare(cb,'tr');
      if(c)return c;
      return String(a.code||'').localeCompare(String(b.code||''),'tr');
    });
    const toRow=p=>({
      'Kategori':cats[p.category]||p.category||'',
      'Ürün Kodu':p.code||'',
      'Barkod':p.barcode||'',
      'Ürün Adı':p.name||'',
      'Marka':p.brand||'',
      'Mevcut Stok':Number(p.stock||0),
      'Adet':'', // sayılan adet — kullanıcı doldurur
      'Birim Maliyet':Number(p.purchasePrice||0)||'' // alış fiyatı; 0 ise boş, kullanıcı doldurur
    });
    const colWidths=[{wch:18},{wch:16},{wch:16},{wch:36},{wch:14},{wch:12},{wch:10},{wch:14}];
    const wb=XLSX.utils.book_new();
    const talimat=XLSX.utils.aoa_to_sheet([
      ['ATAK Sayım Excel — adet + birim maliyet'],
      [''],
      ['1) Tüm Ürünler’den "Excel İndir" ile indirin (kategori süzebilirsiniz).'],
      ['2) "Adet" = saydığınız stok. Boş satırlar atlanır. Adet o depodaki YENİ stok adedidir.'],
      ['3) "Birim Maliyet" = birim alış fiyatı (KDV dahil). İlk sayımda doldurun; kâr buradan hesaplanır.'],
      ['4) "Mevcut Stok" bilgilendirme içindir; değiştirmeyin. Ürün Kodu sütununu değiştirmeyin.'],
      ['5) Depo seçip "Excel\'den stok yükle" veya Stok Merkezi’nden bu dosyayı yükleyin.'],
      ['6) Sonraki mal girişleri bu Excel ile değil: Stok Merkezi → Stok Girişi (fatura no + birim alış).'],
      ['7) Yeni alış, eldeki stokla hareketli ortalama yapar. Eski satışların kârı değişmez.']
    ]);
    XLSX.utils.book_append_sheet(wb,talimat,'Talimat');
    const allRows=list.map(toRow);
    const wsAll=XLSX.utils.json_to_sheet(allRows.length?allRows:[toRow({code:'',name:'',brand:'',barcode:'',category:'',stock:0})]);
    wsAll['!cols']=colWidths;
    XLSX.utils.book_append_sheet(wb,wsAll,'Stok Giris');
    // Kategori bazlı ayrı sayfalar (max 20 sayfa)
    const byCat=new Map();
    for(const p of list){
      const key=String(cats[p.category]||p.category||'Kategori');
      if(!byCat.has(key))byCat.set(key,[]);
      byCat.get(key).push(p);
    }
    let sheetCount=0;
    for(const [catName,items] of [...byCat.entries()].sort((a,b)=>a[0].localeCompare(b[0],'tr'))){
      if(sheetCount>=20)break;
      let sheetName=String(catName||'Kategori').replace(/[\\/?*\[\]:]/g,' ').trim().slice(0,28)||'Kategori';
      if(wb.SheetNames.includes(sheetName))sheetName=`${sheetName.slice(0,24)}-${sheetCount+1}`;
      const ws=XLSX.utils.json_to_sheet(items.map(toRow));
      ws['!cols']=colWidths;
      XLSX.utils.book_append_sheet(wb,ws,sheetName);
      sheetCount++;
    }
    const buf=XLSX.write(wb,{type:'buffer',bookType:'xlsx'});
    const catLabel=catFilter==='all'?'tum':String(cats[catFilter]||catFilter).replace(/[^\w\-ğüşıöçĞÜŞİÖÇ]+/gi,'_').slice(0,40);
    res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition',`attachment; filename="atak-stok-giris-${catLabel}.xlsx"`);
    res.send(Buffer.from(buf));
  }catch(e){
    res.status(500).json({error:e.message||'Excel oluşturulamadı'});
  }
});


// ===== V3.2 FINANS & CARI =====

app.get('/web-api/admin/web-orders',requireAdmin,(req,res)=>{
  const store=readStore();
  const rows=(store.orders||[]).map((o,index)=>{
    const customer=o.customer||{};
    const items=Array.isArray(o.items)?o.items:(Array.isArray(o.products)?o.products:[]);
    const total=cleanMoney(o.totalAmount??o.total??o.grandTotal??o.amount);
    return {
      id:String(o.id||o.orderId||o.number||`web-${index+1}`),
      number:String(o.orderNumber||o.number||o.id||`WEB-${index+1}`),
      date:String(o.createdAt||o.orderDate||o.date||''),
      customerName:String(o.customerName||customer.name||customer.fullName||'-'),
      phone:String(o.phone||customer.phone||''),
      email:String(o.email||customer.email||''),
      items:items.map(i=>({name:String(i.name||i.productName||i.title||i.code||'Ürün'),quantity:Number(i.quantity||i.qty||1),price:cleanMoney(i.price||i.unitPrice||0)})),
      paymentMethod:String(o.paymentMethod||o.paymentType||o.payment?.method||'-'),
      paymentStatus:String(o.paymentStatus||o.payment?.status||''),
      total,
      status:String(o.status||'new'),
      rawStatus:String(o.status||'new')
    };
  });
  res.json({orders:rows});
});
app.patch('/web-api/admin/web-orders/:id/status',requireAdmin,(req,res)=>{
  const allowed=new Set(['new','preparing','service','shipped','completed','cancelled','returned']);
  const status=String(req.body?.status||'');
  if(!allowed.has(status))return res.status(400).json({error:'Geçersiz sipariş durumu'});
  const store=readStore();
  const row=(store.orders||[]).find((o,index)=>String(o.id||o.orderId||o.number||`web-${index+1}`)===req.params.id);
  if(!row)return res.status(404).json({error:'Sipariş bulunamadı'});
  row.status=status;row.updatedAt=new Date().toISOString();
  audit(store,'Web sipariş durumu değiştirildi',String(row.orderNumber||row.number||row.id||req.params.id),{status});
  writeStore(store);res.json({ok:true,status});
});

app.get('/web-api/admin/finance-center',requireAdminOrStaffAny('finance_manage','finance_view','orders_manage','customers_manage','screen_finance','screen_my_sales'),(req,res)=>{
  const s=readStore();
  const actor=currentActor(req);
  const canApprove=actorIsManager(req);
  const canManage=actorCanSeeAllStaffSales(req);
  // Personel portalı oturumu: kapsam uygula. /web-admin oturumu: klasik tam finans.
  const staffPortal=isStaffPortalReq(req);
  const salespersonId=String(req.query.salespersonId||'');
  const dealerFilter=String(req.query.dealerId||'');
  const allAccounts=s.financeAccounts.map(x=>({...x,balance:accountBalance(s,x.id),brand:branchLock.accountBrand(x,s.stores||[])}));
  const accounts=branchLock.filterAccountsForActor(s,actor,allAccounts,{staffPortal});
  const customerMap=new Map((s.customers||[]).map(c=>[String(c.id),c]));

  let sales=(s.financeTransactions||[]).filter(t=>t.kind==='sale'&&!t.cancelled);
  let txs=(s.financeTransactions||[]).filter(t=>!t.cancelled);

  if(staffPortal && !canManage){
    sales=sales.filter(t=>txBelongsToActor(t,actor));
    const saleCustomerIds=new Set(sales.map(t=>String(t.customerId||'')).filter(Boolean));
    txs=txs.filter(t=>txBelongsToActor(t,actor) || (t.kind==='collection'&&saleCustomerIds.has(String(t.customerId||''))));
  }else if(staffPortal && canManage){
    if(salespersonId){
      const people=salesPeople(s,req);
      const person=people.find(p=>String(p.id)===salespersonId);
      const fakeActor={id:salespersonId,name:person?.name||'',username:''};
      sales=sales.filter(t=>txBelongsToActor(t,fakeActor)||String(t.salespersonId||'')===salespersonId);
      txs=txs.filter(t=>txBelongsToActor(t,fakeActor)||String(t.salespersonId||'')===salespersonId||String(t.createdById||'')===salespersonId);
    }
    if(dealerFilter){
      sales=sales.filter(t=>String(t.dealerId||'')===dealerFilter);
      const saleCustomerIds=new Set(sales.map(t=>String(t.customerId||'')).filter(Boolean));
      txs=txs.filter(t=>t.kind==='sale' ? String(t.dealerId||'')===dealerFilter : (t.kind==='collection'&&saleCustomerIds.has(String(t.customerId||''))));
    }
  }

  const ownCustomerIds=new Set(txs.map(t=>String(t.customerId||'')).filter(Boolean));
  // Satış ekranı gibi yerlerde 10k+ müşteri listesini gönderme (customers=0 / light=1)
  const omitCustomers=['0','false','no'].includes(String(req.query.customers||'').toLowerCase())
    || ['1','true','yes'].includes(String(req.query.light||'').toLowerCase());
  // Müşteriler ekranı ile Satış Merkezi aynı havuzu görsün:
  // - Yönetici / customers_manage → tüm aktif müşteriler
  // - Sadece kendi satışı olan personel → işlem yaptığı müşteriler
  // - Finans filtreleri (salespersonId/dealerId) açıksa yine kapsamlı liste
  const financeScoped=Boolean(salespersonId||dealerFilter);
  const canListAllCustomers=!staffPortal || canManage || actorHasPermission(req,'customers_manage');
  const customers=omitCustomers?[]:((staffPortal && (!canListAllCustomers || financeScoped))
    ? (s.customers||[]).filter(c=>ownCustomerIds.has(String(c.id)))
    : (s.customers||[])
  ).filter(c=>c.active!==false&&!c.deletedAt).map(x=>({...x,balance:customerBalance(s,x.id)}));
  const customerTotal=(s.customers||[]).filter(c=>c.active!==false&&!c.deletedAt).length;

  const transactions=txs.slice(0,1000).map(x=>({
    ...x,
    accountName:allAccounts.find(a=>a.id===x.accountId)?.name||'',
    counterAccountName:allAccounts.find(a=>a.id===x.counterAccountId)?.name||'',
    customerName:customerMap.get(String(x.customerId||''))?.name||''
  }));

  const saleRows=(staffPortal?transactions.filter(t=>t.kind==='sale'):sales).map(x=>({
    ...x,
    customerName:customerMap.get(String(x.customerId||''))?.name||x.customerName||''
  }));
  const ciro=buildSalesCiro(saleRows);
  // Üst kartlar: personel portalında her zaman oturumdaki kişinin kendi satışı
  const ownSaleRows=(staffPortal && actor)
    ? (s.financeTransactions||[]).filter(t=>t.kind==='sale'&&!t.cancelled&&txBelongsToActor(t,actor))
    : saleRows;
  const ownNet=Math.round(ownSaleRows.reduce((a,t)=>a+saleAmount(t),0)*100)/100;
  const ownCount=ownSaleRows.length;
  const ownCollect=Math.round(
    (staffPortal && actor
      ? (s.financeTransactions||[]).filter(t=>!t.cancelled&&t.kind==='collection'&&(txBelongsToActor(t,actor)||ownSaleRows.some(sale=>String(sale.customerId||'')===String(t.customerId||''))))
      : transactions.filter(t=>t.kind==='collection')
    ).reduce((a,t)=>a+Math.abs(Number(t.amount||0)),0)*100
  )/100;
  const fullSummary=financeSnapshot(s);
  // Personel portalında her zaman satış/prim özet alanlarını doldur
  const summary=staffPortal
    ? {
        cash:canManage?fullSummary.cash:0,
        bank:canManage?fullSummary.bank:0,
        receivable:omitCustomers?0:Math.round(customers.reduce((a,c)=>a+Math.max(0,Number(c.balance||0)),0)*100)/100,
        todayExpense:canManage?(fullSummary.todayExpense||0):0,
        mySalesTotal:ownNet,
        mySalesCount:ownCount,
        myCollections:ownCollect,
        totalCash:canManage?fullSummary.cash:0,
        totalBank:canManage?fullSummary.bank:0
      }
    : fullSummary;

  res.json({
    summary,
    accounts, // satış ödemesi için hesap listesi personelde de gerekli
    customers,
    customerTotal,
    customersOmitted:omitCustomers,
    transactions,
    sales:saleRows,
    stores:s.stores,
    canManage:staffPortal?canManage:true,
    canApprove:staffPortal?canApprove:true,
    ciro,
    people:(staffPortal && canManage)?salesPeople(s,req):[],
    filters:{salespersonId,dealerId:dealerFilter},
    scope:staffPortal?(canManage?(salespersonId||dealerFilter?'filtered':'all'):'own'):'admin',
    staffPortal
  });
});
app.post('/web-api/admin/finance-account',requireAdmin,(req,res)=>{
  const s=readStore(),x=req.body||{},name=String(x.name||'').trim(),type=['cash','bank'].includes(x.type)?x.type:'cash';
  if(!name)return res.status(400).json({error:'Hesap adı zorunludur'});
  let row=s.financeAccounts.find(v=>v.id===x.id);
  const data={name,type,storeId:String(x.storeId||''),openingBalance:cleanMoney(x.openingBalance),active:x.active!==false,updatedAt:new Date().toISOString()};
  if(row)Object.assign(row,data);else{row={id:slug(name)||crypto.randomUUID(),createdAt:new Date().toISOString(),...data};if(s.financeAccounts.some(v=>v.id===row.id))row.id=`${row.id}-${Date.now()}`;s.financeAccounts.push(row)}
  audit(s,'Finans hesabı kaydedildi',row.name,{type});writeStore(s);res.json({ok:true,row:{...row,balance:accountBalance(s,row.id)}});
});
app.delete('/web-api/admin/finance-account/:id',requireAdmin,(req,res)=>{
  const s=readStore(),id=String(req.params.id||'').trim();
  const idx=(s.financeAccounts||[]).findIndex(a=>String(a.id)===id);
  if(idx<0)return res.status(404).json({error:'Hesap bulunamadı'});
  const row=s.financeAccounts[idx];
  const bal=Math.round(Number(accountBalance(s,id)||0)*100)/100;
  const force=req.query.force==='1'||req.body?.force===true;
  // Bakiyesi sıfır değilse silinmez — pasife alınır
  if(Math.abs(bal)>0.009){
    row.active=false;
    row.updatedAt=new Date().toISOString();
    audit(s,'Finans hesabı pasife alındı',row.name,{id,reason:'bakiye_var',balance:bal});
    writeStore(s);
    return res.json({ok:true,softDeleted:true,row:{...row,balance:bal},message:`Bakiyesi ${bal} TL — silinmedi, pasife alındı. Bakiye sıfırlanınca silebilirsiniz.`});
  }
  // Bakiye 0: kalıcı sil (geçmiş hareket kayıtları hesap adını kaybedebilir; bu bilinçli temizlik)
  const txCount=(s.financeTransactions||[]).filter(t=>String(t.accountId||'')===id||String(t.counterAccountId||'')===id||String(t.toAccountId||'')===id||String(t.fromAccountId||'')===id).length;
  if(txCount>0&&!force&&row.active!==false){
    // İlk tık: pasife al + bilgilendir; ikinci silmede (zaten pasif / force) kalıcı sil
    row.active=false;
    row.updatedAt=new Date().toISOString();
    audit(s,'Finans hesabı pasife alındı',row.name,{id,reason:'gecmis_hareket',txCount});
    writeStore(s);
    return res.json({ok:true,softDeleted:true,canForceDelete:true,txCount,row:{...row,balance:bal},message:`Bu hesapta ${txCount} geçmiş hareket var (bakiye 0). Tekrar “Sil” derseniz kalıcı silinir.`});
  }
  s.financeAccounts.splice(idx,1);
  audit(s,'Finans hesabı silindi',row.name,{id,txCount,forced:!!force});
  writeStore(s);
  res.json({ok:true,deleted:true,txCount});
});
function customerSnapshot(c={}){
  return {
    name:c.name||'',firstName:c.firstName||'',lastName:c.lastName||'',phone:c.phone||'',email:c.email||'',taxNo:c.taxNo||'',tckn:c.tckn||'',
    birthDate:c.birthDate||'',
    city:c.city||'',district:c.district||'',address:c.address||'',
    deliverySameAsBilling:c.deliverySameAsBilling!==false,deliveryCity:c.deliveryCity||'',
    deliveryDistrict:c.deliveryDistrict||'',deliveryAddress:c.deliveryAddress||'',
    invoiceType:c.invoiceType==='corporate'?'corporate':'individual',
    companyName:c.companyName||'',companyAddress:c.companyAddress||'',
    companyCity:c.companyCity||'',companyDistrict:c.companyDistrict||'',
    workPhone:c.workPhone||'',
    taxOffice:c.taxOffice||'',note:c.note||'',
    customerCode:c.customerCode||c.rapidCustAccount||'',
    rapidCustAccount:c.rapidCustAccount||'',
    guarantor:normalizeGuarantor(c.guarantor),
    active:c.active!==false
  };
}
function normalizeGuarantor(g){
  if(!g||typeof g!=='object')return null;
  const name=String(g.name||'').trim();
  if(!name)return null;
  return {
    name,
    tckn:String(g.tckn||g.taxNo||'').trim(),
    phone:String(g.phone||g.gsm||'').trim(),
    workPhone:String(g.workPhone||'').trim(),
    homePhone:String(g.homePhone||'').trim(),
    homeAddress:String(g.homeAddress||g.address||'').trim(),
    workAddress:String(g.workAddress||'').trim()
  };
}
function parseGuarantorPayload(x,required=false){
  const g=normalizeGuarantor(x);
  if(!g){
    if(required)throw new Error('Kefil adı zorunludur');
    return null;
  }
  const digits=String(g.tckn||'').replace(/\D/g,'');
  if(digits&&digits.length!==11)throw new Error('Kefil TCKN 11 hane olmalıdır');
  return g;
}
function customerHasCorporateBilling(c={}){
  const vkn=String(c.taxNo||c.corporateTaxNo||'').replace(/\D/g,'');
  return Boolean(String(c.companyName||'').trim()&&vkn.length>=10);
}
/** Fatura tarafı: kurumsal varsa şirket, yoksa şahıs. Senet her zaman şahıs (name+tckn). */
function resolveCustomerInvoiceParty(customer={},prefer=''){
  const want=prefer==='corporate'||prefer==='individual'
    ?prefer
    :(customer.invoiceType==='corporate'?'corporate':'individual');
  const useCorp=want==='corporate'&&customerHasCorporateBilling(customer);
  return {
    partyType:useCorp?'corporate':'individual',
    invoiceType:useCorp?'corporate':'individual',
    name:useCorp?(customer.companyName||customer.name||''):(customer.name||''),
    taxNumber:useCorp?String(customer.taxNo||'').trim():String(customer.tckn||'').trim(),
    taxNo:useCorp?String(customer.taxNo||'').trim():String(customer.tckn||'').trim(),
    tckn:useCorp?'':String(customer.tckn||'').trim(),
    taxOffice:useCorp?String(customer.taxOffice||'').trim():'',
    companyName:useCorp?String(customer.companyName||'').trim():'',
    phone:customer.phone||'',
    email:customer.email||'',
    address:useCorp?(customer.companyAddress||customer.address||''):(customer.address||''),
    city:useCorp?(customer.companyCity||customer.city||''):(customer.city||''),
    district:useCorp?(customer.companyDistrict||customer.district||''):(customer.district||'')
  };
}
function parseCustomerPayload(x={}){
  const explicitSplit=Object.prototype.hasOwnProperty.call(x,'firstName')||Object.prototype.hasOwnProperty.call(x,'lastName')||Object.prototype.hasOwnProperty.call(x,'ad')||Object.prototype.hasOwnProperty.call(x,'soyad');
  const parts=personName.normalizePersonName(x);
  let firstName=parts.firstName,lastName=parts.lastName,name=parts.name;
  if(explicitSplit){
    if(!firstName)throw new Error('Ad zorunludur');
    if(!lastName)throw new Error('Soyad zorunludur');
    name=personName.joinPersonName(firstName,lastName);
  }
  if(!name)throw new Error('Ad ve soyad zorunludur');
  const workPhone=String(x.workPhone||x.isTelefon||x.isTelefonu||'').trim();
  const phone=String(x.phone||workPhone||'').trim();
  const city=String(x.city||x.il||'').trim();
  const district=String(x.district||x.ilce||'').trim();
  const address=String(x.address||x.evAdres||x.evAdresi||'').trim();
  const invoiceType=String(x.invoiceType||'individual')==='corporate'?'corporate':'individual';
  const deliverySame=x.deliverySameAsBilling!==false&&x.deliverySameAsBilling!=='false';
  const deliveryCity=String(x.deliveryCity||'').trim();
  const deliveryDistrict=String(x.deliveryDistrict||'').trim();
  const deliveryAddress=String(x.deliveryAddress||'').trim();
  const companyName=String(x.companyName||x.kurumsalUnvan||'').trim();
  const taxOffice=String(x.taxOffice||x.vergiDairesi||'').trim();
  const companyAddress=String(x.companyAddress||x.kurumsalAdres||'').trim();
  const companyCity=String(x.companyCity||x.kurumsalIl||'').trim();
  const companyDistrict=String(x.companyDistrict||x.kurumsalIlce||'').trim();
  const birthDate=customerExcel.normalizeBirthDate(x.birthDate||x.dogumTarihi||'');
  // taxNo = kurumsal VKN; tckn = şahıs (ikisi birden saklanır)
  const taxNo=String(x.taxNo||x.corporateTaxNo||x.vergiNo||'').trim();
  const tckn=String(x.tckn||x.individualTaxNo||x.tc||'').trim();
  if(!phone)throw new Error(invoiceType==='corporate'?'İş telefonu zorunludur':'Telefon zorunludur');
  if(!city||!district||!address)throw new Error('Ev adresi (il, ilçe, ev adres) zorunludur');
  if(!deliverySame&&(!deliveryCity||!deliveryDistrict||!deliveryAddress)){
    throw new Error('Teslimat adresi fatura adresinden farklıysa il, ilçe ve açık adres zorunludur');
  }
  if(invoiceType==='corporate'&&!companyName&&!taxNo){
    throw new Error('Kurumsal fatura için kurumsal ünvan veya vergi no girin');
  }
  if(tckn&&tckn.replace(/\D/g,'').length!==11)throw new Error('TC girildiyse 11 hane olmalıdır');
  const out={
    name,firstName,lastName,phone,
    email:String(x.email||x.mail||'').trim(),
    birthDate,
    taxNo:taxNo||'',
    tckn:tckn||'',
    city,district,address,
    deliverySameAsBilling:deliverySame,
    deliveryCity:deliverySame?city:deliveryCity,
    deliveryDistrict:deliverySame?district:deliveryDistrict,
    deliveryAddress:deliverySame?address:deliveryAddress,
    invoiceType:companyName||taxNo?'corporate':invoiceType,
    companyName,
    companyAddress,companyCity,companyDistrict,
    workPhone:workPhone||phone,
    taxOffice:taxOffice||'',
    note:String(x.note||'').trim(),
    customerCode:customerCode.normalizeCustomerCode(x.customerCode||x.code||x.musteriKodu||x.musteriNo||''),
    active:x.active!==false&&x.active!=='false',
    updatedAt:new Date().toISOString()
  };
  if(Object.prototype.hasOwnProperty.call(x,'guarantor'))out.guarantor=parseGuarantorPayload(x.guarantor);
  return out;
}
function applyCustomerData(row,data){Object.assign(row,data);return row}
function customerSearchHandler(req,res){
  const s=readStore();
  const q=String(req.query.q||req.query.query||'').trim();
  const limit=Math.min(200,Math.max(1,Number(req.query.limit)||40));
  const id=String(req.query.id||'').trim();
  const listAll=['1','true','yes'].includes(String(req.query.list||'').toLowerCase());
  const found=customerSearch.searchIndex(s,{q,id,limit,listAll});
  if(found.needQuery)return res.json({ok:true,total:found.total,rows:[],needQuery:true,limit,uninvoicedCustomerCount:0});
  const bal=customerBalanceMap(s);
  const invIndex=customerInvoiceIndex(s);
  const rows=found.entries.map(entry=>{
    const c=entry.c;
    const stats=invIndex.map.get(String(c.id))||{pending:0,issued:0,lastTotal:0,lastDate:''};
    return {
      id:c.id,name:c.name||'',firstName:c.firstName||'',lastName:c.lastName||'',phone:c.phone||'',email:c.email||'',
      taxNo:c.taxNo||'',tckn:c.tckn||'',birthDate:c.birthDate||'',city:c.city||'',district:c.district||'',
      address:c.address||'',companyName:c.companyName||'',companyAddress:c.companyAddress||'',
      companyCity:c.companyCity||'',companyDistrict:c.companyDistrict||'',workPhone:c.workPhone||'',
      taxOffice:c.taxOffice||'',
      invoiceType:c.invoiceType==='corporate'?'corporate':'individual',
      hasCorporate:customerHasCorporateBilling(c),note:c.note||'',
      customerCode:c.customerCode||c.rapidCustAccount||'',
      rapidCustAccount:c.rapidCustAccount||'',
      guarantor:normalizeGuarantor(c.guarantor),
      balance:bal.get(String(c.id))||0,
      active:c.active!==false,
      invoicePending:Number(stats.pending||0),
      invoiceIssued:Number(stats.issued||0),
      lastSaleTotal:Number(stats.lastTotal||0),
      lastSaleDate:stats.lastDate||'',
      invoiceTone:invoiceToneOf(stats)
    };
  });
  res.json({ok:true,total:found.total,rows,needQuery:false,limit,uninvoicedCustomerCount:invIndex.pendingCustomerCount});
}
app.get('/web-api/admin/customers/search',requireAdminOrStaffAny('customers_manage','orders_manage','finance_view','finance_manage'),customerSearchHandler);
// Alias — bazı proxy/yönlendirmelerde /customers/search takılırsa
app.get('/web-api/admin/customer-search',requireAdminOrStaffAny('customers_manage','orders_manage','finance_view','finance_manage'),customerSearchHandler);
app.get('/web-api/admin/customer-code-next',requireAdminOrStaffAny('customers_manage','orders_manage','screen_sales_center'),(req,res)=>{
  res.json({ok:true,customerCode:customerCode.peekNext(readStore())});
});
app.post('/web-api/admin/customer',requireAdminOrStaff('customers_manage'),(req,res)=>{
  const s=readStore(),x=req.body||{};
  let data;
  try{data=parseCustomerPayload(x)}catch(e){return res.status(400).json({error:e.message})}
  const collapsed=customerDedupe.collapseDuplicateCustomersByName(s);
  let row=s.customers.find(v=>v.id===x.id&&v.active!==false&&!v.deletedAt);
  if(!row&&!x.id){
    row=customerDedupe.findByPersonName(s.customers,data);
  }
  try{
    data.customerCode=customerCode.resolveForSave(s,data.customerCode,{existing:row||null});
  }catch(e){return res.status(400).json({error:e.message})}
  if(!x.id&&row){
    customerDedupe.fillEmptyFields(row,data);
    row.updatedAt=new Date().toISOString();
    audit(s,'Müşteri mevcut kayda bağlandı',`${row.customerCode||''} ${row.name}`.trim(),{merged:collapsed.merged||0});
    writeStore(s);
    return res.json({ok:true,reused:true,row:{...row,balance:customerBalance(s,row.id)}});
  }
  // Yeni müşteri: doğrudan kaydet
  if(!row){
    row={id:crypto.randomUUID(),createdAt:new Date().toISOString(),...data};
    s.customers.push(row);
    audit(s,'Müşteri kaydedildi',`${row.customerCode||''} ${row.name}`.trim());writeStore(s);
    return res.json({ok:true,row:{...row,balance:customerBalance(s,row.id)}});
  }
  // Düzenleme: yönetici değilse onay kuyruğuna
  if(!isSystemManager(req)){
    if((s.cancellationRequests||[]).some(r=>r.status==='pending'&&r.targetType==='customer_edit'&&String(r.targetId)===String(row.id)))
      return res.status(409).json({error:'Bu müşteri için bekleyen düzenleme onayı var'});
    const u=currentSessionUser(req);
    const reqRow={
      id:crypto.randomUUID(),targetType:'customer_edit',targetId:String(row.id),
      targetReference:row.name||row.id,reason:String(x.reason||'Müşteri bilgisi düzenleme').trim()||'Müşteri bilgisi düzenleme',
      status:'pending',requestedById:u?.id||'',requestedByName:u?.name||'Personel',
      requestedAt:new Date().toISOString(),reviewedBy:'',reviewedAt:'',reviewNote:'',
      payload:{before:customerSnapshot(row),after:customerSnapshot({...data,active:data.active})}
    };
    s.cancellationRequests.unshift(reqRow);
    audit(s,'Müşteri düzenleme onayı istendi',row.name,{personel:reqRow.requestedByName});
    writeStore(s);
    return res.json({ok:true,pendingApproval:true,row:reqRow});
  }
  applyCustomerData(row,data);
  audit(s,'Müşteri kaydedildi',row.name);writeStore(s);
  res.json({ok:true,row:{...row,balance:customerBalance(s,row.id)}});
});
app.get('/web-api/admin/vkn-lookup',requireAdminOrStaffAny('customers_manage','orders_manage','finance_manage','screen_sales_center'),async(req,res)=>{
  const vkn=String(req.query.vkn||req.query.taxNo||'').replace(/\D/g,'');
  if(vkn.length!==10 && vkn.length!==11)return res.status(400).json({ok:false,error:'VKN 10, TCKN 11 hane olmalı'});
  const s=readStore();
  const local=(s.customers||[]).find(c=>{
    if(c.active===false||c.deletedAt)return false;
    const tax=String(c.taxNo||'').replace(/\D/g,'');
    const tckn=String(c.tckn||'').replace(/\D/g,'');
    return tax===vkn||tckn===vkn;
  });
  if(local){
    return res.json({
      ok:true,vkn,source:'local',alreadyCustomer:true,customerId:local.id,
      companyName:local.companyName||local.name||'',
      taxOffice:local.taxOffice||'',
      city:local.city||'',district:local.district||'',address:local.address||'',
      email:local.email||'',phone:local.phone||'',
      name:local.name||'',
      eInvoiceUser:true,
      message:`Kayıtlı müşteri: ${local.companyName||local.name}`
    });
  }
  try{
    const out=await qnbSolist.lookupTaxpayer(vkn,s.invoiceIntegration||{});
    if(!out.ok)return res.json(out);
    res.json(out);
  }catch(e){
    res.status(502).json({ok:false,error:e.message||'VKN sorgusu başarısız'});
  }
});
function customerExcelPreviewPayload(req){
  if(!req.file)throw new Error('Excel dosyası seçilmelidir');
  const parsed=customerExcel.parseWorkbook(XLSX,req.file.buffer,req.file.originalname||'');
  if(!parsed.ok)throw new Error(parsed.error||'Excel okunamadı');
  const s=readStore();
  const classified=customerExcel.classifyParsed(parsed,s.customers||[]);
  const previewRow=r=>{
    const p=r.payload||{};
    return {
      status:r.status,
      reason:r.reason||'',
      name:p.name||r.source?.unvan||'',
      phone:p.phone||r.phone||'',
      rawPhone:r.source?.telefonRaw||'',
      invoiceType:p.invoiceType||'individual',
      companyName:p.companyName||'',
      taxNo:p.taxNo||'',
      tckn:p.tckn||'',
      taxOffice:p.taxOffice||'',
      city:p.city||'',
      district:p.district||'',
      address:p.address||'',
      email:p.email||'',
      existingName:r.existingName||''
    };
  };
  const by=st=>classified.rows.filter(r=>r.status===st);
  const preview=[
    ...by('ready').slice(0,50),
    ...by('update').slice(0,20),
    ...by('existing').slice(0,10),
    ...by('skip_dupfile').slice(0,8),
    ...by('skip_short').slice(0,12),
    ...by('skip_nophone').slice(0,8),
    ...by('skip_noname').slice(0,5)
  ].map(previewRow);
  const colLabels={
    unvan:'Ünvan',telefon:'Telefon',gsm:'GSM',isTel:'İş telefonu',evTel:'Ev telefonu',
    vergiNo:'Vergi No',vergiDaire:'Vergi Dairesi',tckn:'TCKN',
    sehir:'Şehir',ilce:'İlçe',adres:'Adres',evAdres:'Ev adresi',isAdres:'İş adresi',
    evSehir:'Ev şehir',evIlce:'Ev ilçe',email:'E-posta',cariTipi:'Cari Tipi',
    isUnvan:'İş yeri ünvanı',musteriKodu:'Müşteri kodu'
  };
  const mapping={};
  Object.entries(classified.header?.cols||{}).forEach(([k,idx])=>{
    mapping[colLabels[k]||k]=classified.header.headers[idx]||k;
  });
  pruneExcelImportJobs();
  const jobId=crypto.randomUUID();
  excelImportJobs.set(jobId,{
    createdAt:Date.now(),
    rows:(classified.rows||[]).filter(r=>r.payload&&(r.status==='ready'||r.status==='update')),
    counts:classified.counts
  });
  return {
    ok:true,
    jobId,
    sheet:parsed.sheet||'',
    headerRow:Number(classified.header?.index)+1,
    mapping,
    counts:classified.counts,
    preview,
    truncated:classified.counts.ready>50,
    note:'Aynı kartta şahıs + kurumsal durur. Sadece 10+ haneli telefon aktarılır. Telefonsuz ve 7 haneli hatlar atlanır.'
  };
}
const excelImportJobs=new Map();
function pruneExcelImportJobs(){
  const now=Date.now();
  for(const [id,job] of excelImportJobs){
    if(now-job.createdAt>45*60*1000)excelImportJobs.delete(id);
  }
}
function loadExcelImportJob(req){
  pruneExcelImportJobs();
  const jobId=String(req.body?.jobId||req.query?.jobId||'').trim();
  if(jobId&&excelImportJobs.has(jobId))return {jobId,job:excelImportJobs.get(jobId),fresh:false};
  if(!req.file)throw new Error('Önce Excel seçip Önizle’ye basın.');
  const parsed=customerExcel.parseWorkbook(XLSX,req.file.buffer,req.file.originalname||'');
  if(!parsed.ok)throw new Error(parsed.error||'Excel okunamadı');
  const s=readStore();
  const classified=customerExcel.classifyParsed(parsed,s.customers||[]);
  const id=crypto.randomUUID();
  const job={createdAt:Date.now(),rows:(classified.rows||[]).filter(r=>r.payload&&(r.status==='ready'||r.status==='update')),counts:classified.counts};
  excelImportJobs.set(id,job);
  return {jobId:id,job,fresh:true};
}
app.post('/web-api/admin/customers-excel-preview',requireAdminOrStaff('customers_manage'),customerExcelFile,(req,res)=>{
  try{res.json(customerExcelPreviewPayload(req))}
  catch(e){res.status(400).json({error:e.message||'Excel okunamadı'})}
});
app.post('/web-api/admin/customers-excel-import',requireAdminOrStaff('customers_manage'),customerExcelFile,(req,res)=>{
  try{
    const {jobId,job,fresh}=loadExcelImportJob(req);
    let offset=Math.max(0,Number(req.body?.offset||req.query?.offset||0)||0);
    if(fresh)offset=0;
    const limit=Math.min(500,Math.max(50,Number(req.body?.limit||400)||400));
    const slice=(job.rows||[]).slice(offset,offset+limit);
    const s=readStore();
    if(offset===0&&(s.customers||[]).length<2500)customerDedupe.collapseDuplicateCustomersByName(s);
    let imported=0,updated=0,invalid=0;
    const errors=[];
    for(const row of slice){
      if(!row||!row.payload)continue;
      let data;
      try{
        data=parseCustomerPayload(row.payload);
        const existing=row.existingId?(s.customers||[]).find(c=>String(c.id)===String(row.existingId)):null;
        if(existing){
          try{data.customerCode=customerCode.resolveForSave(s,data.customerCode,{existing})}
          catch(_){data.customerCode=existing.customerCode||data.customerCode}
          customerDedupe.fillEmptyFields(existing,data);
          if(customerDedupe.isBlankField(existing.companyName)&&data.companyName)existing.companyName=data.companyName;
          const taxD=String(existing.taxNo||'').replace(/\D/g,'');
          const phoneD=String(existing.phone||'').replace(/\D/g,'');
          if(/^5\d{9}$/.test(taxD)&&phoneD.endsWith(taxD))existing.taxNo=data.taxNo||'';
          if(data.invoiceType==='corporate')existing.invoiceType='corporate';
          existing.updatedAt=new Date().toISOString();
          updated++;
          continue;
        }
        try{data.customerCode=customerCode.allocate(s,data.customerCode)}
        catch(_){data.customerCode=customerCode.allocate(s,'')}
      }
      catch(e){
        invalid++;
        if(errors.length<12)errors.push(`${row.payload.name}: ${e.message}`);
        continue;
      }
      s.customers.push({id:crypto.randomUUID(),createdAt:new Date().toISOString(),...data});
      imported++;
    }
    const nextOffset=offset+slice.length;
    const done=nextOffset>=(job.rows||[]).length;
    job.imported=(job.imported||0)+imported;
    job.updated=(job.updated||0)+updated;
    job.invalid=(job.invalid||0)+invalid;
    if(done){
      audit(s,'Asistek müşteri Excel aktarıldı',`${job.imported||0} yeni`,{
        imported:job.imported||0,existing:job.counts?.existing,noPhone:job.counts?.noPhone,shortPhone:job.counts?.shortPhone,invalid:job.invalid||0
      });
      excelImportJobs.delete(jobId);
    }
    writeStore(s);
    res.json({
      ok:true,
      jobId,
      done,
      offset,
      nextOffset,
      chunkImported:imported,
      imported:job.imported||imported,
      updated:job.updated||0,
      totalReady:(job.rows||[]).length,
      remaining:Math.max(0,(job.rows||[]).length-nextOffset),
      existing:job.counts?.existing||0,
      noPhone:job.counts?.noPhone||0,
      shortPhone:job.counts?.shortPhone||0,
      noName:job.counts?.noName||0,
      invalid:job.invalid||0,
      corporate:job.counts?.corporate||0,
      individual:job.counts?.individual||0,
      both:job.counts?.both||0,
      errors
    });
  }catch(e){
    res.status(400).json({error:e.message||'Aktarım başarısız'});
  }
});
app.post('/web-api/admin/finance-transaction',requireAdminOrStaff('finance_manage'),(req,res)=>{
  const s=readStore(),x=req.body||{},kind=String(x.kind||''),amount=cleanMoney(x.amount);
  if(!amount)return res.status(400).json({error:'Tutar sıfırdan büyük olmalıdır'});
  const accountId=String(x.accountId||''),customerId=String(x.customerId||'');
  if(!accountId)return res.status(400).json({error:'Kasa veya banka seçilmelidir'});
  let signedAmount=amount,customerDelta=0;
  if(kind==='expense'||kind==='payment')signedAmount=-amount;
  if(kind==='sale')customerDelta=amount;
  if(kind==='collection')customerDelta=-amount;
  const row=financeTx(s,{date:x.date,kind,accountId,customerId,amount:signedAmount,customerDelta,category:x.category,description:x.description,reference:x.reference,createdBy:currentActor(req)?.name||'Admin'});
  audit(s,'Finans hareketi',kind,{amount:signedAmount,accountId,customerId});writeStore(s);res.json({ok:true,row});
});
app.post('/web-api/admin/finance-transfer',requireAdminOrStaff('finance_manage'),(req,res)=>{
  const s=readStore(),x=req.body||{},from=String(x.fromAccountId||''),to=String(x.toAccountId||''),amount=cleanMoney(x.amount);
  if(!from||!to||from===to)return res.status(400).json({error:'Farklı kaynak ve hedef hesap seçilmelidir'});
  if(accountBalance(s,from)<amount)return res.status(400).json({error:'Kaynak hesap bakiyesi yetersiz'});
  const ref=`FT-${Date.now()}`;
  financeTx(s,{date:x.date,kind:'transfer',accountId:to,counterAccountId:from,amount,description:x.description,reference:ref,createdBy:currentActor(req)?.name||'Admin'});
  audit(s,'Hesaplar arası transfer',ref,{from,to,amount});writeStore(s);res.json({ok:true,reference:ref});
});

function moneyMonthKey(v){
  const s=String(v||'').slice(0,7);
  return /^\d{4}-\d{2}$/.test(s)?s:todayISO().slice(0,7);
}
function isAdvanceTx(t){
  if(!t||t.cancelled)return false;
  if(String(t.paymentFor||'')==='advance')return true;
  const cat=String(t.category||'').toLocaleLowerCase('tr-TR');
  return cat==='avans';
}
function isSalaryTx(t){
  if(!t||t.cancelled)return false;
  if(isAdvanceTx(t))return false;
  const pf=String(t.paymentFor||'');
  if(pf==='salary'||pf==='commission_pay'||pf==='payroll')return true;
  const cat=String(t.category||'').toLocaleLowerCase('tr-TR');
  return cat==='maaş'||cat==='maas'||cat==='prim ödemesi'||cat==='prim odemesi'||cat==='ay sonu ödeme'||cat==='ay sonu odeme'||cat==='bordro';
}
function buildMoneyCenter(s,{month=''}={}){
  const round=n=>Math.round(Number(n||0)*100)/100;
  const m=moneyMonthKey(month);
  const snap=financeSnapshot(s);
  const accounts=(snap.accounts||[]).filter(a=>a.active!==false);
  const monthTx=(s.financeTransactions||[]).filter(t=>String(t.date||'').slice(0,7)===m && !t.cancelled);
  const monthExpense=round(monthTx.filter(t=>Number(t.amount||0)<0 && t.kind!=='transfer' && !isSalaryTx(t) && !isAdvanceTx(t)).reduce((a,t)=>a+Math.abs(Number(t.amount||0)),0));
  const monthSalaryPaid=round(monthTx.filter(t=>isSalaryTx(t)&&Number(t.amount||0)<0).reduce((a,t)=>a+Math.abs(Number(t.amount||0)),0));
  const monthAdvancePaid=round(monthTx.filter(t=>isAdvanceTx(t)&&Number(t.amount||0)<0).reduce((a,t)=>a+Math.abs(Number(t.amount||0)),0));
  const monthIncome=round(monthTx.filter(t=>Number(t.amount||0)>0 && t.kind!=='transfer').reduce((a,t)=>a+Number(t.amount||0),0));
  // Personel prim — satışlardan otomatik (ay ay)
  const primByStaff=new Map();
  for(const t of (s.financeTransactions||[])){
    if(t.kind!=='sale'||t.cancelled||t.commissionCancelled)continue;
    if(String(t.date||t.createdAt||'').slice(0,7)!==m)continue;
    const who=resolveSaleStore(s,t);
    const key=String(who.staffId||who.staffName||'');
    if(!key)continue;
    if(!primByStaff.has(key))primByStaff.set(key,{staffId:who.staffId,staffName:who.staffName,commission:0,sales:0,saleCount:0});
    const row=primByStaff.get(key);
    row.commission=round(row.commission+Number(t.commissionAmount||0));
    row.sales=round(row.sales+Number(t.total!=null?t.total:Math.abs(Number(t.customerDelta||0))));
    row.saleCount+=1;
  }
  const paidByStaff=new Map();
  const ensurePaid=sid=>{
    if(!paidByStaff.has(sid))paidByStaff.set(sid,{salary:0,commission:0,payroll:0,advance:0,total:0,count:0});
    return paidByStaff.get(sid);
  };
  for(const t of monthTx){
    if(!(Number(t.amount||0)<0))continue;
    const sid=String(t.staffId||'');
    if(!sid)continue;
    const amt=Math.abs(Number(t.amount||0));
    const row=ensurePaid(sid);
    if(isAdvanceTx(t)){
      row.advance=round(row.advance+amt);
      row.count+=1;
      continue;
    }
    if(!isSalaryTx(t))continue;
    const pf=String(t.paymentFor||'');
    if(pf==='commission_pay'||/prim/i.test(String(t.category||'')))row.commission=round(row.commission+amt);
    else if(pf==='payroll'||/bordro|ay sonu/i.test(String(t.category||'')))row.payroll=round(row.payroll+amt);
    else row.salary=round(row.salary+amt);
    row.total=round(row.salary+row.commission+row.payroll);
    row.count+=1;
  }
  const people=[];
  for(const st of peopleForPayroll(s)){
    const salary=round(Number(st.salaryMonthly||0));
    const hireDate=salaryProrate.normalizeHireDate(st.hireDate);
    const pr=salaryProrate.prorateMonthlySalary({salaryMonthly:salary,hireDate,month:m});
    const salaryEarned=round(pr.salaryEarned);
    const paid=paidByStaff.get(String(st.id))||{salary:0,commission:0,payroll:0,advance:0,total:0,count:0};
    const prim=primByStaff.get(String(st.id))||[...primByStaff.values()].find(p=>String(p.staffName||'').toLocaleLowerCase('tr-TR')===String(st.name||'').toLocaleLowerCase('tr-TR'))||{commission:0,sales:0,saleCount:0};
    const monthCommission=round(prim.commission||0);
    const grossEarned=round(salaryEarned+monthCommission);
    const advances=round(paid.advance||0);
    const paidTotal=round(paid.total||0);
    // Avans + yapılan ödemeler hak edişten düşülür
    const netDue=round(Math.max(0,grossEarned-advances-paidTotal));
    // Geriye uyum alanları — maaş kalanı kısmi hak edişe göre
    const salaryDue=round(Math.max(0,salaryEarned-paid.salary));
    const commissionDue=round(Math.max(0,monthCommission-paid.commission));
    let status='unset';
    if(grossEarned<=0.009 && advances<=0.009)status='unset';
    else if(netDue<=0.009)status='paid';
    else if(paidTotal>0.009||advances>0.009)status='partial';
    else status='due';
    const formula=`${salaryProrate.formulaSalaryPart(pr)} + Prim ${monthCommission.toLocaleString('tr-TR')} − Avans ${advances.toLocaleString('tr-TR')} − Ödenen ${paidTotal.toLocaleString('tr-TR')} = ${netDue.toLocaleString('tr-TR')}`;
    people.push({
      id:st.id,name:st.name,username:st.username,storeId:st.storeId,
      storeName:(s.stores||[]).find(v=>v.id===st.storeId)?.name||'',
      salaryMonthly:salary,
      salaryEarned,
      hireDate:pr.hireDate,
      hireDay:pr.hireDay,
      daysWorked:pr.daysWorked,
      daysInMonth:pr.daysInMonth,
      prorated:pr.prorated,
      rangeLabel:pr.rangeLabel,
      ratioLabel:pr.ratioLabel,
      monthCommission,
      monthSales:round(prim.sales||0),
      saleCount:Number(prim.saleCount||0),
      advances,
      grossEarned,
      paidSalary:paid.salary,
      paidCommission:paid.commission,
      paidPayroll:paid.payroll,
      paidTotal,
      salaryDue,commissionDue,
      dueTotal:netDue,
      netDue,
      formula,
      status
    });
  }
  people.sort((a,b)=>{
    const rank={due:0,partial:1,unset:2,paid:3,none:4};
    return (rank[a.status]??9)-(rank[b.status]??9)||String(a.name).localeCompare(String(b.name),'tr');
  });
  const recent=(s.financeTransactions||[])
    .filter(t=>!t.cancelled && (['expense','payment','transfer','income'].includes(t.kind)||isSalaryTx(t)||isAdvanceTx(t)||Number(t.amount||0)<0))
    .slice(0,50)
    .map(t=>({
      id:t.id,date:t.date,kind:t.kind,category:t.category||'',description:t.description||'',
      amount:Number(t.amount||0),accountId:t.accountId||'',
      accountName:accounts.find(a=>a.id===t.accountId)?.name||'',
      staffId:t.staffId||'',staffName:t.staffName||'',
      reference:t.reference||'',paymentFor:t.paymentFor||''
    }));
  return{
    ok:true,month:m,
    summary:{
      cash:round(snap.cash),bank:round(snap.bank),total:round(snap.total),
      receivable:round(snap.receivable),
      monthIncome,monthExpense,monthSalaryPaid,monthAdvancePaid,
      monthCommissionEarned:round(people.reduce((a,p)=>a+p.monthCommission,0)),
      salaryDueTotal:round(people.reduce((a,p)=>a+p.netDue,0)),
      unpaidPeople:people.filter(p=>p.status==='due'||p.status==='partial').length
    },
    accounts,
    people,
    recent,
    expenseCategories:['Kira','Fatura','Market','Yakıt','Kargo','Tamir','Vergi','Diğer']
  };
}

app.get('/web-api/admin/money-center',requireAdminOrStaffAny('finance_manage','finance_view','screen_finance','screen_money_center'),(req,res)=>{
  const s=readStore();
  const data=buildMoneyCenter(s,{month:String(req.query.month||'')});
  data.accounts=branchLock.filterAccountsForActor(s,currentActor(req),data.accounts||[],{staffPortal:isStaffPortalReq(req)});
  res.json(data);
});

app.post('/web-api/admin/staff-salary',requireAdminOrStaffAny('finance_manage','users_manage','screen_money_center'),(req,res)=>{
  const s=readStore(),x=req.body||{};
  const id=String(x.staffId||'');
  const user=(s.users||[]).find(v=>String(v.id)===id);
  const staff=(s.staff||[]).find(v=>String(v.id)===id || (user && String(v.username||'').toLocaleLowerCase('tr-TR')===String(user.username||'').toLocaleLowerCase('tr-TR')));
  if(!user && !staff)return res.status(404).json({error:'Personel bulunamadı'});
  const salary=Math.round(Number(x.salaryMonthly||0)*100)/100;
  let hireDate;
  if(x.hireDate!=null){
    const hd=salaryProrate.normalizeHireDate(x.hireDate);
    if(String(x.hireDate||'').trim() && !hd)return res.status(400).json({error:'İşe başlama tarihi geçersiz (YYYY-AA-GG)'});
    hireDate=hd;
  }
  if(user){
    user.salaryMonthly=salary;
    if(hireDate!==undefined)user.hireDate=hireDate;
    user.updatedAt=new Date().toISOString();
    syncStaffFromUser(s,user);
  }
  if(staff){
    staff.salaryMonthly=salary;
    if(hireDate!==undefined)staff.hireDate=hireDate;
    staff.updatedAt=new Date().toISOString();
  }
  audit(s,'Personel maaşı güncellendi',(user||staff).name,{salaryMonthly:salary,hireDate:hireDate!==undefined?hireDate:((user||staff).hireDate||'')});
  writeStore(s);
  res.json({ok:true,row:user?publicUser(user,s):publicStaff(staff,s)});
});

app.post('/web-api/admin/money-expense',requireAdminOrStaffAny('finance_manage','screen_money_center'),(req,res)=>{
  const s=readStore(),x=req.body||{};
  const amount=cleanMoney(x.amount);
  const accountId=String(x.accountId||'');
  if(!amount)return res.status(400).json({error:'Tutar zorunlu'});
  if(!accountId||!s.financeAccounts.some(a=>a.id===accountId&&a.active!==false))return res.status(400).json({error:'Kasa/banka seçin'});
  // Kasa 0 olsa da masraf yazılır — hesap eksi bakiyeye düşer
  const category=String(x.category||'Diğer').trim()||'Diğer';
  const row=financeTx(s,{
    date:x.date||todayISO(),kind:'expense',accountId,amount:-amount,
    category,description:String(x.description||category).slice(0,500),
    reference:`MSR-${Date.now()}`,createdBy:currentActor(req)?.name||'Admin',createdById:currentActor(req)?.id||''
  });
  audit(s,'Masraf kaydı',category,{amount,accountId});writeStore(s);
  res.json({ok:true,row,balance:accountBalance(s,accountId)});
});

app.post('/web-api/admin/salary-pay',requireAdminOrStaffAny('finance_manage','screen_money_center'),(req,res)=>{
  const s=readStore(),x=req.body||{};
  const id=String(x.staffId||'');
  const user=(s.users||[]).find(v=>String(v.id)===id);
  const staff=(s.staff||[]).find(v=>String(v.id)===id || (user && String(v.username||'').toLocaleLowerCase('tr-TR')===String(user.username||'').toLocaleLowerCase('tr-TR')));
  const person=user||staff;
  if(!person)return res.status(404).json({error:'Personel bulunamadı'});
  const amount=cleanMoney(x.amount);
  const accountId=String(x.accountId||'');
  if(!amount)return res.status(400).json({error:'Ödeme tutarı zorunlu'});
  if(!accountId||!s.financeAccounts.some(a=>a.id===accountId&&a.active!==false))return res.status(400).json({error:'Kasa/banka seçin'});
  // Avans/maaş: kasada nakit olmasa da seçilen hesaba eksi tutar yazılır (borç)
  const rawType=String(x.payType||'salary').toLowerCase();
  const payType=['commission','advance','payroll'].includes(rawType)?rawType:'salary';
  const month=moneyMonthKey(x.month);
  const categoryMap={salary:'Maaş',commission:'Prim Ödemesi',advance:'Avans',payroll:'Ay Sonu Ödeme'};
  const category=categoryMap[payType];
  const refPrefix={salary:'MAA',commission:'PRM',advance:'AVN',payroll:'BRD'}[payType];
  const row=financeTx(s,{
    date:x.date||todayISO(),kind:'payment',accountId,amount:-amount,
    category,description:String(x.description||`${person.name} · ${category} · ${month}`).slice(0,500),
    reference:`${refPrefix}-${Date.now()}`,
    createdBy:currentActor(req)?.name||'Admin',createdById:currentActor(req)?.id||''
  });
  row.paymentFor={salary:'salary',commission:'commission_pay',advance:'advance',payroll:'payroll'}[payType];
  row.staffId=person.id;
  row.staffName=person.name;
  row.salaryMonth=month;
  audit(s,category+' kaydı',person.name,{amount,accountId,month,payType});
  writeStore(s);
  res.json({ok:true,row,balance:accountBalance(s,accountId),board:buildMoneyCenter(s,{month})});
});


function isImmediatePayMethod(method){
  return ['Nakit','Kredi Kartı'].includes(String(method||'').trim());
}
function isHavaleMethod(method){
  return String(method||'').trim()==='Havale';
}
function saleHavaleRemain(s,sale,payment){
  const amt=Math.round(Number(payment?.amount||0)*100)/100;
  const marked=Math.round(Number(payment?.collectedAmount||0)*100)/100;
  const cols=relatedSaleCollections(s,sale).filter(c=>isHavaleMethod(c.category));
  const legacy=Math.round(cols.reduce((a,c)=>a+Number(c.amount||0),0)*100)/100;
  return Math.max(0,Math.round((amt-Math.max(marked,legacy))*100)/100);
}
function pendingHavaleForCustomer(s,customerId){
  const cid=String(customerId||'');
  const out=[];
  for(const sale of (s.financeTransactions||[])){
    if(sale.kind!=='sale'||sale.cancelled)continue;
    if(cid&&String(sale.customerId)!==cid)continue;
    for(const p of (sale.payments||[])){
      if(!isHavaleMethod(p.method))continue;
      const remain=saleHavaleRemain(s,sale,p);
      if(remain<=0.009)continue;
      const acc=(s.financeAccounts||[]).find(a=>String(a.id)===String(p.accountId||''));
      out.push({
        saleId:sale.id,saleReference:sale.reference||'',date:sale.date||'',
        amount:Math.round(Number(p.amount||0)*100)/100,
        collectedAmount:Math.round((Number(p.amount||0)-remain)*100)/100,
        remain,accountId:p.accountId||'',accountName:acc?.name||''
      });
    }
  }
  return out.sort((a,b)=>String(a.date||'').localeCompare(String(b.date||'')));
}
function applyPaymentToPendingHavale(s,customerId,amount,collectionId){
  let left=Math.round(Number(amount||0)*100)/100;
  const updated=[];
  const items=pendingHavaleForCustomer(s,customerId);
  for(const item of items){
    if(left<=0.009)break;
    const sale=(s.financeTransactions||[]).find(t=>String(t.id)===String(item.saleId));
    if(!sale)continue;
    const p=(sale.payments||[]).find(x=>isHavaleMethod(x.method)&&saleHavaleRemain(s,sale,x)>0.009);
    if(!p)continue;
    const remain=saleHavaleRemain(s,sale,p);
    const pay=Math.min(left,remain);
    p.collectedAmount=Math.round((Number(p.collectedAmount||0)+pay)*100)/100;
    p.collectedAt=new Date().toISOString();
    p.lastCollectionId=collectionId;
    p.pending=p.collectedAmount<Number(p.amount||0)-0.009;
    left=Math.round((left-pay)*100)/100;
    updated.push({saleId:sale.id,saleReference:sale.reference||'',applied:pay,remain:Math.round((remain-pay)*100)/100,accountId:p.accountId||''});
  }
  return{updated,remaining:left};
}
function applyPaymentToNotes(s,customerId,amount,collectionId){
  let left=Math.round(Number(amount||0)*100)/100;
  const notes=(s.promissoryNotes||[])
    .filter(n=>String(n.customerId)===String(customerId) && !['paid','cancelled'].includes(String(n.status||'open')))
    .sort((a,b)=>String(a.dueDate||'').localeCompare(String(b.dueDate||'')));
  const updated=[];
  for(const n of notes){
    if(left<=0.009)break;
    const noteAmt=Math.round(Number(n.amount||0)*100)/100;
    const already=Math.round(Number(n.paidAmount||0)*100)/100;
    const remain=Math.max(0,Math.round((noteAmt-already)*100)/100);
    if(remain<=0.009){n.status='paid';n.paidAmount=noteAmt;continue}
    const pay=Math.min(left,remain);
    n.paidAmount=Math.round((already+pay)*100)/100;
    n.paidAt=new Date().toISOString();
    n.lastCollectionId=collectionId;
    n.status=n.paidAmount>=noteAmt-0.009?'paid':'partial';
    left=Math.round((left-pay)*100)/100;
    updated.push({id:n.id,serial:n.serial,dueDate:n.dueDate,amount:noteAmt,paidAmount:n.paidAmount,status:n.status,applied:pay});
  }
  return{updated,remaining:left};
}
function buildCustomerPaymentsBoard(s,{filter='open',q=''}={}){
  const today=todayISO();
  const month=today.slice(0,7);
  const round=n=>Math.round(Number(n||0)*100)/100;
  const customerMap=new Map((s.customers||[]).map(c=>[String(c.id),c]));
  const notesByCustomer=new Map();
  for(const n of (s.promissoryNotes||[])){
    const cid=String(n.customerId||'');
    if(!cid)continue;
    if(!notesByCustomer.has(cid))notesByCustomer.set(cid,[]);
    notesByCustomer.get(cid).push(n);
  }
  const rows=[];
  const seen=new Set();
  const pushCustomer=(cid)=>{
    if(seen.has(cid))return;
    seen.add(cid);
    const c=customerMap.get(cid); if(!c||c.active===false)return;
    const bal=round(customerBalance(s,cid));
    const notes=(notesByCustomer.get(cid)||[]).slice().sort((a,b)=>String(a.dueDate).localeCompare(String(b.dueDate)));
    const openNotes=notes.filter(n=>!['paid','cancelled'].includes(String(n.status||'open')));
    const paidNotes=notes.filter(n=>n.status==='paid');
    const overdueNotes=openNotes.filter(n=>String(n.dueDate||'')<today);
    const dueMonthNotes=openNotes.filter(n=>String(n.dueDate||'').slice(0,7)===month);
    const openInstallment=round(openNotes.reduce((a,n)=>a+Math.max(0,Number(n.amount||0)-Number(n.paidAmount||0)),0));
    const overdueAmount=round(overdueNotes.reduce((a,n)=>a+Math.max(0,Number(n.amount||0)-Number(n.paidAmount||0)),0));
    const dueMonthAmount=round(dueMonthNotes.reduce((a,n)=>a+Math.max(0,Number(n.amount||0)-Number(n.paidAmount||0)),0));
    const nextDue=openNotes[0]?.dueDate||'';
    const pendingHavale=pendingHavaleForCustomer(s,cid);
    const pendingHavaleAmount=round(pendingHavale.reduce((a,x)=>a+Number(x.remain||0),0));
    let bucket='paid';
    if(overdueAmount>0.009)bucket='overdue';
    else if(dueMonthAmount>0.009||(bal>0.009&&dueMonthNotes.length))bucket='due';
    else if(pendingHavaleAmount>0.009)bucket='havale';
    else if(bal>0.009||openInstallment>0.009)bucket='open';
    rows.push({
      customerId:cid,customerName:c.name||'',customerPhone:c.phone||'',
      balance:bal,openInstallment,overdueAmount,dueMonthAmount,
      pendingHavaleAmount,pendingHavale,
      openCount:openNotes.length,overdueCount:overdueNotes.length,paidCount:paidNotes.length,
      nextDue,bucket,
      notes:notes.map(n=>({
        id:n.id,serial:n.serial||'',planId:n.planId||'',saleReference:n.saleReference||'',
        amount:round(n.amount),paidAmount:round(n.paidAmount||0),
        remain:round(Math.max(0,Number(n.amount||0)-Number(n.paidAmount||0))),
        dueDate:n.dueDate||'',status:n.status||'open',
        overdue:String(n.status||'open')!=='paid'&&String(n.dueDate||'')<today
      }))
    });
  };
  for(const cid of notesByCustomer.keys())pushCustomer(cid);
  for(const c of (s.customers||[])){
    if(c.active===false)continue;
    const bal=customerBalance(s,c.id);
    if(bal>0.009)pushCustomer(String(c.id));
  }
  for(const t of (s.financeTransactions||[])){
    if(t.kind!=='sale'||t.cancelled||!t.customerId)continue;
    if((t.payments||[]).some(p=>isHavaleMethod(p.method)&&saleHavaleRemain(s,t,p)>0.009)){
      pushCustomer(String(t.customerId));
    }
  }
  const term=String(q||'').trim().toLocaleLowerCase('tr-TR');
  let out=rows;
  if(term)out=out.filter(r=>`${r.customerName} ${r.customerPhone}`.toLocaleLowerCase('tr-TR').includes(term));
  if(filter==='overdue')out=out.filter(r=>r.bucket==='overdue');
  else if(filter==='due')out=out.filter(r=>r.bucket==='due'||r.bucket==='overdue');
  else if(filter==='havale')out=out.filter(r=>Number(r.pendingHavaleAmount||0)>0.009);
  else if(filter==='open')out=out.filter(r=>r.balance>0.009||r.openInstallment>0.009||Number(r.pendingHavaleAmount||0)>0.009);
  else if(filter==='paid')out=out.filter(r=>r.bucket==='paid'&&r.paidCount>0);
  out.sort((a,b)=>{
    const rank={overdue:0,due:1,havale:2,open:3,paid:4};
    const d=(rank[a.bucket]??9)-(rank[b.bucket]??9);
    if(d)return d;
    return String(a.nextDue||'9999').localeCompare(String(b.nextDue||'9999'))||b.balance-a.balance;
  });
  const recentPaid=(s.financeTransactions||[])
    .filter(t=>t.kind==='collection'&&!t.cancelled)
    .sort((a,b)=>String(b.createdAt||b.date).localeCompare(String(a.createdAt||a.date)))
    .slice(0,40)
    .map(t=>({
      id:t.id,date:t.date,amount:Number(t.amount||0),
      customerId:t.customerId||'',
      customerName:customerMap.get(String(t.customerId||''))?.name||'',
      method:t.category||'',reference:t.reference||'',
      receiptUrl:`/web-api/admin/receipt/${t.id}?size=a5`,
      description:t.description||''
    }));
  const summary={
    overdueCustomers:rows.filter(r=>r.bucket==='overdue').length,
    overdueAmount:round(rows.reduce((a,r)=>a+r.overdueAmount,0)),
    dueMonthCustomers:rows.filter(r=>r.dueMonthAmount>0.009).length,
    dueMonthAmount:round(rows.reduce((a,r)=>a+r.dueMonthAmount,0)),
    openBalance:round(rows.reduce((a,r)=>a+Math.max(0,r.balance),0)),
    openCustomers:rows.filter(r=>r.balance>0.009||r.openInstallment>0.009||Number(r.pendingHavaleAmount||0)>0.009).length,
    havaleCustomers:rows.filter(r=>Number(r.pendingHavaleAmount||0)>0.009).length,
    havaleAmount:round(rows.reduce((a,r)=>a+Number(r.pendingHavaleAmount||0),0))
  };
  return{ok:true,filter,summary,rows:out,recentPaid,accounts:(s.financeAccounts||[]).filter(a=>a.active!==false)};
}

app.get('/web-api/admin/customer-payments-board',requireAdminOrStaffAny('finance_manage','finance_view','orders_manage','customers_manage'),(req,res)=>{
  const s=readStore();
  const board=buildCustomerPaymentsBoard(s,{filter:String(req.query.filter||'open'),q:String(req.query.q||'')});
  board.accounts=branchLock.filterAccountsForActor(s,currentActor(req),board.accounts||[],{staffPortal:isStaffPortalReq(req)});
  res.json(board);
});

app.get('/web-api/admin/customer-detail/:id',requireAdminOrStaffAny('finance_manage','finance_view','orders_manage','customers_manage'),(req,res)=>{
  const s=readStore(),customer=s.customers.find(x=>x.id===req.params.id);
  if(!customer)return res.status(404).json({error:'Müşteri bulunamadı'});
  const transactions=s.financeTransactions
    .filter(x=>x.customerId===customer.id)
    .sort((a,b)=>String(b.date||'').localeCompare(String(a.date||''))||String(b.createdAt||'').localeCompare(String(a.createdAt||'')))
    .map(x=>{
      const items=Array.isArray(x.items)?x.items:[];
      const net=Number(x.total!=null?x.total:(x.kind==='sale'||x.kind==='sale_cancel'?Math.abs(Number(x.customerDelta||0)):Number(x.amount||0)));
      const displayAmount=x.kind==='sale'||x.kind==='sale_cancel'
        ?Number(x.total!=null?x.total:Math.abs(Number(x.customerDelta||0)))
        :Number(x.amount||0);
      return{
        ...x,
        items,
        accountName:s.financeAccounts.find(a=>a.id===x.accountId)?.name||'',
        receiptUrl:`/web-api/admin/receipt/${x.id}`,
        displayAmount,
        itemSummary:items.map(i=>`${i.quantity||1}× ${i.productName||i.materialCode||i.productCode||'Ürün'}`).join(', '),
        needsCompletion:rapidSalesCatalog.isOpenRapidSale(x)
      };
    });
  const pendingEdit=(s.cancellationRequests||[]).find(r=>r.status==='pending'&&r.targetType==='customer_edit'&&String(r.targetId)===String(customer.id))||null;
  const pendingDelete=(s.cancellationRequests||[]).find(r=>r.status==='pending'&&r.targetType==='customer_delete'&&String(r.targetId)===String(customer.id))||null;
  res.json({
    customer:{...customer,balance:customerBalance(s,customer.id)},
    transactions,
    pendingEdit,
    pendingDelete,
    canManage:isSystemManager(req),
    accounts:s.financeAccounts.filter(x=>x.active!==false).map(x=>({...x,balance:accountBalance(s,x.id)})),
    products:[],
    warehouses:[],
    pendingInvoices:(s.financeTransactions||[])
      .filter(t=>t.kind==='sale'&&!t.cancelled&&String(t.customerId)===String(customer.id)&&!rapidSalesCatalog.isOpenRapidSale(t)&&saleNeedsInvoice(t.invoiceStatus))
      .sort((a,b)=>String(a.date||'').localeCompare(String(b.date||'')))
      .map(t=>{
        const rec=(s.invoiceQueue||[]).find(r=>String(r.saleId)===String(t.id));
        return{
          id:t.id,
          reference:t.reference||'',
          date:t.date||'',
          total:Number(t.total||0),
          invoiceStatus:t.invoiceStatus||'pending',
          queueStatus:rec?.status||'',
          invoiceNumber:t.invoiceNumber||rec?.invoiceNumber||'',
          itemSummary:(t.items||[]).map(i=>`${i.quantity||1}× ${i.productName||i.materialCode||i.productCode||'Ürün'}`).join(', ')
        };
      }),
    invoiceSummary:(()=>{
      const stats=customerInvoiceIndex(s).map.get(String(customer.id))||{pending:0,issued:0,lastTotal:0,lastDate:''};
      return {pending:stats.pending,issued:stats.issued,lastSaleTotal:stats.lastTotal,lastSaleDate:stats.lastDate,tone:invoiceToneOf(stats)};
    })(),
    invoiceHistory:(s.financeTransactions||[])
      .filter(t=>t.kind==='sale'&&!t.cancelled&&String(t.customerId)===String(customer.id)&&!rapidSalesCatalog.isOpenRapidSale(t))
      .sort((a,b)=>String(b.date||'').localeCompare(String(a.date||'')))
      .slice(0,30)
      .map(t=>({
        id:t.id,reference:t.reference||'',date:t.date||'',total:Number(t.total||0),
        invoiceStatus:t.invoiceStatus||'pending',invoiceNumber:t.invoiceNumber||'',
        itemSummary:(t.items||[]).map(i=>`${i.quantity||1}× ${i.productName||i.materialCode||i.productCode||'Ürün'}`).join(', ')
      })),
    promissoryNotes:(s.promissoryNotes||[])
      .filter(n=>n.customerId===customer.id)
      .sort((a,b)=>String(a.dueDate).localeCompare(String(b.dueDate)))
      .map(n=>enrichPromissoryNote(s,n)),
    orphanNotesCount:(s.promissoryNotes||[]).filter(n=>n.customerId===customer.id&&!['paid','cancelled'].includes(String(n.status||'open'))&&!n.saleId&&!n.saleReference).length,
    comms:customerComms.listForCustomer(s,customer.id)
  });
});

app.post('/web-api/admin/customer/:id/comm',requireAdminOrStaffAny('finance_manage','finance_view','orders_manage','customers_manage'),(req,res)=>{
  const s=readStore(),customer=(s.customers||[]).find(c=>String(c.id)===String(req.params.id));
  if(!customer)return res.status(404).json({error:'Müşteri bulunamadı'});
  const actor=actorForReq(req);
  const kind=String(req.body?.kind||'call').toLowerCase()==='sms'?'sms':'call';
  const phone=String(req.body?.phone||customer.phone||'').trim();
  const note=String(req.body?.note||'').trim();
  const message=String(req.body?.message||'').trim();
  let rec;
  if(kind==='sms'){
    if(!message && !note)return res.status(400).json({error:'SMS kaydı için mesaj veya not yazın'});
    rec=customerComms.recordSms(s,customer,{
      result:String(req.body?.result||'')==='failed'?'failed':'sent',
      phone,message:message||note,note,actor,manual:true,
      ok:String(req.body?.result||'')!=='failed'
    });
    audit(s,'Müşteri SMS kaydı',customer.name||customer.id,{manual:true,result:rec.result});
  }else{
    const result=String(req.body?.result||'started');
    if(!customerComms.CALL_RESULTS.includes(result))return res.status(400).json({error:'Geçersiz arama sonucu'});
    rec=customerComms.recordCall(s,customer,{result,phone,note,actor});
    audit(s,'Müşteri arama kaydı',customer.name||customer.id,{result:rec.result,phone:rec.phone});
  }
  writeStore(s);
  res.json({ok:true,row:rec,comms:customerComms.listForCustomer(s,customer.id)});
});

app.delete('/web-api/admin/customer/:id/comm/:commId',requireAdminOrStaffAny('finance_manage','finance_view','orders_manage','customers_manage'),(req,res)=>{
  const s=readStore(),customer=(s.customers||[]).find(c=>String(c.id)===String(req.params.id));
  if(!customer)return res.status(404).json({error:'Müşteri bulunamadı'});
  const commId=String(req.params.commId||'');
  if(!commId)return res.status(400).json({error:'Kayıt id yok'});
  const out=customerComms.remove(s,customer.id,commId);
  audit(s,'Müşteri iletişim kaydı silindi',customer.name||customer.id,{commId,actor:(actorForReq(req)||{}).name||''});
  writeStore(s);
  res.json({ok:true,removed:out.id,comms:customerComms.listForCustomer(s,customer.id)});
});

app.post('/web-api/admin/customer/:id/delete-request',requireAdminOrStaff('customers_manage'),(req,res)=>{
  const s=readStore(),customer=(s.customers||[]).find(c=>String(c.id)===String(req.params.id));
  if(!customer)return res.status(404).json({error:'Müşteri bulunamadı'});
  if(customer.active===false||customer.deletedAt)return res.status(400).json({error:'Müşteri zaten pasif / silinmiş'});
  const reason=String(req.body?.reason||'').trim();
  if(!reason||reason.length<3)return res.status(400).json({error:'Silme sebebi zorunludur (en az 3 karakter). Yönetici bu sebebi görür.'});
  if(!Array.isArray(s.cancellationRequests))s.cancellationRequests=[];
  if(s.cancellationRequests.some(r=>r.status==='pending'&&r.targetType==='customer_delete'&&String(r.targetId)===String(customer.id)))
    return res.status(409).json({error:'Bu müşteri için bekleyen silme onayı var'});
  if(s.cancellationRequests.some(r=>r.status==='pending'&&r.targetType==='customer_edit'&&String(r.targetId)===String(customer.id)))
    return res.status(409).json({error:'Bekleyen düzenleme onayı varken silme talebi açılamaz'});
  const u=currentSessionUser(req)||currentActor(req);
  const bal=customerBalance(s,customer.id);
  const row={
    id:crypto.randomUUID(),
    targetType:'customer_delete',
    targetId:String(customer.id),
    targetReference:customer.name||customer.id,
    reason,
    status:'pending',
    requestedById:u?.id||'',
    requestedByName:u?.name||'Personel',
    requestedAt:new Date().toISOString(),
    reviewedBy:'',reviewedAt:'',reviewNote:'',
    managerAlert:true,
    payload:{
      before:customerSnapshot(customer),
      balance:bal,
      phone:customer.phone||'',
      tckn:customer.tckn||'',
      companyName:customer.companyName||''
    }
  };
  s.cancellationRequests.unshift(row);
  audit(s,'Müşteri silme onayı istendi',customer.name,{reason,personel:row.requestedByName,balance:bal});
  writeStore(s);
  res.json({
    ok:true,pendingApproval:true,row,
    message:'Silme talebi yöneticiye gönderildi. Onaylanmadan müşteri silinmez.'
  });
});


function saleNeedsInvoice(status){
  const st=String(status||'pending').toLowerCase();
  return st==='pending'||st==='queue_qnb'||st==='queued'||st==='ready';
}
function customerInvoiceIndex(s){
  const map=new Map();
  const pendingCustomers=new Set();
  for(const t of (s.financeTransactions||[])){
    if(t.kind!=='sale'||t.cancelled)continue;
    if(rapidSalesCatalog.isOpenRapidSale(t))continue;
    const id=String(t.customerId||'');
    if(!id)continue;
    let row=map.get(id);
    if(!row){row={pending:0,issued:0,lastTotal:0,lastDate:''};map.set(id,row)}
    const st=String(t.invoiceStatus||'pending').toLowerCase();
    if(saleNeedsInvoice(st)){row.pending+=1;pendingCustomers.add(id)}
    else if(st==='issued')row.issued+=1;
    if(String(t.date||'')>=row.lastDate){
      row.lastDate=String(t.date||'');
      row.lastTotal=Number(t.total||0);
    }
  }
  return {map,pendingCustomerCount:pendingCustomers.size};
}
function invoiceToneOf(stats){
  if(!stats)return 'new';
  if(Number(stats.pending||0)>0)return 'pending';
  if(Number(stats.issued||0)>0)return 'ok';
  return 'new';
}
function normalizeSaleInvoiceStatus(raw){
  const st=String(raw||'not_required').toLowerCase().trim();
  if(st==='issued')return 'issued';
  if(st==='pending'||st==='queued'||st==='queue_qnb')return 'pending';
  return 'not_required';
}
app.get('/web-api/admin/uninvoiced-sales',requireAdminOrStaffAny('screen_uninvoiced','invoices_manage','finance_manage'),(req,res)=>{
  const s=readStore();
  const customerMap=new Map((s.customers||[]).map(c=>[String(c.id),c]));
  const actor=currentActor(req);
  const canAll=actorIsManager(req)||!isStaffPortalReq(req);
  let rows=(s.financeTransactions||[])
    .filter(t=>t.kind==='sale' && !t.cancelled && !rapidSalesCatalog.isOpenRapidSale(t) && saleNeedsInvoice(t.invoiceStatus));
  if(!canAll)rows=rows.filter(t=>txBelongsToActor(t,actor));
  rows=rows.map(t=>({
      id:t.id,
      reference:t.reference||'',
      date:t.date||'',
      customerId:t.customerId||'',
      customerName:customerMap.get(String(t.customerId))?.name||'',
      total:Number(t.total||0),
      paymentMethod:t.paymentMethod||'',
      dealerId:t.dealerId||'',
      dealerName:t.dealerName||t.dealer?.name||'',
      items:t.items||[],
      invoiceStatus:t.invoiceStatus||'pending'
    }))
    .sort((a,b)=>String(a.date||'').localeCompare(String(b.date||''))||String(a.reference||'').localeCompare(String(b.reference||'')));
  res.json({ok:true,rows,count:rows.length});
});

app.post('/web-api/admin/sale/:id/mark-invoiced',requireAdmin,(req,res)=>{
  const s=readStore(),x=req.body||{};
  const sale=(s.financeTransactions||[]).find(t=>String(t.id)===String(req.params.id)&&t.kind==='sale');
  if(!sale)return res.status(404).json({error:'Satış bulunamadı'});
  const invoiceNumber=String(x.invoiceNumber||'').trim();
  const invoiceDate=String(x.invoiceDate||sale.date||'').trim();
  if(!invoiceNumber)return res.status(400).json({error:'Fatura numarası zorunlu'});
  sale.invoiceStatus='issued';
  sale.invoiceNumber=invoiceNumber;
  sale.invoiceDate=invoiceDate;
  sale.invoiceIssuedAt=new Date().toISOString();
  const iq=(s.invoiceQueue||[]).find(r=>r.saleId===sale.id);if(iq){iq.status='issued';iq.invoiceNumber=invoiceNumber;iq.invoiceDate=invoiceDate;iq.updatedAt=new Date().toISOString()}
  audit(s,'Satış faturası işlendi',sale.reference||sale.id,{invoiceNumber,invoiceDate});
  writeStore(s);
  res.json({ok:true,sale});
});
app.post('/web-api/admin/sale/:id/mark-no-invoice',requireAdmin,(req,res)=>{
  const s=readStore();
  const sale=(s.financeTransactions||[]).find(t=>String(t.id)===String(req.params.id)&&t.kind==='sale');
  if(!sale)return res.status(404).json({error:'Satış bulunamadı'});
  sale.invoiceStatus='not_required';
  sale.invoiceNumber='';
  sale.invoiceDate='';
  sale.invoiceIssuedAt='';
  const iq=(s.invoiceQueue||[]).find(r=>r.saleId===sale.id);
  if(iq){iq.status='not_required';iq.updatedAt=new Date().toISOString()}
  audit(s,'Satış fatura gerekmiyor',sale.reference||sale.id,{});
  writeStore(s);
  res.json({ok:true,sale});
});

app.post('/web-api/admin/customer-sale',requireAdminOrStaff('orders_manage'),(req,res)=>{
  const s=readStore(),x=req.body||{};
  const actor=currentActor(req);
  // Personel portalundan gelen satışta satıcı boşsa oturumdaki kişi yazılır
  if(isStaffPortalReq(req) && actor){
    if(!String(x.salespersonId||'').trim())x.salespersonId=actor.id;
    if(!String(x.salespersonName||'').trim())x.salespersonName=actor.name;
  }else if(!actorIsManager(req) && actor){
    x.salespersonId=actor.id;
    x.salespersonName=actor.name;
  }
  const dealer=(s.dealerSettings||[]).find(d=>String(d.id)===String(x.dealerId)&&d.active!==false);
  if(!dealer)return res.status(400).json({error:'Geçerli satış bayisi seçilmelidir'});
  const people=salesPeople(s,req);
  const salesperson=people.find(p=>String(p.id)===String(x.salespersonId)) || people.find(p=>String(p.name).toLocaleLowerCase('tr-TR')===String(x.salespersonName||'').toLocaleLowerCase('tr-TR')) || (actor?{id:actor.id,name:actor.name,storeId:actor.storeId||'',role:actor.role||''}:null);
  if(!salesperson)return res.status(400).json({error:'Satış personeli seçilmelidir'});
  const userRow=(s.users||[]).find(u=>String(u.id)===String(salesperson.id))
    ||(s.users||[]).find(u=>String(u.username||'').toLocaleLowerCase('tr-TR')===String(salesperson.username||'').toLocaleLowerCase('tr-TR'));
  const staffRow=(s.staff||[]).find(st=>String(st.id)===String(salesperson.id));
  salesperson.storeId=String(userRow?.storeId||staffRow?.storeId||salesperson.storeId||'');
  salesperson.role=userRow?.role||salesperson.role||'';
  const customer=s.customers.find(c=>c.id===x.customerId);
  if(!customer)return res.status(404).json({error:'Müşteri bulunamadı'});
  const items=Array.isArray(x.items)?x.items.filter(i=>String(i.productCode||'').trim()&&Number(i.quantity)>0):[];
  if(!items.length)return res.status(400).json({error:'En az bir ürün eklenmelidir'});
  let total=0;
  const cleanItems=items.map(i=>{
    const qty=Math.max(1,Math.round(Number(i.quantity)||1));
    const unitPrice=cleanMoney(i.unitPrice);
    total+=qty*unitPrice;
    const productCode=String(i.productCode||'').trim();
    const product=(s.products||[]).find(p=>String(p.code)===productCode);
    const itemCode=String(i.itemCode||product?.itemCode||'').trim();
    const materialCode=String(i.materialCode||product?.searchName||product?.code||i.productName||productCode).trim();
    // Maliyet ve KDV satış anında sabitlenir; ürün kartı sonradan değişse geçmiş kâr bozulmaz
    const unitCost=normalizeNumber(product?.purchasePrice||0);
    const vatRate=Number(product?.vatRate!=null?product.vatRate:20)||20;
    return{
      productCode,itemCode,materialCode,productName:materialCode,
      brand:String(i.brand||product?.brand||'').trim(),
      quantity:qty,unitPrice,total:qty*unitPrice,
      vatRate,
      unitCost,
      costTotal:Math.round(qty*unitCost*100)/100,
      costMissing:unitCost<=0
    };
  });
  total=Math.round(total*100)/100;
  const grossTotal=total;
  // İskonto nakit/kart fark etmeksizin serbest uygulanır (üst sınır yok).
  const discountPct=Math.min(100,Math.max(0,Number(x.discountPct)||0));
  total=Math.round((grossTotal*(1-discountPct/100))*100)/100;
  const commissionPct=Number(dealer.commissionPct||0);
  const commissionAmount=Math.round((total*commissionPct/100)*100)/100;
  const impliedCost=Math.round((grossTotal/(1+Number(dealer.marginDividePct||0)/100))*100)/100;

  // Çoklu ödeme: [{method, amount, accountId}]
  let payments=Array.isArray(x.payments)?x.payments:[];
  if(!payments.length && (cleanMoney(x.paidAmount)>0 || x.paymentMethod)){
    payments=[{method:String(x.paymentMethod||'Nakit'),amount:cleanMoney(x.paidAmount),accountId:String(x.accountId||'')}];
  }
  const promissoryIn=x.promissory&&typeof x.promissory==='object'?x.promissory:null;
  const promissoryAmount=promissoryIn?cleanMoney(promissoryIn.amount):0;
  const normalizedPayments=payments.map(p=>({
    method:String(p.method||'').trim(),
    amount:cleanMoney(p.amount),
    accountId:String(p.accountId||'')
  })).filter(p=>p.amount>0&&p.method);
  const allocated=Math.round((normalizedPayments.reduce((a,p)=>a+p.amount,0)+promissoryAmount)*100)/100;
  if(total>0 && Math.abs(allocated-total)>0.009){
    return res.status(400).json({error:`Ödeme dağılımı net tutara eşit olmalı. Net: ${total}, Dağıtılan: ${allocated}`});
  }
  for(const p of normalizedPayments){
    if(isImmediatePayMethod(p.method)||isHavaleMethod(p.method)){
      if(!p.accountId)return res.status(400).json({error:`${p.method} için kasa/banka seçilmelidir`});
      const acc=s.financeAccounts.find(a=>a.id===p.accountId&&a.active!==false);
      if(!acc)return res.status(400).json({error:`${p.method} hesabı geçersiz`});
      if((p.method==='Kredi Kartı'||isHavaleMethod(p.method))&&acc.type!=='bank'){
        return res.status(400).json({error:`${p.method} için hesap Türü Banka olmalı (Ayarlar → Kasa ve Banka)`});
      }
    }
  }
  try{
    branchLock.assertSaleBranchLock({
      stores:s.stores||[],
      accounts:s.financeAccounts||[],
      dealers:s.dealerSettings||[],
      warehouses:s.warehouses||[],
      salesperson,
      dealer,
      payments:normalizedPayments,
      warehouseId:String(x.warehouseId||'')
    });
  }catch(err){
    return res.status(400).json({error:err.message||'Şube kilidi'});
  }
  if(promissoryAmount>0){
    if(!promissoryIn.firstDueDate)return res.status(400).json({error:'Senet için ilk vade tarihi zorunludur'});
    const first=new Date(String(promissoryIn.firstDueDate)+'T12:00:00');
    if(Number.isNaN(first.getTime()))return res.status(400).json({error:'Senet ilk vade tarihi geçersiz'});
  }
  const paid=Math.round(normalizedPayments.filter(p=>isImmediatePayMethod(p.method)).reduce((a,p)=>a+p.amount,0)*100)/100;
  const paymentMethod=normalizedPayments.map(p=>p.method).concat(promissoryAmount>0?['Senet']:[]).join(' + ')||String(x.paymentMethod||'Karma');

  let stockMode=String(x.stockMode||'').toLowerCase().trim();
  if(!stockMode){
    if(x.reserveStock===true||String(x.reserveStock)==='true')stockMode='reserve';
    else if(x.deductStock===true||String(x.deductStock)==='true')stockMode='deduct';
    else stockMode='none';
  }
  if(stockMode==='yes')stockMode='deduct';
  if(stockMode==='no')stockMode='none';
  if(!['none','reserve','deduct'].includes(stockMode))stockMode='none';
  if(stockMode==='none'){
    return res.status(400).json({error:'Stok durumu zorunludur: Rezerve et veya Stoktan düş seçin'});
  }
  const deductStock=stockMode==='deduct';
  const reserveStock=stockMode==='reserve';
  const warehouseId=String(x.warehouseId||'');
  if(isStaffPortalReq(req) && deductStock && !staffCanDeductStock(req)){
    return res.status(403).json({error:'Stok düşme yetkiniz yok — yöneticiden “Satışta stok düş” yetkisini açın'});
  }
  const invWant=String(x.invoiceStatus||'').toLowerCase().trim();
  if(isStaffPortalReq(req) && (invWant==='queue_qnb'||invWant==='issued') && !staffCanInvoice(req)){
    return res.status(403).json({error:'Fatura kesme yetkiniz yok — yöneticiden “Fatura kes (QNB)” yetkisini açın'});
  }
  if(deductStock||reserveStock){
    if(!warehouseId)return res.status(400).json({error:reserveStock?'Rezerve etmek için satış deposu seçilmelidir':'Stoktan düşmek için satış deposu seçilmelidir'});
    if(!s.warehouses.some(w=>w.id===warehouseId&&w.active!==false))return res.status(400).json({error:'Geçerli satış deposu seçilmelidir'});
    for(const item of cleanItems){
      const available=availableStockQty(s,item.productCode,warehouseId);
      if(available<item.quantity)return res.status(400).json({error:`${item.productCode} için seçilen depoda yalnızca ${Math.max(0,available)} adet satılabilir stok var`});
    }
  }
  const completeId=String(x.completeSaleId||x.rapidCompleteTxId||'').trim();
  let existing=null;
  if(completeId){
    existing=(s.financeTransactions||[]).find(t=>String(t.id)===completeId&&t.kind==='sale'&&!t.cancelled);
    if(!existing)return res.status(404).json({error:'Tamamlanacak satış bulunamadı'});
    if(!rapidSalesCatalog.isOpenRapidSale(existing))return res.status(400).json({error:'Bu satış zaten tamamlanmış. Yeni satış açın.'});
    if(isStaffPortalReq(req) && !actorCanSeeAllStaffSales(req) && !txBelongsToActor(existing,actor)){
      return res.status(403).json({error:'Bu satış size ait değil'});
    }
  }
  const actorName=actor?.name||currentActor(req)?.name||'Admin';
  const actorId=actor?.id||currentActor(req)?.id||'';
  const ref=existing?(String(existing.reference||existing.rapidSalesId||'').trim()||`SAT-${Date.now()}`):`SAT-${Date.now()}`;
  const sale=existing||financeTx(s,{
    date:x.date,kind:'sale',accountId:'',customerId:customer.id,amount:0,customerDelta:total,
    category:'Ürün Satışı',description:String(x.description||'Müşteri satışı'),reference:ref,
    createdBy:actorName,createdById:actorId
  });
  if(existing){
    if(!sale.rapidInvoiceNumber)sale.rapidInvoiceNumber=String(sale.invoiceNumber||'').trim();
    sale.date=String(x.date||sale.date||todayISO()).slice(0,10);
    sale.customerId=customer.id;
    sale.amount=0;
    sale.customerDelta=total;
    sale.category='Ürün Satışı';
    sale.description=String(x.description||sale.description||'Müşteri satışı');
    sale.reference=ref;
    sale.updatedAt=new Date().toISOString();
    sale.completedBy=actorName;
    sale.completedById=actorId;
  }
  sale.items=cleanItems;
  sale.grossTotal=grossTotal;
  sale.discountPct=discountPct;
  sale.discountAmount=Math.round((grossTotal-total)*100)/100;
  sale.total=total;
  sale.dealerId=dealer.id;
  sale.dealerName=dealer.name;
  sale.marginDividePct=Number(dealer.marginDividePct||0);
  sale.impliedCost=impliedCost;
  sale.commissionPct=commissionPct;
  sale.commissionAmount=commissionAmount;
  sale.salespersonId=salesperson.id;
  sale.salespersonName=salesperson.name;
  sale.deliveryStatus=String(x.deliveryStatus||existing?.deliveryStatus||'order_received');
  sale.deliveryNote=String(x.deliveryNote||(existing?existing.deliveryNote:'')||'');
  sale.paymentMethod=paymentMethod;
  sale.payments=normalizedPayments.map(p=>isHavaleMethod(p.method)?{...p,pending:true,collectedAmount:0}:p)
    .concat(promissoryAmount>0?[{method:'Senet',amount:promissoryAmount,accountId:''}]:[]);
  sale.paymentNote=invoicePaymentNote.formatInvoicePaymentNote(sale);
  sale.warehouseId=(deductStock||reserveStock)?warehouseId:'';
  sale.deductStock=deductStock;
  sale.reserveStock=reserveStock;
  sale.stockMode=stockMode;
  sale.invoiceStatus=normalizeSaleInvoiceStatus(x.invoiceStatus);
  sale.invoiceNumber=sale.invoiceStatus==='issued'?String(x.invoiceNumber||'').trim():'';
  sale.invoiceDate=sale.invoiceStatus==='issued'?String(x.invoiceDate||x.date||''):'';
  sale.invoiceIssuedAt=sale.invoiceStatus==='issued'?new Date().toISOString():'';
  // Kurumsal bilgisi varsa varsayılan kurumsal; aksi halde bireysel
  const hasCorp=customerHasCorporateBilling(customer);
  const billingRaw=String(x.billingParty||'').trim();
  let billingPartyPrefer=billingRaw==='corporate'?'corporate':billingRaw==='individual'?'individual':(hasCorp&&String(customer.invoiceType||'')==='corporate'?'corporate':'individual');
  if(billingPartyPrefer==='corporate'&&!hasCorp){
    return res.status(400).json({error:'Kurumsal fatura seçildi ancak müşteride firma / VKN bilgisi yok. Müşteri kartına kurumsal bilgileri ekleyin.'});
  }
  // Kurumsal müşteride seçim yoksa otomatik kurumsal
  if(!billingRaw && hasCorp)billingPartyPrefer='corporate';
  sale.billingParty=billingPartyPrefer;
  const invoiceParty=resolveCustomerInvoiceParty(customer,billingPartyPrefer);
  sale.invoicePartyType=invoiceParty.partyType;
  sale.invoicePartyName=invoiceParty.name;
  const invCfg=s.invoiceIntegration||{};
  if(saleNeedsInvoice(sale.invoiceStatus)||sale.invoiceStatus==='issued'){
    const docTypeHint=qnbSolist.detectDocumentType(invoiceParty,invCfg);
    const alloc=allocateInvoiceNumber(invCfg,docTypeHint,sale.invoiceNumber||'');
    s.invoiceIntegration=invCfg;
    sale.invoiceNumber=alloc.number;
    sale.invoiceType=docTypeHint;
    const invoiceRecord={id:crypto.randomUUID(),saleId:sale.id,reference:ref,customerId:customer.id,customer:{name:invoiceParty.name,phone:invoiceParty.phone,email:invoiceParty.email,taxNumber:invoiceParty.taxNumber,taxNo:invoiceParty.taxNo,tckn:invoiceParty.tckn,taxOffice:invoiceParty.taxOffice,companyName:invoiceParty.companyName,invoiceType:invoiceParty.invoiceType,address:invoiceParty.address,city:invoiceParty.city,district:invoiceParty.district},items:cleanItems.map(i=>({...i,vatRate:Number((s.products||[]).find(p=>String(p.code)===String(i.productCode))?.vatRate||20)})),total,status:sale.invoiceStatus==='issued'?'issued':'pending',invoiceType:'auto',docType:docTypeHint,provider:invCfg.provider||'qnb-solist',providerDocumentId:'',uuid:crypto.randomUUID(),invoiceNumber:alloc.number,invoiceDate:sale.invoiceDate||'',error:'',ublXml:'',paymentNote:sale.paymentNote||'',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
    s.invoiceQueue.push(invoiceRecord);
    sale.invoiceQueueId=invoiceRecord.id;
  }else{
    sale.invoiceQueueId='';
  }

  if(deductStock){
    try{
      for(const item of cleanItems){
        addStockMovement(s,{productCode:item.productCode,warehouseId,type:'sale',quantity:-item.quantity,reference:ref,note:`${customer.name} satışı`,user:currentActor(req)?.name||'Admin'});
      }
    }catch(err){
      return res.status(400).json({error:err.message||'Stoktan düşülemedi'});
    }
  }else if(reserveStock){
    try{
      for(const item of cleanItems){
        adjustReserved(s,{
          productCode:item.productCode,warehouseId,quantity:item.quantity,type:'reserve',
          reference:ref,note:`${customer.name} satışı · rezerv`,user:currentActor(req)?.name||'Admin'
        });
      }
    }catch(err){
      return res.status(400).json({error:err.message||'Stok rezerve edilemedi'});
    }
  }
  const collections=[];
  for(const p of normalizedPayments){
    if(!isImmediatePayMethod(p.method))continue;
    const collection=financeTx(s,{
      date:x.date,kind:'collection',accountId:p.accountId,customerId:customer.id,amount:p.amount,customerDelta:-p.amount,
      category:p.method,description:`${ref} satış tahsilatı · ${p.method}`,reference:`TAH-${Date.now()}-${collections.length+1}`,
      createdBy:actorName,createdById:actorId
    });
    collection.salespersonId=salesperson.id;
    collection.salespersonName=salesperson.name;
    collections.push(collection);
  }
  if(collections[0])sale.collectionId=collections[0].id;
  sale.collectionIds=collections.map(c=>c.id);

  let promissoryResult=null;
  if(promissoryAmount>0){
    const settings=s.promissorySettings||{};
    const count=Math.min(36,Math.max(1,Math.round(Number(promissoryIn.installments)||settings.defaultInstallments||1)));
    const interval=Math.min(12,Math.max(1,Math.round(Number(promissoryIn.intervalMonths)||settings.intervalMonths||1)));
    const first=new Date(String(promissoryIn.firstDueDate)+'T12:00:00');
    const base=Math.floor((promissoryAmount/count)*100)/100;
    let remaining=Math.round(promissoryAmount*100)/100;
    const planId=crypto.randomUUID(),notes=[];
    const printNo=allocateSenetPrintNo(s);
    for(let i=0;i<count;i++){
      const due=new Date(first);due.setMonth(due.getMonth()+i*interval);
      const amount=i===count-1?Math.round(remaining*100)/100:base;
      remaining=Math.round((remaining-amount)*100)/100;
      notes.push({
        id:crypto.randomUUID(),planId,
        serial:`${settings.prefix||'ATAK'}-${Date.now().toString().slice(-8)}-${String(i+1).padStart(2,'0')}`,
        printNo,
        customerId:customer.id,saleId:sale.id,saleReference:ref,
        amount,dueDate:due.toISOString().slice(0,10),
        issueDate:String(x.date||todayISO()),status:'open',
        createdAt:new Date().toISOString(),
        description:String(promissoryIn.description||`${ref} satış senedi`)
      });
    }
    s.promissoryNotes.push(...notes);
    sale.promissoryPlanId=planId;
    sale.promissoryAmount=promissoryAmount;
    sale.promissoryPrintNo=printNo;
    promissoryResult={planId,notes,printUrl:`/web-api/admin/promissory-plan/${planId}/print`};
    audit(s,'Satış senet planı oluşturuldu',customer.name,{planId,total:promissoryAmount,count,ref});
  }

  // Senet kefili: yalnızca istemci açıkça gönderdiyse satışa yaz (müşteri kartından otomatik doldurulmaz)
  try{
    const g=parseGuarantorPayload(x.guarantor);
    if(g)sale.guarantor=g;
  }catch(err){return res.status(400).json({error:err.message||'Kefil bilgisi geçersiz'})}

  sale.needsCompletion=false;
  sale.rapidDraft=false;
  sale.cashPosted=collections.length>0;
  sale.completedAt=new Date().toISOString();
  audit(s,existing?'Rapid satış tamamlandı':'Müşteriye satış yapıldı',customer.name,{total,grossTotal,discountPct,dealer:dealer.name,salesperson:salesperson.name,commissionAmount,paid,payments:sale.payments,promissoryAmount,ref,items:cleanItems.length,hasGuarantor:Boolean(sale.guarantor),completeSaleId:existing?existing.id:''});
  writeStore(s);
  res.json({
    ok:true,sale,collections,collection:collections[0]||null,promissory:promissoryResult,
    docsUrl:`/web-api/admin/sale/${sale.id}/print-docs`,
    balance:customerBalance(s,customer.id)
  });
});

app.post('/web-api/admin/customer-collection',requireAdminOrStaffAny('finance_manage','orders_manage','customers_manage'),(req,res)=>{
  const s=readStore(),x=req.body||{},customer=s.customers.find(c=>c.id===x.customerId);
  if(!customer)return res.status(404).json({error:'Müşteri bulunamadı'});
  const amount=cleanMoney(x.amount);
  if(!amount)return res.status(400).json({error:'Tahsilat tutarı zorunludur'});
  if(!x.accountId)return res.status(400).json({error:'Kasa veya banka seçilmelidir'});
  const acc=s.financeAccounts.find(a=>a.id===x.accountId&&a.active!==false);
  if(!acc)return res.status(400).json({error:'Geçersiz kasa/banka'});
  try{
    branchLock.assertAccountBrandLock(s,currentActor(req),acc,{staffPortal:isStaffPortalReq(req)});
  }catch(err){
    return res.status(400).json({error:err.message||'Şube kilidi'});
  }
  const method=String(x.paymentMethod||'Nakit').trim()||'Nakit';
  if((method==='Kredi Kartı'||isHavaleMethod(method))&&acc.type!=='bank'){
    return res.status(400).json({error:`${method} için hesap Türü Banka olmalı`});
  }
  const desc=String(x.description||(isHavaleMethod(method)?'Banka havalesi tahsilatı':`Aylık ödeme tahsilatı · ${method}`)).slice(0,500);
  const row=financeTx(s,{
    date:x.date||todayISO(),kind:'collection',accountId:String(x.accountId),customerId:customer.id,amount,customerDelta:-amount,
    category:method,description:desc,reference:`TAH-${Date.now()}`,createdBy:currentActor(req)?.name||'Personel'
  });
  row.paymentFor=isHavaleMethod(method)?'pending_havale':'customer_installment';
  let allocation;
  let havaleAlloc={updated:[],remaining:amount};
  const selectedNotes=Array.isArray(x.noteIds)&&x.noteIds.length;
  if(isHavaleMethod(method)&&!selectedNotes){
    havaleAlloc=applyPaymentToPendingHavale(s,customer.id,amount,row.id);
    allocation=havaleAlloc.remaining>0.009?applyPaymentToNotes(s,customer.id,havaleAlloc.remaining,row.id):{updated:[],remaining:0};
  }else if(selectedNotes){
    let left=amount;
    const updated=[];
    for(const nid of x.noteIds.map(String)){
      if(left<=0.009)break;
      const n=(s.promissoryNotes||[]).find(nn=>String(nn.id)===nid&&String(nn.customerId)===String(customer.id));
      if(!n||n.status==='paid')continue;
      const noteAmt=Number(n.amount||0),already=Number(n.paidAmount||0),remain=Math.max(0,noteAmt-already);
      const pay=Math.min(left,remain);
      n.paidAmount=Math.round((already+pay)*100)/100;
      n.paidAt=new Date().toISOString();
      n.lastCollectionId=row.id;
      n.status=n.paidAmount>=noteAmt-0.009?'paid':'partial';
      left=Math.round((left-pay)*100)/100;
      updated.push({id:n.id,serial:n.serial,dueDate:n.dueDate,amount:noteAmt,paidAmount:n.paidAmount,status:n.status,applied:pay});
    }
    allocation={updated,remaining:left};
    if(allocation.remaining>0.009)havaleAlloc=applyPaymentToPendingHavale(s,customer.id,allocation.remaining,row.id);
  }else{
    allocation=applyPaymentToNotes(s,customer.id,amount,row.id);
    if(allocation.remaining>0.009)havaleAlloc=applyPaymentToPendingHavale(s,customer.id,allocation.remaining,row.id);
  }
  row.appliedNotes=allocation.updated;
  row.appliedHavale=havaleAlloc.updated;
  row.saleIds=(havaleAlloc.updated||[]).map(x=>x.saleId);
  audit(s,'Müşteri tahsilatı',customer.name,{amount,accountId:x.accountId,method,notes:allocation.updated.length,havale:(havaleAlloc.updated||[]).length});
  writeStore(s);
  res.json({
    ok:true,row,
    balance:customerBalance(s,customer.id),
    appliedNotes:allocation.updated,
    appliedHavale:havaleAlloc.updated,
    receiptUrl:`/web-api/admin/receipt/${row.id}?size=a5`
  });
});




function isSystemManager(req){
  return actorIsManager(req);
}
function salesPeople(s,req){
  const out=[],seen=new Set();
  const add=(id,name,source,active=true,storeId='',role='')=>{
    name=String(name||'').trim(); if(!active||!name)return;
    const key=name.toLocaleLowerCase('tr-TR'); if(seen.has(key))return; seen.add(key);
    const sid=String(storeId||'');
    const branch=(s.stores||[]).find(st=>String(st.id)===sid);
    out.push({
      id:String(id||key),name,source,storeId:sid,storeName:branch?.name||'',
      brand:branchLock.personBrand({id,role,storeId:sid},s.stores||[])
    });
  };
  peopleForPayroll(s).forEach(x=>add(x.id,x.name,'user',true,x.storeId,x.role));
  (s.staff||[]).forEach(x=>add(x.id,x.name,'staff',x.active!==false,x.storeId,x.role));
  (s.users||[]).forEach(x=>add(x.id,x.name,'user',x.active!==false,x.storeId||'',x.role));
  const current=currentActor(req); if(current)add(current.id,current.name,'session',true,current.storeId||'',current.role);
  return out.sort((a,b)=>a.name.localeCompare(b.name,'tr'));
}
function cancelCollectionInStore(s,collection,actor,reason=''){
  if(!collection||collection.kind!=='collection')throw new Error('Tahsilat bulunamadı');
  if(collection.cancelled)return null;
  const reversal=financeTx(s,{
    date:todayISO(),kind:'collection_cancel',accountId:collection.accountId,customerId:collection.customerId,
    amount:-Number(collection.amount||0),customerDelta:-Number(collection.customerDelta||0),
    category:'Tahsilat İptali',description:`${collection.reference||collection.id} tahsilat iptali${reason?' · '+reason:''}`,
    reference:`IPT-${Date.now()}-${String(collection.id).slice(0,5)}`,createdBy:actor
  });
  reversal.originalTransactionId=collection.id;
  collection.cancelled=true;collection.cancelledAt=new Date().toISOString();collection.cancelledBy=actor;collection.cancelReason=reason;
  return reversal;
}
function relatedSaleCollections(s,sale){
  const ids=new Set([String(sale.collectionId||''),...((sale.collectionIds||[]).map(String))].filter(Boolean));
  return (s.financeTransactions||[]).filter(t=>t.kind==='collection'&&!t.cancelled&&(
    ids.has(String(t.id)) ||
    (sale.reference && String(t.description||'').includes(String(sale.reference)))
  ));
}
function noteRemaining(n){
  return Math.max(0,Math.round((Number(n.amount||0)-Number(n.paidAmount||0))*100)/100);
}
function cancelPromissoryNoteInStore(n,actor,reason=''){
  if(!n||['paid','cancelled'].includes(String(n.status||'')))return false;
  n.status='cancelled';
  n.cancelledAt=new Date().toISOString();
  n.cancelledBy=actor||'';
  n.cancelReason=String(reason||'').slice(0,500);
  return true;
}
/** Senet döküm No. — 1'den başlar, her planda bir numara */
function allocateSenetPrintNo(s){
  s.promissorySettings=s.promissorySettings||{};
  let n=Math.round(Number(s.promissorySettings.nextSenetNo)||1);
  if(!Number.isFinite(n)||n<1)n=1;
  s.promissorySettings.nextSenetNo=n+1;
  return String(n);
}
function ensureNotesHavePrintNo(s,notes,sale){
  const list=Array.isArray(notes)?notes:[];
  if(!list.length){
    if(sale&&Number(sale.promissoryAmount||0)>0.009&&(sale.promissoryPrintNo==null||String(sale.promissoryPrintNo).trim()==='')){
      sale.promissoryPrintNo=allocateSenetPrintNo(s);
      return true;
    }
    return false;
  }
  const existing=list.map(n=>n.printNo!=null&&String(n.printNo).trim()!==''?String(n.printNo).trim():'').find(Boolean)
    ||(sale&&sale.promissoryPrintNo!=null&&String(sale.promissoryPrintNo).trim()!==''?String(sale.promissoryPrintNo).trim():'');
  const no=existing||allocateSenetPrintNo(s);
  let dirty=false;
  for(const n of list){
    if(n.printNo==null||String(n.printNo).trim()===''){n.printNo=no;dirty=true}
  }
  if(sale&&(sale.promissoryPrintNo==null||String(sale.promissoryPrintNo).trim()==='')){sale.promissoryPrintNo=no;dirty=true}
  return dirty||!existing;
}
function linkedPromissoryNotes(s,sale){
  if(!sale)return[];
  const saleId=String(sale.id||'');
  const planId=String(sale.promissoryPlanId||'');
  return(s.promissoryNotes||[]).filter(n=>
    (saleId&&String(n.saleId||'')===saleId)||
    (planId&&String(n.planId||'')===planId)||
    (sale.reference&&String(n.saleReference||'')===String(sale.reference))
  );
}
function cancelPromissoryNotesForSale(s,sale,actor,reason=''){
  let count=0;
  for(const n of linkedPromissoryNotes(s,sale)){
    if(cancelPromissoryNoteInStore(n,actor,reason||`Satış iptali ${sale.reference||sale.id||''}`))count++;
  }
  return count;
}
function enrichPromissoryNote(s,n){
  const sale=(s.financeTransactions||[]).find(t=>t.kind==='sale'&&(
    String(t.id)===String(n.saleId||'')||
    (n.planId&&String(t.promissoryPlanId||'')===String(n.planId))||
    (n.saleReference&&String(t.reference||'')===String(n.saleReference))
  ));
  const remain=noteRemaining(n);
  const orphan=!n.saleId&&!n.saleReference&&!(sale&&sale.id);
  return{
    ...n,
    remain,
    paidAmount:Number(n.paidAmount||0),
    orphan,
    saleId:n.saleId||sale?.id||'',
    saleReference:n.saleReference||sale?.reference||'',
    saleCancelled:Boolean(sale?.cancelled),
    saleTotal:sale?Number(sale.total||0):null,
    linkLabel:orphan?'Satışa bağlı değil':(sale?.cancelled?`Satış iptal · ${sale.reference||''}`:(n.saleReference||sale?.reference||'Satışa bağlı'))
  };
}
function cancelSaleInStore(s,sale,actor,reason=''){
  if(!sale||sale.kind!=='sale')throw new Error('Satış bulunamadı');
  if(sale.cancelled)return {already:true};
  const related=relatedSaleCollections(s,sale);
  related.forEach(c=>cancelCollectionInStore(s,c,actor,`Satış iptali: ${reason}`));
  const notesCancelled=cancelPromissoryNotesForSale(s,sale,actor,`Satış iptali: ${reason}`);
  const reversal=financeTx(s,{
    date:todayISO(),kind:'sale_cancel',customerId:sale.customerId,amount:0,
    customerDelta:-Number(sale.customerDelta||sale.total||0),category:'Satış İptali',
    description:`${sale.reference||sale.id} satış iptali${reason?' · '+reason:''}`,
    reference:`IPT-${sale.reference||Date.now()}`,createdBy:actor
  });
  reversal.originalTransactionId=sale.id;
  if(sale.deductStock&&sale.warehouseId){
    (sale.items||[]).forEach(item=>addStockMovement(s,{
      productCode:item.productCode,warehouseId:sale.warehouseId,type:'sale_cancel',
      quantity:Number(item.quantity||0),reference:reversal.reference,note:`${sale.reference||''} satış iptali`,user:actor
    }));
  }else if(sale.reserveStock&&sale.warehouseId){
    (sale.items||[]).forEach(item=>adjustReserved(s,{
      productCode:item.productCode,warehouseId:sale.warehouseId,quantity:-Number(item.quantity||0),
      type:'reserve_release',reference:reversal.reference,note:`${sale.reference||''} rezerv iptal`,user:actor
    }));
  }
  sale.cancelled=true;sale.cancelledAt=new Date().toISOString();sale.cancelledBy=actor;sale.cancelReason=reason;
  sale.commissionCancelled=true;sale.cancelledCommissionAmount=Number(sale.commissionAmount||0);
  const iq=(s.invoiceQueue||[]).find(x=>String(x.saleId)===String(sale.id));
  if(iq&&iq.status!=='issued'){iq.status='cancelled';iq.error='Satış iptal edildi';iq.updatedAt=new Date().toISOString()}
  return {already:false,linkedCollections:related.length,notesCancelled,stockRestored:Boolean((sale.deductStock||sale.reserveStock)&&sale.warehouseId)};
}
function normalizeSaleEditItems(s,items){
  const clean=(Array.isArray(items)?items:[]).filter(i=>String(i.productCode||'').trim()&&Number(i.quantity)>0).map(i=>{
    const qty=Math.max(1,Math.round(Number(i.quantity)||1));
    const unitPrice=cleanMoney(i.unitPrice);
    const productCode=String(i.productCode||'').trim();
    const product=(s.products||[]).find(p=>String(p.code)===productCode);
    const itemCode=String(i.itemCode||product?.itemCode||'').trim();
    const materialCode=String(i.materialCode||product?.searchName||product?.code||i.productName||productCode).trim();
    const unitCost=normalizeNumber(i.unitCost!=null?i.unitCost:(product?.purchasePrice||0));
    const vatRate=Number(i.vatRate!=null?i.vatRate:(product?.vatRate!=null?product.vatRate:20))||20;
    return{
      productCode,itemCode,materialCode,productName:materialCode,
      brand:String(i.brand||product?.brand||'').trim(),
      quantity:qty,unitPrice,total:Math.round(qty*unitPrice*100)/100,
      vatRate,
      unitCost,
      costTotal:Math.round(qty*unitCost*100)/100,
      costMissing:unitCost<=0
    };
  });
  if(!clean.length)throw new Error('En az bir ürün gerekli');
  return clean;
}
function applySaleEditInStore(s,sale,patch={},actor='Yönetici',reason=''){
  if(!sale||sale.kind!=='sale')throw new Error('Satış bulunamadı');
  if(sale.cancelled)throw new Error('İptal edilmiş satış düzenlenemez');
  const before={
    items:JSON.parse(JSON.stringify(sale.items||[])),
    grossTotal:Number(sale.grossTotal||sale.total||0),
    discountPct:Number(sale.discountPct||0),
    discountAmount:Number(sale.discountAmount||0),
    total:Number(sale.total||0),
    customerDelta:Number(sale.customerDelta||sale.total||0),
    commissionPct:Number(sale.commissionPct||0),
    commissionAmount:Number(sale.commissionAmount||0),
    payments:JSON.parse(JSON.stringify(sale.payments||[])),
    description:sale.description||'',
    paymentMethod:sale.paymentMethod||''
  };
  const cleanItems=normalizeSaleEditItems(s,patch.items!=null?patch.items:sale.items);
  let grossTotal=Math.round(cleanItems.reduce((a,i)=>a+i.total,0)*100)/100;
  const discountPct=Math.min(100,Math.max(0,Number(patch.discountPct!=null?patch.discountPct:sale.discountPct)||0));
  const total=Math.round((grossTotal*(1-discountPct/100))*100)/100;
  const discountAmount=Math.round((grossTotal-total)*100)/100;
  const commissionPct=Number(sale.commissionPct||0);
  const commissionAmount=Math.round((total*commissionPct/100)*100)/100;

  let payments=Array.isArray(patch.payments)?patch.payments:null;
  if(!payments){
    payments=(sale.payments||[]).map(p=>({method:String(p.method||''),amount:cleanMoney(p.amount),accountId:String(p.accountId||'')}));
  }else{
    payments=payments.map(p=>({method:String(p.method||'').trim(),amount:cleanMoney(p.amount),accountId:String(p.accountId||'')})).filter(p=>p.amount>0&&p.method);
  }
  const allocated=Math.round(payments.reduce((a,p)=>a+p.amount,0)*100)/100;
  if(total>0 && Math.abs(allocated-total)>0.009){
    throw new Error(`Ödeme dağılımı net tutara eşit olmalı. Net: ${total}, Dağıtılan: ${allocated}`);
  }
  for(const p of payments){
    if(isImmediatePayMethod(p.method)||isHavaleMethod(p.method)){
      if(!p.accountId)throw new Error(`${p.method} için kasa/banka seçilmelidir`);
      const acc=s.financeAccounts.find(a=>a.id===p.accountId&&a.active!==false);
      if(!acc)throw new Error(`${p.method} hesabı geçersiz`);
      if((p.method==='Kredi Kartı'||isHavaleMethod(p.method))&&acc.type!=='bank'){
        throw new Error(`${p.method} için hesap Türü Banka olmalı (Ayarlar → Kasa ve Banka)`);
      }
    }
  }

  // Stok farkı
  if(sale.deductStock&&sale.warehouseId){
    const oldMap=new Map(),newMap=new Map();
    (before.items||[]).forEach(i=>oldMap.set(String(i.productCode),(oldMap.get(String(i.productCode))||0)+Number(i.quantity||0)));
    cleanItems.forEach(i=>newMap.set(String(i.productCode),(newMap.get(String(i.productCode))||0)+Number(i.quantity||0)));
    const codes=new Set([...oldMap.keys(),...newMap.keys()]);
    for(const code of codes){
      const diff=(newMap.get(code)||0)-(oldMap.get(code)||0); // + means more sold → stock down
      if(!diff)continue;
      if(diff>0){
        const stockRow=currentStock(s,code,sale.warehouseId);
        const available=Number(stockRow?.quantity||0)-Number(stockRow?.reserved||0);
        if(available<diff)throw new Error(`${code} için depoda yalnızca ${Math.max(0,available)} adet satılabilir stok var`);
        addStockMovement(s,{productCode:code,warehouseId:sale.warehouseId,type:'sale',quantity:-diff,reference:sale.reference||sale.id,note:`Satış düzenleme · ${reason}`,user:actor});
      }else{
        addStockMovement(s,{productCode:code,warehouseId:sale.warehouseId,type:'sale_cancel',quantity:-diff,reference:sale.reference||sale.id,note:`Satış düzenleme iade · ${reason}`,user:actor});
      }
    }
  }

  // Eski nakit/kart tahsilatlarını iptal et; havale Ödemeler ekranından tahsil edilir
  const oldCollections=relatedSaleCollections(s,sale);
  oldCollections.forEach(c=>cancelCollectionInStore(s,c,actor,`Satış düzenleme: ${reason}`));
  const oldHavale=(sale.payments||[]).filter(p=>isHavaleMethod(p.method));
  for(const p of payments){
    if(!isHavaleMethod(p.method))continue;
    const prev=oldHavale.find(x=>String(x.accountId||'')===String(p.accountId||''))||oldHavale[0];
    if(prev){
      p.collectedAmount=Math.min(p.amount,Math.round(Number(prev.collectedAmount||0)*100)/100);
      p.lastCollectionId=prev.lastCollectionId||'';
      p.pending=p.collectedAmount<p.amount-0.009;
    }else{
      p.pending=true;p.collectedAmount=0;
    }
  }
  const collections=[];
  for(const p of payments){
    if(!isImmediatePayMethod(p.method))continue;
    const collection=financeTx(s,{
      date:sale.date||todayISO(),kind:'collection',accountId:p.accountId,customerId:sale.customerId,
      amount:p.amount,customerDelta:-p.amount,category:p.method,
      description:`${sale.reference||sale.id} satış tahsilatı · ${p.method} (düzenleme)`,
      reference:`TAH-${Date.now()}-${collections.length+1}`,createdBy:actor
    });
    collections.push(collection);
  }

  // Cari: satışın customerDelta'sı güncellenir (bakiye toplamı bundan hesaplanır).
  // Eski tahsilat iptali + yeni tahsilatlar kasa/banka ve cariyi dengeler.
  sale.items=cleanItems;
  sale.grossTotal=grossTotal;
  sale.discountPct=discountPct;
  sale.discountAmount=discountAmount;
  sale.total=total;
  sale.customerDelta=total;
  sale.commissionPct=commissionPct;
  sale.commissionAmount=commissionAmount;
  sale.payments=payments;
  sale.paymentMethod=payments.map(p=>p.method).join(' + ')||sale.paymentMethod||'';
  sale.description=String(patch.description!=null?patch.description:sale.description||'');
  sale.collectionId=collections[0]?.id||'';
  sale.collectionIds=collections.map(c=>c.id);
  sale.editedAt=new Date().toISOString();
  sale.editedBy=actor;
  sale.editReason=reason;
  sale.editHistory=Array.isArray(sale.editHistory)?sale.editHistory:[];
  sale.editHistory.unshift({at:sale.editedAt,by:actor,reason,before:{total:before.total,items:before.items.length,payments:before.payments},after:{total,items:cleanItems.length,payments:payments.length}});

  // Senet senkronu: düzenlemede senet tutarı değişince açık (ödenmemiş) senetleri güncelle
  const senetPay=Math.round(payments.filter(p=>/senet/i.test(String(p.method||''))).reduce((a,p)=>a+Number(p.amount||0),0)*100)/100;
  const linkedNotes=linkedPromissoryNotes(s,sale);
  let notesCancelled=0;
  for(const n of linkedNotes){
    if(String(n.status)==='paid')continue;
    if(cancelPromissoryNoteInStore(n,actor,`Satış düzenleme: ${reason}`))notesCancelled++;
  }
  if(senetPay>0.009){
    const settings=s.promissorySettings||{};
    const planId=sale.promissoryPlanId||crypto.randomUUID();
    const firstDue=linkedNotes.find(n=>n.dueDate)?.dueDate||new Date(Date.now()+Number(settings.firstDueDays||30)*86400000).toISOString().slice(0,10);
    const printNo=allocateSenetPrintNo(s);
    const note={
      id:crypto.randomUUID(),planId,
      serial:`${settings.prefix||'ATAK'}-${Date.now().toString().slice(-8)}-01`,
      printNo,
      customerId:sale.customerId,saleId:sale.id,saleReference:sale.reference||'',
      amount:senetPay,dueDate:firstDue,issueDate:String(sale.date||todayISO()),
      status:'open',createdAt:new Date().toISOString(),
      description:`${sale.reference||''} satış senedi (düzenleme)`,source:'sale_edit'
    };
    s.promissoryNotes.push(note);
    sale.promissoryPlanId=planId;
    sale.promissoryAmount=senetPay;
    sale.promissoryPrintNo=printNo;
  }else{
    sale.promissoryAmount=0;
  }

  const iq=(s.invoiceQueue||[]).find(x=>String(x.saleId)===String(sale.id));
  if(iq&&iq.status!=='issued'){
    iq.items=cleanItems.map(i=>({...i,vatRate:Number((s.products||[]).find(p=>String(p.code)===String(i.productCode))?.vatRate||20)}));
    iq.total=total;iq.updatedAt=new Date().toISOString();
  }
  return {before,after:{items:cleanItems,grossTotal,discountPct,discountAmount,total,commissionAmount,payments,description:sale.description,promissoryAmount:sale.promissoryAmount||0},collections:collections.length,notesCancelled};
}



app.post('/web-api/admin/customer/:id/note',requireAdmin,(req,res)=>{
  const s=readStore(),row=(s.customers||[]).find(c=>String(c.id)===String(req.params.id));
  if(!row)return res.status(404).json({error:'Müşteri bulunamadı'});
  row.note=String(req.body?.note||'').slice(0,2000);row.updatedAt=new Date().toISOString();
  audit(s,'Müşteri notu güncellendi',row.name,{note:row.note});writeStore(s);
  res.json({ok:true,row:{...row,balance:customerBalance(s,row.id)}});
});


app.get('/web-api/admin/sales-tracking',requireAdminOrStaffAny('screen_sales_tracking','orders_manage','screen_sales_center'),(req,res)=>{
  const s=readStore();
  const closedGhosts=rapidSalesCatalog.suppressReimportedCancelledRapidDrafts(s.financeTransactions||[]);
  if(closedGhosts) writeStore(s);
  const customerMap=new Map((s.customers||[]).map(c=>[String(c.id),c]));
  const actor=currentActor(req);
  const canAll=actorCanSeeAllStaffSales(req)||!isStaffPortalReq(req);
  let rows=(s.financeTransactions||[]).filter(t=>t.kind==='sale'&&!t.cancelled);
  if(!canAll)rows=rows.filter(t=>txBelongsToActor(t,actor));
  rows=rows.map(t=>{
      const c=customerMap.get(String(t.customerId))||{};
      return {
        id:t.id,reference:t.reference||'',date:t.date||'',dealerId:t.dealerId||'',dealerName:t.dealerName||'',
        salespersonId:t.salespersonId||'',salespersonName:t.salespersonName||t.createdBy||'',
        customerId:t.customerId||'',customerName:c.name||'',customerPhone:c.phone||'',customerNote:c.note||'',
        total:saleAmount(t),items:t.items||[],deliveryStatus:t.deliveryStatus||'order_received',
        deliveryNote:t.deliveryNote||'',invoiceStatus:t.invoiceStatus||'pending',
        deductStock:Boolean(t.deductStock),reserveStock:Boolean(t.reserveStock),
        stockMode:t.stockMode||(t.deductStock?'deduct':(t.reserveStock?'reserve':'none')),
        warehouseId:t.warehouseId||'',createdAt:t.createdAt||'',
        needsCompletion:rapidSalesCatalog.isOpenRapidSale(t),rapidDraft:Boolean(t.rapidDraft),
        rapidSalesId:t.rapidSalesId||'',source:t.source||''
      }
    })
    .sort((a,b)=>String(b.createdAt||b.date).localeCompare(String(a.createdAt||a.date)));
  res.json({ok:true,rows});
});

const RAPID_PULL_TTL_MS=15*60*1000;
const rapidSalesPullCache=new Map();
function rememberRapidPull(parsed, meta){
  const token=crypto.randomBytes(16).toString('hex');
  rapidSalesPullCache.set(token,{parsed,meta:meta||{},at:Date.now()});
  if(rapidSalesPullCache.size>40){
    const now=Date.now();
    for(const [k,v] of rapidSalesPullCache){
      if(now-v.at>RAPID_PULL_TTL_MS) rapidSalesPullCache.delete(k);
    }
  }
  return token;
}
function takeRapidPull(token){
  const row=rapidSalesPullCache.get(String(token||''));
  if(!row) return null;
  if(Date.now()-row.at>RAPID_PULL_TTL_MS){
    rapidSalesPullCache.delete(String(token||''));
    return null;
  }
  return row;
}
function saveRapidOktaTokens(s, tokens){
  if(!tokens || !(tokens.access_token || tokens.accessToken)) return false;
  s.invoiceIntegration=s.invoiceIntegration||{};
  s.invoiceIntegration.rapid360=d365Auth.persistTokens(s.invoiceIntegration.rapid360||{}, tokens);
  return true;
}
async function startRapidOktaChallenge(req, s){
  const body=req.body||{};
  const rapid=(s.invoiceIntegration||{}).rapid360||{};
  const okta=d365Auth.publicAuth(rapid);
  return d365Auth.startWebOnlyLogin({
    rapid,
    loginHint:body.loginHint||body.username||okta.lastUser||okta.account||d365Auth.DEFAULT_ACCOUNT,
    company:body.company,
    store:body.store||body.magaza||'340334',
    startDate:body.startDate,
    endDate:body.endDate
  });
}
function parseRapid360SalesUpload(file){
  if(!file||!file.buffer)throw new Error('XML dosyası seçilmedi');
  const name=String(file.originalname||'').toLowerCase();
  const buf=file.buffer;
  if(/\.(xlsx|xls)$/.test(name)||(buf[0]===0x50&&buf[1]===0x4b)){
    const wb=XLSX.read(buf,{type:'buffer'});
    const records=rapidSalesXml.recordsFromXlsxWorkbook(wb,XLSX);
    return {sales:rapidSalesXml.extractSalesFromRecords(records),format:'xlsx',recordCount:records.length};
  }
  const text=rapidSalesXml.decodeBuffer(buf);
  const out=rapidSalesXml.extractSales(text);
  return out;
}
function emptyRapidSalesError(parsed, fileMode, extra){
  const cancelled=Number(parsed && parsed.cancelledCount||0);
  if(cancelled) return `${fileMode?'XML okundu':'Rapid360'}: ${cancelled} satış İPTAL işaretli, aktarılacak kayıt yok.`;
  const magaza=String(extra&&extra.store||'340334').trim()||'340334';
  const start=String(extra&&extra.startDate||'').slice(0,10);
  const end=String(extra&&extra.endDate||'').slice(0,10);
  const when=start?` ${start}${end&&end!==start?`–${end}`:''}`:'';
  return fileMode
    ? 'XML içinde satış siparişi bulunamadı. Rapid360 Detaylı satış bilgileri XML dosyasını seçin (SiparisNo öznitelik olarak gelir).'
    : `Rapid360 yanıtında satış yok. Mağaza ${magaza} ATAK${when}. Tarihi genişletin veya XML yükleyin.`;
}
function rapidDealerIsFurniture(dealer){
  return /istikbal/i.test(String(dealer&&(dealer.id||dealer.name)||''));
}
function rapidPublicCategories(s){
  ensureDynamicsCoreCategories(s);
  return (s.categories||[])
    .filter(c=>c&&c.active!==false)
    .map(c=>({id:c.id,name:c.name}))
    .sort((a,b)=>{
      if(String(a.name).toLocaleLowerCase('tr-TR')==='diğer')return 1;
      if(String(b.name).toLocaleLowerCase('tr-TR')==='diğer')return -1;
      return String(a.name).localeCompare(String(b.name),'tr');
    });
}
function collectRapidMissingProducts(s, parsed, dealer){
  const skip=new Set((parsed.sales||[]).filter(sale=>rapidSaleDuplicate(s,sale.salesId)).map(sale=>String(sale.salesId||'').trim()).filter(Boolean));
  const furniture=rapidDealerIsFurniture(dealer);
  return rapidSalesCatalog.collectMissingProducts(parsed, s.products, {
    skipSalesIds:skip,
    furniture,
    suggestCategoryId:(hint)=>dynamicsSuggestedCategoryId(s, hint)
  });
}
function createRapidMissingProducts(s, missing, {dealer, categoryMap, categoryId}={}){
  const furniture=rapidDealerIsFurniture(dealer);
  const map=rapidSalesCatalog.parseCategoryMap(categoryMap);
  const fallback=String(categoryId||'').trim();
  const valid=new Set((s.categories||[]).filter(c=>c&&c.active!==false).map(c=>String(c.id)));
  const created=[];
  for(const item of missing||[]){
    if(rapidSalesCatalog.findCatalogProduct(s.products, item)) continue;
    let cat=rapidSalesCatalog.lookupCategory(map, item, fallback || item.categoryId || item.suggestedCategoryId);
    if(furniture && !cat){
      cat=dynamicsSuggestedCategoryId(s, `mobilya ${item.name||''} ${item.itemCode||''}`);
    }
    if(!cat || !valid.has(String(cat))){
      throw new Error(`${missing.length} yeni ürünün kategorisi eksik — tabloda her ürüne kategori seçin`);
    }
    const name=String(item.name||item.itemCode||item.key||'').trim();
    const code=String(item.itemCode||name).trim();
    const product=sanitizeProduct({
      code,
      name:name||code,
      itemCode:String(item.itemCode||code).trim(),
      searchName:name||code,
      dynamicsProductId:String(item.itemCode||'').trim(),
      brand:furniture?'İstikbal':dynamicsBrand(name, item.itemCode),
      category:cat,
      purchasePrice:0,
      stock:0,
      active:true,
      tags:furniture?['rapid360','auto-created','istikbal']:['rapid360','auto-created']
    });
    s.products.unshift(product);
    created.push(product.code);
  }
  return created;
}
function buildRapidSalesPreview(s, parsed, dealer){
  ensureDynamicsCoreCategories(s);
  const missingProducts=collectRapidMissingProducts(s, parsed, dealer);
  const rows=(parsed.sales||[]).map(sale=>{
    const customer=matchRapidCustomer(s,sale.custAccount,sale.custName,sale.tckn);
    const duplicate=rapidSaleDuplicate(s,sale.salesId);
    const cancelledInAtak=rapidSalesCatalog.isRapidSaleCancelledInAtak(s.financeTransactions||[],sale.salesId);
    const items=mapRapidSaleItems(s,sale);
    return{
      salesId:sale.salesId,
      date:sale.orderDate||sale.invoiceDate||'',
      invoiceDate:sale.invoiceDate||'',
      invoiceNumber:sale.invoiceNumber||'',
      custAccount:sale.custAccount||'',
      customerName:sale.custName||'',
      customerStatus:customer?'existing':'new',
      store:sale.store||'',
      webOrder:!!sale.webOrder,
      eInvoice:!!sale.eInvoice,
      itemCount:items.length,
      unmatchedItems:items.filter(i=>i.unmatched).length,
      total:sale.total||0,
      paymentMethod:(sale.payments||[]).map(p=>p.method).filter(Boolean).join(' + ')||'',
      duplicate,
      cancelledInAtak,
      skip:!items.length||duplicate
    };
  });
  return {
    ok:true,
    format:parsed.format||'xml',
    count:rows.length,
    cancelled:Number(parsed.cancelledCount||0),
    importable:rows.filter(r=>!r.skip).length,
    duplicate:rows.filter(r=>r.duplicate).length,
    customersNew:rows.filter(r=>r.customerStatus==='new'&&!r.duplicate).length,
    missingProductCount:missingProducts.length,
    missingProducts,
    categories:rapidPublicCategories(s),
    needsProductCategories:missingProducts.length>0,
    rows
  };
}
function pickRapidDealer(s, dealerId){
  return (s.dealerSettings||[]).find(d=>String(d.id)===String(dealerId||'atak-beko')&&d.active!==false)
    ||(s.dealerSettings||[]).find(d=>d.active!==false);
}
function applyRapidSalesImport(s, parsed, {dealer, actorName, actorId, source, categoryMap, categoryId, salesIds}={}){
  rapidSalesCatalog.suppressReimportedCancelledRapidDrafts(s.financeTransactions||[]);
  const live=source==='rapid360-pull';
  const label=live?'Rapid360 Aktar':'Rapid360 XML';
  const wanted=rapidSalesCatalog.parseSalesIds(salesIds);
  if(salesIds!=null && salesIds!=='' && !wanted.length){
    throw new Error('Aktarılacak satış seçilmedi');
  }
  if(wanted.length){
    parsed=rapidSalesCatalog.filterSalesByIds(parsed, wanted);
    if(!(parsed.sales||[]).length) throw new Error('Seçilen satışlar bu listede yok');
  }
  let imported=0,skippedDuplicate=0,skippedEmpty=0,customersCreated=0,customersUpdated=0;
  const importedSales=[];
  const errors=[];
  ensureDynamicsCoreCategories(s);
  const missing=collectRapidMissingProducts(s, parsed, dealer);
  const productsCreatedList=createRapidMissingProducts(s, missing, {dealer, categoryMap, categoryId});
  const productsCreated=productsCreatedList.length;
  for(const src of parsed.sales||[]){
    const before=matchRapidCustomer(s,src.custAccount,src.custName,src.tckn);
    const beforeName=before?String(before.name||''):'';
    const {customer,created}=ensureRapidCustomer(s,src);
    if(created)customersCreated++;
    else if(beforeName && beforeName!==String(customer.name||''))customersUpdated++;
    if(rapidSaleDuplicate(s,src.salesId)){skippedDuplicate++;continue}
    const items=mapRapidSaleItems(s,src);
    if(!items.length){skippedEmpty++;continue}
    const total=Math.round((src.total||items.reduce((a,i)=>a+Number(i.total||0),0))*100)/100;
    const ref=String(src.salesId||'').trim();
    const date=src.orderDate||src.invoiceDate||todayISO();
    const row=financeTx(s,{
      date,kind:'sale',accountId:'',customerId:customer.id,amount:0,customerDelta:0,
      category:'Ürün Satışı',description:`${label} · ${ref}`,reference:ref,
      createdBy:actorName,createdById:actorId
    });
    const commissionPct=Number(dealer.commissionPct||0);
    const commissionAmount=Math.round((total*commissionPct/100)*100)/100;
    const impliedCost=Math.round((total/(1+Number(dealer.marginDividePct||0)/100))*100)/100;
    const payLabel=(src.payments||[]).map(p=>p.method).filter(Boolean).join(' + ')||'Rapid360';
    row.items=items.map(({unmatched,...rest})=>rest);
    row.grossTotal=total;
    row.discountPct=0;
    row.discountAmount=0;
    row.total=total;
    row.dealerId=dealer.id;
    row.dealerName=dealer.name;
    row.marginDividePct=Number(dealer.marginDividePct||0);
    row.impliedCost=impliedCost;
    row.commissionPct=commissionPct;
    row.commissionAmount=commissionAmount;
    const sp=matchRapidSalesperson(s,src.salespersonName);
    row.salespersonId=sp?.id||actorId;
    row.salespersonName=src.salespersonName||sp?.name||actorName||'Rapid360';
    row.deliveryNote=live?'Rapid360 canlı aktarım':(src.webOrder?'Rapid360 web siparişi':'Rapid360 XML aktarım');
    row.paymentMethod=payLabel;
    row.payments=(src.payments||[]).filter(p=>Number(p.amount)>0).map(p=>({method:p.method,amount:cleanMoney(p.amount),accountId:'',imported:true,rawMethod:p.rawMethod||'',dueDate:p.dueDate||'',installments:p.installments||0}));
    row.warehouseId='';
    row.deductStock=false;
    row.reserveStock=false;
    row.stockMode='none';
    row.billingParty='individual';
    row.rapidSalesId=ref;
    row.rapidCustAccount=src.custAccount||'';
    row.rapidStore=src.store||'';
    row.source=source||'rapid360-xml';
    rapidSalesCatalog.markImportedSaleDraft(row, src);
    importedSales.push({id:row.id,rapidSalesId:ref,customerId:customer.id,customerName:customer.name||'',total,date});
    imported++;
  }
  return {imported,skippedDuplicate,skippedEmpty,customersCreated,customersUpdated,productsCreated,errors,importedSales};
}
function rapidSaleDuplicate(s,salesId){
  return rapidSalesCatalog.isRapidSaleAlreadyImported(s.financeTransactions||[],salesId);
}
function matchRapidSalesperson(s,name){
  const n=String(name||'').trim().toLocaleLowerCase('tr-TR');
  if(!n)return null;
  const staff=(s.staff||[]).find(x=>x.active!==false&&String(x.name||'').trim().toLocaleLowerCase('tr-TR')===n);
  if(staff)return {id:staff.userId||staff.id,name:staff.name};
  const user=(s.users||[]).find(x=>x.active!==false&&String(x.name||'').trim().toLocaleLowerCase('tr-TR')===n);
  if(user)return {id:user.id,name:user.name};
  return null;
}
function matchRapidCustomer(s,account,name,tckn){
  const acc=String(account||'').trim().toLocaleLowerCase('tr-TR');
  const nm=String(name||'').trim().toLocaleLowerCase('tr-TR');
  const tc=String(tckn||'').replace(/\D/g,'');
  const list=(s.customers||[]).filter(c=>c.active!==false&&!c.deletedAt);
  if(tc.length===11){
    const hit=list.find(c=>String(c.tckn||'').replace(/\D/g,'')===tc);
    if(hit)return hit;
  }
  if(acc){
    const hit=list.find(c=>String(c.rapidCustAccount||c.customerCode||'').trim().toLocaleLowerCase('tr-TR')===acc);
    if(hit)return hit;
  }
  if(nm && /\s/.test(String(name||'').trim())){
    const hit=list.find(c=>String(c.name||'').trim().toLocaleLowerCase('tr-TR')===nm);
    if(hit)return hit;
  }
  return null;
}
function fillRapidCustomer(row,sale){
  const parts=personName.normalizePersonName({
    firstName:sale.firstName||row.firstName,
    lastName:sale.lastName||row.lastName,
    name:rapidSalesXml.betterPersonName(row.name,sale.custName)
  });
  if(parts.name)row.name=parts.name;
  row.firstName=parts.firstName||row.firstName||'';
  row.lastName=parts.lastName||row.lastName||'';
  if(sale.custAccount&&!row.rapidCustAccount)row.rapidCustAccount=sale.custAccount;
  if(sale.custAccount&&!row.customerCode)row.customerCode=sale.custAccount;
  if(sale.tckn&&!row.tckn)row.tckn=String(sale.tckn).replace(/\D/g,'');
  if(sale.email&&!row.email)row.email=String(sale.email).trim();
  const phone=customerExcel.extractBestPhone([sale.phone])||customerExcel.normalizePhone(sale.phone||'');
  if(phone&&!row.phone)row.phone=phone;
  if(sale.address&&(!row.address||row.address==='Rapid360 satış aktarımı'))row.address=String(sale.address).trim();
  if(sale.city&&(!row.city||row.city==='İstanbul'))row.city=String(sale.city).trim();
  if(sale.district&&(!row.district||row.district==='Sarıyer'))row.district=String(sale.district).trim();
  if(sale.companyName&&!row.companyName)row.companyName=String(sale.companyName).trim();
  if(sale.taxOffice&&!row.taxOffice)row.taxOffice=String(sale.taxOffice).trim();
  const tax=String(sale.taxNo||'').replace(/\D/g,'');
  if(tax.length===10&&!row.taxNo){
    row.taxNo=tax;
    if(!row.invoiceType||row.invoiceType==='individual')row.invoiceType=row.companyName?'corporate':'individual';
  }
  if(row.deliverySameAsBilling!==false){
    row.deliveryCity=row.city;
    row.deliveryDistrict=row.district;
    row.deliveryAddress=row.address;
  }
  row.updatedAt=new Date().toISOString();
  return row;
}
function ensureRapidCustomer(s,sale){
  const existing=matchRapidCustomer(s,sale.custAccount,sale.custName,sale.tckn);
  if(existing){
    fillRapidCustomer(existing,sale);
    return {customer:existing,created:false};
  }
  const city=String(sale.city||'İstanbul').trim()||'İstanbul';
  const district=String(sale.district||'Sarıyer').trim()||'Sarıyer';
  const address=String(sale.address||'Rapid360 satış aktarımı').trim()||'Rapid360 satış aktarımı';
  const tax=String(sale.taxNo||'').replace(/\D/g,'');
  const companyName=String(sale.companyName||'').trim();
  const phone=customerExcel.extractBestPhone([sale.phone])||customerExcel.normalizePhone(sale.phone||'')||'';
  const parts=personName.normalizePersonName({firstName:sale.firstName,lastName:sale.lastName,name:sale.custName||companyName||sale.custAccount||'Rapid360 müşteri'});
  const row={
    id:crypto.randomUUID(),
    name:parts.name||String(sale.custName||companyName||sale.custAccount||'Rapid360 müşteri').trim(),
    firstName:parts.firstName||'',
    lastName:parts.lastName||'',
    phone,
    email:String(sale.email||'').trim(),
    taxNo:tax.length===10?tax:'',
    tckn:String(sale.tckn||'').replace(/\D/g,''),
    city,district,address,
    deliverySameAsBilling:true,deliveryCity:city,deliveryDistrict:district,deliveryAddress:address,
    invoiceType:tax.length===10&&companyName?'corporate':'individual',
    companyName:tax.length===10?companyName:'',
    taxOffice:String(sale.taxOffice||'').trim(),
    rapidCustAccount:String(sale.custAccount||'').trim(),
    customerCode:sale.custAccount?customerCode.normalizeCustomerCode(sale.custAccount):customerCode.allocate(s,''),
    note:sale.custAccount?`Rapid360 müşteri hesabı: ${sale.custAccount}`:'Rapid360 XML aktarım',
    source:'rapid360-xml',
    active:true,
    createdAt:new Date().toISOString(),
    updatedAt:new Date().toISOString()
  };
  s.customers.push(row);
  return {customer:row,created:true};
}
function mapRapidSaleItems(s,sale){
  return (sale.lines||[]).map((line,i)=>{
    const product=dynamicsExistingProduct(s,{itemCode:line.itemCode,searchName:line.name,dynamicsProductId:line.itemCode});
    const qty=Math.max(1,Math.round(Number(line.quantity)||1));
    const unitPrice=cleanMoney(line.unitPrice||line.total);
    const total=cleanMoney(line.total||qty*unitPrice);
    const unitCost=normalizeNumber(product?.purchasePrice||0);
    const vatRate=Number(product?.vatRate!=null?product.vatRate:20)||20;
    const productCode=String(product?.code||line.itemCode||`R360-${sale.salesId||'x'}-${i+1}`).trim();
    const materialCode=String(product?.searchName||product?.code||line.name||productCode).trim();
    return{
      productCode,itemCode:String(line.itemCode||product?.itemCode||'').trim(),materialCode,
      productName:materialCode,brand:String(product?.brand||'').trim(),
      quantity:qty,unitPrice,total,vatRate,unitCost,
      costTotal:Math.round(qty*unitCost*100)/100,
      costMissing:unitCost<=0,
      unmatched:!product
    };
  }).filter(i=>i.productCode);
}
function rapidSalesPerm(req,res,next){
  return requireAdminOrStaffAny('orders_manage','screen_sales_center','screen_sales_tracking')(req,res,next);
}
app.post('/web-api/admin/rapid360-sales-preview',rapidSalesPerm,excelFile,(req,res)=>{
  try{
    const parsed=parseRapid360SalesUpload(req.file);
    if(!parsed.sales.length) return res.status(400).json({error:emptyRapidSalesError(parsed,true)});
    const s=readStore();
    const dealer=pickRapidDealer(s,req.body?.dealerId);
    const preview=buildRapidSalesPreview(s,parsed,dealer);
    writeStore(s);
    res.json(preview);
  }catch(e){
    res.status(400).json({error:e.message||'XML okunamadı'});
  }
});
app.post('/web-api/admin/rapid360-sales-import',rapidSalesPerm,excelFile,(req,res)=>{
  try{
    const parsed=parseRapid360SalesUpload(req.file);
    if(!parsed.sales.length) return res.status(400).json({error:emptyRapidSalesError(parsed,true)});
    const s=readStore();
    const dealer=pickRapidDealer(s,req.body?.dealerId);
    if(!dealer)return res.status(400).json({error:'Satış bayisi bulunamadı (Atak Beko).'});
    const actor=currentActor(req);
    const stats=applyRapidSalesImport(s,parsed,{
      dealer,actorName:actor?.name||'Admin',actorId:actor?.id||'',source:'rapid360-xml',
      categoryMap:req.body?.categoryMap,categoryId:req.body?.categoryId,salesIds:req.body?.salesIds
    });
    audit(s,'Rapid360 XML satış aktarıldı',`${stats.imported} satış`,stats);
    writeStore(s);
    res.json({ok:true,...stats});
  }catch(e){
    res.status(400).json({error:e.message||'Aktarım başarısız'});
  }
});
app.post('/web-api/admin/rapid360-sales-pull',rapidSalesPerm,async(req,res)=>{
  try{
    const body=req.body||{};
    const magaza=rapidSalesFetch.DEFAULT_STORE;
    const company=String(body.company||'').trim()||rapidSalesFetch.DEFAULT_COMPANY;
    const s=readStore();
    const out=await rapidSalesFetch.fetchRapid360Sales({
      store:s,
      startDate:body.startDate,
      endDate:body.endDate,
      magaza,
      company
    });
    if(out.tokens) saveRapidOktaTokens(s,out.tokens);
    if(!out.ok && out.needsOkta){
      if(out.tokens) writeStore(s);
      return res.status(409).json({
        needsOkta:true,
        error:out.error||'Rapid360’ı açın, Okta’yı onaylayın, Satışları oku’ya basın.',
        loginUrl:d365Auth.dynamicsReportUrl({company,store:magaza,startDate:body.startDate,endDate:body.endDate}),
        store:magaza,company,tried:out.tried||[]
      });
    }
    if(!out.ok) return res.status(400).json({error:out.error||'Rapid360 çekilemedi',tried:out.tried||[],store:magaza,company,via:out.via||''});
    if(!out.parsed || !out.parsed.sales.length){
      return res.status(400).json({error:emptyRapidSalesError(out.parsed||{},false,{store:magaza,startDate:body.startDate,endDate:body.endDate}),tried:out.tried||[],store:magaza,company});
    }
    const dealer=pickRapidDealer(s,body.dealerId);
    const preview=buildRapidSalesPreview(s,out.parsed,dealer);
    const pullToken=rememberRapidPull(out.parsed,{
      dealerId:body.dealerId,
      startDate:body.startDate,
      endDate:body.endDate,
      store:magaza,
      company
    });
    const autoImport=body.autoImport===true||body.autoImport==='true'||body.autoImport==='1';
    if(autoImport && preview.needsProductCategories){
      if(out.tokens) writeStore(s);
      else if((s.categories||[]).length) writeStore(s);
      return res.json({
        ...preview,pullToken,sourceUrl:out.sourceUrl||'',fetched:true,autoImported:false,
        needsProductCategories:true,tried:out.tried||[],store:magaza,company,via:out.via||''
      });
    }
    if(!autoImport){
      if(out.tokens) writeStore(s);
      return res.json({...preview,pullToken,sourceUrl:out.sourceUrl||'',fetched:true,tried:out.tried||[],store:magaza,company,via:out.via||''});
    }
    if(!dealer)return res.status(400).json({error:'Satış bayisi bulunamadı (Atak Beko).'});
    const actor=currentActor(req);
    const stats=applyRapidSalesImport(s,out.parsed,{
      dealer,actorName:actor?.name||'Admin',actorId:actor?.id||'',source:'rapid360-pull',
      categoryMap:body.categoryMap,categoryId:body.categoryId,salesIds:body.salesIds
    });
    audit(s,'Rapid360 canlı satış aktarıldı',`${stats.imported} satış`,stats);
    writeStore(s);
    res.json({...preview,...stats,pullToken,sourceUrl:out.sourceUrl||'',fetched:true,autoImported:true,tried:out.tried||[],store:magaza,company,via:out.via||''});
  }catch(e){
    res.status(400).json({error:e.message||'Rapid360 çekilemedi',tried:e.tried||[]});
  }
});
app.post('/web-api/admin/rapid360-bridge-start',rapidSalesPerm,(req,res)=>{
  const body=req.body||{};
  const row=rapidSalesBridge.createBridge({
    startDate:body.startDate,endDate:body.endDate,
    store:rapidSalesFetch.DEFAULT_STORE,
    company:String(body.company||'').trim()||rapidSalesFetch.DEFAULT_COMPANY,
    dealerId:body.dealerId
  });
  const base=publicBaseUrl(req);
  res.json({
    ok:true,
    bridgeId:row.id,
    pushUrl:`${base}/web-api/rapid360-bridge/${row.id}`,
    bookmarklet:rapidSalesBridge.bookmarklet({
      bridgeId:row.id,baseUrl:base,startDate:row.meta.startDate,endDate:row.meta.endDate
    }),
    loginUrl:d365Auth.dynamicsReportUrl({company:row.meta.company,store:row.meta.store,startDate:row.meta.startDate,endDate:row.meta.endDate}),
    message:'Telefonda Okta’yı onaylayın. Satışlar Atak’a gelsin. Gelmezse Rapid360 penceresinde yeşil düğmeye bir kez basın.'
  });
});
app.get('/web-api/admin/rapid360-bridge-poll/:id',rapidSalesPerm,(req,res)=>{
  const row=rapidSalesBridge.getBridge(req.params.id);
  if(!row) return res.status(404).json({error:'Oturum yok. Satışları oku’ya tekrar basın.'});
  if(row.error && !row.parsed) return res.json({pending:false,ok:false,error:row.error});
  if(!row.parsed || !(row.parsed.sales||[]).length) return res.json({pending:true,ok:false});
  const s=readStore();
  const dealer=pickRapidDealer(s,row.meta.dealerId);
  const preview=buildRapidSalesPreview(s,row.parsed,dealer);
  const pullToken=rememberRapidPull(row.parsed,{
    dealerId:row.meta.dealerId,startDate:row.meta.startDate,endDate:row.meta.endDate,
    store:row.meta.store,company:row.meta.company
  });
  res.json({...preview,ok:true,pending:false,pullToken,fetched:true,via:'bridge',store:row.meta.store,company:row.meta.company});
});
app.post('/web-api/rapid360-bridge/:id',(req,res)=>{
  const out=rapidSalesBridge.acceptPush(req.params.id,req.body||{});
  if(!out.ok) return res.status(400).json({error:out.error||'Satış alınamadı'});
  res.json({ok:true,count:out.count});
});
function rapidPreviewResponse(res,parsed,meta){
  const s=readStore();
  const dealer=pickRapidDealer(s,meta.dealerId);
  const preview=buildRapidSalesPreview(s,parsed,dealer);
  const pullToken=rememberRapidPull(parsed,meta);
  res.json({...preview,ok:true,pending:false,pullToken,fetched:true,via:meta.via||'robot',store:meta.store,company:meta.company});
}
app.post('/web-api/admin/rapid360-robot-start',rapidSalesPerm,async(req,res)=>{
  if(!rapidRobot.available())return res.status(501).json({error:'Sunucuda Rapid robotu kurulu değil. Hostinger deploy scriptini çalıştırın.'});
  const launch=await rapidRobot.verifyLaunch();
  if(!launch.ok)return res.status(501).json({error:'Robot çalışamıyor: '+launch.error});
  const body=req.body||{};
  const s=readStore();
  const rapid=(s.invoiceIntegration||{}).rapid360||{};
  const user=d365Auth.normalizeRapidAccount(rapid.oktaUser||'')||d365Auth.DEFAULT_ACCOUNT;
  const password=String(rapid.oktaPassword||'').trim();
  if(!password)return res.status(400).json({error:'Okta şifresi kayıtlı değil. Ayarlar → Rapid Aktar’dan kullanıcı + şifre kaydedin.'});
  try{
    const job=rapidRobot.startPull({
      user,password,oktaLogin:d365Auth.oktaLoginName(user),
      store:rapidSalesFetch.DEFAULT_STORE,
      company:String(body.company||'').trim()||rapidSalesFetch.DEFAULT_COMPANY,
      dealerId:String(body.dealerId||''),
      startDate:body.startDate,endDate:body.endDate,
      reportUrl:d365Auth.dynamicsReportUrl({company:body.company,store:rapidSalesFetch.DEFAULT_STORE,startDate:body.startDate,endDate:body.endDate}),
      profileDir:path.join(ROOT,'data','rapid360-profile')
    });
    res.json({ok:true,jobId:job.id,message:'Robot Rapid360’a bağlanıyor…'});
  }catch(e){
    res.status(409).json({error:e.message||'Robot başlatılamadı'});
  }
});
app.get('/web-api/admin/rapid360-robot-poll/:id',rapidSalesPerm,(req,res)=>{
  const job=rapidRobot.getJob(req.params.id);
  if(!job)return res.status(404).json({error:'Robot işi bulunamadı. Satışları oku’ya tekrar basın.'});
  const view=rapidRobot.jobPublicView(job);
  if(!job.done)return res.json({pending:true,ok:false,message:job.status,...view});
  if(!job.ok)return res.status(400).json({error:job.error||'Robot hatası',...view});
  let parsed=null;
  const r=job.result||{};
  if(r.probe){
    return res.json({ok:true,pending:false,probe:r.probe,message:`Robot şu ekranı gördü: ${r.probe.kind} (${r.probe.url.slice(0,90)})`});
  }
  try{
    if(r.json)parsed=rapidSalesXml.extractSalesFromJson(r.json);
    else if(r.file)parsed=parseRapid360SalesUpload(r.file);
  }catch(e){
    return res.status(400).json({error:e.message||'Robot verisi okunamadı'});
  }
  if(!parsed||!(parsed.sales||[]).length)return res.status(400).json({error:emptyRapidSalesError(parsed||{},false,job.meta)});
  const from=job.meta.startDate,to=job.meta.endDate;
  parsed.sales=(parsed.sales||[]).filter(x=>{
    if(!rapidSalesFetch.keepSaleStore(x,job.meta.store))return false;
    const d=String(x.orderDate||x.invoiceDate||'').slice(0,10);
    if(from&&d&&d<from)return false;
    if(to&&d&&d>to)return false;
    return true;
  });
  if(!parsed.sales.length)return res.status(400).json({error:emptyRapidSalesError(parsed,false,job.meta)});
  rapidPreviewResponse(res,parsed,{...job.meta,via:'robot'});
});
app.post('/web-api/admin/rapid360-okta-start',rapidSalesPerm,async(req,res)=>{
  try{
    const s=readStore();
    const started=await startRapidOktaChallenge(req,s);
    res.json({needsOkta:true,...started,okta:d365Auth.publicAuth((s.invoiceIntegration||{}).rapid360)});
  }catch(e){
    res.status(400).json({error:e.message||'Okta Verify başlatılamadı'});
  }
});
app.get('/web-api/admin/rapid360-okta-callback',(req,res)=>{
  const url=d365Auth.dynamicsReportUrl({company:'2521'});
  res.status(200).type('html').send(`<!doctype html><html lang="tr"><meta charset="utf-8"><title>Rapid360</title>
  <p>Microsoft AADSTS50011 Atak’ta kullanılmaz. Rapid360 açılıyor…</p>
  <p><a href="${url}">Rapid360’ı aç</a></p>
  <script>location.replace(${JSON.stringify(url)})</script></html>`);
});
app.post('/web-api/admin/rapid360-okta-poll',rapidSalesPerm,async(req,res)=>{
  try{
    const result=await d365Auth.pollDeviceLogin({
      sessionId:req.sessionID||'',
      pollId:(req.body||{}).pollId
    });
    if(result.pending) return res.json({pending:true,ok:false});
    if(!result.ok) return res.status(400).json({error:result.error||'Okta doğrulanamadı'});
    const s=readStore();
    saveRapidOktaTokens(s,result.tokens);
    writeStore(s);
    res.json({ok:true,connected:true,account:result.tokens.account||'',okta:d365Auth.publicAuth(s.invoiceIntegration.rapid360)});
  }catch(e){
    res.status(400).json({error:e.message||'Okta doğrulanamadı'});
  }
});
app.get('/web-api/admin/rapid360-okta-status',rapidSalesPerm,(req,res)=>{
  const s=readStore();
  res.json({ok:true,okta:d365Auth.publicAuth((s.invoiceIntegration||{}).rapid360)});
});
app.get('/web-api/admin/rapid360-okta-settings',requireAdminOrStaffAny('settings_manage','invoices_manage','orders_manage'),(req,res)=>{
  const s=readStore();
  const rapid=(s.invoiceIntegration||{}).rapid360||{};
  res.json({ok:true,oktaUser:d365Auth.normalizeRapidAccount(rapid.oktaUser||''),oktaPasswordSet:Boolean(String(rapid.oktaPassword||'').trim())});
});
app.post('/web-api/admin/rapid360-okta-settings',requireAdminOrStaffAny('settings_manage','invoices_manage','orders_manage'),(req,res)=>{
  const s=readStore();
  s.invoiceIntegration=s.invoiceIntegration||{};
  const rapid=s.invoiceIntegration.rapid360=s.invoiceIntegration.rapid360||{};
  const body=req.body||{};
  if(body.oktaUser!=null){
    const normalized=d365Auth.normalizeRapidAccount(body.oktaUser)||d365Auth.DEFAULT_ACCOUNT;
    rapid.oktaUser=normalized;
  }
  if(body.oktaPassword!=null){
    const v=String(body.oktaPassword);
    if(v!=='********')rapid.oktaPassword=v;
  }
  audit(s,'Rapid Aktar Okta girişi güncellendi',rapid.oktaUser||'-',{passwordSet:Boolean(String(rapid.oktaPassword||'').trim())});
  writeStore(s);
  res.json({ok:true,oktaUser:rapid.oktaUser||'',oktaLogin:d365Auth.oktaLoginName(rapid.oktaUser||''),oktaPasswordSet:Boolean(String(rapid.oktaPassword||'').trim())});
});
app.post('/web-api/admin/rapid360-robot-test',rapidSalesPerm,async(req,res)=>{
  if(!rapidRobot.available())return res.status(501).json({error:'Sunucuda Rapid robotu kurulu değil. Hostinger deploy scriptini çalıştırın.'});
  const launch=await rapidRobot.verifyLaunch();
  if(!launch.ok)return res.status(501).json({error:'Robot çalışamıyor: '+launch.error});
  const s=readStore();
  const rapid=(s.invoiceIntegration||{}).rapid360||{};
  const user=d365Auth.normalizeRapidAccount(rapid.oktaUser||'')||d365Auth.DEFAULT_ACCOUNT;
  const password=String(rapid.oktaPassword||'').trim();
  if(!password||password==='********'){
    return res.status(400).json({error:'Okta şifresi kayıtlı değil. Ayarlar → Rapid Aktar’da şifreyi yazıp Kaydet’e basın (******** bırakmayın).'});
  }
  try{
    const job=rapidRobot.startProbe({
      user,password,oktaLogin:d365Auth.oktaLoginName(user),
      store:rapidSalesFetch.DEFAULT_STORE,company:rapidSalesFetch.DEFAULT_COMPANY,
      reportUrl:d365Auth.dynamicsReportUrl({company:rapidSalesFetch.DEFAULT_COMPANY,store:rapidSalesFetch.DEFAULT_STORE}),
      profileDir:path.join(ROOT,'data','rapid360-profile')
    });
    res.json({ok:true,jobId:job.id,message:'Robot test için Rapid360’ı açıyor…'});
  }catch(e){
    res.status(409).json({error:e.message||'Robot testi başlatılamadı'});
  }
});
app.get('/web-api/admin/rapid360-robot-last',rapidSalesPerm,(req,res)=>{
  const job=rapidRobot.getLastJob();
  if(!job)return res.json({ok:true,job:null});
  res.json({ok:true,job:{
    id:job.id,status:job.status,error:job.error||'',done:job.done,okRun:job.ok,
    at:new Date(job.at).toISOString(),shotAt:job.shotAt||'',lastUrl:job.lastUrl||'',
    hasShot:Boolean(job.shot),
    ...rapidRobot.jobPublicView(job)
  }});
});
app.get('/web-api/admin/rapid360-robot-shot',rapidSalesPerm,(req,res)=>{
  const job=rapidRobot.getLastJob();
  if(!job||!job.shot)return res.status(404).json({error:'Robot ekran görüntüsü yok. Önce Satışları oku çalıştırın.'});
  res.type('png').send(job.shot);
});
app.get('/web-api/admin/rapid360-robot-diag',rapidSalesPerm,async(req,res)=>{
  const pwMeta=rapidRobot.resolvePlaywrightMeta();
  const pwVersion=pwMeta?(pwMeta.version+(pwMeta.name==='playwright-core'?' (core)':'')):'';
  let launch={ok:false,error:'kontrol edilemedi'};
  try{launch=await rapidRobot.verifyLaunch()}catch(e){launch={ok:false,error:e.message||''}}
  const s=readStore();
  const rapid=(s.invoiceIntegration||{}).rapid360||{};
  res.json({
    ok:true,
    node:process.version,
    cwd:process.cwd(),
    playwright:Boolean(pwMeta),
    playwrightVersion:pwVersion,
    playwrightPath:pwMeta?pwMeta.entry:'',
    launchOk:launch.ok,
    launchError:launch.error||'',
    oktaUser:String(rapid.oktaUser||'').trim(),
    oktaPasswordSet:Boolean(String(rapid.oktaPassword||'').trim())
  });
});
app.get('/web-api/admin/rapid360-conn-status',rapidSalesPerm,async(req,res)=>{
  const s=readStore();
  const rapid=(s.invoiceIntegration||{}).rapid360||{};
  let connected=false;
  try{
    const ensured=await d365Auth.ensureAccessToken(rapid,{});
    if(ensured.ok){
      connected=true;
      if(ensured.refreshed&&ensured.tokens){saveRapidOktaTokens(s,ensured.tokens);writeStore(s);}
    }
  }catch(_){}
  const consume=rapidSalesFetch.resolveSalesConsume(rapid,process.env);
  const muleReady=Boolean(consume.url&&consume.clientId&&consume.clientSecret)||Boolean(consume.salesUrl);
  let robot={ok:false,error:'kurulu değil'};
  try{robot=await rapidRobot.verifyLaunch();}catch(_){}
  res.json({
    ok:true,connected,muleReady,canPull:connected||muleReady,
    account:d365Auth.publicAuth(rapid).account||'',
    robotReady:robot.ok,
    robotError:robot.ok?'':String(robot.error||''),
    oktaPasswordSet:Boolean(String(rapid.oktaPassword||'').trim())
  });
});
app.post('/web-api/admin/rapid360-okta-disconnect',rapidSalesPerm,(req,res)=>{
  const s=readStore();
  s.invoiceIntegration=s.invoiceIntegration||{};
  s.invoiceIntegration.rapid360=d365Auth.clearTokens(s.invoiceIntegration.rapid360||{});
  writeStore(s);
  res.json({ok:true,okta:d365Auth.publicAuth(s.invoiceIntegration.rapid360)});
});
app.post('/web-api/admin/rapid360-sales-pull-import',rapidSalesPerm,async(req,res)=>{
  try{
    const body=req.body||{};
    const cached=takeRapidPull(body.pullToken);
    let parsed=cached && cached.parsed;
    if(!parsed){
      const out=await rapidSalesFetch.fetchRapid360Sales({
        store:readStore(),
        startDate:body.startDate,
        endDate:body.endDate,
        magaza:rapidSalesFetch.DEFAULT_STORE,
        company:body.company
      });
      if(out.tokens){
        const cur=readStore();
        saveRapidOktaTokens(cur,out.tokens);
        writeStore(cur);
      }
      if(!out.ok && out.needsOkta) return res.status(409).json({needsOkta:true,error:out.error||'Okta Verify gerekli.',tried:out.tried||[]});
      if(!out.ok) return res.status(400).json({error:out.error||'Rapid360 çekilemedi',tried:out.tried||[]});
      parsed=out.parsed;
    }
    if(!parsed || !parsed.sales.length) return res.status(400).json({error:emptyRapidSalesError(parsed||{},false)});
    const s=readStore();
    const dealer=pickRapidDealer(s,body.dealerId||(cached&&cached.meta&&cached.meta.dealerId));
    if(!dealer)return res.status(400).json({error:'Satış bayisi bulunamadı (Atak Beko).'});
    const actor=currentActor(req);
    const stats=applyRapidSalesImport(s,parsed,{
      dealer,actorName:actor?.name||'Admin',actorId:actor?.id||'',source:'rapid360-pull',
      categoryMap:body.categoryMap,categoryId:body.categoryId,salesIds:body.salesIds
    });
    audit(s,'Rapid360 canlı satış aktarıldı',`${stats.imported} satış`,stats);
    writeStore(s);
    res.json({ok:true,...stats,fetched:true});
  }catch(e){
    res.status(400).json({error:e.message||'Aktarım başarısız'});
  }
});
app.post('/web-api/admin/sale/:id/delivery-status',requireAdminOrStaffAny('screen_sales_tracking','orders_manage','screen_sales_center'),(req,res)=>{
  const s=readStore(),sale=(s.financeTransactions||[]).find(t=>String(t.id)===String(req.params.id)&&t.kind==='sale');
  if(!sale)return res.status(404).json({error:'Satış bulunamadı'});
  if(sale.cancelled)return res.status(400).json({error:'İptal edilmiş satış güncellenemez'});
  if(isStaffPortalReq(req) && !actorCanSeeAllStaffSales(req) && !txBelongsToActor(sale,currentActor(req))){
    return res.status(403).json({error:'Bu satış için yetkiniz yok'});
  }
  const allowed=['order_received','preparing','ready','shipped','delivered'];
  const status=String(req.body?.status||'');
  if(!allowed.includes(status))return res.status(400).json({error:'Geçersiz teslimat durumu'});
  const prev=sale.deliveryStatus||'order_received';
  sale.deliveryStatus=status;sale.deliveryNote=String(req.body?.note||sale.deliveryNote||'').slice(0,1000);sale.deliveryUpdatedAt=new Date().toISOString();
  // Rezerve satış teslim edilince fiziksel stoktan düş
  if(status==='delivered'&&prev!=='delivered'&&sale.reserveStock&&sale.warehouseId&&!sale.deductStock&&!sale.stockConsumedAt){
    const actor=currentActor(req)?.name||'Admin';
    for(const item of (sale.items||[])){
      consumeReservedToSale(s,{
        productCode:item.productCode,warehouseId:sale.warehouseId,quantity:Number(item.quantity||0),
        reference:sale.reference||sale.id,note:`${sale.reference||''} teslim · rezerv düşüldü`,user:actor
      });
    }
    sale.deductStock=true;
    sale.stockMode='deduct';
    sale.stockConsumedAt=new Date().toISOString();
  }
  audit(s,'Satış teslimat durumu güncellendi',sale.reference||sale.id,{status,note:sale.deliveryNote,prev});writeStore(s);
  res.json({ok:true,sale});
});
app.post('/web-api/admin/sale/:id/discard-rapid-draft',requireAdminOrStaffAny('screen_sales_tracking','orders_manage','screen_sales_center'),(req,res)=>{
  const s=readStore(),sale=(s.financeTransactions||[]).find(t=>String(t.id)===String(req.params.id)&&t.kind==='sale');
  if(!sale)return res.status(404).json({error:'Satış bulunamadı'});
  if(sale.cancelled)return res.status(400).json({error:'Satış zaten iptal edilmiş'});
  if(!rapidSalesCatalog.isOpenRapidSale(sale))return res.status(400).json({error:'Yalnız tamamlanmamış Rapid taslağı silinebilir'});
  const actor=currentActor(req);
  if(isStaffPortalReq(req) && !actorCanSeeAllStaffSales(req) && !txBelongsToActor(sale,actor)){
    return res.status(403).json({error:'Bu satış için yetkiniz yok'});
  }
  const reason=String(req.body?.reason||'Rapid taslak silindi').trim()||'Rapid taslak silindi';
  const result=cancelSaleInStore(s,sale,actor?.name||'Admin',reason);
  audit(s,'Rapid taslak silindi',sale.reference||sale.rapidSalesId||sale.id,{reason});
  writeStore(s);
  res.json({ok:true,result,reference:sale.reference||sale.rapidSalesId||sale.id});
});

app.get('/web-api/admin/salespeople',requireAdminOrStaff('orders_manage'),(req,res)=>{
  const s=readStore();
  res.json({ok:true,rows:salesPeople(s,req),currentUser:currentSessionUser(req),canManage:isSystemManager(req)});
});
app.get('/web-api/admin/sale/:id',requireAdminOrStaff('orders_manage'),(req,res)=>{
  const s=readStore(),sale=(s.financeTransactions||[]).find(t=>String(t.id)===String(req.params.id)&&t.kind==='sale');
  if(!sale)return res.status(404).json({error:'Satış bulunamadı'});
  if(isStaffPortalReq(req) && !actorCanSeeAllStaffSales(req) && !txBelongsToActor(sale,currentActor(req))){
    return res.status(403).json({error:'Bu satış size ait değil'});
  }
  const customer=s.customers.find(c=>c.id===sale.customerId)||null;
  const collections=relatedSaleCollections(s,sale).map(c=>({
    id:c.id,date:c.date,amount:c.amount,accountId:c.accountId,
    accountName:s.financeAccounts.find(a=>a.id===c.accountId)?.name||'',category:c.category,reference:c.reference
  }));
  const pending=(s.cancellationRequests||[]).filter(r=>r.status==='pending'&&String(r.targetId)===String(sale.id));
  res.json({
    ok:true,sale,customer,collections,
    needsCompletion:rapidSalesCatalog.isOpenRapidSale(sale),
    paymentSplits:rapidSalesCatalog.paymentsToSplits(sale.payments),
    accounts:s.financeAccounts.filter(a=>a.active!==false),
    products:(s.products||[]).filter(p=>p.active!==false).map(p=>({code:p.code,name:p.name,itemCode:p.itemCode||'',searchName:p.searchName||'',cashPrice:Number(p.cashPrice||p.salePrice||p.price||0)})),
    pending,canManage:isSystemManager(req)
  });
});
function buildSalesPrimBoard(s,req,{period='day',date='',month='',salespersonId='',dealerId=''}={}){
  const u=currentSessionUser(req)||currentActor(req);
  const canManage=isSystemManager(req)||actorIsManager(req);
  const round=n=>Math.round(Number(n||0)*100)/100;
  let from,to,label;
  if(period==='month'){
    const mb=monthBounds(month);
    from=mb.from;to=mb.to;label=mb.month;
  }else{
    const d=String(date||todayISO()).slice(0,10);
    from=to=d;label=d;period='day';
  }
  const customerMap=new Map((s.customers||[]).map(c=>[String(c.id),c]));
  let all=(s.financeTransactions||[]).filter(t=>{
    if(t.kind!=='sale')return false;
    const key=txDateKey(t);
    return key && key>=from && key<=to;
  });
  if(!canManage){
    all=all.filter(t=>txBelongsToActor(t,u)||String(t.salespersonId||'')===String(u?.id||''));
  }else if(salespersonId){
    all=all.filter(t=>String(t.salespersonId||'')===salespersonId||txBelongsToActor(t,{id:salespersonId,name:''}));
  }
  if(dealerId)all=all.filter(t=>String(t.dealerId||'')===dealerId);

  const byPerson=new Map();
  const brand={beko:0,istikbal:0,other:0,bekoCount:0,istikbalCount:0,otherCount:0};
  let gross=0,grossCount=0,net=0,netCount=0,cancelled=0,cancelledCount=0,discount=0,commission=0,primLost=0;
  for(const t of all){
    if(rapidSalesCatalog.isOpenRapidSale(t))continue;
    const amount=saleAmount(t);
    const g=Number(t.grossTotal!=null && t.grossTotal!==''?t.grossTotal:amount)||0;
    const comm=Number(t.commissionAmount||0);
    const bKey=dealerBrandKey(t);
    const pid=String(t.salespersonId||t.salespersonName||t.createdBy||'unknown');
    const pname=String(t.salespersonName||t.createdBy||'Personel');
    if(!byPerson.has(pid))byPerson.set(pid,{id:pid,name:pname,gross:0,net:0,count:0,cancelled:0,cancelledCount:0,commission:0,primLost:0,discount:0,beko:0,istikbal:0,other:0});
    const row=byPerson.get(pid);
    gross+=g;grossCount+=1;discount+=Math.max(0,g-amount);
    if(t.cancelled){
      cancelled+=amount;cancelledCount+=1;
      row.cancelled+=amount;row.cancelledCount+=1;
      const lost=Number(t.cancelledCommissionAmount!=null?t.cancelledCommissionAmount:comm);
      primLost+=lost;row.primLost+=lost;
    }else{
      net+=amount;netCount+=1;commission+=comm;
      row.gross+=g;row.net+=amount;row.count+=1;row.commission+=comm;row.discount+=Math.max(0,g-amount);
      brand[bKey]=(brand[bKey]||0)+amount;
      brand[bKey+'Count']=(brand[bKey+'Count']||0)+1;
      row[bKey]=(row[bKey]||0)+amount;
    }
  }
  const ranking=[...byPerson.values()].map(x=>({
    ...x,
    gross:round(x.gross),net:round(x.net),cancelled:round(x.cancelled),
    commission:round(x.commission),primLost:round(x.primLost),discount:round(x.discount),
    beko:round(x.beko),istikbal:round(x.istikbal),other:round(x.other)
  })).sort((a,b)=>b.net-a.net||b.count-a.count||a.name.localeCompare(b.name,'tr'));

  const pendingByTarget=new Map();
  (s.cancellationRequests||[]).filter(r=>r.status==='pending').forEach(r=>pendingByTarget.set(`${r.targetType}:${r.targetId}`,r));
  const rows=all.filter(t=>!t.cancelled&&!rapidSalesCatalog.isOpenRapidSale(t)).map(t=>{
    const c=customerMap.get(String(t.customerId));
    const pendCancel=pendingByTarget.get(`sale:${t.id}`);
    const pendEdit=pendingByTarget.get(`sale_edit:${t.id}`);
    return{
      id:t.id,date:t.date,reference:t.reference||'',dealerId:t.dealerId||'',dealerName:t.dealerName||'',
      brand:dealerBrandKey(t),
      salespersonId:t.salespersonId||'',salespersonName:t.salespersonName||t.createdBy||'',
      customerName:c?.name||'',grossTotal:Number(t.grossTotal||t.total||0),total:Number(t.total||0),
      discountPct:Number(t.discountPct||0),commissionAmount:Number(t.commissionAmount||0),
      pendingCancel:Boolean(pendCancel),pendingEdit:Boolean(pendEdit),
      pendingReason:pendCancel?.reason||pendEdit?.reason||''
    };
  }).sort((a,b)=>String(b.date).localeCompare(String(a.date)));

  return{
    ok:true,canManage,period,label,from,to,
    summary:{
      count:netCount,
      gross:round(gross),
      net:round(net),
      cancelled:round(cancelled),
      cancelledCount,
      discount:round(discount),
      commission:round(commission),
      primLost:round(primLost),
      beko:round(brand.beko),
      istikbal:round(brand.istikbal),
      other:round(brand.other),
      bekoCount:brand.bekoCount||0,
      istikbalCount:brand.istikbalCount||0,
      otherCount:brand.otherCount||0
    },
    brand:{
      beko:{amount:round(brand.beko),orderCount:brand.bekoCount||0},
      istikbal:{amount:round(brand.istikbal),orderCount:brand.istikbalCount||0},
      other:{amount:round(brand.other),orderCount:brand.otherCount||0}
    },
    ranking,
    rows,
    people:salesPeople(s,req)
  };
}
/**
 * Bir satışın maliyet ve kâr dökümü.
 * Fiyatlar ve alış maliyeti KDV dahil tutulduğu için kâr KDV hariç hesaplanır.
 * İskonto kalemlere oransal dağıtılır; maliyeti girilmemiş kalemler ayrıca sayılır.
 */
function saleProfitBreakdown(s,tx){
  const round=n=>Math.round(Number(n||0)*100)/100;
  const items=Array.isArray(tx.items)?tx.items:[];
  const productByCode=new Map((s.products||[]).map(p=>[String(p.code),p]));
  const gross=Number(tx.grossTotal!=null&&tx.grossTotal!==''?tx.grossTotal:saleAmount(tx))||0;
  const net=saleAmount(tx);
  const factor=gross>0?net/gross:1;

  let revenueExVat=0,costExVat=0,vatAmount=0,itemRevenue=0;
  let missingCostCount=0,missingCostRevenue=0,estimatedCostCount=0;

  for(const it of items){
    const qty=Number(it.quantity||0);
    const lineGross=Number(it.total!=null?it.total:qty*Number(it.unitPrice||0))||0;
    const lineRevenue=round(lineGross*factor);
    itemRevenue+=lineRevenue;

    const product=productByCode.get(String(it.productCode||''));
    const vatRate=Number(it.vatRate!=null?it.vatRate:(product?.vatRate!=null?product.vatRate:20))||20;

    // Eski satışlarda maliyet yoksa ürün kartından tahmin et (işaretlenir)
    let unitCost=Number(it.unitCost||0);
    if(!(unitCost>0)&&it.unitCost==null){
      const fallback=normalizeNumber(product?.purchasePrice||0);
      if(fallback>0){unitCost=fallback;estimatedCostCount+=1}
    }
    const lineCost=unitCost>0?round(qty*unitCost):0;

    const lineRevenueExVat=round(lineRevenue/(1+vatRate/100));
    const lineCostExVat=round(lineCost/(1+vatRate/100));
    revenueExVat+=lineRevenueExVat;
    costExVat+=lineCostExVat;
    vatAmount+=round(lineRevenue-lineRevenueExVat);

    if(!(unitCost>0)){missingCostCount+=1;missingCostRevenue+=lineRevenue}
  }

  const commission=Number(tx.commissionAmount||0);
  const grossProfit=round(revenueExVat-costExVat);
  return{
    saleId:tx.id,
    date:txDateKey(tx),
    reference:tx.reference||'',
    brand:dealerBrandKey(tx),
    dealerName:tx.dealerName||'',
    salespersonName:tx.salespersonName||tx.createdBy||'',
    gross:round(gross),
    discount:round(gross-net),
    revenue:round(net),
    revenueExVat:round(revenueExVat),
    vatAmount:round(vatAmount),
    cost:round(costExVat),
    grossProfit,
    commission:round(commission),
    netProfit:round(grossProfit-commission),
    marginPct:revenueExVat>0?round(grossProfit/revenueExVat*100):0,
    itemCount:items.length,
    missingCostCount,
    missingCostRevenue:round(missingCostRevenue),
    estimatedCostCount,
    costReliable:missingCostCount===0
  };
}
/** Stok değerleme: eldeki stok × alış fiyatı (KDV hariç ve dahil) */
function inventoryValuation(s){
  const round=n=>Math.round(Number(n||0)*100)/100;
  const productByCode=new Map((s.products||[]).map(p=>[String(p.code).toLocaleUpperCase('tr-TR'),p]));
  const warehouseName=id=>(s.warehouses||[]).find(w=>String(w.id)===String(id))?.name||'Depo';
  let totalQty=0,valueIncVat=0,valueExVat=0,missingCostProducts=new Set(),missingCostQty=0;
  const byWarehouse=new Map();
  for(const row of (s.productStocks||[])){
    const qty=Number(row.quantity||0)-Number(row.reserved||0);
    if(qty<=0)continue;
    const p=productByCode.get(String(row.productCode||'').toLocaleUpperCase('tr-TR'));
    const cost=normalizeNumber(p?.purchasePrice||0);
    const vat=Number(p?.vatRate!=null?p.vatRate:20)||20;
    totalQty+=qty;
    if(!(cost>0)){missingCostProducts.add(String(row.productCode||''));missingCostQty+=qty;continue}
    const inc=round(qty*cost);
    const ex=round(inc/(1+vat/100));
    valueIncVat+=inc;valueExVat+=ex;
    const key=String(row.warehouseId||'');
    if(!byWarehouse.has(key))byWarehouse.set(key,{warehouseId:key,warehouseName:warehouseName(key),quantity:0,valueExVat:0});
    const w=byWarehouse.get(key);
    w.quantity+=qty;w.valueExVat=round(w.valueExVat+ex);
  }
  return{
    totalQuantity:totalQty,
    valueExVat:round(valueExVat),
    valueIncVat:round(valueIncVat),
    missingCostProducts:missingCostProducts.size,
    missingCostQuantity:missingCostQty,
    byWarehouse:[...byWarehouse.values()].sort((a,b)=>b.valueExVat-a.valueExVat)
  };
}
/** Kâr / maliyet raporu */
app.get('/web-api/admin/profit-report',requireAdmin,(req,res)=>{
  const s=readStore();
  const round=n=>Math.round(Number(n||0)*100)/100;
  const today=todayISO();
  const monthStart=`${today.slice(0,7)}-01`;
  const from=String(req.query.from||monthStart).slice(0,10);
  const to=String(req.query.to||today).slice(0,10);
  const dealerId=String(req.query.dealerId||'');

  const sales=(s.financeTransactions||[]).filter(t=>{
    if(t.kind!=='sale'||t.cancelled)return false;
    const key=txDateKey(t);
    if(!key||key<from||key>to)return false;
    if(dealerId&&String(t.dealerId||'')!==dealerId)return false;
    return true;
  });

  const blank=()=>({revenue:0,revenueExVat:0,cost:0,grossProfit:0,commission:0,netProfit:0,vatAmount:0,count:0});
  const sum={...blank(),gross:0,discount:0,missingCostCount:0,missingCostRevenue:0,estimatedCostCount:0};
  const byBrand={beko:blank(),istikbal:blank(),other:blank()};
  const byProduct=new Map();
  const rows=[];

  for(const t of sales){
    const b=saleProfitBreakdown(s,t);
    rows.push(b);
    sum.count+=1;
    sum.gross+=b.gross;sum.discount+=b.discount;
    sum.revenue+=b.revenue;sum.revenueExVat+=b.revenueExVat;sum.vatAmount+=b.vatAmount;
    sum.cost+=b.cost;sum.grossProfit+=b.grossProfit;
    sum.commission+=b.commission;sum.netProfit+=b.netProfit;
    sum.missingCostCount+=b.missingCostCount;
    sum.missingCostRevenue+=b.missingCostRevenue;
    sum.estimatedCostCount+=b.estimatedCostCount;

    const bucket=byBrand[b.brand]||byBrand.other;
    bucket.count+=1;bucket.revenue+=b.revenue;bucket.revenueExVat+=b.revenueExVat;
    bucket.cost+=b.cost;bucket.grossProfit+=b.grossProfit;
    bucket.commission+=b.commission;bucket.netProfit+=b.netProfit;bucket.vatAmount+=b.vatAmount;

    // Ürün bazında kâr
    const gross=b.gross>0?b.gross:1;
    const factor=b.revenue/gross;
    for(const it of (t.items||[])){
      const code=String(it.productCode||'-');
      if(!byProduct.has(code))byProduct.set(code,{productCode:code,productName:it.productName||it.materialCode||code,quantity:0,revenueExVat:0,cost:0,grossProfit:0,costMissing:false});
      const row=byProduct.get(code);
      const qty=Number(it.quantity||0);
      const lineRevenue=Number(it.total||0)*factor;
      const vat=Number(it.vatRate!=null?it.vatRate:20)||20;
      const unitCost=Number(it.unitCost||0);
      const lineRevEx=lineRevenue/(1+vat/100);
      const lineCostEx=unitCost>0?(qty*unitCost)/(1+vat/100):0;
      row.quantity+=qty;
      row.revenueExVat=round(row.revenueExVat+lineRevEx);
      row.cost=round(row.cost+lineCostEx);
      row.grossProfit=round(row.revenueExVat-row.cost);
      if(!(unitCost>0))row.costMissing=true;
    }
  }

  const finish=o=>({
    ...o,
    revenue:round(o.revenue),revenueExVat:round(o.revenueExVat),cost:round(o.cost),
    grossProfit:round(o.grossProfit),commission:round(o.commission),netProfit:round(o.netProfit),
    vatAmount:round(o.vatAmount),
    marginPct:o.revenueExVat>0?round(o.grossProfit/o.revenueExVat*100):0
  });

  res.json({
    ok:true,from,to,dealerId,
    summary:{
      ...finish(sum),
      gross:round(sum.gross),
      discount:round(sum.discount),
      missingCostCount:sum.missingCostCount,
      missingCostRevenue:round(sum.missingCostRevenue),
      estimatedCostCount:sum.estimatedCostCount,
      costReliable:sum.missingCostCount===0
    },
    byBrand:{beko:finish(byBrand.beko),istikbal:finish(byBrand.istikbal),other:finish(byBrand.other)},
    byProduct:[...byProduct.values()].sort((a,b)=>b.grossProfit-a.grossProfit).slice(0,25),
    rows:rows.sort((a,b)=>String(b.date).localeCompare(String(a.date))).slice(0,100),
    inventory:inventoryValuation(s),
    dealers:(s.dealerSettings||[]).map(d=>({id:d.id,name:d.name})),
    note:'Kâr KDV hariç hesaplanır. Maliyet hareketli ortalamadır: satış anında ürün kartındaki alış fiyatı sabitlenir. Yeni alış, geçmiş satış kârını değiştirmez.'
  });
});

/** Raporlar merkezi — tek ekranda satış / kâr / stok / katalog özeti */
app.get('/web-api/admin/reports-hub',requireAdmin,(req,res)=>{
  const s=readStore();
  const round=n=>Math.round(Number(n||0)*100)/100;
  const today=todayISO();
  const monthStart=`${today.slice(0,7)}-01`;
  const from=String(req.query.from||monthStart).slice(0,10);
  const to=String(req.query.to||today).slice(0,10);

  const sales=(s.financeTransactions||[]).filter(t=>{
    if(t.kind!=='sale'||t.cancelled)return false;
    const key=txDateKey(t);
    return key&&key>=from&&key<=to;
  });

  const blank=()=>({revenue:0,revenueExVat:0,cost:0,grossProfit:0,commission:0,netProfit:0,count:0});
  const sum={...blank(),missingCostCount:0};
  const byBrand={beko:blank(),istikbal:blank(),other:blank()};
  for(const t of sales){
    const b=saleProfitBreakdown(s,t);
    sum.count+=1;sum.revenue+=b.revenue;sum.revenueExVat+=b.revenueExVat;
    sum.cost+=b.cost;sum.grossProfit+=b.grossProfit;sum.commission+=b.commission;sum.netProfit+=b.netProfit;
    sum.missingCostCount+=b.missingCostCount;
    const bucket=byBrand[b.brand]||byBrand.other;
    bucket.count+=1;bucket.revenue+=b.revenue;bucket.revenueExVat+=b.revenueExVat;
    bucket.cost+=b.cost;bucket.grossProfit+=b.grossProfit;bucket.commission+=b.commission;bucket.netProfit+=b.netProfit;
  }
  const finish=o=>({
    ...o,
    revenue:round(o.revenue),revenueExVat:round(o.revenueExVat),cost:round(o.cost),
    grossProfit:round(o.grossProfit),commission:round(o.commission),netProfit:round(o.netProfit),
    marginPct:o.revenueExVat>0?round(o.grossProfit/o.revenueExVat*100):0
  });

  const cats=Object.fromEntries((s.categories||[]).map(c=>[c.id,c.name]));
  const products=s.products||[];
  const active=products.filter(p=>p.active!==false);
  const byCatMap=new Map();
  const brandCount={beko:0,istikbal:0,other:0};
  let missingPurchase=0;
  for(const p of active){
    const catId=p.category||'diger';
    if(!byCatMap.has(catId))byCatMap.set(catId,{id:catId,name:cats[catId]||catId,count:0,withCost:0});
    const row=byCatMap.get(catId);row.count+=1;
    if(normalizeNumber(p.purchasePrice)>0)row.withCost+=1; else missingPurchase+=1;
    const b=String(p.brand||'').toLocaleLowerCase('tr-TR');
    if(/istikbal/.test(b))brandCount.istikbal+=1;
    else if(/beko|grundig/.test(b))brandCount.beko+=1;
    else brandCount.other+=1;
  }

  const purchaseInvoices=(s.purchaseInvoices||[]).filter(x=>!x.reverted);
  const recentPurchases=purchaseInvoices
    .slice()
    .sort((a,b)=>String(b.date||b.createdAt||'').localeCompare(String(a.date||a.createdAt||'')))
    .slice(0,8)
    .map(x=>({
      id:x.id,date:x.date,supplierName:x.supplierName,invoiceNo:x.invoiceNo,
      total:x.total,created:x.created,priceUpdated:x.priceUpdated,itemCount:(x.items||[]).length
    }));

  res.json({
    ok:true,from,to,
    sales:finish(sum),
    byBrand:{beko:finish(byBrand.beko),istikbal:finish(byBrand.istikbal),other:finish(byBrand.other)},
    catalog:{
      total:products.length,
      active:active.length,
      missingPurchase,
      brandCount,
      byCategory:[...byCatMap.values()].sort((a,b)=>b.count-a.count).slice(0,12)
    },
    inventory:inventoryValuation(s),
    purchases:{count:purchaseInvoices.length,recent:recentPurchases},
    links:[
      {tab:'profitCenter',title:'Kâr & Maliyet',desc:'Bayi / ürün / satış kâr dökümü'},
      {tab:'staffSalesReport',title:'Personel Satış',desc:'Prim ve personel cirosu'},
      {tab:'revenue',title:'Ciro Kanalları',desc:'Beko / İstikbal / HB manuel + POS'},
      {tab:'purchaseInvoices',title:'Alış Faturaları',desc:'Maliyet ve stok aktarım geçmişi'},
      {tab:'stockCenter',title:'Stok & Depo',desc:'Depo bakiyeleri ve hareketler'}
    ]
  });
});

/** Dashboard kokpiti: tek istekte KPI + günlük seri + marka kırılımı + son satışlar */
app.get('/web-api/admin/dashboard-cockpit',requireAdmin,(req,res)=>{
  const s=readStore();
  const days=Math.min(90,Math.max(7,Math.round(Number(req.query.days)||14)));
  const round=n=>Math.round(Number(n||0)*100)/100;
  const today=todayISO();

  const dayKeys=[];
  for(let i=days-1;i>=0;i--){
    const d=new Date(`${today}T12:00:00`);
    d.setDate(d.getDate()-i);
    dayKeys.push(d.toISOString().slice(0,10));
  }
  const firstDay=dayKeys[0];
  const monthKey=today.slice(0,7);

  const blank=()=>({total:0,beko:0,istikbal:0,other:0,count:0});
  const series=new Map(dayKeys.map(k=>[k,{date:k,...blank()}]));
  const todayAgg={...blank(),commission:0};
  const monthAgg={...blank(),commission:0};

  const customerMap=new Map((s.customers||[]).map(c=>[String(c.id),c]));
  const recent=[];

  for(const t of (s.financeTransactions||[])){
    if(t.kind!=='sale'||t.cancelled)continue;
    if(rapidSalesCatalog.isOpenRapidSale(t))continue;
    const key=txDateKey(t);
    if(!key)continue;
    const amount=saleAmount(t);
    const brand=dealerBrandKey(t);
    const comm=Number(t.commissionAmount||0);

    if(key>=firstDay&&key<=today){
      const row=series.get(key);
      if(row){row.total+=amount;row[brand]+=amount;row.count+=1}
    }
    if(key.slice(0,7)===monthKey){
      monthAgg.total+=amount;monthAgg[brand]+=amount;monthAgg.count+=1;monthAgg.commission+=comm;
    }
    if(key===today){
      todayAgg.total+=amount;todayAgg[brand]+=amount;todayAgg.count+=1;todayAgg.commission+=comm;
    }
    recent.push({
      id:t.id,date:key,reference:t.reference||'',
      customerName:customerMap.get(String(t.customerId||''))?.name||'',
      salespersonName:t.salespersonName||t.createdBy||'',
      dealerName:t.dealerName||'',brand,
      total:round(amount),
      invoiceStatus:t.invoiceStatus||'not_required'
    });
  }
  recent.sort((a,b)=>String(b.date).localeCompare(String(a.date)));

  const fin=financeSnapshot(s);
  const pendingInvoices=(s.financeTransactions||[])
    .filter(t=>t.kind==='sale'&&!t.cancelled&&!rapidSalesCatalog.isOpenRapidSale(t)&&saleNeedsInvoice(t.invoiceStatus)).length;
  const overdueNotes=(s.promissoryNotes||[])
    .filter(n=>n.status==='open'&&String(n.dueDate||'')<today).length;
  const lowStock=(s.productStocks||[])
    .filter(x=>Number(x.quantity||0)-Number(x.reserved||0)<=0).length;

  const clean=o=>({total:round(o.total),beko:round(o.beko),istikbal:round(o.istikbal),other:round(o.other),count:o.count});

  res.json({
    ok:true,
    today:{...clean(todayAgg),commission:round(todayAgg.commission)},
    month:{...clean(monthAgg),commission:round(monthAgg.commission),label:monthKey},
    series:dayKeys.map(k=>clean(series.get(k))).map((v,i)=>({date:dayKeys[i],...v})),
    finance:{cash:round(fin.cash),bank:round(fin.bank),receivable:round(fin.receivable),todayExpense:round(fin.todayExpense)},
    alerts:{pendingInvoices,overdueNotes,lowStock},
    recent:recent.slice(0,8)
  });
});
app.get('/web-api/admin/sales-prim-board',requireAdmin,(req,res)=>{
  const s=readStore();
  const board=buildSalesPrimBoard(s,req,{
    period:String(req.query.period||'day'),
    date:String(req.query.date||''),
    month:String(req.query.month||''),
    salespersonId:String(req.query.salespersonId||''),
    dealerId:String(req.query.dealerId||'')
  });
  res.json(board);
});
app.get('/web-api/admin/sales-performance',requireAdmin,(req,res)=>{
  const s=readStore();
  const from=String(req.query.from||'');
  const to=String(req.query.to||'');
  let period='day',date='',month='';
  if(from && to && from.slice(0,7)===to.slice(0,7) && from.endsWith('-01') && to===monthBounds(from.slice(0,7)).to){
    period='month';month=from.slice(0,7);
  }else if(from&&to&&from===to){
    period='day';date=from;
  }else if(from||to){
    // custom range: reuse board day logic via filter after
    period='day';date=from||to||todayISO();
  }
  const board=buildSalesPrimBoard(s,req,{
    period:req.query.month?'month':(from&&to&&from!==to?'day':period),
    date:from||date,
    month:req.query.month||month||(from?String(from).slice(0,7):''),
    salespersonId:String(req.query.salespersonId||''),
    dealerId:String(req.query.dealerId||'')
  });
  // If custom from-to spanning days, re-filter from all active sales in range
  let rows,summary,ranking=board.ranking;
  if(from&&to&&!(from===to) && !(req.query.month)){
    const u=currentSessionUser(req)||currentActor(req);
    const canManage=board.canManage;
    const customerMap=new Map((s.customers||[]).map(c=>[String(c.id),c]));
    const pendingByTarget=new Map();
    (s.cancellationRequests||[]).filter(r=>r.status==='pending').forEach(r=>pendingByTarget.set(`${r.targetType}:${r.targetId}`,r));
    let all=(s.financeTransactions||[]).filter(t=>{
      if(t.kind!=='sale'||t.cancelled)return false;
      const key=txDateKey(t);
      return key && key>=from && key<=to;
    });
    if(!canManage)all=all.filter(t=>txBelongsToActor(t,u));
    if(req.query.salespersonId)all=all.filter(t=>String(t.salespersonId||'')===String(req.query.salespersonId));
    if(req.query.dealerId)all=all.filter(t=>String(t.dealerId||'')===String(req.query.dealerId));
    rows=all.map(t=>{
      const c=customerMap.get(String(t.customerId));
      const pendCancel=pendingByTarget.get(`sale:${t.id}`);
      const pendEdit=pendingByTarget.get(`sale_edit:${t.id}`);
      return{...t,customerName:c?.name||'',pendingCancel:Boolean(pendCancel),pendingEdit:Boolean(pendEdit),pendingReason:pendCancel?.reason||pendEdit?.reason||''};
    }).sort((a,b)=>String(b.createdAt||b.date).localeCompare(String(a.createdAt||a.date)));
    summary={
      count:rows.length,
      gross:Math.round(rows.reduce((a,x)=>a+Number(x.grossTotal||x.total||0),0)*100)/100,
      net:Math.round(rows.reduce((a,x)=>a+Number(x.total||0),0)*100)/100,
      discount:Math.round(rows.reduce((a,x)=>a+(Number(x.grossTotal||x.total||0)-Number(x.total||0)),0)*100)/100,
      commission:Math.round(rows.reduce((a,x)=>a+Number(x.commissionAmount||0),0)*100)/100
    };
    const byPerson=new Map();
    for(const t of rows){
      const pid=String(t.salespersonId||t.salespersonName||t.createdBy||'unknown');
      const pname=String(t.salespersonName||t.createdBy||'Personel');
      if(!byPerson.has(pid))byPerson.set(pid,{id:pid,name:pname,gross:0,net:0,count:0,commission:0,cancelled:0,cancelledCount:0,primLost:0,discount:0});
      const r=byPerson.get(pid);
      r.gross+=Number(t.grossTotal||t.total||0);r.net+=Number(t.total||0);r.count+=1;r.commission+=Number(t.commissionAmount||0);
    }
    ranking=[...byPerson.values()].map(x=>({...x,gross:Math.round(x.gross*100)/100,net:Math.round(x.net*100)/100,commission:Math.round(x.commission*100)/100})).sort((a,b)=>b.net-a.net);
  }else{
    rows=board.rows;
    summary={count:board.summary.count,gross:board.summary.gross,net:board.summary.net,discount:board.summary.discount,commission:board.summary.commission,cancelled:board.summary.cancelled};
  }
  const customerMap=new Map((s.customers||[]).map(c=>[String(c.id),c]));
  const accountMap=new Map((s.financeAccounts||[]).map(a=>[String(a.id),a.name]));
  const pendingByTarget=new Map();
  (s.cancellationRequests||[]).filter(r=>r.status==='pending').forEach(r=>pendingByTarget.set(`${r.targetType}:${r.targetId}`,r));
  const collections=(s.financeTransactions||[]).filter(t=>t.kind==='collection'&&!t.cancelled).map(t=>({
    ...t,
    customerName:customerMap.get(String(t.customerId))?.name||'',
    accountName:accountMap.get(String(t.accountId))||'',
    pendingCancel:Boolean(pendingByTarget.get(`collection:${t.id}`))
  }));
  res.json({ok:true,canManage:board.canManage,summary,rows,collections,people:board.people,ranking,period:board.period,label:board.label,from:board.from,to:board.to});
});
app.get('/web-api/admin/staff-sales-month',requireAdminOrStaffAny('finance_manage','finance_view','orders_manage','customers_manage','screen_my_sales','screen_staff_sales_report'),(req,res)=>{
  const s=readStore();
  const actor=currentActor(req);
  const canApprove=actorIsManager(req);
  const canManage=actorCanSeeAllStaffSales(req);
  const staffPortal=isStaffPortalReq(req);
  const {month,from,to}=monthBounds(req.query.month);
  const salespersonId=String(req.query.salespersonId||'');
  const customerMap=new Map((s.customers||[]).map(c=>[String(c.id),c]));
  let sales=(s.financeTransactions||[]).filter(t=>{
    if(t.kind!=='sale')return false;
    const key=txDateKey(t);
    return key && key>=from && key<=to;
  });
  if(staffPortal && !canManage){
    sales=sales.filter(t=>txBelongsToActor(t,actor));
  }else if(staffPortal && canManage && salespersonId){
    const people=salesPeople(s,req);
    const person=people.find(p=>String(p.id)===salespersonId);
    const fakeActor={id:salespersonId,name:person?.name||'',username:''};
    sales=sales.filter(t=>txBelongsToActor(t,fakeActor)||String(t.salespersonId||'')===salespersonId);
  }else if(!staffPortal && !canManage){
    sales=sales.filter(t=>txBelongsToActor(t,actor));
  }else if(!staffPortal && salespersonId){
    sales=sales.filter(t=>String(t.salespersonId||'')===salespersonId||txBelongsToActor(t,{id:salespersonId,name:''}));
  }
  sales=sales.map(t=>({...t,date:txDateKey(t)||t.date,customerName:customerMap.get(String(t.customerId||''))?.name||''}));
  const pendingMap=new Map();
  (s.cancellationRequests||[]).filter(r=>r.status==='pending'&&['sale','sale_return'].includes(r.targetType)).forEach(r=>{
    pendingMap.set(String(r.targetId),r);
  });
  const built=buildMonthSalesPrim(sales,pendingMap);
  const myRequests=(s.cancellationRequests||[]).filter(r=>{
    if(!['sale','sale_return','collection'].includes(r.targetType))return false;
    if(canManage)return true;
    return String(r.requestedById)===String(actor?.id||'')||String(r.requestedByName)===String(actor?.name||'');
  }).slice(0,80);
  res.json({
    ok:true,
    month,from,to,
    canManage,
    canApprove,
    staffPortal,
    summary:built.summary,
    rows:built.rows,
    requests:myRequests,
    people:(canManage||!staffPortal)?salesPeople(s,req):[],
    warning:'İptal ve iade talepleri yönetici onayına düşer. Onaylanmadan satış ve prim düşmez.'
  });
});
app.post('/web-api/admin/cancellation-request',requireAdminOrStaffAny('finance_manage','finance_view','orders_manage','customers_manage'),(req,res)=>{
  const s=readStore(),x=req.body||{},u=currentActor(req),canManage=actorIsManager(req);
  let targetType=String(x.targetType||'');
  const requestKind=String(x.requestKind||x.kind||'').toLowerCase()==='return'?'return':'cancel';
  if(targetType==='sale_return'){targetType='sale'}
  const targetId=String(x.targetId||''),reason=String(x.reason||'').trim();
  if(!['sale','collection','sale_edit'].includes(targetType))return res.status(400).json({error:'Geçersiz işlem türü'});
  if(!reason || reason.length<3)return res.status(400).json({error:'Sebep zorunludur (en az 3 karakter). Yönetici bu sebebi görür.'});
  const target=(s.financeTransactions||[]).find(t=>String(t.id)===targetId);
  if(!target)return res.status(404).json({error:'İşlem bulunamadı'});
  if(target.cancelled)return res.status(400).json({error:'İşlem zaten iptal/iade edilmiş'});
  if(!canManage && !txBelongsToActor(target,u))
    return res.status(403).json({error:'Yalnız kendi satışlarınız için iptal/iade talebi açabilirsiniz'});
  if((s.cancellationRequests||[]).some(r=>r.status==='pending'&&['sale','sale_return','sale_edit','collection'].includes(r.targetType)&&String(r.targetId)===targetId))
    return res.status(409).json({error:'Bu işlem için bekleyen onay talebi var'});

  if(targetType==='sale' && rapidSalesCatalog.isOpenRapidSale(target)){
    const result=cancelSaleInStore(s,target,u?.name||'Personel',reason);
    audit(s,'Rapid taslak silindi',target.reference||target.rapidSalesId||target.id,{reason,personel:u?.name||'Personel',direct:true});
    writeStore(s);
    return res.json({
      ok:true,direct:true,pendingApproval:false,result,
      message:'Rapid taslak silindi. Aynı satış bir daha Satış Takibi’ne düşmez.'
    });
  }

  if(targetType==='sale_edit'){
    let preview;
    try{
      const clone=JSON.parse(JSON.stringify(s));
      const saleClone=(clone.financeTransactions||[]).find(t=>String(t.id)===targetId);
      preview=applySaleEditInStore(clone,saleClone,x.payload||{},u?.name||'Personel',reason);
    }catch(e){return res.status(400).json({error:e.message})}
    const row={
      id:crypto.randomUUID(),targetType:'sale_edit',targetId,targetReference:target.reference||'',
      reason,status:'pending',requestedById:u?.id||'',requestedByName:u?.name||'Personel',
      requestedAt:new Date().toISOString(),reviewedBy:'',reviewedAt:'',reviewNote:'',
      payload:{after:x.payload||{},preview:{beforeTotal:preview.before.total,afterTotal:preview.after.total,itemCount:preview.after.items.length}}
    };
    s.cancellationRequests.unshift(row);
    audit(s,'Satış düzenleme onayı istendi',target.reference||target.id,{reason,personel:row.requestedByName});
    writeStore(s);return res.json({ok:true,direct:false,pendingApproval:true,row,managerWarning:true});
  }

  // İptal / iade her zaman yönetici onayına düşer — satıcı sebebini yazar, yönetici uyarılır
  const storedType=targetType==='sale'?(requestKind==='return'?'sale_return':'sale'):targetType;
  const row={
    id:crypto.randomUUID(),targetType:storedType,targetId,targetReference:target.reference||'',
    requestKind:targetType==='sale'?requestKind:'cancel',
    reason,status:'pending',
    requestedById:u?.id||'',requestedByName:u?.name||'Personel',
    requestedAt:new Date().toISOString(),reviewedBy:'',reviewedAt:'',reviewNote:'',
    saleTotal:Number(target.total||0),commissionAmount:Number(target.commissionAmount||0),
    customerName:(s.customers||[]).find(c=>String(c.id)===String(target.customerId||''))?.name||'',
    managerAlert:true
  };
  if(!Array.isArray(s.cancellationRequests))s.cancellationRequests=[];
  s.cancellationRequests.unshift(row);
  const label=requestKind==='return'?'İade talebi oluşturuldu':'İptal talebi oluşturuldu';
  audit(s,label,target.reference||target.id,{targetType:storedType,requestKind,reason,personel:row.requestedByName,commissionAmount:row.commissionAmount});
  writeStore(s);
  res.json({
    ok:true,direct:false,pendingApproval:true,row,
    managerWarning:true,
    message:requestKind==='return'
      ?'İade talebi yöneticiye gönderildi. Onaylanmadan satış ve prim düşmez.'
      :'İptal talebi yöneticiye gönderildi. Onaylanmadan satış ve prim düşmez.'
  });
});
app.get('/web-api/admin/cancellation-requests',requireAdminOrStaffAny('finance_manage','finance_view','orders_manage','customers_manage'),(req,res)=>{
  const s=readStore(),u=currentActor(req),canManage=actorIsManager(req);
  let rows=s.cancellationRequests||[];
  if(!canManage)rows=rows.filter(r=>String(r.requestedById)===String(u?.id||'')||String(r.requestedByName)===String(u?.name||''));
  const out=rows.map(r=>({...r,reviewedBy:sessionActor.resolveReviewedBy(s,r)||r.reviewedBy||''}));
  res.json({ok:true,canManage,rows:out,managerAlert:canManage&&out.some(r=>r.status==='pending')});
});
app.post('/web-api/admin/cancellation-request/:id/review',requireAdminOrStaffAny('finance_manage','finance_view','orders_manage','users_manage'),(req,res)=>{
  if(!actorIsManager(req))return res.status(403).json({error:'Yönetici onayı gerekli'});
  const s=readStore(),row=(s.cancellationRequests||[]).find(r=>String(r.id)===String(req.params.id));
  if(!row)return res.status(404).json({error:'İptal/iade talebi bulunamadı'});
  if(row.status!=='pending')return res.status(400).json({error:'Talep daha önce sonuçlandırılmış'});
  const action=String(req.body?.action||''),note=String(req.body?.note||'');
  const actor=sessionActor.actorDisplayName(currentActor(req),'Yönetici');
  if(action==='reject'){
    row.status='rejected';applyReviewActor(row,req);row.reviewNote=note;
    const rejectLabel=row.targetType==='customer_edit'?'Müşteri düzenleme reddedildi'
      :row.targetType==='customer_delete'?'Müşteri silme reddedildi'
      :row.targetType==='sale_edit'?'Satış düzenleme reddedildi'
      :(row.requestKind==='return'||row.targetType==='sale_return')?'İade talebi reddedildi':'İptal talebi reddedildi';
    audit(s,rejectLabel,row.targetReference||row.targetId,{note});
    writeStore(s);return res.json({ok:true,row});
  }
  if(action!=='approve')return res.status(400).json({error:'Geçersiz işlem'});
  if(row.targetType==='customer_edit'){
    const customer=(s.customers||[]).find(c=>String(c.id)===String(row.targetId));
    if(!customer)return res.status(404).json({error:'Müşteri bulunamadı'});
    try{
      const data=parseCustomerPayload({...(row.payload?.after||{}),id:customer.id});
      data.customerCode=customerCode.resolveForSave(s,data.customerCode,{existing:customer});
      applyCustomerData(customer,data);
      row.status='approved';applyReviewActor(row,req);row.reviewNote=note;
      audit(s,'Müşteri düzenleme onaylandı',customer.name,{reason:row.reason,personel:row.requestedByName});
      writeStore(s);return res.json({ok:true,row,customer:{...customer,balance:customerBalance(s,customer.id)}});
    }catch(e){return res.status(400).json({error:e.message})}
  }
  if(row.targetType==='customer_delete'){
    const customer=(s.customers||[]).find(c=>String(c.id)===String(row.targetId));
    if(!customer)return res.status(404).json({error:'Müşteri bulunamadı'});
    if(customer.active===false||customer.deletedAt){
      row.status='approved';applyReviewActor(row,req);row.reviewNote=note||'Zaten pasif';
      writeStore(s);return res.json({ok:true,row,alreadyDeleted:true});
    }
    customer.active=false;
    customer.deletedAt=new Date().toISOString();
    customer.deletedBy=actor;
    customer.deleteReason=row.reason||'';
    customer.updatedAt=new Date().toISOString();
    row.status='approved';applyReviewActor(row,req);row.reviewNote=note;
    audit(s,'Müşteri silme onaylandı',customer.name,{reason:row.reason,personel:row.requestedByName,balance:customerBalance(s,customer.id)});
    writeStore(s);
    return res.json({ok:true,row,customer:{...customer,balance:customerBalance(s,customer.id)}});
  }
  if(row.targetType==='sale_edit'){
    const sale=(s.financeTransactions||[]).find(t=>String(t.id)===String(row.targetId)&&t.kind==='sale');
    if(!sale)return res.status(404).json({error:'Satış bulunamadı'});
    try{
      const result=applySaleEditInStore(s,sale,row.payload?.after||{},actor,row.reason);
      row.status='approved';applyReviewActor(row,req);row.reviewNote=note;
      audit(s,'Satış düzenleme onaylandı',sale.reference||sale.id,{reason:row.reason,personel:row.requestedByName,total:result.after.total});
      writeStore(s);return res.json({ok:true,row,result});
    }catch(e){return res.status(400).json({error:e.message})}
  }
  const target=(s.financeTransactions||[]).find(t=>String(t.id)===String(row.targetId));
  if(!target)return res.status(404).json({error:'Bağlı işlem bulunamadı'});
  try{
    const isSaleCancel=row.targetType==='sale'||row.targetType==='sale_return';
    const result=isSaleCancel?cancelSaleInStore(s,target,actor,row.reason):cancelCollectionInStore(s,target,actor,row.reason);
    if(isSaleCancel && target){
      target.cancelKind=(row.requestKind==='return'||row.targetType==='sale_return')?'return':'cancel';
    }
    row.status='approved';applyReviewActor(row,req);row.reviewNote=note;
    const okLabel=(row.requestKind==='return'||row.targetType==='sale_return')?'İade talebi onaylandı':'İptal talebi onaylandı';
    audit(s,okLabel,row.targetReference||row.targetId,{targetType:row.targetType,reason:row.reason,commissionCancelled:target.cancelledCommissionAmount||0});
    writeStore(s);res.json({ok:true,row,result});
  }catch(e){res.status(400).json({error:e.message})}
});

app.get('/web-api/admin/dealer-settings',requireAdmin,(req,res)=>{
  const s=readStore();
  res.json({ok:true,rows:s.dealerSettings||[]});
});
app.post('/web-api/admin/dealer-settings',requireAdmin,(req,res)=>{
  const s=readStore(),rows=Array.isArray(req.body?.rows)?req.body.rows:[];
  const clean=rows.map(r=>({
    id:String(r.id||'').trim(),
    name:String(r.name||'').trim(),
    marginDividePct:Math.max(0,Number(r.marginDividePct)||0),
    commissionPct:Math.max(0,Number(r.commissionPct)||0),
    cashMaxDiscountPct:Math.max(0,Number(r.cashMaxDiscountPct)||0),
    cardMaxDiscountPct:Math.max(0,Number(r.cardMaxDiscountPct)||0),
    active:r.active!==false
  })).filter(r=>r.id&&r.name);
  if(!clean.length)return res.status(400).json({error:'En az bir bayi ayarı olmalıdır'});
  s.dealerSettings=clean;
  audit(s,'Bayi kâr / prim / iskonto ayarları güncellendi','Bayi Ayarları');
  writeStore(s);res.json({ok:true,rows:clean});
});

function normalizeInvoiceSeries(v,fallback){
  const s=String(v||'').toUpperCase().replace(/[^A-Z]/g,'').slice(0,3);
  return s.length===3?s:fallback;
}
function nextInvoiceSeq(n){
  const v=Math.round(Number(n)||1);
  return Math.min(999999999,Math.max(1,v));
}
/** GIB format: AAAYYYY######### — örn. ATK2026000000252 / ATA2026000000001 */
function formatGibInvoiceNumber(series,year,seq){
  return `${normalizeInvoiceSeries(series,'ATK')}${String(year)}${String(nextInvoiceSeq(seq)).padStart(9,'0')}`;
}
function allocateInvoiceNumber(cfg,docType,existing=''){
  if(String(existing||'').trim())return{number:String(existing).trim(),cfg,allocated:false};
  const year=new Date().getFullYear();
  const earsiv=String(docType||'').toLowerCase()==='earsiv';
  const series=earsiv
    ?normalizeInvoiceSeries(cfg.earsivSeries,'ATA')
    :normalizeInvoiceSeries(cfg.efaturaSeries,'ATK');
  const key=earsiv?'earsivNext':'efaturaNext';
  const seq=nextInvoiceSeq(cfg[key]);
  const number=formatGibInvoiceNumber(series,year,seq);
  cfg[key]=seq+1;
  if(earsiv)cfg.earsivSeries=series;else cfg.efaturaSeries=series;
  return{number,cfg,allocated:true,docType:earsiv?'earsiv':'efatura',series,seq};
}

app.get('/web-api/admin/invoice-integration',requireAdminOrStaffAny(...INVOICE_CENTER_VIEW_PERMS,'settings_manage'),(req,res)=>{
  const s=readStore(),cfg=s.invoiceIntegration||{};
  const year=new Date().getFullYear();
  const efSeries=normalizeInvoiceSeries(cfg.efaturaSeries,'ATK');
  const eaSeries=normalizeInvoiceSeries(cfg.earsivSeries,'ATA');
  const reveal=req.session?.admin===true||actorHasPermission(req,'settings_manage')||actorHasPermission(req,'invoices_manage');
  res.json({
    settings:{
      ...cfg,
      password:cfg.password?'********':'',
      rapid360:{
        ...rapid360.publicConfig(cfg.rapid360),
        okta:d365Auth.publicAuth(cfg.rapid360)
      },
      atakDms:atakGetE.publicConfig(cfg.atakDms,{reveal,baseUrl:publicBaseUrl(req)}),
      digitalPlanet:digitalPlanet.publicConfig(cfg.digitalPlanet,{reveal}),
      efaturaSeries:efSeries,
      earsivSeries:eaSeries,
      efaturaNext:nextInvoiceSeq(cfg.efaturaNext),
      earsivNext:nextInvoiceSeq(cfg.earsivNext),
      efaturaPreview:formatGibInvoiceNumber(efSeries,year,cfg.efaturaNext),
      earsivPreview:formatGibInvoiceNumber(eaSeries,year,cfg.earsivNext)
    },
    queueCount:(s.invoiceQueue||[]).filter(x=>!['issued','cancelled'].includes(x.status)).length
  });
});
app.post('/web-api/admin/invoice-integration',requireAdminOrStaffAny('settings_manage','invoices_manage'),(req,res)=>{
  const s=readStore(),x=req.body||{},old=s.invoiceIntegration||{};
  const env=['test','live'].includes(String(x.environment))?String(x.environment):(old.environment==='live'?'live':'test');
  const provider=['qnb-solist','qnb-esolutions','qnb-efinans','digital-planet'].includes(String(x.provider))?String(x.provider):(old.provider||'qnb-solist');
  s.invoiceIntegration={
    ...old,
    provider,environment:env,
    enabled:x.enabled!=null?(x.enabled===true||String(x.enabled)==='true'):(old.enabled===true),
    companyVkn:String(x.companyVkn!=null?x.companyVkn:old.companyVkn||'').trim(),
    companyTitle:String(x.companyTitle!=null?x.companyTitle:old.companyTitle||'').trim(),
    companyTaxOffice:String(x.companyTaxOffice!=null?x.companyTaxOffice:old.companyTaxOffice||ATAK_COMPANY.taxOffice).trim(),
    companyAddress:String(x.companyAddress!=null?x.companyAddress:old.companyAddress||ATAK_COMPANY.address).trim(),
    companyCity:String(x.companyCity!=null?x.companyCity:old.companyCity||'').trim(),
    companyDistrict:String(x.companyDistrict!=null?x.companyDistrict:old.companyDistrict||'').trim(),
    companyPhone:String(x.companyPhone!=null?x.companyPhone:old.companyPhone||'').trim(),
    companyEmail:String(x.companyEmail!=null?x.companyEmail:old.companyEmail||'').trim(),
    mersisNo:String(x.mersisNo!=null?x.mersisNo:old.mersisNo||'').trim(),
    senderAlias:String(x.senderAlias||'').trim(),
    gbAlias:String(x.gbAlias||x.senderAlias||'').trim(),
    pkAlias:String(x.pkAlias||'').trim(),
    webServiceUrl:String(x.webServiceUrl||'').trim(),
    username:String(x.username||'').trim(),
    password:String(x.password||'')==='********'?String(old.password||''):String(x.password||''),
    draftMode:x.draftMode!==false&&String(x.draftMode)!=='false',
    autoDetectType:x.autoDetectType!==false&&String(x.autoDetectType)!=='false',
    efaturaSeries:normalizeInvoiceSeries(x.efaturaSeries!=null?x.efaturaSeries:old.efaturaSeries,'ATK'),
    earsivSeries:normalizeInvoiceSeries(x.earsivSeries!=null?x.earsivSeries:old.earsivSeries,'ATA'),
    efaturaNext:nextInvoiceSeq(x.efaturaNext!=null?x.efaturaNext:old.efaturaNext),
    earsivNext:nextInvoiceSeq(x.earsivNext!=null?x.earsivNext:old.earsivNext),
    rapid360:(()=>{
      const prev=old.rapid360||{};
      const incoming=x.rapid360&&typeof x.rapid360==='object'?x.rapid360:{};
      const secretRaw=incoming.clientSecret!=null?incoming.clientSecret:x.rapid360Secret;
      return{
        ...prev,
        url:String(incoming.url!=null?incoming.url:(x.rapid360Url!=null?x.rapid360Url:prev.url||'')).trim().split('?')[0],
        clientId:String(incoming.clientId!=null?incoming.clientId:(x.rapid360ClientId!=null?x.rapid360ClientId:prev.clientId||'')).trim(),
        clientSecret:String(secretRaw||'')==='********'?String(prev.clientSecret||''):String(secretRaw!=null?secretRaw:prev.clientSecret||''),
        dealerId:String(incoming.dealerId!=null?incoming.dealerId:(x.rapid360DealerId!=null?x.rapid360DealerId:prev.dealerId||'')).trim(),
        eInvoiceCode:String(incoming.eInvoiceCode!=null?incoming.eInvoiceCode:(x.rapid360Code!=null?x.rapid360Code:prev.eInvoiceCode||'')).trim(),
        systemId:String(incoming.systemId!=null?incoming.systemId:(x.rapid360SystemId!=null?x.rapid360SystemId:prev.systemId||'1')).trim()||'1',
        salesUrl:String(incoming.salesUrl!=null?incoming.salesUrl:(x.rapid360SalesUrl!=null?x.rapid360SalesUrl:prev.salesUrl||'')).trim().split('?')[0],
        oktaUser:String(incoming.oktaUser!=null?incoming.oktaUser:(x.rapid360OktaUser!=null?x.rapid360OktaUser:prev.oktaUser||'')).trim(),
        oktaPassword:(()=>{
          const raw=incoming.oktaPassword!=null?incoming.oktaPassword:x.rapid360OktaPass;
          if(raw==null)return String(prev.oktaPassword||'');
          const v=String(raw);
          return v==='********'?String(prev.oktaPassword||''):v;
        })(),
        salesStore:String(incoming.salesStore!=null?incoming.salesStore:(x.rapid360SalesStore!=null?x.rapid360SalesStore:prev.salesStore||'340334')).trim()||'340334',
        salesCompany:String(incoming.salesCompany!=null?incoming.salesCompany:(x.rapid360SalesCompany!=null?x.rapid360SalesCompany:prev.salesCompany||'2521')).trim()||'2521',
        dynamicsUrl:String(incoming.dynamicsUrl!=null?incoming.dynamicsUrl:(x.rapid360DynamicsUrl!=null?x.rapid360DynamicsUrl:prev.dynamicsUrl||'')).trim(),
        aadTenant:String(incoming.aadTenant!=null?incoming.aadTenant:(x.rapid360AadTenant!=null?x.rapid360AadTenant:prev.aadTenant||'')).trim(),
        oauthClientId:String(incoming.oauthClientId!=null?incoming.oauthClientId:(x.rapid360OauthClientId!=null?x.rapid360OauthClientId:prev.oauthClientId||'')).trim(),
        odataEntity:String(incoming.odataEntity!=null?incoming.odataEntity:(x.rapid360OdataEntity!=null?x.rapid360OdataEntity:prev.odataEntity||'')).trim(),
        d365Auth:(()=>{
          const prevAuth=prev.d365Auth&&typeof prev.d365Auth==='object'?prev.d365Auth:{};
          const dyn=String(incoming.dynamicsUrl!=null?incoming.dynamicsUrl:(x.rapid360DynamicsUrl!=null?x.rapid360DynamicsUrl:prevAuth.dynamicsUrl||prev.dynamicsUrl||'')).trim();
          return{
            ...prevAuth,
            dynamicsUrl:dyn||prevAuth.dynamicsUrl||'',
            tenant:String(incoming.aadTenant!=null?incoming.aadTenant:(x.rapid360AadTenant!=null?x.rapid360AadTenant:prevAuth.tenant||'')).trim()||prevAuth.tenant||'',
            oauthClientId:String(incoming.oauthClientId!=null?incoming.oauthClientId:(x.rapid360OauthClientId!=null?x.rapid360OauthClientId:prevAuth.oauthClientId||'')).trim()||prevAuth.oauthClientId||'',
            odataEntity:String(incoming.odataEntity!=null?incoming.odataEntity:(x.rapid360OdataEntity!=null?x.rapid360OdataEntity:prevAuth.odataEntity||'')).trim()||prevAuth.odataEntity||''
          };
        })(),
        addReturns:(incoming.addReturns!=null?incoming.addReturns:x.rapid360AddReturns)!=null
          ? (incoming.addReturns===true||incoming.addReturns==='true'||x.rapid360AddReturns===true||x.rapid360AddReturns==='true'||x.rapid360AddReturns==='on')
          : prev.addReturns!==false
      };
    })(),
    atakDms:(()=>{
      const incoming=x.atakDms&&typeof x.atakDms==='object'?x.atakDms:{};
      const rotate=x.atakDmsRotate===true||x.atakDmsRotate==='true'||incoming.rotate===true;
      return atakGetE.mergeIncoming(old.atakDms,{
        enabled:incoming.enabled!=null?incoming.enabled:x.atakDmsEnabled,
        includeInbox:incoming.includeInbox!=null?incoming.includeInbox:x.atakDmsIncludeInbox,
        dealerId:incoming.dealerId!=null?incoming.dealerId:x.atakDmsDealerId,
        eInvoiceCode:incoming.eInvoiceCode!=null?incoming.eInvoiceCode:x.atakDmsCode,
        systemId:incoming.systemId!=null?incoming.systemId:x.atakDmsSystemId,
        clientId:incoming.clientId!=null?incoming.clientId:x.atakDmsClientId,
        clientSecret:incoming.clientSecret!=null?incoming.clientSecret:x.atakDmsSecret,
        allowedIps:incoming.allowedIps!=null?incoming.allowedIps:x.atakDmsAllowedIps
      },{rotate});
    })(),
    digitalPlanet:digitalPlanet.mergeIncoming(old.digitalPlanet, x.digitalPlanet&&typeof x.digitalPlanet==='object'?x.digitalPlanet:{
      enabled:x.dpEnabled,
      environment:x.dpEnvironment,
      serviceUrl:x.dpServiceUrl,
      corporateCode:x.dpCorporateCode,
      loginName:x.dpLoginName,
      password:x.dpPassword,
      templateCode:x.dpTemplateCode,
      mapCode:x.dpMapCode,
      receiverPostboxName:x.dpPostbox
    })
  };
  if(rapid360.isChairmanMuleConsume(s.invoiceIntegration.rapid360)){
    return res.status(400).json({error:'Başkanın Arçelik Rapid360 hesabı (DealerID 21134761) Atak gelen kutusuna kaydedilmez.'});
  }
  s.invoiceIntegration.rapid360=rapid360.sanitizeConsumeConfig(s.invoiceIntegration.rapid360);
  audit(s,'Fatura entegrasyon ayarları güncellendi','Fatura Entegrasyonu',{environment:env,enabled:s.invoiceIntegration.enabled,provider,efaturaSeries:s.invoiceIntegration.efaturaSeries,earsivSeries:s.invoiceIntegration.earsivSeries,digitalPlanet:!!s.invoiceIntegration.digitalPlanet?.corporateCode});writeStore(s);res.json({ok:true,settings:{efaturaSeries:s.invoiceIntegration.efaturaSeries,earsivSeries:s.invoiceIntegration.earsivSeries,efaturaNext:s.invoiceIntegration.efaturaNext,earsivNext:s.invoiceIntegration.earsivNext,digitalPlanet:digitalPlanet.publicConfig(s.invoiceIntegration.digitalPlanet,{reveal:false})}});
});
app.post('/web-api/admin/invoice-integration/atak-dms-rotate',requireAdminOrStaffAny('settings_manage','invoices_manage'),(req,res)=>{
  const s=readStore(),old=s.invoiceIntegration||{};
  s.invoiceIntegration={...old,atakDms:atakGetE.mergeIncoming(old.atakDms,{},{rotate:true})};
  audit(s,'Atak geteinvoices anahtarları yenilendi','Fatura Entegrasyonu',{dealerId:s.invoiceIntegration.atakDms.dealerId});
  writeStore(s);
  const reveal=req.session?.admin===true||actorHasPermission(req,'settings_manage')||actorHasPermission(req,'invoices_manage');
  res.json({ok:true,atakDms:atakGetE.publicConfig(s.invoiceIntegration.atakDms,{reveal,baseUrl:publicBaseUrl(req)})});
});
app.post('/web-api/admin/invoice-integration/digital-planet-test',requireAdminOrStaffAny('settings_manage','invoices_manage'),async(req,res)=>{
  const s=readStore();
  const incoming=req.body&&typeof req.body==='object'?req.body:{};
  const cfg=digitalPlanet.mergeIncoming((s.invoiceIntegration||{}).digitalPlanet, incoming);
  const auth=await digitalPlanet.getTicket(cfg);
  if(!auth.ok)return res.status(400).json({ok:false,error:auth.error||'Dijital Planet girişi başarısız'});
  res.json({ok:true,message:'Dijital Planet girişi başarılı',corporateCode:cfg.corporateCode});
});
app.post('/web-api/admin/invoice-integration/test',requireAdminOrStaffAny(...INVOICE_CENTER_VIEW_PERMS,'settings_manage'),(req,res)=>{
  const s=readStore(),c=s.invoiceIntegration||{};
  const dms=atakGetE.publicConfig(c.atakDms,{reveal:false,baseUrl:publicBaseUrl(req)});
  const rz=rapid360.publicConfig(c.rapid360);
  const dp=digitalPlanet.publicConfig(c.digitalPlanet,{reveal:false});
  const vkn=String(c.companyVkn||'').replace(/\D/g,'');
  const checks=[
    {name:'Firma VKN',ok:vkn.length>=10,detail:vkn||'Yazın'},
    {name:'Firma ünvanı',ok:!!String(c.companyTitle||'').trim(),detail:c.companyTitle||'Yazın'},
    {name:'e-Fatura seri',ok:!!String(c.efaturaSeries||c.earsivSeries||'').trim(),detail:`${c.efaturaSeries||'ATK'} / ${c.earsivSeries||'ATA'}`},
    {name:'Dijital Planet',ok:!!dp.ready,detail:dp.ready?`Firma ${dp.corporateCode}`:'CorporateCode / kullanıcı / şifre yazın'},
    {name:'Arçelik Rapid360',ok:!rz.blocked,detail:rz.blocked?'Başkan hesabı kapalı':(rz.ready?`DealerID ${rz.dealerId}`:'Örnek link gelen kutuya çekilmez')},
    {name:'Atak geteinvoices',ok:!!dms.ready,detail:dms.ready?`${dms.path} · DealerID ${dms.dealerId}`:'Eksik'}
  ];
  res.json({ok:checks.every(x=>x.ok),mode:'atak',checks,digitalPlanet:{ready:dp.ready,corporateCode:dp.corporateCode},atakDms:{path:dms.path,aliasPath:dms.aliasPath,copyUrlMasked:dms.copyUrlMasked},note:'Fatura aktarımı Rapid360 geteinvoices web servisidir. Digital Planet SOAP ayrı protokoldür.'});
});
app.get('/web-api/admin/invoice-queue',requireAdminOrStaffAny(...INVOICE_CENTER_VIEW_PERMS),(req,res)=>{const s=readStore();res.json({rows:(s.invoiceQueue||[]).slice().sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)))})});
/** Faturalar özet: kuyruk klasörleri + Rapid360 gelen + bekleyen satış faturaları */
app.get('/web-api/admin/invoice-center',requireAdminOrStaffAny(...INVOICE_CENTER_VIEW_PERMS),(req,res)=>{
  const s=readStore();
  const cfg=s.invoiceIntegration||{};
  let queue=(s.invoiceQueue||[]).slice().sort((a,b)=>String(b.createdAt||'').localeCompare(String(a.createdAt||'')));
  if(!staffSeesAllInvoices(req)){
    const actor=currentActor(req);
    const salesById=new Map((s.financeTransactions||[]).filter(t=>t.kind==='sale').map(t=>[String(t.id),t]));
    queue=queue.filter(r=>txBelongsToActor(salesById.get(String(r.saleId||''))||r,actor));
  }
  const inbox=(s.invoiceInbox||[]).filter(row=>!rapid360.isForeignInboxRow(row)).slice().sort((a,b)=>String(b.invoiceDate||b.createdAt||'').localeCompare(String(a.invoiceDate||a.createdAt||'')));
  const responses=(s.invoiceAppResponses||[]).slice();
  const customerMap=new Map((s.customers||[]).map(c=>[String(c.id),c]));
  const salesPending=(s.financeTransactions||[])
    .filter(t=>t.kind==='sale'&&!t.cancelled&&!rapidSalesCatalog.isOpenRapidSale(t)&&saleNeedsInvoice(t.invoiceStatus))
    .filter(t=>staffSeesAllInvoices(req)||txBelongsToActor(t,currentActor(req)))
    .map(t=>({
      id:t.id,reference:t.reference||'',date:t.date||'',customerId:t.customerId||'',
      customerName:customerMap.get(String(t.customerId))?.name||'',total:Number(t.total||0),
      paymentMethod:t.paymentMethod||'',invoiceStatus:t.invoiceStatus||'pending',
      invoiceQueueId:t.invoiceQueueId||'',dealerId:t.dealerId||'',dealerName:t.dealerName||t.dealer?.name||''
    }))
    .sort((a,b)=>String(a.date||'').localeCompare(String(b.date||''))||String(a.reference||'').localeCompare(String(b.reference||'')));
  const isSent=r=>['issued','draft_sent','queued_remote','queued'].includes(String(r.status||''));
  const isPending=r=>['pending','ready'].includes(String(r.status||''))||!r.status;
  const isError=r=>String(r.status||'')==='error';
  const isArch=r=>['cancelled','archived'].includes(String(r.status||''));
  const isEf=r=>{const t=String(r.docType||r.invoiceType||'').toLowerCase();return t==='efatura'||t==='temelfatura'||t==='ticarifatura'||!t||t==='auto'};
  const isEa=r=>String(r.docType||r.invoiceType||'').toLowerCase()==='earsiv';
  const inboxEf=inbox.filter(r=>String(r.docType||r.profile||'efatura').toLowerCase()!=='earsiv');
  const inboxEa=inbox.filter(r=>String(r.docType||r.profile||'').toLowerCase()==='earsiv');
  const ef=queue.filter(isEf),ea=queue.filter(isEa);
  const counts={
    sales_pending:salesPending.length,
    ef_out_pending:ef.filter(isPending).length,
    ef_out_sent:ef.filter(isSent).length,
    ef_out_error:ef.filter(isError).length,
    ef_out_archive:ef.filter(isArch).length,
    ef_in_incoming:inboxEf.filter(r=>r.status!=='archived').length,
    ef_in_responses:responses.length,
    ef_in_archive:inboxEf.filter(r=>r.status==='archived').length,
    ea_out_pending:ea.filter(isPending).length,
    ea_out_sent:ea.filter(isSent).length,
    ea_out_error:ea.filter(isError).length,
    ea_out_archive:ea.filter(isArch).length,
    ea_in_incoming:inboxEa.filter(r=>r.status!=='archived').length,
    ea_in_archive:inboxEa.filter(r=>r.status==='archived').length
  };
  res.json({
    ok:true,
    settings:{provider:cfg.provider||'qnb-solist',environment:cfg.environment||'test',enabled:!!cfg.enabled,companyTitle:cfg.companyTitle||'',companyVkn:cfg.companyVkn||'',senderAlias:cfg.senderAlias||cfg.gbAlias||'',pkAlias:cfg.pkAlias||'',efaturaSeries:normalizeInvoiceSeries(cfg.efaturaSeries,'ATK'),earsivSeries:normalizeInvoiceSeries(cfg.earsivSeries,'ATA'),efaturaNext:nextInvoiceSeq(cfg.efaturaNext),earsivNext:nextInvoiceSeq(cfg.earsivNext),rapid360:rapid360.publicConfig(cfg.rapid360),atakDms:atakGetE.publicConfig(cfg.atakDms,{reveal:req.session?.admin===true||actorHasPermission(req,'settings_manage')||actorHasPermission(req,'invoices_manage'),baseUrl:publicBaseUrl(req)}),digitalPlanet:digitalPlanet.publicConfig(cfg.digitalPlanet,{reveal:req.session?.admin===true||actorHasPermission(req,'settings_manage')||actorHasPermission(req,'invoices_manage')})},
    counts,queue,inbox,responses,salesPending,
    portal:isStaffPortalReq(req)?'staff':'admin',
    canSetup:req.session?.admin===true||actorHasPermission(req,'settings_manage')||actorHasPermission(req,'invoices_manage'),
    canIssue:req.session?.admin===true||staffCanInvoice(req),
    note:'Fatura aktarımı Rapid360 geteinvoices web servisidir. EVA Rapid Veri Çek bunu çeker. Digital Planet SOAP ayrı protokoldür; kayıtlı değilse Atak kendisi kesmez.'
  });
});
app.post('/web-api/admin/invoice-center/portal-query',requireAdminOrStaffAny(...INVOICE_CENTER_VIEW_PERMS),async(req,res)=>{
  const s=readStore(),cfg=s.invoiceIntegration||{};
  const x=req.body||{};
  const days=Math.min(90,Math.max(1,Math.round(Number(x.days)||14)));
  const end=x.endDate?new Date(String(x.endDate)):new Date();
  const start=x.startDate?new Date(String(x.startDate)):new Date(end.getTime()-(days-1)*86400000);
  const rz=cfg.rapid360||{};
  const pub=rapid360.publicConfig(rz);
  if(pub.blocked||rapid360.isChairmanMuleConsume(rz)){
    return res.status(400).json({ok:false,error:'Başkanın Arçelik Rapid360 faturaları Atak gelen kutusuna çekilmez. Bu ekranda yalnızca ATAKHOME faturaları durur.'});
  }
  const ready=pub.ready;
  if(ready){
    try{
      const out=await rapid360.fetchGetEInvoices(rz,{startDate:start,endDate:end});
      const merge=rapid360.mergeInbox(s,out.invoices);
      rz.lastSyncAt=new Date().toISOString();
      rz.lastCount=out.count;
      rz.lastError='';
      s.invoiceIntegration.rapid360=rz;
      audit(s,'Rapid360 e-fatura çekildi','Gelen Kutusu',{added:merge.added,updated:merge.updated,count:out.count});
      writeStore(s);
      const msg=out.empty
        ? `Rapid360 bağlandı, bu aralıkta fatura yok (${days} gün). Örnek JSON dönerseniz alan eşlemesini netleştiririz.`
        : `Rapid360: ${out.count} fatura · ${merge.added} yeni · ${merge.updated} güncellendi`;
      return res.json({ok:true,mode:'rapid360',synced:merge.added,updated:merge.updated,count:out.count,empty:out.empty,sampleKeys:out.sampleKeys,message:msg});
    }catch(e){
      rz.lastError=e.message||'Rapid360 hata';
      s.invoiceIntegration.rapid360=rz;
      writeStore(s);
      return res.status(502).json({error:e.message||'Rapid360 servisine ulaşılamadı',mode:'rapid360'});
    }
  }
  const checks=qnbSolist.readinessChecks(cfg);
  const qnbReady=checks.filter(c=>['Firma VKN','WSDL / servis URL','Kullanıcı','Şifre'].includes(c.name)).every(c=>c.ok)&&cfg.enabled;
  if(!qnbReady){
    return res.json({
      ok:true,mode:'local_only',synced:0,
      message:'Gelen kutu başkanın Rapid360 linkinden doldurulmaz. Firmaya verilen geteinvoices, Atak’ın kendi satış faturaları içindir.',
      checks
    });
  }
  res.json({
    ok:true,mode:'stub',synced:0,
    message:'Portal sorgu noktası hazır (SOAP stub). QNB Çözüm Merkezi WSDL metodunu bağlayınca canlı çekim başlar.',
    checks
  });
});
app.post('/web-api/admin/invoice-queue/:id/retry',requireAdminOrStaffAny('invoices_manage','sale_invoice_qnb','orders_manage'),async(req,res)=>{
  if(isStaffPortalReq(req) && !staffCanInvoice(req)){
    return res.status(403).json({error:'Fatura kesme yetkiniz yok — yöneticiden sale_invoice_qnb açın'});
  }
  const s=readStore(),r=(s.invoiceQueue||[]).find(x=>x.id===req.params.id);
  if(!r)return res.status(404).json({error:'Fatura kaydı bulunamadı'});
  const sale=(s.financeTransactions||[]).find(t=>String(t.id)===String(r.saleId)&&t.kind==='sale');
  const customer=(s.customers||[]).find(c=>String(c.id)===String(r.customerId||sale?.customerId))||{};
  const cfg=s.invoiceIntegration||{};
  try{
    const out=await qnbSolist.sendOrQueueInvoice({record:r,sale:sale||r,customer,cfg});
    if(out && out.ok===false){
      if(out.keepPending||out.eva){
        return res.status(409).json({ok:false,eva:true,keepPending:true,error:out.message||'Satış Faturalar listesinde kalsın'});
      }
      r.status='error';
      r.error=out.message||'Dijital Planet hata';
      r.providerMessage=out.message||'';
      r.updatedAt=new Date().toISOString();
      writeStore(s);
      return res.status(502).json({error:out.message||'Dijital Planet gönderilemedi',result:out});
    }
    r.status=out.status||'ready';
    r.docType=out.docType||r.docType;
    r.ublXml=out.ublXml||r.ublXml;
    r.providerMessage=out.message||'';
    r.error='';
    r.updatedAt=new Date().toISOString();
    writeStore(s);
    res.json({ok:true,row:r,result:out});
  }catch(e){
    r.status='error';r.error=e.message;r.updatedAt=new Date().toISOString();writeStore(s);
    res.status(500).json({error:e.message});
  }
});
function sendInvoicePrint(res, {record, sale, customer, cfg, settings}){
  const html=invoicePrint.buildInvoicePrintHtml({
    company:cfg||{},
    customer:customer||record?.customer||{},
    record:record||{},
    sale:sale||{},
    settings:settings||{}
  });
  res.type('html').send(html);
}
app.get('/web-api/admin/invoice-queue/:id/print',requireAdminOrStaffAny(...INVOICE_CENTER_VIEW_PERMS,'orders_manage'),(req,res)=>{
  const s=readStore();
  const record=(s.invoiceQueue||[]).find(x=>String(x.id)===String(req.params.id));
  if(!record)return res.status(404).send('Fatura kaydı bulunamadı');
  const sale=(s.financeTransactions||[]).find(t=>String(t.id)===String(record.saleId)&&t.kind==='sale')||{};
  if(!staffSeesAllInvoices(req) && !txBelongsToActor(sale,currentActor(req))){
    return res.status(403).send('Bu faturayı görme yetkiniz yok');
  }
  const customer=(s.customers||[]).find(c=>String(c.id)===String(record.customerId||sale.customerId))||record.customer||{};
  sendInvoicePrint(res,{record,sale,customer,cfg:s.invoiceIntegration||{},settings:s.settings||{}});
});
app.get('/web-api/admin/sale/:id/invoice-print',requireAdminOrStaffAny(...INVOICE_CENTER_VIEW_PERMS),(req,res)=>{
  const s=readStore();
  const sale=(s.financeTransactions||[]).find(t=>String(t.id)===String(req.params.id)&&t.kind==='sale');
  if(!sale)return res.status(404).send('Satış bulunamadı');
  if(!staffSeesAllInvoices(req) && !txBelongsToActor(sale,currentActor(req))){
    return res.status(403).send('Bu faturayı görme yetkiniz yok');
  }
  const record=(s.invoiceQueue||[]).find(x=>String(x.saleId)===String(sale.id))||{
    invoiceNumber:sale.invoiceNumber||sale.reference,invoiceDate:sale.invoiceDate||sale.date,
    reference:sale.reference,status:sale.invoiceStatus||'pending',docType:sale.invoiceType||'auto',
    total:sale.total,items:sale.items||[],uuid:sale.uuid||''
  };
  const customer=(s.customers||[]).find(c=>String(c.id)===String(sale.customerId))||{};
  sendInvoicePrint(res,{record,sale,customer,cfg:s.invoiceIntegration||{},settings:s.settings||{}});
});
app.post('/web-api/admin/sale/:id/issue-invoice',requireAdminOrStaffAny('orders_manage','screen_sales_center','sale_invoice_qnb','invoices_manage','finance_manage'),async(req,res)=>{
  if(isStaffPortalReq(req) && !staffCanInvoice(req)){
    return res.status(403).json({error:'Fatura kesme yetkiniz yok — yöneticiden sale_invoice_qnb açın'});
  }
  const s=readStore();
  const sale=(s.financeTransactions||[]).find(t=>String(t.id)===String(req.params.id)&&t.kind==='sale'&&!t.cancelled);
  if(!sale)return res.status(404).json({error:'Satış bulunamadı'});
  const customer=(s.customers||[]).find(c=>String(c.id)===String(sale.customerId));
  if(!customer)return res.status(400).json({error:'Satış müşterisi bulunamadı'});
  const prefer=String(req.body?.billingParty||sale.billingParty||customer.invoiceType||'individual');
  const invoiceParty=resolveCustomerInvoiceParty(customer,prefer);
  if(!customer.email&&!invoiceParty.taxNumber){
    return res.status(400).json({error:'Fatura için müşteride e-posta veya VKN/TCKN olmalı'});
  }
  if(prefer==='corporate'&&!customerHasCorporateBilling(customer)){
    return res.status(400).json({error:'Kurumsal fatura için müşteri kartına firma ünvanı ve VKN ekleyin'});
  }
  const cfg=s.invoiceIntegration||{};
  const dpReady=digitalPlanet.isReady(digitalPlanet.ensureConfig(cfg.digitalPlanet).cfg);
  if(!dpReady){
    return res.status(409).json({
      ok:false,
      eva:true,
      keepPending:true,
      error:'Digital Planet SOAP kayıtlı değil. Satış Faturalar listesinde kaldı. EVA Rapid360 → Rapid Veri Çek faturayı oradan kessin.'
    });
  }
  let record=(s.invoiceQueue||[]).find(x=>String(x.saleId)===String(sale.id));
  if(!record){
    record={
      id:crypto.randomUUID(),saleId:sale.id,reference:sale.reference||'',customerId:customer.id,
      customer:{name:invoiceParty.name,phone:invoiceParty.phone,email:invoiceParty.email,taxNumber:invoiceParty.taxNumber,taxNo:invoiceParty.taxNo,tckn:invoiceParty.tckn,taxOffice:invoiceParty.taxOffice,companyName:invoiceParty.companyName,invoiceType:invoiceParty.invoiceType,address:invoiceParty.address,city:invoiceParty.city,district:invoiceParty.district},
      items:(sale.items||[]).map(i=>({...i})),total:Number(sale.total||0),
      status:'pending',invoiceType:'auto',provider:cfg.provider||'qnb-solist',
      providerDocumentId:'',uuid:crypto.randomUUID(),invoiceNumber:sale.invoiceNumber||'',invoiceDate:todayISO(),
      error:'',ublXml:'',paymentNote:invoicePaymentNote.formatInvoicePaymentNote(sale),createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()
    };
    s.invoiceQueue.push(record);
    sale.invoiceQueueId=record.id;
  }else{
    record.customer={name:invoiceParty.name,phone:invoiceParty.phone,email:invoiceParty.email,taxNumber:invoiceParty.taxNumber,taxNo:invoiceParty.taxNo,tckn:invoiceParty.tckn,taxOffice:invoiceParty.taxOffice,companyName:invoiceParty.companyName,invoiceType:invoiceParty.invoiceType,address:invoiceParty.address,city:invoiceParty.city,district:invoiceParty.district};
    record.paymentNote=invoicePaymentNote.formatInvoicePaymentNote(sale);
  }
  const docTypeHint=qnbSolist.detectDocumentType(invoiceParty,cfg);
  const alloc=allocateInvoiceNumber(cfg,docTypeHint,record.invoiceNumber||sale.invoiceNumber||'');
  s.invoiceIntegration=cfg;
  record.invoiceNumber=alloc.number;
  sale.invoiceNumber=alloc.number;
  sale.paymentNote=invoicePaymentNote.formatInvoicePaymentNote(sale);
  record.paymentNote=sale.paymentNote;
  const out=await qnbSolist.sendOrQueueInvoice({record,sale:{...sale,invoiceNumber:alloc.number},customer:invoiceParty,cfg});
  if(out && out.ok===false){
    if(out.keepPending||out.eva){
      return res.status(409).json({ok:false,eva:true,keepPending:true,error:out.message||'Satış Faturalar listesinde kaldı'});
    }
    record.status='error';
    record.error=out.message||'Dijital Planet hata';
    record.ublXml=out.ublXml||record.ublXml;
    record.providerMessage=out.message||'';
    record.updatedAt=new Date().toISOString();
    sale.invoiceStatus='pending';
    writeStore(s);
    return res.status(502).json({error:out.message||'Dijital Planet gönderilemedi',result:out,keepPending:true});
  }
  if(out.providerDocumentId)record.providerDocumentId=out.providerDocumentId;
  if(out.uuid)record.uuid=out.uuid;
  record.status=out.status||'ready';
  record.docType=out.docType||docTypeHint;
  record.ublXml=out.ublXml;
  record.providerMessage=out.message||'';
  record.updatedAt=new Date().toISOString();
  sale.billingParty=invoiceParty.partyType;
  sale.invoicePartyType=invoiceParty.partyType;
  sale.invoicePartyName=invoiceParty.name;
  sale.invoiceStatus=out.status==='issued'?'issued':'queued';
  sale.invoiceType=out.docType||docTypeHint;
  sale.invoiceUuid=record.uuid;
  sale.updatedAt=new Date().toISOString();
  audit(s,'Fatura Dijital Planet’e gönderildi',invoiceParty.name,{saleId:sale.id,status:record.status,docType:record.docType,invoiceNumber:record.invoiceNumber,party:invoiceParty.partyType,mode:out.mode||''});
  writeStore(s);
  res.json({ok:true,record,result:out,sale:{id:sale.id,invoiceStatus:sale.invoiceStatus,invoiceType:sale.invoiceType,invoiceNumber:sale.invoiceNumber,billingParty:sale.billingParty}});
});

function htmlEsc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function moneyTR(v){return Number(v||0).toLocaleString('tr-TR',{style:'currency',currency:'TRY'})}
function printDocShell(title,body,opts={}){
  const auto=opts.autoPrint!==false;
  return `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEsc(title)}</title>
<style>
@page{size:A4;margin:12mm}
*{box-sizing:border-box}
body{margin:0;background:#d9e2ec;color:#13233f;font:13px/1.45 "Segoe UI",Arial,sans-serif}
.toolbar{position:sticky;top:0;z-index:5;display:flex;flex-wrap:wrap;gap:8px;justify-content:center;align-items:center;padding:12px;background:#0b2a55;color:#fff;box-shadow:0 6px 20px #0004}
.toolbar b{margin-right:8px}
.toolbar button,.toolbar a{appearance:none;border:0;border-radius:8px;padding:10px 14px;font-weight:800;cursor:pointer;text-decoration:none;color:#0b2a55;background:#fff}
.toolbar button.primary{background:#dda20c;color:#1a1300}
.sheet{width:210mm;min-height:297mm;margin:16px auto;background:#fff;padding:14mm 14mm 12mm;box-shadow:0 10px 30px #0002;page-break-after:always}
.sheet:last-child,.sheet.a4-one{page-break-after:auto}
.sheet.a4-one{min-height:auto;padding:8mm;margin:8px auto}
@media print{body{background:#fff}.toolbar{display:none}.sheet{margin:0;box-shadow:none;width:auto;min-height:297mm;height:297mm}.sheet.a4-one{margin:0;box-shadow:none;width:auto;min-height:auto}}
.doc-head{display:flex;justify-content:space-between;gap:16px;border-bottom:3px solid #0b2a55;padding-bottom:12px;margin-bottom:14px}
.brand{font-size:22px;font-weight:900;color:#0b2a55;letter-spacing:.02em}
.brand small{display:block;font-size:11px;font-weight:600;color:#66768d;margin-top:3px}
.doc-meta{text-align:right;font-size:12px;color:#4b5b73}
.doc-meta b{display:block;font-size:16px;color:#0b2a55;margin-bottom:4px}
h2.doc-title{margin:0 0 12px;font-size:18px;color:#0b2a55}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:12px 0}
.box{border:1px solid #d7e2ef;border-radius:8px;padding:10px 12px;background:#f8fafc}
.box small{display:block;color:#66768d;font-size:11px;margin-bottom:3px}
.box b{font-size:13px}
table.items{width:100%;border-collapse:collapse;margin:14px 0}
table.items th,table.items td{border-bottom:1px solid #e3ebf4;padding:8px 6px;text-align:left;vertical-align:top}
table.items th{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#66768d;border-bottom:2px solid #0b2a55}
table.items td.num,table.items th.num{text-align:right;white-space:nowrap}
.totals{width:320px;margin-left:auto;margin-top:8px}
.totals div{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px solid #e8eef5}
.totals .net{font-size:16px;font-weight:900;color:#0b2a55;border-bottom:0;padding-top:10px}
.note-line{margin-top:12px;padding:10px 12px;border:1px solid #f0d48a;background:#fff8e8;border-radius:8px;font-size:12px}
.terms{margin-top:16px;font-size:11px;color:#4b5b73}
.terms ol{margin:6px 0 0;padding-left:18px}
.signs{display:grid;grid-template-columns:1fr 1fr;gap:40px;margin-top:36px}
.signs .sig{border-top:1px solid #9aa8bc;padding-top:8px;text-align:center;min-height:70px}
.signs small{display:block;color:#66768d;margin-bottom:28px}
.senet .top{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #0b2a55;padding-bottom:10px}
.senet .top b{font-size:26px;color:#0b2a55}
.senet .amount{font-size:34px;font-weight:900;color:#0b2a55;margin:18px 0 8px}
.senet .words{font-size:12px;color:#4b5b73;margin-bottom:14px}
.senet .body{font-size:13px;margin:12px 0 16px}
.senet .footer{font-size:11px;color:#66768d;margin-top:14px}
.hint{font-size:11px;color:#8a96a8;margin-top:8px}
@media print{
  body{background:#fff}
  .toolbar{display:none!important}
  .sheet{margin:0;box-shadow:none;width:auto;min-height:297mm;height:297mm;padding:0}
  .sheet.a4-one{min-height:auto;height:auto}
}
</style></head><body>
<div class="toolbar"><b>${htmlEsc(title)}</b><button class="primary" onclick="window.print()">Yazdır / PDF Kaydet</button><button onclick="window.close()">Kapat</button><span style="opacity:.85;font-size:12px">Yazdır → “PDF olarak kaydet” seçebilirsiniz</span></div>
${body}
${auto?`<script>window.addEventListener('load',()=>setTimeout(()=>{try{window.focus()}catch(e){}},200));<\/script>`:''}
</body></html>`;
}
function amountToTrWords(n){
  n=Math.round(Number(n||0)*100)/100;
  const ones=['','bir','iki','üç','dört','beş','altı','yedi','sekiz','dokuz'];
  const tens=['','on','yirmi','otuz','kırk','elli','altmış','yetmiş','seksen','doksan'];
  const scales=[['',''] ,['bin','bin'],['milyon','milyon'],['milyar','milyar']];
  const chunk=x=>{
    x=Math.floor(x);if(!x)return '';
    const yuz=Math.floor(x/100),on=Math.floor((x%100)/10),bir=x%10;
    return (yuz?(yuz===1?'yüz':ones[yuz]+' yüz'):'')+(tens[on]?((yuz||bir)?' ':'')+tens[on]:'')+(bir?(on||yuz?' ':'')+ones[bir]:'');
  };
  const whole=Math.floor(n),kurus=Math.round((n-whole)*100);
  if(!whole&&!kurus)return 'sıfır Türk Lirası';
  let out='',rest=whole,i=0;
  if(!whole)out='sıfır';
  else{
    const parts=[];
    while(rest>0&&i<scales.length){
      const c=rest%1000;
      if(c){
        let w=chunk(c);
        if(i===1&&c===1)w='bin';
        else if(i>0)w=(w?(w+' '):'')+scales[i][1];
        parts.unshift(w);
      }
      rest=Math.floor(rest/1000);i++;
    }
    out=parts.join(' ');
  }
  out=`${out} Türk Lirası`;
  if(kurus)out+=` ${chunk(kurus)} Kuruş`;
  return out.replace(/\s+/g,' ').trim();
}
function buildSenetCardsHtml(notes,customer,cfg){
  // Geriye uyumluluk: tek sayfa birleşik çıktıya yönlendir
  return buildCombinedContractSenetA4Html({items:[],payments:[],promissoryAmount:(notes||[]).reduce((a,n)=>a+Number(n.amount||0),0),date:notes?.[0]?.issueDate},customer,cfg,{},notes);
}
function buildSaleContractHtml(sale,customer,cfg,settings){
  const notes=[];
  return buildCombinedContractSenetA4Html(sale,customer,cfg,settings,notes);
}
/** Klasik ATAK Satış Sözleşmesi + Senet — dengeli tek A4 */
function buildCombinedContractSenetA4Html(sale,customer,cfg,settings,notes){
  const items=Array.isArray(sale.items)?sale.items:[];
  const noteList=Array.isArray(notes)?notes.slice().sort((a,b)=>String(a.dueDate||'').localeCompare(String(b.dueDate||''))):[];
  const net=Number(sale.total||0);
  const site=ATAK_COMPANY.shortName;
  const companyLegal=ATAK_COMPANY.legalName;
  const companyTaxOffice=ATAK_COMPANY.taxOffice;
  const companyTaxNo=ATAK_COMPANY.taxNo;
  const address=ATAK_COMPANY.address;
  const companyTaxLine=`VD: ${companyTaxOffice} · Vergi No: ${companyTaxNo}`;
  const atakLogoSrc='/web-admin-assets/atak-header-logo.png';
  const bekoLogoSrc='/web-admin-assets/beko-logo.png';
  const istikbalLogoSrc='/web-admin-assets/istikbal-logo.png';
  const partnersLogoSrc='/web-admin-assets/partners-beko-istikbal.png';
  const atakLogoWhiteSrc='/web-admin-assets/atak-header-logo-white.png';
  const phone=settings?.phone||'0212 223 28 71';
  const wa=settings?.whatsapp?String(settings.whatsapp).replace(/^90/,'0'):'0543 358 50 60';
  const email=settings?.email||'tarabyabeko@gmail.com';
  const personName=customer?.name||'';
  const personTax=customer?.tckn||customer?.taxNo||'';
  const addr=[customer?.address,customer?.district,customer?.city].filter(Boolean).join(', ');
  const guarantor=(sale.guarantor&&typeof sale.guarantor==='object')?sale.guarantor:(customer?.guarantor&&typeof customer.guarantor==='object'?customer.guarantor:{});
  const cashPaid=Math.round(((sale.payments||[]).filter(p=>isImmediatePayMethod(p.method)).reduce((a,p)=>a+Number(p.amount||0),0))*100)/100;
  const sumSchedule=noteList.reduce((a,n)=>a+Number(n.amount||0),0);
  const senetTotal=Math.round((Number(sale.promissoryAmount||0)||sumSchedule||0)*100)/100;
  const downPayment=cashPaid>0?cashPaid:Math.max(0,Math.round((net-senetTotal)*100)/100);
  const balance=senetTotal>0?senetTotal:Math.max(0,Math.round((net-downPayment)*100)/100);
  const dateTR=d=>{const s=String(d||'').slice(0,10);if(!/^\d{4}-\d{2}-\d{2}$/.test(s))return htmlEsc(s||'');const[y,m,day]=s.split('-');return `${day}.${m}.${y}`};
  const maxProducts=6;
  const shownItems=items.slice(0,maxProducts);
  const moreProducts=Math.max(0,items.length-shownItems.length);
  const emptyRows=shownItems.length?0:1;
  const productRows=(shownItems.map(i=>{const qty=Number(i.quantity||1);const total=i.total!=null?i.total:qty*Number(i.unitPrice||0);const matName=i.productName||i.materialCode||i.searchName||i.name||i.productCode||i.itemCode||'-';return `<tr><td class="mat">${htmlEsc(matName)}</td><td class="c">${qty}</td><td class="num">${moneyTR(i.unitPrice)}</td><td class="num">${moneyTR(total)}</td></tr>`;}).join('')||'')+Array.from({length:emptyRows},()=>'<tr><td>&nbsp;</td><td></td><td></td><td></td></tr>').join('')+(moreProducts?`<tr class="more"><td colspan="4">+${moreProducts} ürün daha (toplam ${items.length} kalem)</td></tr>`:'');
  const schedShow=noteList.slice(0,10);
  const scheduleRows=(schedShow.map(n=>`<tr><td class="c">${dateTR(n.dueDate)}</td><td class="num">${moneyTR(n.amount)}</td></tr>`).join('')||'<tr><td>&nbsp;</td><td></td></tr>')+`<tr class="tot"><td class="c">TOPLAM</td><td class="num">${moneyTR(balance||senetTotal)}</td></tr>`;
  const partyRows=(who)=>[['Adı Soyadı',who.name||'','nm'],['T.C. Kimlik No',who.tckn||who.taxNo||'',''],['GSM',who.phone||who.gsm||'',''],['Adres',who.homeAddress||who.address||'','']].map(([l,v,cls])=>`<tr><td class="lbl">${l}</td><td class="${cls}">${htmlEsc(v)}</td></tr>`).join('');
  const denseClass=shownItems.length>=4?' dense':'';
  const corpLine=customerHasCorporateBilling(customer)?`<div class="pay">Fatura firması: <b>${htmlEsc(customer.companyName||'')}</b> · VKN ${htmlEsc(customer.taxNo||'')} · ${htmlEsc(customer.taxOffice||'')}</div>`:'';
  // Tek senet: tutar = yazılan toplam senet; taksitler yalnızca sözleşmede
  const senetAmount=senetTotal||balance||0;
  const senetDue=noteList.length?(noteList[noteList.length-1].dueDate||noteList[0].dueDate||''):'';
  const resolveSenetPrintNo=()=>{
    if(sale.senetNo!=null&&String(sale.senetNo).trim()!=='')return String(sale.senetNo).trim();
    if(sale.promissoryPrintNo!=null&&String(sale.promissoryPrintNo).trim()!=='')return String(sale.promissoryPrintNo).trim();
    const s0=noteList[0];
    if(s0?.printNo!=null&&String(s0.printNo).trim()!=='')return String(s0.printNo).trim();
    const ser=String(s0?.serial||'').trim();
    if(/^\d+$/.test(ser))return String(Number(ser));
    const m=ser.match(/(?:^|[^0-9])(\d{1,6})$/);
    if(m)return String(Number(m[1]));
    return '1';
  };
  const senetNo=resolveSenetPrintNo();
  const senetWords=senetAmount>0?amountToTrWords(senetAmount):'';
  const senetWordsOnly=(senetWords||'').replace(/\s*Türk Lirası.*$/i,'').trim();
  const senetAmtHash=senetAmount>0?('#'+Number(senetAmount).toLocaleString('tr-TR',{minimumFractionDigits:2,maximumFractionDigits:2})+'#'):'';
  const moreSenets=noteList.length>1?`<div class="note">Tek senet tutarı toplam bakiyedir (${moneyTR(senetAmount)}). ${noteList.length} taksitin vade planı yukarıdaki tablodadır.</div>`:'';
  const css=`<style>
.a4c,.a4c *{font-family:Arial,Helvetica,sans-serif!important;box-sizing:border-box}
.a4c{padding:5mm 6mm 3mm!important;font:8pt/1.25 Arial,Helvetica,sans-serif;color:#000;position:relative;overflow:visible!important;display:flex;flex-direction:column;min-height:277mm}
.a4c .logo-top{display:flex;justify-content:flex-start;align-items:center;gap:0;margin:0 0 1.2mm}.a4c .logo-top img{height:9mm;width:auto;max-width:55mm;object-fit:contain;object-position:left center}.a4c .top{display:grid;grid-template-columns:1fr auto;grid-template-areas:'left title' 'meta meta';gap:2px 6px;align-items:start;flex:0 0 auto}.a4c .head-left{grid-area:left}.a4c .mid-head{grid-area:title;text-align:right;padding-top:1px;align-self:center}.a4c .meta-row{grid-area:meta;display:flex;align-items:center;justify-content:flex-start;gap:2.5mm;margin-top:0;min-height:17mm;overflow:visible!important}.a4c .meta-texts{display:flex;flex-direction:column;justify-content:center;gap:1px;flex:1 1 auto;min-width:0;max-width:95mm;min-height:17mm}.a4c .meta-row .meta,.a4c .meta-texts .meta{margin:0;white-space:normal;overflow:visible;font-size:6.7pt!important;line-height:1.2!important}.a4c .partners{display:block;flex:0 0 auto;overflow:visible!important;margin-left:2.5mm}.a4c .partners img.partners-strip{height:16.5mm;width:auto;max-height:16.5mm;max-width:95mm;object-fit:contain;object-position:left center;display:block}
.a4c .senet-side .senet-logo{display:block;width:100%;margin:0 0 3px}.a4c .senet-side .senet-logo img{width:100%;height:auto;max-height:10mm;object-fit:contain;object-position:left top}
.a4c .logo-bottom{display:none}
/* top grid areas */
.a4c .name,.a4c .meta,.a4c .title,.a4c th,.a4c td,.a4c .mat,.a4c .mmeta td,.a4c tr.more td,.a4c .box h3,.a4c .box td,.a4c .box td.lbl,.a4c .box td.nm,.a4c .pay,.a4c .terms h4,.a4c .terms p,.a4c .sig b,.a4c .sig .nm,.a4c .sig .sigpad span,.a4c .senet,.a4c .senet-side,.a4c .senet-side strong,.a4c .senet-bar b,.a4c .senet-bar span,.a4c .fields span,.a4c .fields b,.a4c .sbody,.a4c .sbody b,.a4c .sbody u,.a4c .duo .lab,.a4c .duo .v,.a4c .duo .v.nm,.a4c .keside,.a4c .foot,.a4c.dense td,.a4c.dense .mat,.a4c.dense .terms p,.a4c.dense .sbody{font-size:8pt!important;line-height:1.25!important;font-family:Arial,Helvetica,sans-serif!important;color:#000}
.a4c .name{font-weight:700}
.a4c .meta{margin-top:1px;font-size:7pt!important;line-height:1.2!important}
/* mid-head area */
.a4c .title{font-size:11pt!important;line-height:1.1!important;font-weight:700;letter-spacing:.04em}
.a4c .rule{height:1.5px;background:#000;margin:2px 0 3px;flex:0 0 auto}
.a4c .grid3{display:grid;grid-template-columns:1.7fr .55fr .6fr;gap:3px;flex:0 0 auto}
.a4c table{width:100%;border-collapse:collapse;table-layout:fixed;margin:0}
.a4c th,.a4c td{border:1px solid #c5d0dd;padding:2px 3px;vertical-align:top;color:#000}
.a4c th{background:#0a2748;color:#fff!important;font-weight:700;letter-spacing:.02em;text-transform:uppercase;text-align:center;padding:2px}
.a4c th.mat{text-align:left!important;padding-left:3px}
.a4c td{min-height:10px}
.a4c td.c,.a4c .c{text-align:center;vertical-align:middle}
.a4c td.num,.a4c .num{text-align:right;vertical-align:middle;font-variant-numeric:tabular-nums}
.a4c .mat{text-align:left!important;font-weight:600;white-space:normal!important;overflow:visible!important;text-overflow:clip!important;word-break:break-word;vertical-align:top;padding:2px 3px!important}
.a4c .mmeta td:first-child{width:46%;background:#f3f6fa;font-weight:700}
.a4c .tot td{background:#eef3f9;font-weight:700}
.a4c tr.more td{height:auto;padding:2px 3px;font-weight:700;background:#f8fafc;text-align:left}
.a4c .parties{display:grid;grid-template-columns:1fr 1fr;gap:4px;margin-top:3px;flex:0 0 auto}
.a4c .box{border:1px solid #c5d0dd;border-radius:3px;overflow:hidden;padding:0;background:#fff}
.a4c .box h3{background:#0a2748;color:#fff!important;text-align:center;padding:2px;margin:0;font-weight:700}
.a4c .box table{border:0}
.a4c .box td{border-color:#e4ebf3}
.a4c .box td.lbl{width:32%;background:#f3f6fa;font-weight:700}
.a4c .box td.nm{font-weight:700;white-space:normal;text-align:left}
.a4c .pay{margin:2px 0 1px;flex:0 0 auto;font-size:7.5pt!important}
.a4c .terms{flex:0 0 auto;margin-top:2px;margin-bottom:0}
.a4c .terms h4{display:inline-block;color:#000;border-bottom:1px solid #000;margin:0 0 2px;font-weight:700;font-size:8pt!important}
.a4c .terms p{text-align:justify;margin:0 0 1.5px;font-size:7pt!important;line-height:1.22!important}.a4c .terms p:last-child{margin:0}
.a4c .signs{display:grid;grid-template-columns:1fr 1fr 1fr;gap:5px;margin-top:2mm!important;flex:0 0 auto!important;height:auto;max-height:none}
.a4c .sig{border:1px solid #b8c4d4;border-radius:3px;padding:3px 4px 2px;text-align:center;display:flex;flex-direction:column;background:#fff;min-height:32mm}
.a4c .sig b{display:block;font-weight:700;font-size:8pt!important;margin:0}
.a4c .sig small{display:none}
.a4c .sig .nm{font-weight:700;margin:1px 0 0;font-size:8pt!important;line-height:1.2!important;white-space:normal;word-break:break-word;text-align:center}
.a4c .sig .sigpad{flex:1 1 auto!important;height:22mm!important;min-height:22mm!important;max-height:none!important;margin-top:2px;border-top:1px dashed #9aa8b8;display:flex;align-items:flex-end;justify-content:center;padding-bottom:1px}
.a4c .sig .sigpad span{color:#666;font-size:7pt!important}
.a4c .grow{flex:0 0 auto;display:flex;flex-direction:column;margin-top:5mm!important;padding-top:0;gap:0}
.a4c .senet{border:1.5px solid #0a2748;border-radius:3px;overflow:visible;display:grid;grid-template-columns:20mm 1fr;flex:0 0 auto;height:auto;min-height:0;color:#000}
.a4c .senet-side{background:linear-gradient(180deg,#0a2748,#143a63);color:#fff!important;padding:3px 2px;line-height:1.2;display:flex;flex-direction:column;gap:3px;font-size:7pt!important}
.a4c .senet-side,.a4c .senet-side *{color:#fff!important;font-size:7pt!important;line-height:1.2!important}
.a4c .senet-main{padding:3px 5px 3px;display:flex;flex-direction:column;min-height:0;color:#000}
.a4c .senet-bar{display:flex;justify-content:flex-start;align-items:baseline;margin-bottom:1px}.a4c .senet-bar span,.a4c .keside,.a4c .foot{display:none!important}
.a4c .senet-bar b{font-weight:700;letter-spacing:.05em}
.a4c .fields{display:grid;grid-template-columns:repeat(4,1fr);gap:3px;margin-bottom:1px}
.a4c .fields>div{border-bottom:1px solid #2a3545;padding:0 0 1px}
.a4c .fields span{display:block;font-weight:700;text-transform:uppercase;font-size:7pt!important}
.a4c .fields b{display:block;min-height:10px;margin-top:1px;font-weight:700}
.a4c .sbody{text-align:justify;margin:2mm 0 2mm;flex:0 0 auto;font-size:8pt!important;line-height:1.28!important}
.a4c .sbody b,.a4c .sbody u{font-size:8pt!important;color:#000!important}
.a4c .duo{display:grid;grid-template-columns:1fr 1fr;gap:5px;flex:0 0 auto;margin-top:2mm}
.a4c .duo>div{border:1px solid #c5d0dd;border-radius:3px;padding:3px 5px 4px;min-height:0;height:auto;display:flex;flex-direction:column;background:#fff;overflow:visible}
.a4c .duo .lab{font-size:8pt!important;font-weight:700;margin:0 0 3px;padding:0 0 2px;border-bottom:1px solid #c5d0dd;flex:0 0 auto;line-height:1.15!important}
.a4c .duo .row{display:block;margin:0 0 2px;flex:0 0 auto}
.a4c .duo .k{display:block;font-size:7pt!important;line-height:1.1!important;font-weight:700;color:#444;margin:0 0 1px}
.a4c .duo .v,.a4c .duo .v.nm{display:block;font-size:8pt!important;line-height:1.2!important;font-weight:700;color:#000!important;min-height:11px;margin:0;padding:0 0 2px;border-bottom:1px solid #222;white-space:normal!important;overflow:visible!important;text-align:left!important;word-break:break-word}
.a4c .duo .imza-row{margin-top:2mm!important}.a4c .duo .imza-row .k{margin-bottom:2px!important}.a4c .duo .imza-line{min-height:12mm!important;border-bottom:1px solid #222!important;padding:0!important}.a4c .duo .sigpad{flex:0 0 auto!important;height:14mm!important;min-height:14mm!important;max-height:14mm!important;margin-top:2mm!important;border-top:1px dashed #9aa8b8;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;padding:2px 2px 1px;color:#666;font-size:7pt!important;position:relative;gap:0}.a4c .duo .sigpad span{display:block;width:100%;text-align:center;color:#666;font-size:7pt!important;margin:1px 0 0;order:1}
.a4c .keside{margin-top:1px;text-align:right;font-weight:700;font-size:8pt!important}
.a4c .note{display:none}
.a4c .foot{margin-top:1px;text-align:center;font-size:7pt!important;color:#444;flex:0 0 auto}
.a4c.dense .duo>div{min-height:0;height:auto}
.a4c.senet-only{padding-top:10mm!important}
.a4c.senet-only .senet{margin-top:0;min-height:180mm}
@media print{
.a4c,.a4c *{font-family:Arial,Helvetica,sans-serif!important}
.a4c{page-break-after:avoid!important;min-height:277mm!important;height:277mm!important;font-size:8pt!important;color:#000!important;overflow:visible!important}
.a4c .name,.a4c .title,.a4c th,.a4c td,.a4c .mat,.a4c .pay,.a4c .terms h4,.a4c .sig b,.a4c .sig .nm,.a4c .box td,.a4c .box td.nm,.a4c .senet-bar b,.a4c .senet-bar span,.a4c .fields b,.a4c .sbody,.a4c .sbody b,.a4c .sbody u,.a4c .duo .lab,.a4c .duo .v,.a4c .duo .v.nm,.a4c .keside{font-size:8pt!important;line-height:1.25!important;color:#000!important}
.a4c .meta,.a4c .terms p,.a4c .fields span,.a4c .duo .k,.a4c .sig .sigpad span,.a4c .duo .sigpad,.a4c .foot{font-size:7pt!important;color:#000!important}
.a4c .duo .k{color:#444!important}
.a4c th,.a4c .box h3{color:#fff!important;font-size:8pt!important}
.a4c .senet-side,.a4c .senet-side *{color:#fff!important;font-size:7pt!important}
.a4c .mat{text-align:left!important;white-space:normal!important;overflow:visible!important}
.a4c .signs{margin-top:2mm!important;max-height:none!important}
.a4c .sig{min-height:32mm!important}
.a4c .sig .sigpad{flex:1 1 auto!important;height:22mm!important;min-height:22mm!important;max-height:none!important}
.a4c .duo{margin-top:2mm!important}
.a4c .duo>div{min-height:0!important;height:auto!important}
.a4c .duo .imza-row{margin-top:2mm!important}.a4c .duo .imza-row .k{margin-bottom:2px!important}.a4c .duo .imza-line{min-height:12mm!important;border-bottom:1px solid #222!important;padding:0!important}.a4c .duo .sigpad{flex:0 0 auto!important;min-height:14mm!important;height:14mm!important;max-height:14mm!important;margin-top:2mm!important;align-items:center!important;justify-content:flex-start!important}
.a4c .grow{margin-top:5mm!important;padding-top:0!important}
.a4c .senet{height:auto!important;max-height:none!important;overflow:visible!important}
.a4c .senet .sbody{margin-top:2mm!important;margin-bottom:2mm!important}
.a4c.senet-only{page-break-before:always}
}
</style>`;
  return `<section class="sheet a4c${denseClass}">${css}
  <div class="top"><div class="head-left"><div class="logo-top"><img src="${atakLogoSrc}" alt="ATAK Pazarlama"/></div><div class="name">${htmlEsc(companyLegal)}</div></div><div class="mid-head"><div class="title">SATIŞ SÖZLEŞMESİ</div></div><div class="meta-row"><div class="meta-texts"><div class="meta addr">${htmlEsc(address)}</div><div class="meta">${htmlEsc(phone)} · ${htmlEsc(wa)} · ${htmlEsc(email)} · ${htmlEsc(companyTaxLine)}</div></div><div class="partners"><img src="${partnersLogoSrc}" alt="beko · istikbal" class="partners-strip"/></div></div></div>
  <div class="rule"></div>
  <div class="grid3">
    <table class="prods"><thead><tr><th class="mat" style="width:58%">Malzeme</th><th style="width:10%">Adet</th><th style="width:16%">Birim</th><th style="width:16%">Tutar</th></tr></thead><tbody>${productRows}</tbody></table>
    <table class="mmeta"><tr><td>Satış Tarihi</td><td>${dateTR(sale.date)}</td></tr><tr><td>Satış No</td><td>${htmlEsc(sale.reference||'')}</td></tr><tr><td>Müşteri No</td><td>${htmlEsc(customer?.code||customer?.id||'')}</td></tr><tr><td>Toplam</td><td>${moneyTR(net)}</td></tr><tr><td>Peşinat</td><td>${moneyTR(downPayment)}</td></tr><tr><td>Bakiye</td><td>${moneyTR(balance)}</td></tr></table>
    <table><thead><tr><th>Vade</th><th>Taksit</th></tr></thead><tbody>${scheduleRows}</tbody></table>
  </div>${corpLine}
  <div class="parties"><div class="box"><h3>KEFİL</h3><table>${partyRows(guarantor)}</table></div><div class="box"><h3>BORÇLU</h3><table>${partyRows({name:personName,tckn:personTax,phone:customer?.phone||'',address:addr})}</table></div></div>
  <div class="pay"><b>Ödeme:</b> ${htmlEsc(sale.paymentMethod||'-')}${(sale.payments||[]).length?` · ${(sale.payments||[]).map(p=>`${htmlEsc(p.method||'')}: ${moneyTR(p.amount)}`).join(' · ')}`:''}${sale.salespersonName?` · Satıcı: ${htmlEsc(sale.salespersonName)}`:''}</div>
  <div class="terms"><h4>ANLAŞMA ŞARTLARI</h4>
  <p><b>1)</b> Alıcı / borçlu, ${htmlEsc(companyLegal)}’nden yukarıda cinsi, adedi, özellikleri ve bedeli yazılı ürünleri görüp beğenerek satın almıştır. Peşinat ve taksit tutarlarını vade tarihlerinde, satıcının şube adreslerine makbuz karşılığı ödemeyi kabul ve taahhüt eder. Senetler bu sözleşmenin eki ve ayrılmaz parçasıdır.</p>
  <p><b>2)</b> Taksitlerden herhangi birinin vadesinde ödenmemesi halinde aylık %4 gecikme faizi uygulanır. Ayrıca bakiye üzerinden %20 oranında cezai şart talep edilebilir. Bir taksitin ödenmemesi halinde kalan tüm taksitler muaccel olur; satıcı yasal takip ve tahsilat masraflarını borçludan / kefilden isteyebilir. 4077 sayılı Tüketicinin Korunması Hakkında Kanun hükümleri saklıdır.</p>
  <p><b>3)</b> Ürünlerin teslimi, satıcının alıcı hakkında yapacağı olumlu kredi / risk değerlendirmesine bağlıdır. Beyaz eşya, mobilya, mutfak ve benzeri ürünler üretici / ithalatçı garanti şartlarına tabidir. Montaj ve onarım yetkili servislerce yapılır; aksi halde garanti kapsamı dışına çıkılabilir.</p>
  <p><b>4)</b> Taraflar işbu sözleşmeyi okuyup müzakere ederek imzalamışlardır. Uyuşmazlıklarda İstanbul Mahkemeleri ve İcra Daireleri yetkilidir. Kefil, borçlu ile birlikte müteselsil sorumludur. Bu belge mali fatura yerine geçmez; 4077 sayılı Kanun ve ilgili mevzuat hükümleri uygulanır.</p></div>
  <div class="signs">
    <div class="sig"><b>SATICI</b><small>Kaşe / İmza</small><div class="nm">${htmlEsc(companyLegal)}</div><div class="sigpad"><span>İmza / Kaşe</span></div></div>
    <div class="sig"><b>KEFİL</b><small>İşbu anlaşmadaki yazılı bütün şartları borçlu gibi okudum ve aynen kabul ettim.</small><div class="nm">${htmlEsc(guarantor.name||'')}</div><div class="sigpad"><span>Kefil İmza</span></div></div>
    <div class="sig"><b>BORÇLU</b><small>İşbu anlaşmadaki yazılı bütün şartları okudum ve aynen kabul ettim.</small><div class="nm">${htmlEsc(personName||'')}</div><div class="sigpad"><span>Borçlu İmza</span></div></div>
  </div>
  <div class="grow"><div class="senet"><div class="senet-side"><div class="senet-logo"><img src="${atakLogoWhiteSrc}" alt="ATAK Pazarlama"/></div><div>${htmlEsc(address)}<br/>${htmlEsc(phone)}<br/>${htmlEsc(email)}<br/>${htmlEsc(companyTaxLine)}</div></div>
  <div class="senet-main"><div class="senet-bar"><b>SENET</b></div>
  <div class="fields"><div><span>Vade</span><b>${dateTR(senetDue)}</b></div><div><span>Hululü Vade</span><b>${dateTR(senetDue)}</b></div><div><span>Türk Lirası</span><b>${senetAmtHash}</b></div><div><span>No.</span><b>${htmlEsc(senetNo)}</b></div></div>
  <p class="sbody">İşbu emre muharrer bono mukabilinde <u>${dateTR(senetDue)||'........'}</u> tarihinde <b>${htmlEsc(companyLegal)}</b> veyahut emruhavalesine yukarıda yazılı Yalnız <u>${htmlEsc(senetWordsOnly||'....................')}</u> Türk Lirası ödeyeceğim. Bedeli nakden ahzolunmuştur. İşbu bono vadesinde ödenmediği takdirde müteakip bonoların da muacceliyet kesbedeceğini, ihtilaf vukuunda <b>İSTANBUL</b> Mahkemelerinin selahiyetini şimdiden kabul eylerim.</p>
  <div class="duo">
    <div><div class="lab">Ödeyecek / Borçlu</div>
      <div class="row"><span class="k">İsim</span><span class="v nm">${htmlEsc(personName)||'—'}</span></div>
      <div class="row"><span class="k">T.C. Kimlik No</span><span class="v">${htmlEsc(personTax||'')||'—'}</span></div>
      <div class="row"><span class="k">Adres</span><span class="v">${htmlEsc(addr||'')||'—'}</span></div>
      <div class="row imza-row"><span class="k">Borçlu İmza</span><span class="v imza-line">&nbsp;</span></div></div>
    <div><div class="lab">Müteselsil Borçlu / Kefil</div>
      <div class="row"><span class="k">İsim</span><span class="v nm">${htmlEsc(guarantor.name||'')||'—'}</span></div>
      <div class="row"><span class="k">T.C. Kimlik No</span><span class="v">${htmlEsc(guarantor.tckn||guarantor.taxNo||'')||'—'}</span></div>
      <div class="row"><span class="k">Adres</span><span class="v">${htmlEsc(guarantor.homeAddress||guarantor.address||'')||'—'}</span></div>
      <div class="row imza-row"><span class="k">Kefil İmza</span><span class="v imza-line">&nbsp;</span></div></div>
  </div>
  ${moreSenets}</div></div></div>
</section>`;
}

app.get('/web-api/admin/promissory-settings',requireAdmin,(req,res)=>{const s=readStore();res.json({settings:s.promissorySettings||{}})});
app.post('/web-api/admin/promissory-settings',requireAdmin,(req,res)=>{
  const s=readStore(),x=req.body||{};
  // Alacaklı adı sabit resmi ünvan — "Atak Home" vb. kabul edilmez
  const prevNext=Math.round(Number(s.promissorySettings?.nextSenetNo)||1);
  const nextIn=x.nextSenetNo!=null?Math.round(Number(x.nextSenetNo)):prevNext;
  s.promissorySettings={
    creditorName:ATAK_COMPANY.legalName,
    paymentPlace:String(x.paymentPlace||'İstanbul'),
    issuePlace:String(x.issuePlace||'İstanbul'),
    prefix:String(x.prefix||'ATAK').replace(/[^A-Za-z0-9_-]/g,'').slice(0,12)||'ATAK',
    defaultInstallments:Math.min(36,Math.max(1,Math.round(Number(x.defaultInstallments)||1))),
    firstDueDays:Math.min(365,Math.max(0,Math.round(Number(x.firstDueDays)||30))),
    intervalMonths:Math.min(12,Math.max(1,Math.round(Number(x.intervalMonths)||1))),
    copies:Math.min(3,Math.max(1,Math.round(Number(x.copies)||1))),
    footer:String(x.footer||''),
    nextSenetNo:Math.max(1,Number.isFinite(nextIn)?nextIn:1)
  };
  audit(s,'Senet ayarları güncellendi','Ayarlar');
  writeStore(s);
  res.json({ok:true,settings:s.promissorySettings});
});
app.post('/web-api/admin/promissory-plan',requireAdminOrStaff('orders_manage'),(req,res)=>{
  const s=readStore(),x=req.body||{},customer=s.customers.find(c=>c.id===x.customerId);
  if(!customer)return res.status(404).json({error:'Müşteri bulunamadı'});
  const total=cleanMoney(x.totalAmount),count=Math.min(36,Math.max(1,Math.round(Number(x.installments)||1)));
  if(total<=0)return res.status(400).json({error:'Senet toplamı sıfırdan büyük olmalıdır'});
  const saleId=String(x.saleId||'').trim();
  let sale=null;
  if(saleId){
    sale=(s.financeTransactions||[]).find(t=>String(t.id)===saleId&&t.kind==='sale');
    if(!sale)return res.status(404).json({error:'Bağlanacak satış bulunamadı'});
    if(sale.cancelled)return res.status(400).json({error:'İptal edilmiş satışa senet bağlanamaz'});
    if(String(sale.customerId)!==String(customer.id))return res.status(400).json({error:'Satış bu müşteriye ait değil'});
  }else{
    // Satışsız senet yalnızca yönetici + açık onay ile (eski orphan bug’ını önlemek için)
    if(!actorIsManager(req))return res.status(403).json({error:'Satışa bağlı olmayan senet yalnızca yönetici oluşturabilir'});
    if(x.allowOrphan!==true&&String(x.confirmOrphan||'')!=='ORPHAN'){
      return res.status(400).json({error:'Satışsız senet için saleId zorunlu veya allowOrphan:true + sebep girilmeli. Aksi halde tahsilat listesinde sahipsiz alacak görünür.'});
    }
    const orphanReason=String(x.reason||x.description||'').trim();
    if(orphanReason.length<5)return res.status(400).json({error:'Satışsız senet için en az 5 karakter sebep yazın'});
  }
  const settings=s.promissorySettings||{};
  const interval=Math.min(12,Math.max(1,Math.round(Number(x.intervalMonths)||settings.intervalMonths||1)));
  const first=x.firstDueDate?new Date(x.firstDueDate+'T12:00:00'):new Date(Date.now()+Number(settings.firstDueDays||30)*86400000);
  if(Number.isNaN(first.getTime()))return res.status(400).json({error:'İlk vade tarihi geçersiz'});
  const base=Math.floor((total/count)*100)/100;
  let remaining=Math.round(total*100)/100;
  const planId=crypto.randomUUID(),notes=[];
  const printNo=allocateSenetPrintNo(s);
  const desc=String(x.description||(sale?`${sale.reference} satış senedi`:'Manuel senet planı')).slice(0,500);
  for(let i=0;i<count;i++){
    const due=new Date(first);due.setMonth(due.getMonth()+i*interval);
    const amount=i===count-1?Math.round(remaining*100)/100:base;
    remaining=Math.round((remaining-amount)*100)/100;
    notes.push({
      id:crypto.randomUUID(),planId,
      serial:`${settings.prefix||'ATAK'}-${Date.now().toString().slice(-8)}-${String(i+1).padStart(2,'0')}`,
      printNo,
      customerId:customer.id,
      saleId:sale?.id||'',
      saleReference:sale?.reference||'',
      amount,dueDate:due.toISOString().slice(0,10),
      issueDate:String(x.issueDate||todayISO()),status:'open',
      createdAt:new Date().toISOString(),description:desc,
      source:sale?'manual_linked':'manual_orphan',
      orphanReason:sale?'':String(x.reason||x.description||'')
    });
  }
  s.promissoryNotes.push(...notes);
  if(sale){sale.promissoryPlanId=planId;sale.promissoryAmount=Math.round((Number(sale.promissoryAmount||0)+total)*100)/100;sale.promissoryPrintNo=printNo}
  audit(s,sale?'Satışa senet planı bağlandı':'Senet planı oluşturuldu (satışsız)',customer.name,{planId,total,count,interval,saleId:sale?.id||'',orphan:!sale});
  writeStore(s);
  res.json({ok:true,planId,notes,printUrl:`/web-api/admin/promissory-plan/${planId}/print`,orphan:!sale});
});
app.post('/web-api/admin/promissory-note/:id/cancel',requireAdminOrStaffAny('finance_manage','orders_manage','customers_manage'),(req,res)=>{
  if(!actorIsManager(req))return res.status(403).json({error:'Senet iptali için yönetici yetkisi gerekir'});
  const s=readStore(),note=(s.promissoryNotes||[]).find(n=>String(n.id)===String(req.params.id));
  if(!note)return res.status(404).json({error:'Senet bulunamadı'});
  if(String(note.status)==='cancelled')return res.status(400).json({error:'Senet zaten iptal'});
  if(String(note.status)==='paid')return res.status(400).json({error:'Ödenmiş senet iptal edilemez'});
  const reason=String(req.body?.reason||'').trim();
  if(reason.length<3)return res.status(400).json({error:'İptal sebebi zorunlu (en az 3 karakter)'});
  const actor=currentActor(req)?.name||'Yönetici';
  cancelPromissoryNoteInStore(note,actor,reason);
  const customer=(s.customers||[]).find(c=>String(c.id)===String(note.customerId));
  audit(s,'Senet iptal edildi',customer?.name||note.serial,{noteId:note.id,serial:note.serial,amount:note.amount,reason,orphan:!note.saleId});
  writeStore(s);
  res.json({ok:true,note:enrichPromissoryNote(s,note)});
});
app.get('/web-api/admin/promissory-plan/:planId/print',requireAdminOrStaff('orders_manage'),(req,res)=>{
  const s=readStore(),notes=(s.promissoryNotes||[]).filter(n=>n.planId===req.params.planId).sort((a,b)=>String(a.dueDate).localeCompare(String(b.dueDate)));
  if(!notes.length)return res.status(404).send('Senet planı bulunamadı');
  const sale=(s.financeTransactions||[]).find(t=>notes.some(n=>n.saleId&&String(n.saleId)===String(t.id)&&t.kind==='sale'))||null;
  if(ensureNotesHavePrintNo(s,notes,sale))writeStore(s);
  const customer=s.customers.find(c=>c.id===notes[0].customerId),cfg=s.promissorySettings||{};
  const body=buildSenetCardsHtml(notes,customer,cfg);
  res.type('html').send(printDocShell(`Senet Planı · ${customer?.name||''}`,body));
});
app.get('/web-api/admin/sale/:id/print-docs',requireAdminOrStaff('orders_manage'),(req,res)=>{
  const s=readStore(),sale=(s.financeTransactions||[]).find(t=>String(t.id)===String(req.params.id)&&t.kind==='sale');
  if(!sale)return res.status(404).send('Satış bulunamadı');
  const customer=s.customers.find(c=>c.id===sale.customerId)||{};
  const cfg=s.promissorySettings||{};
  const settings=s.settings||{};
  const notes=(s.promissoryNotes||[]).filter(n=>n.saleId===sale.id||n.planId===sale.promissoryPlanId).sort((a,b)=>String(a.dueDate).localeCompare(String(b.dueDate)));
  if(ensureNotesHavePrintNo(s,notes,sale))writeStore(s);
  const body=buildCombinedContractSenetA4Html(sale,customer,cfg,settings,notes);
  res.type('html').send(printDocShell(`Sözleşme & Senet · ${sale.reference||''}`,body,{autoPrint:true}));
});
app.get('/web-api/admin/self-test',requireAdmin,(req,res)=>{
 try{
  const original=readStore(),s=JSON.parse(JSON.stringify(original));ensureStore(s);const checks=[];
  const customer={id:'__test_customer__',name:'Sistem Test Müşteri',active:true};s.customers.push(customer);const account={id:'__test_cash__',name:'Test Kasa',type:'cash',openingBalance:1000,active:true};s.financeAccounts.push(account);const warehouse={id:'__test_wh__',name:'Test Depo',active:true};s.warehouses.push(warehouse);const product={id:'__test_product__',code:'TEST-001',name:'Test Ürün',cashPrice:1000,salePrice:1000,active:true};s.products.push(product);addStockMovement(s,{productCode:'TEST-001',warehouseId:warehouse.id,type:'opening',quantity:5,reference:'SELFTEST'});
  const before=customerBalance(s,customer.id);const sale=financeTx(s,{date:todayISO(),kind:'sale',accountId:'',customerId:customer.id,amount:0,customerDelta:2000,category:'Test',description:'Self-test satış',reference:'TEST-SALE'});addStockMovement(s,{productCode:'TEST-001',warehouseId:warehouse.id,type:'sale',quantity:-2,reference:'TEST-SALE'});const afterSale=customerBalance(s,customer.id);const collection=financeTx(s,{date:todayISO(),kind:'collection',accountId:account.id,customerId:customer.id,amount:500,customerDelta:-500,category:'Nakit',description:'Self-test tahsilat',reference:'TEST-COL'});const afterCollection=customerBalance(s,customer.id),stock=currentStock(s,'TEST-001',warehouse.id)?.quantity||0,accountBal=accountBalance(s,account.id);
  checks.push({name:'Müşteri cari satış',ok:before===0&&afterSale===2000,detail:`0 → ${afterSale}`});checks.push({name:'Tahsilat cari düşümü',ok:afterCollection===1500,detail:`${afterSale} → ${afterCollection}`});checks.push({name:'Stok düşümü',ok:stock===3,detail:`5 → ${stock}`});checks.push({name:'Kasa artışı',ok:accountBal===1500,detail:`1000 → ${accountBal}`});checks.push({name:'Makbuz bağlantısı',ok:Boolean(collection.id),detail:collection.id});
  const adminHtml=fs.readFileSync(path.join(ROOT,'public','admin.html'),'utf8');const tabs=[...adminHtml.matchAll(/data-tab="([^"]+)"/g)].map(m=>m[1]);const sections=new Set([...adminHtml.matchAll(/<section[^>]*\sid="([^"]+)"/g)].map(m=>m[1]));const missing=[...new Set(tabs)].filter(t=>!sections.has(t));checks.push({name:'Admin menü butonları',ok:missing.length===0,detail:missing.length?`Eksik hedef: ${missing.join(', ')}`:'Tüm menü hedefleri mevcut'});res.json({ok:checks.every(c=>c.ok),checks,note:'Test yalnızca bellekte çalışır; canlı veri değiştirilmez.'})
 }catch(e){res.status(500).json({ok:false,error:e.message})}
});

app.get('/web-api/admin/receipt/:id',requireAdminOrStaffAny('finance_manage','finance_view','orders_manage','customers_manage'),(req,res)=>{
  const s=readStore(),t=s.financeTransactions.find(x=>x.id===req.params.id);
  if(!t)return res.status(404).send('Makbuz hareketi bulunamadı');
  const customer=s.customers.find(x=>x.id===t.customerId);
  const account=s.financeAccounts.find(x=>x.id===t.accountId);
  const settings=s.settings||{};
  const a5=String(req.query.size||'').toLowerCase()==='a5';
  const title=t.kind==='collection'?'TAHSİLAT MAKBUZU':t.kind==='payment'?'ÖDEME MAKBUZU':'İŞLEM MAKBUZU';
  const amount=Math.abs(Number(t.amount||0)).toLocaleString('tr-TR',{style:'currency',currency:'TRY'});
  const bal=customer?customerBalance(s,customer.id):0;
  const balTxt=bal.toLocaleString('tr-TR',{style:'currency',currency:'TRY'});
  const applied=Array.isArray(t.appliedNotes)?t.appliedNotes:[];
  const noteStatusTr=st=>({paid:'Ödendi',partial:'Kısmi',open:'Açık',cancelled:'İptal'}[String(st||'')]||String(st||''));
  const appliedHtml=applied.length
    ?`<div class="box" style="margin-top:8px"><small>Kapatılan / güncellenen taksitler</small>${applied.map(n=>`<div class="line"><b>${escHtml(n.serial||n.id)}</b> · vade ${escHtml(n.dueDate||'')} · ${Number(n.applied||0).toLocaleString('tr-TR',{style:'currency',currency:'TRY'})} → ${escHtml(noteStatusTr(n.status))}</div>`).join('')}</div>`
    :'';
  const pageCss=a5
    ?`@page{size:A5;margin:7mm}body{background:#fff;margin:0;padding:0}.paper{width:148mm;min-height:200mm;margin:0 auto;padding:10mm;box-shadow:none;border-radius:0}`
    :`body{background:#eef2f7;margin:0;padding:24px}.paper{max-width:760px;margin:auto;padding:34px;border-radius:16px;box-shadow:0 12px 35px #16395c22}`;
  const esc=escHtml;
  res.type('html').send(`<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>
*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;color:#17233a}
${pageCss}
.paper{background:#fff}
.head{display:flex;justify-content:space-between;gap:12px;border-bottom:2px solid #0a5ca8;padding-bottom:10px}
.head h1{margin:0;color:#0a5ca8;font-size:${a5?'16px':'22px'}}
.head p{margin:2px 0;color:#65748a;font-size:${a5?'11px':'13px'}}
.number{text-align:right;font-size:${a5?'11px':'13px'}}
.amount{font-size:${a5?'26px':'32px'};font-weight:900;color:#0a5ca8;margin:14px 0 10px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.box{border:1px solid #dce4ee;border-radius:8px;padding:8px 10px}
.box small{display:block;color:#6c788b;margin-bottom:3px;font-size:10px;font-weight:800;text-transform:uppercase}
.box b{font-size:${a5?'12px':'14px'}}
.line{font-size:11px;margin-top:3px}
.foot{margin-top:14px;border-top:1px solid #dce4ee;padding-top:8px;color:#68758a;font-size:10px}
.signs{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:22px;text-align:center;font-size:11px;color:#445}
.signs span{display:block;border-top:1px solid #99a;margin:28px 10px 0;padding-top:6px}
.actions{text-align:center;margin-top:14px}
.actions button{padding:10px 16px;border:0;border-radius:8px;background:#0a5ca8;color:#fff;font-weight:800;cursor:pointer}
@media print{body{background:#fff!important;padding:0!important}.paper{box-shadow:none!important;border-radius:0!important}.actions{display:none!important}}
</style></head><body>
<div class="paper">
  <div class="head">
    <div><h1>ATAK PAZARLAMA</h1><p>${esc(settings.siteName||'Atak Home')}</p><p>${esc(settings.address||'')}</p><p>${esc(settings.phone||'')}</p></div>
    <div class="number"><b>${title}</b><p>No: ${esc(t.reference||t.id.slice(0,8).toUpperCase())}</p><p>Tarih: ${esc(t.date)}</p><p>${a5?'A5 Makbuz':'Makbuz'}</p></div>
  </div>
  <div class="amount">${amount}</div>
  <div class="grid">
    <div class="box"><small>Müşteri</small><b>${esc(customer?.name||'Belirtilmedi')}</b></div>
    <div class="box"><small>Telefon</small><b>${esc(customer?.phone||'-')}</b></div>
    <div class="box"><small>Kasa / Banka</small><b>${esc(account?.name||'-')}</b></div>
    <div class="box"><small>Ödeme Şekli</small><b>${esc(t.category||'-')}</b></div>
    <div class="box"><small>Kalan Cari</small><b>${balTxt}</b></div>
    <div class="box"><small>Alan Personel</small><b>${esc(t.createdBy||'-')}</b></div>
  </div>
  <div class="box" style="margin-top:8px"><small>Açıklama</small><b>${esc(t.description||'Cari tahsilat')}</b></div>
  ${appliedHtml}
  <div class="signs"><div><span>Teslim Eden</span></div><div><span>Teslim Alan</span></div></div>
  <div class="foot">Bu belge Atak Pazarlama işlem makbuzudur. e-Fatura / resmi fatura yerine geçmez. ${a5?'A5 yazdırma için sayfa boyutunu A5 seçin.':''}</div>
  <div class="actions"><button onclick="window.print()">A5 Makbuzu Yazdır</button></div>
</div>
<script>window.addEventListener('load',()=>{const u=new URL(location.href);if(u.searchParams.get('autoprint')==='1')setTimeout(()=>window.print(),250)})</script>
</body></html>`);
});
function escHtml(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}

app.post('/web-api/admin/finance-reverse/:id',requireAdmin,(req,res)=>{
  const s=readStore(),original=s.financeTransactions.find(x=>x.id===req.params.id);
  if(!original)return res.status(404).json({error:'Hareket bulunamadı'});
  if(original.reversedBy)return res.status(400).json({error:'Bu hareket daha önce ters kayda alınmış'});
  const row=financeTx(s,{date:todayISO(),kind:'reversal',accountId:original.accountId,counterAccountId:original.counterAccountId,customerId:original.customerId,amount:-Number(original.amount||0),customerDelta:-Number(original.customerDelta||0),category:'Ters Kayıt',description:`${original.reference||original.id} hareketinin ters kaydı`,reference:`REV-${Date.now()}`,createdBy:currentActor(req)?.name||'Admin'});
  original.reversedBy=row.id;original.reversedAt=new Date().toISOString();audit(s,'Finans hareketi ters kayıt',original.id,{reversalId:row.id});writeStore(s);res.json({ok:true,row});
});

app.post('/web-api/admin/product-import/preview',requireAdmin,async(req,res)=>{
  try{
    const url=String(req.body?.url||'').trim();
    if(!url)return res.status(400).json({error:'Beko ürün bağlantısı zorunludur'});
    res.json({ok:true,product:await fetchImportedBekoProduct(url)});
  }catch(error){console.error('[PRODUCT IMPORT]',error);res.status(500).json({error:error?.message||'Ürün getirilemedi'})}
});
app.post('/web-api/admin/product-import/save',requireAdmin,(req,res)=>{
  const incoming=normalizeImportedProduct(req.body?.product||{});
  if(!incoming.code||!incoming.name)return res.status(400).json({error:'Ürün kodu ve adı zorunludur'});
  const s=readStore();
  const i=s.products.findIndex(p=>String(p.code||'').toLocaleLowerCase('tr-TR')===incoming.code.toLocaleLowerCase('tr-TR'));
  const payload={...incoming,stock:normalizeNumber(incoming.stock||0),vatRate:normalizeNumber(incoming.vatRate||20),priceMode:String(incoming.priceMode||'same'),priceValue:normalizeNumber(incoming.priceValue||0),active:incoming.active!==false,featured:Boolean(incoming.featured)};
  const product=sanitizeProduct(payload,i>=0?s.products[i]:{});
  if(i>=0)s.products[i]=product;else s.products.unshift(product);
  audit(s,i>=0?'Beko ürünü güncellendi':'Beko ürünü eklendi',product.code,{name:product.name});writeStore(s);
  res.json({ok:true,created:i<0,product});
});


function normKey(v){return String(v||'').trim().toLocaleUpperCase('tr-TR').replace(/\s+/g,' ')}
function dynamicsCategory(searchName='',dynamicsName=''){
  const s=normKey(`${searchName} ${dynamicsName}`).replace(/^BEKO\s+/,'');
  const rules=[
    [/\bX30\s*TR\b|YAZAR\s*KASA/i,'Yazar Kasa'],
    [/ISTIKBAL|İSTİKBAL|KOLTUK|YATAK|DOLAP|BAZA|KANEPE|MOB[İI]LYA/i,'Mobilya'],
    [/^(CMX|CM)\s*\d/i,'Çamaşır Makinesi'],
    [/^BM\s*\d/i,'Bulaşık Makinesi'],
    [/^(KMX|KM)\s*\d/i,'Kurutma Makinesi'],
    [/^BMF\s*\d/i,'Mini Fırın'],
    [/^BKS\s*\d/i,'Süpürge'],
    [/^HD\s*\d/i,'Saç Kurutma Makinesi'],
    [/^HS\s*\d/i,'Saç Şekillendirici'],
    [/\bKL[İI]MA\b|\bBTU\b/i,'Klima'],
    [/\bTV\b|GOOGLE TV|SMART TV/i,'Televizyon'],
    [/BUZDOLABI|NO FROST|NFB\b/i,'Buzdolabı'],
    [/DER[İI]N DONDURUCU|DONDURUCU/i,'Derin Dondurucu']
  ];
  for(const [rx,name] of rules)if(rx.test(s))return name;
  return 'Diğer';
}
function dynamicsBrand(searchName='',dynamicsName=''){
  const blob=`${searchName} ${dynamicsName}`;
  if(/GRUNDIG/i.test(blob))return 'Grundig';
  if(/İSTİKBAL|ISTIKBAL/i.test(blob))return 'İstikbal';
  return 'Beko';
}
function dynamicsReadableCode(searchName,itemCode){
  let s=String(searchName||'').trim().replace(/^BEKO\s*/i,'').replace(/^GRUNDIG\s*/i,'');
  s=s.replace(/\s+/g,' ');
  if(!s)return String(itemCode||'').trim();
  return s;
}
function dynamicsRowPick(row,aliases,preMap){
  const map=preMap||purchaseRowMap(row);
  return purchasePickFromMap(map,aliases);
}
function parseDynamicsWorkbook(buffer){
  const wb=XLSX.read(buffer,{type:'buffer',cellDates:false});
  const ws=wb.Sheets[wb.SheetNames[0]];if(!ws)throw new Error('Excel içinde çalışma sayfası bulunamadı');
  const rows=XLSX.utils.sheet_to_json(ws,{defval:'',raw:false});
  const headers=rows.length?Object.keys(rows[0]):[];
  const headerKeys=headers.map(purchaseHeaderKey);
  const needItem=['maddekodu','itemcode','malzemekodu'];
  const needSearch=['aramaadi','urunadi','searchname','kod'];
  const hasItem=headerKeys.some(h=>needItem.includes(h)||h==='maddekodu');
  const hasSearch=headerKeys.some(h=>needSearch.includes(h)||h==='aramaadi');
  // Klasik Dynamics export: Madde kodu + Arama adı
  if(!headers.includes('Madde kodu')||!headers.includes('Arama adı')){
    if(!(hasItem&&hasSearch))throw new Error('Eksik Excel sütunu: Madde kodu, Arama adı (Dynamics ürün listesi)');
  }
  const costAliases=[
    'Birim maliyet','Maliyet','Maliyet fiyatı','Maliyet fiyati','Alış fiyatı','Alis fiyati',
    'Ortalama maliyet','Stok maliyeti','Envanter maliyeti','Unit cost','Cost price','Birim maliyet tutarı'
  ];
  const costHeaderFound=headers.some(h=>costAliases.map(purchaseHeaderKey).includes(purchaseHeaderKey(h)));
  const stockHeaderFound=headers.some(h=>['Fiziksel stok','Kullanılabilir fiziksel miktar','Kullanilabilir fiziksel miktar'].map(purchaseHeaderKey).includes(purchaseHeaderKey(h)));

  const parsed=rows.map((r,index)=>{
    const fmap=purchaseRowMap(r);
    const itemCode=String(dynamicsRowPick(r,['Madde kodu','Item Code','Malzeme Kodu'],fmap)||r['Madde kodu']||'').trim();
    const searchName=String(dynamicsRowPick(r,['Arama adı','Arama adi','Search name'],fmap)||r['Arama adı']||'').trim();
    const physicalStock=normalizeNumber(dynamicsRowPick(r,['Fiziksel stok','Physical inventory'],fmap)||r['Fiziksel stok']||0);
    const reservedStock=normalizeNumber(dynamicsRowPick(r,['Fiziksel rezerve miktar','Physical reserved'],fmap)||r['Fiziksel rezerve miktar']||0);
    const availableStock=normalizeNumber(dynamicsRowPick(r,['Kullanılabilir fiziksel miktar','Kullanilabilir fiziksel miktar','Available physical'],fmap)||r['Kullanılabilir fiziksel miktar']||0);
    const purchasePrice=normalizeNumber(dynamicsRowPick(r,costAliases,fmap)||0);
    const stockQty=availableStock>0||physicalStock>0?(availableStock||physicalStock):0;
    return{
      rowNo:index+2,
      itemCode,
      dynamicsName:String(dynamicsRowPick(r,['Ürün adı','Urun adi','Product name'],fmap)||r['Ürün adı']||'').trim(),
      searchName,
      physicalStock,reservedStock,availableStock,stockQty,
      purchasePrice,
      unit:String(dynamicsRowPick(r,['Stok birimi','Unit'],fmap)||r['Stok birimi']||'Adet').trim(),
      dynamicsProductId:String(dynamicsRowPick(r,['Ürün kimliği','Urun kimligi','Product id'],fmap)||r['Ürün kimliği']||itemCode).trim()
    };
  }).filter(r=>r.itemCode||r.searchName);
  parsed._meta={costHeaderFound,stockHeaderFound,headers};
  return parsed;
}
function dynamicsApplyStock(s,productCode,warehouseId,targetQty,actor='Dynamics Excel'){
  const code=String(productCode||'').trim();
  if(!code||!warehouseId)return false;
  const target=Math.max(0,Math.round(Number(targetQty)||0));
  const before=Number(currentStock(s,code,warehouseId)?.quantity||0);
  const delta=target-before;
  if(delta===0)return false;
  addStockMovement(s,{
    productCode:code,warehouseId,type:'dynamics-import',quantity:delta,
    reference:'Dynamics Excel',note:'Dynamics stok senkron',user:actor
  });
  return true;
}
function dynamicsExistingProduct(s,row,index){
  const lookup=index||buildDynamicsProductIndex(s);
  const item=normKey(row.itemCode),search=normKey(row.searchName),pid=normKey(row.dynamicsProductId);
  return (item&&lookup.get(item))||(search&&lookup.get(search))||(pid&&lookup.get(pid))||null;
}
function buildDynamicsProductIndex(s){
  const map=new Map();
  const add=(k,p)=>{const n=normKey(k);if(n&&!map.has(n))map.set(n,p)};
  for(const p of s.products||[]){
    add(p.itemCode,p);add(p.searchName,p);add(p.code,p);add(p.dynamicsProductId,p);
  }
  return map;
}
function ensureDynamicsCategory(s,name){
  const id=slug(name)||'diger';let c=(s.categories||[]).find(x=>x.id===id||normKey(x.name)===normKey(name));
  if(!c){c={id,name,active:true,sort:(s.categories||[]).length,description:'Dynamics Excel otomatik kategori'};s.categories.push(c)}
  return c.id;
}


function categoryNorm(v){
  return String(v||'').trim().toLocaleLowerCase('tr-TR')
    .replace(/ı/g,'i').replace(/ş/g,'s').replace(/ğ/g,'g')
    .replace(/ü/g,'u').replace(/ö/g,'o').replace(/ç/g,'c')
    .replace(/\s+/g,' ');
}
function ensureCategoryByName(s,name,aliases=[]){
  const wanted=[name,...aliases].map(categoryNorm);
  let c=(s.categories||[]).find(x=>wanted.includes(categoryNorm(x.name)));
  if(!c){
    c={
      id:slug(name)||crypto.randomUUID(),
      name,
      active:true,
      sort:(s.categories||[]).length,
      description:'Dynamics otomatik kategori'
    };
    s.categories.push(c);
  }else if(c.active===false){
    c.active=true;
  }
  return c.id;
}
function ensureDynamicsCoreCategories(s){
  const ids={
    camasir:ensureCategoryByName(s,'Çamaşır Makinesi',['Camasir Makinesi']),
    bulasik:ensureCategoryByName(s,'Bulaşık Makinesi',['Bulasik Makinesi']),
    buzdolabi:ensureCategoryByName(s,'Buzdolabı',['Buzdolabi']),
    pisiriciler:ensureCategoryByName(s,'Pişiriciler',['Pisiriciler','Pişirici','Pisirici']),
    dondurucu:ensureCategoryByName(s,'Dondurucu',['Derin Dondurucu']),
    mobilya:ensureCategoryByName(s,'Mobilya',['İstikbal Mobilya']),
    yazarKasa:ensureCategoryByName(s,'Yazar Kasa',['Yazarkasa','X30 TR']),
    beyazEsya:ensureCategoryByName(s,'Beyaz Eşya',['Beyaz Esya']),
    diger:ensureCategoryByName(s,'Diğer',['Diger'])
  };
  return ids;
}
function dynamicsSuggestedCategoryId(s,searchName=''){
  const ids=ensureDynamicsCoreCategories(s);
  const original=String(searchName||'').trim();
  let code=original.toLocaleUpperCase('tr-TR')
    .replace(/\s+/g,' ')
    .trim();

  // Yazar kasa X30 TR → %10 KDV kategorisi
  if(/\bX30\s*TR\b|X30TR|YAZAR\s*KASA/.test(code)) return ids.yazarKasa;
  // İstikbal / mobilya → %10 KDV
  if(/ISTIKBAL|İSTİKBAL|MOB[İI]LYA|KOLTUK|YATAK|BAZA|KANEPE|DOLAP/.test(code)) return ids.mobilya;

  // "BEKO C...", "BEKOC...", "Beko BM...", "BEKOBM..." hepsini aynı forma getir.
  code=code.replace(/^BEKO[\s\-_]*/,'').trim();

  // 1) Bulaşık: BM... veya BEKO BM...
  if(/^BM(?:[\s\-_]|\d|[A-Z]|$)/.test(code)) return ids.bulasik;

  // 2) Pişiriciler: BFC... / BFM...
  if(/^(BFC|BFM)(?:[\s\-_]|\d|[A-Z]|$)/.test(code)) return ids.pisiriciler;

  // 3) Çamaşır: C ile başlayan bütün satış kodları.
  // CM, CMX, CMXD, CMI vb. dahil.
  if(/^C/.test(code)) return ids.camasir;

  // 4) Dondurucu: Arama adında açıkça dondurucu ifadesi varsa.
  if(/DONDURUCU/.test(code)) return ids.dondurucu;

  // 5) Buzdolabı: doğrudan 9 / 6 / 8 ile başlayan sayısal satış kodları.
  // Örn: 970477 MB, 970406 MB, 670..., 890...
  if(/^[968]\d/.test(code)) return ids.buzdolabi;

  // Ek buzdolabı işaretleri.
  if(/BUZDOLABI|NO[\s-]*FROST|\bNFB\b|\bMB\b/.test(code) && /\d/.test(code))
    return ids.buzdolabi;

  // Sistem bulamazsa Diğer.
  return ids.diger;
}

app.post('/web-api/admin/dynamics-excel-preview',requireAdmin,excelFile,(req,res)=>{
  try{
    if(!req.file)return res.status(400).json({error:'Excel dosyası seçilmelidir'});
    const s=readStore(),rows=parseDynamicsWorkbook(req.file.buffer);
    const meta=rows._meta||{};
    ensureDynamicsCoreCategories(s);
    const dynIndex=buildDynamicsProductIndex(s);
    let newCount=0,existingCount=0,invalidCount=0,withCost=0,withStock=0;
    const preview=rows.map(r=>{
      const existing=dynamicsExistingProduct(s,r,dynIndex);
      const valid=Boolean(String(r.searchName||'').trim());
      if(!valid)invalidCount++;else if(existing)existingCount++;else newCount++;
      if(r.purchasePrice>0)withCost++;
      if(r.stockQty>0||r.physicalStock>0)withStock++;
      return{
        itemCode:r.itemCode,
        searchName:r.searchName,
        status:!valid?'invalid':existing?'existing':'new',
        existingCode:existing?.code||'',
        suggestedCategoryId:valid&&!existing?dynamicsSuggestedCategoryId(s,r.searchName):'',
        stockQty:r.stockQty,
        purchasePrice:r.purchasePrice,
        currentPurchasePrice:existing?normalizeNumber(existing.purchasePrice||0):0
      };
    });
    const categories=(s.categories||[])
      .filter(c=>c.active!==false)
      .map(c=>({id:c.id,name:c.name}))
      .sort((a,b)=>{
        if(String(a.name).toLocaleLowerCase('tr-TR')==='diğer')return 1;
        if(String(b.name).toLocaleLowerCase('tr-TR')==='diğer')return -1;
        return String(a.name).localeCompare(String(b.name),'tr');
      });
    const warehouses=(s.warehouses||[]).filter(w=>w.active!==false).map(w=>({id:w.id,name:w.name}));
    res.json({
      ok:true,total:rows.length,newCount,existingCount,invalidCount,
      withCost,withStock,
      costHeaderFound:Boolean(meta.costHeaderFound),
      stockHeaderFound:Boolean(meta.stockHeaderFound),
      preview:preview.slice(0,500),truncated:preview.length>500,categories,warehouses,
      note:'Canlı Dynamics API bağlı değil. Excel’i Dynamics’ten indirip buraya yükleyin; stok ve maliyet sütunları varsa güncellenir.'
    });
  }catch(e){
    res.status(400).json({error:e.message||'Excel okunamadı'})
  }
});
app.post('/web-api/admin/dynamics-excel-import',requireAdmin,excelFile,(req,res)=>{
  try{
    if(!req.file)return res.status(400).json({error:'Excel dosyası seçilmelidir'});
    const s=readStore(),rows=parseDynamicsWorkbook(req.file.buffer);
    let categoryMap={};
    try{categoryMap=JSON.parse(String(req.body?.categoryMap||'{}'))||{}}
    catch(_){return res.status(400).json({error:'Kategori seçimleri okunamadı'})}

    // Tek akış: yeni ürün ekle + maliyet her zaman Excel'deki yenisi (değer varsa) + stok güncelle
    const warehouseId=String(req.body?.warehouseId||s.warehouses?.find(w=>w.active!==false)?.id||'');
    const actor=currentSessionUser(req)?.name||'Dynamics Excel';

    let added=0,skipped=0,invalid=0,categoryMissing=0,stockUpdated=0,priceUpdated=0,existingUpdated=0;
    const dynIndex=buildDynamicsProductIndex(s);
    for(const r of rows){
      const searchName=String(r.searchName||'').trim();
      if(!searchName){invalid++;continue}
      let product=dynamicsExistingProduct(s,r,dynIndex);

      if(!product){
        const selected=String(categoryMap[r.itemCode]||categoryMap[searchName]||'').trim();
        const cat=(s.categories||[]).find(c=>String(c.id)===selected&&c.active!==false);
        if(!cat){categoryMissing++;continue}
        const brand=dynamicsBrand(r.searchName,r.dynamicsName);
        product=sanitizeProduct({
          code:searchName,
          name:searchName,
          itemCode:r.itemCode,
          searchName,
          dynamicsName:r.dynamicsName,
          dynamicsProductId:r.dynamicsProductId,
          brand,
          category:cat.id,
          purchasePrice:r.purchasePrice>0?r.purchasePrice:0,
          stock:0,
          active:true,
          tags:['dynamics-excel','sales-code']
        });
        if(r.purchasePrice>0){
          product.purchasePriceSource='dynamics-excel';
          product.purchasePriceUpdatedAt=new Date().toISOString();
        }
        s.products.unshift(product);
        const add=(k)=>{const n=normKey(k);if(n&&!dynIndex.has(n))dynIndex.set(n,product)};
        add(product.itemCode);add(product.searchName);add(product.code);add(product.dynamicsProductId);
        added++;
        if(r.purchasePrice>0)priceUpdated++;
      }else{
        let touched=false;
        // Yeni Excel'deki maliyet her zaman kazanır (0/boş ise eski alışa dokunma)
        if(r.purchasePrice>0){
          product.purchasePrice=r.purchasePrice;
          product.updatedAt=new Date().toISOString();
          product.purchasePriceSource='dynamics-excel';
          product.purchasePriceUpdatedAt=new Date().toISOString();
          priceUpdated++;touched=true;
        }
        if(!product.itemCode&&r.itemCode){product.itemCode=r.itemCode;touched=true}
        if(!product.searchName){product.searchName=searchName;touched=true}
        if(!product.dynamicsProductId&&r.dynamicsProductId){product.dynamicsProductId=r.dynamicsProductId;touched=true}
        if(touched)existingUpdated++;
        else skipped++;
      }

      if(warehouseId&&product){
        if(dynamicsApplyStock(s,product.code,warehouseId,r.stockQty,actor))stockUpdated++;
      }
    }
    audit(s,'Dynamics Excel tek aktarım (ürün+maliyet+stok)','Excel',{
      added,skipped,invalid,categoryMissing,stockUpdated,priceUpdated,existingUpdated
    });
    writeStore(s);
    res.json({ok:true,added,skipped,invalid,categoryMissing,stockUpdated,priceUpdated,existingUpdated});
  }catch(e){
    res.status(400).json({error:e.message||'Excel aktarılamadı'})
  }
});

/* ===== Alış Faturaları (Arçelik vb. tedarikçi) — manuel + Excel ===== */
function purchaseHeaderKey(h){
  return purchaseCsv.purchaseHeaderKey(h);
}
function purchaseRowMap(row){
  const map=new Map();
  for(const [k,v] of Object.entries(row||{})) map.set(purchaseHeaderKey(k),v);
  return map;
}
function purchasePickFromMap(map,aliases){
  for(const a of aliases){
    const key=purchaseHeaderKey(a);
    if(map.has(key)){
      const v=map.get(key);
      if(v!==null&&v!==undefined&&String(v).trim()!=='')return v;
    }
  }
  return '';
}
function purchasePick(row,aliases){
  return purchasePickFromMap(purchaseRowMap(row),aliases);
}
function purchasePickContainsFromMap(map,needles=[]){
  for(const [k,v] of map){
    if(v===null||v===undefined||String(v).trim()==='')continue;
    for(const n of needles){
      if(k.includes(purchaseHeaderKey(n)))return v;
    }
  }
  return '';
}
function purchasePickContains(row,needles=[]){
  return purchasePickContainsFromMap(purchaseRowMap(row),needles);
}
function purchaseProductLookup(s){
  const map=new Map();
  const add=(k,p)=>{
    const n=normKey(k);
    if(n&&!map.has(n))map.set(n,p);
  };
  const register=(p)=>{
    if(!p)return;
    add(p.code,p);
    add(p.searchName,p);
    add(p.itemCode,p);
    add(p.barcode,p);
    add(p.dynamicsProductId,p);
    add(p.name,p);
  };
  for(const p of s.products||[])register(p);
  return{
    find(code,name='',itemCode=''){
      for(const k of [code,itemCode,name]){
        const hit=map.get(normKey(k));
        if(hit)return hit;
      }
      return null;
    },
    register
  };
}
const purchaseLookupCache=new WeakMap();
function getPurchaseLookup(s){
  const list=s.products||(s.products=[]);
  let lookup=purchaseLookupCache.get(list);
  if(!lookup){
    lookup=purchaseProductLookup(s);
    try{purchaseLookupCache.set(list,lookup)}catch(_){}
  }
  return lookup;
}
function findProductForPurchase(s,code,name='',itemCode=''){
  return getPurchaseLookup(s).find(code,name,itemCode);
}
function purchaseBufferText(buffer){
  return purchaseCsv.bufferText(buffer);
}
function parsePurchaseCsvBuffer(buffer){
  return purchaseCsv.parseCsvBuffer(buffer);
}
function parsePurchaseDate(dateVal){
  if(dateVal instanceof Date)return dateVal.toISOString().slice(0,10);
  const s=String(dateVal||'').trim();
  if(/^\d{1,2}\.\d{1,2}\.\d{4}$/.test(s)){
    const [d,m,y]=s.split('.');
    return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;
  }
  if(/^\d{4}-\d{2}-\d{2}/.test(s))return s.slice(0,10);
  return s.slice(0,10);
}
function parsePurchaseVat(raw){
  const s=String(raw||'').trim();
  const m=s.match(/(\d{1,2})/);
  if(m)return Number(m[1])||20;
  return normalizeNumber(raw)||20;
}
function purchaseSheetRows(ws){
  // Tek AOA geçişi (ham) — büyük İstikbal Excel’de 2× parse yavaşlatıyordu
  const aoaRaw=XLSX.utils.sheet_to_json(ws,{header:1,defval:'',raw:true});
  if(!aoaRaw.length)return [];
  let headerIdx=0;
  for(let i=0;i<Math.min(aoaRaw.length,20);i++){
    const line=(aoaRaw[i]||[]).map(c=>String(c??'')).join(' | ');
  if(/Madde\s*kodu|Maliyet\s*tutar|Arama\s*ad|Ürün\s*numar|Cost\s*amount|Malzeme1|Birim\s*Fiyat|Malzeme\s*Uzun|\bPP\b|Stok\s*Miktar/i.test(line)){headerIdx=i;break}
  }
  const headers=(aoaRaw[headerIdx]||[]).map(h=>String(h??'').trim());
  let costIdx=headers.findIndex(h=>{
    const k=purchaseHeaderKey(h);
    return k.includes('maliyettutar')||k.includes('costamount')||k==='maliyet'||k==='birimmaliyet'||k==='birimfiyat'||k==='pp';
  });
  if(costIdx<0&&headers.length>=13)costIdx=12;
  const rows=[];
  for(let r=headerIdx+1;r<aoaRaw.length;r++){
    const cols=aoaRaw[r]||[];
    if(!cols.some(c=>c!==null&&c!==undefined&&String(c).trim()!==''))continue;
    const row={};
    headers.forEach((h,i)=>{
      if(!h)return;
      const raw=cols[i];
      if(typeof raw==='number'&&Number.isFinite(raw))row[h]=raw;
      else if(raw!==null&&raw!==undefined&&String(raw).trim()!=='')row[h]=purchaseCsv.fixTrMojibake(String(raw));
      else row[h]='';
    });
    if(costIdx>=0){
      const raw=cols[costIdx];
      if(!row['Maliyet tutarı']&&raw!==''&&raw!=null)row['Maliyet tutarı']=raw;
      row.__costRaw=raw;
    }
    rows.push(row);
  }
  return rows;
}
function parsePurchaseWorkbook(buffer,fileName=''){
  let rows=[];
  const asText=purchaseBufferText(buffer);
  const name=String(fileName||'').toLocaleLowerCase('tr-TR');
  const isZip=Buffer.isBuffer(buffer)&&buffer.length>3&&buffer[0]===0x50&&buffer[1]===0x4b; // PK = xlsx
  // .xlsx asla CSV sanılmasın
  const looksCsv=!isZip&&(name.endsWith('.csv')||((name.endsWith('.txt')||!/\.xlsx?$/.test(name))&&/Maliyet tutar|Madde kodu|Arama ad|Ürün numar|Fatura|Malzeme1|Birim Fiyat|Malzeme Uzun|\bPP\b|Stok Miktar/i.test(asText.slice(0,1200))&&(/;|,|\t/).test(asText.slice(0,300))));
  if(looksCsv){
    rows=parsePurchaseCsvBuffer(buffer);
  }else{
    // cellDates/cellText kapalı → büyük dosyada belirgin hız
    const wb=XLSX.read(buffer,{type:'buffer',cellDates:false,cellText:false,codepage:1254});
    const sheetName=wb.SheetNames.find(n=>{
      const ws=wb.Sheets[n];
      const sample=XLSX.utils.sheet_to_json(ws,{header:1,defval:''}).slice(0,5).map(r=>(r||[]).join(' ')).join(' ');
      return /Madde|Maliyet|Arama|Fatura|Ürün|Malzeme1|Birim Fiyat|Malzeme Uzun/i.test(sample);
    })||wb.SheetNames[0];
    const ws=wb.Sheets[sheetName];
    if(!ws)throw new Error('Excel içinde çalışma sayfası bulunamadı');
    rows=purchaseSheetRows(ws);
  }
  if(!rows.length)throw new Error('Excel/CSV boş görünüyor');

  const codeAliases=['Ürün Kodu','Urun Kodu','Madde Kodu','Madde kodu','Ürün numarası','Urun numarasi','Malzeme Kodu','Malzeme1','Malzeme 1','Malzeme No','Malzeme','Stok Kodu','Kod','Barkod','Item Code','Material'];
  const searchAliases=['Arama Adı','Arama Adi','Arama adı','Search name'];
  const nameAliases=['Ürün Adı','Urun Adi','Ürün adı','Malzeme Adı','Malzeme Uzun Metni E','Malzeme Uzun Metni','Malzeme Uzun Metin','Uzun Metin','Malzeme Tanımı','Açıklama','Aciklama','Ürün','Product Name','Tanım'];
  const qtyAliases=['Miktar','Quantity','Qty','Miktarı','Stok Miktarı','Stok Miktari','Stok Adedi','Stok'];
  // Maliyet / birim fiyat — İstikbal "Birim Fiyat" + depo stok "PP"
  const unitAliases=['Maliyet tutarı','Maliyet tutari','Maliyet Tutarı','Cost amount','Maliyet tutar','Birim maliyet','Birim Maliyet','Birim Fiyat','Birim Fiyatı','Alış Fiyatı','Alis Fiyati','Net Birim Fiyat','Birim Tutar','Unit Price','Maliyet','Fiyat','PP','Pp'];
  const totalAliases=['Satır Tutarı','Satir Tutari','Line Total','Net Tutar','Malzeme Tutarı','Toplam Tutar'];
  const invAliases=['Fatura No','Fatura Numarası','Fatura Numarasi','Belge No','Invoice No','Arçelik Fatura Numarası','Arcelik Fatura Numarasi'];
  const dateAliases=['Fatura Tarihi','Tarih','Belge Tarihi','Invoice Date','Date','Fiili tarih','Fiili Tarih'];
  const vatAliases=['KDV','KDV %','KDV Oranı','KDV Orani','Vat','VAT %','Madde satış vergisi grubu','Madde satis vergisi grubu'];
  const supplierAliases=['Tedarikçi','Tedarikci','Cari','Firma','Supplier','Taraf'];

  const parsed=rows.map((r,index)=>{
    const fmap=purchaseRowMap(r);
    const itemCode=purchaseCsv.fixTrMojibake(String(
      purchasePickFromMap(fmap,['Madde Kodu','Madde kodu','Ürün numarası','Urun numarasi','Malzeme Kodu','Malzeme1','Malzeme 1','Malzeme No','Malzeme'])||
      purchasePickContainsFromMap(fmap,['maddekod','urunnumara','malzemekod','malzeme1','malzemeno'])||''
    ).trim());
    const searchName=purchaseCsv.fixTrMojibake(String(purchasePickFromMap(fmap,searchAliases)||purchasePickContainsFromMap(fmap,['aramaad'])||'').trim());
    const productName=purchaseCsv.fixTrMojibake(String(
      purchasePickFromMap(fmap,nameAliases)||
      purchasePickContainsFromMap(fmap,['urunad','malzemead','malzemeuzun','uzunmetin','tanim'])||
      searchName||''
    ).trim());
    // Benzersiz kod: Madde/Malzeme kodu
    const productCode=String(itemCode||searchName||purchasePickFromMap(fmap,codeAliases)||productName||'').trim();
    const qtyRaw=purchasePickFromMap(fmap,qtyAliases)||purchasePickContainsFromMap(fmap,['stokmiktar','miktar','qty'])||0;
    let quantity=normalizeSapQty(qtyRaw);
    let costRaw=r.__costRaw;
    if(costRaw===''||costRaw==null)costRaw=purchasePickFromMap(fmap,unitAliases);
    if(costRaw===''||costRaw==null){
      for(const [hk,v] of fmap){
        if(v===null||v===undefined||String(v).trim()==='')continue;
        if(hk.includes('maliyettutar')||hk.includes('costamount')||hk==='maliyet'||hk==='birimmaliyet'||hk==='birimfiyat'||hk==='fiyat'||hk==='pp'){costRaw=v;break}
      }
    }
    if(costRaw===''||costRaw==null){
      costRaw=purchasePickContainsFromMap(fmap,['birimfiyat','alisfiyat','unitprice','fiyat','pp'])||'';
    }
    let unitCost=normalizeNumber(costRaw||0);
    const lineTotalRaw=normalizeNumber(purchasePickFromMap(fmap,totalAliases)||0);
    // Miktar yoksa (İstikbal fiyat listesi) → 1
    if(!(quantity>0)&&(unitCost>0||productCode))quantity=1;
    if(!(unitCost>0)&&lineTotalRaw>0&&quantity>0)unitCost=Math.round((lineTotalRaw/quantity)*100)/100;
    const lineTotal=lineTotalRaw>0?lineTotalRaw:Math.round(unitCost*Math.max(quantity||1,0)*100)/100;
    const dateVal=parsePurchaseDate(purchasePickFromMap(fmap,dateAliases)||purchasePickContainsFromMap(fmap,['tarih','date']));
    const vatRaw=purchasePickFromMap(fmap,vatAliases)||purchasePickContainsFromMap(fmap,['kdv','vat','vergi']);
    return{
      rowNo:index+2,
      invoiceNo:String(purchasePickFromMap(fmap,invAliases)||purchasePickContainsFromMap(fmap,['fatura'])||'').trim(),
      date:dateVal,
      supplierName:String(purchasePickFromMap(fmap,supplierAliases)||purchasePickContainsFromMap(fmap,['taraf','tedarik','supplier'])||'').trim(),
      productCode,itemCode,searchName,productName,
      quantity:quantity>0?quantity:0,
      unitCost,
      lineTotal,
      vatRate:parsePurchaseVat(vatRaw||20)||20
    };
  }).filter(r=>r.productCode||r.itemCode||r.productName||r.unitCost>0);

  if(!parsed.length)throw new Error('Satır bulunamadı. Madde kodu / Arama adı + Maliyet tutarı gerekli');

  // Aynı fatura + aynı madde birden fazla satırda → birleştir (farklı faturalar ayrı kalır)
  const merged=new Map();
  for(const r of parsed){
    const prod=normKey(r.itemCode||r.productCode||r.productName);
    if(!prod)continue;
    const inv=stockCost.normalizeInvoiceNo(r.invoiceNo)||'_';
    const key=`${inv}::${prod}`;
    if(!merged.has(key)){
      merged.set(key,{...r,quantity:r.quantity>0?r.quantity:1});
      continue;
    }
    const cur=merged.get(key);
    cur.quantity=(cur.quantity||0)+(r.quantity>0?r.quantity:1);
    const newer=!cur.date||(r.date&&String(r.date)>=String(cur.date));
    if(newer&&r.unitCost>0){
      cur.unitCost=r.unitCost;cur.date=r.date||cur.date;
      cur.invoiceNo=r.invoiceNo||cur.invoiceNo;
    }
    if(!cur.productName&&r.productName)cur.productName=r.productName;
    if(!cur.searchName&&r.searchName)cur.searchName=r.searchName;
    cur.lineTotal=Math.round((cur.unitCost||0)*(cur.quantity||0)*100)/100;
  }
  return [...merged.values()];
}
function purchaseBrandFromSupplier(supplierName='',productName=''){
  const blob=`${supplierName} ${productName}`.toLocaleUpperCase('tr-TR');
  if(/SAMSUNG/.test(blob))return 'Samsung';
  if(/XIAOMI|REDMI|POCO/.test(blob))return 'Xiaomi';
  if(/APPLE|IPHONE/.test(blob))return 'Apple';
  if(/ISTIKBAL|İSTİKBAL|DO[GĞ]TA[SŞ]/.test(blob))return 'İstikbal';
  if(/GRUNDIG/.test(blob))return 'Grundig';
  if(/AR[CÇ]EL[Iİ]K|BEKO/.test(blob))return 'Beko';
  return 'Beko';
}
function isIstikbalSupplier(supplierName=''){
  return /ISTIKBAL|İSTİKBAL|DO[GĞ]TA[SŞ]/i.test(String(supplierName||''));
}
function resolvePurchaseCategoryId(s,categoryId,supplierName,hint=''){
  const wanted=String(categoryId||'').trim();
  if(wanted){
    const hit=(s.categories||[]).find(c=>String(c.id)===wanted&&c.active!==false);
    if(hit)return hit.id;
  }
  const furniture=isIstikbalSupplier(supplierName);
  const ids=ensureDynamicsCoreCategories(s);
  if(furniture){
    try{
      const sug=istikbalCategory.suggestCategory(s,hint,'');
      if(sug.categoryId)return sug.categoryId;
    }catch(_){}
    return ids.mobilya;
  }
  return dynamicsSuggestedCategoryId(s,hint)||ids.diger||ids.beyazEsya||'';
}
function ensureProductFromPurchase(s,{productCode,productName,itemCode,searchName,unitCost,vatRate,supplierName,importBatchId,categoryId}){
  const furniture=isIstikbalSupplier(supplierName);
  // İstikbal: Malzeme1 = ürün kodu (kart kodu + itemCode). Aynı kod ikinci kez kart açmaz.
  const materialCode=String(itemCode||productCode||'').trim();
  const code=String(
    furniture
      ?(materialCode||searchName||productName||'')
      :(productCode||itemCode||searchName||productName||'')
  ).trim();
  if(!code)return null;
  const niceName=String(productName||searchName||'').trim();
  const name=(furniture?(niceName||code):(niceName||searchName||productCode||code)).trim()||code;
  const materialLabel=furniture
    ? String(niceName||name).trim()||code
    : String(searchName||niceName||code).trim()||code;
  const category=resolvePurchaseCategoryId(s,categoryId,supplierName,`${name} ${searchName||''} ${code}`);
  const brand=furniture?'İstikbal':purchaseBrandFromSupplier(supplierName,`${name} ${searchName||''}`);
  const resolvedVat=furniture?10:(normalizeNumber(vatRate||20)||20);
  const product=sanitizeProduct({
    code,
    name,
    searchName:materialLabel,
    itemCode:String(materialCode||code).trim(),
    brand,
    category,
    purchasePrice:normalizeNumber(unitCost||0),
    vatRate:resolvedVat,
    listPrice:0,
    cashPrice:0,
    cardPrice:0,
    stock:0,
    active:true,
    tags:furniture?['alis-faturasi','auto-created','istikbal','mobilya']:['alis-faturasi','auto-created']
  });
  product.purchasePriceSource='purchase-invoice';
  product.purchasePriceUpdatedAt=new Date().toISOString();
  if(importBatchId)product.importBatchId=importBatchId;
  s.products.unshift(product);
  return product;
}
function applyPurchaseInvoiceToStore(s,{
  supplierName='Arçelik A.Ş.',
  invoiceNo='',
  date='',
  warehouseId='',
  note='',
  source='manual',
  updatePurchasePrice=true,
  addStock=false,
  pricesIncludeVat=true,
  createMissingProducts=true,
  categoryId='',
  items=[],
  actor='Yönetici'
}={}){
  const round=n=>Math.round(Number(n||0)*100)/100;
  const wh=String(warehouseId||s.warehouses?.find(w=>w.active!==false)?.id||'');
  const importBatchId=crypto.randomUUID();
  const cleanItems=[];
  let matched=0,unmatched=0,created=0,priceUpdated=0,stockUpdated=0,total=0;
  const furniture=isIstikbalSupplier(supplierName);
  const chosenCategoryId=String(categoryId||'').trim();
  const rawItems=Array.isArray(items)?items:[];
  const seenStockCodes=new Set();
  const lookup=getPurchaseLookup(s);
  const catIds=furniture?ensureDynamicsCoreCategories(s):null;
  const furnitureCategoryId=furniture?(chosenCategoryId||catIds.mobilya):chosenCategoryId;
  const receiptKeys=addStock?stockCost.existingReceiptKeys(s):null;
  const invKey=addStock?stockCost.normalizeInvoiceNo(invoiceNo):'';
  const qtyByCode=addStock?new Map():null;
  if(qtyByCode){
    for(const row of (s.productStocks||[])){
      const c=stockCost.normalizeProductCode(row.productCode);
      if(!c)continue;
      qtyByCode.set(c,(qtyByCode.get(c)||0)+Math.max(0,Number(row.quantity||0)));
    }
  }

  if(addStock){
    if(!invKey){
      throw new Error('Stok eklemek için fatura numarası zorunludur. Aynı faturayı ikinci kez işlememek için gereklidir.');
    }
    const codes=rawItems.map(r=>String(r.productCode||r.itemCode||r.searchName||'').trim()).filter(Boolean);
    const dups=stockCost.duplicateProducts(s,invoiceNo,codes);
    if(dups.length)throw new Error(stockCost.duplicateError(dups));
  }

  for(const raw of rawItems){
    const productCode=String(raw.productCode||raw.searchName||'').trim();
    const productName=String(raw.productName||'').trim();
    const itemCode=String(raw.itemCode||productCode||'').trim();
    const searchName=String(raw.searchName||productCode||'').trim();
    const qty=Math.max(0,normalizeNumber(raw.quantity||0));
    let unitCost=normalizeNumber(raw.unitCost||0);
    let vatRate=normalizeNumber(raw.vatRate!=null?raw.vatRate:20)||20;
    if(furniture)vatRate=10;
    if(!(qty>0)||(!productCode&&!productName&&!itemCode)){unmatched++;continue}
    // Arçelik maliyet modunda fiyat zorunlu; İstikbal katalogda 0 fiyatlı ürün de açılsın
    if(updatePurchasePrice&&!(unitCost>0)&&!furniture){unmatched++;continue}
    if(!pricesIncludeVat&&unitCost>0)unitCost=round(unitCost*(1+vatRate/100));

    let product=lookup.find(productCode,productName,itemCode);
    let createdNow=false;
    if(!product&&createMissingProducts){
      product=ensureProductFromPurchase(s,{
        productCode:productCode||searchName||itemCode,
        productName,itemCode,searchName,
        unitCost:unitCost>0?unitCost:0,
        vatRate,supplierName,importBatchId,
        categoryId:String(raw.categoryId||furnitureCategoryId||'').trim()
      });
      if(product){
        created++;
        createdNow=true;
        lookup.register(product);
      }
    }
    const prevCost=createdNow?0:normalizeNumber(product?.purchasePrice||0);
    const lineTotal=round(qty*Math.max(unitCost,0));
    total+=lineTotal;
    const line={
      productId:product?.id||'',
      productCode:product?.code||productCode,
      itemCode:itemCode||product?.itemCode||'',
      productName:product?.name||productName||productCode,
      quantity:qty,
      unitCost,
      lineTotal,
      vatRate,
      matched:Boolean(product)&&!createdNow,
      created:createdNow,
      previousPurchasePrice:prevCost
    };
    if(!product){unmatched++;cleanItems.push(line);continue}
    if(!createdNow)matched++;
    if(addStock){
      const resolved=stockCost.normalizeProductCode(product.code);
      const rk=`${invKey}::${resolved}`;
      if(seenStockCodes.has(resolved)||(receiptKeys&&receiptKeys.has(rk))){
        throw new Error(stockCost.duplicateError([resolved]));
      }
      seenStockCodes.add(resolved);
    }
    // İstikbal eşleşenlerde marka + ürün kodu + malzeme adı düzelt; KDV %10; kategori (seçilmiş/tahmin)
    if(furniture){
      product.brand='İstikbal';
      const rowCat=String(raw.categoryId||furnitureCategoryId||'').trim();
      if(rowCat){
        product.category=resolvePurchaseCategoryId(s,rowCat,supplierName,`${product.name||''} ${productCode}`);
      }else{
        const cur=String(product.category||'').trim().toLocaleLowerCase('tr-TR');
        if(!cur||cur==='diger'||cur==='diğer'){
          product.category=resolvePurchaseCategoryId(s,'',supplierName,`${product.name||''} ${productName} ${productCode}`);
        }
      }
      product.vatRate=10;
      if(productName){
        product.name=productName;
        product.searchName=productName;
      }
      const codeKey=String(itemCode||productCode||'').trim();
      if(codeKey){
        product.itemCode=codeKey;
        product.code=codeKey; // Malzeme1 → kart kodu (tekrar yüklemede aynı kod eşleşir)
      }
      product.updatedAt=new Date().toISOString();
      const tags=new Set([...(product.tags||[]).map(String),'istikbal','mobilya','alis-faturasi']);
      product.tags=[...tags];
      lookup.register(product);
    } else if(createdNow===false&&chosenCategoryId&&!product.category){
      product.category=resolvePurchaseCategoryId(s,chosenCategoryId,supplierName,'');
    }
    // Stok eklenirken hareketli ortalama; sadece maliyet aktarımında son alış yazılır.
    if(addStock&&unitCost>0){
      const codeN=stockCost.normalizeProductCode(product.code);
      const oldQty=qtyByCode?Number(qtyByCode.get(codeN)||0):stockCost.productQtyTotal(s,product.code);
      product.purchasePrice=stockCost.weightedAverage(oldQty,prevCost,qty,unitCost);
      product.purchasePriceSource='weighted-average';
      product.purchasePriceUpdatedAt=new Date().toISOString();
      product.updatedAt=new Date().toISOString();
      product.importBatchId=importBatchId;
      if(itemCode&&!product.itemCode)product.itemCode=itemCode;
      if(qtyByCode)qtyByCode.set(codeN,oldQty+qty);
      priceUpdated++;
    }else if(updatePurchasePrice&&unitCost>0){
      product.purchasePrice=unitCost;
      product.purchasePriceSource='purchase-invoice';
      product.purchasePriceUpdatedAt=new Date().toISOString();
      product.updatedAt=new Date().toISOString();
      product.importBatchId=importBatchId;
      if(itemCode&&!product.itemCode)product.itemCode=itemCode;
      priceUpdated++;
    }else if(createdNow||addStock||furniture){
      product.importBatchId=importBatchId;
      if(itemCode&&!product.itemCode)product.itemCode=itemCode;
    }
    if(addStock&&wh){
      addStockMovement(s,{
        productCode:product.code,
        warehouseId:wh,
        type:'purchase',
        quantity:qty,
        reference:invoiceNo||'Alış faturası',
        note:`${supplierName} alış`,
        user:actor
      });
      stockUpdated++;
    }
    cleanItems.push(line);
  }
  if(!cleanItems.length)throw new Error(updatePurchasePrice
    ?'Kaydedilecek geçerli satır yok (ürün kodu + miktar + maliyet gerekli)'
    :'Kaydedilecek geçerli satır yok (ürün kodu + miktar gerekli)');

  const invoice={
    id:importBatchId,
    date:String(date||todayISO()).slice(0,10),
    supplierName:String(supplierName||'Arçelik A.Ş.').trim()||'Arçelik A.Ş.',
    invoiceNo:String(invoiceNo||'').trim(),
    warehouseId:wh,
    note:String(note||'').trim(),
    source:String(source||'manual'),
    updatePurchasePrice:Boolean(updatePurchasePrice),
    addStock:Boolean(addStock),
    createMissingProducts:Boolean(createMissingProducts),
    pricesIncludeVat:Boolean(pricesIncludeVat),
    items:cleanItems,
    total:round(total),
    matched,unmatched,created,priceUpdated,stockUpdated,
    reverted:false,
    createdBy:actor,
    createdAt:new Date().toISOString()
  };
  s.purchaseInvoices.unshift(invoice);
  if(s.purchaseInvoices.length>500)s.purchaseInvoices=s.purchaseInvoices.slice(0,500);
  return invoice;
}
function revertPurchaseInvoiceInStore(s,invoiceId){
  const inv=(s.purchaseInvoices||[]).find(x=>String(x.id)===String(invoiceId));
  if(!inv)throw new Error('Alış aktarımı bulunamadı');
  if(inv.reverted)throw new Error('Bu aktarım zaten geri alınmış');
  let productsRemoved=0,pricesRestored=0,skippedSales=0;
  for(const line of (inv.items||[])){
    const product=(s.products||[]).find(p=>
      (line.productId&&String(p.id)===String(line.productId))||
      normKey(p.code)===normKey(line.productCode)||
      (line.itemCode&&normKey(p.itemCode)===normKey(line.itemCode))
    );
    if(!product)continue;
    if(line.created){
      const hasSale=(s.financeTransactions||[]).some(t=>
        t.kind==='sale'&&!t.cancelled&&Array.isArray(t.items)&&
        t.items.some(i=>normKey(i.productCode)===normKey(product.code))
      );
      if(hasSale){
        product.active=false;
        skippedSales++;
      }else{
        s.products=s.products.filter(p=>p.id!==product.id);
        productsRemoved++;
      }
      continue;
    }
    if(line.previousPurchasePrice!=null){
      product.purchasePrice=normalizeNumber(line.previousPurchasePrice);
      product.purchasePriceSource='purchase-invoice-revert';
      product.purchasePriceUpdatedAt=new Date().toISOString();
      pricesRestored++;
    }
  }
  inv.reverted=true;
  inv.revertedAt=new Date().toISOString();
  inv.revertResult={productsRemoved,pricesRestored,skippedSales};
  return {invoice:inv,productsRemoved,pricesRestored,skippedSales};
}

app.get('/web-api/admin/purchase-invoices',requireAdmin,(req,res)=>{
  const s=readStore();
  let catsChanged=false;
  try{
    const before=(s.categories||[]).length;
    istikbalCategory.ensureFurnitureCategories(s);
    if((s.categories||[]).length!==before)catsChanged=true;
  }catch(_){}
  if(catsChanged){
    try{writeStore(s)}catch(_){}
  }
  const list=(s.purchaseInvoices||[]).slice(0,100).map(inv=>({
    id:inv.id,date:inv.date,supplierName:inv.supplierName,invoiceNo:inv.invoiceNo,
    total:inv.total,matched:inv.matched,unmatched:inv.unmatched,created:inv.created||0,
    priceUpdated:inv.priceUpdated,stockUpdated:inv.stockUpdated,
    source:inv.source,itemCount:(inv.items||[]).length,createdAt:inv.createdAt,createdBy:inv.createdBy,
    reverted:Boolean(inv.reverted)
  }));
  res.json({
    ok:true,
    invoices:list,
    suppliers:(s.suppliers||[]).filter(x=>x.active!==false),
    warehouses:(s.warehouses||[]).filter(w=>w&&w.active!==false&&!w.deletedAt).map(w=>{
      const storeName=(s.stores||[]).find(st=>String(st.id)===String(w.storeId||''))?.name||'';
      return{id:w.id,name:w.name,code:w.code||'',storeId:w.storeId||'',storeName};
    }),
    categories:(s.categories||[]).filter(c=>c&&c.active!==false).map(c=>({id:c.id,name:c.name})).sort((a,b)=>String(a.name).localeCompare(String(b.name),'tr'))
  });
});

app.get('/web-api/admin/purchase-invoice-template',requireAdmin,(req,res)=>{
  const rows=[
    {
      'Fatura No':'ARC2026001',
      'Fatura Tarihi':todayISO(),
      'Tedarikçi':'Arçelik A.Ş.',
      'Ürün Kodu':'C9100',
      'Ürün Adı':'Örnek Çamaşır Makinesi',
      'Miktar':1,
      'Birim Fiyat':18500,
      'KDV %':20
    },
    {
      'Fatura No':'ARC2026001',
      'Fatura Tarihi':todayISO(),
      'Tedarikçi':'Arçelik A.Ş.',
      'Ürün Kodu':'BM3143',
      'Ürün Adı':'Örnek Bulaşık Makinesi',
      'Miktar':2,
      'Birim Fiyat':9200,
      'KDV %':20
    }
  ];
  const ws=XLSX.utils.json_to_sheet(rows);
  const wb=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb,ws,'Alis Faturalari');
  const buf=XLSX.write(wb,{type:'buffer',bookType:'xlsx'});
  res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition','attachment; filename="atak-alis-fatura-sablonu.xlsx"');
  res.send(Buffer.from(buf));
});

app.post('/web-api/admin/purchase-invoice-preview',requireAdmin,excelFile,(req,res)=>{
  try{
    if(!req.file)return res.status(400).json({error:'Excel dosyası seçilmelidir'});
    const t0=Date.now();
    const s=readStore();
    const rows=parsePurchaseWorkbook(req.file.buffer,req.file.originalname||'');
    const supplierHint=String(req.body?.supplierName||'');
    const furniture=isIstikbalSupplier(supplierHint);
    let furnitureCatIds=null;
    if(furniture){
      try{furnitureCatIds=istikbalCategory.ensureFurnitureCategories(s)}catch(_){furnitureCatIds={}}
    }
    const catIds=furniture?ensureDynamicsCoreCategories(s):null;
    const autoCatId=furniture?(furnitureCatIds?.mobilya||catIds?.mobilya||'mobilya'):'';
    const catNameById=new Map((s.categories||[]).map(c=>[String(c.id),c.name||'']));
    const autoCatName=furniture?(catNameById.get(String(autoCatId))||'Mobilya'):'';
    const lookup=getPurchaseLookup(s);
    const hasAnyInvoiceNo=rows.some(r=>String(r.invoiceNo||'').trim());
    // İstikbal stok listesinde fatura yok → receipt taraması gereksiz (yavaş)
    const receiptKeys=(!furniture||hasAnyInvoiceNo)?stockCost.existingReceiptKeys(s):new Set();
    const knownInvoices=new Set();
    if(hasAnyInvoiceNo){
      for(const inv of (s.purchaseInvoices||[])){
        if(inv.reverted)continue;
        const no=stockCost.normalizeInvoiceNo(inv.invoiceNo);
        if(no)knownInvoices.add(no);
      }
    }
    const PREVIEW_CAP=350;
    const SUGGEST_CAP=furniture?Math.min(PREVIEW_CAP,500):0; // büyük listelerde sadece tablodaki satırlarda tahmin
    let matched=0,willCreate=0,invalid=0,stockOk=0,withCost=0,suggestDone=0;
    const slimRow=(r,extra={})=>({
      rowNo:r.rowNo,
      invoiceNo:r.invoiceNo||'',
      date:r.date||'',
      productCode:r.productCode||'',
      itemCode:r.itemCode||r.productCode||'',
      productName:r.productName||r.searchName||'',
      searchName:r.searchName||'',
      quantity:r.quantity||0,
      unitCost:r.unitCost||0,
      lineTotal:r.lineTotal||0,
      vatRate:furniture?10:(normalizeNumber(r.vatRate||20)||20),
      ...extra
    });
    const preview=[];
    const byInv=new Map();
    const round=n=>Math.round(Number(n||0)*100)/100;
    const bumpInv=(row)=>{
      const displayNo=String(row.invoiceNo||'').trim()||'(fatura no yok)';
      const key=stockCost.normalizeInvoiceNo(row.invoiceNo)||'_NONE_';
      if(!byInv.has(key)){
        byInv.set(key,{
          key,
          invoiceNo:displayNo,
          date:row.date||'',
          supplierName:supplierHint||'',
          lineCount:0,
          total:0,
          vatTotal:0,
          matched:0,
          willCreate:0,
          invalid:0,
          selected:true,
          status:'ready',
          statusLabel:'Aktarıma uygun',
          _sampleCodes:[]
        });
      }
      const inv=byInv.get(key);
      inv.lineCount++;
      const lt=round(row.lineTotal||(Number(row.unitCost||0)*Number(row.quantity||0)));
      inv.total=round(inv.total+lt);
      const vat=Number(row.vatRate||20)||20;
      inv.vatTotal=round(inv.vatTotal+lt*(vat/(100+vat)));
      if(row.date&&(!inv.date||String(row.date)>String(inv.date)))inv.date=row.date;
      if(row.status==='matched')inv.matched++;
      else if(row.status==='will_create')inv.willCreate++;
      else if(row.status==='invalid')inv.invalid++;
      if(inv._sampleCodes.length<40){
        const code=stockCost.normalizeProductCode(row.matchCode||row.productCode||row.itemCode);
        if(code)inv._sampleCodes.push(code);
      }
    };

    for(const r of rows){
      const hasCode=Boolean(r.productCode||r.itemCode||r.productName||r.searchName);
      if(!(r.quantity>0))r.quantity=r.unitCost>0?1:0;
      let row;
      if(!hasCode||!(r.quantity>0)){
        invalid++;
        row=slimRow(r,{status:'invalid',reason:!hasCode?'ürün kodu yok':'miktar yok',matchCode:'',currentPurchasePrice:0});
      }else{
        const p=lookup.find(r.productCode||r.searchName,r.productName,r.itemCode);
        const hasCost=r.unitCost>0;
        if(hasCost)withCost++; else stockOk++;
        if(p){
          matched++;
          row=slimRow(r,{
            status:'matched',
            reason:hasCost?'aynı ürün kodu · kart açılmaz':'aynı ürün kodu · maliyet yok',
            matchCode:p.code||'',
            productName:r.productName||p.name||'',
            itemCode:r.itemCode||r.productCode||p.itemCode||'',
            categoryId:p.category||autoCatId||'',
            categoryName:catNameById.get(String(p.category))||autoCatName||'',
            vatRate:furniture?10:(normalizeNumber(p.vatRate||r.vatRate||20)||20),
            currentPurchasePrice:normalizeNumber(p.purchasePrice||0)
          });
        }else{
          willCreate++;
          let sugCatId=autoCatId||'';
          let sugCatName=autoCatName||'';
          let sugReason='';
          let sugConfidence=0;
          // Sadece önizleme tablosuna girecek satırlarda kategori tahmini (büyük CSV timeout olmasın)
          if(furniture&&suggestDone<SUGGEST_CAP){
            try{
              const guess=istikbalCategory.classifyText(`${r.productName||''} ${r.searchName||''} ${r.itemCode||r.productCode||''}`);
              sugCatId=(furnitureCatIds&&furnitureCatIds[guess.id])||sugCatId;
              sugCatName=catNameById.get(String(sugCatId))||guess.name||sugCatName;
              sugReason=guess.reason||'';
              sugConfidence=Number(guess.confidence||0);
              suggestDone++;
            }catch(_){}
          }
          row=slimRow(r,{
            status:'will_create',
            reason:furniture
              ?(sugCatName?`yeni kart · tahmin: ${sugCatName}`:'yeni kart · Mobilya · KDV %10')
              :(hasCost?'tanımsız stok kartı':'maliyet yok · tanımsız kart'),
            matchCode:'',
            itemCode:r.itemCode||r.productCode||'',
            categoryId:sugCatId,
            categoryName:sugCatName,
            suggestedCategoryId:sugCatId,
            suggestedCategoryName:sugCatName,
            suggestReason:sugReason,
            suggestConfidence:sugConfidence,
            autoCategory:Boolean(furniture),
            undefinedCard:true,
            currentPurchasePrice:0
          });
        }
      }
      bumpInv(row);
      if(preview.length<PREVIEW_CAP)preview.push(row);
    }

    const invoices=[...byInv.values()].map(inv=>{
      const norm=stockCost.normalizeInvoiceNo(inv.invoiceNo);
      let already=false;
      if(norm&&knownInvoices.has(norm))already=true;
      if(!already&&norm&&receiptKeys.size){
        for(const code of (inv._sampleCodes||[])){
          if(code&&receiptKeys.has(`${norm}::${code}`)){already=true;break}
        }
      }
      delete inv._sampleCodes;
      if(already){
        inv.status='exists';
        inv.statusLabel='Asiste kayıt var';
        inv.selected=false;
      }else if(inv.invalid&&!inv.matched&&!inv.willCreate){
        inv.status='invalid';
        inv.statusLabel='Hatalı';
        inv.selected=false;
      }else{
        inv.status='ready';
        inv.statusLabel='Aktarıma uygun';
        inv.selected=true;
      }
      inv.generalTotal=inv.total;
      return inv;
    }).sort((a,b)=>String(b.date||'').localeCompare(String(a.date||''))||String(a.invoiceNo).localeCompare(String(b.invoiceNo),'tr'));

    const invoiceNos=invoices.filter(i=>i.key!=='_NONE_').map(i=>i.invoiceNo);
    const suggestedInvoiceNo=invoiceNos.length
      ?''
      :purchaseCsv.virtualInvoiceNo({supplier:supplierHint||'İstikbal',date:todayISO(),mode:'stock'});
    const productCount=(s.products||[]).length;
    res.json({
      ok:true,
      total:rows.length,matched,willCreate,unmatched:willCreate,invalid,stockOk,withCost,
      invoiceNos,
      hasInvoiceNo:invoiceNos.length>0,
      suggestedInvoiceNo,
      furniture,
      autoCategoryId:autoCatId,
      autoCategoryName:autoCatName,
      autoVatRate:furniture?10:null,
      invoices,
      categories:(s.categories||[]).filter(c=>c&&c.active!==false).map(c=>({id:c.id,name:c.name})).sort((a,b)=>String(a.name).localeCompare(String(b.name),'tr')),
      preview,
      truncated:rows.length>PREVIEW_CAP,
      productCount,
      storeEmpty:productCount===0,
      ms:Date.now()-t0,
      note:productCount===0
        ?'UYARI: Ürün kartları boş (store). Önce yedekten ürünleri geri yükleyin; aksi halde tüm satırlar yeni kart sayılır.'
        :(furniture
          ?`İstikbal: ilk ${SUGGEST_CAP} tanımsız satırda kategori tahmini; kalanlar varsayılan kategori. KDV %10.`
          :(invoiceNos.length
            ?'Faturaları seçip tek tuşla fatura + stok aktarın. Kırmızı = daha önce işlenmiş.'
            :'Dosyada fatura no yok. Aktarımda sanal fatura no verilir.'))
    });
  }catch(e){
    res.status(400).json({error:e.message||'Excel okunamadı'});
  }
});

app.post('/web-api/admin/purchase-invoice-import',requireAdmin,excelFile,(req,res)=>{
  try{
    if(!req.file)return res.status(400).json({error:'Excel dosyası seçilmelidir'});
    const s=readStore();
    const rows=parsePurchaseWorkbook(req.file.buffer,req.file.originalname||'');
    const actor=currentSessionUser(req)?.name||'Yönetici';
    const mode=String(req.body?.mode||'both'); // cost | stock | both
    const createMissingProducts=true; // yoksa kart açılsın
    const updatePurchasePrice=mode==='cost'||mode==='both';
    const addStock=mode==='stock'||mode==='both'||String(req.body?.addStock||'0')==='1';
    const pricesIncludeVat=String(req.body?.pricesIncludeVat??'1')!=='0';
    const warehouseId=String(req.body?.warehouseId||'');
    const supplierFallback=String(req.body?.supplierName||'Arçelik A.Ş.').trim()||'Arçelik A.Ş.';
    const categoryId=String(req.body?.categoryId||'').trim();
    let categoryMap={};
    try{
      const rawMap=req.body?.categoryMap;
      categoryMap=typeof rawMap==='string'?JSON.parse(rawMap||'{}'):(rawMap&&typeof rawMap==='object'?rawMap:{});
      if(!categoryMap||typeof categoryMap!=='object'||Array.isArray(categoryMap))categoryMap={};
    }catch{ categoryMap={}; }
    let selectedInvoiceNos=null;
    try{
      const rawSel=req.body?.selectedInvoiceNos;
      if(rawSel!=null&&rawSel!==''){
        const parsed=typeof rawSel==='string'?JSON.parse(rawSel):rawSel;
        if(Array.isArray(parsed)){
          selectedInvoiceNos=parsed.map(x=>{
            const s=String(x||'').trim();
            if(!s||s==='_NONE_'||s==='(fatura no yok)')return '_NONE_';
            return stockCost.normalizeInvoiceNo(s)||'_NONE_';
          }).filter(Boolean);
        }
      }
    }catch{ selectedInvoiceNos=null; }
    const lookupRowCategory=(r)=>{
      const keys=[r.itemCode,r.productCode,r.searchName,r.productName]
        .map(x=>String(x||'').trim()).filter(Boolean);
      for(const k of keys){
        const hit=String(categoryMap[k]||'').trim();
        if(hit)return hit;
      }
      return categoryId;
    };
    if(addStock&&!warehouseId)return res.status(400).json({error:'Stok aktarımı için depo seçilmelidir'});
    const furniture=isIstikbalSupplier(supplierFallback);
    const furnitureCatId=furniture?(ensureDynamicsCoreCategories(s).mobilya||''):'';
    const validCatIds=new Set((s.categories||[]).filter(c=>c&&c.active!==false).map(c=>String(c.id)));
    if(furnitureCatId)validCatIds.add(String(furnitureCatId));
    const productLookup=getPurchaseLookup(s);

    const filterRows=rows.filter(r=>{
      const hasCode=r.productCode||r.productName||r.itemCode;
      if(!hasCode||!(r.quantity>0))return false;
      if(selectedInvoiceNos&&selectedInvoiceNos.length){
        const inv=stockCost.normalizeInvoiceNo(r.invoiceNo)||'_NONE_';
        if(!selectedInvoiceNos.includes(inv))return false;
      }
      if(furniture&&(mode==='cost'||mode==='both'))return true;
      if(mode==='cost'||mode==='both')return r.unitCost>0;
      return true;
    });
    const totalFilter=filterRows.length;
    const chunkOffset=Math.max(0,Number(req.body?.chunkOffset||0)||0);
    let chunkLimit=Number(req.body?.chunkLimit||0)||0;
    if(chunkLimit>0)chunkLimit=Math.min(400,Math.max(50,chunkLimit));
    const workRows=chunkLimit>0?filterRows.slice(chunkOffset,chunkOffset+chunkLimit):filterRows;
    if(!workRows.length){
      if(totalFilter>0&&chunkOffset>=totalFilter){
        return res.json({ok:true,invoiceCount:0,virtualInvoice:false,chunk:{offset:chunkOffset,limit:chunkLimit,total:totalFilter,nextOffset:totalFilter,done:true},invoice:{id:'',invoiceNo:'',total:0,matched:0,unmatched:0,created:0,priceUpdated:0,stockUpdated:0,itemCount:0,mode,reverted:false,virtualInvoice:false},invoices:[]});
      }
      return res.status(400).json({error:'Aktarılacak satır yok. Madde kodu / Miktar / Maliyet tutarı kontrol edin.'});
    }

    const byInvoice=new Map();
    for(const r of workRows){
      const invKey=stockCost.normalizeInvoiceNo(r.invoiceNo)||'_NONE_';
      if(!byInvoice.has(invKey))byInvoice.set(invKey,[]);
      byInvoice.get(invKey).push(r);
    }
    if(!byInvoice.size)return res.status(400).json({error:'Aktarılacak satır yok. Madde kodu / Miktar / Maliyet tutarı kontrol edin.'});

    const results=[];
    let virtualInvoice=false;
    const forcedInvoiceNo=String(req.body?.invoiceNo||'').trim();
    for(const [invKey,invRows] of byInvoice){
      const items=invRows.map(r=>{
        const rowCat=lookupRowCategory(r)||furnitureCatId;
        return{
          productCode:r.productCode,
          productName:r.productName,
          itemCode:r.itemCode||r.productCode||'',
          searchName:r.searchName,
          quantity:r.quantity>0?r.quantity:1,
          unitCost:r.unitCost>0?r.unitCost:0,
          vatRate:furniture?10:r.vatRate,
          categoryId:rowCat
        };
      });
      const missingCats=[];
      for(const r of items){
        if(productLookup.find(r.productCode||r.searchName,r.productName,r.itemCode))continue;
        const rowCat=String(r.categoryId||furnitureCatId||'').trim();
        if(!rowCat){missingCats.push(r.itemCode||r.productCode||r.productName||'?');continue}
        r.categoryId=rowCat;
        if(!validCatIds.has(String(r.categoryId))){
          return res.status(400).json({error:`Geçersiz kategori: ${r.categoryId}`});
        }
      }
      if(missingCats.length&&!furniture){
        return res.status(400).json({error:`${missingCats.length} yeni ürünün kategorisi eksik — üstten kategori seçin`});
      }

      const date=String(req.body?.date||invRows.find(r=>r.date)?.date||todayISO()).slice(0,10);
      let invoiceNo=String(
        forcedInvoiceNo||
        (invKey!=='_NONE_'?invRows.find(r=>r.invoiceNo)?.invoiceNo:'')||
        ''
      ).trim();
      let virt=false;
      if(!stockCost.normalizeInvoiceNo(invoiceNo)&&(addStock||furniture||mode==='cost'||mode==='both')){
        invoiceNo=purchaseCsv.virtualInvoiceNo({supplier:supplierFallback,date,mode,now:new Date()});
        virt=true;virtualInvoice=true;
      }
      const supplierName=furniture
        ? supplierFallback
        : String(invRows.find(r=>r.supplierName)?.supplierName||supplierFallback).trim();

      const invoice=applyPurchaseInvoiceToStore(s,{
        supplierName,invoiceNo,date,warehouseId,
        note:String(req.body?.note||(virt?`Sanal fatura · Excel alış (${mode})`:`Excel alış (${mode})`)),
        source:'excel',
        updatePurchasePrice,addStock,pricesIncludeVat,createMissingProducts,
        categoryId,items,actor
      });
      results.push(invoice);
      audit(s,'Alış faturası Excel aktarımı',invoice.invoiceNo||invoice.id,{
        mode,matched:invoice.matched,created:invoice.created,priceUpdated:invoice.priceUpdated,stockUpdated:invoice.stockUpdated,total:invoice.total,virtualInvoice:virt,
        chunkOffset,chunkLimit
      });
    }

    writeStore(s);
    const sum=(k)=>results.reduce((a,x)=>a+Number(x[k]||0),0);
    const primary=results[0];
    const nextOffset=chunkOffset+workRows.length;
    res.json({ok:true,invoiceCount:results.length,virtualInvoice,chunk:{
      offset:chunkOffset,
      limit:chunkLimit||totalFilter,
      processed:workRows.length,
      total:totalFilter,
      nextOffset,
      done:nextOffset>=totalFilter
    },invoice:{
      id:primary.id,date:primary.date,invoiceNo:results.map(r=>r.invoiceNo).filter(Boolean).join(', '),
      supplierName:primary.supplierName,
      total:sum('total'),matched:sum('matched'),unmatched:sum('unmatched'),created:sum('created'),
      priceUpdated:sum('priceUpdated'),stockUpdated:sum('stockUpdated'),
      itemCount:results.reduce((a,x)=>a+(x.items||[]).length,0),
      mode,reverted:false,virtualInvoice
    },invoices:results.map(inv=>({
      id:inv.id,invoiceNo:inv.invoiceNo,total:inv.total,matched:inv.matched,created:inv.created,
      priceUpdated:inv.priceUpdated,stockUpdated:inv.stockUpdated,itemCount:(inv.items||[]).length
    }))});
  }catch(e){
    res.status(400).json({error:e.message||'Excel aktarılamadı'});
  }
});

app.post('/web-api/admin/purchase-invoice/:id/revert',requireAdmin,(req,res)=>{
  try{
    const s=readStore();
    const result=revertPurchaseInvoiceInStore(s,req.params.id);
    audit(s,'Alış aktarımı geri alındı',result.invoice.invoiceNo||result.invoice.id,result.invoice.revertResult||{});
    writeStore(s);
    res.json({ok:true,...result});
  }catch(e){
    res.status(400).json({error:e.message||'Geri alınamadı'});
  }
});

function clearAllProductsKeepCategories(s){
  const removed=(s.products||[]).length;
  const stocksCleared=(s.productStocks||[]).length;
  const brandsBefore=(s.brands||[]).length;
  s.products=[];
  s.productStocks=[];
  s.brands=collapseDuplicateBrands(s.brands);
  audit(s,'Tüm ürünler silindi',`${removed} ürün`,{removed,stocksCleared,categoriesKept:(s.categories||[]).length,brandsBefore,brandsAfter:(s.brands||[]).length});
  return {removed,stocksCleared,categories:(s.categories||[]).length,brands:(s.brands||[]).length};
}
app.post('/web-api/admin/products/clear-all',requireAdmin,(req,res)=>{
  const ok=String(req.body?.confirm||'').trim().toLocaleUpperCase('tr-TR')==='SIL';
  if(!ok)return res.status(400).json({error:'Onay için confirm=SIL yazın. Kategoriler durur, yalnızca ürünler silinir.'});
  const s=readStore();
  const result=clearAllProductsKeepCategories(s);
  writeStore(s);
  res.json({ok:true,...result});
});

/** Yüklenen ürünlerde sadece alış maliyetini sıfırla — ürün kartı silinmez */
app.post('/web-api/admin/products/zero-purchase-costs',requireAdmin,(req,res)=>{
  try{
    const s=readStore();
    const scope=String(req.body?.scope||'istikbal').toLocaleLowerCase('tr-TR'); // istikbal | imported | mobilya | all
    const categoryId=String(req.body?.categoryId||req.body?.category||'').trim();
    let cleared=0;
    for(const p of (s.products||[])){
      const brand=String(p.brand||'').toLocaleLowerCase('tr-TR');
      const tags=(p.tags||[]).map(t=>String(t).toLocaleLowerCase('tr-TR'));
      const src=String(p.purchasePriceSource||'');
      const cat=String(p.category||'').toLocaleLowerCase('tr-TR');
      let match=false;
      if(scope==='all'){
        match=true; // alışı olan/olmayan tüm ürünler — source temizlensin
      }else if(scope==='imported'){
        match=tags.includes('alis-faturasi')||tags.includes('auto-created')||src.startsWith('purchase-invoice');
      }else if(scope==='mobilya'||scope==='category'){
        const want=String(categoryId||'mobilya').toLocaleLowerCase('tr-TR');
        const catIds=new Set((s.categories||[]).filter(c=>String(c.id||'').toLocaleLowerCase('tr-TR')===want||/mobilya/i.test(String(c.name||''))).map(c=>String(c.id).toLocaleLowerCase('tr-TR')));
        catIds.add('mobilya');catIds.add(want);
        match=catIds.has(cat)||cat==='mobilya'||/istikbal/.test(brand);
      }else{
        // istikbal (varsayılan)
        match=/istikbal/.test(brand)||tags.includes('istikbal')||(tags.includes('mobilya')&&tags.includes('alis-faturasi'));
      }
      if(!match)continue;
      const had=normalizeNumber(p.purchasePrice)>0||Boolean(p.purchasePriceSource);
      if(!had&&scope!=='all')continue;
      // scope=all: alışı >0 olanları mutlaka sıfırla; 0 olanlara dokunma
      if(scope==='all'&&!(normalizeNumber(p.purchasePrice)>0)&&!p.purchasePriceSource)continue;
      p.purchasePrice=0;
      p.purchasePriceSource='manual-zero';
      p.purchasePriceUpdatedAt=new Date().toISOString();
      p.updatedAt=new Date().toISOString();
      cleared++;
    }
    audit(s,'Alış maliyetleri sıfırlandı','Ürünler',{scope,categoryId:categoryId||null,cleared});
    writeStore(s);
    res.json({ok:true,cleared,scope});
  }catch(e){
    res.status(400).json({error:e.message||'Maliyetler sıfırlanamadı'});
  }
});

app.post('/web-api/admin/purchase-invoice',requireAdmin,(req,res)=>{
  try{
    const s=readStore();
    const x=req.body||{};
    const actor=currentSessionUser(req)?.name||'Yönetici';
    const items=Array.isArray(x.items)?x.items:[];
    if(!items.length)return res.status(400).json({error:'En az bir kalem girin'});
    const invoice=applyPurchaseInvoiceToStore(s,{
      supplierName:x.supplierName||'Arçelik A.Ş.',
      invoiceNo:x.invoiceNo||'',
      date:x.date||todayISO(),
      warehouseId:x.warehouseId||'',
      note:x.note||'',
      source:'manual',
      updatePurchasePrice:x.updatePurchasePrice!==false,
      addStock:Boolean(x.addStock),
      pricesIncludeVat:x.pricesIncludeVat!==false,
      createMissingProducts:x.createMissingProducts!==false,
      items,actor
    });
    audit(s,'Alış faturası manuel kayıt',invoice.invoiceNo||invoice.id,{
      matched:invoice.matched,created:invoice.created,priceUpdated:invoice.priceUpdated,total:invoice.total
    });
    writeStore(s);
    res.json({ok:true,invoice});
  }catch(e){
    res.status(400).json({error:e.message||'Alış faturası kaydedilemedi'});
  }
});

app.get('/web-api/admin/purchase-invoice/:id',requireAdmin,(req,res)=>{
  const s=readStore();
  const inv=(s.purchaseInvoices||[]).find(x=>String(x.id)===String(req.params.id));
  if(!inv)return res.status(404).json({error:'Alış faturası bulunamadı'});
  const wh=(s.warehouses||[]).find(w=>String(w.id)===String(inv.warehouseId||''));
  const items=(inv.items||[]).map(line=>{
    const row=currentStock(s,line.productCode,inv.warehouseId);
    return{
      ...line,
      currentQty:Number(row?.quantity||0),
      reservedQty:Number(row?.reserved||0),
      availableQty:Math.max(0,Number(row?.quantity||0)-Number(row?.reserved||0))
    };
  });
  res.json({ok:true,invoice:{...inv,items,warehouseName:wh?.name||''}});
});

app.post('/web-api/admin/product',requireAdmin,(req,res)=>{ const s=readStore(),x=req.body||{}; if(!x.code||!x.name)return res.status(400).json({error:'Ürün kodu ve adı zorunlu'}); const i=s.products.findIndex(p=>String(p.id)===String(x.id)||String(p.code).toLowerCase()===String(x.code).toLowerCase()); const p=sanitizeProduct(x,i>=0?s.products[i]:{}); if(i>=0)s.products[i]=p;else s.products.unshift(p); audit(s,i>=0?'Ürün güncellendi':'Ürün eklendi',p.code,{name:p.name}); writeStore(s); res.json({ok:true,product:p}); });
app.delete('/web-api/admin/product/:id',requireAdmin,(req,res)=>{ const s=readStore(),p=s.products.find(x=>x.id===req.params.id); if(!p)return res.status(404).json({error:'Ürün bulunamadı'}); p.active=false; audit(s,'Ürün pasife alındı',p.code); writeStore(s); res.json({ok:true}); });
app.post('/web-api/admin/bulk-products',requireAdmin,(req,res)=>{ const s=readStore(); const ids=new Set(Array.isArray(req.body.ids)?req.body.ids:[]); const action=String(req.body.action||''); const value=req.body.value; let count=0; for(const p of s.products){ if(ids.size&&!ids.has(p.id))continue; if(!ids.size&&req.body.category&&req.body.category!=='all'&&p.category!==req.body.category)continue; if(action==='active')p.active=Boolean(value); else if(action==='featured')p.featured=Boolean(value); else if(action==='category')p.category=slug(value); else if(action==='tag_add'){p.tags=[...new Set([...(p.tags||[]),String(value)])];} else if(action==='tag_remove'){p.tags=(p.tags||[]).filter(t=>t!==String(value));} else if(action==='price'){p.priceMode=String(req.body.mode||'same');p.priceValue=normalizeNumber(req.body.amount||0);p.salePrice=calculateSalePrice(p);} else continue; p.updatedAt=new Date().toISOString(); count++; } audit(s,'Toplu ürün işlemi','Ürünler',{action,count}); writeStore(s); res.json({ok:true,count}); });


app.post('/web-api/admin/brand',requireAdmin,(req,res)=>{
  const s=readStore(),x=req.body||{};
  if(!x.name)return res.status(400).json({error:'Marka adı zorunlu'});
  const data={name:String(x.name).trim(),active:x.active!==false,sort:Number(x.sort||0),logo:String(x.logo||'')};
  const key=brandNameKey(data.name);
  let b=s.brands.find(v=>v.id&&v.id===x.id)||s.brands.find(v=>brandNameKey(v.name)===key);
  if(b)Object.assign(b,data);
  else {
    b={id:key==='istikbal'?'istikbal':(slug(data.name)||crypto.randomUUID()),...data};
    s.brands.push(b);
  }
  s.brands=collapseDuplicateBrands(s.brands);
  b=s.brands.find(v=>brandNameKey(v.name)===key)||b;
  audit(s,'Marka kaydedildi',b.name);writeStore(s);res.json({ok:true,brand:b});
});
app.delete('/web-api/admin/brand/:id',requireAdmin,(req,res)=>{
  const s=readStore(),b=s.brands.find(x=>x.id===req.params.id);
  if(!b)return res.status(404).json({error:'Marka bulunamadı'});
  if(s.products.some(p=>slug(p.brand)===b.id))return res.status(409).json({error:'Bu markaya bağlı ürün var'});
  s.brands=s.brands.filter(x=>x.id!==b.id);audit(s,'Marka silindi',b.name);writeStore(s);res.json({ok:true});
});


function dateOnly(v){ return String(v||'').slice(0,10); }
function rangesOverlap(aStart,aEnd,bStart,bEnd){ return aStart<=bEnd && bStart<=aEnd; }
function atakHomeRevenue(store,startDate,endDate){
  const accepted=new Set(['paid','processing','prepared','shipped','delivered','completed','tamamlandi','hazirlaniyor','kargoda','teslim-edildi']);
  const excluded=new Set(['cancelled','canceled','refunded','returned','iptal','iade']);
  let gross=0,returns=0,orderCount=0;
  for(const o of (store.orders||[])){
    const d=dateOnly(o.completedAt||o.paidAt||o.createdAt||o.date);
    if(!d||d<startDate||d>endDate)continue;
    const status=String(o.status||'').toLocaleLowerCase('tr-TR');
    const amount=normalizeNumber(o.total??o.amount??o.grandTotal??0);
    if(excluded.has(status)){ returns+=amount; continue; }
    if(accepted.has(status)){ gross+=amount; orderCount+=1; }
  }
  return {grossAmount:gross,returnAmount:returns,netAmount:Math.max(0,gross-returns),orderCount};
}

app.get('/web-api/admin/revenue-summary',requireAdmin,(req,res)=>{
  const s=readStore();
  const startDate=dateOnly(req.query.startDate||new Date().toISOString().slice(0,10));
  const endDate=dateOnly(req.query.endDate||startDate);
  const manual={beko:0,istikbal:0,hepsiburada:0};
  const counts={beko:0,istikbal:0,hepsiburada:0};
  for(const x of (s.sales||[])){
    if(x.source==='automatic'||x.channel==='atakhome')continue;
    if(!rangesOverlap(dateOnly(x.startDate||x.date),dateOnly(x.endDate||x.date),startDate,endDate))continue;
    const ch=String(x.channel);
    if(manual[ch]===undefined)continue;
    manual[ch]+=normalizeNumber(x.amount??x.netAmount??0);
    counts[ch]+=Math.max(0,Math.round(normalizeNumber(x.orderCount||0)));
  }
  // POS satışları (Satış Merkezi) — dealer / ürün markasına göre Beko & İstikbal
  const pos={beko:0,istikbal:0,other:0};
  const posCounts={beko:0,istikbal:0,other:0};
  for(const t of (s.financeTransactions||[])){
    if(t.kind!=='sale'||t.cancelled)continue;
    if(rapidSalesCatalog.isOpenRapidSale(t))continue;
    const key=txDateKey(t);
    if(!key||key<startDate||key>endDate)continue;
    const b=dealerBrandKey(t);
    const amount=saleAmount(t);
    pos[b]=(pos[b]||0)+amount;
    posCounts[b]=(posCounts[b]||0)+1;
  }
  const round=n=>Math.round(Number(n||0)*100)/100;
  const atakhome=atakHomeRevenue(s,startDate,endDate);
  res.json({startDate,endDate,channels:{
    beko:{amount:round(manual.beko+pos.beko),orderCount:counts.beko+posCounts.beko,source:'pos+manual',posAmount:round(pos.beko),manualAmount:round(manual.beko)},
    istikbal:{amount:round(manual.istikbal+pos.istikbal),orderCount:counts.istikbal+posCounts.istikbal,source:'pos+manual',posAmount:round(pos.istikbal),manualAmount:round(manual.istikbal)},
    atakhome:{amount:atakhome.netAmount,orderCount:atakhome.orderCount,source:'automatic',grossAmount:atakhome.grossAmount,returnAmount:atakhome.returnAmount},
    hepsiburada:{amount:round(manual.hepsiburada),orderCount:counts.hepsiburada,source:'manual'},
    otherPos:{amount:round(pos.other),orderCount:posCounts.other,source:'pos'}
  }});
});

app.post('/web-api/admin/sale',requireAdmin,(req,res)=>{
  const s=readStore(),x=req.body||{};
  const channel=String(x.channel||'');
  if(!['beko','istikbal','hepsiburada'].includes(channel))return res.status(400).json({error:'Sadece Beko, İstikbal ve Hepsiburada manuel girilebilir'});
  const startDate=dateOnly(x.startDate),endDate=dateOnly(x.endDate||x.startDate);
  if(!startDate||!endDate)return res.status(400).json({error:'Başlangıç ve bitiş tarihi zorunlu'});
  if(startDate>endDate)return res.status(400).json({error:'Bitiş tarihi başlangıçtan önce olamaz'});
  const editingId=String(x.id||'');
  const overlap=(s.sales||[]).find(v=>v.id!==editingId&&v.channel===channel&&v.source!=='automatic'&&rangesOverlap(dateOnly(v.startDate||v.date),dateOnly(v.endDate||v.date),startDate,endDate));
  if(overlap&&!x.replaceOverlap)return res.status(409).json({error:'Bu kanal için çakışan bir dönem kaydı var',code:'REVENUE_OVERLAP',overlap});
  if(overlap&&x.replaceOverlap)s.sales=s.sales.filter(v=>v.id!==overlap.id);
  const grossAmount=normalizeNumber(x.grossAmount??x.amount);
  const returnAmount=Math.max(0,normalizeNumber(x.returnAmount||0));
  const sale={
    id:editingId||crypto.randomUUID(),startDate,endDate,channel,
    grossAmount,returnAmount,amount:Math.max(0,grossAmount-returnAmount),
    orderCount:Math.max(0,Math.round(normalizeNumber(x.orderCount))),
    note:String(x.note||''),source:'manual',updatedAt:new Date().toISOString()
  };
  const idx=s.sales.findIndex(v=>v.id===sale.id);
  if(idx>=0)s.sales[idx]=sale;else s.sales.unshift(sale);
  audit(s,idx>=0?'Ciro kaydı güncellendi':'Ciro kaydı eklendi',channel,{startDate,endDate,amount:sale.amount});
  writeStore(s);res.json({ok:true,sale,replaced:overlap?.id||null});
});
app.delete('/web-api/admin/sale/:id',requireAdmin,(req,res)=>{
  const s=readStore(),sale=s.sales.find(x=>x.id===req.params.id);
  if(!sale)return res.status(404).json({error:'Ciro kaydı bulunamadı'});
  if(sale.source==='automatic'||sale.channel==='atakhome')return res.status(400).json({error:'AtakHome otomatik cirosu silinemez'});
  s.sales=s.sales.filter(x=>x.id!==sale.id);audit(s,'Ciro kaydı silindi',sale.channel,{amount:sale.amount});writeStore(s);res.json({ok:true});
});

app.post('/web-api/admin/category',requireAdmin,(req,res)=>{ const s=readStore(),x=req.body||{}; if(!x.name)return res.status(400).json({error:'Kategori adı zorunlu'}); let c=s.categories.find(v=>v.id===x.id); if(c)Object.assign(c,{name:String(x.name),active:Boolean(x.active),sort:Number(x.sort||0),description:String(x.description||'')}); else {c={id:slug(x.name)||crypto.randomUUID(),name:String(x.name),active:x.active!==false,sort:Number(x.sort||s.categories.length),description:String(x.description||'')}; if(s.categories.some(v=>v.id===c.id))c.id=`${c.id}-${Date.now()}`;s.categories.push(c);} audit(s,'Kategori kaydedildi',c.name); writeStore(s); res.json({ok:true,category:c}); });
app.delete('/web-api/admin/category/:id',requireAdmin,(req,res)=>{ const s=readStore(),c=s.categories.find(x=>x.id===req.params.id); if(!c)return res.status(404).json({error:'Kategori bulunamadı'}); if(s.products.some(p=>p.category===c.id))return res.status(409).json({error:'Bu kategoride ürün var; önce ürünleri başka kategoriye taşıyın'}); s.categories=s.categories.filter(x=>x.id!==c.id); audit(s,'Kategori silindi',c.name); writeStore(s);res.json({ok:true}); });

app.post('/web-api/admin/campaign',requireAdmin,(req,res)=>{ const s=readStore(),x=req.body||{}; if(!x.title)return res.status(400).json({error:'Kampanya adı zorunlu'}); let c=s.campaigns.find(v=>v.id===x.id); const data={title:String(x.title),subtitle:String(x.subtitle||''),label:String(x.label||'FIRSAT'),startDate:String(x.startDate||''),endDate:String(x.endDate||''),active:Boolean(x.active),homepage:Boolean(x.homepage),sort:Number(x.sort||0),productIds:Array.isArray(x.productIds)?x.productIds:[]}; if(c)Object.assign(c,data);else {c={id:crypto.randomUUID(),...data};s.campaigns.push(c);} audit(s,'Kampanya kaydedildi',c.title); writeStore(s);res.json({ok:true,campaign:c}); });
app.delete('/web-api/admin/campaign/:id',requireAdmin,(req,res)=>{ const s=readStore(),c=s.campaigns.find(x=>x.id===req.params.id); if(!c)return res.status(404).json({error:'Kampanya bulunamadı'}); s.campaigns=s.campaigns.filter(x=>x.id!==c.id); for(const p of s.products)if(p.campaignId===c.id)p.campaignId='';audit(s,'Kampanya silindi',c.title);writeStore(s);res.json({ok:true}); });


app.post('/web-api/admin/banner/upload',requireAdmin,upload.single('file'),(req,res)=>{
  if(!req.file)return res.status(400).json({error:'Görsel dosyası seçilmedi'});
  const allowed=new Set(['image/jpeg','image/png','image/webp']);
  if(!allowed.has(req.file.mimetype))return res.status(400).json({error:'Yalnızca JPG, PNG veya WEBP yükleyebilirsiniz'});
  const type=String(req.body?.type||'desktop')==='mobile'?'mobile':'desktop';
  const ext=req.file.mimetype==='image/png'?'.png':req.file.mimetype==='image/webp'?'.webp':'.jpg';
  const uploadDir=path.join(ROOT,'public','uploads','banners');
  fs.mkdirSync(uploadDir,{recursive:true});
  const filename=`banner-${type}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
  fs.writeFileSync(path.join(uploadDir,filename),req.file.buffer);
  res.json({ok:true,url:`/uploads/banners/${filename}`,type});
});

app.post('/web-api/admin/banner',requireAdmin,(req,res)=>{ const s=readStore(),x=req.body||{}; if(!x.headline)return res.status(400).json({error:'Banner başlığı zorunlu'}); let b=s.banners.find(v=>v.id===x.id); const data={headline:String(x.headline),subheadline:String(x.subheadline||''),ctaText:String(x.ctaText||'İncele'),ctaUrl:String(x.ctaUrl||'#products'),desktopImage:String(x.desktopImage||''),mobileImage:String(x.mobileImage||''),active:Boolean(x.active),sort:Number(x.sort||0)}; if(b)Object.assign(b,data);else {b={id:crypto.randomUUID(),...data};s.banners.push(b);} audit(s,'Banner kaydedildi',b.headline);writeStore(s);res.json({ok:true,banner:b}); });
app.delete('/web-api/admin/banner/:id',requireAdmin,(req,res)=>{ const s=readStore(),b=s.banners.find(x=>x.id===req.params.id);if(!b)return res.status(404).json({error:'Banner bulunamadı'});s.banners=s.banners.filter(x=>x.id!==b.id);audit(s,'Banner silindi',b.headline);writeStore(s);res.json({ok:true}); });

app.get('/web-api/admin/beko-sync/status',requireAdmin,(req,res)=>{const s=readStore();res.json(s.syncState||{running:false});});
app.post('/web-api/admin/beko-sync/start',requireAdmin,async(req,res)=>{const s=readStore();if(s.syncState?.running)return res.status(409).json({error:'Senkronizasyon zaten çalışıyor'});res.status(202).json({ok:true,message:'Beko senkronizasyonu başlatıldı'});setImmediate(async()=>{try{await runBekoSync({maxProducts:req.body?.maxProducts||1200,log:m=>console.log('[BEKO SYNC]',m)});}catch(e){console.error('[BEKO SYNC ERROR]',e);}});});

app.post('/web-api/admin/import-csv',requireAdmin,upload.single('file'),(req,res)=>{if(!req.file)return res.status(400).json({error:'CSV dosyası seçilmedi'});let rows;try{rows=parse(req.file.buffer.toString('utf8'),{columns:true,skip_empty_lines:true,bom:true,trim:true});}catch(e){return res.status(400).json({error:`CSV okunamadı: ${e.message}`});}const s=readStore();let added=0,updated=0,skipped=0;for(const r of rows){const brand=String(r.brand||r.marka||r['Marka']||'Beko').trim(),cat=String(r.category||r.kategori||r['Kategori']||'');if(!(brand.toLowerCase()==='beko'||(brand.toLowerCase()==='grundig'&&/kişisel|kisisel/i.test(cat)))){skipped++;continue;}const code=String(r.code||r.urun_kodu||r['Ürün Kodu']||'').trim(),name=String(r.name||r.urun_adi||r['Ürün Adı']||'').trim();if(!code||!name){skipped++;continue;}const i=s.products.findIndex(p=>p.code.toLowerCase()===code.toLowerCase());const p=sanitizeProduct({...r,code,name},i>=0?s.products[i]:{});if(i>=0){s.products[i]=p;updated++;}else{s.products.push(p);added++;}}s.syncLogs.unshift({id:crypto.randomUUID(),date:new Date().toISOString(),source:'csv',added,updated,skipped});audit(s,'CSV ürün aktarımı','Ürünler',{added,updated,skipped});writeStore(s);res.json({ok:true,added,updated,skipped});});
app.get('/web-api/admin/export-csv',requireAdmin,(req,res)=>{const s=readStore(),h=['code','barcode','brand','name','category','vatRate','purchasePrice','listPrice','cashPrice','cardPrice','minimumSalePrice','bekoPrice','oldPrice','salePrice','priceMode','priceValue','stock','active','featured','tags','image','description','sourceUrl'];const esc=v=>`"${String(Array.isArray(v)?v.join('|'):(v??'')).replace(/"/g,'""')}"`;const lines=[h.join(',')].concat(s.products.map(p=>h.map(k=>esc(p[k])).join(',')));res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition','attachment; filename="atakhome-products.csv"');res.send('\ufeff'+lines.join('\n'));});

function isPublicShopHostEarly(req){
  const h=String(req.headers['x-forwarded-host']||req.headers.host||'').split(',')[0].trim().toLowerCase().replace(/:\d+$/,'');
  return h==='atakhome.com.tr'||h==='www.atakhome.com.tr';
}
app.get('/web-admin',(req,res)=>{
  if(isPublicShopHostEarly(req))return res.redirect(302,'https://atakhome.com.tr/');
  res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, max-age=0');
  res.sendFile(path.join(ROOT,'public','admin.html'));
});
app.get('/web-admin/*',(req,res)=>{
  if(isPublicShopHostEarly(req))return res.redirect(302,'https://atakhome.com.tr/');
  res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, max-age=0');
  res.sendFile(path.join(ROOT,'public','admin.html'));
});
app.get('/e-fatura',(req,res)=>{res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, max-age=0');res.sendFile(path.join(ROOT,'public','fatura.html'))});
app.get('/e-fatura/*',(req,res)=>{res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, max-age=0');res.sendFile(path.join(ROOT,'public','fatura.html'))});
app.get('/web-admin-v5',(req,res)=>res.redirect('/web-admin'));
// Tasarım örnekleri (sahte veri, sadece görsel önizleme)
app.get('/panel-ornek',(req,res)=>{res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, max-age=0');res.sendFile(path.join(ROOT,'public','panel-v2.html'))});
app.get('/panel-ornek-2',(req,res)=>{res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, max-age=0');res.sendFile(path.join(ROOT,'public','panel-v3.html'))});
app.get('/web-admin-legacy',(req,res)=>res.sendFile(path.join(ROOT,'public','admin-v5.html')));
function requestHost(req){
  return String(req.headers['x-forwarded-host']||req.headers.host||'').split(',')[0].trim().toLowerCase().replace(/:\d+$/,'');
}
function requestQuery(req){
  const raw=String(req.originalUrl||req.url||'');
  const i=raw.indexOf('?');
  return i>=0?raw.slice(i):'';
}
function redirectToPanel(res, pathname, req){
  return res.redirect(302,'https://panel.atakhome.com.tr'+pathname+requestQuery(req));
}
function isPublicShopHost(req){
  const h=requestHost(req);
  return h==='atakhome.com.tr'||h==='www.atakhome.com.tr';
}
function sendPublicShopHold(res){
  const vitrin=path.join(ROOT,'public','vitrin','index.html');
  if(fs.existsSync(vitrin)){
    res.status(200).set('Cache-Control','no-store').sendFile(vitrin);
    return;
  }
  res.status(200).type('html').set('Cache-Control','no-store').send(`<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Atak Home</title></head><body style="font-family:sans-serif;max-width:640px;margin:12vh auto;padding:24px"><h1>Atak Home</h1><p>Bu adres vitrin sitesidir. Personel girişi burada açılmaz.</p></body></html>`);
}
app.get('/sifre-sifirla',(req,res)=>{
  if(isPublicShopHost(req))return redirectToPanel(res,'/sifre-sifirla',req);
  res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, max-age=0');
  res.sendFile(path.join(ROOT,'public','sifre-sifirla.html'));
});
app.get('/personel',(req,res)=>{
  if(isPublicShopHost(req))return redirectToPanel(res,'/personel',req);
  res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, max-age=0');
  res.sendFile(path.join(ROOT,'public','personel.html'));
});
app.get('/personel/*',(req,res)=>{
  if(isPublicShopHost(req))return redirectToPanel(res,'/personel',req);
  res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, max-age=0');
  res.sendFile(path.join(ROOT,'public','personel.html'));
});
app.get('/',(req,res)=>{
  if(isPublicShopHost(req))return sendPublicShopHold(res);
  res.redirect('/personel');
});
app.get(['/styles.css','/app.js','/atak-header-logo.svg','/beko-logo.svg','/istikbal-logo.svg'],(req,res,next)=>{
  if(!isPublicShopHost(req))return next();
  const name=path.basename(req.path);
  const files=[path.join(ROOT,'public','vitrin',name),path.join(ROOT,'public','assets',name)];
  for(const f of files){ if(fs.existsSync(f)) return res.sendFile(f); }
  next();
});
app.get('/img/:file',(req,res,next)=>{
  if(!isPublicShopHost(req))return next();
  const name=path.basename(req.params.file||'');
  const f=path.join(ROOT,'public','vitrin','img',name);
  if(fs.existsSync(f)) return res.sendFile(f);
  next();
});
app.get('/assets/*',(req,res)=>res.status(404).type('text').send('Not found'));
app.get('/web-admin-assets/*',(req,res)=>res.status(404).type('text').send('Not found'));
app.get('/web-api/*',(req,res)=>res.status(404).json({error:'Bulunamadı'}));
app.get('/foundation-api/*',(req,res)=>res.status(404).json({error:'Bulunamadı'}));
app.get('*',(req,res)=>{
  if(isPublicShopHost(req))return sendPublicShopHold(res);
  res.redirect('/personel');
});
app.use((err,req,res,next)=>{console.error(err);res.status(500).json({error:'Sunucu hatası'});});
recoverIfLiveIsTiny();
recoverStoreFile();
ensureStore(readStore()); writeStore(readStore());
app.listen(PORT,'127.0.0.1',()=>{
  console.log(`Atak Home ERP V2 http://127.0.0.1:${PORT}`);
  console.log(`[SECURITY] ownerOnly=${ownerOnlyEnabled()} owners=${ownerUsernames().join(',')} ipLock=${allowedIps().length?allowedIps().join(','):'off'} mfa=${mfaEnabled()} trustH=${Math.round(mfaTrustMs()/3600000)}`);
  try{autoBackup.start()}catch(e){console.error('[backup] start',e.message||e)}
});
