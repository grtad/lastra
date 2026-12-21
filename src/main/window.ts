/**
 * La finestra principale: creazione, F11/Esc, guardie di navigazione e avvio dell'autorun.
 *
 * Proprietario dello stato: `win` (la sola finestra) e la lettura di `DVIEW_AUTORUN`
 * (`autorunDirs`). Gli altri moduli non catturano mai `win`: la leggono con `getWindow()` al
 * momento dell'uso, perché i gestori IPC vengono registrati prima di `createWindow()` e il
 * valore iniziale è `null`.
 * Dipendenze ammesse: `electron` (app, BrowserWindow, shell), `node:path`, `../shared/ipc`.
 * Nessun effetto all'importazione: la finestra nasce solo in `createWindow()`.
 */
import { app, BrowserWindow, Menu, shell } from 'electron'
import path from 'node:path'
import { IPC } from '../shared/ipc'

let win: BrowserWindow | null = null

// Cartelle di test dell'autorun (una o due, separate da ';')
export function autorunDirs(): string[] {
  const env = process.env.DVIEW_AUTORUN
  if (!env) return []
  return env
    .split(';')
    .filter((d) => d !== '' && !d.startsWith('solo='))
    .map((d) => path.resolve(d))
}

/**
 * `onAutorunDirs` riceve le cartelle di `DVIEW_AUTORUN` a `did-finish-load`, prima dell'invio di
 * `autorun:start`: è `index.ts` ad autorizzarle (proprietario di `allowedRoots`). `argomenti` arriva al
 * preload in `process.argv`: la lingua e il formato delle date, che il renderer deve avere prima di
 * valutare il catalogo dei testi.
 */
export function createWindow(onAutorunDirs: (dirs: string[]) => void, argomenti: string[]): void {
  // Su Windows il menu predefinito di Electron, anche nascosto, tiene vivi Ctrl+R (ricarica: perde i
  // riquadri e interrompe un'esportazione), Ctrl+Maiusc+I (strumenti di sviluppo) e lo zoom con Ctrl+più e Ctrl+meno.
  // Le scorciatoie di Lastra e F11/Esc non passano dal menu. Sul Mac il menu resta (Cmd+Q, copia e incolla).
  if (process.platform === 'win32') Menu.setApplicationMenu(null)
  win = new BrowserWindow({
    width: 1680,
    height: 1050,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    backgroundColor: '#0a0c0f',
    title: 'Lastra',
    // In sviluppo e in autorun la finestra prende l'icona dal PNG sorgente; in packaged mode
    // Windows la prende dall'.exe (electron-builder, `win.icon`), quindi qui non serve.
    ...(app.isPackaged ? {} : { icon: path.join(__dirname, '../../build/icon.png') }),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      additionalArguments: argomenti,
      // Il preload usa solo API Electron (contextBridge/ipcRenderer/webUtils): resta nella
      // sandbox di Chromium. Il rischio noto era che electron-vite emetta il preload come ESM,
      // che con la sandbox non parte — verificato con `npm run build` seguito
      // dall'autorun completo: l'app si avvia, `window.api`
      // esiste (scansione, MPR, multi-studio e "Apri CD" passano tutti), nessun errore di
      // preload né "FALLITO" in log.
      sandbox: true,
      // Con `setSpellCheckerEnabled(false)` in index.ts: niente dizionari scaricati dalla rete.
      spellcheck: false
    }
  })

  // Massimizzata all'avvio: la barra del titolo resta a portata di mano sui
  // PC di chi la usa, ed è ciò che fa RadiAnt. In autorun NON si massimizza: le catture restano
  // alle dimensioni width/height di sempre, confrontabili con quelle delle sessioni precedenti.
  win.once('ready-to-show', () => {
    if (!process.env.DVIEW_AUTORUN) win?.maximize()
    win?.show()
  })

  // In autorun la finestra può essere coperta da altre: senza questo Chromium smette di
  // presentare i frame e capturePage cattura fotogrammi vecchi.
  if (process.env.DVIEW_AUTORUN) win.webContents.setBackgroundThrottling(false)

  // Schermo intero vero: F11 alterna, Esc esce (mai entra). `before-input-event` e non
  // `globalShortcut`, perché quest'ultimo lega la scorciatoia a livello di sistema operativo e
  // ruberebbe F11 a tutte le altre applicazioni anche a finestra non attiva.
  // Solo la pressione nuda: l'auto-repeat di un F11 tenuto premuto alternerebbe lo stato a
  // ogni ripetizione, e Ctrl/Alt/Shift/Meta+F11 non sono la scorciatoia dichiarata.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return
    if (input.control || input.alt || input.shift || input.meta) return
    if (input.key === 'F11') {
      win?.setFullScreen(!win.isFullScreen())
      event.preventDefault()
    } else if (input.key === 'Escape' && win?.isFullScreen()) {
      win.setFullScreen(false)
      event.preventDefault()
    }
  })

  win.on('enter-full-screen', () => win?.webContents.send(IPC.windowFullscreen, true))
  win.on('leave-full-screen', () => win?.webContents.send(IPC.windowFullscreen, false))

  if (process.env.DVIEW_AUTORUN) {
    // Nessuna interazione da tastiera nell'autorun: questa riga certifica che l'ascoltatore
    // F11/Esc è installato senza dover simulare un tasto premuto in una sessione headless.
    console.log('FULLSCREEN-HANDLER: registrato')
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url)
    return { action: 'deny' }
  })

  // Guardia di navigazione: anche un drop durante l'avvio non deve sostituire la pagina dell'app.
  win.webContents.on('will-navigate', (event) => event.preventDefault())

  win.webContents.on('did-finish-load', () => {
    const dirs = autorunDirs()
    if (dirs.length > 0) {
      onAutorunDirs(dirs)
      // Il campo facoltativo `solo=<scenario>` di DVIEW_AUTORUN non è una cartella: passa al renderer così com'è
      const solo = (process.env.DVIEW_AUTORUN ?? '').split(';').filter((d) => d.startsWith('solo='))
      win?.webContents.send(IPC.autorunStart, [...dirs, ...solo].join(';'))
    }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadURL('app://bundle/index.html')
  }
}

/** La finestra corrente, `null` prima di `createWindow()`. Da leggere al momento dell'uso. */
export function getWindow(): BrowserWindow | null {
  return win
}
