// L'ambiente di `test:esporta-ciclo`, da importare **per primo**: gli `import` statici di ESM si valutano
// nell'ordine, e `index.ts` legge `DVIEW_AUTORUN` e `DVIEW_MEDIA_ROOTS` mentre si carica. Qui nascono
// una cartella temporanea per i dati dell'app finta, e un «disco» vero minimo (un DICOMDIR con il suo
// preambolo) che «Apri CD» trova da solo. Nessun Electron.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const BASE_PROVA = fs.mkdtempSync(path.join(os.tmpdir(), 'lastra-ciclo-'))
/** Una cartella vera, per il trascinamento (`fs.stat`) e per il dialogo di «Apri». */
export const CARTELLA_VERA = path.join(BASE_PROVA, 'cartella')
/** Il «disco» che «Apri CD» trova (`DVIEW_MEDIA_ROOTS`). */
export const DISCO_VERO = path.join(BASE_PROVA, 'disco')
fs.mkdirSync(CARTELLA_VERA, { recursive: true })
fs.mkdirSync(DISCO_VERO, { recursive: true })
// 128 byte di preambolo, `DICM`, e qualche byte oltre: basta a `looksLikeDicomFile` (che legge 132 byte).
fs.writeFileSync(path.join(DISCO_VERO, 'DICOMDIR'), Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), Buffer.alloc(64)]))

process.env.LASTRA_MOCK_USERDATA = path.join(BASE_PROVA, 'dati')
process.env.DVIEW_MEDIA_ROOTS = DISCO_VERO
// Un valore che `autorunDirs()` non vede come cartella: accende le cuciture di prova senza autorizzare niente.
process.env.DVIEW_AUTORUN = 'solo=ciclo'

export function rimuoviBase(): void {
  fs.rmSync(BASE_PROVA, { recursive: true, force: true })
}
