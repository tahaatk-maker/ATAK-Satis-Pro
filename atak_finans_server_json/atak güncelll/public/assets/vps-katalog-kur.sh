#!/usr/bin/env bash
# Marka kataloğu (İstikbal / Beko) — erişim testi, ilk senkron ve günlük cron kurulumu.
# Kullanım (VPS'te):
#   bash <(curl -fsSL https://raw.githubusercontent.com/tahaatk-maker/ATAK-Satis-Pro/cursor/istikbal-katalog-vitrin-c5c2/atak_finans_server_json/atak%20g%C3%BCncelll/public/assets/vps-katalog-kur.sh)
set -u

APP=""
# Once pm2'deki "atak" surecinin klasorune bak, sonra bilinen yollari tara
if command -v pm2 >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
  PM_CWD=$(pm2 jlist 2>/dev/null | python3 -c '
import sys,json
try:
  d=json.load(sys.stdin)
  p=next((x for x in d if x.get("name")=="atak"),None)
  print((p or {}).get("pm2_env",{}).get("pm_cwd","") if p else "")
except Exception:
  print("")
' 2>/dev/null)
  [ -n "${PM_CWD:-}" ] && [ -f "$PM_CWD/tools/katalog-senkron.js" ] && APP="$PM_CWD"
fi
if [ -z "$APP" ]; then
  for d in /root/atak-v10 /root/atakhome-platform /root/atak-finans; do
    [ -f "$d/tools/katalog-senkron.js" ] && APP="$d" && break
  done
fi
if [ -z "$APP" ]; then
  echo "HATA: tools/katalog-senkron.js bulunamadi. Once guncel surumu deploy edin."
  exit 1
fi
cd "$APP" || exit 1
echo "== Uygulama: $APP"

ua='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
probe() {
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 25 -A "$ua" -H 'Accept-Language: tr-TR,tr;q=0.9' "$1")
  printf '%-52s HTTP %s\n' "$1" "$code"
  [ "$code" = "200" ]
}

echo
echo "== Erisim testi (sunucu IP'siyle)"
IST_OK=0; BEKO_OK=0
probe "https://www.istikbal.com.tr/sitemap.xml" && IST_OK=1
probe "https://www.istikbal.com.tr/urun/sleepist-yatak-90x190" && IST_OK=$((IST_OK+1))
probe "https://www.beko.com.tr/sitemap.xml" && BEKO_OK=1

echo
if [ "$IST_OK" -ge 2 ]; then
  echo "İstikbal: urun sayfalari da aciliyor -> fiyat ve gercek urun adi cekilebilir."
  IST_DETAIL="--delay=30000"
elif [ "$IST_OK" -ge 1 ]; then
  echo "İstikbal: sitemap aciliyor ama urun sayfasi engellendi -> sadece ad + fotograf cekilir, fiyat bos kalir."
  IST_DETAIL="--liste"
else
  echo "İstikbal: erisim yok."
  IST_DETAIL=""
fi
if [ "$BEKO_OK" = "1" ]; then
  echo "Beko: sitemap aciliyor."
else
  echo "Beko: bot korumasi (Akamai) sunucu IP'sini engelliyor. Beko icin yetkili satici XML/Excel listesi gerekir."
fi

echo
echo "== Ilk senkron (İstikbal, hizli liste modu)"
node tools/katalog-senkron.js istikbal --liste --limit=99999 2>&1 | tail -12

if [ "$IST_DETAIL" = "--delay=30000" ]; then
  echo
  echo "== Fiyat denemesi (20 urun, robots.txt Crawl-delay=30 uyumlu)"
  node tools/katalog-senkron.js istikbal --limit=20 --delay=30000 2>&1 | tail -8
fi

echo
echo "== Gunluk cron kurulumu (her gun 04:30, sirayla 300 urun)"
LINE="30 4 * * * cd $APP && /usr/bin/node tools/katalog-senkron.js istikbal --limit=300 --delay=30000 --sira >> $APP/data/catalog/cron.log 2>&1"
crontab -l 2>/dev/null | grep -v 'katalog-senkron.js' > /tmp/atak-cron.txt
cat /tmp/atak-cron.txt > /tmp/atak-cron-new.txt
echo "$LINE" >> /tmp/atak-cron-new.txt
crontab /tmp/atak-cron-new.txt && echo "cron eklendi:" && crontab -l | grep katalog-senkron.js

echo
echo "== Durum"
node -e "
const cs=require('$APP/lib/catalog-sync');
for(const s of cs.catalogSummary())console.log(\` \${s.label}: \${s.count} urun · \${s.withImage} fotografli · \${s.withPrice} fiyatli · guncelleme \${s.updatedAt||'-'}\`);
" 2>/dev/null || echo "(ozet alinamadi)"

echo
echo "Katalogu kapatmak icin:  crontab -l | grep -v katalog-senkron.js | crontab -"
echo "Vitrin ucu:              curl -s http://127.0.0.1:3100/web-api/public/catalog/summary"
