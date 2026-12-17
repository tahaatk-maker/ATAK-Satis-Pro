#!/usr/bin/env bash
# TEK KOMUT: yedek -> panel deploy (fix-v283) -> vitrin sitesi kurulumu -> marka katalogu
# Kullanim (VPS'te tek satir):
#   curl -fsSL "https://raw.githubusercontent.com/tahaatk-maker/ATAK-Satis-Pro/cursor/istikbal-katalog-vitrin-c5c2/atak_finans_server_json/atak%20g%C3%BCncelll/public/assets/vps-kur-hepsi.sh" | bash
set -u

BR="cursor/istikbal-katalog-vitrin-c5c2"
BASE="https://raw.githubusercontent.com/tahaatk-maker/ATAK-Satis-Pro/${BR}/atak_finans_server_json/atak%20g%C3%BCncelll/public/assets"

line(){ printf '\n========== %s ==========\n' "$1"; }

line "1/4 YEDEK"
if curl -fsSL "$BASE/vps-yedek.sh" | bash; then
  echo "yedek tamam"
else
  echo "UYARI: yedek adimi hata verdi, yine de devam ediliyor"
fi

line "2/4 PANEL DEPLOY"
if curl -fsSL "$BASE/vps-deploy-asist.sh" | bash; then
  echo "deploy adimi bitti"
else
  echo "HATA: deploy basarisiz. Katalog kurulumu atlandi."
  echo "Detay: /tmp/atak-asist-deploy.txt"
  exit 1
fi

line "SURUM KONTROL"
H=$(curl -fsS --max-time 20 http://127.0.0.1:3100/health 2>/dev/null || curl -fsS --max-time 20 https://panel.atakhome.com.tr/health 2>/dev/null || echo "")
echo "$H" | head -c 200; echo
case "$H" in
  *fix-v283*) echo "OK: canli surum fix-v283" ;;
  *) echo "UYARI: /health fix-v283 dondurmedi. Katalog kurulumu yine de denenecek." ;;
esac

line "3/4 VITRIN SITESI (atakhome.com.tr)"
# Site betigi kataloğu da doldurur; burada iki kez calismasin diye atlatiliyor.
if ATAK_SKIP_CATALOG=1 bash <(curl -fsSL "$BASE/vps-site-kur.sh"); then
  echo "site kurulumu bitti"
else
  echo "UYARI: site kurulumu hata verdi — yukaridaki 1/5 adimina bakin"
fi

line "4/4 MARKA KATALOGU"
curl -fsSL "$BASE/vps-katalog-kur.sh" | bash

line "BITTI"
echo "Panel : https://panel.atakhome.com.tr/web-admin  (Ctrl+Shift+R)"
echo "Site  : https://atakhome.com.tr/   ·   urunler: https://atakhome.com.tr/urunler.html"
echo "Ozet  : curl -s http://127.0.0.1:3100/web-api/public/catalog/summary"
