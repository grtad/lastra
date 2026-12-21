/**
 * Il motore dell'esportazione: validazione della richiesta, file di riferimento e nome della cartella,
 * destinazione e residui, scrittura (`esporta-scrittura.ts`), verifica (`esporta-verifica.ts`),
 * pubblicazione e pulizia.
 *
 * **Niente Electron e niente `fs`**: il disco di destinazione (`DestinazioneIO`), il disco della
 * sorgente (`LetturaIO`), il dialogo, l'orologio, i contatori della precedenza, il registro, gli
 * eventi e l'annullamento sono iniettati, e `test:esporta-motore` li prova su un filesystem finto con
 * due volumi. Il collegamento con l'app (riserva, ingressi, IPC, annullamenti dall'esterno, uscita) sta
 * in `esporta-ciclo.ts`: qui c'è l'interfaccia che quel modulo chiama (`validaRichiestaEsportazione`,
 * `avviaEsportazione`).
 *
 * Il percorso, in ordine: dialogo; destinazione (`realpath` uguale al percorso scelto senza
 * maiuscole, né dentro né sopra una radice, `devDest`); residui segnalati; file di riferimento (solo
 * prefisso, riscontro dell'identità col proprio censito); nome e collisione; provvisoria
 * `.lastra-<uuid>.parziale`; ogni file con il lettore dell'esportazione (`copiaFileEsportazione`:
 * riscontro dell'identità in `inizia`, dopo la guardia del SOP);
 * DICOMDIR per ultimo; verifica; ricontrolli e **punto di conclusione**: l'annullamento arrivato
 * prima ferma tutto e porta alla pulizia, dopo si attende l'esito del `rename`.
 *
 * Nessun testo visibile all'utente: gli esiti escono come codici; il registro riceve le sole
 * righe di `esporta-registro.ts`, senza dati del paziente.
 */
import nodePath from 'node:path'
import { isInside } from './path-guard'
import {
  MOTIVO_STUDIO_CHIUSO,
  leggiCoppieEsportazione,
  pulisci,
  type CoppiaEsportazione,
  type RegistroAperture
} from './dicomfs-guard'
import {
  codiceDi,
  copiaFileEsportazione,
  leggiPrefissoEsportazione,
  type ConsumatoreCopia,
  type ContestoLettura,
  type EsitoCopia,
  type LetturaFile,
  type LetturaIO,
  type SoglieLettura
} from './esporta-lettura'
import { riscontraIdentita, type IdentitaLetta, type ManopoleIdentita, type ValoreIdentita } from './esporta-identita'
import { nomeCartellaEsportazione, ordinaCandidatiRiferimento, type CandidatoRiferimento } from './esporta-nomi'
import { attendiPrecedenza, type SegnaliPrecedenza, type TempoPrecedenza } from './esporta-precedenza'
import {
  rigaEsportazioneAvviata,
  rigaEsportazioneConclusa,
  rigaEsportazioneInterrotta,
  rigaEsportazionePuliziaNonRiuscita,
  rigaEsportazioneResidui,
  type MotivoInterruzione
} from './esporta-registro'
import {
  InterruzioneEsportazione,
  Scrittore,
  interruzioneDaErroreFs,
  type DestinazioneIO,
  type HandleDestinazione,
  type ManopoleScrittura,
  type PercorsoEsportazione
} from './esporta-scrittura'
import { verificaScritti, type ManopoleVerifica } from './esporta-verifica'
import { scriviDicomdir, tipoFogliaDaSopClass, type FileScritto, type TipoFoglia, type ValoriFile } from './dicomdir-scrittura'
import { UID_IMPLEMENTAZIONE_LASTRA } from './headerless-dicom'
import type {
  EsitoEvento,
  EsitoPulizia,
  EventoEsportazione,
  FaseEsportazione,
  MotivoRifiutoRichiesta
} from '../shared/esportazione'

// ---------------------------------------------------------------------------------------------
// Validazione della richiesta

/** Perché una richiesta non passa: tutta la richiesta cade, prima del dialogo. */
export type MotivoRifiuto = MotivoRifiutoRichiesta

/** Una richiesta che ha passato la validazione: l'unica forma che `avviaEsportazione` accetta. */
export interface RichiestaEsportazione {
  /** La chiave dello studio (lo StudyInstanceUID: gli studi con la chiave sintetica sono ambigui e non passano). */
  studio: string
  /** Una voce per file: (chiave dell'apertura, percorso già risolto), nell'ordine del renderer. */
  voci: CoppiaEsportazione[]
  /** Quante voci sono immagini e quanti referti, dal censimento (per «avviata: N file, M referti»). */
  immagini: number
  referti: number
}

export type EsitoValidazione =
  | { esito: 'ok'; richiesta: RichiestaEsportazione }
  | { esito: 'rifiutata'; motivo: MotivoRifiuto }

export interface ContestoValidazione {
  registro: RegistroAperture
  /** Le radici autorizzate, per riferimento. */
  radici: Iterable<string>
  path?: Pick<typeof nodePath, 'isAbsolute' | 'resolve' | 'sep'>
  insensibile?: boolean
}

// fuori catalogo: i motivi di rifiuto di `consenti` sono identificativi del registro, mai testi visibili
const MOTIVI_REGISTRO: Record<string, MotivoRifiuto> = {
  'chiave sconosciuta': 'chiave-sconosciuta',
  'fuori radice': 'fuori-radice',
  'radice revocata': 'radice-revocata',
  [MOTIVO_STUDIO_CHIUSO]: 'studio-chiuso'
}

/**
 * La richiesta di `export:start` (`{ studio, voci }`) dal renderer. `leggiCoppieEsportazione`
 * (forma, tetti, coppie e SOP ripetuti), poi **il main ricontrolla ogni voce**: chiave registrata,
 * `consenti`, studio del censimento uguale a quello chiesto; e l'ambiguità sulla popolazione del
 * censimento (chiave sintetica o serie attribuita anche a un altro studio). Una voce che non passa fa
 * cadere tutta la richiesta. Uno studio di soli referti è ammesso. Sincrona, senza I/O.
 */
export function validaRichiestaEsportazione(ctx: ContestoValidazione, v: unknown, massimo: number): EsitoValidazione {
  const rifiuta = (motivo: MotivoRifiuto): EsitoValidazione => ({ esito: 'rifiutata', motivo })
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return rifiuta('forma')
  const { studio, voci } = v as Record<string, unknown>
  if (typeof studio !== 'string' || studio === '' || studio.length > 4096) return rifiuta('forma')
  const coppie = leggiCoppieEsportazione(voci, massimo, {
    sopDi: (chiave, percorso) => ctx.registro.sopAtteso(chiave, percorso),
    path: ctx.path,
    insensibile: ctx.insensibile
  })
  if (coppie.esito === 'rifiutata') {
    // fuori catalogo: il motivo di `leggiCoppieEsportazione` è un identificativo del registro
    return rifiuta(coppie.motivo === 'forma' ? 'forma' : coppie.motivo === 'troppe' ? 'troppe' : coppie.motivo === 'sop ripetuto' ? 'sop-ripetuto' : 'coppia-ripetuta')
  }
  if (coppie.coppie.length === 0) return rifiuta('vuota')
  let immagini = 0
  let referti = 0
  for (const c of coppie.coppie) {
    const e = ctx.registro.consenti(c.chiave, c.percorso, ctx.radici)
    if (e.esito !== 'ok') return rifiuta(MOTIVI_REGISTRO[e.motivo] ?? 'forma')
    const censito = ctx.registro.censimento(c.chiave, c.percorso)
    if (censito === undefined) return rifiuta('non-censito')
    if (censito.studio !== studio) return rifiuta('studio-diverso')
    if (censito.tipo === 'referto') referti++
    else immagini++
  }
  if (ctx.registro.studioAmbiguo(studio)) return rifiuta('studio-ambiguo')
  return { esito: 'ok', richiesta: { studio, voci: coppie.coppie, immagini, referti } }
}

// ---------------------------------------------------------------------------------------------
// Eventi, esiti, contesto

// Fasi, eventi ed esiti terminali sono tipi condivisi con il renderer: `shared/esportazione.ts`.
export type { EsitoEvento, EsitoPulizia, EventoEsportazione, FaseEsportazione }

export interface RiepilogoEsportazione {
  copiati: number
  illeggibili: number
  nonRappresentabili: number
  byte: number
  secondi: number
  attesePrecedenza: number
  residui: number
}

export type EsitoEsportazione =
  | {
      esito: 'conclusa'
      nomeCartella: string
      /** Il percorso della cartella pubblicata: lo conosce solo il main (`export:mostra`). */
      percorso: string
      riepilogo: RiepilogoEsportazione
    }
  | {
      esito: 'annullata' | 'interrotta'
      motivo: MotivoInterruzione
      codice?: string
      pulizia: EsitoPulizia
      /** Voci che la pulizia non è riuscita a togliere. */
      vociRimaste: number
      riepilogo: RiepilogoEsportazione
    }

/** I controlli negativi del motore, per le prove: ognuno spegne una regola. In produzione sono tutti spenti. */
export interface ManopoleEsportazione extends ManopoleScrittura, ManopoleVerifica, ManopoleIdentita {
  /** Il riscontro dell'identità del paziente non si esegue: `senzaIdentita`. */
  senzaIdentita?: boolean
  /** La guardia del SOP contro il registro non si esegue: `senzaSop`. */
  senzaSop?: boolean
  /** Un'interruzione del lettore vale un file illeggibile: `senzaMotivo`. */
  senzaMotivo?: boolean
  /** L'attesa di precedenza non si fa: `senzaPrecedenza`. */
  senzaPrecedenza?: boolean
  /** Il registro riceve anche il percorso della destinazione e il nome della cartella: `senzaPrivato`. */
  senzaPrivato?: boolean
}

export interface ContestoEsportazione {
  /** La sorgente: l'I/O del lettore (`open`, `statDev`, `realpath`). */
  io: LetturaIO
  registro: RegistroAperture
  /** Le radici autorizzate, per riferimento (come le legge `consenti`). */
  radici: Iterable<string>
  /** `withIoRetry` in produzione. */
  retry: ContestoLettura['retry']
  ritentativo?(): void
  soglie?: SoglieLettura
  /** La semantica dei percorsi (di norma `node:path`). */
  path?: PercorsoEsportazione
  /** Confronto dei percorsi senza maiuscole (di norma su Windows e macOS). */
  insensibile?: boolean
  /** Il disco della destinazione. */
  dest: DestinazioneIO
  /** Il dialogo di scelta della cartella; `undefined` se l'utente rinuncia. */
  scegliCartella(): Promise<string | undefined>
  /**
   * Il motivo per cui l'esportazione è stata fermata da fuori («Annulla», «Chiudi», chiusura dello
   * studio, revoca della radice, perdita della pagina, uscita), o `undefined`. È **sincrona**: il motore
   * la interroga fra un'operazione e l'altra e nello stesso blocco del punto di conclusione.
   */
  annullo(): MotivoInterruzione | undefined
  /** I contatori della visualizzazione, che ha la precedenza sulle letture dell'esportazione. */
  segnali: SegnaliPrecedenza
  /** Il tempo (`performance.now()` e `setTimeout` di norma). */
  tempo?: TempoPrecedenza
  /** Ogni evento, in ordine. */
  evento(e: EventoEsportazione): void
  /** Una riga del registro diagnostico: arrivano solo le righe di `esporta-registro.ts`. */
  diag(riga: string): void
  /** Un UUID (`crypto.randomUUID`): nome della provvisoria e File-set UID. */
  nuovoUuid(): string
  /** Un'eccezione che il motore non si aspettava (diagnostica; mai nel registro: può contenere percorsi). */
  errore?(err: unknown): void
  manopole?: ManopoleEsportazione
}

/** L'operazione in corso: il suo esito terminale e il suo stato, per chi la governa (`esporta-ciclo.ts`). */
export interface OperazioneEsportazione {
  /** Si risolve una sola volta, all'esito terminale (e mai con un rifiuto). */
  fine: Promise<EsitoEsportazione>
  fase(): FaseEsportazione
  /** L'ultimo evento emesso (la fotografia per `export:stato`). */
  ultimoEvento(): EventoEsportazione
}

// ---------------------------------------------------------------------------------------------
// Dettagli

/** La radice delle SOP Class dei documenti incapsulati (PS3.4: 104.1 PDF, 104.2 CDA, 104.3-104.5 STL, OBJ, MTL). */
const PREFISSO_DOCUMENTI_INCAPSULATI = '1.2.840.10008.5.1.4.1.1.104.'

/** La forma della cartella provvisoria, con cui si riconoscono anche i residui di esportazioni interrotte. */
const FORMA_PROVVISORIA = /^\.lastra-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.parziale$/i

/** Il tipo di foglia che il file giustifica: ENCAP DOC per il PDF incapsulato, IMAGE per un'immagine, nessuno per il resto. */
function tipoDelFile(l: LetturaFile): TipoFoglia | null {
  if (!l.rappresentabilita.rappresentabile) return null
  if (tipoFogliaDaSopClass(l.rappresentabilita.sopClassUID) === 'ENCAP DOC') return 'ENCAP DOC'
  // Gli altri documenti incapsulati (CDA, STL, OBJ, MTL: 104.2-104.5) non sono immagini anche se portano Pixel
  // Data, Rows e Columns: la verifica a fine scrittura li rifiuterebbe come IMAGE e cadrebbe l'intera
  // esportazione.
  if (l.rappresentabilita.sopClassUID.startsWith(PREFISSO_DOCUMENTI_INCAPSULATI)) return null
  return l.immagine ? 'IMAGE' : null
}

/** Il file non si copia (non ha una serie per il DICOMDIR, il suo SOP è già stato scritto, o è di un tipo diverso da quello censito): si conta a parte. */
class SaltaFile extends Error {
  constructor(readonly motivo: 'senza-serie' | 'sop-ripetuto' | 'tipo-discordante') {
    super(motivo)
  }
}

const cifre = (n: number, quante: number): string => String(n).padStart(quante, '0')

/** Il PatientID del riferimento come lo decodifica il verificatore del DICOMDIR: UTF-8 solo con `ISO_IR 192`. */
function patientIdPerVerificatore(v: ValoriFile): string {
  const p = v.patientId
  if (p === undefined) return ''
  const crudo = typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p)
  const utf8 = (v.charset ?? '').split('\\').map((c) => c.trim()).includes('ISO_IR 192')
  return (utf8 ? crudo.toString('utf8') : crudo.toString('latin1')).trim()
}

const grezzo = (t: string | Uint8Array | undefined): string | undefined =>
  t === undefined ? undefined : typeof t === 'string' ? t : Buffer.from(t).toString('latin1')

/** Il File-set UID: un UUID come UID nella radice `2.25`. */
function uidDaUuid(uuid: string): string {
  return `2.25.${BigInt(`0x${uuid.replace(/-/g, '')}`).toString(10)}`
}

interface Riferimento {
  voce: { chiave: string; file: string }
  lettura: LetturaFile
}

/** Un file di cui il motore ha deciso la sorte: scritto, con ciò che serve al DICOMDIR e alla verifica. */
interface Scritto {
  voce: CoppiaEsportazione
  percorso: string
  byte: number
  file: FileScritto
}

/**
 * Parte l'esportazione di una richiesta **già validata** (`validaRichiestaEsportazione`). Torna subito:
 * il lavoro è nella promessa `fine`, che non si rifiuta mai. Il percorso da cui uscire è uno solo:
 * un esito terminale.
 */
export function avviaEsportazione(ctx: ContestoEsportazione, richiesta: RichiestaEsportazione): OperazioneEsportazione {
  const m = ctx.manopole ?? {}
  const path: PercorsoEsportazione = ctx.path ?? nodePath
  const insensibile = ctx.insensibile ?? (process.platform === 'win32' || process.platform === 'darwin')
  const norm = (p: string): string => {
    const r = path.resolve(p)
    return insensibile ? r.toLowerCase() : r
  }
  const adesso = ctx.tempo?.adesso ?? ((): number => performance.now())
  const inizio = adesso()

  // ---- stato ---------------------------------------------------------------------------------
  let fase: FaseEsportazione = 'riservata'
  let seq = 0
  let evento: EventoEsportazione = {
    seq: 0,
    fase,
    fatti: 0,
    totale: richiesta.voci.length,
    illeggibili: 0,
    nonRappresentabili: 0,
    inAttesa: false,
    residui: 0
  }
  let fatti = 0
  let illeggibili = 0
  let nonRappresentabili = 0
  let byteScritti = 0
  let attese = 0
  let residui = 0
  let writer: Scrittore | undefined

  const emetti = (parziale: Partial<Omit<EventoEsportazione, 'seq'>> = {}): void => {
    evento = { ...evento, ...parziale, fase, fatti, illeggibili, nonRappresentabili, residui, seq: ++seq }
    try {
      ctx.evento(evento)
    } catch (err) {
      ctx.errore?.(err)
    }
  }
  const imposta = (f: FaseEsportazione): void => {
    fase = f
  }
  const riepilogo = (): RiepilogoEsportazione => ({
    copiati: fatti - illeggibili - nonRappresentabili,
    illeggibili,
    nonRappresentabili,
    byte: byteScritti,
    secondi: (adesso() - inizio) / 1000,
    attesePrecedenza: attese / 1000,
    residui
  })

  const controlla = (): void => {
    const motivo = ctx.annullo()
    if (motivo !== undefined) throw new InterruzioneEsportazione(motivo)
  }

  // ---- il lettore ----------------------------------------------------------------------------
  // La guardia del SOP contro il registro si spegne con una manopola (`senzaSop`): il registro
  // che il lettore vede non conosce più l'atteso.
  const registroLettura: RegistroAperture = m.senzaSop
    ? Object.assign(Object.create(ctx.registro) as RegistroAperture, {
        attesa: () => ({ uid: undefined, primoContenuto: false })
      })
    : ctx.registro
  let inAttesa = false
  const attendi = async (): Promise<'libera' | 'annullata'> => {
    if (m.senzaPrecedenza) return 'libera'
    const t = adesso()
    const r = await attendiPrecedenza(ctx.segnali, () => ctx.annullo() !== undefined, {
      tempo: ctx.tempo,
      inAttesa: (a) => {
        inAttesa = a
        emetti({ inAttesa })
      }
    })
    attese += adesso() - t
    return r
  }
  const ctxLettura: ContestoLettura = {
    io: ctx.io,
    registro: registroLettura,
    radici: ctx.radici,
    retry: ctx.retry,
    attendi,
    annullo: ctx.annullo,
    ritentativo: ctx.ritentativo,
    soglie: ctx.soglie,
    path,
    insensibile
  }

  // ---- l'identità ----------------------------------------------------------------------------
  const mi: ManopoleIdentita = { senzaAnonimo: m.senzaAnonimo, senzaCensito: m.senzaCensito }
  /** Identità: il motivo se non va bene, altrimenti `fissa`, che riporta di file in file il primo PatientID e il primo Issuer. */
  let primoPaziente: ValoreIdentita | undefined
  /** Il primo Issuer of Patient ID visto, riportato di file in file come il primo PatientID. */
  let primoEmittente: ValoreIdentita | undefined
  type Riscontro = { motivo: MotivoInterruzione } | { motivo?: undefined; fissa: () => void }
  const riscontra = (
    riferimento: IdentitaLetta,
    file: IdentitaLetta,
    censitoRiferimento: ReturnType<RegistroAperture['censitoPaziente']>,
    censitoFile: ReturnType<RegistroAperture['censitoPaziente']>
  ): Riscontro => {
    if (m.senzaIdentita) return { fissa: () => undefined }
    const r = riscontraIdentita(riferimento, file, { riferimento: censitoRiferimento, file: censitoFile }, primoPaziente, mi, primoEmittente)
    if (r.esito === 'diverso') return { motivo: 'conflitto-identita' }
    if (r.esito === 'non-riscontrabile') return { motivo: 'identita-non-verificabile' }
    // I valori restano in sospeso; li fissa chi chiama quando il file è entrato fra gli scritti. Un
    // file poi saltato (senza serie, SOP ripetuto, non rappresentabile) o illeggibile non decide l'Issuer né il
    // PatientID di tutta la copia.
    return {
      fissa: () => {
        primoPaziente = r.primoPaziente
        primoEmittente = r.primoEmittente
      }
    }
  }

  // ---- il riferimento ------------------------------------------------------------------------
  const scegliRiferimento = async (): Promise<Riferimento> => {
    const candidati: CandidatoRiferimento[] = []
    const chiaveDi = new Map<CandidatoRiferimento, string>()
    for (const chiave of [...ctx.registro.chiavi()].sort()) {
      const apertura = ctx.registro.get(chiave)
      if (!apertura) continue
      for (const [rel, studio] of apertura.studioDi) {
        if (studio !== richiesta.studio) continue
        const c: CandidatoRiferimento = {
          percorso: apertura.percorsoDi.get(rel) ?? path.join(apertura.root, rel),
          sop: apertura.sop.get(rel)?.uid,
          tipo: apertura.tipoDi.get(rel) ?? 'immagine'
        }
        candidati.push(c)
        chiaveDi.set(c, chiave)
      }
    }
    for (const c of ordinaCandidatiRiferimento(candidati, { path, insensibile })) {
      controlla()
      const voce = { chiave: chiaveDi.get(c) as string, file: c.percorso }
      const e = await leggiPrefissoEsportazione(ctxLettura, voce)
      if (e.esito === 'interruzione') throw new InterruzioneEsportazione(e.motivo)
      // Un guasto del file (illeggibile, non rappresentabile) passa al candidato successivo, e così un
      // file che dice di essere di un altro studio: non è il riferimento di questo.
      if (e.esito !== 'ok') continue
      if (pulisci(e.lettura.letto.studio) !== richiesta.studio) continue
      return { voce, lettura: e.lettura }
    }
    throw new InterruzioneEsportazione('studio-illeggibile')
  }

  // ---- il corpo ------------------------------------------------------------------------------
  let destReale = ''
  let nomeCartella = ''
  let provvisoria = ''
  let finale = ''
  let handleCorrente: HandleDestinazione | undefined

  const chiudiSilenzioso = async (fh: HandleDestinazione | undefined): Promise<void> => {
    try {
      await fh?.close()
    } catch {
      // l'handle è già in cattive acque: la voce è nell'elenco e la pulizia decide
    }
  }
  const chiudiCorrente = async (): Promise<void> => {
    await chiudiSilenzioso(handleCorrente)
    handleCorrente = undefined
  }
  /** Tutto `dati` da `posizione`: una scrittura corta si completa, un errore di `fs` diventa un'interruzione col suo motivo. */
  const scriviTutto = async (fh: HandleDestinazione, dati: Uint8Array, posizione: number): Promise<void> => {
    try {
      let fatto = 0
      while (fatto < dati.length) {
        const { bytesWritten } = await fh.write(dati, fatto, dati.length - fatto, posizione + fatto)
        if (bytesWritten <= 0) throw Object.assign(new Error('scrittura-nulla'), { code: 'EIO' })
        fatto += bytesWritten
      }
    } catch (err) {
      throw interruzioneDaErroreFs(err)
    }
  }
  const sincronizzaEChiudi = async (fh: HandleDestinazione): Promise<void> => {
    try {
      await fh.sync()
      await fh.close()
    } catch (err) {
      await chiudiCorrente()
      throw interruzioneDaErroreFs(err)
    }
    handleCorrente = undefined
  }

  const prepara = async (): Promise<Riferimento> => {
    controlla()
    const scelta = await ctx.scegliCartella()
    controlla()
    if (scelta === undefined) throw new InterruzioneEsportazione('annullata')

    // La destinazione. `realpath` nativo uguale al percorso scelto senza maiuscole.
    if (!path.isAbsolute(scelta)) throw new InterruzioneEsportazione('destinazione-non-valida')
    const scelto = path.resolve(scelta)
    try {
      destReale = await ctx.dest.realpath(scelto)
    } catch (err) {
      throw new InterruzioneEsportazione('destinazione-non-valida', codiceDi(err))
    }
    controlla()
    if (!m.senzaRealpath) {
      if (norm(destReale) !== norm(scelto)) throw new InterruzioneEsportazione('destinazione-non-valida')
      // Né dentro né sopra una radice autorizzata, sui percorsi reali (e sui nominali, se il reale non risolve).
      for (const radice of [...ctx.radici]) {
        const confronti = [path.resolve(radice)]
        try {
          confronti.push(await ctx.io.realpath(radice))
        } catch {
          // radice che non risolve: resta il nominale
        }
        for (const r of confronti) {
          if (isInside(norm(r), norm(destReale), path) || isInside(norm(destReale), norm(r), path)) {
            throw new InterruzioneEsportazione('destinazione-non-valida')
          }
        }
      }
    }
    controlla()
    let devDest: number
    try {
      devDest = (await ctx.dest.stat(destReale)).dev
    } catch (err) {
      throw new InterruzioneEsportazione('destinazione-non-valida', codiceDi(err))
    }
    writer = new Scrittore(ctx.dest, { reale: destReale, dev: devDest }, path, insensibile, m)
    imposta('in-corso')
    emetti()

    // I residui di esportazioni interrotte sono solo segnalati, mai cancellati.
    let presenti
    try {
      presenti = await ctx.dest.elenca(destReale)
    } catch (err) {
      throw new InterruzioneEsportazione('destinazione-non-valida', codiceDi(err))
    }
    residui = presenti.filter((v) => v.cartella && FORMA_PROVVISORIA.test(v.nome)).length
    if (residui > 0) ctx.diag(rigaEsportazioneResidui(residui))
    emetti()
    controlla()

    // Il file di riferimento, il riscontro della sua identità col proprio censito (prima di usarlo), il nome.
    const rif = await scegliRiferimento()
    const censRif = ctx.registro.censitoPaziente(rif.voce.chiave, rif.voce.file)
    const dubbio = riscontra(rif.lettura.identita, rif.lettura.identita, censRif, censRif)
    if (dubbio.motivo !== undefined) throw new InterruzioneEsportazione(dubbio.motivo)
    // Il riferimento non è un file saltato: i suoi valori vincolano subito (il confronto col riferimento non cambia).
    dubbio.fissa()
    const v = rif.lettura.valori
    const nome = nomeCartellaEsportazione(
      {
        patientName: rif.lettura.identita.nome,
        patientId: rif.lettura.identita.paziente,
        studyDate: v.studyDate,
        studyTime: v.studyTime,
        studyDescription: grezzo(v.studyDescription),
        charset: rif.lettura.identita.charset,
        destinazione: destReale
      },
      path
    )
    if (nome.esito === 'rifiuto') throw new InterruzioneEsportazione('percorso-troppo-lungo')
    nomeCartella = nome.nome
    await controllaCollisione()
    return rif
  }

  /** Studio già esportato: una voce col nome calcolato, senza contare le maiuscole, fa fermare prima di scrivere. */
  const controllaCollisione = async (): Promise<void> => {
    let presenti
    try {
      presenti = await ctx.dest.elenca(destReale)
    } catch (err) {
      throw interruzioneDaErroreFs(err)
    }
    if (presenti.some((v) => v.nome.toLowerCase() === nomeCartella.toLowerCase())) {
      throw new InterruzioneEsportazione('studio-gia-esportato')
    }
  }

  const scrivi = async (rif: Riferimento): Promise<Scritto[]> => {
    const w = writer as Scrittore
    const nomeProvvisoria = `.lastra-${ctx.nuovoUuid()}.parziale`
    provvisoria = path.join(destReale, nomeProvvisoria)
    finale = path.join(destReale, nomeCartella)
    await w.creaCartella(provvisoria, true)
    controlla()

    const censRif = ctx.registro.censitoPaziente(rif.voce.chiave, rif.voce.file)
    const scritti: Scritto[] = []
    const sopScritti = new Set<string>()
    const serieIndice = new Map<string, { nome: string; cartella: string; file: number }>()
    let documenti = 0
    let cartellaDicom = false
    let cartellaDoc = false

    for (const voce of richiesta.voci) {
      controlla()
      // Il tipo del record e la sua SOP Class si decidono dal file vero: il censito è l'atteso, `inizia`
      // lo confronta con la (0008,0016) letta nell'header, e se non coincide il file non si copia.
      const tipo: TipoFoglia = ctx.registro.censimento(voce.chiave, voce.percorso)?.tipo === 'referto' ? 'ENCAP DOC' : 'IMAGE'
      let fileId: string[] = []
      let fissaIdentita: (() => void) | undefined
      handleCorrente = undefined
      let posizioneCorrente = 0
      const saltato = (): void => {
        nonRappresentabili++
        fatti++
        emetti()
      }

      const consumatore: ConsumatoreCopia = {
        async inizia(lettura: LetturaFile): Promise<void> {
          // Il riscontro dell'identità, dopo la guardia del SOP che il lettore ha già applicato.
          const dubbio = riscontra(rif.lettura.identita, lettura.identita, censRif, ctx.registro.censitoPaziente(voce.chiave, voce.percorso))
          if (dubbio.motivo !== undefined) throw new InterruzioneEsportazione(dubbio.motivo)
          fissaIdentita = dubbio.fissa
          // Il tipo dal file, non dal censimento: un DICOMDIR sorgente che punta a un'immagine al posto del
          // PDF (o viceversa) darebbe un record ENCAP DOC con la classe di un'immagine, e il riepilogo
          // conterebbe copiato un referto che non c'è. Prima di ogni creazione.
          // Un record IMAGE solo per un'immagine vera (Pixel Data, Rows e Columns), un record ENCAP DOC solo
          // per il PDF incapsulato: ogni altro oggetto (un CDA, uno senza pixel) non è rappresentabile.
          if (tipoDelFile(lettura) !== tipo) throw new SaltaFile('tipo-discordante')
          // Un file di cui il lettore non ha potuto leggere le chiavi del DICOMDIR (oltre la soglia, header dopo il
          // taglio) non ha un record completo: si conta a parte, come uno senza serie.
          if (lettura.serie === undefined || lettura.valoriIncompleti) throw new SaltaFile('senza-serie')
          if (sopScritti.has(lettura.sop)) throw new SaltaFile('sop-ripetuto')
          if (!cartellaDicom) {
            await w.creaCartella(path.join(provvisoria, 'DICOM'))
            cartellaDicom = true
          }
          if (tipo === 'IMAGE') {
            let s = serieIndice.get(lettura.serie)
            if (s === undefined) {
              const nome = `SE${cifre(serieIndice.size + 1, 6)}`
              const cartella = path.join(provvisoria, 'DICOM', nome)
              await w.creaCartella(cartella)
              s = { nome, cartella, file: 0 }
              serieIndice.set(lettura.serie, s)
            }
            fileId = ['DICOM', s.nome, `IM${cifre(s.file + 1, 6)}`]
          } else {
            if (!cartellaDoc) {
              await w.creaCartella(path.join(provvisoria, 'DICOM', 'DOC'))
              cartellaDoc = true
            }
            fileId = ['DICOM', 'DOC', `DOC${cifre(documenti + 1, 5)}`]
          }
          handleCorrente = await w.creaFile(path.join(provvisoria, ...fileId))
        },
        async scrivi(pezzo: Buffer): Promise<void> {
          await scriviTutto(handleCorrente as HandleDestinazione, pezzo, posizioneCorrente)
          posizioneCorrente += pezzo.length
        }
      }
      let esito: EsitoCopia
      try {
        esito = await copiaFileEsportazione(ctxLettura, { chiave: voce.chiave, file: voce.percorso }, consumatore)
      } catch (err) {
        await chiudiCorrente()
        if (!(err instanceof SaltaFile)) throw err
        saltato()
        continue
      }

      if (esito.esito === 'non-rappresentabile') {
        saltato()
        continue
      }
      if (esito.esito === 'interruzione' && !m.senzaMotivo) {
        // La rimozione del file a metà la fa la pulizia, che prima controlla destinazione e volume.
        await chiudiCorrente()
        throw new InterruzioneEsportazione(esito.motivo)
      }
      if (esito.esito === 'interruzione' || esito.esito === 'illeggibile') {
        // Un file illeggibile (o, con la manopola, un rifiuto scambiato per tale): il parziale si toglie e si prosegue.
        await chiudiCorrente()
        // Il percorso si ricava da `fileId` solo se c'è: vuoto sarebbe la cartella provvisoria stessa.
        if (esito.iniziato && fileId.length > 0) {
          await w.controllaVolume()
          if (!(await w.togli(path.join(provvisoria, ...fileId)))) throw new InterruzioneEsportazione('errore-scrittura')
        }
        illeggibili++
        fatti++
        emetti()
        continue
      }

      // Scritto: `sync()` e chiusura, poi il file entra fra i scritti.
      const { lettura, consegnati } = esito
      await sincronizzaEChiudi(handleCorrente as unknown as HandleDestinazione)
      controlla()
      const rapp = lettura.rappresentabilita
      if (!rapp.rappresentabile) throw new InterruzioneEsportazione('contenuto-cambiato')
      const serie = lettura.serie as string
      const s = tipo === 'IMAGE' ? serieIndice.get(serie) : undefined
      if (s) s.file++
      else documenti++
      sopScritti.add(lettura.sop)
      byteScritti += consegnati
      scritti.push({
        voce,
        percorso: path.join(provvisoria, ...fileId),
        byte: consegnati,
        file: {
          fileId,
          tipo,
          sopClassUid: rapp.sopClassUID,
          sopInstanceUid: rapp.sopInstanceUID,
          transferSyntaxUid: rapp.transferSyntax,
          studyInstanceUid: lettura.letto.studio as string,
          seriesInstanceUid: serie,
          valori: lettura.valori
        }
      })
      fissaIdentita?.()
      fatti++
      emetti()
    }

    // Una serie i cui file sono tutti falliti lascia una cartella vuota: si toglie.
    for (const s of serieIndice.values()) {
      if (s.file > 0) continue
      await w.controllaVolume()
      if (!(await w.togli(s.cartella))) throw new InterruzioneEsportazione('errore-scrittura')
    }
    // Lo stesso per `DOC`: i referti falliti dopo `inizia` lasciano la cartella vuota, che l'elenco dei file non vede.
    if (cartellaDoc && documenti === 0) {
      await w.controllaVolume()
      if (!(await w.togli(path.join(provvisoria, 'DICOM', 'DOC')))) throw new InterruzioneEsportazione('errore-scrittura')
    }
    if (scritti.length === 0) throw new InterruzioneEsportazione('studio-illeggibile')
    return scritti
  }

  const dicomdir = async (rif: Riferimento, scritti: Scritto[]): Promise<void> => {
    const w = writer as Scrittore
    let bytes: Uint8Array
    try {
      bytes = scriviDicomdir({
        fileSetUid: uidDaUuid(ctx.nuovoUuid()),
        uidImplementazione: UID_IMPLEMENTAZIONE_LASTRA,
        riferimento: rif.lettura.valori,
        files: scritti.map((s) => s.file)
      })
    } catch {
      throw new InterruzioneEsportazione('verifica-fallita', 'DICOMDIR_NON_COSTRUITO')
    }
    const percorsoDicomdir = path.join(provvisoria, 'DICOMDIR')
    const fh = await w.creaFile(percorsoDicomdir)
    handleCorrente = fh
    try {
      await scriviTutto(fh, bytes, 0)
    } catch (err) {
      await chiudiCorrente()
      throw err
    }
    await sincronizzaEChiudi(fh)
    controlla()

    // La verifica sul disco di destinazione.
    const v = await verificaScritti(
      ctx.dest,
      provvisoria,
      scritti.map((s) => ({
        percorso: s.percorso,
        byte: s.byte,
        atteso: {
          fileId: s.file.fileId,
          tipo: s.file.tipo,
          sopClassUid: s.file.sopClassUid,
          sopInstanceUid: s.file.sopInstanceUid,
          transferSyntaxUid: s.file.transferSyntaxUid,
          studyInstanceUid: s.file.studyInstanceUid,
          seriesInstanceUid: s.file.seriesInstanceUid
        }
      })),
      { percorso: percorsoDicomdir, byte: bytes.length, patientId: patientIdPerVerificatore(rif.lettura.valori) },
      { path, m, annullo: () => ctx.annullo() }
    )
    // Un annullo durante la verifica ha l'esito delle interruzioni prima della pubblicazione, non quello di una verifica fallita.
    if (!v.ok && v.annullata !== undefined) throw new InterruzioneEsportazione(v.annullata)
    if (!v.ok) throw new InterruzioneEsportazione('verifica-fallita', v.codice)
    // Conteggi: scritti = attesi - illeggibili - non rappresentabili.
    if (scritti.length !== richiesta.voci.length - illeggibili - nonRappresentabili) {
      throw new InterruzioneEsportazione('verifica-fallita', 'CONTEGGI_DIVERSI')
    }
    controlla()
  }

  /** Il ricontrollo sincrono delle aperture: ogni file scritto è ancora consentito dal registro. */
  const controlloAperture = (scritti: Scritto[]): MotivoInterruzione | undefined => {
    for (const s of scritti) {
      const e = ctx.registro.consenti(s.voce.chiave, s.voce.percorso, ctx.radici, s.file.sopInstanceUid, s.file.studyInstanceUid)
      if (e.esito !== 'ok') return e.motivo === MOTIVO_STUDIO_CHIUSO ? 'studio-chiuso' : 'radice-revocata'
    }
    return undefined
  }

  /** Ricontrolli con I/O, poi in un blocco **senza `await`** il punto di conclusione. */
  const pubblica = async (scritti: Scritto[]): Promise<void> => {
    const w = writer as Scrittore
    await w.controllaVolume()
    await w.controllaRealpath()
    await controllaCollisione()
    // --- il blocco sincrono: da qui al `rename` non ci sono `await` ---
    controlla()
    const aperture = controlloAperture(scritti)
    if (aperture !== undefined) throw new InterruzioneEsportazione(aperture)
    imposta('in-pubblicazione')
    emetti()
    const rinomina = ctx.dest.rename(provvisoria, finale)
    // --- fine del blocco: dopo questo punto «Annulla», «Chiudi» e l'uscita attendono il `rename` ---
    try {
      await rinomina
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'EEXIST' || code === 'ENOTEMPTY') throw new InterruzioneEsportazione('studio-gia-esportato', codiceDi(err))
      throw interruzioneDaErroreFs(err)
    }
  }

  const corpo = async (): Promise<EsitoEsportazione> => {
    ctx.diag(rigaEsportazioneAvviata(richiesta.immagini, richiesta.referti))
    emetti()
    let interruzione: InterruzioneEsportazione
    try {
      const rif = await prepara()
      const scritti = await scrivi(rif)
      await dicomdir(rif, scritti)
      await pubblica(scritti)
      // Conclusa: un solo esito terminale.
      imposta('conclusa')
      const r = riepilogo()
      ctx.diag(rigaEsportazioneConclusa({ ...r, mb: r.byte / (1024 * 1024), secondi: r.secondi, attesePrecedenza: r.attesePrecedenza }))
      emetti({ inAttesa: false, esito: { tipo: 'conclusa', nomeCartella } })
      return { esito: 'conclusa', nomeCartella, percorso: finale, riepilogo: r }
    } catch (err) {
      if (err instanceof InterruzioneEsportazione) interruzione = err
      else {
        ctx.errore?.(err)
        interruzione = new InterruzioneEsportazione('errore-scrittura', codiceDi(err))
      }
    }

    // Interruzione: handle chiusi, produttore fermo, poi la pulizia guidata dall'elenco.
    await chiudiCorrente()
    let pulizia: EsitoPulizia = 'nessuna'
    let rimaste = 0
    if (writer !== undefined && writer.voci.length > 0) {
      imposta('in-pulizia')
      emetti({ inAttesa: false })
      rimaste = (await writer.pulisci()).rimaste
      pulizia = rimaste === 0 ? 'riuscita' : 'non-riuscita'
    }
    const annullata = interruzione.motivo === 'annullata'
    imposta(annullata ? 'annullata' : 'interrotta')
    ctx.diag(
      m.senzaPrivato
        ? `${rigaEsportazioneInterrotta(interruzione.motivo, interruzione.codice)} ${provvisoria || destReale} ${nomeCartella}`
        : rigaEsportazioneInterrotta(interruzione.motivo, interruzione.codice)
    )
    if (pulizia === 'non-riuscita') ctx.diag(rigaEsportazionePuliziaNonRiuscita(rimaste))
    emetti({
      inAttesa: false,
      esito: { tipo: annullata ? 'annullata' : 'interrotta', motivo: interruzione.motivo, codice: interruzione.codice, pulizia }
    })
    return {
      esito: annullata ? 'annullata' : 'interrotta',
      motivo: interruzione.motivo,
      codice: interruzione.codice,
      pulizia,
      vociRimaste: rimaste,
      riepilogo: riepilogo()
    }
  }

  const fine = corpo().catch((err): EsitoEsportazione => {
    // Mai un rifiuto: un errore del motore stesso è un'interruzione senza pulizia garantita.
    ctx.errore?.(err)
    imposta('interrotta')
    emetti({ inAttesa: false, esito: { tipo: 'interrotta', motivo: 'errore-scrittura', pulizia: 'non-riuscita' } })
    return {
      esito: 'interrotta',
      motivo: 'errore-scrittura',
      pulizia: 'non-riuscita',
      vociRimaste: writer?.voci.length ?? 0,
      riepilogo: riepilogo()
    }
  })

  return { fine, fase: () => fase, ultimoEvento: () => evento }
}
