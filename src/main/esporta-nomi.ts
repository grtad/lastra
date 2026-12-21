/**
 * Nome della cartella d'esportazione e scelta del file di riferimento.
 * Funzioni pure, senza `fs` né Electron: i test (`scripts/test-esporta-nomi.ts`) le provano con la
 * semantica `win32` da macOS, perché il target reale è Windows.
 *
 * La **decodifica** di PN e LO secondo (0008,0005) è una funzione sola (`decodificaTesto`), usata
 * dal nome della cartella e dal confronto dell'identità (`esporta-identita.ts`): i valori
 * arrivano dal main nella vista grezza di `ds.string`, un carattere per byte (latin1), e qui diventano
 * testo. Repertori gestiti: base (ASCII), `ISO_IR 100`, `ISO_IR 192` e ISO 2022 con `ISO 2022 IR 87`
 * (via `TextDecoder('iso-2022-jp')`, ammesse le sole sequenze `ESC ( B` e `ESC $ B`). Per
 * `ISO_IR 100` **non** si usa `TextDecoder('iso-8859-1')`, che in Node e in Electron è in realtà
 * windows-1252 (i byte 0x80-0x9F diventano caratteri, `0x80` → `€`): si usa `Buffer.toString('latin1')`,
 * che è l'ISO 8859-1 vera. Un valore che il repertorio non
 * gestisce, o che non è valido nel suo repertorio, esce con `esatto: false` e i caratteri non ASCII
 * come `_`: sta a chi chiama non confrontarlo come testo.
 */
import nodePath from 'node:path'

type PathApi = Pick<typeof nodePath, 'join'>

// ---------------------------------------------------------------------------------------------
// Decodifica

export interface TestoDecodificato {
  /** Il testo decodificato (con `_` al posto dei byte non gestiti se `esatto` è falso). */
  testo: string
  /** Vero se il repertorio è gestito e i byte sono validi in esso: il testo si può confrontare. */
  esatto: boolean
}

export type Repertorio = 'base' | 'latin1' | 'utf8' | 'iso2022' | 'non-gestito'

const ISO2022_AMMESSI = new Set(['', 'ISO 2022 IR 6', 'ISO 2022 IR 87'])

/** I valori di (0008,0005) normalizzati: senza NUL e spazi, in maiuscolo; un valore assente è `['']`. */
export function valoriCharset(charset: string | undefined): string[] {
  return (charset ?? '').split('\\').map((v) => v.replace(/\0/g, '').trim().toUpperCase())
}

/** Il repertorio gestito per (0008,0005), o `non-gestito`. */
export function repertorioDi(charset: string | undefined): Repertorio {
  const valori = valoriCharset(charset)
  // `ISO 2022 IR 6` da solo è lo stesso repertorio di base con le estensioni dichiarate e non usate
  // (trattarlo da non gestito bloccava l'esportazione di CD sani)
  if (valori.every((v) => v === '' || v === 'ISO_IR 6' || v === 'ISO 2022 IR 6')) return 'base'
  if (valori.length === 1 && valori[0] === 'ISO_IR 100') return 'latin1'
  if (valori.length === 1 && valori[0] === 'ISO_IR 192') return 'utf8'
  if (valori.every((v) => ISO2022_AMMESSI.has(v)) && valori.includes('ISO 2022 IR 87')) return 'iso2022'
  return 'non-gestito'
}

/**
 * Forma normalizzata di (0008,0005) per dire se due valori sono scritti nello stesso repertorio:
 * assente, vuoto e `ISO_IR 6` coincidono (sono tutti il repertorio di base).
 */
export function charsetNormalizzato(charset: string | undefined): string {
  return repertorioDi(charset) === 'base' ? '' : valoriCharset(charset).join('\\')
}

/** Il ripiego: ogni byte non ASCII, e ogni sequenza di escape, un `_`; i byte ASCII restano. */
function ripiegoAscii(b: Buffer): string {
  let s = ''
  for (let i = 0; i < b.length; i++) {
    const c = b[i]
    if (c === 0x1b) {
      // ESC, intermedi 0x20-0x2F e un byte finale: un solo `_`
      i++
      while (i < b.length && b[i] >= 0x20 && b[i] <= 0x2f) i++
      s += '_'
    } else if (c >= 0x80) s += '_'
    else s += String.fromCharCode(c)
  }
  return s
}

/** Solo le sequenze di `ISO 2022 IR 6` e `IR 87`: `ESC ( B` e `ESC $ B`. */
function escapeAmmessi(b: Buffer): boolean {
  for (let i = 0; i < b.length; i++) {
    if (b[i] >= 0x80) return false
    if (b[i] === 0x1b) {
      const intermedio = b[i + 1]
      if (b[i + 2] !== 0x42 || (intermedio !== 0x28 && intermedio !== 0x24)) return false
      i += 2
    }
  }
  return true
}

/**
 * Decodifica `grezzo` (un carattere per byte, come `ds.string`) secondo (0008,0005). `NUL` e spazi
 * finali tolti. Assente o vuoto resta assente (`undefined`).
 */
export function decodificaTesto(grezzo: string | undefined, charset: string | undefined): TestoDecodificato | undefined {
  const pulito = grezzo?.replace(/\0/g, '').replace(/ +$/, '')
  if (pulito === undefined || pulito === '') return undefined
  const byte = Buffer.from(pulito, 'latin1')
  const repertorio = repertorioDi(charset)
  const ripiego = (): TestoDecodificato => ({ testo: ripiegoAscii(byte), esatto: false })
  try {
    switch (repertorio) {
      case 'base':
        return byte.every((c) => c < 0x80) ? { testo: pulito, esatto: true } : ripiego()
      case 'latin1':
        return { testo: byte.toString('latin1'), esatto: true }
      case 'utf8':
        return { testo: new TextDecoder('utf-8', { fatal: true }).decode(byte), esatto: true }
      case 'iso2022':
        return escapeAmmessi(byte)
          ? { testo: new TextDecoder('iso-2022-jp', { fatal: true }).decode(byte), esatto: true }
          : ripiego()
      default:
        return ripiego()
    }
  } catch {
    return ripiego() // byte non validi nel repertorio dichiarato
  }
}

// ---------------------------------------------------------------------------------------------
// Nome della cartella

/** Ciò che serve a nominare la cartella: i valori grezzi del file di riferimento. */
export interface DatiNomeCartella {
  /** (0010,0010), vista grezza. */
  patientName?: string
  /** (0010,0020), vista grezza. */
  patientId?: string
  /** (0008,0020), `AAAAMMGG`. */
  studyDate?: string
  /** (0008,0030), `HHMMSS.FFFFFF` o più corto. */
  studyTime?: string
  /** (0008,1030), vista grezza. */
  studyDescription?: string
  /** (0008,0005), vista grezza. */
  charset?: string
  /** Percorso reale della cartella di destinazione: serve al limite di lunghezza del percorso. */
  destinazione?: string
}

export type EsitoNomeCartella =
  | { esito: 'ok'; nome: string }
  /** Nemmeno accorciando il nome il percorso entra nel limite: l'esportazione si rifiuta. */
  | { esito: 'rifiuto'; motivo: 'percorso-troppo-lungo' }

// fuori catalogo: nome di cartella sul disco, non un testo dell'interfaccia
export const RIPIEGO_NOME = 'Paziente_senza_nome'
/** Lunghezza massima del nome della cartella, in caratteri. */
export const MAX_NOME_CARTELLA = 80
/** Il percorso più lungo (finale o provvisorio) resta sotto questo numero di caratteri. */
export const LIMITE_PERCORSO = 240
/** Il nome del paziente occupa al più questo, perché data, ora e descrizione non spariscano. */
const MAX_NOME_PAZIENTE = 40

/** La cartella provvisoria `.lastra-<uuid>.parziale`: lunghezza fissa. */
export const LUNGHEZZA_PROVVISORIA = '.lastra-'.length + 36 + '.parziale'.length
/** Il file più profondo che l'esportazione scrive (Referenced File ID del DICOMDIR). */
const CODA_PIU_LUNGA = ['DICOM', 'SE000001', 'IM000001']

const NOMI_RISERVATI = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/i
// Caratteri vietati su Windows, di controllo (C0, DEL, C1) e di direzione del testo.
// eslint-disable-next-line no-control-regex
const DA_TOGLIERE = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g

/** Il tratto prima del primo punto (senza spazi finali) è un nome di dispositivo di Windows? */
export function nomeRiservato(nome: string): boolean {
  return NOMI_RISERVATI.test(nome.split('.')[0].replace(/ +$/, ''))
}

/** Al più `n` caratteri (punti di codice), poi punto e spazio finali tolti. */
function tronca(s: string, n: number): string {
  return [...s].slice(0, n).join('').replace(/[. ]+$/, '')
}

/** Caratteri vietati e di controllo tolti, punto e spazio finali tolti, spazi (anche ripetuti) in `_`. */
function sanifica(s: string): string {
  return s.replace(DA_TOGLIERE, '').replace(/[. ]+$/, '').replace(/ +/g, '_')
}

/** Il gruppo alfabetico di un PN (il primo), componenti `^` non vuote separate da `_`. */
function nomeDaPN(pn: TestoDecodificato | undefined): string {
  if (!pn) return ''
  const gruppo = pn.testo.split('=')[0]
  return gruppo
    .split('^')
    .map((c) => sanifica(c.trim()))
    .filter((c) => c !== '')
    .join('_')
}

function dataDa(v: string | undefined): string | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(v ?? '') ?? /^(\d{4})\.(\d{2})\.(\d{2})$/.exec(v ?? '')
  return m ? `${m[1]}-${m[2]}-${m[3]}` : undefined
}

function oraDa(v: string | undefined): string | undefined {
  const s = (v ?? '').trim()
  const m = /^(\d{2})(\d{2})/.exec(s)
  if (m) return `${m[1]}${m[2]}`
  return /^\d{2}$/.test(s) ? s : undefined
}

/**
 * Il nome della cartella d'esportazione: `COGNOME_Nome_<AAAA-MM-GG>_<hhmm>_<descrizione>` dal
 * **file di riferimento** dello studio. Le parti mancanti si omettono; il nome vuoto o riservato
 * ripiega sul PatientID e poi su `Paziente_senza_nome`; al più 80 caratteri (il nome del paziente al
 * più 40, la descrizione prende il resto); nomi riservati controllati **dopo** sanificazione e
 * troncamento; il più lungo fra percorso finale e provvisorio resta sotto 240 caratteri, accorciando
 * il nome o, se non basta, rifiutando. Nessuna maiuscola cambiata: `COGNOME` è la forma del nome, non
 * una trasformazione.
 */
export function nomeCartellaEsportazione(dati: DatiNomeCartella, path: PathApi = nodePath): EsitoNomeCartella {
  const valido = (s: string): boolean => s !== '' && !nomeRiservato(s)
  const daPN = tronca(nomeDaPN(decodificaTesto(dati.patientName, dati.charset)), MAX_NOME_PAZIENTE)
  const idDecodificato = decodificaTesto(dati.patientId, dati.charset)
  const daId = tronca(idDecodificato ? sanifica(idDecodificato.testo) : '', MAX_NOME_PAZIENTE)
  const persona = [daPN, daId].find(valido) ?? RIPIEGO_NOME

  const descrizione = decodificaTesto(dati.studyDescription, dati.charset)
  const prefisso = [persona, dataDa(dati.studyDate), oraDa(dati.studyTime)].filter((p): p is string => !!p).join('_')
  const spazio = MAX_NOME_CARTELLA - prefisso.length - 1
  const coda = descrizione && spazio >= 1 ? tronca(sanifica(descrizione.testo), spazio) : ''
  let nome = coda === '' ? prefisso : `${prefisso}_${coda}`
  if (!valido(nome)) nome = RIPIEGO_NOME

  if (dati.destinazione === undefined) return { esito: 'ok', nome }
  return adattaAlPercorso(nome, dati.destinazione, path)
}

/**
 * Il più lungo fra percorso finale e provvisorio, sotto `LIMITE_PERCORSO`: nome accorciato o rifiuto.
 * Il rifiuto viene dalla sola provvisoria, che non dipende dal nome: se lei entra, un nome accorciato
 * a quanto resta (mai meno di 53 caratteri) entra sempre.
 */
function adattaAlPercorso(nome: string, destinazione: string, path: PathApi): EsitoNomeCartella {
  const lunghezzaFinale = (n: string): number => path.join(destinazione, n, ...CODA_PIU_LUNGA).length
  const provvisoria = path.join(destinazione, 'x'.repeat(LUNGHEZZA_PROVVISORIA), ...CODA_PIU_LUNGA).length
  const massimo = LIMITE_PERCORSO - 1
  if (provvisoria > massimo) return { esito: 'rifiuto', motivo: 'percorso-troppo-lungo' }
  if (lunghezzaFinale(nome) <= massimo) return { esito: 'ok', nome }
  // Il percorso provvisorio (53 caratteri di nome) entra: quindi entra anche un nome di 53 caratteri,
  // e il nome accorciato non scende mai sotto quella lunghezza.
  const disponibile = massimo - (lunghezzaFinale(nome) - nome.length)
  let accorciato = tronca(nome, disponibile)
  while (lunghezzaFinale(accorciato) > massimo) accorciato = tronca(accorciato, [...accorciato].length - 1) // coppie surrogate
  if (accorciato === '' || nomeRiservato(accorciato)) return { esito: 'rifiuto', motivo: 'percorso-troppo-lungo' }
  return { esito: 'ok', nome: accorciato }
}

// ---------------------------------------------------------------------------------------------
// File di riferimento

/** Un file censito dello studio che può fare da riferimento. */
export interface CandidatoRiferimento {
  /** Percorso reale del file. */
  percorso: string
  /** SOP Instance UID atteso dal censimento, se c'è. */
  sop?: string
  tipo: 'immagine' | 'referto'
}

const per = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0) // unità di codice, mai localeCompare

/**
 * L'ordine dei candidati al file di riferimento, indipendente dall'ordine d'arrivo dei record:
 * **immagini prima, poi referti**; in ciascun gruppo prima i file con SOP, ordinati per SOP e, a pari
 * SOP (copie censite prima della deduplica), per `chiavePercorso` del percorso reale (senza
 * maiuscole se `insensibile`), e se anche quella coincide (filesystem che distingue le maiuscole)
 * per il percorso reale com'è; poi quelli senza SOP, con gli stessi due criteri. Confronto per unità
 * di codice. Restituisce un array nuovo.
 */
export function ordinaCandidatiRiferimento(
  candidati: readonly CandidatoRiferimento[],
  opzioni: { path?: Pick<typeof nodePath, 'resolve'>; insensibile: boolean }
): CandidatoRiferimento[] {
  const path = opzioni.path ?? nodePath
  const chiave = (c: CandidatoRiferimento): string => {
    const r = path.resolve(c.percorso)
    return opzioni.insensibile ? r.toLowerCase() : r
  }
  return [...candidati].sort(
    (a, b) =>
      (a.tipo === b.tipo ? 0 : a.tipo === 'immagine' ? -1 : 1) ||
      (a.sop === undefined ? 1 : 0) - (b.sop === undefined ? 1 : 0) ||
      per(a.sop ?? '', b.sop ?? '') ||
      per(chiave(a), chiave(b)) ||
      per(path.resolve(a.percorso), path.resolve(b.percorso))
  )
}
