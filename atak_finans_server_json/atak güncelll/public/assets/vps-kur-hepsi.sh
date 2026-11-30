#!/usr/bin/env bash
# TEK KOMUT: yedek -> deploy (fix-v282) -> marka katalogu kurulumu
# Kullanim (VPS'te tek satir):
#   curl -fsSL "https://raw.githubusercontent.com/tahaatk-maker/ATAK-Satis-Pro/cursor/istikbal-katalog-vitrin-c5c2/atak_finans_server_json/atak%20g%C3%BCncelll/public/assets/vps-kur-hepsi.sh" | bash
set -u

BR="cursor/istikbal-katalog-vitrin-c5c2"
BASE="https://raw.githubusercontent.com/tahaatk-maker/ATAK-Satis-Pro/${BR}/atak_finans_server_json/atak%20g%C3%BCncelll/public/assets"

line(){ printf '\n========== %s ==========\n' "$1"; }

line "1/3 YEDEK"
if curl -fsSL "$BASE/vps-yedek.sh" | bash; then
  echo "yedek tamam"
else
  echo "UYARI: yedek adimi hata verdi, yine de devam ediliyor"
fi

line "2/3 DEPLOY"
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
  *fix-v282*) echo "OK: canli surum fix-v282" ;;
  *) echo "UYARI: /health fix-v282 dondurmedi. Katalog kurulumu yine de denenecek." ;;
esac

line "3/3 MARKA KATALOGU"
curl -fsSL "$BASE/vps-katalog-kur.sh" | bash

line "BITTI"
echo "Ozet: curl -s http://127.0.0.1:3100/web-api/public/catalog/summary"
