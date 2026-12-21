#!/bin/sh
# Autorun doppio: scala nativa e --force-device-scale-factor=1, con le tre cartelle, il disco senza
# header e il ritardo di scansione da lettore ottico.
# Uso: sh scripts/autorun-doppio.sh [--nativa] <cartella-esiti>
#   <cartella-esiti>/nativa.txt, scala1.txt      log completi (stdout+stderr di Electron)
#   <cartella-esiti>/shots-nativa/, shots-scala1/ screenshot
# Con --nativa gira la sola scala nativa (circa la metà del tempo). A fine di ogni scala, la durata.
# La cartella degli esiti deve essere nuova o vuota: in una cartella riusata gli
# screenshot di un giro vecchio, o gli esiti di scala 1 rimasti sotto un `--nativa`, passavano per
# nuovi. Esce con il primo codice d'uscita non nullo di Electron (prima lo scartava con `|| true`).
# Presuppone `npm run build`, `make-testdata` e `make-bigdata` già fatti. I dati della coppia e
# degli studi ambigui (`testdata-coppia/`, `testdata-ambiguo/`, fuori da git) li rigenera ogni giro:
# sono deterministici, e uno scenario nuovo su dati generati da una versione precedente proverebbe
# un'altra cosa.
set -eu
SOLO_NATIVA=
if [ "${1:-}" = "--nativa" ]; then SOLO_NATIVA=1; shift; fi
ESITI="${1:?cartella degli esiti}"
if [ -d "$ESITI" ] && [ -n "$(ls -A "$ESITI")" ]; then
  echo "autorun-doppio: la cartella $ESITI non è vuota; usane una nuova" >&2
  exit 2
fi
npm run -s make-testdata-chiusura > /dev/null
mkdir -p "$ESITI/shots-nativa"
[ -n "$SOLO_NATIVA" ] || mkdir -p "$ESITI/shots-scala1"
export DVIEW_AUTORUN="$PWD/testdata;$PWD/testdata2;/private/tmp/dicomviewer-bigstudy"
export DVIEW_MEDIA_ROOTS="$PWD/testdata-headerless"
export DVIEW_SCAN_DELAY_MS=100
export ELECTRON_ENABLE_LOGGING=1
unset ELECTRON_RUN_AS_NODE
T0=$(date +%s)
USCITA_NATIVA=0
USCITA_SCALA1=0
DVIEW_SHOT_DIR="$ESITI/shots-nativa" npx electron-vite preview > "$ESITI/nativa.txt" 2>&1 || USCITA_NATIVA=$?
T1=$(date +%s)
if [ -z "$SOLO_NATIVA" ]; then
  DVIEW_SHOT_DIR="$ESITI/shots-scala1" npx electron . --force-device-scale-factor=1 > "$ESITI/scala1.txt" 2>&1 || USCITA_SCALA1=$?
  T2=$(date +%s)
fi
echo "nativa: $(grep -c '(OK)' "$ESITI/nativa.txt") OK, $(grep -c 'FALLIT' "$ESITI/nativa.txt") FALLITO, $(ls "$ESITI/shots-nativa" | wc -l | tr -d ' ') shot"
echo "nativa: durata $((T1 - T0)) s"
if [ -z "$SOLO_NATIVA" ]; then
  echo "scala1: $(grep -c '(OK)' "$ESITI/scala1.txt") OK, $(grep -c 'FALLIT' "$ESITI/scala1.txt") FALLITO, $(ls "$ESITI/shots-scala1" | wc -l | tr -d ' ') shot"
  echo "scala1: durata $((T2 - T1)) s"
fi
[ "$USCITA_NATIVA" -eq 0 ] || echo "nativa: Electron è uscito con $USCITA_NATIVA" >&2
[ "$USCITA_SCALA1" -eq 0 ] || echo "scala1: Electron è uscito con $USCITA_SCALA1" >&2
[ "$USCITA_NATIVA" -eq 0 ] || exit "$USCITA_NATIVA"
exit "$USCITA_SCALA1"
