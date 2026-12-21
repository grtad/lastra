import { REGIONE, tn } from '../../../shared/testi'
import type { StudyInfo } from '../types'

/**
 * Come si scrive una data nel formato regionale `regione`: riceve giorno, mese e anno già
 * scritti (`07`, `03`, `1958`) e li mette nell'ordine e coi separatori del posto, `07/03/1958` in Italia,
 * `03/07/1958` negli Stati Uniti. Da `Intl` si prende la sola forma, una volta, e le cifre restano
 * quelle del file: una data impossibile non diventa un'altra data, non c'è fuso orario, e il
 * calendario è sempre il gregoriano (un Windows tailandese scriverebbe l'anno 2501).
 */
export function componiData(regione: string): (giorno: string, mese: string, anno: string) => string {
  const parti = new Intl.DateTimeFormat(regione, {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    calendar: 'gregory',
    numberingSystem: 'latn',
    timeZone: 'UTC'
  })
    .formatToParts(Date.UTC(2000, 0, 2))
    .filter((p) => p.type !== 'era')
  return (giorno, mese, anno) => {
    const valori: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = { day: giorno, month: mese, year: anno }
    return parti.map((p) => valori[p.type] ?? p.value).join('')
  }
}

const scriviData = componiData(REGIONE)

/**
 * Data DICOM (`AAAAMMGG`) nel formato regionale del sistema (`GG/MM/AAAA` su un PC italiano).
 *
 * I due chiamanti hanno ripieghi diversi su una stringa di lunghezza anomala, e sono
 * comportamento: la sidebar la nasconde (`raw: false` → `''`), l'overlay la mostra grezza
 * (`raw: true`). L'header non garantisce otto caratteri e nessuno dei due valida oltre.
 */
export function fmtDicomDate(d: string | undefined, raw: boolean): string {
  if (!d || d.length !== 8) return raw ? (d ?? '') : ''
  return scriviData(d.slice(6, 8), d.slice(4, 6), d.slice(0, 4))
}

/**
 * Nome del paziente come si legge: il caret `^` che in DICOM separa cognome, nome e titoli
 * (`ROSSI^MARIO`) diventa uno spazio. Il valore grezzo non si perde: sidebar e overlay lo tengono
 * nel tooltip, perché a un confronto fra pazienti chi guarda deve poter vedere cosa
 * c'è davvero nell'header.
 */
export function nomeLeggibile(raw: string): string {
  return raw.replace(/\^+/g, ' ').trim()
}

/**
 * Il tooltip del nome nella card: il nome com'è scritto nel file, se differisce da quello
 * mostrato (`ROSSI^MARIO` sotto «ROSSI MARIO»); altrimenti nessun tooltip.
 */
export function titoloPaziente(studio: Pick<StudyInfo, 'patientName' | 'patientNameRaw'>): string | undefined {
  const grezzo = studio.patientNameRaw
  return grezzo !== undefined && grezzo !== nomeLeggibile(studio.patientName) ? grezzo : undefined
}

/** Numero a due cifre con lo zero davanti (`07`): contatori di serie e di studi, indici di serie. */
export function dueCifre(n: number): string {
  return String(n).padStart(2, '0')
}

/** `AAAAMMGG` che è davvero un giorno del calendario: otto cifre, mese e giorno esistenti. */
function dataValida(d: string | undefined): d is string {
  if (!d || !/^\d{8}$/.test(d)) return false
  const a = Number(d.slice(0, 4))
  const m = Number(d.slice(4, 6))
  const g = Number(d.slice(6, 8))
  if (a < 1 || m < 1 || m > 12 || g < 1) return false
  // `Date.UTC` riporta un 31 aprile al 1° maggio: se il giorno torna diverso, non esisteva.
  const t = new Date(Date.UTC(a, m - 1, g))
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === g
}

/**
 * Età **alla data dello studio**, non a oggi: anni interi dai 2 anni in su,
 * mesi sotto i 2 anni, giorni sotto il mese. `null` se una delle due date non è valida, se
 * la nascita segue lo studio o se l'età supera 120 anni (le date segnaposto dei CD
 * anonimizzati, `19000101`, non devono produrre un'età dall'aria credibile).
 *
 * Gli anni si contano confrontando le sottostringhe `MMGG`, non oggetti `Date` in ora locale: il
 * fuso non entra nel conto, e chi è nato il 29 febbraio compie gli anni il 1° marzo negli anni non
 * bisestili (`0228` < `0229`).
 */
export function etaAlloStudio(nascita: string | undefined, dataStudio: string | undefined): string | null {
  if (!dataValida(nascita) || !dataValida(dataStudio)) return null
  if (nascita > dataStudio) return null
  const [an, mn, gn] = [Number(nascita.slice(0, 4)), Number(nascita.slice(4, 6)), Number(nascita.slice(6, 8))]
  const [as, ms, gs] = [Number(dataStudio.slice(0, 4)), Number(dataStudio.slice(4, 6)), Number(dataStudio.slice(6, 8))]
  const anni = as - an - (dataStudio.slice(4) < nascita.slice(4) ? 1 : 0)
  if (anni > 120) return null
  if (anni >= 2) return tn('eta.anni', anni)
  const mesi = (as - an) * 12 + (ms - mn) - (gs < gn ? 1 : 0)
  if (mesi >= 1) return tn('eta.mesi', mesi)
  const giorni = Math.round((Date.UTC(as, ms - 1, gs) - Date.UTC(an, mn - 1, gn)) / 86_400_000)
  return tn('eta.giorni', giorni)
}

/**
 * Riga «data di nascita · età» sotto i dati del paziente: `12/03/1958 · 68 anni`. Calcolata a
 * ogni disegno e mai salvata nello studio: una data che arriva tardi dal campione di header
 * aggiorna da sola l'età. Ripieghi come `fmtDicomDate`: una nascita non valida dà `''` in
 * sidebar (`raw: false`) e il valore grezzo nell'overlay (`raw: true`), senza età; una nascita
 * valida senza età calcolabile resta la sola data. Non va mai nel registro né nei nomi di file.
 */
export function rigaNascita(
  nascita: string | undefined,
  dataStudio: string | undefined,
  raw: boolean
): string {
  if (!nascita) return ''
  if (!dataValida(nascita)) return raw ? nascita : ''
  const eta = etaAlloStudio(nascita, dataStudio)
  const data = fmtDicomDate(nascita, raw)
  return eta === null ? data : `${data} · ${eta}`
}
