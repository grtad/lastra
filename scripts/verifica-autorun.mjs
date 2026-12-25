// Verificatore esterno dell'autorun.
//
// Uso: node scripts/verifica-autorun.mjs <log> <cartella-shot> <esiti-attesi.txt>
//   npm run verifica-autorun -- <log> <cartella-shot> <esiti-attesi.txt>
//   … <esiti-attesi.txt> --sottosequenza <manifest>   gli attesi di prima più i soli passi nuovi
//   … <esiti-attesi.txt> --genera                     riscrive gli attesi dal log
//   … <esiti-attesi.txt> --sottosequenza <manifest> --rossi-attesi
//                                                    prova dei rossi:
//                                                    alcuni passi devono uscire FALLITO con la
//                                                    ragione scritta nel manifest (vedi sotto)
//
// Legge un log dell'autorun (stdout+stderr di Electron con ELECTRON_ENABLE_LOGGING=1), estrae
// tutte le righe di esito — i messaggi console che cominciano con un tag maiuscolo
// (`TOOL-INIZIALE:`, `CLOSE-ALL:`, `APRI-CD:`, `PRELOAD-FILE (…)`, …) — le normalizza con la
// regola FISSA qui sotto e le confronta, per presenza e ordine, con il file degli esiti attesi
// (generato una volta dai log della 1.1.5 con `--genera`). Fallisce, con uscita 1, su:
// qualunque differenza; `FALLITO`, `FALLITA`, `AUTORUN ERROR` o `Uncaught` nel log; un
// `saltato` che non era negli attesi; nessuna riga di esito; screenshot mancanti (l'elenco dei
// nomi sta nel file `screenshot-attesi.txt` accanto agli esiti attesi) o, dalla 1.3.16, non
// nominati nel log.
//
// La normalizzazione NON si amplia per far passare una differenza emersa dopo: se una riga
// cambia davvero, cambia l'oracolo (e si scrive perché).
//
// Modalità `--rossi-attesi` (solo con `--sottosequenza`, in qualunque ordine dei due flag): il
// manifest, oltre ai `prefisso …` e ai tag, ha righe `rosso <TAG>: <frammento>` (una per
// controllo assegnato, più righe per lo stesso tag ammesse; il tag deve stare anche
// nell'inventario). Le righe d'esito di un tag con righe `rosso` devono chiudersi con
// `(FALLITO)` e contenere TUTTI i frammenti; `(OK)` o un frammento mancante o ` — precondizioni
// mancate:` sono problemi. Le righe così convalidate sono le sole esentate dal filtro globale
// su `FALLITO`: ogni altro rosso (anche in una riga vecchia o di misura) fa fallire. I
// controlli mancati NON elencati nei frammenti sono ammessi, per scelta: la chiusura ingenua
// (la versione volutamente sbagliata su cui si provano i rossi) può rompere anche proprietà
// superstiti, e imporre di elencarle tutte renderebbe il manifest fragile; il frammento prova la
// ragione cercata, non l'assenza di altre.
import fs from 'node:fs'
import path from 'node:path'

const REGOLE = [
  // prefisso di Chromium: [pid:MMDD/HHMMSS.micros:INFO:CONSOLE:riga] "…", source: … (riga)
  [/^\[\d+:\d{4}\/\d{6}\.\d+:INFO:CONSOLE:\d+\] "/, ''],
  [/", source: .*\(\d+\)$/, ''],
  // tempi, percentuali, velocità
  [/\d+(?:[.,]\d+)? ms\b/g, 'N ms'],
  [/@\d+ms/g, '@Nms'],
  [/\b\d+s\/\d+img/g, 'Ns/Nimg'],
  [/\d+(?:\.\d+)?×(?= )/g, 'N×'],
  [/\d+%/g, 'N%'],
  [/circa \d+ s\b/g, 'circa N s'],
  [/dopo \d+,\d+ s/g, 'dopo N s'],
  // istantanee della scansione progressiva, che dipendono da quando si campiona
  [/\b\d+\/(\d+) file\b/g, 'N/$1 file'],
  [/\b\d+ immagini su \d+ file letti/g, 'N immagini su N file letti'],
  [/\b\d+ serie · \d+ immagini/g, 'N serie · N immagini'],
  [/chiusa a \d+ serie\/\d+ immagini/g, 'chiusa a N serie/N immagini'],
  [/\b\d+ letture distinte/g, 'N letture distinte'],
  [/fino a N ms su N ms/g, 'fino a N ms su N ms'],
  // cartella degli screenshot
  [/file "[^"]*\/([^/"]+\.png)"/g, 'file "<shots>/$1"']
]

function normalizza(riga) {
  let r = riga
  for (const [re, sost] of REGOLE) r = r.replace(re, sost)
  return r
}

// `righeEsiti[k]` è l'indice, nel log grezzo, della riga da cui viene `esiti[k]`: serve alla
// modalità `--rossi-attesi` per esentare dal filtro globale proprio quella riga e non un'altra
// che dopo la normalizzazione sembri uguale.
function estraiEsiti(righeLog) {
  const esiti = []
  const righeEsiti = []
  righeLog.forEach((riga, n) => {
    if (!/INFO:CONSOLE:\d+\] "/.test(riga)) return
    const msg = normalizza(riga)
    if (/^[A-Z][A-Z0-9-]+(?::| \()/.test(msg)) {
      esiti.push(msg)
      righeEsiti.push(n)
    }
  })
  return senzaContestiDelRosso(esiti, righeEsiti)
}

// Chromium avvisa quando i contesti grafici vivi sono troppi, con una riga che comincia come un tag. Nella prova che
// smette apposta di rilasciarli l'avviso è l'effetto cercato, in numero variabile; in ogni altro punto è una perdita vera
// e resta un problema.
const TROPPI_CONTESTI = 'WARNING: Too many active WebGL contexts. Oldest context will be lost.'
const ROSSO_CONTESTI = 'GPU-ROSSO-CADUTA-RIPETUTA:'
function senzaContestiDelRosso(esiti, righeEsiti) {
  const tieni = esiti.map((r, k) => {
    if (r !== TROPPI_CONTESTI) return true
    const passo = esiti.slice(k).find((x) => x !== TROPPI_CONTESTI)
    return !passo?.startsWith(ROSSO_CONTESTI)
  })
  return { esiti: esiti.filter((_, k) => tieni[k]), righeEsiti: righeEsiti.filter((_, k) => tieni[k]) }
}

// Parser a più flag: tre argomenti posizionali, poi `--genera`, oppure `--sottosequenza <manifest>`
// con `--rossi-attesi` facoltativo (in qualunque ordine). Ogni altra forma è un errore d'uso.
function leggiArgomenti(argv) {
  const pos = []
  const o = { genera: false, sottosequenza: false, rossiAttesi: false, manifestPath: undefined }
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k]
    if (a === '--genera') o.genera = true
    else if (a === '--rossi-attesi') o.rossiAttesi = true
    else if (a === '--sottosequenza') {
      o.sottosequenza = true
      o.manifestPath = argv[++k]
      if (!o.manifestPath || o.manifestPath.startsWith('--')) return null
    } else if (a.startsWith('--')) return null
    else pos.push(a)
  }
  if (pos.length !== 3) return null
  if (o.rossiAttesi && !o.sottosequenza) return null
  if (o.genera && (o.sottosequenza || o.rossiAttesi)) return null
  return { logPath: pos[0], shotDir: pos[1], attesiPath: pos[2], ...o }
}
const args = leggiArgomenti(process.argv.slice(2))
if (!args) {
  console.error('uso: verifica-autorun.mjs <log> <cartella-shot> <esiti-attesi.txt> [--genera | --sottosequenza <manifest> [--rossi-attesi]]')
  process.exit(2)
}
const { logPath, shotDir, attesiPath, manifestPath, rossiAttesi } = args
const testoLog = fs.readFileSync(logPath, 'utf8')
const righeLog = testoLog.split('\n')
const { esiti, righeEsiti } = estraiEsiti(righeLog)

if (args.genera) {
  fs.writeFileSync(attesiPath, esiti.join('\n') + '\n')
  const shotAttesi = path.join(path.dirname(attesiPath), 'screenshot-attesi.txt')
  if (!fs.existsSync(shotAttesi)) {
    fs.writeFileSync(shotAttesi, fs.readdirSync(shotDir).filter((f) => f.endsWith('.png')).sort().join('\n') + '\n')
  }
  console.log(`generati ${esiti.length} esiti attesi in ${attesiPath}`)
  process.exit(0)
}

const problemi = []
const attesi = fs.readFileSync(attesiPath, 'utf8').split('\n').filter((r) => r.length > 0)

// Una versione che aggiunge solo passi nuovi si verifica contro gli attesi di PRIMA.
// Le righe attese devono esserci tutte, identiche e nello stesso ordine; ogni riga in più deve
// cominciare con un prefisso del manifest, portare un tag **elencato** nel manifest e chiudersi
// con l'esito `(OK)` (prima passava anche una riga `CHIUSURA-DATI-…` fuori manifest e
// senza verdetto); ogni tag del manifest deve comparire almeno una volta (una suite
// nuova mai chiamata fa fallire il controllo). La normalizzazione non cambia.
// Con `--rossi-attesi` i tag che hanno righe `rosso` devono invece uscire
// `(FALLITO)` con tutti i frammenti scritti; restituisce gli indici (in `esiti`) delle righe
// così convalidate, le sole che il filtro globale su FALLITO lascia passare.
function verificaSottosequenza() {
  const esenti = new Set()
  const manifest = fs.readFileSync(manifestPath, 'utf8').split('\n').map((r) => r.trim()).filter((r) => r && !r.startsWith('#'))
  const prefissi = manifest.filter((r) => r.startsWith('prefisso ')).map((r) => r.slice(9))
  const righeRosso = rossiAttesi ? manifest.filter((r) => r.startsWith('rosso ')) : []
  const tag = manifest.filter((r) => !r.startsWith('prefisso ') && !righeRosso.includes(r))
  // tag -> frammenti della ragione scritta (più righe per lo stesso tag si sommano)
  const rossi = new Map()
  for (const r of righeRosso) {
    const m = /^rosso ([^:]+):\s*(.*)$/.exec(r)
    if (!m || !m[2].trim()) {
      problemi.push(`riga "rosso" del manifest malformata (serve "rosso <TAG>: <frammento>"): ${r.slice(0, 160)}`)
      continue
    }
    const t = m[1].trim()
    if (!tag.includes(t)) problemi.push(`riga "rosso" per un tag che non è nell'inventario del manifest: ${t}`)
    rossi.set(t, [...(rossi.get(t) ?? []), m[2].trim()])
  }
  if (rossiAttesi && righeRosso.length === 0) problemi.push('modalità --rossi-attesi senza righe "rosso …" nel manifest')
  if (prefissi.length === 0) problemi.push('manifest senza righe "prefisso …"')
  let i = 0
  for (let k = 0; k < esiti.length; k++) {
    const r = esiti[k]
    if (r === attesi[i]) {
      i++
      continue
    }
    if (prefissi.some((p) => r.startsWith(p))) {
      const suo = r.slice(0, r.indexOf(':') < 0 ? r.length : r.indexOf(':'))
      if (!tag.includes(suo)) problemi.push(`riga nuova con un tag che non è nel manifest: ${r.slice(0, 160)}`)
      else if (rossi.has(suo)) {
        // riga d'esito di un passo atteso rosso: FALLITO, con la ragione scritta, senza precondizioni mancate
        // I nomi dei controlli si cercano nella sola lista dei non superati, uno per uno e per
        // uguaglianza: un frammento che compare per caso nella descrizione del passo non conta.
        const lista = /— non superati: (.*?)(?: — precondizioni mancate:.*)? \(FALLITO\)$/.exec(r)?.[1] ?? ''
        const nonSuperati = lista === '' ? [] : lista.split('; ')
        const mancanti = rossi.get(suo).filter((f) => !nonSuperati.includes(f))
        if (r.endsWith('(OK)')) problemi.push(`rosso atteso uscito verde: ${r.slice(0, 160)}`)
        else if (!r.endsWith('(FALLITO)')) problemi.push(`riga di un passo atteso rosso senza esito (FALLITO): ${r.slice(0, 160)}`)
        else if (mancanti.length > 0) problemi.push(`rosso con la ragione sbagliata, manca il frammento «${mancanti.join('», «')}»: ${r.slice(0, 160)}`)
        else if (r.includes(' — precondizioni mancate:')) problemi.push(`rosso senza precondizioni: il guasto non è stato provocato: ${r.slice(0, 160)}`)
        else esenti.add(k)
      } else if (!r.endsWith('(OK)')) problemi.push(`riga nuova senza esito (OK): ${r.slice(0, 160)}`)
      continue
    }
    problemi.push(`riga fuori posto (attesa la n. ${i + 1})\n  atteso:  ${attesi[i] ?? '(nessun\'altra)'}\n  trovato: ${r}`)
    if (problemi.length > 12) break
  }
  if (i < attesi.length && problemi.length <= 12) problemi.push(`mancano ${attesi.length - i} righe attese, dalla n. ${i + 1}: ${attesi[i]}`)
  for (const t of tag) if (!esiti.some((r) => r.startsWith(`${t}:`))) problemi.push(`tag del manifest mai comparso: ${t}`)
  return esenti
}

// Con i rossi attesi la sottosequenza si valuta PRIMA del filtro globale: le righe convalidate
// ne escono esentate, tutte le altre restano soggette.
const esenti = rossiAttesi ? verificaSottosequenza() : new Set()
const righeEsenti = new Set([...esenti].map((k) => righeEsiti[k]))
if (esiti.length === 0) problemi.push('nessuna riga di esito nel log')
righeLog.forEach((riga, n) => {
  if (/AUTORUN ERROR|Uncaught/.test(riga) || (/FALLIT[OA]\b/.test(riga) && !righeEsenti.has(n))) {
    problemi.push(`riga di errore: ${normalizza(riga).slice(0, 200)}`)
  }
})
for (const r of esiti) if (/saltat[oa]/.test(r) && !attesi.includes(r)) problemi.push(`saltato non atteso: ${r.slice(0, 160)}`)
if (args.sottosequenza) {
  if (!rossiAttesi) verificaSottosequenza()
} else {
  // presenza e ordine: confronto riga per riga
  const n = Math.max(attesi.length, esiti.length)
  for (let i = 0; i < n; i++) {
    if (attesi[i] === esiti[i]) continue
    problemi.push(`riga ${i + 1}\n  atteso:  ${attesi[i] ?? '(assente)'}\n  trovato: ${esiti[i] ?? '(assente)'}`)
    if (problemi.length > 12) break
  }
}
const shotAttesi = path.join(path.dirname(attesiPath), 'screenshot-attesi.txt')
const nomi = fs.existsSync(shotAttesi) ? fs.readFileSync(shotAttesi, 'utf8').split('\n').filter(Boolean) : []
for (const nome of nomi) if (!fs.existsSync(path.join(shotDir, nome))) problemi.push(`screenshot mancante: ${nome}`)
// Ogni screenshot atteso dev'essere nominato nel log (`file "…/<nome>"`, la riga che il main
// scrive in autorun a ogni PNG): un PNG rimasto da un giro vecchio nella stessa cartella non basta.
const nominati = new Set([...testoLog.matchAll(/file "[^"]*[\\/]([^"\\/]+\.png)"/g)].map((m) => m[1]))
for (const nome of nomi) if (fs.existsSync(path.join(shotDir, nome)) && !nominati.has(nome)) problemi.push(`screenshot non nominato nel log: ${nome}`)
if (nomi.length === 0) problemi.push('screenshot-attesi.txt assente o vuoto')

if (problemi.length > 0) {
  console.error(`verifica-autorun: ${problemi.length} problemi su ${logPath}`)
  for (const p of problemi) console.error('- ' + p)
  process.exit(1)
}
console.log(`verifica-autorun: ${esiti.length} esiti attesi tutti presenti e in ordine, ${nomi.length} screenshot presenti (${logPath})`)
