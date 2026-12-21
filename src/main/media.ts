import { promises as fs } from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { haMagicDicm, parseHeaderless, PIXEL_DATA_TAG } from './headerless-dicom'
import { isNeverDicom, looksLikeDicomName } from './file-names'
import { isInside } from './path-guard'
import { readPrefix } from './read-prefix'
import { redigiPercorsi } from './registro-redazione'
import { radicePerRegistro } from '../shared/percorso-registro'
import { sleep } from './scan-support'
import { variabileDiProva } from './variabili-prova'
import { t } from '../shared/testi'

const execFileAsync = promisify(execFile)

export interface MediaCandidate {
  root: string
  label: string
}

// Cartelle tipiche dei CD di reparto/PACS: se presenti, il disco è DICOM senza bisogno di
// scandagliarne il contenuto. Valgono a qualunque profondità, non solo alla radice.
const DICOM_FOLDER_HINTS = new Set(['dicom', 'dicm', 'dicomdir', 'ihe_pdi', 'images', 'image', 'dicomobj'])
// Sonda di contenuto. Il budget non è più una riserva da bruciare a caso: le cartelle e i file
// vengono esaminati in ordine di probabilità (cartelle dal nome tipico prima, file senza
// estensione prima, eseguibili e documenti mai), quindi su un disco DICOM la prima immagine
// si trova entro le prime aperture. Su un lettore ottico ogni apertura è una ricerca della
// testina: il costo della sonda è il numero di file aperti, non i byte letti.
const PROBE_MAX_FILES = 120
const PROBE_MAX_DEPTH = 6
const PROBE_HEADER_BYTES = 16 * 1024
// Il parse "senza header" è l'ipotesi costosa e rara (CD non conformi): si tenta solo sui
// primi file, dopo che il controllo del magic — che costa 132 byte — ha già fallito su tutti.
const PROBE_MAX_HEADERLESS_ATTEMPTS = 12
// Il lettore ottico può impiegare qualche secondo a montare il disco dopo l'inserimento:
// si ripete la ricerca per questa finestra invece di dichiarare subito "nessun disco".
const RETRY_WINDOW_MS = 8000
const RETRY_INTERVAL_MS = 800

/**
 * Contatore diagnostico delle aperture della sonda di rilevamento. Su un lettore ottico ogni
 * apertura è una ricerca della testina, ed è la grandezza che conta: il rilevamento è la fase
 * che "Apri" non paga, e senza misurarla a parte non si sa quale delle due sia lenta.
 */
let probeOpens = 0
let probeBytes = 0

/**
 * Legge i primi byte di un file e verifica se sono un header DICOM. Il controllo del magic
 * costa 132 byte; il parse del dataset grezzo (CD non conformi) è l'ipotesi cara e va chiesta
 * solo quando serve, perché sonda un buffer molto più grande e ci prova con due transfer syntax.
 */
async function looksLikeDicomFile(filePath: string, tryHeaderless: boolean): Promise<boolean> {
  let fh
  try {
    fh = await fs.open(filePath, 'r')
    probeOpens++
    const wanted = tryHeaderless ? PROBE_HEADER_BYTES : 132
    // Lettura in ciclo: una `read` corta su un CD lento faceva sembrare non-DICOM un'immagine
    // vera. Bastavano poche letture così sui file giusti perché l'intero disco risultasse
    // privo di immagini e "Apri CD" dichiarasse "nessun disco" per un CD che "Apri" apre.
    const probe = await readPrefix(fh, wanted)
    probeBytes += probe.length
    if (probe.length < 132) return false
    if (haMagicDicm(probe)) return true
    return tryHeaderless ? parseHeaderless(probe, PIXEL_DATA_TAG) !== null : false
  } catch {
    return false
  } finally {
    await fh?.close()
  }
}

/** Le cartelle dal nome tipico vanno visitate per prime: è lì che stanno le immagini. */
function sortDirsByPromise(dirs: string[]): string[] {
  return [...dirs].sort((a, b) => {
    const pa = DICOM_FOLDER_HINTS.has(path.basename(a).toLowerCase()) ? 0 : 1
    const pb = DICOM_FOLDER_HINTS.has(path.basename(b).toLowerCase()) ? 0 : 1
    return pa - pb
  })
}

/**
 * Scansione superficiale a profondità e numero di file limitati, si ferma al primo indizio.
 * L'ordine conta più del budget: prima le cartelle dal nome tipico, dentro ogni cartella
 * prima i file senza estensione (come sono di norma i DICOM sui CD), e mai gli eseguibili
 * o i documenti del viewer di corredo, che su un lettore ottico costano solo tempo.
 */
async function shallowContainsDicom(root: string): Promise<boolean> {
  let examined = 0
  let headerlessAttempts = 0
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  while (queue.length > 0 && examined < PROBE_MAX_FILES) {
    const { dir, depth } = queue.shift() as { dir: string; depth: number }
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }

    const subdirs: string[] = []
    const files: string[] = []
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < PROBE_MAX_DEPTH) subdirs.push(full)
      } else if (entry.isFile() && !isNeverDicom(entry.name)) {
        files.push(full)
      }
    }
    files.sort((a, b) => Number(looksLikeDicomName(path.basename(b))) - Number(looksLikeDicomName(path.basename(a))))

    for (const full of files) {
      if (examined >= PROBE_MAX_FILES) break
      examined++
      const tryHeaderless = headerlessAttempts < PROBE_MAX_HEADERLESS_ATTEMPTS
      if (tryHeaderless) headerlessAttempts++
      if (await looksLikeDicomFile(full, tryHeaderless)) return true
    }
    for (const d of sortDirsByPromise(subdirs)) queue.push({ dir: d, depth: depth + 1 })
  }
  return false
}

/**
 * Verifica economica se una radice (volume/cartella) contiene immagini DICOM. Restituisce
 * anche *come* l'ha deciso: sapere se il disco è stato riconosciuto dal DICOMDIR, dal nome
 * di una cartella o dalla scansione superficiale dice quanto è costato il rilevamento.
 */
type MediaVerdict = 'dicomdir' | 'cartella-tipica' | 'sonda' | 'illeggibile' | 'no'

async function looksLikeDicomMedia(root: string): Promise<MediaVerdict> {
  let entries
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return 'illeggibile'
  }
  // Il DICOMDIR si apre invece di fidarsi del nome: bastava un file chiamato così — e i CD di
  // reparto si portano dietro anche indici del viewer di corredo, segnaposto vuoti e residui di
  // masterizzazione — perché il volume fosse dichiarato disco DICOM senza aver letto un byte.
  // Il magic costa una sola apertura, cioè quanto costava prima leggere la voce di directory.
  const dicomdir = entries.find((e) => e.isFile() && e.name.toUpperCase() === 'DICOMDIR')
  // `tryHeaderless: false` = solo i 132 byte del preambolo più il magic: un DICOMDIR è per
  // definizione un Part10 conforme, e il parse del dataset grezzo qui non avrebbe senso.
  if (dicomdir && (await looksLikeDicomFile(path.join(root, dicomdir.name), false)))
    return 'dicomdir'

  // Le cartelle dal nome tipico non sono più una prova ma un indizio: `images` è un nome che
  // compare su qualunque CD con un viewer o una galleria, e restituire `true` sulla sola
  // presenza faceva aprire da sola, senza chiedere niente all'utente, un disco che poi mostrava
  // zero studi. Ora si sondano — per prime, così l'indizio conserva il suo valore: su un disco
  // DICOM vero la prima immagine si trova alla prima apertura, che è il costo di sempre.
  const indizi = entries
    .filter((e) => e.isDirectory() && DICOM_FOLDER_HINTS.has(e.name.toLowerCase()))
    .map((e) => path.join(root, e.name))
  for (const dir of indizi) {
    if (await shallowContainsDicom(dir)) return 'cartella-tipica'
  }

  return (await shallowContainsDicom(root)) ? 'sonda' : 'no'
}

async function listWindowsDrivesFallback(exeRoot: string): Promise<MediaCandidate[]> {
  const candidates: MediaCandidate[] = []
  for (const letter of 'DEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`
    if (root.toLowerCase() === exeRoot) continue
    try {
      await fs.access(root)
      candidates.push({ root, label: root })
    } catch {
      // lettera non montata
    }
  }
  return candidates
}

interface Win32LogicalDiskRow {
  DeviceID: string
  VolumeName?: string
}

/**
 * Limite di PowerShell. Era 4 s: su un PC Windows reale scattava in 7 aperture su 25 (PowerShell a
 * freddo), e il ripiego sulle lettere D-Z costava 12-27 s, perdeva
 * l'etichetta del disco e sondava anche le altre unità. 10 s coprono l'avvio a freddo misurato;
 * il riscaldamento all'avvio dell'app (`warmUpDriveEnumeration`) lo rende di norma superfluo.
 */
const POWERSHELL_TIMEOUT_MS = 10000

/** Le sole unità ottiche, come JSON. Nessun effetto oltre alla lettura dell'elenco. */
async function enumerateOpticalDrives(): Promise<string> {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -eq 5 } ' +
        '| Select-Object DeviceID,VolumeName | ConvertTo-Json -Compress'
    ],
    { timeout: POWERSHELL_TIMEOUT_MS, windowsHide: true }
  )
  return stdout
}

/**
 * Enumerazione di riscaldamento, all'avvio dell'app su Windows. Serve solo a far caricare
 * a PowerShell e al provider CIM ciò che a freddo costa secondi: il risultato si butta, e non
 * c'è ripiego sulle lettere D-Z, che toccherebbe il lettore ottico senza che nessuno l'abbia
 * chiesto. Nessuna scrittura; una riga nel registro con il tempo misurato.
 */
export async function warmUpDriveEnumeration(onDiag?: (line: string) => void): Promise<void> {
  const t0 = Date.now()
  try {
    await enumerateOpticalDrives()
    onDiag?.(`RILEVAMENTO: riscaldamento di PowerShell all'avvio in ${Date.now() - t0} ms`)
  } catch (err) {
    onDiag?.(redigiPercorsi(`RILEVAMENTO: riscaldamento di PowerShell non riuscito dopo ${Date.now() - t0} ms (${String(err)})`))
  }
}

/**
 * Perché l'enumerazione con PowerShell è caduta sul ripiego D-Z, per il registro (in una prova su
 * Windows sei ricerche su 18 sono durate 13,7-14,0 s, cioè il limite di 10 s più il ripiego, ma il
 * registro non lo diceva). Testo fisso, scelto da `killed`/`signal`, `code` e nome
 * dell'errore: mai il messaggio, che per un `SyntaxError` di `JSON.parse` cita un pezzo
 * dell'output di PowerShell, e lì c'è l'etichetta del volume.
 */
export function motivoRipiegoUnita(err: unknown): string {
  const e = (err ?? {}) as { killed?: unknown; signal?: unknown; code?: unknown; name?: unknown }
  if (e.killed === true || e.signal === 'SIGTERM' || e.code === 'ETIMEDOUT') {
    return `timeout di PowerShell (limite ${POWERSHELL_TIMEOUT_MS} ms)`
  }
  if (e.code === 'ENOENT') return 'powershell.exe non trovato'
  if (e.name === 'SyntaxError') return 'risposta di PowerShell non leggibile (JSON)'
  if (typeof e.code === 'number') return `PowerShell uscito con codice ${e.code}`
  return `errore di PowerShell (${typeof e.name === 'string' ? e.name : 'sconosciuto'})`
}

/** La riga del registro quando l'enumerazione cade sul ripiego D-Z: i due tempi, ciascuno per sé. */
export function rigaRipiegoUnita(err: unknown, powershellMs: number, ripiegoMs: number, unita: number): string {
  return (
    `RILEVAMENTO: ripiego sulle lettere D-Z perché ${motivoRipiegoUnita(err)}; ` +
    `PowerShell ${powershellMs} ms, ripiego ${ripiegoMs} ms, ${unita} unità`
  )
}

/** Unità CD-ROM (DriveType 5) via PowerShell; ripiego Node-puro se PowerShell non risponde. */
async function listWindowsDrives(exeRoot: string, onDiag?: (line: string) => void): Promise<MediaCandidate[]> {
  const tPowerShell = Date.now()
  try {
    const stdout = await enumerateOpticalDrives()
    const text = stdout.trim()
    if (!text) return []
    const parsed: unknown = JSON.parse(text)
    const rows = (Array.isArray(parsed) ? parsed : [parsed]) as Win32LogicalDiskRow[]
    return rows
      .filter((r) => typeof r.DeviceID === 'string')
      .map((r) => ({ root: `${r.DeviceID}\\`, label: r.VolumeName?.trim() || r.DeviceID }))
      .filter((c) => c.root.toLowerCase() !== exeRoot)
  } catch (err) {
    // Il tempo di PowerShell si prende qui, non dopo il ripiego: il ripiego ha il suo.
    const powershellMs = Date.now() - tPowerShell
    const tRipiego = Date.now()
    const unita = await listWindowsDrivesFallback(exeRoot)
    onDiag?.(rigaRipiegoUnita(err, powershellMs, Date.now() - tRipiego, unita.length))
    return unita
  }
}

const BOOT_VOLUME_NAMES = new Set(['macintosh hd', 'macintosh hd - dati'])

/** Solo per lo sviluppo su macOS (il target reale è Windows): tratta come candidati tutti i
 * volumi montati non di sistema; è la sonda di contenuto a decidere se sono dischi DICOM. */
async function listMacVolumes(exeDir: string): Promise<MediaCandidate[]> {
  try {
    const entries = await fs.readdir('/Volumes', { withFileTypes: true })
    return entries
      .filter((e) => e.isDirectory() && !BOOT_VOLUME_NAMES.has(e.name.toLowerCase()))
      .map((e) => ({ root: path.join('/Volumes', e.name), label: e.name }))
      // Escludere il volume da cui gira l'app è contenimento di percorso, non confronto di
      // stringhe: con `startsWith` un volume di nome /Volumes/USB veniva scartato solo perché
      // l'app girava da /Volumes/USB2, e il disco del paziente spariva dai candidati.
      .filter((c) => !isInside(c.root, exeDir))
  } catch {
    return []
  }
}

/** Elenco delle unità candidate, esclusa quella da cui gira l'app (la chiavetta stessa). */
async function listDriveRoots(exeDir: string, onDiag?: (line: string) => void): Promise<MediaCandidate[]> {
  const override = variabileDiProva('DVIEW_MEDIA_ROOTS')
  if (override) {
    return override
      .split(';')
      .filter(Boolean)
      .map((p) => ({ root: path.resolve(p), label: path.basename(p) }))
  }
  if (process.platform === 'win32') return listWindowsDrives(path.parse(exeDir).root.toLowerCase(), onDiag)
  if (process.platform === 'darwin') return listMacVolumes(exeDir)
  return []
}

/**
 * Le unità come vanno scritte nel registro: la sola radice, **mai l'etichetta del volume**.
 * `Win32_LogicalDisk.VolumeName`
 * la sceglie il masterizzatore di reparto, e spesso è il cognome, l'identificativo del paziente o
 * il numero di accettazione. L'etichetta resta dove serve all'utente: nel dialogo di scelta.
 * Le radici che non sono unità (cartelle di `DVIEW_MEDIA_ROOTS` in prova) diventano segnaposto.
 */
export function unitaPerRegistro(drives: MediaCandidate[]): string {
  return drives.length === 0 ? 'nessuna unità' : drives.map((d) => radicePerRegistro(d.root)).join(', ')
}

/**
 * Cerca dischi/unità con immagini DICOM, ritentando per qualche secondo per dare tempo al
 * lettore ottico di montare il CD appena inserito. `onStatus` riceve un messaggio ad ogni
 * tentativo, da mostrare nella barra di stato mentre l'utente aspetta.
 *
 * L'enumerazione delle unità si fa una volta sola: su Windows costa l'avvio di PowerShell
 * (un secondo abbondante a freddo) e rifarla a ogni giro significava pagarlo fino a dieci
 * volte nella finestra di attesa. La lettera dell'unità ottica esiste anche a cassetto vuoto:
 * quello che cambia inserendo il disco è la leggibilità del contenuto, ed è solo quella che
 * ha senso ritentare. Si rienumera unicamente se la prima volta non è emersa alcuna unità,
 * caso in cui una lettera potrebbe comparire più tardi (montaggio lento, unità di rete).
 */
export async function findDicomMedia(
  exeDir: string,
  onStatus?: (msg: string) => void,
  onDiagGrezzo?: (line: string) => void
): Promise<MediaCandidate[]> {
  // Ogni riga del rilevamento passa dalla redazione: le radici di volume (`D:\`) restano, le
  // cartelle no.
  const onDiag = onDiagGrezzo ? (line: string): void => onDiagGrezzo(redigiPercorsi(line)) : undefined
  const deadline = Date.now() + RETRY_WINDOW_MS
  probeOpens = 0
  probeBytes = 0
  const t0 = Date.now()
  let drives = await listDriveRoots(exeDir, onDiag)
  const enumMs = Date.now() - t0
  onDiag?.(
    `RILEVAMENTO: enumerazione unità in ${enumMs} ms → ${unitaPerRegistro(drives)}`
  )
  let attempt = 0
  for (;;) {
    attempt++
    if (drives.length === 0) {
      const tEnum = Date.now()
      drives = await listDriveRoots(exeDir, onDiag)
      onDiag?.(`RILEVAMENTO: rienumerazione (tentativo ${attempt}) in ${Date.now() - tEnum} ms, ${drives.length} unità`)
    }
    const hits: MediaCandidate[] = []
    for (const d of drives) {
      const tDrive = Date.now()
      const opensBefore = probeOpens
      const verdict = await looksLikeDicomMedia(d.root)
      onDiag?.(
        `RILEVAMENTO: ${radicePerRegistro(d.root)} → ${verdict} in ${Date.now() - tDrive} ms, ` +
          `${probeOpens - opensBefore} file aperti (tentativo ${attempt})`
      )
      if (verdict === 'dicomdir' || verdict === 'cartella-tipica' || verdict === 'sonda') hits.push(d)
    }
    if (hits.length > 0) {
      onDiag?.(
        `RILEVAMENTO concluso in ${Date.now() - t0} ms, ${attempt} tentativi, ` +
          `${probeOpens} file aperti in totale, ${(probeBytes / 1024).toFixed(0)} KB letti`
      )
      return hits
    }
    if (Date.now() >= deadline) {
      onDiag?.(
        `RILEVAMENTO fallito dopo ${Date.now() - t0} ms, ${attempt} tentativi, ` +
          `${probeOpens} file aperti`
      )
      return []
    }
    onStatus?.(t('stato.ricercaDiscoTentativo', { tentativo: attempt }))
    await sleep(RETRY_INTERVAL_MS)
  }
}
