#!/bin/bash
# Bu dalda tam rsync YASAK: canlı server.js v282, git server.js eski kalabilir.
# Panel ön yüzü için güvenli betiğe yönlendir.
set -euo pipefail
echo "UYARI: tam deploy kapalı (store.json / server.js korunur)."
echo "Panel arama paketi yükleniyor…"
DIR=$(cd "$(dirname "$0")" && pwd)
exec bash "$DIR/vps-panel-boost.sh"
