#!/bin/bash
# Panel hızlı geliştirme: SADECE ön yüz. server.js kodu ve store.json dokunulmaz.
set -euo pipefail
OUT=/tmp/atak-ok.txt
: > "$OUT"
log(){ echo "$*" | tee -a "$OUT"; }
die(){ log "FAIL: $*"; exit 1; }

log "=== ATAK PANEL BOOST (frontend only) ==="
BRANCH="cursor/panel-hizli-gelistirme-bd99"
EXPECT_B="fix-v283"
APP="${APP_DIR:-/root/atak-v10}"
[ -d /root/atakhome-platform ] && [ ! -f "$APP/server.js" ] && APP=/root/atakhome-platform
log "APP=$APP"

log "1) indir"
rm -rf /tmp/atak-deploy-src /tmp/atak-src.tgz
mkdir -p /tmp/atak-deploy-src
curl -fL "https://codeload.github.com/tahaatk-maker/ATAK-Satis-Pro/tar.gz/refs/heads/${BRANCH}" -o /tmp/atak-src.tgz || die "github indirilemedi"
tar -xzf /tmp/atak-src.tgz -C /tmp/atak-deploy-src || die "tar acilamadi"
SRC=$(find /tmp/atak-deploy-src -type d -name 'atak güncelll' | head -1)
[ -n "$SRC" ] || die "kaynak klasor yok"
[ -f "$SRC/public/assets/admin-boost.js" ] || die "admin-boost.js yok"
grep -q "ATAK_ADMIN_BUILD=$EXPECT_B" "$SRC/public/assets/admin.js" || die "kaynak admin build yanlis"
grep -q "ATAK_ADMIN_BOOST=$EXPECT_B" "$SRC/public/assets/admin-boost.js" || die "kaynak boost yanlis"
log "   kaynak OK"

copy_one(){
  local rel="$1"
  local from="$SRC/public/$rel"
  [ -f "$from" ] || die "eksik: $rel"
  for D in "$APP" /root/atak-v10 /root/atakhome-platform; do
    [ -d "$D/public" ] || continue
    mkdir -p "$D/public/$(dirname "$rel")"
    cp -f "$from" "$D/public/$rel"
    log "   $rel -> $D"
  done
}

log "2) yedek (html/js)"
TS=$(date +%Y%m%d-%H%M%S)
mkdir -p /root/atak-yedek
if [ -f "$APP/public/admin.html" ]; then
  tar -czf "/root/atak-yedek/panel-htmljs-$TS.tgz" -C "$APP/public" admin.html assets/admin.js assets/admin.css 2>/dev/null || true
  log "   yedek /root/atak-yedek/panel-htmljs-$TS.tgz"
fi

log "3) kopyala (server.js / data YOK)"
copy_one admin.html
copy_one personel.html
copy_one assets/admin.js
copy_one assets/admin.css
copy_one assets/admin-cockpit.css
copy_one assets/admin-calm.css
copy_one assets/admin-boost.js
copy_one assets/admin-boost.css
copy_one assets/sip-call.js
copy_one assets/sip-call.css
copy_one assets/customer-sales.js
copy_one assets/personel.js
copy_one assets/personel.css
copy_one assets/personel-shell.css

log "4) server.js sürüm damgası (iş mantığı kopyalanmaz)"
stamp(){
  node -e '
const fs=require("fs");
const p=process.argv[1];
let t=fs.readFileSync(p,"utf8");
t=t.replace(/version:'\''6\.3\.[0-9]+[^'\'']*'\''/, "version:'\''6.3.283-panel-arama'\''");
t=t.replace(/build:'\''fix-v[0-9]+'\''/, "build:'\''fix-v283'\''");
fs.writeFileSync(p,t);
console.log("stamp", p);
' "$1"
}
for SJ in "$APP/server.js" /root/atak-v10/server.js /root/atakhome-platform/server.js; do
  [ -f "$SJ" ] || continue
  cp -a "$SJ" "$SJ.bak-panel-$TS"
  stamp "$SJ"
done

log "5) pm2 reload (kill yok)"
if command -v pm2 >/dev/null 2>&1; then
  pm2 reload atak --update-env || pm2 restart atak --update-env || true
  sleep 3
fi

log "6) kontrol"
grep -q "ATAK_ADMIN_BUILD=$EXPECT_B" "$APP/public/assets/admin.js" || die "disk admin build yanlis"
grep -q "admin-boost.js" "$APP/public/admin.html" || die "html boost yok"
H1=$(curl -sS -m 8 http://127.0.0.1:3100/health || true)
log "LOCAL=$H1"
log "=== BASARILI panel $EXPECT_B (store.json dokunulmadi) ==="
echo OK > /tmp/atak-deploy-OK
log "Log: $OUT"
