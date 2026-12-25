import { app, BrowserWindow, clipboard, dialog, ipcMain, net, protocol, session, shell } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { withIoRetry } from './scanner'
import { findDicomMedia, warmUpDriveEnumeration } from './media'
import { autorunDirs, createWindow, getWindow } from './window'
import { comandoCancello, contaRichiesta, contaRisposta, passaCancello } from './autorun-cancelli'
import { rigaMemorieAllaChiusura } from './chiusura-memorie'
import { isAllowedIn, isInside } from './path-guard'
import { leggiPercorsiChiusura, manopoleGuardia, MOTIVO_STUDIO_CHIUSO, parseDicomfsUrl } from './dicomfs-guard'
import {
  aperture,
  resetSessione,
  rifiutoStudioChiusoAlPrimoControllo,
  rigaStudioChiuso,
  rispostaFallita,
  richiesteInVolo,
  scansioniInCorso,
  provaServizio,
  serviDicomfs,
  sessione,
  ultimoRilascioDicomfs,
  withCors
} from './dicomfs'
import { creaCicloEsportazione, NOMI_MANOPOLE_ESPORTAZIONE, provaEsportazione, type ManopoleEsportazioneApp } from './esporta-ciclo'
import { alterazioneDestinazione, avvolgiDestinazione, avvolgiSorgente } from './esporta-autorun'
import { ioDestinazioneFs } from './esporta-scrittura'
import { comandoProvaEsporta } from './esporta-prova'
import type { LetturaIO } from './esporta-lettura'
import {
  ammettiChiusuraStudio,
  confermaChiusuraStudio,
  decidiChiudi,
  leggiRichiestaChiudi,
  leggiRichiestaChiusuraStudio,
  nuovoStatoMain,
  registraSessione,
  type EsitoChiudi,
  type EsitoChiusuraStudio,
  type ManopoleProtocollo
} from '../shared/protocollo-chiusura'
import { cancelScan, isScanCancelled, provaScansione, runScan } from './scan-runner'
import { radicePerRegistro } from '../shared/percorso-registro'
import { redigiPercorsi } from './registro-redazione'
import { apriReferto, bytesVisualizzatoreVuoto, chiudiReferto, chiudiRefertoDiRadice } from './referto'
import { cartellaRegistro, diagLine, flushDiagnostics, initDiagnostics, mb, righeDopoMarca, stopDiagnostics } from './diagnostics'
import { IPC, MAX_PERCORSI_CHIUSURA, MAX_VOCI_ESPORTAZIONE, type CaptureRect, type DatiSegnalazione, type DocumentOpenResult, type EsitoVersione, type MediaAction } from '../shared/ipc'
import { chiudiMisuraGrafica, iniziaMisuraGrafica, osservaProcessi } from './registro-grafica'
import { INDIRIZZO_SEGNALAZIONI, leggiTestiLegali, mailtoSegnalazione, righeTecniche } from './informazioni'
import { impostaLingua, linguaCorrente, t } from '../shared/testi'
import { argomentiLingua, linguaDiProva, scegliLingua } from '../shared/lingua'
import { cercaVersioneNuova, INDIRIZZI_GUIDA } from './versione-nuova'
import { registraScreenshotAutorun, variabileDiProva } from './variabili-prova'

// Percorsi consentiti al protocollo dicomfs: solo le cartelle aperte esplicitamente dall'utente.
const allowedRoots = new Set<string>()

/**
 * Avvii di `dicom:scan-start` in corso, dall'ingresso del gestore a ogni sua
 * uscita (lo `stat` della radice dura secondi su un CD e prima non era contato). Insieme alle
 * scansioni in corso decide `chiusuraAmmessa`.
 */
let avviiInCorso = 0

/**
 * La sola condizione di sicurezza del main per una chiusura di studio: nessun avvio né scansione
 * in corso, cioè nessuna attività che tocchi le aperture. Un ingresso che non ha ancora avviato
 * una scansione, quando la avvierà, avrà una chiave nuova.
 */
function chiusuraAmmessa(): boolean {
  return avviiInCorso === 0 && scansioniInCorso() === 0
}

/** Lo stato del protocollo di chiusura (`shared/protocollo-chiusura.ts`): sessione, generazione, operazioni. */
const statoChiusura = nuovoStatoMain()

/** Manopole del protocollo per i passi rossi dell'autorun; in produzione restano spente. */
const manopoleProtocollo: ManopoleProtocollo = {}

/**
 * L'esportazione di uno studio. La logica sta in `esporta-ciclo.ts` (riserva, ingressi,
 * annullamenti, uscita) e nel motore (`esporta.ts`); qui si cablano i dischi, il dialogo, la finestra
 * e i contatori, e i gestori IPC chiamano una riga ciascuno. Sotto `DVIEW_AUTORUN` i dischi e il
 * dialogo si sostituiscono con `provaEsportazione` e si avvolgono di cancelli (`esporta-autorun.ts`).
 */
const manopoleEsportazione: ManopoleEsportazioneApp = {}
const realpathNativo = promisify(fs.realpath.native)
const ioSorgente: LetturaIO = {
  open: (p) => fs.promises.open(p, 'r'),
  statDev: async (p) => (await fs.promises.stat(p)).dev,
  realpath: (p) => realpathNativo(p)
}
const cancelloEsporta = (nome: string, percorso: string): Promise<void> => passaCancello(nome, 0, percorso)
const inProva = (): typeof provaEsportazione | null => (process.env.DVIEW_AUTORUN ? provaEsportazione : null)
// Solo per i test: le radici autorizzate, per riferimento (un ingresso rifiutato non deve lasciarne una).
if (process.env.DVIEW_AUTORUN) provaEsportazione.radici = allowedRoots

const esportazione = creaCicloEsportazione({
  registro: aperture,
  radici: allowedRoots,
  stato: statoChiusura,
  finestra: () => {
    const w = getWindow()
    return w && !w.isDestroyed() && !w.webContents.isDestroyed() ? w.webContents.id : null
  },
  invia: (e) => {
    const w = getWindow()
    if (w && !w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send(IPC.exportProgress, e)
  },
  scegliCartella: async () => {
    if (process.env.DVIEW_AUTORUN && !provaEsportazione.dialogoVero) {
      // Nessun dialogo su una macchina senza nessuno davanti: la cartella la dà il passo (`destinazioneEsporta`).
      await passaCancello('esporta-dialogo', 0, 'dialogo')
      await provaEsportazione.inDialogo?.()
      return provaEsportazione.destinazione ?? undefined
    }
    const win = getWindow()
    if (!win) return undefined
    const res = await dialog.showOpenDialog(win, {
      title: t('esporta.dialogo.titolo'),
      properties: ['openDirectory', 'createDirectory']
    })
    return res.canceled || res.filePaths.length === 0 ? undefined : res.filePaths[0]
  },
  get io() {
    const base = inProva()?.io ?? ioSorgente
    return process.env.DVIEW_AUTORUN ? avvolgiSorgente(base, cancelloEsporta) : base
  },
  get dest() {
    const base = inProva()?.dest ?? ioDestinazioneFs
    return process.env.DVIEW_AUTORUN ? avvolgiDestinazione(base, cancelloEsporta) : base
  },
  retry: (op, isCancelled, onRetry) => withIoRetry(op, isCancelled, onRetry),
  segnali: {
    richiesteInVolo,
    avviiInCorso: () => avviiInCorso,
    scansioniInCorso,
    ultimoRilascioRichieste: ultimoRilascioDicomfs
  },
  diag: diagLine,
  nuovoUuid: () => inProva()?.nuovoUuid?.() ?? crypto.randomUUID(),
  nuovoId: () => inProva()?.nuovoId?.() ?? crypto.randomUUID(),
  errore: (err) => console.error('ESPORTAZIONE: errore imprevisto del motore', err),
  mostra: (percorso) => {
    // Sotto autorun non si apre il Finder: si registra il percorso per il passo.
    const prova = inProva()
    if (prova) (prova.mostrato ??= []).push(percorso)
    else shell.showItemInFolder(percorso)
  },
  manopole: manopoleEsportazione,
  massimoVoci: MAX_VOCI_ESPORTAZIONE,
  get attesaMassimaMs() {
    return inProva()?.attesaMassimaMs
  },
  get path() {
    return inProva()?.path
  },
  get insensibile() {
    return inProva()?.insensibile
  },
  get soglie() {
    return inProva()?.soglie
  },
  get tempo() {
    return inProva()?.tempo
  }
})

/**
 * Solo autorun: quante prossime letture dell'avvio rigettare (`CHIUDI-STUDIO-AVVIO`). La prova
 * isolata la arma dall'ambiente, perché la prima lettura parte prima di qualunque scenario.
 */
let avvioDaRifiutare = /(^|;)solo=chiusura-isolata\/AVVIO(\/|;|$)/.test(process.env.DVIEW_AUTORUN ?? '') ? 1 : 0

/** Solo autorun (`-RICARICA`): la fase della prova, che sopravvive al ricaricamento della finestra. */
let faseAutorun = 0

// La chiave diventa l'host dell'URL `dicomfs://`: se ne accetta solo la forma che il renderer
// genera, perché un host arbitrario arriverebbe al parser degli URL di Chromium.
const SCAN_ID_FORMA = /^scan-[0-9a-f-]{8,64}$/

function isAllowed(filePath: string): boolean {
  return isAllowedIn(allowedRoots, filePath)
}

/**
 * Cartella temporanea di ripiego per `userData`, da cancellare all'uscita. Vale `null` quando
 * il ripiego non è scattato, cioè nel caso normale in cui si scrive accanto all'eseguibile.
 */
let userDataFallbackDir: string | null = null
/** La cartella `data/` non si può scrivere: ciò che si sceglie non resta, qualunque sia il ripiego. */
let datiNonScrivibili = false

// App portatile: i dati utente vivono accanto all'eseguibile (chiavetta USB), mai sul PC ospite.
// Non su macOS: l'eseguibile sta dentro Lastra.app, e scriverci invalida la firma del pacchetto
// (i processi figli di Electron vengono uccisi). Lì vale la cartella dati standard di Electron.
if (app.isPackaged && process.platform !== 'darwin') {
  try {
    const dataDir = path.join(path.dirname(app.getPath('exe')), 'data')
    fs.mkdirSync(dataDir, { recursive: true })
    fs.accessSync(dataDir, fs.constants.W_OK)
    app.setPath('userData', dataDir)
  } catch {
    datiNonScrivibili = true
    // Chiavetta in sola lettura. Il commento precedente diceva che restando sul default di
    // Electron si finiva "su un profilo temporaneo del sistema": è falso, il default è
    // `%APPDATA%\Lastra` sul PC ospite, cioè una cartella che resta lì dopo l'uscita con
    // dentro cache, cookie e Local Storage della sessione — su un PC che non è dell'utente e
    // in aperta contraddizione con la promessa "nessuna installazione, nessuna scrittura fuori
    // dalla propria cartella". Ci si sposta perciò su una cartella temporanea propria (il PID
    // la separa da un'altra copia di Lastra aperta insieme) e la si rimuove a `will-quit`.
    try {
      const tmpDir = path.join(app.getPath('temp'), `lastra-${process.pid}`)
      fs.mkdirSync(tmpDir, { recursive: true })
      app.setPath('userData', tmpDir)
      app.setPath('sessionData', tmpDir)
      userDataFallbackDir = tmpDir
    } catch {
      // Nemmeno la temporanea di sistema è scrivibile: non resta che il default di Electron.
    }
  }
}

// `bypassCSP` non c'è più su nessuno dei due schemi: era un permesso di scavalcare la Content
// Security Policy dichiarata in `index.html`, cioè di rendere muta la difesa che deve fermare uno
// script iniettato attraverso un tag di un DICOM malformato. Non serviva a niente, perché la CSP
// autorizza già entrambi gli schemi per suo conto (`'self'` è `app://`, e `dicomfs:` è elencato
// in `connect-src`): l'unico effetto era togliere la rete di sicurezza senza guadagnare accesso.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  },
  {
    scheme: 'dicomfs',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true
    }
  }
])


/** Una ricerca di "Apri CD" è in corso: una seconda non parte. */
let mediaSearchInFlight = false

/**
 * Risposta di riserva per l'autorun: nessun dialogo può restare aperto su una macchina senza
 * nessuno davanti. Vale "Aggiungi" per non cambiare lo scenario esistente; il passo che prova
 * "Chiudi e apri il disco" la imposta per la sola richiesta successiva.
 */
let autorunMediaAction: MediaAction | 'annulla' | null = null
/** Le radici di «Apri CD» con cui l'autorun è partito, per la manopola `radiciDisco`. */
const radiciDiscoIniziali = variabileDiProva('DVIEW_MEDIA_ROOTS')

/** Il dialogo di "Apri CD" con studi già aperti, a parte perché l'autorun ne legge i testi (`autorun:testi`) senza mostrarlo. */
const dialogoDiscoTrovato = (etichetta: string): Electron.MessageBoxOptions => ({
  type: 'question',
  title: t('dialogo.discoTrovato.titolo'),
  message: t('dialogo.discoTrovato.messaggio', { etichetta }),
  detail: t('dialogo.discoTrovato.dettaglio'),
  buttons: [t('dialogo.discoTrovato.chiudiEApri'), t('dialogo.discoTrovato.aggiungi'), t('dialogo.annulla')],
  defaultId: 0,
  cancelId: 2,
  noLink: true
})

/**
 * "Apri CD" con studi già aperti. Tre tasti, "Chiudi e apri il disco" predefinito: è il
 * caso normale (disco del paziente successivo), mentre il confronto fra due CD è la scelta
 * esplicita. In autorun non si mostra niente.
 */
async function chiediAzioneDisco(etichetta: string): Promise<MediaAction | 'annulla'> {
  if (process.env.DVIEW_AUTORUN) {
    const azione = autorunMediaAction ?? 'aggiungi'
    autorunMediaAction = null
    return azione
  }
  const win = getWindow()
  if (!win) return 'annulla'
  const res = await dialog.showMessageBox(win, dialogoDiscoTrovato(etichetta))
  return res.response === 0 ? 'chiudi' : res.response === 1 ? 'aggiungi' : 'annulla'
}

// Solo per i test: `gc()` esposto al renderer, per misurare l'heap dopo «Chiudi».
if (process.env.DVIEW_AUTORUN) app.commandLine.appendSwitch('js-flags', '--expose-gc')
// Alla seconda caduta ravvicinata del processo grafico Chromium nega WebGL alla pagina fino al riavvio (visto in prova il
// 25 dic 2026), e il recupero non avrebbe più un contesto da cui ripartire. Quante volte riprovare lo decide Lastra
// (`viewer/recupero.ts`: alla terza caduta si ferma). Si può chiamare solo prima di `ready`.
app.disableDomainBlockingFor3DAPIs?.()

// Solo per i test: dopo tre cadute del processo grafico Chromium passerebbe al disegno software, e i passi `GPU-CADUTA`
// ne provocano di più. Fuori dall'autorun resta com'è.
if (process.env.DVIEW_AUTORUN) app.commandLine.appendSwitch('disable-gpu-process-crash-limit')

// Cloudflare, che serve lastra.cc, chiede ai browser di segnalare a un suo indirizzo le richieste andate male, e Chromium
// lo farebbe da sé anche per il controllo di versione (visto nel registro di rete del pacchetto, 26 dic 2026). Lastra parla
// solo con lastra.cc: la funzione si spegne. Vale solo prima di `ready`.
app.commandLine?.appendSwitch('disable-features', 'NetworkErrorLogging')

app.whenReady().then(() => {
  initDiagnostics()
  osservaProcessi()

  // La lingua e il formato delle date si scelgono qui, una volta. `getLocale()` e
  // `getSystemLocale()` rispondono solo da `ready` in poi; nessun testo del main si legge prima.
  const scelta = process.env.DVIEW_AUTORUN
    ? linguaDiProva(variabileDiProva('DVIEW_LINGUA'))
    : scegliLingua(app.getLocale(), app.getSystemLocale())
  impostaLingua(scelta.lingua)
  diagLine(`lingua: ${scelta.lingua}, date nel formato ${scelta.regione}`)

  // La prima enumerazione delle unità costa l'avvio a freddo di PowerShell, che su un PC reale
  // superava il limite in 7 aperture su 25. Farla una volta in background all'avvio scalda
  // PowerShell per quando l'utente preme "Apri CD"; il risultato si butta.
  if (process.platform === 'win32' && !variabileDiProva('DVIEW_MEDIA_ROOTS')) {
    void warmUpDriveEnumeration(diagLine)
  }

  // Serve il bundle del renderer (i worker ES dei codec WASM non partono da file://)
  protocol.handle('app', (request) => {
    const url = new URL(request.url)
    let rel = decodeURIComponent(url.pathname)
    if (rel === '/' || rel === '') rel = '/index.html'
    const base = path.join(__dirname, '../renderer')
    const target = path.normalize(path.join(base, rel))
    // Stesso contenimento di dicomfs://, e per la stessa ragione: `startsWith` su stringhe
    // considera contenuta anche una cartella sorella il cui nome estende la radice.
    if (!isInside(base, target)) return new Response('forbidden', { status: 403 })
    return net.fetch(pathToFileURL(target).toString()).then(withCors)
  })

  // Serve i file DICOM al loader del renderer, in sola lettura, solo alle chiavi di apertura
  // registrate e solo dentro la radice di quella chiave. Anche i
  // rifiuti portano l'intestazione CORS: senza, l'XHR del loader vedrebbe stato 0 e il renderer
  // non potrebbe distinguere un 409 "disco cambiato" da un guasto qualunque.
  protocol.handle('dicomfs', (request) => {
    const richiesta = parseDicomfsUrl(request.url)
    // fuori catalogo: motivo per il registro, il renderer vede solo lo stato HTTP
    if (!richiesta) return withCors(rispostaFallita(403, 'URL non valido', undefined, ''))
    const esito = aperture.consenti(richiesta.chiave, richiesta.filePath, allowedRoots)
    if (esito.esito === 'rifiuto') {
      // Il rifiuto per studio chiuso si conta senza scrivere il percorso.
      if (esito.motivo === MOTIVO_STUDIO_CHIUSO) return withCors(rifiutoStudioChiusoAlPrimoControllo())
      return withCors(
        rispostaFallita(esito.status, esito.motivo, aperture.get(richiesta.chiave), richiesta.filePath, 'forbidden')
      )
    }
    const risposta = serviDicomfs(richiesta.chiave, richiesta.filePath, esito.apertura, allowedRoots, richiesta.documento === true)
    if (!process.env.DVIEW_AUTORUN) return risposta.then(withCors)
    // Solo per i test: conteggio delle richieste ammesse e cancello sulla risposta
    // già decisa, dopo l'ultimo ricontrollo del gestore.
    contaRichiesta()
    return risposta
      .then(async (r) => {
        contaRisposta(r.status)
        await passaCancello('dicomfs', r.status, richiesta.filePath)
        return r
      })
      .then(withCors)
  })

  ipcMain.handle(IPC.openDirectory, async () => {
    const win = getWindow()
    if (!win) return null
    // Con un'esportazione riservata nessuna cartella si apre, né si comincia a scegliere
    // (rifiuto prima di ogni attesa) né si autorizza dopo la scelta (`autorizza` ricontrolla).
    const ingresso = esportazione.ingresso()
    if (!ingresso) throw new Error(t('errore.esportazioneInCorso'))
    try {
      const res = await dialog.showOpenDialog(win, {
        title: t('dialogo.apriCartella.titolo'),
        properties: ['openDirectory']
      })
      if (res.canceled || res.filePaths.length === 0) return null
      const root = path.resolve(res.filePaths[0])
      if (!ingresso.autorizza(root)) throw new Error(t('errore.esportazioneInCorso'))
      return root
    } finally {
      ingresso.fine()
    }
  })

  // Un file trascinato apre la sua cartella madre.
  ipcMain.handle(IPC.openDroppedPath, async (_e, dropped: string): Promise<string> => {
    const ingresso = esportazione.ingresso()
    if (!ingresso) throw new Error(t('errore.esportazioneInCorso'))
    try {
      const resolved = path.resolve(dropped)
      // Solo per i test: cancello sullo `stat` del trascinamento (`ESPORTA-INGRESSI`).
      // fuori catalogo: etichetta del cancello di prova
      await passaCancello('trascinamento-stat', 0, 'trascinamento')
      const st = await fs.promises.stat(resolved)
      const root = st.isDirectory() ? resolved : st.isFile() ? path.dirname(resolved) : null
      if (!root) throw new Error(t('errore.trascinatoNonValido'))
      if (!ingresso.autorizza(root)) throw new Error(t('errore.esportazioneInCorso'))
      diagLine(`TRASCINAMENTO: ${radicePerRegistro(dropped)} → ${radicePerRegistro(root)}`)
      return root
    } finally {
      ingresso.fine()
    }
  })
  // Fine dell'apertura da percorso.

  // Avvia la scansione e ritorna subito: istanze, avanzamento e riepilogo finale viaggiano
  // per eventi. La risposta di questa invoke dice solo che la scansione è partita.
  ipcMain.handle(IPC.scanStart, async (event, dirPath: string, scanId: string) => {
    // A esportazione riservata nessuna scansione parte (rifiuto prima di ogni attesa).
    if (esportazione.avvioRifiutato()) throw new Error(t('errore.esportazioneInCorso'))
    // L'avvio conta dall'ingresso a ogni uscita; `runScan` segna la scansione in corso in
    // modo sincrono prima di restituire, quindi fra i due contatori non c'è un buco.
    avviiInCorso++
    try {
      return await avviaScansione(event, dirPath, scanId)
    } finally {
      avviiInCorso--
    }
  })

  async function avviaScansione(event: Electron.IpcMainInvokeEvent, dirPath: string, scanId: string): Promise<void> {
    const root = path.resolve(dirPath)
    if (!isAllowed(root)) throw new Error(t('errore.cartellaNonAutorizzata'))
    if (typeof scanId !== 'string' || !SCAN_ID_FORMA.test(scanId)) throw new Error(t('errore.idScansioneNonValido'))
    // Una chiave non si riusa mai, nemmeno revocata.
    if (aperture.chiaveUsata(scanId)) throw new Error(t('errore.idScansioneNonValido'))
    // Identità del volume all'apertura: ogni richiesta `dicomfs://` di questa scansione la
    // confronterà con il volume del file. Lo `stat` ritenta come lo scanner: un disco appena
    // inserito può non rispondere al primo colpo, e senza identità la scansione non si avvia.
    //
    // Lo `stat` può durare secondi su un CD, e
    // in quel tempo arrivano "Chiudi" (che annulla la scansione e svuota le chiavi) o una revoca.
    // Prima, al ritorno, si registrava la chiave, si **cancellava l'annullamento** e si avviava
    // lo stesso la scansione di un paziente già chiuso. Ora l'attesa è annullabile e dopo si
    // ricontrollano annullamento, chiusure e autorizzazione; l'annullamento non si tocca più.
    const miaChiusura = statoChiusura.generazione
    // Solo per i test: cancello sullo `stat` dell'avvio, per tenere un ingresso in
    // volo quanto serve al passo (`-CONTATORI`, `-SPENTA`, `-RIFIUTO`). Sta prima dell'attesa vera,
    // quindi i ricontrolli che la seguono valgono anche per lui. Senza DVIEW_AUTORUN torna subito.
    await passaCancello('scan-start', 0, `scansione ${scanId}`)
    const annullata = (): boolean => isScanCancelled(scanId) || statoChiusura.generazione !== miaChiusura
    const abbandonata = (): boolean => annullata() || !isAllowed(root)
    let dev: number
    try {
      dev = (await withIoRetry(() => fs.promises.stat(root), abbandonata)).dev
    } catch (err) {
      if (annullata()) {
        diagLine('SCANSIONE non avviata: annullata durante la lettura della radice')
        return
      }
      if (!isAllowed(root)) throw new Error(t('errore.cartellaNonAutorizzata'))
      const code = (err as NodeJS.ErrnoException).code ?? String(err)
      diagLine(`SCANSIONE non avviata: radice illeggibile (${code})`)
      throw new Error(t('errore.cartellaIlleggibile', { codice: code }))
    }
    if (annullata()) {
      // Il renderer ha già chiuso l'attesa di questa scansione con un riepilogo "annullata":
      // non c'è niente da dirgli, e un errore coprirebbe in barra il messaggio della chiusura.
      diagLine('SCANSIONE non avviata: annullata durante la lettura della radice')
      return
    }
    // Radice revocata senza chiusura: il renderer aspetta ancora, e l'errore sblocca l'attesa.
    if (!isAllowed(root)) throw new Error(t('errore.cartellaNonAutorizzata'))
    // La registrazione precede l'avvio: le istanze arrivano al renderer solo dopo, a lotti.
    // Di nuovo qui, atomico con la registrazione: due avvii con la stessa chiave possono aver
    // superato insieme il controllo di prima durante lo `stat`.
    if (!aperture.registra(scanId, root, dev)) throw new Error(t('errore.idScansioneNonValido'))
    // runScan gestisce già i propri errori e manda comunque il riepilogo; questo è l'ultimo
    // paracadute, perché una promessa rigettata qui non avrebbe nessuno a raccoglierla.
    void runScan(event.sender, root, scanId).catch((err) =>
      console.error(`SCAN ${scanId}: errore non gestito`, err)
    )
  }

  ipcMain.handle(IPC.scanCancel, async (_e, scanId: string) => {
    cancelScan(scanId)
  })

  // Rilevamento automatico di un CD/disco DICOM: cerca, autorizza la cartella trovata
  // (stessa logica di dialog:open-directory) e la restituisce al renderer da caricare.
  //
  // `hasStudies` dice se ci sono già studi aperti: allora si chiede che cosa fare del disco
  // trovato. "Apri CD" era additiva come "Apri", ma il gesto è diverso: chi preme "Apri CD" con un
  // paziente aperto nella stragrande maggioranza dei casi ha appena cambiato disco, e il confronto
  // fra due CD è l'eccezione. Nell'uso reale è successo due volte di aprire un secondo disco senza
  // chiudere il primo.
  ipcMain.handle(IPC.openMedia, async (event, hasStudies?: boolean) => {
    const win = getWindow()
    if (!win) return { status: 'none' as const }
    // Una seconda ricerca in parallelo alla prima raddoppia le sonde sulla stessa testina
    // (visto nell'uso reale: "Apri CD" premuto due volte a 12 s di distanza). Il renderer disattiva
    // già il pulsante; questo è il paracadute per ogni altra via.
    if (mediaSearchInFlight) return { status: 'busy' as const }
    // Con un'esportazione riservata il disco non si cerca nemmeno (nessuna sonda sulla testina).
    const ingresso = esportazione.ingresso()
    if (!ingresso) return { status: 'esportazione' as const }
    mediaSearchInFlight = true
    try {
      const exeDir = path.dirname(app.getPath('exe'))
      // La ricerca del disco è tempo che "Apri" non spende: va misurata a parte, o resta
      // impossibile capire se ad andare lenta è la ricerca o l'indicizzazione.
      const t0 = Date.now()
      const candidates = await findDicomMedia(
        exeDir,
        (msg) => {
          if (!event.sender.isDestroyed()) event.sender.send(IPC.mediaStatus, msg)
        },
        diagLine
      )
      const elapsedMs = Date.now() - t0
      // Solo per i test (`-REVOCA-PARZIALE`): la ricerca resta «in corso» finché il passo
      // non la rilascia. Senza DVIEW_AUTORUN torna subito.
      // fuori catalogo: etichetta del cancello di prova
      await passaCancello('apri-cd', 0, 'ricerca del disco')

      if (candidates.length === 0) return { status: 'none' as const }

      let scelto = candidates[0]
      if (candidates.length > 1) {
        const labels = candidates.map((c) => `${c.label} (${c.root})`)
        const res = await dialog.showMessageBox(win, {
          type: 'question',
          title: t('dialogo.piuDischi.titolo'),
          message: t('dialogo.piuDischi.messaggio'),
          buttons: [...labels, t('dialogo.annulla')],
          cancelId: labels.length,
          defaultId: 0,
          noLink: true
        })
        if (res.response >= labels.length) return { status: 'cancelled' as const }
        scelto = candidates[res.response]
      }

      let replace = false
      if (hasStudies === true) {
        const azione = await chiediAzioneDisco(scelto.label)
        diagLine(`APRI CD con studi aperti: scelta "${azione}"`)
        if (azione === 'annulla') return { status: 'cancelled' as const }
        replace = azione === 'chiudi'
      }

      const root = path.resolve(scelto.root)
      // Dopo tutte le attese (ricerca, scelta, domanda) e subito prima dell'autorizzazione.
      if (!ingresso.autorizza(root)) return { status: 'esportazione' as const }
      return { status: 'found' as const, root, elapsedMs, replace, label: scelto.label, asked: hasStudies === true }
    } finally {
      mediaSearchInFlight = false
      ingresso.fine()
    }
  })

  // Chiusura studi: revoca l'accesso a tutte le cartelle aperte.
  // Da qui in poi dicomfs:// risponde 403 su qualunque file del paziente precedente.
  //
  // `keepRoot` serve al solo "Apri CD" con "Chiudi e apri il disco": il disco appena trovato è già autorizzato
  // e la chiusura non deve portarselo via. Si conserva solo se era già autorizzato: il renderer può restringere
  // l'accesso, mai allargarlo. Le chiavi di apertura cadono tutte, anche quelle della radice conservata: la
  // scansione del disco nuovo ne registrerà una sua.
  /**
   * «Chiudi» con il protocollo di `shared/protocollo-chiusura.ts`. Il renderer manda
   * sessione e operazione; il main revoca **una sola volta per operazione** e risponde con
   * l'esito, che il renderer accetta come conferma solo per il «Chiudi» corrente. Sessione,
   * operazioni applicate, revoca e avanzamento della generazione stanno in **un solo blocco
   * sincrono** (`revocaSeDovuto`); i cancelli delle prove stanno prima o dopo, mai in mezzo.
   */
  ipcMain.handle(IPC.closeAll, (_e, keepRoot?: string, memorie?: unknown, comando?: unknown): EsitoChiudi | Promise<EsitoChiudi> =>
    // «Chiudi» in corso per l'ammissione di un'esportazione, e, dopo il punto di conclusione di
    // un'esportazione, la risposta aspetta l'esito del `rename`. La revoca resta nel blocco sincrono.
    esportazione.chiudi((): EsitoChiudi | Promise<EsitoChiudi> => {
      const richiesta = leggiRichiestaChiudi(comando)
      if (!richiesta) {
        diagLine('CHIUSURA: comando non valido, scartato')
        return { esito: 'sostituita' }
      }
      if (!process.env.DVIEW_AUTORUN) return revocaSeDovuto(richiesta, keepRoot, memorie)
      // Solo per i test: cancello prima della decisione e cancello con la risposta trattenuta.
      return passaCancello('close-all-prima', 0, `operazione ${richiesta.operazione}`)
        .then(() => revocaSeDovuto(richiesta, keepRoot, memorie))
        .then(async (r) => {
          await passaCancello('close-all-dopo', 0, `operazione ${richiesta.operazione} ${r.esito}`)
          return r
        })
    })
  )

  function revocaSeDovuto(
    richiesta: { sessione: string; operazione: string },
    keepRoot: unknown,
    memorie: unknown
  ): EsitoChiudi {
    const { revoca, risposta } = decidiChiudi(statoChiusura, richiesta, manopoleProtocollo)
    if (!revoca) {
      diagLine(
        risposta.esito === 'già revocato'
          ? 'CHIUSURA: tentativo ripetuto di un «Chiudi» già applicato, nessuna revoca'
          : 'CHIUSURA: comando di una finestra sostituita, scartato'
      )
      return risposta
    }
    // Un'esportazione in corso si ferma nello stesso blocco sincrono della revoca, col motivo
    // `chiudi`: il lettore guarda `annullo()` prima dell'esito di `consenti`, e il motore non gira in mezzo.
    esportazione.alChiudi()
    const conserva = typeof keepRoot === 'string' ? path.resolve(keepRoot) : null
    const conservata = conserva !== null && allowedRoots.has(conserva)
    allowedRoots.clear()
    aperture.svuota()
    // Il referto aperto è del paziente che si sta chiudendo: non deve restare sullo schermo.
    chiudiReferto('Chiudi') // fuori catalogo: motivo per il registro
    if (conservata && conserva !== null) allowedRoots.add(conserva)
    diagLine(
      'CHIUSURA studi: accesso revocato a tutte le cartelle' +
        (conservata ? ' (conservato il disco appena trovato da "Apri CD")' : '')
    )
    // Riepilogo delle letture di immagini della sessione: il blocco di ogni scansione
    // vede solo quelle fatte a scansione attiva, qui ci sono anche quelle aperte dall'utente dopo.
    const errori = [...sessione.errori.entries()].sort((a, b) => a[0] - b[0])
    diagLine(
      `  letture di immagini della sessione: ${sessione.requests} letture dal disco, ${mb(sessione.bytes)}, ` +
        `${sessione.retries} ritentativi, risposte non riuscite ` +
        (errori.length === 0 ? 'nessuna' : errori.map(([st, n]) => `${st}=${n}`).join(', ')) +
        `, flussi interrotti ${sessione.flussiInterrotti}` +
        `, UID discordanti con l'indice serviti (stesso studio) ${sessione.uidDiscordantiServiti}`
    )
    diagLine(`  ${rigaStudioChiuso()}`)
    // Che cosa è rimasto nelle memorie del renderer dopo lo svuotamento. Solo numeri.
    const riga = rigaMemorieAllaChiusura(memorie)
    if (riga) diagLine(riga)
    resetSessione()
    flushDiagnostics()
    return risposta
  }

  /**
   * La generazione delle aperture e la sessione del renderer, lette all'avvio. La
   * sessione la propone il renderer (`shared/protocollo-chiusura.ts`, `registraSessione`): il
   * main la registra come corrente e i comandi delle finestre precedenti si scartano.
   */
  ipcMain.handle(IPC.generazione, (_e, sessioneProposta: unknown) => {
    if (typeof sessioneProposta !== 'string' || !/^[0-9a-z-]{1,64}$/.test(sessioneProposta)) {
      throw new Error('sessione non valida') // fuori catalogo: il renderer ritenta, l'utente vede l'avviso d'attesa
    }
    if (process.env.DVIEW_AUTORUN && avvioDaRifiutare > 0) {
      avvioDaRifiutare--
      throw new Error('lettura dell\'avvio rifiutata dal banco di prova') // fuori catalogo: solo autorun
    }
    const nuova = statoChiusura.sessione !== sessioneProposta
    const r = registraSessione(statoChiusura, sessioneProposta)
    if (nuova) diagLine(`SESSIONE del renderer registrata (generazione delle aperture ${r.generazione})`)
    return r
  })

  /**
   * Chiusura di un solo studio. Gestore **sincrono** in produzione: guardie, bersagli
   * fissati all'ingresso, guardie ripetute e negazioni nello stesso blocco. In autorun un cancello
   * può sospenderlo dopo il fissaggio dei bersagli, ed è per questo che le guardie si ripetono.
   */
  ipcMain.handle(IPC.closeStudy, (_e, payload: unknown): EsitoChiusuraStudio | Promise<EsitoChiusuraStudio> => {
    // Prima la forma minima e le guardie del
    // protocollo (costano niente), poi i percorsi, che possono essere molti; una richiesta
    // malformata ha un esito suo, distinto dal lettore in moto.
    const prot = leggiRichiestaChiusuraStudio(payload)
    const p = (typeof payload === 'object' && payload !== null ? payload : {}) as { studio?: unknown; percorsi?: unknown }
    if (!prot || typeof p.studio !== 'string' || p.studio.length === 0 || p.studio.length > 4096 || !Array.isArray(p.percorsi)) {
      diagLine('CHIUSURA di uno studio rifiutata: richiesta non valida')
      return { esito: 'invalida' }
    }
    const rifiuto = ammettiChiusuraStudio(statoChiusura, prot, chiusuraAmmessa(), manopoleProtocollo)
    if (rifiuto) {
      diagLine(`CHIUSURA di uno studio rifiutata: ${descriviRifiuto(rifiuto.esito)}`)
      return rifiuto
    }
    const percorsi = leggiPercorsiChiusura(p.percorsi, MAX_PERCORSI_CHIUSURA)
    if (percorsi === null) {
      diagLine('CHIUSURA di uno studio rifiutata: richiesta non valida')
      return { esito: 'invalida' }
    }
    const studio = p.studio
    // Le aperture bersaglio si fissano qui, prima di ogni punto in cui il banco di prova sospende.
    // Con la manopola `senzaGenerazione` si prendono invece al commit.
    const bersagli = manopoleProtocollo.senzaGenerazione ? null : aperture.chiavi()
    const commit = (): EsitoChiusuraStudio => {
      const r2 = confermaChiusuraStudio(statoChiusura, prot, chiusuraAmmessa(), manopoleProtocollo)
      if (r2) {
        diagLine(`CHIUSURA di uno studio rifiutata: ${descriviRifiuto(r2.esito)}`)
        return r2
      }
      const esito = aperture.chiudiStudio(studio, percorsi, bersagli ?? aperture.chiavi())
      // La chiusura **dello studio esportato** ferma l'esportazione; un altro studio non la tocca.
      esportazione.allaChiusuraStudio(studio)
      // Perimetro: la finestra del referto si chiude a ogni chiusura di studio.
      chiudiReferto('chiusura di uno studio') // fuori catalogo: motivo per il registro
      diagLine(`CHIUSURA di uno studio: ${esito.aperture} aperture, ${esito.file} file negati, ${esito.sop} SOP negati`)
      diagLine(`  ${rigaStudioChiuso()}`)
      flushDiagnostics()
      return { esito: 'chiuso', aperture: esito.aperture }
    }
    if (!process.env.DVIEW_AUTORUN) return commit()
    // Due cancelli dei test: prima della mutazione, dopo il fissaggio dei bersagli, e dopo
    // la mutazione con la risposta trattenuta (`-ESITO` 2 e 4).
    return passaCancello('close-study', 0, 'bersagli fissati')
      .then(commit)
      .then(async (r) => {
        await passaCancello('close-study-dopo', 0, `esito ${r.esito}`)
        return r
      })
  })

  function descriviRifiuto(esito: 'occupato' | 'scaduto' | 'sostituita' | 'invalida'): string {
    // fuori catalogo: testi del solo registro
    if (esito === 'occupato') return 'lettore in moto'
    if (esito === 'scaduto') return 'un «Chiudi» è passato in mezzo'
    if (esito === 'invalida') return 'richiesta non valida'
    return 'comando di una finestra sostituita'
  }

  // I quattro messaggi dell'esportazione. La validazione di forma e di mittente è tutta in
  // `esporta-ciclo.ts`; qui il solo cablaggio. Il mittente è l'id del `webContents` che ha scritto.
  ipcMain.handle(IPC.exportStart, (e, richiesta: unknown) => esportazione.avvia(e.sender.id, richiesta))
  ipcMain.handle(IPC.exportStato, (e, id: unknown) => esportazione.stato(e.sender.id, id))
  ipcMain.handle(IPC.exportCorrente, (e) => esportazione.corrente(e.sender.id))
  ipcMain.handle(IPC.exportCancel, (e, id: unknown) => esportazione.annulla(e.sender.id, id))
  ipcMain.handle(IPC.exportMostra, (e, id: unknown) => esportazione.mostra(e.sender.id, id))

  /**
   * Revoca dell'accesso a **una sola** cartella. Serve al renderer per disfare un'apertura che
   * nel frattempo è stata annullata da "Chiudi", e il rimedio che usava prima era `closeAll()`:
   * "Apri CD" può restare in ricerca fino a 8 secondi, e in quella finestra ci sta comodamente
   * un "Chiudi" seguito da un "Apri" su un'altra cartella. Al ritorno del disco il renderer si
   * accorgeva della chiusura e revocava tutto, portandosi via anche la cartella appena aperta:
   * sidebar piena e ogni immagine a 403, con l'utente che non aveva chiuso proprio niente.
   */
  ipcMain.handle(IPC.revokeRoot, (_e, root: string) => {
    // Prima delle chiavi, che dopo non si trovano più; ferma l'esportazione che legge da quella radice.
    esportazione.allaRevocaRadice(root)
    allowedRoots.delete(path.resolve(root))
    // Con la radice cadono le sue chiavi: un imageId di quell'apertura non torna valido
    // nemmeno se la stessa cartella viene riaperta, perché la riapertura ha una chiave sua.
    aperture.revocaRadice(root)
    // E il referto aperto da quella radice: quello di un'altra cartella resta.
    chiudiRefertoDiRadice(root)
  })

  /**
   * Apre un referto PDF incapsulato in una finestra propria. Come per lo screenshot, il
   * renderer manda un'intenzione — chiave e percorso che ha ricevuto dallo scanner — e il main
   * decide con le sue guardie: stesso controllo di chiave, radice e contenimento del protocollo.
   */
  ipcMain.handle(IPC.openDocument, (_e, chiave: unknown, filePath: unknown, richiesta: unknown): DocumentOpenResult | Promise<DocumentOpenResult> => {
    if (typeof chiave !== 'string' || typeof filePath !== 'string' || !SCAN_ID_FORMA.test(chiave)) {
      return { esito: 'rifiutata', motivo: t('referto.motivo.richiestaNonValida') }
    }
    // L'identificativo opaco della richiesta torna in ogni evento della finestra.
    const id = typeof richiesta === 'string' && /^[0-9a-f-]{1,64}$/.test(richiesta) ? richiesta : undefined
    const apri = (): DocumentOpenResult => apriReferto(chiave, path.resolve(filePath), aperture, allowedRoots, id)
    if (!process.env.DVIEW_AUTORUN) return apri()
    // Cancello dei test: `-REFERTO-ESITO` seconda variante ferma la richiesta e la fa rigettare.
    return passaCancello('open-document', 0, 'referto').then(apri)
  })

  /** Annotazioni dal renderer: mettono sulla stessa linea del tempo ciò che fa l'utente. */
  ipcMain.handle(IPC.diagMark, (_e, text: string) => {
    // Il testo viene dal renderer e può portare percorsi assoluti (apertura di una cartella,
    // errore di un trascinamento): nel registro restano solo le radici di volume.
    diagLine(`UTENTE: ${redigiPercorsi(String(text))}`)
  })
  ipcMain.handle(IPC.misuraGrafica, (_e, esito: unknown) => {
    if (esito === null) iniziaMisuraGrafica()
    // Una parola sola: nel registro non entra testo libero dal renderer.
    else chiudiMisuraGrafica(/^[a-z-]{1,24}$/.test(String(esito)) ? String(esito) : '-')
  })

  /**
   * La domanda di "Apri CD" con studi già aperti, posta dopo la ricerca: se
   * mentre il disco veniva cercato l'utente ha aperto una cartella, al ritorno ci sono studi
   * aperti che all'inizio non c'erano, e il renderer chiede allora.
   */
  ipcMain.handle(IPC.mediaAction, async (_e, etichetta: string) => {
    const azione = await chiediAzioneDisco(String(etichetta))
    diagLine(`APRI CD con studi aperti durante la ricerca: scelta "${azione}"`)
    return azione
  })

  /**
   * Screenshot dell'**intera area dei viewport**, catturata dal main con `capturePage`.
   *
   * Prima il PNG nasceva nel renderer (canvas WebGL + layer SVG del solo viewport attivo) e
   * arrivava qui come byte da scrivere. Quella strada perdeva tutto ciò che non sta nel canvas:
   * gli overlay d'angolo (paziente, W/L, numero di slice), l'etichetta di orientamento e le
   * cornici sono DOM, e ricomporli a mano avrebbe significato riscrivere il rendering della
   * pagina in canvas 2D. `capturePage` fotografa il fotogramma vero, così com'è a schermo, e
   * con più riquadri aperti li prende tutti insieme.
   *
   * Il rettangolo va validato: arriva dal renderer e finisce dritto in una API che legge pixel
   * dalla finestra. Interi positivi e dentro `getContentBounds` — le coordinate di
   * `capturePage` sono relative all'origine del contenuto, quindi di quei bounds contano solo
   * larghezza e altezza.
   *
   * In autorun il file si scrive dritto in `DVIEW_SHOT_DIR`: un dialog modale bloccherebbe lo
   * scenario per sempre su una macchina senza nessuno davanti.
   */
  ipcMain.handle(
    IPC.captureRegion,
    async (_event, rect: CaptureRect, suggestedName: string) => {
      const win = getWindow()
      if (!win) return null
      const intero = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n)
      if (
        !rect ||
        !intero(rect.x) ||
        !intero(rect.y) ||
        !intero(rect.width) ||
        !intero(rect.height) ||
        rect.width <= 0 ||
        rect.height <= 0
      ) {
        throw new Error(t('errore.catturaNonValida'))
      }
      const bounds = win.getContentBounds()
      if (
        rect.x < 0 ||
        rect.y < 0 ||
        rect.x + rect.width > bounds.width ||
        rect.y + rect.height > bounds.height
      ) {
        throw new Error(t('errore.catturaFuoriFinestra'))
      }

      const image = await win.webContents.capturePage(rect)
      const bytes = image.toPNG()
      if (bytes.length === 0) throw new Error(t('errore.catturaVuota'))

      const shotDir = variabileDiProva('DVIEW_SHOT_DIR')
      if (shotDir) {
        await fs.promises.mkdir(shotDir, { recursive: true })
        const file = path.join(shotDir, path.basename(suggestedName))
        await fs.promises.writeFile(file, bytes)
        registraScreenshotAutorun(file)
        return file
      }

      const res = await dialog.showSaveDialog(win, {
        title: t('dialogo.salvaScreenshot.titolo'),
        defaultPath: suggestedName,
        filters: [{ name: t('dialogo.salvaScreenshot.filtroPng'), extensions: ['png'] }]
      })
      if (res.canceled || !res.filePath) return null
      // Scrittura asincrona: questo thread serve anche il protocollo `dicomfs://`, e una
      // `writeFileSync` di alcuni MB su chiavetta fermava le immagini che l'utente stava
      // scorrendo.
      await fs.promises.writeFile(res.filePath, bytes)
      return res.filePath
    }
  )

  // «Informazioni» e segnalazioni. Il renderer non passa indirizzi né percorsi.
  ipcMain.handle(IPC.testiLegali, () =>
    leggiTestiLegali(app.isPackaged ? path.join(process.resourcesPath, 'legale') : app.getAppPath())
  )
  let datiSegnalazione = ''
  let mailSegnalazione = ''
  ipcMain.handle(IPC.datiSegnalazione, (_e, webgl2: unknown): DatiSegnalazione => {
    const dati = {
      versione: app.getVersion(),
      piattaforma: process.platform,
      versioneSistema: process.getSystemVersion(),
      architettura: process.arch,
      webgl2: webgl2 === true
    }
    datiSegnalazione = righeTecniche(dati)
    mailSegnalazione = mailtoSegnalazione(dati)
    const mostra = { indirizzo: INDIRIZZO_SEGNALAZIONI, dati: datiSegnalazione }
    return process.env.DVIEW_AUTORUN ? { ...mostra, url: mailSegnalazione } : mostra
  })
  // Solo dal clic sull'indirizzo, mai all'apertura del riquadro. In autorun la riga c'è lo stesso: i passi la contano.
  ipcMain.handle(IPC.segnala, async (): Promise<void> => {
    if (mailSegnalazione === '') return
    if (process.env.DVIEW_AUTORUN) return diagLine('SEGNALAZIONE: programma di posta non aperto (autorun)')
    const aperta = await shell.openExternal(mailSegnalazione).then(
      () => true,
      () => false
    )
    diagLine(`SEGNALAZIONE: programma di posta ${aperta ? 'chiamato' : 'non disponibile'}`)
  })
  ipcMain.handle(IPC.copiaSegnalazione, (_e, cosa: unknown): boolean => {
    const testo = cosa === 'indirizzo' ? INDIRIZZO_SEGNALAZIONI : cosa === 'dati' ? datiSegnalazione : ''
    if (testo === '') return false
    clipboard.writeText(testo)
    return true
  })
  ipcMain.handle(IPC.apriRegistro, async (): Promise<boolean> => {
    const cartella = cartellaRegistro()
    if (!cartella) return false
    flushDiagnostics()
    if (process.env.DVIEW_AUTORUN) return true
    return (await shell.openPath(cartella)) === ''
  })

  // Versioni nuove (1.4.1). La richiesta parte solo da qui, una per avvio, e il renderer la chiede solo dopo il sì. In
  // autorun non si esce mai in rete: risponde il passo, e le righe del registro dicono quante volte si è chiesto.
  const provaVersione = { risposta: null as string | null, solaLettura: false }
  let controlloVersione: Promise<EsitoVersione> | null = null
  const rispostaDiProva = async (): Promise<Response> => {
    if (provaVersione.risposta === null) throw new Error('rete')
    return new Response(provaVersione.risposta)
  }
  ipcMain.handle(IPC.controllaVersione, (): Promise<EsitoVersione> => {
    controlloVersione ??= cercaVersioneNuova(app.getVersion(), linguaCorrente(), {
      fetch: process.env.DVIEW_AUTORUN ? rispostaDiProva : (indirizzo, opzioni) => net.fetch(indirizzo, opzioni)
    }).then(({ esito, riga }) => {
      diagLine(riga)
      return esito
    })
    return controlloVersione
  })
  ipcMain.handle(IPC.apriGuidaAggiornamento, async (): Promise<boolean> => {
    if (process.env.DVIEW_AUTORUN) {
      diagLine('VERSIONE: guida non aperta (autorun)')
      return true
    }
    return shell.openExternal(INDIRIZZI_GUIDA[linguaCorrente()]).then(
      () => true,
      () => false
    )
  })
  ipcMain.handle(IPC.scelteConservabili, () => !datiNonScrivibili && !provaVersione.solaLettura)

  // Solo per i test: i canali `autorun:*` esistono solo sotto `DVIEW_AUTORUN`, e si registrano qui, nello
  // stesso tratto sincrono di prima (prima che la finestra carichi la pagina). Fuori dall'autorun il
  // renderer usa solo `autorunDone`, che senza ascoltatore non fa niente, e `autorunSolo`, che non passa
  // dal main. Il blocco sta in questo file perché usa lo stato privato del modulo.
  if (process.env.DVIEW_AUTORUN) {
    /** Solo per i test (`CHIUDI-STUDIO-REGISTRO`): le righe del registro dopo una marca. */
    ipcMain.handle(IPC.autorunRegistro, (_e, marca: unknown) =>
      typeof marca === 'string' && marca !== '' ? righeDopoMarca(marca) : null
    )

    /** Solo per i test (`LINGUA-DIALOGO`): i testi del dialogo di «Apri CD» con studi aperti. */
    ipcMain.handle(IPC.autorunTesti, () => {
      const { title, message, detail, buttons } = dialogoDiscoTrovato('DISC')
      return [title, message, detail, ...(buttons ?? [])]
    })

    ipcMain.handle(IPC.autorunFase, () => faseAutorun++)
    ipcMain.handle(IPC.autorunRicarica, () => {
      getWindow()?.webContents.reload()
    })

    /**
     * Solo per i test: accende o spegne una manopola del main. Le manopole della
     * guardia stanno in `dicomfs-guard.ts`, quelle del protocollo qui; `rifiutaAvvio` fa rigettare le
     * prossime N letture dell'avvio (`CHIUDI-STUDIO-AVVIO`).
     */
    ipcMain.handle(IPC.autorunManopola, (_e, nome: unknown, valore: unknown) => {
      if (typeof nome !== 'string') return false
      if (nome === 'rifiutaAvvio') {
        avvioDaRifiutare = typeof valore === 'number' ? valore : 0
        return true
      }
      if (nome === 'scansioniDaFallire') {
        provaScansione.daFallire = typeof valore === 'number' && valore > 0 ? valore : 0
        return true
      }
      // Le radici che «Apri CD» vede (`DVIEW_MEDIA_ROOTS`): una cartella per il passo, `null` per
      // tornare a quelle con cui l'autorun è partito.
      if (nome === 'radiciDisco') {
        if (typeof valore === 'string' && valore !== '') process.env.DVIEW_MEDIA_ROOTS = valore
        else if (radiciDiscoIniziali === undefined) delete process.env.DVIEW_MEDIA_ROOTS
        else process.env.DVIEW_MEDIA_ROOTS = radiciDiscoIniziali
        return true
      }
      // Che cosa risponde lastra.cc nella prova (`null`: niente rete); il controllo si può rifare, come a un altro avvio.
      if (nome === 'rispostaVersione') {
        provaVersione.risposta = typeof valore === 'string' ? valore : null
        controlloVersione = null
        return true
      }
      if (nome === 'versioneSolaLettura') {
        provaVersione.solaLettura = valore === true
        return true
      }
      if (nome === 'sogliaStream') {
        provaServizio.soglia = typeof valore === 'number' && valore > 0 ? valore : 0
        return true
      }
      // Le manopole dell'esportazione (motore e ciclo), la cartella che il dialogo non chiede e
      // le due forme di `autorun:altera-destinazione`.
      // Col prefisso `esporta.`: `senzaMotivo` (e in futuro altri nomi) esiste anche fra le manopole
      // della guardia, e senza prefisso l'esportazione la prendeva per sé, spegnendo il passo
      // `CHIUDI-STUDIO-ROSSO-MOTIVO`.
      const nomeEsporta = nome.startsWith('esporta.') ? nome.slice('esporta.'.length) : undefined
      if (nomeEsporta !== undefined && (NOMI_MANOPOLE_ESPORTAZIONE as readonly string[]).includes(nomeEsporta)) {
        ;(manopoleEsportazione as Record<string, boolean>)[nomeEsporta] = valore === true
        return true
      }
      if (nome === 'destinazioneEsporta') {
        provaEsportazione.destinazione = typeof valore === 'string' && valore !== '' ? valore : null
        return true
      }
      if (nome === 'alteraDestinazione') {
        alterazioneDestinazione.forma = valore === 1 || valore === 2 ? valore : 0
        return true
      }
      if (nome in manopoleGuardia) {
        manopoleGuardia[nome as keyof typeof manopoleGuardia] = valore === true
        return true
      }
      const ammesse: Array<keyof ManopoleProtocollo> = [
        'senzaSessione',
        'senzaApplicate',
        'senzaFiltroRisposte',
        'senzaGuardieAlCommit',
        'senzaGenerazione',
        'senzaTeardownNelloSblocco'
      ]
      if ((ammesse as string[]).includes(nome)) {
        manopoleProtocollo[nome as keyof ManopoleProtocollo] = valore === true
        return true
      }
      return false
    })

    // Solo per i test: il processo grafico cade come su una scheda che si blocca.
    ipcMain.handle(IPC.autorunCaduta, () => {
      const pid = app.getAppMetrics().find((p) => p.type === 'GPU')?.pid
      if (!pid) return false
      process.kill(pid, 'SIGKILL')
      return true
    })

    // Solo per i test: dopo un close-all l'autorun deve poter riaprire le cartelle di prova.
    ipcMain.handle(IPC.autorunAllow, () => {
      for (const d of autorunDirs()) allowedRoots.add(d)
    })

    // Solo per i test: risposta al dialogo di "Apri CD" per la sola richiesta successiva.
    ipcMain.handle(IPC.autorunMediaAction, (_e, azione: MediaAction | 'annulla') => {
      autorunMediaAction = azione === 'chiudi' || azione === 'annulla' ? azione : 'aggiungi'
    })

    /**
     * Solo per i test: il "lettore" del passo DISCO-CAMBIATO. `testdata-disco/lettore` è un
     * collegamento simbolico che punta al disco A o al disco B (stessi nomi di file, pazienti e
     * dimensioni diverse, generati da `npm run make-testdata`): cambiarne la destinazione è
     * l'equivalente di cambiare CD nello stesso lettore, a percorso della radice invariato. Scrive
     * solo dentro `testdata-disco/`, accanto alle altre cartelle di prova. La radice viene
     * autorizzata come farebbe il dialogo di "Apri".
     */
    ipcMain.handle(IPC.autorunDisco, async (_e, nome: 'A' | 'B') => {
      const dirs = autorunDirs()
      if (dirs.length === 0) return null
      const base = path.join(path.dirname(dirs[0]), 'testdata-disco')
      if (nome !== 'A' && nome !== 'B') return null
      if (!fs.existsSync(path.join(base, nome))) return null
      const lettore = path.join(base, 'lettore')
      await fs.promises.rm(lettore, { force: true })
      await fs.promises.symlink(nome, lettore, 'dir')
      allowedRoots.add(lettore)
      return lettore
    })

    // Solo per i test: il disco dell'autorun per l'esportazione (`esporta-prova.ts`).
    ipcMain.handle(IPC.autorunEsporta, (_e, cmd: unknown, ...args: unknown[]) => {
      return comandoProvaEsporta(cmd, args)
    })

    // Solo per i test: cancelli e contatori di `autorun-cancelli.ts`.
    ipcMain.handle(IPC.autorunCancello, (_e, cmd: string, nome?: string) => {
      return comandoCancello(String(cmd), typeof nome === 'string' ? nome : undefined)
    })

    /**
     * Solo per i test: simula sul Mac il numero di serie diverso che Windows vedrebbe con un altro
     * CD nel lettore. Su un solo filesystem il `dev` non cambia, quindi il 409 va provocato qui.
     */
    ipcMain.handle(IPC.autorunAlteraVolume, (_e, chiave: string) => {
      return aperture.alteraVolume(chiave)
    })

    // Hook di verifica automatica: il renderer segnala uno stato, il main salva uno screenshot.
    ipcMain.handle(IPC.autorunShot, async (_event, name: string) => {
      const dir = variabileDiProva('DVIEW_SHOT_DIR')
      const win = getWindow()
      if (!dir || !win) return null
      fs.mkdirSync(dir, { recursive: true })
      const image = await win.webContents.capturePage()
      const file = path.join(dir, `${name}.png`)
      fs.writeFileSync(file, image.toPNG())
      registraScreenshotAutorun(file)
      return file
    })

    /**
     * Solo per i test: dimensioni in pixel di un PNG gia scritto in `DVIEW_SHOT_DIR`. L'autorun
     * gira nel renderer e non ha filesystem, ma sullo screenshot d'area la cosa da verificare e
     * proprio la larghezza: un PNG largo quanto un solo riquadro vorrebbe dire che si e catturato
     * il viewport attivo invece di tutta l'area. Le dimensioni stanno nell'IHDR, cioe nei primi
     * 24 byte del file.
     */
    ipcMain.handle(IPC.autorunPngSize, async (_event, name: string) => {
      const dir = variabileDiProva('DVIEW_SHOT_DIR')
      if (!dir) return null
      const file = path.join(dir, path.basename(name))
      try {
        const head = await fs.promises.readFile(file)
        if (head.length < 24) return null
        // `bytes`: la dimensione del file, che per il PNG di una finestra dice se il PDF si è reso
        // (autorun REFERTO). Aggiunta al risultato, quelli di prima restano com'erano.
        return { width: head.readUInt32BE(16), height: head.readUInt32BE(20), bytes: head.length, vuoto: bytesVisualizzatoreVuoto() }
      } catch {
        return null
      }
    })

    ipcMain.on(IPC.autorunDone, () => {
      app.quit()
    })
  }

  // Le cartelle di DVIEW_AUTORUN si autorizzano a `did-finish-load`, prima di `autorun:start`.
  const autorizzaRadiciAutorun = (dirs: string[]): void => {
    for (const d of dirs) allowedRoots.add(d)
  }
  // In rete Lastra va solo per il controllo di versione, dopo il sì (`versione-nuova.ts`). Il correttore ortografico di Chromium, acceso per difetto, su
  // Windows scarica i dizionari: si spegne per tutta la sessione, prima che nasca una finestra.
  session.defaultSession.setSpellCheckerEnabled(false)
  /** La finestra principale, con i segnali che fermano un'esportazione: la pagina persa non aspetta `IPC.generazione`. */
  const apriFinestra = (): void => {
    createWindow(autorizzaRadiciAutorun, argomentiLingua(scelta))
    const win = getWindow()
    if (!win) return
    win.webContents.on('render-process-gone', () => {
      chiudiMisuraGrafica('pagina-persa')
      esportazione.allaPaginaPersa()
    })
    // Una navigazione del frame principale (ricaricamento, pagina sostituita); non un cambio di #frammento.
    win.webContents.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument) return
      chiudiMisuraGrafica('pagina-persa')
      esportazione.allaPaginaPersa()
    })
    win.on('closed', () => {
      chiudiMisuraGrafica('pagina-persa')
      esportazione.allaPaginaPersa()
    })
  }
  apriFinestra()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) apriFinestra()
  })
})

app.on('window-all-closed', () => {
  // Con un'esportazione riservata il registro resta aperto fino al suo esito: lo chiude `before-quit`.
  if (!esportazione.attiva()) stopDiagnostics()
  app.quit()
})

let uscitaPronta = false
let uscitaAvviata = false
app.on('before-quit', (event) => {
  // L'uscita annulla l'esportazione e ne aspetta l'esito (al più 30 s: oltre, l'uscita procede e sul supporto
  // può restare la cartella provvisoria, che la successiva esportazione segnala da cancellare a mano).
  if (!uscitaPronta && esportazione.attiva()) {
    event.preventDefault()
    if (uscitaAvviata) return
    uscitaAvviata = true
    void esportazione.perUscita().finally(() => {
      uscitaPronta = true
      stopDiagnostics()
      app.quit()
    })
    return
  }
  stopDiagnostics()
})

// Se `userData` era finito nella temporanea di ripiego, lasciarla lì significherebbe abbandonare
// sul PC ospite proprio ciò che si voleva evitare: cache e Local Storage della sessione, con
// dentro le tracce dei dischi aperti. Si cancella a chiusura avvenuta, quando nessuno scrive più.
app.on('will-quit', () => {
  // La finestra del referto non sopravvive all'applicazione: si chiude e lo si scrive.
  chiudiReferto('uscita')
  if (!userDataFallbackDir) return
  try {
    fs.rmSync(userDataFallbackDir, { recursive: true, force: true })
  } catch {
    // File ancora aperti o permessi negati: meglio uscire lo stesso che bloccare la chiusura.
  }
})
