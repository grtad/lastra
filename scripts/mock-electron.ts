// Un `electron` finto per i test che caricano moduli del main che lo importano: in Node `app` non esiste.
//
// Il primo strato (`app.getPath/getVersion/isPackaged`) basta ai test che toccano solo il registro
// diagnostico (`diagnostics.ts`), che non è acceso. Il secondo (`test:esporta-ciclo`) fa
// girare il **vero** `src/main/index.ts`: cattura i gestori di `ipcMain`, finge una finestra con il suo
// `webContents` (un emettitore di eventi che registra ciò che il main gli spedisce), e dà a `dialog`,
// `protocol`, `net` e `shell` il minimo per non cadere. Solo aggiunte: i test che usavano il primo
// strato (`test:esporta-parita`, `test:esporta-motore`) vedono lo stesso `app`.
import { EventEmitter } from 'node:events'

type Gestore = (evento: { sender: { id: number } }, ...args: unknown[]) => unknown

/** I gestori registrati da `ipcMain.handle` e `ipcMain.on`, per canale: il test li chiama come farebbe Electron. */
export const gestoriIpc = { handle: new Map<string, Gestore>(), on: new Map<string, Gestore>() }

/** Ciò che il main ha spedito alle finestre (`webContents.send`), in ordine. */
export const inviati: Array<{ finestra: number; canale: string; args: unknown[] }> = []

/** Un ascoltatore sincrono di ciò che il main spedisce (nello stesso istante dell'invio, prima che il gestore ritorni). */
export const hook: { suInvio?: (v: { finestra: number; canale: string; args: unknown[] }) => void } = {}

/** I processi che `app.getAppMetrics()` dichiara, in KB come Electron: il test li cambia. */
export const processi: Array<{ type: string; memory: { workingSetSize: number; peakWorkingSetSize: number; privateBytes?: number } }> = []

/** Lo stato osservabile dell'app finta. */
export const statoApp = { quit: 0, usciti: 0, whenReadyChiamata: false }

export const ipcMain = {
  handle: (canale: string, fn: Gestore): void => {
    gestoriIpc.handle.set(canale, fn)
  },
  on: (canale: string, fn: Gestore): void => {
    gestoriIpc.on.set(canale, fn)
  },
  removeHandler: (canale: string): void => {
    gestoriIpc.handle.delete(canale)
  }
}

let proxId = 1

export class WebContentsFinto extends EventEmitter {
  id = proxId++
  distrutto = false
  constructor(private readonly finestraId: number) {
    super()
  }
  send(canale: string, ...args: unknown[]): void {
    const voce = { finestra: this.finestraId, canale, args }
    inviati.push(voce)
    hook.suInvio?.(voce)
  }
  isDestroyed(): boolean {
    return this.distrutto
  }
  setBackgroundThrottling(): void {}
  setWindowOpenHandler(): void {}
  capturePage(): Promise<never> {
    return Promise.reject(new Error('capturePage non disponibile nel finto'))
  }
}

const finestre = new Set<BrowserWindow>()

export class BrowserWindow extends EventEmitter {
  static getAllWindows(): BrowserWindow[] {
    return [...finestre]
  }
  readonly id = proxId++
  readonly webContents: WebContentsFinto
  distrutta = false
  constructor(readonly opzioni: { webPreferences?: { additionalArguments?: string[] } } = {}) {
    super()
    this.webContents = new WebContentsFinto(this.id)
    finestre.add(this)
  }
  loadURL(): Promise<void> {
    return Promise.resolve()
  }
  isDestroyed(): boolean {
    return this.distrutta
  }
  isFullScreen(): boolean {
    return false
  }
  setFullScreen(): void {}
  maximize(): void {}
  show(): void {}
  /** Come la chiusura vera: `closed` dopo la distruzione, e la finestra esce dall'elenco. */
  close(): void {
    this.distrutta = true
    this.webContents.distrutto = true
    finestre.delete(this)
    this.emit('closed')
  }
}

const emettitoreApp = new EventEmitter()
export const app = Object.assign(emettitoreApp, {
  // `LASTRA_MOCK_USERDATA`: la cartella dei dati di un processo di prova (il registro diagnostico di `index.ts`).
  getPath: (nome?: string): string => (nome === 'userData' ? (process.env.LASTRA_MOCK_USERDATA ?? '/tmp') : '/tmp'),
  getVersion: (): string => '0',
  getLocale: (): string => 'en-GB',
  getSystemLocale: (): string => 'de-DE',
  isPackaged: false,
  setPath: (): void => {},
  getAppMetrics: (): typeof processi => processi,
  whenReady: (): Promise<void> => {
    statoApp.whenReadyChiamata = true
    return Promise.resolve()
  },
  commandLine: { appendSwitch: (): void => {} },
  // Come Electron: `before-quit` può fermare l'uscita con `preventDefault`; altrimenti segue `will-quit`.
  quit: (): void => {
    statoApp.quit++
    let fermata = false
    emettitoreApp.emit('before-quit', { preventDefault: (): void => { fermata = true } })
    if (fermata) return
    statoApp.usciti++
    emettitoreApp.emit('will-quit', { preventDefault: (): void => {} })
  }
})

export const protocol = {
  registerSchemesAsPrivileged: (): void => {},
  handle: (): void => {}
}

export const net = {
  fetch: (): Promise<never> => Promise.reject(new Error('net.fetch non disponibile nel finto'))
}

export const dialog = {
  showOpenDialog: (): Promise<{ canceled: boolean; filePaths: string[] }> => Promise.resolve({ canceled: true, filePaths: [] }),
  showMessageBox: (): Promise<{ response: number }> => Promise.resolve({ response: 0 }),
  showSaveDialog: (): Promise<{ canceled: boolean }> => Promise.resolve({ canceled: true })
}

/** Il menu dell'applicazione: si conta chi lo cambia. */
export const menuApplicazione = { impostazioni: 0 }
export const Menu = {
  setApplicationMenu(_menu: unknown): void {
    menuApplicazione.impostazioni++
  }
}

export const shell = {
  showItemInFolder: (): void => {},
  openExternal: (): Promise<void> => Promise.resolve()
}

export const screen = {
  getPrimaryDisplay: (): { workAreaSize: { width: number; height: number } } => ({ workAreaSize: { width: 1920, height: 1080 } })
}

export const clipboard = { writeText: (): void => {} }
export const session = { defaultSession: { setSpellCheckerEnabled: (): void => {} } }
