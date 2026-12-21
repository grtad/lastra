// La lingua dell'interfaccia e il formato delle date. Si scelgono una
// volta all'avvio, nel main, e non si cambiano dall'interfaccia: italiano se la lingua di Lastra
// (`app.getLocale()`, che l'opzione `--lang` cambia) comincia con `it`, inglese in ogni altro caso; le
// date seguono il formato regionale del sistema in tutte e due le lingue. Il renderer li riceve dal
// preload, che li legge dagli argomenti della finestra: in modo sincrono, prima che il catalogo si
// valuti. Puro: lo importano main, preload e renderer.

export type Lingua = 'it' | 'en'

export interface SceltaLingua {
  lingua: Lingua
  /** Identificativo BCP 47 per `Intl` (`it-IT`, `en-US`): decide solo come si scrivono le date. */
  regione: string
}

/** Ciò che vale senza un main che scelga: i test e il valore di ripiego. */
export const SCELTA_PREDEFINITA: SceltaLingua = { lingua: 'it', regione: 'it-IT' }

/** Il formato delle date quando il sistema non ne dà uno che `Intl` conosca. */
const REGIONE_DI: Record<Lingua, string> = { it: 'it-IT', en: 'en-GB' }

function linguaDa(locale: string): Lingua {
  return /^it([-_]|$)/i.test(locale) ? 'it' : 'en'
}

/** Da `app.getLocale()` e `app.getSystemLocale()` alla scelta. */
export function scegliLingua(locale: string, regioneDelSistema: string): SceltaLingua {
  const lingua = linguaDa(locale)
  try {
    const regione = Intl.getCanonicalLocales(regioneDelSistema)[0]
    if (regione) return { lingua, regione }
  } catch {
    // Un nome che `Intl` non accetta («C», «it_IT@euro»): vale il ripiego.
  }
  return { lingua, regione: REGIONE_DI[lingua] }
}

/**
 * Solo in autorun: la lingua non dipende dal Mac su cui gira. `DVIEW_LINGUA` assente vale `it`, perché
 * gli esiti attesi sono in italiano; con `en` anche le date cambiano (`en-US`, mese davanti).
 */
export function linguaDiProva(valore: string | undefined): SceltaLingua {
  return valore === 'en' ? { lingua: 'en', regione: 'en-US' } : SCELTA_PREDEFINITA
}

const ARG_LINGUA = '--lastra-lingua='
const ARG_REGIONE = '--lastra-regione='

/** Gli argomenti della finestra (`webPreferences.additionalArguments`). */
export function argomentiLingua(s: SceltaLingua): string[] {
  return [ARG_LINGUA + s.lingua, ARG_REGIONE + s.regione]
}

/** La scelta dagli argomenti del processo del renderer: la legge il preload. */
export function linguaDagliArgomenti(argv: readonly string[]): SceltaLingua {
  const valore = (prefisso: string): string | undefined => argv.find((a) => a.startsWith(prefisso))?.slice(prefisso.length)
  const lingua = valore(ARG_LINGUA)
  if (lingua !== 'it' && lingua !== 'en') return SCELTA_PREDEFINITA
  return { lingua, regione: valore(ARG_REGIONE) || REGIONE_DI[lingua] }
}
