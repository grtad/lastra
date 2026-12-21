// L'esportazione di uno studio vista dal renderer: le funzioni **pure** che decidono e compongono,
// senza DOM, `state`, Cornerstone né `window`. Dicono quando il pulsante è acceso, quali file
// chiedere al main, che cosa applicare e che cosa scartare di ciò che arriva, e i testi di
// avanzamento, riepilogo e rifiuto.
// `esporta-controllo.ts` le usa con l'I/O iniettato, `ui/` le disegna, `scripts/test-esporta-renderer.ts`
// le prova in Node. Il main manda **codici, mai testi**: qui si scelgono i testi del catalogo.

import type { DocumentInfo, SeriesInfo, StudyInfo } from '../types'
import { chiaveDiImageId } from './chiusura-calcolo'
import {
  eventoDaApplicare,
  type EsitoExportStart,
  type EventoEsportazioneId,
  type MotivoInterruzione,
  type MotivoOccupatoEsportazione,
  type MotivoRifiutoRichiesta
} from '../../../shared/esportazione'
import { t, tn, type ChiaveTesto } from '../../../shared/testi'

/** `t` per una chiave scelta da una tabella: i testi di queste tabelle non hanno segnaposti (come in `testi-dom.ts`). */
const testo = t as (chiave: ChiaveTesto) => string

// ---- Quando si può esportare ---------------------------------------------------------------------

/** I fatti che `esportazionePossibile` di `app.ts` raccoglie e questa funzione pesa. */
export interface FattiEsportazione {
  /** Scansioni in corso (`activeScans`). */
  scansioni: number
  /** Ingressi in volo: aperture di cartelle, di dischi, `loadDirectory` (`ingressiInVolo`). */
  ingressiInVolo: number
  /** La ricerca del disco di «Apri CD» è in corso. */
  ricercaDisco: boolean
  /** Un «Chiudi» o la chiusura di uno studio è in corso. */
  chiusuraInCorso: boolean
  /** `ingressoAmmesso()`: sessione e generazione note, nessun «Chiudi» rimasto incompleto. */
  ingressoAmmesso: boolean
  /** Almeno una serie dello studio non è completa (la sua scansione non è finita). */
  serieIncomplete: boolean
  /** Un'esportazione è riservata (o sta partendo). */
  esportazioneInCorso: boolean
  /** Lo studio è ambiguo: una serie condivisa con un altro studio, o senza StudyInstanceUID. */
  ambiguo: boolean
}

/** Perché l'esportazione è spenta: sceglie il testo del tooltip del pulsante. */
export type MotivoNonEsportabile = 'esportazione' | 'ambiguo' | 'lettura' | 'chiusura'

export type DecisioneEsportazione = { possibile: true } | { possibile: false; motivo: MotivoNonEsportabile }

/**
 * La decisione. È la stessa che accende il pulsante e che protegge l'API di `app.ts` (come
 * `chiusuraStudioPossibile` per la crocetta): ogni condizione è una riga, così che ciascuna si
 * possa togliere da sola e il test la veda rossa.
 */
export function decidiEsportazione(f: FattiEsportazione): DecisioneEsportazione {
  const no = (motivo: MotivoNonEsportabile): DecisioneEsportazione => ({ possibile: false, motivo })
  if (f.esportazioneInCorso) return no('esportazione')
  if (f.ambiguo) return no('ambiguo')
  if (f.scansioni > 0) return no('lettura')
  if (f.ingressiInVolo > 0) return no('lettura')
  if (f.ricercaDisco) return no('lettura')
  if (f.serieIncomplete) return no('lettura')
  if (f.chiusuraInCorso) return no('chiusura')
  if (!f.ingressoAmmesso) return no('chiusura')
  return { possibile: true }
}

const TITOLI_PULSANTE: Record<'possibile' | MotivoNonEsportabile, ChiaveTesto> = {
  possibile: 'esporta.pulsante.titolo',
  esportazione: 'errore.esportazioneInCorso',
  ambiguo: 'esporta.pulsante.ambiguo',
  lettura: 'esporta.pulsante.attendi',
  chiusura: 'esporta.pulsante.chiusura'
}

/** Il tooltip del pulsante «Esporta»: acceso dice che cosa fa, spento dice perché lo è. */
export function titoloPulsante(d: DecisioneEsportazione): string {
  return testo(TITOLI_PULSANTE[d.possibile ? 'possibile' : d.motivo])
}

// ---- Che cosa chiedere al main ---------------------------------------------------------------------

/** Una voce di `export:start`: la chiave dell'apertura e il percorso del file che il renderer mostra. */
export interface VoceEsportazione {
  chiave: string
  percorso: string
}

/** Che cosa ha scelto l'utente nel pannello: le serie (SeriesInstanceUID) e i referti (`chiaveDocumento`). */
export interface SelezioneEsportazione {
  serie: ReadonlySet<string>
  referti: ReadonlySet<string>
}

const identitaVoce = (v: VoceEsportazione): string => `${v.chiave}\0${v.percorso}`

/** L'identità di un referto dentro il pannello: chiave dell'apertura e percorso, sempre presenti. */
export function chiaveDocumento(doc: DocumentInfo): string {
  return identitaVoce({ chiave: doc.chiave, percorso: doc.filePath })
}

/**
 * Le voci di una serie: **una per file, non per istanza**. Un multiframe ha un'istanza per frame e
 * un file solo (`?frame=N` negli imageId, stesso `filePath`): due voci uguali farebbero rifiutare
 * tutta la richiesta dal main (`coppia-ripetuta`). La chiave è l'host dell'imageId, la stessa
 * dell'apertura che ha prodotto l'istanza; un'istanza senza (che non esiste: gli imageId sono tutti
 * `dicomfs://`) non si può chiedere e non entra.
 */
export function vociDellaSerie(serie: SeriesInfo): VoceEsportazione[] {
  const viste = new Set<string>()
  const voci: VoceEsportazione[] = []
  for (const istanza of serie.instances) {
    const chiave = chiaveDiImageId(istanza.imageId)
    if (chiave === undefined) continue
    const voce = { chiave, percorso: istanza.filePath }
    const id = identitaVoce(voce)
    if (viste.has(id)) continue
    viste.add(id)
    voci.push(voce)
  }
  return voci
}

/** Le voci dell'esportazione scelta, nell'ordine delle serie e poi dei referti, senza ripetizioni. */
export function costruisciVoci(studio: StudyInfo, scelta: SelezioneEsportazione): VoceEsportazione[] {
  const viste = new Set<string>()
  const voci: VoceEsportazione[] = []
  const aggiungi = (v: VoceEsportazione): void => {
    const id = identitaVoce(v)
    if (viste.has(id)) return
    viste.add(id)
    voci.push(v)
  }
  for (const serie of studio.series) {
    if (!scelta.serie.has(serie.seriesInstanceUID)) continue
    for (const v of vociDellaSerie(serie)) aggiungi(v)
  }
  for (const doc of studio.documenti) {
    if (!scelta.referti.has(chiaveDocumento(doc))) continue
    aggiungi({ chiave: doc.chiave, percorso: doc.filePath })
  }
  return voci
}

/** Tutto lo studio: ogni serie e ogni referto spuntati (lo stato iniziale del pannello). */
export function selezioneIntera(studio: StudyInfo): SelezioneEsportazione {
  return {
    serie: new Set(studio.series.map((s) => s.seriesInstanceUID)),
    referti: new Set(studio.documenti.map(chiaveDocumento))
  }
}

// ---- Che cosa applicare di ciò che arriva ------------------------------------------------------------

/** Ciò che il renderer sa dell'esportazione corrente per decidere se applicare un evento. */
export interface StatoEventi {
  /** L'id della risposta di `export:start`; `null` finché non è arrivata. */
  id: string | null
  ultimoSeq: number
  /** L'ultimo evento applicato. */
  evento: EventoEsportazioneId | null
  /** Un esito terminale è già stato applicato. */
  terminata: boolean
}

export const statoEventiIniziale = (): StatoEventi => ({ id: null, ultimoSeq: 0, evento: null, terminata: false })

/**
 * Applica un evento (o una fotografia di `export:stato`, o la risposta di `export:cancel`) se è il
 * caso: `eventoDaApplicare` scarta un id che non è quello atteso (evento arrivato prima della
 * risposta, esportazione vecchia) e un `seq` non maggiore dell'ultimo (evento ripetuto, fotografia
 * arretrata); **dopo l'esito terminale non si applica più niente** (un solo esito terminale).
 * Restituisce lo stato stesso se scarta, uno nuovo se applica: chi chiama distingue con `!==`.
 */
export function applicaEvento(stato: StatoEventi, e: EventoEsportazioneId | null | undefined): StatoEventi {
  if (stato.terminata) return stato
  if (!eventoDaApplicare(stato.id, stato.ultimoSeq, e)) return stato
  return { id: stato.id, ultimoSeq: e.seq, evento: e, terminata: e.esito !== undefined }
}

// ---- Che cosa si vede ----------------------------------------------------------------------------------

/** Lo stato del controllo come lo leggono barra, pannello e ingressi. */
export interface VistaEsportazione {
  /** `avvio`: `export:start` è partita e non ha risposto; `attiva`: riservata (id noto) fino all'esito. */
  fase: 'inattiva' | 'avvio' | 'attiva' | 'terminata'
  /** StudyInstanceUID dello studio che si esporta (la sua card ospita il pannello). */
  studio: string | null
  evento: EventoEsportazioneId | null
  /** «Annulla» è stato premuto e l'esito non c'è ancora. */
  annullaChiesta: boolean
  /** Il testo del rifiuto dell'ultimo `export:start` che non è partita, per il pannello. */
  rifiuto: string | null
}

export const vistaIniziale = (): VistaEsportazione => ({ fase: 'inattiva', studio: null, evento: null, annullaChiesta: false, rifiuto: null })

/** Un'esportazione è riservata o sta partendo: gli ingressi restano spenti fino all'esito (una alla volta, a ingressi fermi). */
export const esportazioneRiservata = (v: VistaEsportazione): boolean => v.fase === 'avvio' || v.fase === 'attiva'

export interface AvanzamentoEsportazione {
  testo: string
  /** `null`: barra indeterminata (scelta della cartella, completamento, pulizia). */
  percento: number | null
}

/**
 * Il testo e la percentuale della barra `export-progress`. `null` quando non c'è
 * un'esportazione in corso: la barra si nasconde. Il 100 % non si mostra mai: a tutti i file scritti
 * restano l'indice, il controllo e la pubblicazione, e la barra lo dice con parole.
 */
export function avanzamento(v: VistaEsportazione): AvanzamentoEsportazione | null {
  if (!esportazioneRiservata(v)) return null
  const e = v.evento
  if (e?.fase === 'in-pubblicazione') return { testo: t('esporta.progresso.pubblicazione'), percento: null }
  if (e?.fase === 'in-pulizia') return { testo: t('esporta.progresso.pulizia'), percento: null }
  if (v.annullaChiesta) return { testo: t('esporta.progresso.annullamento'), percento: null }
  if (e === null || e.fase === 'riservata') return { testo: t('esporta.progresso.scelta'), percento: null }
  if (e.totale <= 0 || e.fatti >= e.totale) return { testo: t('esporta.progresso.controllo'), percento: null }
  // Qui `fatti < totale`: il quoziente sta sotto il 100 %, che non si mostra mai (vedi sopra).
  const percento = Math.floor((e.fatti / e.totale) * 100)
  const base = t('progresso.esportazione', { fatti: e.fatti, totale: e.totale, percento })
  return { testo: e.inAttesa ? `${base} · ${t('esporta.progresso.inAttesa')}` : base, percento }
}

const MOTIVI: Record<MotivoInterruzione, ChiaveTesto> = {
  'disco-cambiato': 'esporta.motivo.discoCambiato',
  'contenuto-cambiato': 'esporta.motivo.contenutoCambiato',
  'supporto-perso': 'esporta.motivo.supportoPerso',
  'destinazione-cambiata': 'esporta.motivo.destinazioneCambiata',
  'destinazione-non-valida': 'esporta.motivo.destinazioneNonValida',
  'studio-chiuso': 'esporta.motivo.studioChiuso',
  'radice-revocata': 'esporta.motivo.radiceRevocata',
  'conflitto-identita': 'esporta.motivo.conflittoIdentita',
  'identita-non-verificabile': 'esporta.motivo.identitaNonVerificabile',
  'voce-inattesa': 'esporta.motivo.voceInattesa',
  'studio-illeggibile': 'esporta.motivo.studioIlleggibile',
  annullata: 'esporta.motivo.annullata',
  chiudi: 'esporta.motivo.chiudi',
  'spazio-esaurito': 'esporta.motivo.spazioEsaurito',
  'errore-scrittura': 'esporta.motivo.erroreScrittura',
  'verifica-fallita': 'esporta.motivo.verificaFallita',
  'sessione-persa': 'esporta.motivo.sessionePersa',
  'studio-gia-esportato': 'esporta.motivo.studioGiaEsportato',
  'percorso-troppo-lungo': 'esporta.motivo.percorsoTroppoLungo'
}

/** Il motivo d'interruzione in parole; un codice che non si conosce vale un errore di scrittura. */
export function testoMotivo(motivo: MotivoInterruzione | undefined): string {
  return testo((motivo !== undefined && MOTIVI[motivo]) || MOTIVI['errore-scrittura'])
}

/** Come finisce un'esportazione: il titolo, i dettagli del pannello e la riga della barra. */
export interface RiepilogoEsito {
  tipo: 'conclusa' | 'annullata' | 'interrotta'
  titolo: string
  /** I dettagli, una riga ciascuno (pannello). */
  righe: string[]
  /** Il nome della cartella pubblicata (solo `conclusa`): sta nel pannello, mai in barra né nel registro. */
  nomeCartella?: string
  /** Una riga sola per la barra di stato. */
  barra: string
  /** Qualcosa da guardare: file saltati, residui, cartella provvisoria da cancellare, interruzione. */
  attenzione: boolean
  /** La pulizia non è riuscita: può essere rimasta una cartella provvisoria, da cancellare a mano. */
  puliziaNonRiuscita: boolean
}

/**
 * Il riepilogo di un evento terminale, `null` se l'evento non ha l'esito. I **copiati** non
 * viaggiano: sono i file passati (`fatti`) meno quelli saltati, perché `fatti` conta anche i
 * `illeggibili` e i `nonRappresentabili`. Ciò che la barra dice lo dice l'esito, non ciò che
 * l'utente aveva chiesto: un «Annulla» arrivato dopo il punto di conclusione finisce `conclusa`.
 */
export function riepilogoEsito(e: EventoEsportazioneId): RiepilogoEsito | null {
  const esito = e.esito
  if (esito === undefined) return null
  const copiati = Math.max(0, e.fatti - e.illeggibili - e.nonRappresentabili)
  const pulizia = esito.pulizia ?? 'nessuna'
  const puliziaNonRiuscita = esito.tipo !== 'conclusa' && pulizia === 'non-riuscita'
  const righe: string[] = []
  const residui = e.residui > 0 ? tn('esporta.riepilogo.residui', e.residui) : null

  if (esito.tipo === 'conclusa') {
    const titolo = t('esporta.esito.conclusa')
    righe.push(tn('esporta.riepilogo.copiati', copiati))
    if (e.illeggibili > 0) righe.push(tn('esporta.riepilogo.illeggibili', e.illeggibili))
    if (e.nonRappresentabili > 0) righe.push(tn('esporta.riepilogo.nonCopiati', e.nonRappresentabili))
    if (residui !== null) righe.push(residui)
    return {
      tipo: 'conclusa',
      titolo,
      righe,
      nomeCartella: esito.nomeCartella,
      barra: `${titolo}: ${righe.join(' · ')}`,
      attenzione: e.illeggibili > 0 || e.nonRappresentabili > 0 || residui !== null,
      puliziaNonRiuscita: false
    }
  }

  const titolo =
    esito.tipo === 'annullata' ? t('esporta.esito.annullata') : t('esporta.esito.interrotta', { motivo: testoMotivo(esito.motivo) })
  if (esito.tipo === 'interrotta' && esito.codice) righe.push(t('esporta.riepilogo.codice', { codice: esito.codice }))
  righe.push(
    pulizia === 'riuscita'
      ? t('esporta.riepilogo.puliziaRiuscita')
      : pulizia === 'non-riuscita'
        ? t('esporta.riepilogo.puliziaNonRiuscita')
        : t('esporta.riepilogo.nulla')
  )
  if (residui !== null) righe.push(residui)
  return {
    tipo: esito.tipo,
    titolo,
    righe,
    // I residui restano in barra a ogni esito: dopo «Chiudi» la card e il pannello non ci sono più, e la barra è l'unico posto.
    barra: [titolo, ...(puliziaNonRiuscita ? [t('esporta.barra.puliziaNonRiuscita')] : []), ...(residui !== null ? [residui] : [])].join(' · '),
    attenzione: esito.tipo === 'interrotta' || puliziaNonRiuscita || residui !== null,
    puliziaNonRiuscita
  }
}

const RIFIUTI_OCCUPATO: Record<MotivoOccupatoEsportazione, ChiaveTesto> = {
  esportazione: 'errore.esportazioneInCorso',
  chiudi: 'esporta.rifiuto.chiusura',
  ingressi: 'esporta.rifiuto.lettura',
  avvii: 'esporta.rifiuto.lettura',
  scansioni: 'esporta.rifiuto.lettura'
}

const RIFIUTI_RICHIESTA: Record<MotivoRifiutoRichiesta, ChiaveTesto> = {
  forma: 'esporta.rifiuto.incoerente',
  troppe: 'esporta.rifiuto.troppe',
  'coppia-ripetuta': 'esporta.rifiuto.incoerente',
  'sop-ripetuto': 'esporta.rifiuto.incoerente',
  vuota: 'esporta.rifiuto.vuota',
  'chiave-sconosciuta': 'esporta.rifiuto.nonPiuAperto',
  'fuori-radice': 'esporta.rifiuto.nonPiuAperto',
  'radice-revocata': 'esporta.rifiuto.nonPiuAperto',
  'studio-chiuso': 'esporta.rifiuto.nonPiuAperto',
  'non-censito': 'esporta.rifiuto.incoerente',
  'studio-diverso': 'esporta.rifiuto.incoerente',
  'studio-ambiguo': 'esporta.rifiuto.ambiguo'
}

/**
 * Il testo di un `export:start` che non è partita. `null` è un errore dell'IPC (il main non ha
 * risposto): niente messaggio dell'errore, che arriverebbe dal bridge e non è di Lastra.
 */
export function testoRifiutoStart(esito: EsitoExportStart | null): string {
  if (esito === null) return t('esporta.nonAvviata')
  switch (esito.esito) {
    case 'riservata':
      return t('esporta.nonAvviata')
    case 'occupato':
      return testo(RIFIUTI_OCCUPATO[esito.motivo])
    case 'rifiutata':
      return testo(RIFIUTI_RICHIESTA[esito.motivo])
    default:
      return t('esporta.rifiuto.riprova')
  }
}
