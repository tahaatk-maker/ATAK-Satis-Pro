/* Panel evrensel arama: komut eşlemesi */
const fs=require('fs');
const path=require('path');
const src=fs.readFileSync(path.join(__dirname,'../public/assets/admin-boost.js'),'utf8');
function assert(c,m){if(!c)throw new Error(m)}

assert(src.includes("ATAK_ADMIN_BOOST=fix-v283"),'boost sürümü');
assert(src.includes("customers/search"),'müşteri araması');
assert(src.includes("sales-tracking"),'satış araması');
assert(src.includes("Ctrl+K")||src.includes("ctrlKey"),'klavye kısayolu');
assert(src.includes("salesCenter"),'satış merkezi kısayolu');
assert(src.includes("customersPage"),'müşteriler kısayolu');
assert(src.includes("moneyCenter"),'para & maaş kısayolu');
assert(!/goTab\('products'\).*globalSearch/.test(src.replace(/\n/g,' ')),'ürün sekmesine kör atlama yok');

console.log('OK admin-boost-search tests passed');
