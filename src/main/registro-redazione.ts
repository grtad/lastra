/**
 * Percorsi assoluti fuori dal registro diagnostico.
 *
 * Il registro nasce per essere spedito, e un percorso assoluto può contenere il nome del
 * paziente: "Apri" su `C:\Esami\ROSSI MARIO\…`, o l'errore di `stat` di un trascinamento non
 * leggibile, che l'inoltro degli avvisi della barra scriveva così com'era. Qui ogni
 * percorso assoluto trovato nel testo diventa un segnaposto. Le **radici di volume** restano
 * (`D:\`, `E:\`): dicono quale unità si è aperta, cioè proprio ciò che serve a capire se ad
 * andare male è stato il lettore, e non dicono niente di nessuno. Di un percorso più lungo resta
 * la sola lettera dell'unità.
 *
 * Dove finisce un percorso in un testo libero non è decidibile in generale (i nomi delle cartelle
 * possono contenere spazi): ci si ferma alle virgolette e ai separatori che le frasi del
 * programma mettono dopo un percorso (" (", " — ", " → ", ", "). Una virgoletta seguita da una lettera
 * o da una cifra è un apostrofo (`D'ANGELO`) e non chiude niente. Resta il rischio di lasciare
 * visibile la coda di un nome con una parentesi dentro: perciò chi conosce il percorso intero non passa di
 * qui, ma da `radicePerRegistro`.
 */
import { radicePerRegistro, SEGNAPOSTO, senzaIndirizzi } from '../shared/percorso-registro'

const DENTRO = String.raw`(?:[^'"\n]|['"](?=[\p{L}\p{N}]))`
const FINE = String.raw`(?=['"](?![\p{L}\p{N}])|\s\(|\s—|\s→|,\s|$)`
const WINDOWS = new RegExp(String.raw`(?<![A-Za-z0-9])([A-Za-z]):\\(${DENTRO}*?)` + FINE, 'gu')
const UNC = new RegExp(String.raw`(?<![\\\w])\\\\[^\\\s'"]+\\${DENTRO}*?` + FINE, 'gu')
const POSIX = new RegExp(String.raw`(?<=^|[\s'"(=])\/(?=[\p{L}\p{N}_.~\-])${DENTRO}*?` + FINE, 'gu')

export function redigiPercorsi(testo: string): string {
  return senzaIndirizzi(testo)
    .replace(UNC, SEGNAPOSTO)
    .replace(WINDOWS, (_m, unita: string, resto: string) => (resto === '' ? `${unita}:\\` : `${unita}:\\${SEGNAPOSTO}`))
    .replace(POSIX, SEGNAPOSTO)
}

/**
 * La riga di una scansione morta per un errore imprevisto: il messaggio di un errore di `fs` porta il percorso
 * assoluto (`scandir 'C:\Esami\ROSSI\…'`). L'errore lo dichiara anche in `path`: quello si toglie per intero,
 * prima della redazione del testo.
 */
export function rigaScansioneInterrotta(ordinal: number, err: unknown): string {
  const percorso = (err as NodeJS.ErrnoException | null)?.path
  const testo = percorso ? String(err).replaceAll(percorso, () => radicePerRegistro(percorso)) : String(err)
  return redigiPercorsi(`SCANSIONE #${ordinal} interrotta da un errore: ${testo}`)
}

/**
 * Le righe del registro per i campioni illeggibili del percorso DICOMDIR: percorso relativo alla radice,
 * esito, SOP Class del meta-gruppo e byte letti. Niente dati del paziente. Oltre `tetto` righe una sola
 * riga dice quanti altri ce ne sono, perché
 * un disco con un campione rotto per serie non deve riempire il registro.
 */
export function righeCampioniIllegibili(
  campioni: ReadonlyArray<{ relPath: string; esito: string; sopClass?: string; bytesRead: number; codice?: string }>,
  tetto: number
): string[] {
  const righe = campioni
    .slice(0, tetto)
    .map(
      (c) =>
        `    campione illeggibile ... ${c.relPath}  ${c.esito}` +
        (c.codice ? ` (${c.codice})` : '') +
        `  SOP Class ${c.sopClass ?? 'non leggibile'}  ${c.bytesRead} byte letti`
    )
  if (campioni.length > tetto) righe.push(`    campione illeggibile ... e altri ${campioni.length - tetto}`)
  return righe
}
