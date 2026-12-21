// Le variabili d'ambiente che servono solo al collaudo: `DVIEW_SHOT_DIR`,
// `DVIEW_MEDIA_ROOTS`, `DVIEW_SCAN_DELAY_MS` e `DVIEW_LINGUA` (`it` o `en`). Agiscono solo insieme a `DVIEW_AUTORUN`, che le
// accende tutte: senza, un'app distribuita non cambia comportamento perché nell'ambiente di chi
// la lancia c'è un nome simile. Nessuna dipendenza da Electron e nessun effetto all'importazione,
// così i test la importano da soli. Non si legge da nessun'altra parte: lo prova `test:scan`.

export type NomeVariabileDiProva = 'DVIEW_SHOT_DIR' | 'DVIEW_MEDIA_ROOTS' | 'DVIEW_SCAN_DELAY_MS' | 'DVIEW_LINGUA'

/**
 * Il valore della variabile, com'è nell'ambiente (anche vuoto), oppure `undefined` se `DVIEW_AUTORUN`
 * manca. Un `DVIEW_AUTORUN` vuoto vale «manca», come in ogni controllo del main fatto sul valore
 * (`if (process.env.DVIEW_AUTORUN)`, dove la stringa vuota è falsa). Fa eccezione la sola riga dei
 * tempi di `scan-runner.ts`, che confronta con `undefined` e con la variabile vuota stampa ancora.
 */
export function variabileDiProva(nome: NomeVariabileDiProva): string | undefined {
  return process.env.DVIEW_AUTORUN ? process.env[nome] : undefined
}

/**
 * Solo in autorun: ogni screenshot scritto in `DVIEW_SHOT_DIR` lascia una riga nel log, e
 * `verifica-autorun` esige che ogni screenshot atteso vi sia nominato. Senza, un PNG rimasto da un'esecuzione
 * vecchia nella stessa cartella passava per nuovo. La riga comincia in minuscolo: non è un esito.
 */
export function registraScreenshotAutorun(file: string): void {
  console.log(`autorun: screenshot scritto, file "${file}"`)
}
