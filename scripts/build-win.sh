#!/bin/sh
# Build Windows (x64): release/win-unpacked/ e release/Lastra-<versione>-win.zip.
# Lo zip esce solo se gli avvisi di terzi corrispondono al bundle e il suo contenuto supera il controllo
# (LASTRA_PAROLE=<file> aggiunge la ricerca dei dati personali, vedi controlla-zip.mjs).
set -e
cd "$(dirname "$0")/.."
ZIP="release/Lastra-$(node -p "require('./package.json').version")-win.zip"
rm -f "$ZIP"
npm run typecheck
npm run build
node scripts/avvisi-terzi.mjs --verifica
env -u ELECTRON_RUN_AS_NODE npx electron-builder --win --x64
if ! node scripts/controlla-zip.mjs "$ZIP"; then
  mv "$ZIP" "$ZIP.non-valido"
  echo "Controllo non superato: lo zip è $ZIP.non-valido" >&2
  exit 1
fi
node scripts/confronta-nomi-zip.mjs "$ZIP"
echo "Creato $ZIP"
