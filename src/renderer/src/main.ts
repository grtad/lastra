import './styles/tokens.css'
import './styles/topbar.css'
import './styles/sidebar.css'
import './styles/viewports.css'
import './styles/statusbar.css'
import './styles/base.css'
import { initCornerstone } from './dicom/setup'
import { createEngine } from './viewer/engine'
import { applyCrosshairs, setupTools, updateReferenceLines } from './viewer/tools'
import { setStackLayout, watchResize } from './viewer/layout'
import { rebuildSync } from './viewer/sync'
import { initSeriesCacheWatch } from './viewer/series-loader'
import { initAppartenenza } from './viewer/annotations'
import { initDisplay } from './viewer/display'
import { initMpr } from './viewer/mpr'
import { initRecupero } from './viewer/recupero'
import { osservaScheda } from './viewer/scheda'
import { clearStatus, on, setStatus, state } from './viewer/state'
import { initToolbar } from './ui/toolbar'
import { initTheme } from './ui/theme'
import { avviaAggiornamenti, initAggiornamenti } from './ui/aggiornamenti'
import { initInformazioni, mostraPrimoAvvio } from './ui/informazioni'
import { initDropZone, initSidebar } from './ui/sidebar'
import { initStatusbar } from './ui/statusbar'
import { initStatoVuoto } from './ui/stato-vuoto'
import { initTastiera } from './ui/tastiera'
import { manopoleProtocolloRenderer, preparaProtocollo } from './viewer/protocollo'
import { applyScanBatch, applyScanProgress } from './app'
import { initEsportazione } from './viewer/esporta'
import { applicaTesti } from './ui/testi-dom'
import { linguaCorrente, t } from '../../shared/testi'

// I testi della pagina vengono dal catalogo: prima di ogni modulo che li legga.
applicaTesti(document)
document.documentElement.lang = linguaCorrente()

// Il tema si applica prima di tutto il resto, perché la finestra non compaia nel tema sbagliato.
initTheme()
initInformazioni()
initAggiornamenti()

/** Tempo che l'autorun concede alla lettura dell'avvio prima di dichiararla non riuscita. */
const AUTORUN_ATTESA_AVVIO_MS = 60_000

let segnalaPronto!: () => void
let segnalaGuasto!: (err: unknown) => void
/** Motore, barre e ascoltatori pronti: la fine di `boot()`. */
const appPronta = new Promise<void>((risolvi, rigetta) => {
  segnalaPronto = risolvi
  segnalaGuasto = rigetta
})
appPronta.catch(() => undefined)

/**
 * L'autorun parte a app pronta **e** a lettura dell'avvio riuscita. L'ascoltatore si installa
 * prima di ogni attesa, così l'evento del main non si perde mentre Cornerstone si avvia; se
 * l'avvio non riesce, il banco riceve un esito esplicito e la chiusura dell'autorun invece di restare in attesa.
 */
function avviaAutorunQuandoPronto(dir: string, protocollo: Promise<void>): void {
  void (async () => {
    // Il tempo massimo copre l'app **e** la lettura dell'avvio, dall'arrivo dell'evento: anche un
    // Cornerstone che non finisce mai di partire dà un esito al banco.
    // `-AVVIO` osserva Lastra **prima** della lettura riuscita: parte ad app pronta e la
    // lettura la aspetta da sé, con un termine del banco.
    const attesa = dir.split(';').some((c) => /^solo=chiusura-isolata\/AVVIO(\/|$)/.test(c)) ? Promise.resolve() : protocollo
    const esito = await Promise.race([
      Promise.all([appPronta, attesa]).then(
        () => 'pronta' as const,
        () => 'guasta' as const
      ),
      new Promise<'scaduta'>((r) => setTimeout(() => r('scaduta'), AUTORUN_ATTESA_AVVIO_MS))
    ])
    if (esito !== 'pronta') {
      console.log(
        esito === 'guasta'
          ? 'AUTORUN: avvio dell\'applicazione non riuscito (FALLITO)'
          : 'AUTORUN: avvio dell\'applicazione o lettura dell\'avvio non conclusi in tempo (FALLITO)'
      )
      window.api.autorunDone()
      return
    }
    // Il pezzo dell'autorun si carica qui e solo qui: l'app che si distribuisce non lo porta nel file principale.
    const modulo = await import('./autorun').catch((err: unknown) => {
      console.error('AUTORUN ERROR:', err)
      return null
    })
    if (!modulo) {
      window.api.autorunDone()
      return
    }
    await modulo.runAutorun(dir)
  })()
}

async function boot(): Promise<void> {
  // La lettura dell'avvio (sessione e generazione delle aperture) parte subito e si
  // ritenta finché non riesce; «Chiudi» e l'autorun la aspettano.
  // `-AVVIO` rosso: la manopola vale dalla prima lettura, quindi si arma qui.
  if (window.api.autorunSolo() === 'chiusura-isolata/AVVIO/senzaRiletturaAvvio') manopoleProtocolloRenderer.senzaRiletturaAvvio = true
  let avvisoAvvio = false
  const protocollo = preparaProtocollo((tentativo) => {
    void window.api.diagMark(`lettura dell'avvio non riuscita (tentativo ${tentativo})`)
    // La barra lo dice finché la lettura non riesce.
    setStatus(t('stato.avvioRiprovo'), 'warn')
    avvisoAvvio = true
  })
  void protocollo.then(() => {
    if (avvisoAvvio) clearStatus()
  })
  window.api.onAutorun((dir) => avviaAutorunQuandoPronto(dir, protocollo))
  initStatusbar()
  initSidebar()

  await initCornerstone()
  osservaScheda()
  initSeriesCacheWatch()
  initAppartenenza()
  initDisplay()
  createEngine()
  initMpr()
  initRecupero()
  setupTools()
  initToolbar()
  initStatoVuoto()
  setStackLayout('1x1')
  watchResize()

  // I synchronizer vanno ricreati quando cambiano layout o serie assegnate
  on('layout-changed', rebuildSync)
  on('assignment-changed', rebuildSync)

  // Le repere di livello seguono il viewport attivo e vanno riagganciate dopo i cambi layout
  on('layout-changed', updateReferenceLines)
  on('assignment-changed', updateReferenceLines)
  on('active-viewport-changed', updateReferenceLines)

  // I crosshair vivono solo in MPR. `enterMpr` li accende da sé dopo i volumi; qui si copre
  // ogni uscita dall'MPR che non passa da `exitMpr` — `closeAll` smonta i viewport e
  // ricostruisce l'1x1 direttamente — perché il tool non resti Passive senza viewport.
  on('layout-changed', () => {
    if (state.layout !== 'mpr') applyCrosshairs()
  })

  // Le istanze arrivano a lotti mentre la scansione prosegue; l'avanzamento aggiorna lo stato
  // (e con esso barra di stato e sidebar).
  // Niente messaggio di stato per l'avanzamento: gli stessi numeri stanno nella barra, con la
  // percentuale e la stima del tempo. Ripeterli in due punti li faceva anche divergere, perché
  // i due campioni non sono presi nello stesso istante.
  window.api.onScanBatch(applyScanBatch)
  window.api.onScanProgress(applyScanProgress)
  // Gli eventi di avanzamento dell'esportazione; il ponte filtra per id e seq.
  initEsportazione()
  window.api.onMediaStatus((msg) => setStatus(msg))
  window.api.onFullscreen((isFullscreen) =>
    setStatus(
      isFullscreen ? t('stato.schermoIntero') : t('stato.schermoInteroDisattivato')
    )
  )

  // Apertura da drop solo a motore, layout e ascoltatori IPC pronti.
  initDropZone()

  // Tastiera: in coda, a motore e barre pronti — una freccia senza motore non deve sollevare.
  initTastiera()

  setStatus(t('stato.avvertenzaAvvio'))
  // In autorun no: coprirebbero i riquadri degli screenshot. Li provano i passi `PRIMO-AVVIO` e `VERSIONE-*`, che li chiamano da sé.
  if (!window.api.inAutorun()) void avviaAggiornamenti(mostraPrimoAvvio())
  segnalaPronto()
}

// L'avvio faceva `void boot()`: se `initCornerstone` falliva — un codec WASM che non parte, un
// worker che non si carica — la promessa veniva rigettata senza ascoltatori e l'applicazione
// restava a schermo vuoto senza barra strumenti, senza un messaggio e senza una riga nel
// registro. Da fuori è indistinguibile da un avvio lento.
boot().catch((err: unknown) => {
  segnalaGuasto(err)
  const message = err instanceof Error ? err.message : String(err)
  setStatus(t('stato.avvioNonRiuscito', { messaggio: message }), 'warn')
  console.error('BOOT:', err)
})
