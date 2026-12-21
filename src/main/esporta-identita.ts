/**
 * L'identità del paziente di un file esportato: una cartella, uno studio, un paziente. Funzione pura,
 * senza `fs` né Electron: riceve ciò che il lettore dell'esportazione ha letto dal file
 * (StudyInstanceUID, PatientID, nome, (0008,0005)), quello del file di riferimento dello studio
 * (quello che dà il nome alla cartella) e ciò che il censimento del main ha visto per il percorso
 * (`Apertura.anagraficaDi`, riempita per ogni record, anche senza SOP), e dice se il file è dello
 * stesso paziente.
 *
 * Ogni valore ha quattro stati: lettura incompleta (non arriva qui: il lettore la scarta prima),
 * assente (anche vuoto: PatientID e nome sono Type 2), presente; e un confronto dà **uguale**, **diverso** o
 * **non riscontrabile**. L'esito è `ok`, `diverso` (conflitto d'identità) o `non-riscontrabile`
 * (identità del paziente non verificabile): nessuno dei due ultimi copia il file. Quando ci sono
 * entrambi i tipi di problema vince `diverso`, e l'esito non dipende dall'ordine di valutazione né da
 * quello dei record.
 *
 * Le regole:
 * - **decodifica**: PatientID e nome si confrontano decodificati secondo la (0008,0005) del proprio
 *   file (`decodificaTesto`, la stessa funzione del nome della cartella); con un repertorio non
 *   gestito i due valori si confrontano sui byte solo se le due (0008,0005) sono identiche, se no il
 *   confronto è non riscontrabile;
 * - **studio**: il riferimento ha lo StudyInstanceUID dello studio, ogni file lo stesso;
 * - **fra file**: se riferimento e file hanno entrambi il PatientID, uguale; se uno non lo ha, i due
 *   nomi devono esserci entrambi ed essere uguali; se mancano anche i nomi, non riscontrabile.
 *   **Il riferimento deve avere PatientID o nome**: uno studio anonimo non si esporta, nemmeno
 *   con un solo file. Il primo PatientID presente fra i file letti vincola tutti i PatientID presenti
 *   dopo, anche quando il riferimento non lo ha (`primoPaziente`, che chi chiama riporta di file in
 *   file). **Issuer of Patient ID**: se riferimento e file lo hanno entrambi e differiscono, è
 *   un conflitto anche a PatientID uguale; se manca in uno dei due, si confronta come prima. Come per
 *   il PatientID, il primo Issuer visto (`primoEmittente`, che chi chiama riporta di file in file)
 *   vincola i file successivi quando il riferimento non ne ha;
 * - **col censito**, per il riferimento e per il file, ciascuno col suo: i valori del censimento
 *   **vincolanti** sono quelli di fonte `header` e quelli di fonte `dicomdir` fatti di soli byte
 *   stampabili ASCII (un valore ISO 2022 a 7 bit contiene ESC e non vincola; un valore non ASCII del
 *   solo DICOMDIR è nella codifica del DICOMDIR, che il censimento non conserva, e non vincola).
 *   Due o più vincolanti diversi per lo stesso percorso sono un conflitto; se ce n'è uno solo, il
 *   letto deve esserci ed essere uguale nella stessa vista grezza con cui è stato censito.
 */
import { normalizzaIdentificativo, pulisci, type ValoreCensito } from './dicomfs-guard'
import { charsetNormalizzato, decodificaTesto, type TestoDecodificato } from './esporta-nomi'

/** Ciò che si legge da un file: i valori grezzi (un carattere per byte, come `ds.string`). */
export interface IdentitaLetta {
  /** StudyInstanceUID (0020,000D). */
  studio?: string
  /** PatientID (0010,0020). */
  paziente?: string
  /** Issuer of Patient ID (0010,0021): chi ha assegnato il PatientID. */
  emittente?: string
  /** PatientName (0010,0010). */
  nome?: string
  /** SpecificCharacterSet (0008,0005). */
  charset?: string
}

/** I PatientID che il censimento ha visto per il percorso del riferimento e per quello del file. */
export interface CensitoIdentita {
  riferimento: readonly ValoreCensito[]
  file: readonly ValoreCensito[]
}

/** Un valore letto, con la sua codifica, pronto per il confronto. */
export interface ValoreIdentita {
  grezzo: string
  /** (0008,0005) normalizzato del file da cui viene. */
  charset: string
  decodificato: TestoDecodificato
}

export type MotivoDiverso = 'studio' | 'paziente' | 'emittente' | 'primo-emittente' | 'nome' | 'primo-paziente' | 'censito' | 'conflitto-censito'
export type MotivoNonRiscontrabile =
  | 'studio-assente'
  | 'riferimento-anonimo'
  | 'senza-anagrafica'
  | 'repertorio'
  | 'censito-senza-letto'

export type EsitoIdentita =
  | { esito: 'ok'; primoPaziente: ValoreIdentita | undefined; primoEmittente: ValoreIdentita | undefined }
  /** Conflitto d'identità (motivo d'interruzione `conflitto-identita`). */
  | { esito: 'diverso'; motivo: MotivoDiverso }
  /** Identità del paziente non verificabile (motivo d'interruzione `identita-non-verificabile`). */
  | { esito: 'non-riscontrabile'; motivo: MotivoNonRiscontrabile }

/** Manopole dei controlli negativi (le riusano i test del motore e l'autorun). Solo prove. */
export interface ManopoleIdentita {
  /** Il riferimento anonimo si ammette (riapre l'eccezione dello studio anonimo, tolta): `senzaAnonimo`. */
  senzaAnonimo?: boolean
  /** Il censito non si guarda: `senzaCensito`. */
  senzaCensito?: boolean
}

function valore(grezzo: string | undefined, charset: string | undefined): ValoreIdentita | undefined {
  // Prima la pulizia del solo padding, poi la decodifica: gli spazi iniziali non entrano nel confronto.
  const pulito = normalizzaIdentificativo(grezzo)
  if (pulito === undefined) return undefined
  const decodificato = decodificaTesto(pulito, charset)
  if (!decodificato) return undefined
  return { grezzo: pulito, charset: charsetNormalizzato(charset), decodificato }
}

/** Uguale, diverso, o non riscontrabile (repertori non gestiti e diversi). */
function confronta(a: ValoreIdentita, b: ValoreIdentita): 'uguale' | 'diverso' | 'non-riscontrabile' {
  if (a.decodificato.esatto && b.decodificato.esatto) return a.decodificato.testo === b.decodificato.testo ? 'uguale' : 'diverso'
  if (a.charset !== b.charset) return 'non-riscontrabile'
  return a.grezzo === b.grezzo ? 'uguale' : 'diverso'
}

/** Un valore censito vincola: fonte header, o fonte DICOMDIR di soli byte stampabili ASCII (senza ESC). */
export function vincola(v: ValoreCensito): boolean {
  return v.fonte === 'header' || /^[\x20-\x7e]+$/.test(v.valore)
}

export function riscontraIdentita(
  riferimento: IdentitaLetta,
  file: IdentitaLetta,
  censito: CensitoIdentita,
  primoPaziente?: ValoreIdentita,
  m: ManopoleIdentita = {},
  primoEmittente?: ValoreIdentita
): EsitoIdentita {
  const diversi: MotivoDiverso[] = []
  const nonRiscontrabili: MotivoNonRiscontrabile[] = []
  const esito = (r: 'uguale' | 'diverso' | 'non-riscontrabile', motivo: MotivoDiverso): void => {
    if (r === 'diverso') diversi.push(motivo)
    else if (r === 'non-riscontrabile') nonRiscontrabili.push('repertorio')
  }

  // Studio
  const studioRif = pulisci(riferimento.studio)
  const studioFile = pulisci(file.studio)
  if (studioRif === undefined || studioFile === undefined) nonRiscontrabili.push('studio-assente')
  else if (studioRif !== studioFile) diversi.push('studio')

  // Fra file
  const idRif = valore(riferimento.paziente, riferimento.charset)
  const nomeRif = valore(riferimento.nome, riferimento.charset)
  const idFile = valore(file.paziente, file.charset)
  const nomeFile = valore(file.nome, file.charset)
  if (!idRif && !nomeRif) {
    if (!m.senzaAnonimo) nonRiscontrabili.push('riferimento-anonimo')
  } else if (idRif && idFile) {
    esito(confronta(idRif, idFile), 'paziente')
  } else if (nomeRif && nomeFile) {
    esito(confronta(nomeRif, nomeFile), 'nome')
  } else {
    nonRiscontrabili.push('senza-anagrafica')
  }
  if (idFile && primoPaziente) esito(confronta(primoPaziente, idFile), 'primo-paziente')
  // Lo stesso PatientID locale di due emittenti è un altro paziente: se entrambi hanno
  // l'Issuer of Patient ID e differiscono, è un conflitto anche a PatientID uguale. Se manca in uno dei
  // due si confronta come prima.
  const emRif = valore(riferimento.emittente, riferimento.charset)
  const emFile = valore(file.emittente, file.charset)
  if (emRif && emFile) esito(confronta(emRif, emFile), 'emittente')
  // Il riferimento senza Issuer non chiude da solo: il primo Issuer visto vincola i file successivi,
  // come `primoPaziente` (due file X e Y col riferimento senza Issuer passerebbero entrambi).
  else if (!emRif && primoEmittente && emFile) esito(confronta(primoEmittente, emFile), 'primo-emittente')

  // Col censito, per il riferimento (prima di usarlo) e per il file
  if (!m.senzaCensito) {
    controllaCensito(riferimento.paziente, censito.riferimento, diversi, nonRiscontrabili)
    controllaCensito(file.paziente, censito.file, diversi, nonRiscontrabili)
  }

  if (diversi.length > 0) return { esito: 'diverso', motivo: diversi[0] }
  if (nonRiscontrabili.length > 0) return { esito: 'non-riscontrabile', motivo: nonRiscontrabili[0] }
  return { esito: 'ok', primoPaziente: primoPaziente ?? idFile, primoEmittente: primoEmittente ?? emRif ?? emFile }
}

/** Riscontro «col censito»: i vincolanti di un percorso fra loro, e col PatientID letto dal suo file. */
function controllaCensito(
  letto: string | undefined,
  censito: readonly ValoreCensito[],
  diversi: MotivoDiverso[],
  nonRiscontrabili: MotivoNonRiscontrabile[]
): void {
  const vincolanti = new Set(censito.filter(vincola).map((v) => v.valore))
  if (vincolanti.size >= 2) {
    diversi.push('conflitto-censito')
    return
  }
  if (vincolanti.size === 1) {
    const atteso = [...vincolanti][0]
    // Il letto è esatto (`normalizzaIdentificativo`); il censito arriva dallo scanner già ripulito da
    // `ds.string`, che toglie anche A0 e tabulazioni: lo stesso file si riscontra anche nella vista ripulita.
    const effettivo = normalizzaIdentificativo(letto)
    if (effettivo === undefined) nonRiscontrabili.push('censito-senza-letto')
    else if (effettivo !== atteso && pulisci(effettivo) !== atteso) diversi.push('censito')
  }
}
