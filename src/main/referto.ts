/**
 * La finestra del referto PDF.
 *
 * Un referto si apre in una **finestra propria**, figlia della principale e non modale, che carica
 * l'URL `dicomfs://<chiave>/<percorso>?documento=pdf` e lo lascia al visualizzatore PDF di Chromium,
 * che è già nell'eseguibile: niente librerie nuove, niente canvas, e la CSP della pagina principale
 * non si tocca. La finestra ha `sandbox: true`, `contextIsolation: true`, **nessun preload** e
 * **nessun `plugins: true`**: una prova preliminare ha mostrato che con Electron 44 il
 * visualizzatore rende un `application/pdf` servito da uno schema privilegiato proprio senza il
 * flag, che quindi non si mette. Un referto non ha link che valga la pena seguire: la navigazione
 * è negata e `window.open` risponde `deny` (nessun `openExternal`).
 *
 * Una finestra sola, riusata: aprire un secondo referto sostituisce il primo. Si chiude a «Chiudi»,
 * alla revoca della radice da cui viene, all'uscita, e se il caricamento fallisce — con l'esito
 * riferito alla barra di stato dal canale `referto:esito`. Privacy fra pazienti: dopo «Chiudi» non
 * deve restare sullo schermo il referto del paziente precedente, per la stessa ragione per cui
 * `dicomfs://` risponde 403.
 *
 * Né il titolo del referto né il nome del paziente entrano nel registro o nel titolo della finestra:
 * il titolo lo scrive il masterizzatore e può essere il cognome. Il titolo della finestra è
 * fisso, `Referto · Lastra`, e `page-title-updated` è negato perché altrimenti Chromium lo
 * sostituirebbe con quello del PDF nella barra delle applicazioni di Windows.
 *
 * Proprietario dello stato: `finestra` (la sola finestra), la radice da cui viene e il caricamento
 * corrente (`caricamenti`: ogni apertura ha una generazione, e un esito tardivo di un referto
 * precedente non chiude quello aperto dopo).
 * Dipendenze ammesse: `electron` (BrowserWindow, screen), `node:fs`, `node:path`, `./window`,
 * `./diagnostics`, `./dicomfs-guard`, `./referto-caricamento`, `../shared/ipc`. Nessun effetto all'importazione.
 */
import { BrowserWindow, screen } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { diagLine } from './diagnostics'
import { SEGMENTI_TITOLO_REFERTO, type RegistroAperture } from './dicomfs-guard'
import { CaricamentoCorrente } from './referto-caricamento'
import { registraScreenshotAutorun, variabileDiProva } from './variabili-prova'
import { getWindow } from './window'
import { IPC, type DocumentEvent, type DocumentOpenResult } from '../shared/ipc'
import { linguaCorrente, t } from '../shared/testi'

// L'attesa fra `did-finish-load` e la cattura in autorun: a 0 ms `capturePage()` fotografa il
// visualizzatore vuoto (14,7 KB nella prova preliminare), da 300 ms il PDF reso. 600 ms danno il margine.
const ATTESA_CATTURA_MS = 600
const NOME_CATTURA = '21-referto.png'

/** Il testo in barra di stato per ogni motivo di rifiuto della guardia (che nel registro resta com'è). */
// fuori catalogo: le chiavi sono gli identificativi dei motivi di `dicomfs-guard.ts`
const MOTIVO_RIFIUTO = {
  'chiave sconosciuta': 'referto.motivo.chiaveSconosciuta',
  'fuori radice': 'referto.motivo.fuoriRadice',
  'radice revocata': 'referto.motivo.radiceRevocata',
  'studio chiuso': 'referto.motivo.studioChiuso'
} as const

let finestra: BrowserWindow | null = null
/** Il caricamento di cui si accettano gli esiti: finestra, generazione e URL. */
const caricamenti = new CaricamentoCorrente<BrowserWindow>()
/** Radice (risolta) del disco da cui viene il referto aperto: serve alla revoca mirata. */
let radiceDellaFinestra: string | null = null
/** La richiesta del renderer che ha aperto il referto corrente, riportata in ogni evento. */
let richiestaFinestra: string | undefined
/** Perché la finestra si sta chiudendo, se a deciderlo è stato il main; altrimenti l'utente. */
let motivoChiusura: string | null = null
/** In autorun la cattura si fa una volta sola per sessione: i referti aperti dopo non la ripetono. */
let catturaAutorunFatta = false
/**
 * Dimensione del PNG del visualizzatore **vuoto**, preso subito dopo `did-finish-load` (a 0 ms la
 * prova preliminare ha visto il visualizzatore senza il PDF). È il termine di paragone dell'autorun: una
 * soglia assoluta in byte non regge, perché il PNG dipende dalla scala (1800×1744 contro 900×872),
 * mentre il rapporto fra reso e vuoto sulla stessa finestra no.
 */
let byteVuotoAutorun: number | null = null

/** Solo per l'autorun: i byte del PNG del visualizzatore vuoto, se è stato fotografato. */
export function bytesVisualizzatoreVuoto(): number | null {
  return byteVuotoAutorun
}

function avvisa(e: DocumentEvent): void {
  const principale = getWindow()
  if (principale && !principale.isDestroyed() && !principale.webContents.isDestroyed()) {
    principale.webContents.send(IPC.documentEvent, richiestaFinestra === undefined ? e : { ...e, richiesta: richiestaFinestra })
  }
}

/** Dimensioni della finestra: 900×1000, o l'80 % dello schermo se questo è più piccolo. */
function dimensioni(): { width: number; height: number } {
  const area = screen.getPrimaryDisplay().workAreaSize
  return { width: Math.min(900, Math.round(area.width * 0.8)), height: Math.min(1000, Math.round(area.height * 0.8)) }
}

function creaFinestra(): BrowserWindow {
  const principale = getWindow()
  const win = new BrowserWindow({
    ...dimensioni(),
    parent: principale && !principale.isDestroyed() ? principale : undefined,
    modal: false,
    show: false,
    title: t('referto.titoloFinestra'),
    backgroundColor: '#ffffff',
    autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false }
  })
  win.setMenuBarVisibility(false)
  if (process.env.DVIEW_AUTORUN) win.webContents.setBackgroundThrottling(false)

  // Il titolo resta quello nostro: il visualizzatore PDF prova a mettere il titolo del documento.
  win.on('page-title-updated', (e) => e.preventDefault())
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.once('ready-to-show', () => win.show())

  // Una risposta HTTP non riuscita (403, 409, 413, 415...) **non** è un `did-fail-load`: Chromium
  // ne mostra il corpo come una pagina qualunque. Lo stato si legge da `did-navigate`.
  win.webContents.on('did-navigate', (_e, url, httpResponseCode) => {
    if (httpResponseCode >= 400 && caricamenti.consente(win, url)) fallita(win, httpResponseCode)
  })
  // -3 (ERR_ABORTED) è la navigazione precedente fermata dalla successiva: aprire un secondo
  // referto sostituisce il primo, e non è un guasto.
  win.webContents.on('did-fail-load', (_e, codice, _descrizione, url, isMainFrame) => {
    if (!isMainFrame || codice === -3 || !caricamenti.consente(win, url)) return
    fallita(win, codice)
  })
  win.webContents.on('did-finish-load', () => {
    if (finestra !== win || motivoChiusura !== null || !caricamenti.consente(win)) return
    if (process.env.DVIEW_AUTORUN) {
      const finestre = BrowserWindow.getAllWindows().length
      avvisa({ esito: 'aperta', finestre })
      console.log(`REFERTO-FINESTRE: ${finestre} aperte (principale compresa)`)
      void catturaAutorun(win)
    } else avvisa({ esito: 'aperta' })
  })

  win.on('closed', () => {
    // `closed` arriva anche per le finestre già sostituite: conta solo quella corrente.
    if (finestra !== win) return
    finestra = null
    caricamenti.annulla()
    radiceDellaFinestra = null
    const motivo = motivoChiusura ?? 'utente'
    motivoChiusura = null
    diagLine(`REFERTO: finestra chiusa (${motivo})`)
    avvisa({ esito: 'chiusa', motivo })
  })
  return win
}

/**
 * Il caricamento di `win` è fallito: lo si dice alla barra di stato e la finestra si chiude. Chi chiama
 * ha già verificato che l'esito sia del caricamento corrente; qui si ricontrolla che la finestra
 * sia ancora quella del referto aperto, perché `finestra` è globale e un'altra potrebbe averla
 * sostituita.
 */
function fallita(win: BrowserWindow, codice: number | string): void {
  if (finestra !== win || win.isDestroyed() || motivoChiusura !== null) return
  avvisa({ esito: 'fallita', codice })
  chiudiReferto(`errore ${codice}`)
}

/**
 * Solo in autorun: dopo `did-finish-load` + 600 ms fotografa la finestra in `DVIEW_SHOT_DIR` e lo
 * dice in console. Il PNG del PDF reso pesa molto più del visualizzatore vuoto: è il controllo
 * che l'autorun fa per sapere che il PDF si è visto davvero.
 */
async function catturaAutorun(win: BrowserWindow): Promise<void> {
  const dir = variabileDiProva('DVIEW_SHOT_DIR')
  if (!dir || catturaAutorunFatta) return
  catturaAutorunFatta = true
  // Electron 45: con il visualizzatore PDF `did-finish-load` arriva prima di `ready-to-show`, e
  // `capturePage()` di una finestra non ancora mostrata rifiuta con «UnknownVizError» (la 44 dava
  // un'immagine bianca, che era il «vuoto»). Si aspetta `show` (o la chiusura): appena mostrata la
  // finestra ha ancora il visualizzatore senza il PDF (prova isolata, tre ripetizioni su
  // tre: 12,8 KB subito dopo `show`, 32,3 KB da 300 ms).
  if (!win.isVisible()) {
    await new Promise<void>((r) => {
      win.once('show', () => r())
      win.once('closed', () => r())
    })
  }
  if (finestra !== win || win.isDestroyed()) {
    console.log('REFERTO-FINESTRA: chiusa prima della cattura')
    return
  }
  byteVuotoAutorun = (await win.webContents.capturePage()).toPNG().length
  await new Promise((r) => setTimeout(r, ATTESA_CATTURA_MS))
  if (finestra !== win || win.isDestroyed()) {
    console.log('REFERTO-FINESTRA: chiusa prima della cattura')
    return
  }
  const immagine = await win.webContents.capturePage()
  const { width, height } = immagine.getSize()
  await fs.promises.mkdir(dir, { recursive: true })
  await fs.promises.writeFile(path.join(dir, NOME_CATTURA), immagine.toPNG())
  registraScreenshotAutorun(path.join(dir, NOME_CATTURA))
  console.log(`REFERTO-FINESTRA: ${width}×${height} caricata`)
  console.log(`REFERTO-PNG: vuoto ${byteVuotoAutorun} byte, reso ${immagine.toPNG().length} byte`)
}

/**
 * Apre il referto `filePath` della chiave `chiave`. Il controllo è quello del protocollo:
 * chiave registrata, file dentro la radice della chiave, radice ancora autorizzata. Un rifiuto
 * torna al renderer con il motivo; il resto — volume, UID, MIME — lo decide `dicomfs://` quando la
 * finestra chiede l'URL, e un esito non riuscito arriva come evento `fallita`.
 */
export function apriReferto(
  chiave: string,
  filePath: string,
  aperture: RegistroAperture,
  radiciAutorizzate: Iterable<string>,
  richiesta?: string
): DocumentOpenResult {
  const esito = aperture.consenti(chiave, filePath, radiciAutorizzate)
  if (esito.esito === 'rifiuto') {
    diagLine(`REFERTO: apertura rifiutata (${esito.motivo})`)
    // Il motivo resta un identificativo nel registro; in barra di stato va il testo del catalogo.
    return { esito: 'rifiutata', motivo: t(MOTIVO_RIFIUTO[esito.motivo]) }
  }
  // La finestra è una: si riusa se c'è, e il referto nuovo sostituisce il vecchio.
  const nuova = finestra === null || finestra.isDestroyed()
  const win: BrowserWindow = nuova || finestra === null ? creaFinestra() : finestra
  finestra = win
  // Una finestra nuova comincia da capo: il motivo di chiusura della precedente (distrutta da
  // «Chiudi» con la `closed` ancora in volo) non deve far ignorare gli esiti di questa.
  motivoChiusura = null
  if (!nuova) {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
  radiceDellaFinestra = esito.apertura.root
  richiestaFinestra = richiesta
  diagLine(nuova ? 'REFERTO: finestra aperta' : 'REFERTO: finestra riusata per un altro referto')
  // Il segmento finale è il titolo che il visualizzatore mostra in barra (vedi `parseDicomfsUrl`).
  const url = `dicomfs://${chiave}/${encodeURIComponent(filePath)}/${SEGMENTI_TITOLO_REFERTO[linguaCorrente()]}?documento=pdf`
  caricamenti.avvia(win, url)
  win.loadURL(url).catch(() => {
    // L'esito vero arriva da `did-fail-load` e `did-navigate`: qui `loadURL` rigetta anche per la
    // navigazione fermata da un'apertura successiva, che non è un guasto.
  })
  return { esito: 'aperta' }
}

/** Chiude la finestra del referto, se c'è. `motivo` va nel registro: «Chiudi», «revoca», «uscita», «errore NNN». */
export function chiudiReferto(motivo: string): void {
  if (!finestra || finestra.isDestroyed()) return
  motivoChiusura = motivo
  // Nessun esito è più atteso: quelli già in volo per questo caricamento non devono toccare il prossimo.
  caricamenti.annulla()
  // `destroy()` e non `close()`: dopo «Chiudi» il referto del paziente precedente non deve poter
  // restare sullo schermo per nessuna ragione, nemmeno un gestore di `close` che lo trattenga.
  finestra.destroy()
}

/** La radice è stata revocata: se il referto aperto viene da lì, la finestra si chiude. */
export function chiudiRefertoDiRadice(radice: string): void {
  if (radiceDellaFinestra !== null && radiceDellaFinestra === path.resolve(radice)) chiudiReferto('revoca')
}
