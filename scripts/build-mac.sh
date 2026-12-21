#!/bin/sh
# Build macOS (Apple Silicon): release/Lastra-<versione>-mac-arm64.dmg, firmato con il Developer ID
# e notarizzato da Apple (fino alle prime prove della 1.4.0 era uno zip).
#   --senza-notarizzazione  firma ma non invia ad Apple (build locali: nessuna attesa, nessuna rete)
#   --ad-hoc                per chi compila senza un certificato Apple: firma locale, niente invio;
#                           l'app vale solo sul Mac che l'ha costruita. Mai per un dmg da distribuire
#   --installa              sostituisce anche /Applications/Lastra.app (chiudere prima l'app)
#
# Perché si passa da una cartella di appoggio: la cartella del progetto può stare in una cartella
# sincronizzata come iCloud Drive, che aggiunge attributi estesi ai file, e codesign rifiuta un
# pacchetto che ne porta ("resource fork, Finder information, or similar detritus not allowed").
# Si copia quindi con ditto senza attributi, si firma lì e si impacchetta da lì.
#
# Firma: identità «Developer ID Application» nel portachiavi (LASTRA_IDENTITA la cambia), runtime
# rinforzato e timestamp di Apple, dall'interno verso l'esterno (librerie e eseguibili annidati,
# poi framework e helper, per ultima l'app). Mai `--deep` in firma: firmerebbe tutto con gli stessi
# permessi e in un ordine che non controlliamo.
# Notarizzazione: profilo di notarytool «lastra» (LASTRA_PROFILO lo cambia, creato una volta con
# `xcrun notarytool store-credentials`). Due invii: prima l'app, che così porta il proprio timbro anche
# dopo essere stata trascinata in Applicazioni e si apre senza rete, poi il dmg che la contiene.
set -e
cd "$(dirname "$0")/.."

IDENTITA=${LASTRA_IDENTITA:-"Developer ID Application: Graziano Taddei (MY9V38UPU7)"}
PROFILO=${LASTRA_PROFILO:-lastra}
NOTARIZZA=1
INSTALLA=0
AD_HOC=0
for a in "$@"; do
  case "$a" in
    --senza-notarizzazione) NOTARIZZA=0 ;;
    --ad-hoc) AD_HOC=1; NOTARIZZA=0 ;;
    --installa) INSTALLA=1 ;;
    *) echo "Opzione sconosciuta: $a" >&2; exit 2 ;;
  esac
done

VER=$(node -p "require('./package.json').version")
DMG="release/Lastra-$VER-mac-arm64.dmg"
PERMESSI=build/entitlements.mac.plist
PERMESSI_PLUGIN=build/entitlements.mac.plugin.plist

# Solo il dmg notarizzato porta il nome di quello da distribuire.
[ "$NOTARIZZA" = 1 ] || DMG="release/Lastra-$VER-mac-arm64-non-notarizzato.dmg"
if [ "$AD_HOC" = 1 ]; then
  DMG="release/Lastra-$VER-mac-arm64-ad-hoc.dmg"
elif ! security find-identity -v -p codesigning | grep -qF "$IDENTITA"; then
  echo "Nel portachiavi manca «${IDENTITA}»." >&2
  echo "Senza un certificato Developer ID: sh scripts/build-mac.sh --ad-hoc" >&2
  exit 1
fi

npm run typecheck
npm run build
node scripts/avvisi-terzi.mjs --verifica
rm -rf release/mac-arm64
env -u ELECTRON_RUN_AS_NODE npx electron-builder --mac

STAGE=$(mktemp -d /private/tmp/lastra-mac.XXXXXX)
trap 'rm -rf "$STAGE"' EXIT
APP="$STAGE/pacchetto/Lastra.app"
mkdir "$STAGE/pacchetto"
ditto --norsrc --noextattr --noqtn release/mac-arm64/Lastra.app "$APP"
xattr -cr "$APP"
# Licenza, termini aggiuntivi e avvisi di terzi nella cartella Licences del dmg, fuori dalla firma (la copia
# dentro l'app, in Contents/Resources/legale/, l'ha già messa electron-builder e quindi è firmata). Con loro
# gli avvisi di Electron e Chromium, come accanto a Lastra.exe su Windows.
LICENZE=release/dmg-licenze
rm -rf "$LICENZE"
mkdir "$LICENZE"
cp LICENSE.md ADDITIONAL-TERMS.md THIRD-PARTY-NOTICES.txt "$LICENZE/"
cp node_modules/electron/dist/LICENSE "$LICENZE/LICENSE.electron.txt"
cp node_modules/electron/dist/LICENSES.chromium.html "$LICENZE/LICENSES.chromium.html"

# Firma di un elemento: firma_elemento <percorso> [file dei permessi]
firma_elemento() {
  if [ -n "$2" ]; then
    codesign --force --sign "$IDENTITA" --options runtime --timestamp --entitlements "$2" "$1"
  else
    codesign --force --sign "$IDENTITA" --options runtime --timestamp "$1"
  fi
}

if [ "$AD_HOC" = 1 ]; then
  codesign --force --deep --sign - "$APP"
else
# Elementi annidati: ogni Mach-O (librerie, eseguibili, anche quelli dentro i framework) e ogni
# bundle (.framework, .app), ordinati dal percorso più profondo al meno profondo, così ciascuno è
# firmato dopo ciò che contiene. L'app principale resta fuori e va per ultima.
find "$APP" \( -type f -o -type d \( -name '*.framework' -o -name '*.app' \) \) -print |
  while IFS= read -r p; do
    [ "$p" = "$APP" ] && continue
    if [ -d "$p" ] || file -b "$p" | grep -q 'Mach-O'; then
      printf '%s\t%s\n' "$(printf '%s' "$p" | awk -F/ '{print NF}')" "$p"
    fi
  done | sort -rn -s | cut -f2- > "$STAGE/elementi.txt"

while IFS= read -r p; do
  case "$p" in
    # Gli helper di Chromium hanno ciascuno i propri permessi (vedi i commenti nei due file).
    *"Helper (Plugin).app") firma_elemento "$p" "$PERMESSI_PLUGIN" ;;
    *"Helper (GPU).app" | *"Helper (Renderer).app" | *"Helper.app") firma_elemento "$p" "$PERMESSI" ;;
    # Librerie, eseguibili annidati (crashpad, ShipIt) e framework: nessun permesso.
    *) firma_elemento "$p" ;;
  esac
done < "$STAGE/elementi.txt"
echo "Firmati $(wc -l < "$STAGE/elementi.txt" | tr -d ' ') elementi annidati"
firma_elemento "$APP" "$PERMESSI"
fi
codesign --verify --deep --strict --verbose=2 "$APP"

# notarizza <file da inviare> <app o dmg da timbrare>
notarizza() {
  esito="$STAGE/esito-notarizzazione.json"
  rm -f "$esito"
  echo "Invio ad Apple per la notarizzazione di $(basename "$2") (attesa)"
  # Niente `set -e` su questo comando: se Apple rifiuta si vuole il registro, non l'uscita muta.
  xcrun notarytool submit "$1" --keychain-profile "$PROFILO" --wait --output-format json > "$esito" || true
  if [ ! -s "$esito" ]; then
    echo "notarytool non ha dato risposta (profilo «${PROFILO}» o rete): nessun id da cercare" >&2
    exit 1
  fi
  cat "$esito"; echo
  ID=$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).id" "$esito")
  STATO=$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).status" "$esito")
  if [ "$STATO" != "Accepted" ]; then
    echo "Notarizzazione NON accettata ($STATO), id $ID: registro di Apple" >&2
    xcrun notarytool log "$ID" --keychain-profile "$PROFILO" >&2 || true
    exit 1
  fi
  xcrun stapler staple "$2"
  xcrun stapler validate "$2"
}

if [ "$NOTARIZZA" = 1 ]; then
  ditto -c -k --keepParent --norsrc --noextattr "$APP" "$STAGE/da-notarizzare.zip"
  notarizza "$STAGE/da-notarizzare.zip" "$APP"
fi

# Il dmg prende il suo nome in release/ solo dopo tutti i controlli: prima sta nella cartella di appoggio.
rm -f "$DMG"
env -u ELECTRON_RUN_AS_NODE npx electron-builder --mac dmg --prepackaged "$APP" -c.directories.output="$STAGE/dmg"
PRONTO="$STAGE/dmg/Lastra-$VER-mac-arm64.dmg"
[ "$AD_HOC" = 1 ] || codesign --force --sign "$IDENTITA" --timestamp "$PRONTO"
[ "$NOTARIZZA" = 1 ] && notarizza "$PRONTO" "$PRONTO"
hdiutil verify -quiet "$PRONTO"
node scripts/controlla-zip.mjs "$PRONTO"

# Controllo come per chi lo scarica: il dmg con l'attributo di quarantena messo a mano, poi l'app copiata
# fuori dal dmg, com'è dopo averla trascinata in Applicazioni.
PROVA=$(mktemp -d "$STAGE/prova.XXXXXX")
QUARANTENA="0083;$(printf '%x' "$(date +%s)");Safari;"
cp "$PRONTO" "$PROVA/scaricato.dmg"
mkdir "$PROVA/disco"
hdiutil attach -quiet -nobrowse -readonly -mountpoint "$PROVA/disco" "$PROVA/scaricato.dmg"
trap 'hdiutil detach -quiet "$PROVA/disco" 2>/dev/null || true; rm -rf "$STAGE"' EXIT
[ "$(readlink "$PROVA/disco/Applications")" = /Applications ] || { echo "Nel dmg manca il collegamento ad Applicazioni" >&2; exit 1; }
ditto "$PROVA/disco/Lastra.app" "$PROVA/Lastra.app"
hdiutil detach -quiet "$PROVA/disco"
codesign --verify --deep --strict "$PROVA/Lastra.app"
if [ "$NOTARIZZA" = 1 ]; then
  xattr -w com.apple.quarantine "$QUARANTENA" "$PROVA/scaricato.dmg"
  spctl --assess --type open --context context:primary-signature -vv "$PROVA/scaricato.dmg"
  xcrun stapler validate "$PROVA/Lastra.app"
  xattr -w com.apple.quarantine "$QUARANTENA" "$PROVA/Lastra.app"
  spctl --assess --type execute -vv "$PROVA/Lastra.app"
fi
mv "$PRONTO" "$DMG"
echo "Creato $DMG"

if [ "$INSTALLA" = 1 ]; then
  rm -rf /Applications/Lastra.app
  ditto --norsrc --noextattr --noqtn "$APP" /Applications/Lastra.app
  codesign --verify --deep --strict /Applications/Lastra.app
  echo "Installato in /Applications/Lastra.app"
fi
