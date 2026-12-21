import { percorsoMascherato, type ProfonditaDisco } from '../shared/percorso-registro'
import nodePath from 'node:path'
import { isAllowedIn, isInside } from './path-guard'
import { chiaveSenzaUid, seriesKeyOf, studyKeyOf } from '../shared/chiave-studio'

type PathApi = Pick<typeof nodePath, 'relative' | 'isAbsolute' | 'resolve' | 'sep'>

/**
 * Registro delle aperture servite da `dicomfs://`.
 *
 * Fino alla 1.1.4 l'imageId era fatto del solo percorso del file (`dicomfs://local/<percorso>`),
 * e cache immagini, cache dei dataset del loader e provider dei metadati sono tutti indicizzati
 * per imageId. Due CD diversi inseriti uno dopo l'altro nello stesso lettore hanno spesso
 * percorsi identici (`DICOM\P1\ST1\SE1\I1`: i masterizzatori usano nomi generici) e "Apri CD" è
 * additiva: nella riproduzione del difetto la serie del paziente B (attesa 224×224) mostrava
 * un'immagine 320×320 del paziente A presa dalla cache, con sopra nome e dati di B.
 *
 * Ora l'host dell'URL è la **chiave dell'apertura**, cioè lo `scanId` della scansione che ha
 * prodotto l'istanza (`scan-<uuid>`): due scansioni non condividono mai un imageId. Il main
 * tiene per ogni chiave la radice aperta e l'**identità del volume** letta all'avvio della
 * scansione (`stat(radice).dev`: su Windows è il numero di serie del volume, diverso per ogni CD
 * masterizzato; su macOS l'id del dispositivo). Una richiesta passa solo se la chiave è
 * registrata, se il file sta dentro la radice di **quella** chiave e se il volume del file è
 * ancora quello registrato: altrimenti il disco nel lettore è cambiato sotto le serie di
 * un'apertura precedente, e servirle significherebbe mostrare i file di un altro paziente.
 *
 * Il modulo è puro (niente `fs`, niente Electron) per poterlo verificare da
 * `scripts/test-dicomfs-guard.ts` con la semantica Windows, come `path-guard.ts`.
 */

/** Che cosa è un file censito: un'immagine (entra nelle serie) o un referto (non ha serie). */
export type TipoFile = 'immagine' | 'referto'

/**
 * Un PatientID visto per un percorso, con la fonte: l'header letto (`header`) o il solo record del
 * DICOMDIR (`dicomdir`). Stringa grezza, senza il solo padding (`normalizzaIdentificativo`):
 * lo scanner la consegna già ripulita da `ds.string`, che toglie anche A0 e tabulazioni.
 */
export interface ValoreCensito {
  valore: string
  fonte: 'header' | 'dicomdir'
}

/** Una scansione autorizzata: la radice aperta e l'identità del volume all'apertura. */
export interface Apertura {
  root: string
  dev: number
  /**
   * SOPInstanceUID atteso per percorso relativo alla radice, come la scansione l'ha trovato
   * (dall'header nella scansione completa, da 0004,1511 nel percorso DICOMDIR). Il volume da solo
   * non identifica il contenuto: una cartella con i file sostituiti ha lo stesso `dev`. `fonte`
   * dice da dove viene: un header letto davvero (vincolante sempre) o il solo DICOMDIR (vincolante
   * solo se l'indice si è mostrato affidabile).
   */
  sop: Map<string, VoceAttesa>
  /**
   * Header letti in questa scansione il cui UID non coincide con lo 0004,1511 del DICOMDIR. Se
   * sono più di zero l'indice non è una fonte affidabile: per le istanze note dal solo DICOMDIR
   * vale il **primo contenuto letto**.
   */
  discordanti: number
  /** UID del primo contenuto servito, per le istanze solo-DICOMDIR di un indice discordante. */
  primoContenuto: Map<string, string>
  /**
   * Componenti fra la radice e la cartella del disco, che il registro maschera
   * (`shared/percorso-registro.ts`); `undefined` finché la scansione non l'ha trovata: si maschera tutto.
   */
  profonditaDisco?: ProfonditaDisco
  /**
   * La chiave di studio (`shared/chiave-studio.ts`) di **ogni** file censito, anche
   * delle copie che il renderer scarterà e dei file senza SOPInstanceUID. È il censimento su cui
   * `decidi` nega i file di uno studio chiuso.
   */
  studioDi: Map<string, string>
  /**
   * SOP **effettivi** che il gestore ha accettato e servito per un file: nel ramo tollerante («UID
   * discordante con l'indice, stesso studio: servito») e al fissaggio del primo contenuto. Separato
   * da `primoContenuto`, che resta il valore della guardia d'integrità: qui si legge solo per
   * costruire le negazioni.
   */
  sopServiti: Map<string, Set<string>>
  /**
   * La chiave di serie (`shared/chiave-studio.ts`) delle **immagini** censite, per
   * percorso relativo come `studioDi`. I referti non hanno serie. Serve a riconoscere nel main gli
   * studi ambigui (serie attribuita anche a un altro studio), sulla popolazione del censimento.
   */
  serieDi: Map<string, string>
  /**
   * Il percorso assoluto **com'è scritto** di ogni file censito, per percorso relativo come
   * `studioDi`. Le chiavi sono in minuscolo su darwin e win32: chi deve aprire un file censito (il
   * riferimento dell'esportazione) lo apre da qui, non ricomponendo radice e chiave, che su un
   * volume che distingue le maiuscole non esisterebbe.
   */
  percorsoDi: Map<string, string>
  /** Immagine o referto, per percorso relativo. */
  tipoDi: Map<string, TipoFile>
  /**
   * Per **ogni** record, con o senza SOP, i PatientID non vuoti visti per
   * quel percorso, ciascuno con la sua fonte. **Ad accumulo**: un DICOMDIR difettoso può elencare lo
   * stesso percorso due volte, e un record vuoto dopo uno pieno non toglie niente. Mai un `set` che
   * sostituisce (manopola `senzaAccumulo`).
   */
  anagraficaDi: Map<string, ValoreCensito[]>
  /** Studi chiusi singolarmente in questa apertura. Vuoto: `decidi` non cambia niente. */
  chiusi: Set<string>
  /** Percorsi relativi negati: quelli degli studi chiusi e quelli che il renderer vi aveva collocato. */
  negatiPercorso: Set<string>
  /** SOPInstanceUID negati, uniti su tutte le aperture bersaglio della chiusura. */
  negatiSop: Set<string>
}

/** Il motivo strutturato di un rifiuto per studio chiuso (si conta, non si scrive il percorso). */
export const MOTIVO_STUDIO_CHIUSO = 'studio chiuso'

/**
 * Manopole dei controlli negativi dell'autorun e dei test: ognuna spegne
 * una regola. In produzione restano tutte false; il main le accende solo sotto `DVIEW_AUTORUN`.
 */
export const manopoleGuardia = {
  /** `decidi` risponde sempre sì. */
  senzaAppartenenza: false,
  /** Ogni apertura nega solo i SOP dei propri file, non l'unione. */
  senzaSopGlobale: false,
  /** L'unione delle negazioni non comprende i SOP serviti. */
  senzaSopServiti: false,
  /** `decidi` non guarda lo StudyInstanceUID letto dall'header. */
  senzaStudioLetto: false,
  /** `registra` accetta una chiave già usata (il comportamento di prima). */
  chiaviRiusabili: false,
  /**
   * `ancoraValida` torna booleana: il rifiuto perde il motivo, e un 403 per studio chiuso
   * durante la lettura si registra come «chiave revocata», col percorso (`-REGISTRO`).
   */
  senzaMotivo: false,
  /**
   * `anagraficaDi` si riempie con un `set` per percorso invece che ad accumulo: il
   * doppio record del DICOMDIR difettoso perde il PatientID che stava nel primo (`-ACCUMULO`).
   */
  senzaAccumulo: false
}

/**
 * Che cosa `dicomfs://` deve pretendere dal file. `uid` vincolante: diverso → 409. `primoContenuto`:
 * se `uid` manca si registra quello del primo file servito, e da lì in poi è vincolante lui.
 */
export interface AttesaContenuto {
  uid: string | undefined
  primoContenuto: boolean
  /**
   * Da dove viene l'atteso: header, solo DICOMDIR, o primo contenuto letto — quest'ultimo è un
   * file visto davvero, e vincola come un header. Studio e paziente sono sempre quelli del record.
   */
  fonte?: 'header' | 'dicomdir' | 'primo'
  studio?: string
  paziente?: string
}

/**
 * Ciò che la scansione sa di un file. Accanto all'UID ci sono StudyInstanceUID e PatientID del
 * record: un DICOMDIR può sbagliare lo
 * 0004,1511 di un **solo** file senza sbagliarne i campioni, e allora l'UID diverso non basta a
 * dire che il disco è un altro — lo dice lo studio.
 */
export interface VoceAttesa {
  uid: string
  fonte: 'header' | 'dicomdir'
  studio?: string
  paziente?: string
}

/**
 * Valore di un tag testuale confrontabile: senza spazi né NUL di riempimento. È un `trim()` completo,
 * quindi toglie anche U+00A0, tabulazioni e a capo. Non è un difetto: `ds.string` di dicom-parser fa già
 * `trim()` sul valore letto dal file, e il gestore di `dicomfs://` e l'indice vedono la stessa cosa.
 * Stringerla (o stringere il gestore) vorrebbe i byte grezzi e darebbe falsi 409; la regola stretta è
 * `normalizzaIdentificativo`, solo per l'esportazione (provato in `test:guard`, caso V4).
 */
export function pulisci(v: string | undefined): string | undefined {
  const t = v?.replace(/\0/g, '').trim()
  return t === '' ? undefined : t
}

/**
 * Il PatientID (e Issuer e nome) **dell'esportazione** si confronta byte per
 * byte, togliendo solo gli spazi ASCII 0x20 iniziali e finali e i NUL finali: il padding del DICOM.
 * `pulisci` (`String.prototype.trim`) toglie anche U+00A0, tabulazioni e a capo, e due identificativi
 * che differiscono per quei byte diventavano lo stesso. `pulisci` resta com'è: il gestore di
 * `dicomfs://` ne dipende (altro contratto). Assente se vuoto dopo la pulizia.
 */
export function normalizzaIdentificativo(v: string | undefined): string | undefined {
  const t = v?.replace(/^ +/, '').replace(/[ \0]+$/, '')
  return t === undefined || t === '' ? undefined : t
}

export type MotivoRifiuto = 'chiave sconosciuta' | 'fuori radice' | 'radice revocata' | typeof MOTIVO_STUDIO_CHIUSO

export type EsitoRichiesta =
  | { esito: 'ok'; apertura: Apertura }
  | { esito: 'rifiuto'; status: 403; motivo: MotivoRifiuto }

/** Esito di `decidi`: la stessa forma di `consenti`, senza l'apertura. */
export type EsitoDecisione = { esito: 'ok' } | { esito: 'rifiuto'; status: 403; motivo: typeof MOTIVO_STUDIO_CHIUSO }

/**
 * La decisione sull'appartenenza: un file di un'apertura che non ha
 * mai conosciuto una chiusura passa sempre, **senza chiusure il comportamento di prima non
 * cambia**. Dopo una chiusura passano solo i file censiti, di uno studio non chiuso, non negati
 * per percorso, e il cui SOP atteso **e** quello letto (se c'è) non sono negati.
 *
 * Anche lo **StudyInstanceUID letto** dall'header, se c'è, non deve essere di uno studio chiuso:
 * una copia di un file di X il cui SOP effettivo la chiusura non conosceva (mai servito, atteso del
 * DICOMDIR sbagliato), catalogata sotto Y in un'altra apertura, ha comunque nell'header lo studio
 * di X. Gli studi con la chiave sintetica non si chiudono, quindi lo UID letto basta.
 */
export function decidi(apertura: Apertura, rel: string, sopLetto?: string, studioLetto?: string): EsitoDecisione {
  if (manopoleGuardia.senzaAppartenenza || apertura.chiusi.size === 0) return { esito: 'ok' }
  const no: EsitoDecisione = { esito: 'rifiuto', status: 403, motivo: MOTIVO_STUDIO_CHIUSO }
  const studio = apertura.studioDi.get(rel)
  if (studio === undefined || apertura.chiusi.has(studio)) return no
  if (apertura.negatiPercorso.has(rel)) return no
  const atteso = apertura.sop.get(rel)?.uid
  if (atteso !== undefined && apertura.negatiSop.has(atteso)) return no
  if (sopLetto !== undefined && apertura.negatiSop.has(sopLetto)) return no
  if (!manopoleGuardia.senzaStudioLetto && studioLetto !== undefined && apertura.chiusi.has(studioLetto)) return no
  return { esito: 'ok' }
}

/** Ciò che una chiusura di studio ha negato, per la riga del registro (solo numeri). */
export interface EsitoChiusuraStudioRegistro {
  aperture: number
  file: number
  sop: number
}

/** Chiave e percorso portati da un URL `dicomfs://<chiave>/<percorso codificato>`. */
export interface RichiestaDicomfs {
  chiave: string
  filePath: string
  /**
   * `?documento=pdf`: chi chiede non vuole il file DICOM ma il solo PDF
   * incapsulato che contiene. Stessa chiave, stesso contenimento, stesso volume: tutte le guardie
   * valgono per il referto senza riscriverle. Assente vale falso.
   */
  documento?: true
}

/**
 * Ultimo segmento che la finestra del referto aggiunge all'URL: il visualizzatore PDF di Chromium
 * mostra in barra come titolo l'ultimo segmento del percorso, che nell'URL di un file è il
 * percorso intero codificato — con le cartelle del disco, e a volte il nome del paziente.
 * Con `?documento=pdf` il segmento si toglie prima di leggere il percorso; senza, non vale.
 */
export const SEGMENTI_TITOLO_REFERTO = { it: 'Referto.pdf', en: 'Report.pdf' } as const

/**
 * Scompone l'URL che arriva al protocollo. L'host è la chiave (lo schema è `standard`, quindi
 * Chromium lo porta in minuscolo: le chiavi nascono già minuscole da `crypto.randomUUID`), il
 * percorso è un solo segmento codificato con `encodeURIComponent`. Il `?frame=N` dei multiframe
 * sta nella query e non nel percorso: il file è lo stesso per tutti i frame. Dell'altra query,
 * `documento`, l'**unico** valore ammesso è `pdf`: qualunque altro (compreso vuoto, o ripetuto)
 * rende l'URL non valido, perché un valore sconosciuto non si deve poter scambiare per «il file»
 * e servire come tale. Le altre chiavi della query (`frame`) restano ignorate come sempre.
 */
export function parseDicomfsUrl(url: string): RichiestaDicomfs | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'dicomfs:' || u.hostname === '') return null
  const documento = u.searchParams.getAll('documento')
  if (documento.length > 0 && (documento.length !== 1 || documento[0] !== 'pdf')) return null
  let percorso = u.pathname
  const titolo = Object.values(SEGMENTI_TITOLO_REFERTO).find((s) => percorso.endsWith(`/${s}`))
  if (documento.length === 1 && titolo) percorso = percorso.slice(0, -(titolo.length + 1))
  let filePath: string
  try {
    filePath = decodeURIComponent(percorso.replace(/^\//, ''))
  } catch {
    return null
  }
  if (filePath === '') return null
  return documento.length === 1 ? { chiave: u.hostname, filePath, documento: true } : { chiave: u.hostname, filePath }
}

export class RegistroAperture {
  private readonly aperture = new Map<string, Apertura>()

  /**
   * `path` è iniettabile solo per i test (semantica `win32` da macOS). `insensibile`: le chiavi
   * del registro degli UID si confrontano senza maiuscole su Windows e macOS, come
   * `chiavePercorso` dello scanner: i filesystem lì non distinguono,
   * e lo stesso file scritto `DICOM\I1` o `dicom\i1` deve trovare lo stesso atteso. Il percorso
   * servito non cambia.
   */
  constructor(
    private readonly path: PathApi = nodePath,
    private readonly insensibile: boolean = process.platform === 'win32' || process.platform === 'darwin'
  ) {}

  get size(): number {
    return this.aperture.size
  }

  /**
   * Le chiavi già registrate nella vita del processo, comprese quelle revocate: una scansione che
   * ripresenta la chiave di un'apertura chiusa o revocata non deve riportarla in vita con un record
   * vuoto, senza le sue negazioni.
   */
  private readonly usate = new Set<string>()

  /** La chiave è già stata registrata una volta: non si riusa. */
  chiaveUsata(chiave: string): boolean {
    return this.usate.has(chiave)
  }

  /** Registra un'apertura; falso, senza effetti, se la chiave è già stata usata. */
  registra(chiave: string, root: string, dev: number): boolean {
    if (!manopoleGuardia.chiaviRiusabili && this.usate.has(chiave)) return false
    this.usate.add(chiave)
    this.aperture.set(chiave, {
      root: this.path.resolve(root),
      dev,
      sop: new Map(),
      discordanti: 0,
      primoContenuto: new Map(),
      studioDi: new Map(),
      serieDi: new Map(),
      percorsoDi: new Map(),
      tipoDi: new Map(),
      anagraficaDi: new Map(),
      sopServiti: new Map(),
      chiusi: new Set(),
      negatiPercorso: new Set(),
      negatiSop: new Set()
    })
    return true
  }

  /**
   * Le istanze che la scansione consegna al renderer: da qui in poi ogni richiesta di quel file
   * deve trovare lo stesso SOPInstanceUID. I record senza UID restano senza atteso (solo volume).
   * Restituisce quante discordanze indice/header ha portato questo lotto.
   *
   * Un DICOMDIR può dichiarare in 0004,1511 un UID diverso da quello del file (masterizzatore
   * che rigenera gli UID in uno dei due posti): preso per vincolante, ogni immagine di un disco
   * sano risponderebbe 409 e il disco non si potrebbe guardare. Per questo l'UID del solo
   * DICOMDIR vincola solo finché ogni header letto nella scansione gli dà ragione.
   */
  registraIstanze(
    chiave: string,
    istanze: Iterable<{
      filePath: string
      sopInstanceUID?: string
      fromHeader?: boolean
      sopInstanceUIDDicomdir?: string
      studyInstanceUID?: string
      patientId?: string
      studyDate?: string
      seriesInstanceUID?: string
      seriesNumber?: number
    }>,
    tipo: TipoFile = 'immagine'
  ): number {
    const apertura = this.aperture.get(chiave)
    if (!apertura) return 0
    let nuove = 0
    for (const ist of istanze) {
      if (ist.sopInstanceUIDDicomdir !== undefined && ist.sopInstanceUIDDicomdir !== ist.sopInstanceUID) nuove++
      // Lo studio di **ogni** record, prima del `continue` di quelli senza SOP. La
      // chiave è quella del renderer, calcolata sullo stesso `filePath` che il renderer riceve.
      const rel = this.relativo(apertura, ist.filePath)
      const studio = studyKeyOf(ist).key
      apertura.studioDi.set(rel, studio)
      apertura.percorsoDi.set(rel, ist.filePath)
      // Tipo e serie (le immagini soltanto) per l'esportazione.
      apertura.tipoDi.set(rel, tipo)
      if (tipo === 'immagine') apertura.serieDi.set(rel, seriesKeyOf(ist, studio))
      // Il PatientID di **ogni** record, prima del `continue` di quelli senza SOP e ad
      // accumulo (un record vuoto dopo uno pieno non toglie niente).
      const pid = normalizzaIdentificativo(ist.patientId)
      const fonte = ist.fromHeader === false ? 'dicomdir' : 'header'
      if (manopoleGuardia.senzaAccumulo) {
        apertura.anagraficaDi.set(rel, pid === undefined ? [] : [{ valore: pid, fonte }])
      } else if (pid !== undefined) {
        const visti = apertura.anagraficaDi.get(rel) ?? []
        if (!visti.some((v) => v.valore === pid && v.fonte === fonte)) visti.push({ valore: pid, fonte })
        apertura.anagraficaDi.set(rel, visti)
      }
      if (!ist.sopInstanceUID) continue
      apertura.sop.set(rel, {
        uid: ist.sopInstanceUID,
        fonte: ist.fromHeader === false ? 'dicomdir' : 'header',
        studio: pulisci(ist.studyInstanceUID),
        paziente: pulisci(ist.patientId)
      })
    }
    apertura.discordanti += nuove
    return nuove
  }

  /**
   * Che cosa pretendere dal file: l'UID dell'header sempre; quello del solo DICOMDIR se l'indice
   * non ha mai sbagliato in questa scansione, altrimenti il primo contenuto letto.
   */
  attesa(chiave: string, filePath: string): AttesaContenuto {
    const apertura = this.aperture.get(chiave)
    if (!apertura) return { uid: undefined, primoContenuto: false }
    const rel = this.relativo(apertura, filePath)
    const voce = apertura.sop.get(rel)
    if (!voce) return { uid: undefined, primoContenuto: false }
    const chi = { fonte: voce.fonte, studio: voce.studio, paziente: voce.paziente }
    if (voce.fonte === 'header' || apertura.discordanti === 0) return { uid: voce.uid, primoContenuto: false, ...chi }
    const primo = apertura.primoContenuto.get(rel)
    return { uid: primo, primoContenuto: true, ...chi, fonte: primo === undefined ? 'dicomdir' : 'primo' }
  }

  /**
   * Che cosa il censimento sa di un file (studio, serie, tipo, SOP atteso), per la
   * ricerca del main sulle coppie (chiave, percorso) dell'esportazione. `undefined` se la chiave non
   * è registrata o il file non è censito.
   */
  censimento(
    chiave: string,
    filePath: string
  ): { studio: string; serie?: string; tipo: TipoFile; sop?: string } | undefined {
    const apertura = this.aperture.get(chiave)
    if (!apertura) return undefined
    const rel = this.relativo(apertura, filePath)
    const studio = apertura.studioDi.get(rel)
    const tipo = apertura.tipoDi.get(rel)
    if (studio === undefined || tipo === undefined) return undefined
    return { studio, serie: apertura.serieDi.get(rel), tipo, sop: apertura.sop.get(rel)?.uid }
  }

  /** I PatientID censiti per il percorso, con la fonte (copia). */
  censitoPaziente(chiave: string, filePath: string): ValoreCensito[] {
    const apertura = this.aperture.get(chiave)
    if (!apertura) return []
    return (apertura.anagraficaDi.get(this.relativo(apertura, filePath)) ?? []).map((v) => ({ ...v }))
  }

  /**
   * Lo studio è ambiguo per il main? Sulla popolazione del censimento (immagini, copie
   * comprese, tutte le aperture di `chiavi`, per predefinito tutte): ha la chiave sintetica
   * `senza-uid|…`, oppure una sua serie è attribuita anche a un altro studio. Più severo del
   * pulsante del renderer, che decide dopo la deduplica (limite accettato).
   */
  studioAmbiguo(studio: string, chiavi: Iterable<string> = this.aperture.keys()): boolean {
    if (chiaveSenzaUid(studio)) return true
    const aperture = [...chiavi].map((c) => this.aperture.get(c)).filter((a): a is Apertura => a !== undefined)
    const serieDelloStudio = new Set<string>()
    for (const a of aperture) {
      for (const [rel, serie] of a.serieDi) if (a.studioDi.get(rel) === studio) serieDelloStudio.add(serie)
    }
    for (const a of aperture) {
      for (const [rel, serie] of a.serieDi) {
        if (serieDelloStudio.has(serie) && a.studioDi.get(rel) !== studio) return true
      }
    }
    return false
  }

  /** Primo contenuto servito per un'istanza solo-DICOMDIR di un indice discordante. */
  fissaPrimoContenuto(chiave: string, filePath: string, uid: string): void {
    const apertura = this.aperture.get(chiave)
    if (!apertura) return
    const rel = this.relativo(apertura, filePath)
    if (!apertura.primoContenuto.has(rel)) apertura.primoContenuto.set(rel, uid)
  }

  /**
   * Un SOP effettivo accettato e servito per il file (ramo tollerante, primo
   * contenuto). Non tocca `primoContenuto`: serve solo alle negazioni di una chiusura di studio.
   */
  registraServito(chiave: string, filePath: string, uid: string): void {
    const apertura = this.aperture.get(chiave)
    if (!apertura) return
    const rel = this.relativo(apertura, filePath)
    let insieme = apertura.sopServiti.get(rel)
    if (!insieme) apertura.sopServiti.set(rel, (insieme = new Set()))
    insieme.add(uid)
  }

  /** Le chiavi registrate: le aperture bersaglio di una chiusura di studio. */
  chiavi(): string[] {
    return [...this.aperture.keys()]
  }

  /**
   * Chiusura di uno studio sulle aperture `bersagli` (fissate dal gestore al suo
   * ingresso; quelle non più registrate si saltano). Prima calcola, poi applica. I file di X sono,
   * in ogni apertura, quelli censiti con `studioDi === studio` più i `percorsi` che il renderer
   * aveva collocato in X e che cadono nella radice di quell'apertura; l'insieme dei SOP di X è
   * l'unione, su **tutte** le aperture bersaglio, di atteso, primo contenuto e SOP serviti di quei
   * file. Così una copia di un'immagine di X in un'altra apertura è negata anche se il renderer
   * non ne ha mai visto il percorso.
   */
  chiudiStudio(studio: string, percorsi: readonly string[], bersagli: readonly string[]): EsitoChiusuraStudioRegistro {
    const piano: Array<{ apertura: Apertura; rels: Set<string>; sop: Set<string> }> = []
    const sopTutti = new Set<string>()
    const risolti = percorsi.map((p) => this.path.resolve(p))
    for (const chiave of bersagli) {
      const apertura = this.aperture.get(chiave)
      if (!apertura) continue
      const rels = new Set<string>()
      for (const [rel, st] of apertura.studioDi) if (st === studio) rels.add(rel)
      for (const file of risolti) {
        if (isInside(apertura.root, file, this.path)) rels.add(this.relativo(apertura, file))
      }
      const sop = new Set<string>()
      for (const rel of rels) {
        const atteso = apertura.sop.get(rel)?.uid
        if (atteso !== undefined) sop.add(atteso)
        const primo = apertura.primoContenuto.get(rel)
        if (primo !== undefined) sop.add(primo)
        if (!manopoleGuardia.senzaSopServiti) for (const u of apertura.sopServiti.get(rel) ?? []) sop.add(u)
      }
      for (const u of sop) sopTutti.add(u)
      piano.push({ apertura, rels, sop })
    }
    let file = 0
    for (const { apertura, rels, sop } of piano) {
      apertura.chiusi.add(studio)
      for (const rel of rels) apertura.negatiPercorso.add(rel)
      for (const u of manopoleGuardia.senzaSopGlobale ? sop : sopTutti) apertura.negatiSop.add(u)
      file += rels.size
    }
    return { aperture: piano.length, file, sop: sopTutti.size }
  }

  /** SOPInstanceUID vincolante per il file, se c'è (vedi `attesa`). */
  sopAtteso(chiave: string, filePath: string): string | undefined {
    return this.attesa(chiave, filePath).uid
  }

  private relativo(apertura: Apertura, filePath: string): string {
    const rel = this.path.relative(apertura.root, this.path.resolve(filePath))
    return this.insensibile ? rel.toLowerCase() : rel
  }

  get(chiave: string): Apertura | undefined {
    return this.aperture.get(chiave)
  }

  /** La cartella del disco trovata dalla scansione della chiave: da qui il registro la maschera fin lì. */
  fissaProfonditaDisco(chiave: string, profondita: ProfonditaDisco | undefined): void {
    const ap = this.aperture.get(chiave)
    if (ap) ap.profonditaDisco = profondita
  }

  /**
   * Revoca di una radice: via le chiavi aperte **su quella radice**. Non quelle delle
   * sottocartelle: una sottocartella aperta per conto suo (dialogo, trascinamento) è a sua volta
   * una radice autorizzata e deve restare servita — revocare più del necessario è il difetto che
   * la revoca mirata ha corretto. Una chiave di sottocartella che viveva della sola
   * autorizzazione della madre cade comunque, al controllo delle radici in `consenti`.
   */
  revocaRadice(root: string): number {
    const revocata = this.path.resolve(root)
    let tolte = 0
    for (const [chiave, apertura] of this.aperture) {
      if (apertura.root === revocata) {
        this.aperture.delete(chiave)
        tolte++
      }
    }
    return tolte
  }

  /** "Chiudi": nessuna chiave sopravvive, nemmeno se la stessa radice viene riaperta subito. */
  svuota(): void {
    this.aperture.clear()
  }

  /**
   * Il controllo che non richiede il disco: chiave registrata, file dentro la radice di quella
   * chiave, e radice ancora fra quelle autorizzate (difesa in profondità: le due strutture
   * vengono svuotate insieme, ma un'apertura non deve sopravvivere alla revoca della cartella
   * che la contiene anche se un giorno qualcuno dimenticasse di revocare le chiavi).
   * L'identità del volume si confronta dopo, con lo `stat` del file: vedi `stessoVolume`.
   */
  consenti(
    chiave: string,
    filePath: string,
    radiciAutorizzate: Iterable<string>,
    sopLetto?: string,
    studioLetto?: string
  ): EsitoRichiesta {
    const apertura = this.aperture.get(chiave)
    if (!apertura) return { esito: 'rifiuto', status: 403, motivo: 'chiave sconosciuta' }
    const file = this.path.resolve(filePath)
    if (!isInside(apertura.root, file, this.path)) return { esito: 'rifiuto', status: 403, motivo: 'fuori radice' }
    if (!isAllowedIn(radiciAutorizzate, file, this.path)) {
      return { esito: 'rifiuto', status: 403, motivo: 'radice revocata' }
    }
    // L'appartenenza, dopo i controlli di sempre. Senza chiusure risponde «sì».
    const d = decidi(apertura, this.relativo(apertura, file), sopLetto, studioLetto)
    if (d.esito === 'rifiuto') return d
    return { esito: 'ok', apertura }
  }

  /** Solo per l'autorun: simula il cambio di numero di serie del volume sotto una chiave. */
  alteraVolume(chiave: string): boolean {
    const apertura = this.aperture.get(chiave)
    if (!apertura) return false
    apertura.dev = apertura.dev + 1
    return true
  }
}

/**
 * Il volume del file è ancora quello aperto? Se no la risposta è **409**: il file esiste, sta
 * nel posto giusto, ma sul disco sbagliato.
 */
export function stessoVolume(apertura: Apertura, devDelFile: number): boolean {
  return apertura.dev === devDelFile
}

/** Tetto sul totale dei caratteri dei percorsi di una chiusura di studio (8 MB di testo). */
export const MAX_CARATTERI_PERCORSI_CHIUSURA = 8 * 1024 * 1024

/**
 * Un percorso dal renderer ammesso a restare tale: stringa non vuota, al più 4096 caratteri,
 * **assoluta e completa** (un relativo, o su Windows un percorso senza unità, si risolverebbe
 * rispetto al main). Su Windows `\DICOM\I1` è «assoluto» ma senza unità: `resolve` lo ancorerebbe
 * all'unità corrente del main, e così `///DICOM` (ultimo
 * passaggio). Servono l'unità (`C:\`) o un percorso di rete (`\\server\condivisione\…`).
 * Condivisa da `leggiPercorsiChiusura` e da `leggiCoppieEsportazione`.
 */
function percorsoDalRenderer(x: unknown, path: Pick<typeof nodePath, 'isAbsolute' | 'sep'>): x is string {
  if (typeof x !== 'string' || x.length === 0 || x.length > 4096 || !path.isAbsolute(x)) return false
  if (path.sep === '\\' && !/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/?.][^\\/]*[\\/][^\\/])/.test(x)) return false
  return true
}

/**
 * I percorsi di `dicom:close-study`: solo stringhe
 * non vuote, **assolute e complete** (un relativo, o su Windows un percorso senza unità, si
 * risolverebbe rispetto al main), al più `massimo` e con un tetto sul totale dei caratteri;
 * deduplicati e già risolti. `null` se la forma non va.
 */
export function leggiPercorsiChiusura(
  v: unknown,
  massimo: number,
  path: Pick<typeof nodePath, 'isAbsolute' | 'resolve' | 'sep'> = nodePath
): string[] | null {
  if (!Array.isArray(v) || v.length > massimo) return null
  let caratteri = 0
  const visti = new Set<string>()
  for (const x of v) {
    if (!percorsoDalRenderer(x, path)) return null
    caratteri += x.length
    if (caratteri > MAX_CARATTERI_PERCORSI_CHIUSURA) return null
    visti.add(path.resolve(x))
  }
  return [...visti]
}

/** Una voce dell'esportazione: la chiave dell'apertura e il percorso (già risolto) del file. */
export interface CoppiaEsportazione {
  chiave: string
  percorso: string
}

export type EsitoCoppieEsportazione =
  | { esito: 'ok'; coppie: CoppiaEsportazione[] }
  | { esito: 'rifiutata'; motivo: 'forma' | 'troppe' | 'coppia ripetuta' | 'sop ripetuto' }

const FORMA_CHIAVE = /^[0-9a-z-]{1,64}$/

/**
 * Le coppie (chiave dell'apertura, percorso) di `export:start`: una per file, più
 * quelle dei referti scelti. **Stessa validazione e stessi tetti** dei percorsi di
 * `leggiPercorsiChiusura` (`percorsoDalRenderer`, `massimo`, totale dei caratteri), ma ogni percorso
 * resta legato alla sua chiave e **nessuna deduplica**: una coppia ripetuta è un rifiuto, perché
 * una cartella esportata con la stessa istanza due volte non è quella che l'utente ha scelto. Anche
 * lo stesso SOP atteso fra due voci diverse (una copia dello stesso file sotto un'altra chiave o un
 * altro percorso) è un rifiuto: `sopDi` lo dà dal registro, il payload non lo porta. L'identità
 * della coppia segue la regola delle maiuscole di `RegistroAperture.relativo` (`insensibile`).
 */
export function leggiCoppieEsportazione(
  v: unknown,
  massimo: number,
  opzioni: {
    sopDi?: (chiave: string, percorso: string) => string | undefined
    path?: Pick<typeof nodePath, 'isAbsolute' | 'resolve' | 'sep'>
    insensibile?: boolean
  } = {}
): EsitoCoppieEsportazione {
  const path = opzioni.path ?? nodePath
  const insensibile = opzioni.insensibile ?? (process.platform === 'win32' || process.platform === 'darwin')
  if (!Array.isArray(v)) return { esito: 'rifiutata', motivo: 'forma' }
  if (v.length > massimo) return { esito: 'rifiutata', motivo: 'troppe' }
  let caratteri = 0
  const coppie: CoppiaEsportazione[] = []
  const viste = new Set<string>()
  const sopVisti = new Set<string>()
  for (const x of v) {
    if (typeof x !== 'object' || x === null || Array.isArray(x)) return { esito: 'rifiutata', motivo: 'forma' }
    const { chiave, percorso } = x as Record<string, unknown>
    if (typeof chiave !== 'string' || !FORMA_CHIAVE.test(chiave) || !percorsoDalRenderer(percorso, path)) {
      return { esito: 'rifiutata', motivo: 'forma' }
    }
    caratteri += percorso.length
    if (caratteri > MAX_CARATTERI_PERCORSI_CHIUSURA) return { esito: 'rifiutata', motivo: 'forma' }
    const risolto = path.resolve(percorso)
    const identita = `${chiave}\0${insensibile ? risolto.toLowerCase() : risolto}`
    if (viste.has(identita)) return { esito: 'rifiutata', motivo: 'coppia ripetuta' }
    viste.add(identita)
    const sop = opzioni.sopDi?.(chiave, risolto)
    if (sop !== undefined) {
      if (sopVisti.has(sop)) return { esito: 'rifiutata', motivo: 'sop ripetuto' }
      sopVisti.add(sop)
    }
    coppie.push({ chiave, percorso: risolto })
  }
  return { esito: 'ok', coppie }
}

/**
 * Percorso da scrivere nel registro: relativo alla radice, mai assoluto, e mascherato fino alla cartella del
 * disco (niente dati del paziente).
 */
export function percorsoPerRegistro(apertura: Apertura | undefined, filePath: string, path: PathApi = nodePath): string {
  if (!apertura) return '(fuori da ogni apertura)'
  const rel = path.relative(apertura.root, path.resolve(filePath))
  if (rel === '' || path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) {
    return '(fuori radice)'
  }
  return percorsoMascherato(rel, apertura.profonditaDisco)
}
