// Il catalogo dei testi visibili. Ogni testo che l'utente legge — barra di stato, tooltip, menu,
// dialoghi del processo principale — passa da qui con una chiave; i testi stanno in un file per lingua
// (`it.ts`, che fa da forma, ed `en.ts`).
// Modulo puro come `ipc.ts`: niente DOM, Node o Electron, perché lo importano main, renderer e i
// `test:*` costruiti con esbuild.
//
// La lingua si fissa quando questo modulo si valuta: un modulo che chiama `t()` a livello di
// modulo (tabelle, costanti) lo importa, quindi lo trova già valutato. Nel renderer la dà il preload
// (`window.api.lingua`, `shared/lingua.ts`), che c'è prima di ogni modulo della pagina; nel main, che
// la conosce solo a `ready`, la fissa `impostaLingua`: lì nessun modulo chiama `t()` all'importazione
// (lo prova `test:lingua`). Non si cambia dopo: le tabelle risolte all'import non si riscrivono.
//
// Fuori dal catalogo, e in italiano: il registro diagnostico, i letterali dell'autorun e dei test
// (sono l'oracolo indipendente), i dati del DICOM, gli identificativi.

import { SCELTA_PREDEFINITA, type Lingua } from '../lingua'
import { en } from './en'
import { it } from './it'

/** Una voce: un testo, oppure le forme di un plurale (categorie CLDR di `Intl.PluralRules`). */
export type Voce = string | { readonly one: string; readonly other: string }

type Catalogo = typeof it
export type Chiave = keyof Catalogo

/** Chiavi dei testi semplici e dei plurali: `t` accetta le prime, `tn` le seconde. */
export type ChiaveTesto = { [K in Chiave]: Catalogo[K] extends string ? K : never }[Chiave]
export type ChiavePlurale = { [K in Chiave]: Catalogo[K] extends string ? never : K }[Chiave]

/** I nomi fra graffe di un testo: `'{n} immagini'` → `'n'`. */
type Segnaposti<S> = S extends `${string}{${infer P}}${infer R}` ? P | Segnaposti<R> : never
type SegnapostiDi<K extends Chiave> = Catalogo[K] extends string
  ? Segnaposti<Catalogo[K]>
  : Segnaposti<(Catalogo[K] & { other: string })['other']> | Segnaposti<(Catalogo[K] & { one: string })['one']>
type Valori<K extends Chiave> = Record<SegnapostiDi<K>, string | number>
/** Gli argomenti dopo la chiave: nessuno se il testo non ha segnaposti, altrimenti i valori. */
type Argomenti<K extends Chiave> = [SegnapostiDi<K>] extends [never] ? [] : [valori: Valori<K>]

const CATALOGHI: Readonly<Record<Lingua, Readonly<Record<string, Voce>>>> = { it, en }

/** Ciò che il preload espone alla pagina; nel main e nei test non c'è, e vale l'italiano. */
const dalPreload = (globalThis as { api?: { lingua?: string; regione?: string } }).api

let lingua: Lingua = dalPreload?.lingua === 'en' ? 'en' : SCELTA_PREDEFINITA.lingua
let catalogo = CATALOGHI[lingua]
let regolePlurale = new Intl.PluralRules(lingua)

/** Il formato regionale delle date (`Intl`), del sistema e non della lingua. */
export const REGIONE: string = dalPreload?.regione || SCELTA_PREDEFINITA.regione

/** La lingua dei testi. */
export function linguaCorrente(): Lingua {
  return lingua
}

/** Solo nel main, una volta, a `ready` e prima della finestra (e nei test). Mai nel renderer. */
export function impostaLingua(nuova: Lingua): void {
  lingua = nuova
  catalogo = CATALOGHI[nuova]
  regolePlurale = new Intl.PluralRules(nuova)
}

function riempi(testo: string, valori: Readonly<Record<string, string | number>> | undefined): string {
  if (!valori) return testo
  return testo.replace(/\{(\w+)\}/g, (intero, nome: string) => (nome in valori ? String(valori[nome]) : intero))
}

/** Il testo di una chiave, con i segnaposti riempiti. */
export function t<K extends ChiaveTesto>(chiave: K, ...argomenti: Argomenti<K>): string {
  return riempi(catalogo[chiave] as string, argomenti[0] as Record<string, string | number> | undefined)
}

/**
 * Un plurale: la forma la sceglie `n` con le regole della lingua (per l'italiano `one` solo per 1).
 * `{n}` nel testo vale `n` se i valori non lo danno già formattato.
 */
export function tn<K extends ChiavePlurale>(
  chiave: K,
  n: number,
  ...argomenti: [SegnapostiDi<K>] extends ['n'] | [never] ? [valori?: Partial<Valori<K>>] : [valori: Omit<Valori<K>, 'n'> & { n?: string | number }]
): string {
  const voce = catalogo[chiave] as { one: string; other: string }
  const forma = regolePlurale.select(n) === 'one' ? voce.one : voce.other
  return riempi(forma, { n, ...(argomenti[0] as Record<string, string | number> | undefined) })
}

/**
 * Un testo con marcatura (solo `<b>`, `<strong>`, `<br />`, `<span class>`, `<div class>`), da
 * inserire con `innerHTML`. Senza segnaposti: nessun dato del DICOM passa mai di qui.
 */
export function tHtml<K extends ChiaveTesto>(chiave: [SegnapostiDi<K>] extends [never] ? K : never): string {
  return catalogo[chiave] as string
}
