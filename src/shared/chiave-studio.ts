/**
 * La chiave di studio di un record, condivisa da main e renderer. Il renderer la usa per
 * raggruppare (`dicom/organize.ts`, `dicom/index.ts`), il main per censire a quale studio
 * appartiene ogni file di un'apertura (`dicomfs-guard.ts`): stessa identità nei due processi, ripiego compreso. Puro, senza Node.
 *
 * Gli studi con la chiave sintetica sono **ambigui** e non si chiudono singolarmente: la
 * cartella in `fallbackStudyKey` conserva le maiuscole, mentre il registro del main confronta i
 * percorsi senza, e quella differenza non deve mai arrivare a una negazione.
 */
import type { RawInstance } from './ipc'

/** Ciò che serve a decidere in che studio sta un record: ce l'hanno le immagini e i referti. */
export type IdentitaStudio = Pick<RawInstance, 'studyInstanceUID' | 'patientId' | 'studyDate' | 'filePath'>

/**
 * Cartella del file, ricavata dal percorso senza `node:path` (il renderer non ha i moduli di
 * Node) e reggendo entrambi i separatori: i percorsi arrivano dal main, che su Windows produce
 * backslash, ma i test e macOS usano lo slash.
 */
export function dirOf(filePath: string): string {
  let cut = -1
  for (let i = filePath.length - 1; i >= 0; i--) {
    const ch = filePath[i]
    if (ch === '/' || ch === '\\') {
      cut = i
      break
    }
  }
  return cut < 0 ? '' : filePath.slice(0, cut)
}

/**
 * Chiave di studio per i record che StudyInstanceUID non ce l'hanno. Raggrupparli tutti sotto
 * una costante (`studio-sconosciuto`) faceva **confluire pazienti diversi in un solo studio**,
 * che poi mostrava in sidebar l'anagrafica del primo record arrivato: due CD di due persone
 * aperti insieme diventavano un paziente solo. Il caso è raro — lo UID è Type 1 e nell'ordine
 * dei tag precede Rows, quindi se l'header è bastato per `hasEssentials` lo UID di solito c'è —
 * ma quando accade mescola pazienti, ed è l'errore peggiore che questo programma possa fare.
 * Paziente, data e cartella del file sono i tre indizi che un CD di reparto rispetta sempre.
 */
export function fallbackStudyKey(rec: IdentitaStudio): string {
  return `${PREFISSO_SENZA_UID}${rec.patientId ?? ''}|${rec.studyDate ?? ''}|${dirOf(rec.filePath)}`
}

/**
 * Inizio della chiave sintetica: uno StudyInstanceUID vero è fatto di cifre e punti, non può
 * cominciare così. Il main lo usa per riconoscere gli studi ambigui senza rifare la chiave.
 */
export const PREFISSO_SENZA_UID = 'senza-uid|'

/** La chiave di studio è una chiave sintetica (lo studio non ha StudyInstanceUID). */
export function chiaveSenzaUid(chiaveStudio: string): boolean {
  return chiaveStudio.startsWith(PREFISSO_SENZA_UID)
}

/** Chiave di studio effettiva del record: lo UID se c'è, altrimenti quella sintetica. */
export function studyKeyOf(rec: IdentitaStudio): { key: string; uidMissing: boolean } {
  if (rec.studyInstanceUID !== undefined) return { key: rec.studyInstanceUID, uidMissing: false }
  return { key: fallbackStudyKey(rec), uidMissing: true }
}

/**
 * Ciò che serve a decidere la serie di un record: SeriesInstanceUID e numero di serie. Un tipo minimo,
 * perché la chiave di serie la calcolano il renderer (organize, indice) e, dalla 1.3.9, il main
 * (censimento per l'esportazione).
 */
export type IdentitaSerie = Pick<RawInstance, 'seriesInstanceUID' | 'seriesNumber'>

/**
 * Chiave di serie per i record senza SeriesInstanceUID. La vecchia `${studyUID}-serie` metteva
 * nella stessa serie tutte le istanze senza UID dello studio, qualunque numero di serie
 * portassero: due acquisizioni diverse finivano in un'unica pila, ordinate fra loro per
 * InstanceNumber come se fossero la stessa.
 */
function fallbackSeriesKey(rec: IdentitaSerie, studyKey: string): string {
  return `${studyKey}|serie-${rec.seriesNumber ?? 'x'}`
}

/** Chiave di serie effettiva del record, dato lo studio a cui appartiene. */
export function seriesKeyOf(rec: IdentitaSerie, studyKey: string): string {
  return rec.seriesInstanceUID ?? fallbackSeriesKey(rec, studyKey)
}
