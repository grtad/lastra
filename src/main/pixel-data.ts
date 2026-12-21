/**
 * Il Pixel Data (7FE0,0010) di un file è tutto nel file? Un file la cui lunghezza dichiarata del Pixel Data
 * supera i byte presenti è un file troncato: Lastra ne leggeva solo l'intestazione e lo dichiarava copiato.
 *
 * Funzione senza `fs` né Electron: chi chiama dà l'elemento (da `dicom-parser` con `untilTag`, che lo
 * restituisce con `dataOffset` e `length` senza leggerne il valore), i byte che ci sono davvero e una
 * lettura di un intervallo.
 *
 * - **Lunghezza definita**: basta il confronto con i byte presenti dal punto in cui comincia il
 *   valore, senza leggere niente.
 * - **Lunghezza indefinita** (Pixel Data incapsulato): si cammina la sequenza dei frammenti leggendo
 *   le sole intestazioni a 8 byte (tag e lunghezza) fino al delimitatore di sequenza (FFFE,E0DD). Un
 *   item che sborda oltre i byte presenti, un delimitatore mancante o con lunghezza diversa da 0, nessun
 *   frammento dopo la tabella degli offset, un tag che non è un item né il delimitatore, una lunghezza
 *   indefinita dentro un frammento: file non integro.
 *
 * Le sequenze incapsulate sono sempre Little Endian (le transfer syntax compresse lo sono tutte).
 */

const LUNGHEZZA_INDEFINITA = 0xffffffff
const GRUPPO_ITEM = 0xfffe
const ELEMENTO_ITEM = 0xe000
const ELEMENTO_FINE_SEQUENZA = 0xe0dd

/** Ciò che serve dell'elemento Pixel Data: lo stesso che `dicom-parser` mette in `dataSet.elements`. */
export interface ElementoPixelData {
  /** Posizione, nei byte presenti, dove comincia il valore. */
  dataOffset: number
  length: number
  hadUndefinedLength?: boolean
}

export const lunghezzaIndefinita = (el: ElementoPixelData): boolean => el.hadUndefinedLength === true || el.length === LUNGHEZZA_INDEFINITA

/** Lunghezza definita: il valore sta tutto nei `presenti` byte? Senza I/O. */
export function valoreDefinitoCompleto(el: ElementoPixelData, presenti: number): boolean {
  return el.dataOffset + el.length <= presenti
}

/** Un'intestazione di item di sequenza (FFFE,E000) o di delimitatore (FFFE,E0DD)? */
const tagDiItem = (h: Buffer): boolean => h.readUInt16LE(0) === GRUPPO_ITEM && (h.readUInt16LE(2) === ELEMENTO_ITEM || h.readUInt16LE(2) === ELEMENTO_FINE_SEQUENZA)

/**
 * Pixel Data a lunghezza indefinita: la sequenza dei frammenti arriva al suo delimitatore dentro i
 * `presenti` byte? `leggi(pos, n)` torna fino a `n` byte da `pos` (meno se il file finisce prima);
 * solleva se la lettura fallisce, e l'errore sale a chi chiama (è un guasto di I/O, non un file troncato).
 *
 * La struttura è quella di PS3.5 § A.4: la tabella degli offset (il primo item, anche vuota), **almeno un
 * frammento**, il delimitatore con lunghezza **0**. Una sequenza senza frammenti, o con un delimitatore che
 * dichiara byte, non è un'immagine. Una sola tolleranza: gli encoder JPEG che non
 * contano il byte di riempimento di un frammento dispari lasciano un byte fuori dalla lunghezza dichiarata;
 * se alla fine dichiarata non c'è un item ma un byte più avanti sì, quel solo byte si salta (così un file
 * che prima si copiava non diventa illeggibile).
 */
export async function sequenzaIncapsulataCompleta(
  el: ElementoPixelData,
  presenti: number,
  leggi: (pos: number, n: number) => Promise<Buffer>
): Promise<boolean> {
  let pos = el.dataOffset
  let item = 0 // gli item letti: il primo è la tabella degli offset, gli altri sono frammenti
  let dispari = false // l'ultimo frammento ha lunghezza dispari
  for (;;) {
    if (pos + 8 > presenti) return false
    let h = await leggi(pos, 8)
    if (h.length < 8) return false
    if (dispari && !tagDiItem(h)) {
      // Il byte di riempimento fuori dalla lunghezza: uno solo, e solo se subito dopo c'è un item.
      if (pos + 9 > presenti) return false
      const dopo = await leggi(pos + 1, 8)
      if (dopo.length < 8 || !tagDiItem(dopo)) return false
      pos += 1
      h = dopo
    }
    const gruppo = h.readUInt16LE(0)
    const elemento = h.readUInt16LE(2)
    const lunghezza = h.readUInt32LE(4)
    if (gruppo !== GRUPPO_ITEM) return false
    if (elemento === ELEMENTO_FINE_SEQUENZA) return lunghezza === 0 && item >= 2
    if (elemento !== ELEMENTO_ITEM || lunghezza === LUNGHEZZA_INDEFINITA) return false
    // La tabella degli offset è fatta di valori a 32 bit: lunghezza multipla di 4, e nessuna tolleranza di
    // riempimento dopo di lei, che vale per i soli frammenti.
    if (item === 0 && lunghezza % 4 !== 0) return false
    dispari = item > 0 && lunghezza % 2 === 1
    item++
    pos += 8 + lunghezza
    if (pos > presenti) return false
  }
}
