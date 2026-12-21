/**
 * Impronta di un imageId. Un imageId contiene il percorso del file, che può nominare il paziente:
 * `idChiusi` (`viewer/sessione-dati.ts`) tiene perciò l'**impronta** dell'id base, non l'id. Un hash
 * FNV-1a a 64 bit, numeri che non si possono rileggere come percorsi. Una collisione farebbe rifiutare
 * un'immagine di uno studio aperto (errore visibile, mai una fuga), con probabilità trascurabile sui
 * volumi di Lastra. Puro, senza Node né DOM: `scripts/test-impronta.ts` la prova sui vettori pubblicati.
 */

const BASE_OFFSET = 0xcbf29ce484222325n
const PRIMO = 0x100000001b3n
const MASCHERA = 0xffffffffffffffffn

/** FNV-1a a 64 bit dei byte UTF-8 di `idBase`, in 16 cifre esadecimali minuscole. */
export function improntaIdBase(idBase: string): string {
  let h = BASE_OFFSET
  for (const byte of new TextEncoder().encode(idBase)) {
    h ^= BigInt(byte)
    h = (h * PRIMO) & MASCHERA
  }
  return h.toString(16).padStart(16, '0')
}

/** Funzione di comodo: toglie il `?frame=N` finale (Lastra produce solo quello) e calcola l'impronta. */
export function improntaDi(imageId: string): string {
  return improntaIdBase(imageId.replace(/\?frame=\d+$/, ''))
}
