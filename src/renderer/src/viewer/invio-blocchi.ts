// L'invio del volume alla scheda video a blocchi, aspettandola (1.4.1, difetto D1). Cornerstone manda uno strato per
// chiamata, tutti di seguito: su Windows il processo grafico arrivava a 8 GB e cadeva. Qui gli strati contigui vanno in
// una sola chiamata, seguita da una *fence* (un segnale che la scheda alza quando ha finito tutto ciò che la precede), e
// il blocco successivo parte solo a segnale alzato. Il ponte con Cornerstone lo mette `scripts/plugin-invio-blocchi.ts`
// durante la build. Puro: niente Cornerstone, niente DOM (`npm run test:invio`).
//
// CS-AGGANCIO(65): `updateTextureImagesUsingVoxelManager` di `vtkStreamingOpenGLTexture`, modificata nella build —
// verifica: `core` `RenderingEngine/vtkClasses/vtkStreamingOpenGLTexture.js`

/** Quanti strati al massimo in un blocco. */
export const MAX_STRATI = 64
/** Quanti byte al massimo in un blocco, contati dopo la conversione dei voxel. Uno strato più grande va da solo. */
export const MAX_BYTE = 32 * 1024 * 1024
/**
 * Quanto si aspetta la scheda per un blocco. Sul PC di prova il massimo è stato 59 ms su 22 attese; con un solo blocco in
 * volo aspettare a lungo non costa, mentre arrendersi presto toglie l'MPR.
 */
export const SCADENZA_MS = 10_000
/**
 * A lettura in corso, quanto si aspetta che si riempia un blocco. Mandando subito ogni strato appena letto, le 2000
 * immagini di prova partivano in 780 blocchi e 15 secondi, contro 32 e 2,4 a lettura finita (prova su Windows del 25 dic).
 */
export const RACCOLTA_MS = 500
/** Ogni quanto si guarda se la scheda ha finito. */
const CONTROLLO_MS = 4
/** Il massimo che un solo controllo aggiunge all'attesa: un PC sospeso o una finestra ridotta a icona non la fanno scadere. */
const PASSO_MASSIMO_MS = 250

type Voxel = { length: number; byteLength: number; constructor: unknown }

/** Ciò che serve della texture di vtk. */
export interface ModelloTexture {
  context: WebGL2RenderingContext
  target: number
  format: number
  openGLDataType: number
  width: number
  height: number
  components?: number
  updatedFrames: Array<boolean | null | undefined>
  volumeId: string | null
  deleted?: boolean
}
interface VolumeInviato {
  imageIds: string[]
  dataType: string
  /** `loading` si spegne quando l'ultima immagine è arrivata o fallita. */
  loadStatus?: { loading?: boolean }
  voxelManager?: { getSliceData: (o: { sliceIndex: number; slicePlane: number }) => Voxel | null | undefined }
}
/** Gli oggetti e le funzioni di Cornerstone che il file modificato passa a ogni chiamata. */
export interface Ponte {
  publicAPI: {
    bind: () => void
    deactivate: () => void
    modified: () => void
    updateArrayDataTypeForGL: (tipo: string, dati: Voxel[]) => Voxel[]
  }
  model: ModelloTexture
  volume: VolumeInviato
  cache: { getImage: (id: string) => { voxelManager: { getScalarData: () => Voxel } } | undefined }
  convertDataType: (dati: Voxel, tipo: string) => Voxel
  autoLoad: (volumeId: string) => void
}

export type MotivoArresto = 'scadenza' | 'fence' | 'errore' | 'contesto'

export interface BloccoInviato {
  volumeId: string
  primo: number
  strati: number
  byte: number
  /** Blocchi ancora in volo quando questo è partito: dev'essere sempre zero. */
  inVolo: number
  /** Il volume si stava ancora leggendo. */
  inLettura: boolean
}

/** Le manopole delle prove; in produzione restano così. */
export const provaInvio = {
  /** L'invio di Cornerstone, uno strato per chiamata: il termine di paragone di `GPU-FEDELTA`. */
  comeLibreria: false,
  /** Rosso di `GPU-BLOCCHI`: i blocchi partono senza aspettare. */
  senzaAttesa: false,
  /** La scheda non finisce mai. */
  trattieni: false,
  /** `fenceSync` non dà il segnale. */
  fenceNulla: false,
  /** Rosso di `GPU-FEDELTA`: i blocchi dopo il primo finiscono uno strato prima del loro posto. */
  sfasati: false,
  /** Rosso di `GPU-ANNULLA`: chi esce non ferma niente. */
  senzaAnnullo: false,
  /** Rosso di `GPU-SCADENZA`: un blocco scaduto si dà per arrivato e si va avanti. */
  prosegue: false,
  /** Rosso di `GPU-RACCOLTA`: a lettura in corso ogni strato parte appena c'è. */
  senzaRaccolta: false,
  scadenzaMs: SCADENZA_MS,
  /** Se è un elenco, ogni blocco ci si registra. */
  traccia: null as BloccoInviato[] | null
}

interface Volo {
  sync: WebGLSync
  primo: number
  strati: number
  inizio: number
  ultimo: number
  atteso: number
  /** Gli errori sono già stati letti alla partenza: quelli che si leggono alla fine sono di altri. */
  controllato: boolean
}
interface Invio {
  ponte: Ponte
  /** Tenuto a parte: distruggendo la texture, vtk ne svuota il modello. */
  gl: WebGL2RenderingContext
  volumeId: string
  stato: 'attivo' | 'fermo' | 'annullato'
  /** Strati che la scheda ha confermato di avere. */
  arrivati: Uint8Array
  volo: Volo | null
  /** Strati per blocco, noto dal primo in poi. */
  capienza: number
  /** L'attesa di un blocco pieno è scaduta: parte ciò che c'è. */
  sbloccato: boolean
  /** Del blocco in volo o, senza volo, dell'attesa di un blocco pieno. */
  timer: ReturnType<typeof setTimeout> | null
  blocchi: number
  attesaMassimaMs: number
  tampone: Voxel | null
  /** Il primo strato del blocco da rimandare: un errore letto a blocco finito può essere di altri, e stavolta lo si legge subito. */
  verifica: number | null
}

/** Uno per texture. I tre piani dell'MPR ne condividono una sola. */
const invii = new Map<ModelloTexture, Invio>()
let agganciato = false
let osservatore: { avanzato: (volumeId: string) => void; fermato: (volumeId: string, motivo: MotivoArresto) => void } | null = null

/** Lo chiama il file modificato di Cornerstone quando si carica: dice che la modifica c'è. */
export function dichiaraAggancio(): void {
  agganciato = true
}
/** Falso in sviluppo, se Vite serve la libreria senza passare dal plugin. */
export const invioAgganciato = (): boolean => agganciato

export function osservaInvio(o: NonNullable<typeof osservatore>): void {
  osservatore = o
}

/** I voxel di uno strato pronti per la scheda, ricavati e convertiti come fa Cornerstone; `null` se non ci sono. */
function strato({ publicAPI, model, volume, cache, convertDataType }: Ponte, i: number): Voxel | null {
  const immagine = cache.getImage(volume.imageIds[i])
  if (!immagine) return null
  let dati: Voxel | null | undefined = immagine.voxelManager.getScalarData()
  if (dati.length !== model.width * model.height * (model.components || 1)) {
    try {
      dati = volume.voxelManager?.getSliceData({ sliceIndex: i, slicePlane: 2 })
    } catch {
      dati = null
    }
  }
  if (!dati) return null
  if (volume.dataType !== (dati.constructor as { name: string }).name) dati = convertDataType(dati, volume.dataType)
  const pronti = publicAPI.updateArrayDataTypeForGL(volume.dataType, [dati])[0]
  // Di un'altra misura la scheda li rifiuterebbe, o sposterebbe gli strati dopo.
  return pronti.length === model.width * model.height * (model.components || 1) ? pronti : null
}

/** Errori rimasti nella scheda: si leggono tutti, e si dice il più grave. */
function errori(gl: WebGL2RenderingContext): 'nessuno' | 'lieve' | 'grave' {
  let esito: 'nessuno' | 'lieve' | 'grave' = 'nessuno'
  for (let i = 0; i < 16; i++) {
    const e = gl.getError()
    if (e === gl.NO_ERROR) return esito
    if (e === gl.OUT_OF_MEMORY || e === gl.CONTEXT_LOST_WEBGL) return 'grave'
    esito = 'lieve'
  }
  return esito
}

function lasciaVolo(invio: Invio): void {
  if (invio.timer !== null) clearTimeout(invio.timer)
  invio.timer = null
  const { volo } = invio
  invio.volo = null
  if (!volo) return
  if (!invio.gl.isContextLost()) invio.gl.deleteSync(volo.sync)
}

/** Strati partiti e mai confermati: tornano da inviare. */
function ridaiStrati(invio: Invio): void {
  const { volo } = invio
  if (volo && !invio.ponte.model.deleted) for (let i = volo.primo; i < volo.primo + volo.strati; i++) invio.ponte.model.updatedFrames[i] = true
}

/** Ferma l'invio e lo dice a Lastra, mai da dentro un disegno: smontare i riquadri lì romperebbe Cornerstone. */
function ferma(invio: Invio, motivo: MotivoArresto): void {
  ridaiStrati(invio)
  lasciaVolo(invio)
  invio.stato = 'fermo'
  invio.tampone = null
  setTimeout(() => {
    if (invio.stato === 'fermo') osservatore?.fermato(invio.volumeId, motivo)
  }, 0)
}

/** Riunisce gli strati in un solo vettore, riusato da un blocco all'altro. */
function riunisci(invio: Invio, pezzi: Voxel[]): Voxel {
  if (pezzi.length === 1) return pezzi[0]
  const lungo = pezzi[0].length
  type Vettore = Voxel & { set: (d: Voxel, da: number) => void; subarray: (da: number, a: number) => Voxel }
  const Tipo = pezzi[0].constructor as new (n: number) => Vettore
  let tampone = invio.tampone as Vettore | null
  if (!tampone || tampone.constructor !== Tipo || tampone.length < lungo * pezzi.length) {
    tampone = new Tipo(lungo * pezzi.length)
    invio.tampone = tampone
  }
  pezzi.forEach((p, k) => (tampone as Vettore).set(p, k * lungo))
  return tampone.subarray(0, lungo * pezzi.length)
}

/**
 * Da quale strato cominciare, o -1 se conviene aspettare. A lettura finita dal primo da mandare. A lettura in corso dal
 * primo tratto contiguo che riempie un blocco; se non c'è si aspetta, al massimo `RACCOLTA_MS`, e poi parte il più
 * lungo. Il primo blocco non aspetta: dice se la scheda accetta i voxel, e fa vedere subito qualcosa.
 */
function daDove(invio: Invio, n: number): number {
  const { model, volume, cache } = invio.ponte
  if (volume.loadStatus?.loading !== true || invio.blocchi === 0 || provaInvio.senzaRaccolta) return 0
  let migliore = -1
  let lungo = 0
  for (let i = 0; i < n; i++) {
    let k = i
    while (k < n && k - i < invio.capienza && model.updatedFrames[k] && cache.getImage(volume.imageIds[k])) k++
    if (k - i > lungo) [migliore, lungo] = [i, k - i]
    if (lungo === invio.capienza) return migliore
    if (k > i) i = k
  }
  if (migliore < 0 || invio.sbloccato) return migliore
  invio.timer ??= setTimeout(() => sblocca(invio), RACCOLTA_MS)
  return -1
}

/**
 * A lettura in corso, mandato tutto ciò che c'era: Cornerstone ridisegna solo ogni 2% del volume, e da un disco lento le
 * immagini arrivate nel frattempo aspetterebbero secondi. Si guarda da qui, finché la lettura dura.
 */
function aspettaImmagini(invio: Invio): void {
  if (invio.ponte.volume.loadStatus?.loading !== true) return
  invio.timer ??= setTimeout(() => {
    invio.timer = null
    if (invio.stato !== 'attivo' || invio.volo) return
    if (invio.ponte.model.deleted || contaStrati(invio).daInviare > 0) sblocca(invio)
    else aspettaImmagini(invio)
  }, RACCOLTA_MS)
}

function sblocca(invio: Invio): void {
  invio.timer = null
  if (invio.stato !== 'attivo' || invio.volo) return
  if (invio.ponte.model.deleted) {
    rilasciaInvio(invio.ponte.model)
    return
  }
  invio.sbloccato = true
  invio.ponte.publicAPI.modified()
  invio.ponte.autoLoad(invio.volumeId)
}

/** Manda il prossimo blocco, se c'è. Vero se un blocco è partito. */
function spedisci(invio: Invio): boolean {
  const { ponte } = invio
  const { model, publicAPI } = ponte
  const gl = model.context
  if (gl.isContextLost()) {
    ferma(invio, 'contesto')
    return false
  }
  const n = Math.min(model.updatedFrames.length, ponte.volume.imageIds.length)
  // Il blocco da verificare passa davanti: un altro direbbe se la scheda accetta i suoi strati, non questi.
  const daVerificare = invio.verifica !== null && model.updatedFrames[invio.verifica] && ponte.cache.getImage(ponte.volume.imageIds[invio.verifica]) ? invio.verifica : null
  invio.verifica = daVerificare
  let primo = daVerificare ?? daDove(invio, n)
  if (primo < 0) return false
  let testa: Voxel | null = null
  let scartati = false
  for (; primo < n; primo++) {
    if (!model.updatedFrames[primo]) continue
    if ((testa = strato(ponte, primo))) break
    // L'immagine c'è ma i suoi voxel non sono dello strato: non si riprova, e lo strato resta fra i mancanti.
    if (ponte.cache.getImage(ponte.volume.imageIds[primo])) {
      model.updatedFrames[primo] = null
      scartati = true
    }
  }
  if (!testa) {
    if (scartati) setTimeout(() => osservatore?.avanzato(invio.volumeId), 0)
    return false
  }
  const quanti = Math.max(1, Math.min(MAX_STRATI, Math.floor(MAX_BYTE / testa.byteLength)))
  invio.capienza = quanti
  const pezzi = [testa]
  while (pezzi.length < quanti && primo + pezzi.length < n && model.updatedFrames[primo + pezzi.length]) {
    const dati = strato(ponte, primo + pezzi.length)
    if (!dati || dati.length !== testa.length || dati.constructor !== testa.constructor) break
    pezzi.push(dati)
  }
  const blocco = riunisci(invio, pezzi)
  // Gli errori di prima si leggono adesso, o verrebbero attribuiti al blocco. La memoria finita creando la texture è fra questi.
  if (errori(gl) === 'grave') {
    ferma(invio, gl.isContextLost() ? 'contesto' : 'errore')
    return false
  }
  publicAPI.bind()
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  gl.texSubImage3D(model.target, 0, 0, 0, provaInvio.sfasati && primo > 0 ? primo - 1 : primo, model.width, model.height, pezzi.length, model.format, model.openGLDataType, blocco as unknown as ArrayBufferView)
  publicAPI.deactivate()
  // Sul primo blocco qualunque errore vuol dire che la texture non accetta i voxel, e così su un blocco rimandato. Sugli
  // altri si guarda a segnale alzato, perché leggere l'errore ferma la pagina finché la scheda non ha copiato.
  const controllato = invio.blocchi === 0 || invio.verifica !== null
  if (controllato && errori(gl) !== 'nessuno') {
    ferma(invio, gl.isContextLost() ? 'contesto' : 'errore')
    return false
  }
  for (let i = primo; i < primo + pezzi.length; i++) model.updatedFrames[i] = null
  provaInvio.traccia?.push({ volumeId: invio.volumeId, primo, strati: pezzi.length, byte: testa.byteLength * pezzi.length, inVolo: invio.volo ? 1 : 0, inLettura: ponte.volume.loadStatus?.loading === true })
  invio.blocchi++
  const sync = provaInvio.fenceNulla ? null : gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
  const ora = performance.now()
  if (!sync) {
    invio.volo = null
    for (let i = primo; i < primo + pezzi.length; i++) model.updatedFrames[i] = true
    ferma(invio, gl.isContextLost() ? 'contesto' : 'fence')
    return false
  }
  if (invio.volo) {
    // Solo con `senzaAttesa`: quello di prima si dà per arrivato.
    invio.arrivati.fill(1, invio.volo.primo, invio.volo.primo + invio.volo.strati)
    lasciaVolo(invio)
  }
  // L'attesa di un blocco pieno, se c'era, finisce qui.
  if (invio.timer !== null) clearTimeout(invio.timer)
  invio.sbloccato = false
  invio.verifica = null
  invio.volo = { sync, primo, strati: pezzi.length, inizio: ora, ultimo: ora, atteso: 0, controllato }
  gl.flush()
  invio.timer = setTimeout(() => controlla(invio), CONTROLLO_MS)
  return true
}

function controlla(invio: Invio): void {
  invio.timer = null
  const { volo, ponte } = invio
  if (!volo || invio.stato !== 'attivo') return
  const { model } = ponte
  const gl = model.context
  if (model.deleted) {
    rilasciaInvio(model)
    return
  }
  if (gl.isContextLost()) {
    ferma(invio, 'contesto')
    return
  }
  const ora = performance.now()
  // Prima il segnale e poi la scadenza: un timer arrivato tardi non fa scadere un blocco già finito.
  const datoPerArrivato = provaInvio.prosegue && volo.atteso > provaInvio.scadenzaMs
  if (!datoPerArrivato && (provaInvio.trattieni || gl.getSyncParameter(volo.sync, gl.SYNC_STATUS) !== gl.SIGNALED)) {
    volo.atteso += Math.min(ora - volo.ultimo, PASSO_MASSIMO_MS)
    volo.ultimo = ora
    if (volo.atteso > provaInvio.scadenzaMs && !provaInvio.prosegue) ferma(invio, 'scadenza')
    else invio.timer = setTimeout(() => controlla(invio), CONTROLLO_MS)
    return
  }
  const esito = errori(gl)
  if (esito === 'grave') {
    ferma(invio, gl.isContextLost() ? 'contesto' : 'errore')
    return
  }
  if (esito === 'lieve' && !volo.controllato) {
    // Il segnale dice che la scheda ha finito, non che ha accettato gli strati.
    ridaiStrati(invio)
    lasciaVolo(invio)
    invio.verifica = volo.primo
    invio.sbloccato = true
    ponte.publicAPI.modified()
    ponte.autoLoad(invio.volumeId)
    return
  }
  invio.attesaMassimaMs = Math.max(invio.attesaMassimaMs, ora - volo.inizio)
  invio.arrivati.fill(1, volo.primo, volo.primo + volo.strati)
  lasciaVolo(invio)
  // Si va avanti solo se c'è un altro blocco da mandare: con i soli strati senza immagine si ridisegnerebbe all'infinito.
  if (contaStrati(invio).daInviare > 0) {
    ponte.publicAPI.modified()
    ponte.autoLoad(invio.volumeId)
  } else {
    invio.tampone = null
    aspettaImmagini(invio)
  }
  osservatore?.avanzato(invio.volumeId)
}

/**
 * Il punto d'ingresso dal file modificato, a ogni aggiornamento della texture. Falso: ci pensa Cornerstone come prima.
 * Con un blocco in volo non fa niente: i tre piani la chiamano nello stesso fotogramma, e il seguito lo dà il timer.
 */
export function inviaABlocchi(ponte: Ponte): boolean {
  const { model } = ponte
  const volumeId = model.volumeId ?? ''
  let invio = invii.get(model)
  if (!invio || invio.volumeId !== volumeId) {
    if (invio) lasciaVolo(invio)
    invio = {
      ponte,
      gl: model.context,
      volumeId,
      stato: 'attivo',
      arrivati: new Uint8Array(ponte.volume.imageIds.length),
      volo: null,
      capienza: MAX_STRATI,
      sbloccato: false,
      timer: null,
      blocchi: 0,
      attesaMassimaMs: 0,
      tampone: null,
      verifica: null
    }
    invii.set(model, invio)
  }
  invio.ponte = ponte
  if (provaInvio.comeLibreria) {
    model.updatedFrames.forEach((sporco, i) => {
      if (sporco && ponte.cache.getImage(ponte.volume.imageIds[i])) invio.arrivati[i] = 1
    })
    setTimeout(() => osservatore?.avanzato(volumeId), 0)
    return false
  }
  if (invio.stato !== 'attivo') return true
  if (provaInvio.senzaAttesa) {
    while (spedisci(invio));
    return true
  }
  if (!invio.volo) spedisci(invio)
  return true
}

/** La texture è stata distrutta o ha perso le risorse della scheda: niente timer né segnali superstiti. */
export function rilasciaInvio(model: ModelloTexture): void {
  const invio = invii.get(model)
  if (!invio || provaInvio.senzaAnnullo) return
  lasciaVolo(invio)
  invio.stato = 'annullato'
  invio.tampone = null
  invii.delete(model)
}

/** Smette di inviare un volume. Ripetibile senza danni; su un invio finito non fa niente. */
export function annullaInvio(volumeId: string): void {
  if (provaInvio.senzaAnnullo) return
  for (const invio of invii.values()) {
    if (invio.volumeId !== volumeId || invio.stato !== 'attivo') continue
    if (!invio.volo && contaStrati(invio).daInviare === 0 && invio.arrivati.every((a) => a === 1)) continue
    ridaiStrati(invio)
    lasciaVolo(invio)
    invio.stato = 'annullato'
    invio.tampone = null
  }
}

function contaStrati({ ponte, arrivati }: Invio): { daInviare: number; mancanti: number } {
  if (ponte.model.deleted) return { daInviare: 0, mancanti: arrivati.length }
  let daInviare = 0
  let mancanti = 0
  const { updatedFrames } = ponte.model
  for (let i = 0; i < arrivati.length; i++) {
    if (updatedFrames[i] && ponte.cache.getImage(ponte.volume.imageIds[i])) daInviare++
    else if (!arrivati[i]) mancanti++
  }
  return { daInviare, mancanti }
}

export interface StatoInvio {
  /** Un blocco aspetta la scheda, o ce n'è un altro da mandare. */
  inCorso: boolean
  /** Strati che la scheda non ha e che nessuna immagine in memoria può dare. */
  mancanti: number
  blocchi: number
  attesaMassimaMs: number
}

/** A che punto è l'invio di un volume; `null` se non è ancora cominciato. */
export function statoInvio(volumeId: string): StatoInvio | null {
  const suoi = [...invii.values()].filter((i) => i.volumeId === volumeId)
  if (suoi.length === 0) return null
  const stato: StatoInvio = { inCorso: false, mancanti: 0, blocchi: 0, attesaMassimaMs: 0 }
  for (const invio of suoi) {
    const { daInviare, mancanti } = contaStrati(invio)
    stato.inCorso ||= invio.volo !== null || daInviare > 0
    stato.mancanti = Math.max(stato.mancanti, mancanti)
    stato.blocchi += invio.blocchi
    stato.attesaMassimaMs = Math.max(stato.attesaMassimaMs, invio.attesaMassimaMs)
  }
  return stato
}

/** Per le prove: quanti timer e segnali della scheda sono ancora vivi. */
export const inviiInVolo = (): number => [...invii.values()].filter((i) => i.volo !== null || i.timer !== null).length

/** Per le prove: quanti invii restano in memoria, anche finiti. Chiusi gli studi dev'essere zero. */
export const inviiTenuti = (): number => invii.size

/** Per le prove: spegne ciò che un rosso ha lasciato vivo. */
export function dimenticaInvii(): void {
  for (const model of [...invii.keys()]) rilasciaInvio(model)
}
