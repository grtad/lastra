// «Informazioni» e segnalazioni, lato main. Il renderer non passa mai un indirizzo né un
// percorso: chiede «segnalazione», «licenza», «cartella del registro», e che cosa aprire lo decide questo
// modulo. Nessun effetto all'importazione.
import fs from 'node:fs'
import path from 'node:path'
import { linguaCorrente, t } from '../shared/testi'
import type { TestiLegali } from '../shared/ipc'

/** L'indirizzo delle segnalazioni: fisso, scritto solo qui. */
export const INDIRIZZO_SEGNALAZIONI = 'contact@lastra.cc'

/** Ciò che serve a capire una segnalazione, e nient'altro: niente percorsi, nomi di serie o dati del disco. */
export interface DatiTecnici {
  versione: string
  /** `process.platform`, `process.getSystemVersion()`, `process.arch`. */
  piattaforma: string
  versioneSistema: string
  architettura: string
  webgl2: boolean
}

// fuori catalogo: nomi propri dei sistemi
const SISTEMI: Partial<Record<string, string>> = { win32: 'Windows', darwin: 'macOS' }

/** Le righe dei dati tecnici, come vanno nel corpo della mail e negli appunti. */
export function righeTecniche(d: DatiTecnici): string {
  return [
    `Lastra ${d.versione}`,
    `${SISTEMI[d.piattaforma] ?? d.piattaforma} ${d.versioneSistema}, ${d.architettura}`,
    t('segnala.lingua', { lingua: linguaCorrente() }),
    d.webgl2 ? t('segnala.webgl2Si') : t('segnala.webgl2No')
  ].join('\n')
}

/** Il `mailto:` della segnalazione: indirizzo fisso, oggetto e corpo dal catalogo. Gli a capo sono CRLF (RFC 6068). */
export function mailtoSegnalazione(d: DatiTecnici): string {
  const oggetto = t('segnala.oggetto', { versione: d.versione })
  const corpo = `${t('segnala.corpo')}\n\n\n\n${t('segnala.avvertenza')}\n\n--\n${righeTecniche(d)}\n`
  const codifica = (s: string): string => encodeURIComponent(s.replace(/\n/g, '\r\n'))
  return `mailto:${INDIRIZZO_SEGNALAZIONI}?subject=${codifica(oggetto)}&body=${codifica(corpo)}`
}

/**
 * Licenza, termini aggiuntivi e avvisi di terzi: gli stessi file che stanno negli zip accanto all'app. In
 * un'app impacchettata la copia è in `resources/legale`; in sviluppo sono alla radice del progetto. Un file
 * che manca dà `null`, e il riquadro lo dice invece di mostrare un vuoto.
 */
export async function leggiTestiLegali(cartella: string): Promise<TestiLegali> {
  const leggi = (nome: string): Promise<string | null> => fs.promises.readFile(path.join(cartella, nome), 'utf8').catch(() => null)
  const [licenza, termini, avvisi] = await Promise.all([
    leggi('LICENSE.md'),
    leggi('ADDITIONAL-TERMS.md'),
    leggi('THIRD-PARTY-NOTICES.txt')
  ])
  return { licenza, termini, avvisi }
}
