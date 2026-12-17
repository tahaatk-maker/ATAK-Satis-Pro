#!/usr/bin/env bash
# atakhome.com.tr: YENI VITRIN SITESINI KUR + MARKA KATALOGUNU DOLDUR
# Tek satir:
#   curl -fsSL "https://raw.githubusercontent.com/tahaatk-maker/ATAK-Satis-Pro/cursor/istikbal-katalog-vitrin-c5c2/atak_finans_server_json/atak%20g%C3%BCncelll/public/assets/vps-site-kur.sh" | bash
set -u

BR="cursor/istikbal-katalog-vitrin-c5c2"
STAMP=$(date +%Y%m%d-%H%M)
YEDEK_DIR=/root/atak-yedek
TMP=/tmp/atak-site-$STAMP
MARKER_NEW="Evinizi kurmanin"   # yeni index.html icinde aranacak (ascii'ye cevrilmis kontrol asagida)

line(){ printf '\n========== %s ==========\n' "$1"; }
die(){ echo "HATA: $*"; exit 1; }

line "1/5 SITE KLASORUNU BUL"
ROOTS=""
if command -v nginx >/dev/null 2>&1; then
  ROOTS=$(nginx -T 2>/dev/null | awk '
    /server[[:space:]]*\{/ {blk=""; inblk=1}
    inblk {blk=blk" "$0}
    /\}/ {
      if (inblk && blk ~ /atakhome\.com\.tr/ && blk !~ /panel\.atakhome/) {
        n=split(blk,parts,"root");
        if (n>1) { split(parts[2],r,";"); gsub(/^[[:space:]]+|[[:space:]]+$/,"",r[1]); print r[1] }
      }
      inblk=0; blk=""
    }' | sort -u)
fi
GREP_OPTS="-rls --include=index.html --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=atak-yedek --exclude-dir=.cache"
CAND=$(timeout 45 grep $GREP_OPTS "kanepe ara" /var/www /usr/share/nginx 2>/dev/null | head -5)
[ -n "$CAND" ] || CAND=$(timeout 90 grep $GREP_OPTS "kanepe ara" /srv /root /home 2>/dev/null | head -5)
echo "nginx root adaylari: ${ROOTS:-yok}"
echo "eski index.html bulunan yerler:"; echo "${CAND:-yok}" | sed 's/^/  /'

SITE=""
for r in $ROOTS; do [ -d "$r" ] && [ -f "$r/index.html" ] && SITE="$r" && break; done
if [ -z "$SITE" ]; then
  for f in $CAND; do d=$(dirname "$f"); case "$d" in *atak*|*www*|*nginx*) SITE="$d"; break;; esac; done
fi
[ -n "$SITE" ] || die "site klasoru bulunamadi. 'nginx -T | grep -A5 atakhome.com.tr' cikisini gonderin."
echo "SITE=$SITE"

line "2/5 YEDEK"
mkdir -p "$YEDEK_DIR"
tar -czf "$YEDEK_DIR/site-eski-$STAMP.tar.gz" -C "$SITE" . 2>/dev/null \
  && echo "yedek: $YEDEK_DIR/site-eski-$STAMP.tar.gz ($(du -h "$YEDEK_DIR/site-eski-$STAMP.tar.gz" | cut -f1))" \
  || echo "UYARI: yedek alinamadi"

line "3/5 YENI SITEYI INDIR"
rm -rf "$TMP"; mkdir -p "$TMP"
curl -4 -fL --connect-timeout 20 --max-time 180 \
  "https://codeload.github.com/tahaatk-maker/ATAK-Satis-Pro/tar.gz/refs/heads/${BR}" \
  -o "$TMP/src.tgz" || die "github indirilemedi"
tar -xzf "$TMP/src.tgz" -C "$TMP" || die "tar acilamadi"
NEW=$(find "$TMP" -maxdepth 3 -type d -name atakhome-site | head -1)
[ -n "$NEW" ] && [ -f "$NEW/index.html" ] || die "atakhome-site klasoru pakette yok"
echo "kaynak: $NEW"
grep -q "Evinizi kurman" "$NEW/index.html" || die "kaynak index.html beklenen icerikte degil"

line "4/5 KUR"
[ -f "$SITE/index.html" ] && cp -f "$SITE/index.html" "$SITE/index-eski-$STAMP.html" && echo "eski anasayfa: index-eski-$STAMP.html"
mkdir -p "$SITE/img"
if command -v rsync >/dev/null 2>&1; then
  rsync -a "$NEW"/ "$SITE"/ || die "rsync basarisiz"
else
  cp -rf "$NEW"/. "$SITE"/ || die "kopyalama basarisiz"
fi
chown -R www-data:www-data "$SITE" 2>/dev/null || true
for f in index.html site.css site.js katalog.css katalog.js urunler.html img/hero.jpg; do
  [ -f "$SITE/$f" ] && echo "  OK   $f" || echo "  EKSIK $f"
done

line "5/5 MARKA KATALOGU"
if [ "${ATAK_SKIP_CATALOG:-0}" = "1" ]; then
  echo "atlandi (katalog adimi ayrica calisacak)"
  APP="-"
else
APP=""
if command -v pm2 >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
  PM_CWD=$(pm2 jlist 2>/dev/null | python3 -c '
import sys,json
try:
  d=json.load(sys.stdin); p=next((x for x in d if x.get("name")=="atak"),None)
  print(((p or {}).get("pm2_env") or {}).get("pm_cwd","") if p else "")
except Exception: print("")
' 2>/dev/null)
  [ -n "${PM_CWD:-}" ] && [ -f "$PM_CWD/tools/katalog-senkron.js" ] && APP="$PM_CWD"
fi
[ -n "$APP" ] || for d in /root/atakhome-platform /root/atak-v10 /root/atak-finans; do
  [ -f "$d/tools/katalog-senkron.js" ] && APP="$d" && break
done
if [ -z "$APP" ]; then
  echo "UYARI: panelde tools/katalog-senkron.js yok; once panel deploy edilmeli."
else
  echo "APP=$APP"
  cd "$APP" || die "app klasorune girilemedi"
  node tools/katalog-senkron.js istikbal --liste --limit=99999 2>&1 | tail -10
  LINE="30 4 * * * cd $APP && /usr/bin/node tools/katalog-senkron.js istikbal --limit=300 --delay=30000 --sira >> $APP/data/catalog/cron.log 2>&1"
  crontab -l 2>/dev/null | grep -v 'katalog-senkron.js' > /tmp/atak-cron.txt || true
  cp /tmp/atak-cron.txt /tmp/atak-cron-new.txt 2>/dev/null || : > /tmp/atak-cron-new.txt
  echo "$LINE" >> /tmp/atak-cron-new.txt
  crontab /tmp/atak-cron-new.txt && echo "gunluk cron 04:30 kuruldu"
fi
fi

line "DOGRULAMA"
grep -q "Evinizi kurman" "$SITE/index.html" && echo "DISK: yeni index.html yerinde" || echo "DISK: index.html hala eski!"
H=$(curl -s --max-time 20 -H 'Host: atakhome.com.tr' http://127.0.0.1/ 2>/dev/null)
[ -n "$H" ] || H=$(curl -s --max-time 25 "https://atakhome.com.tr/?t=$STAMP" 2>/dev/null)
if echo "$H" | grep -q "Evinizi kurman"; then
  echo "WEB: YENI SURUM YAYINDA"
else
  echo "WEB: hala eski icerik donuyor -> nginx baska bir root kullaniyor olabilir."
  echo "     Su cikisi gonderin: nginx -T | grep -B5 -A15 'atakhome.com.tr'"
fi
CT=$(curl -s -o /dev/null -w '%{content_type}' --max-time 20 -H 'Host: atakhome.com.tr' http://127.0.0.1/site.css 2>/dev/null)
[ -n "$CT" ] || CT=$(curl -s -o /dev/null -w '%{content_type}' --max-time 25 "https://atakhome.com.tr/site.css?t=$STAMP" 2>/dev/null)
echo "site.css content-type: ${CT:-?} (text/css olmali)"
echo -n "katalog ozeti: "; curl -s --max-time 20 http://127.0.0.1:3100/web-api/public/catalog/summary 2>/dev/null | head -c 220; echo

line "BITTI"
echo "Geri alma:  tar -xzf $YEDEK_DIR/site-eski-$STAMP.tar.gz -C $SITE"
echo "Siteyi ac:  https://atakhome.com.tr/   ·   urunler: https://atakhome.com.tr/urunler.html"
