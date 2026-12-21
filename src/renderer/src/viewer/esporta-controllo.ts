// Il controllo dell'esportazione nel renderer: la macchina a stati di un'esportazione dal clic
// all'esito, con il ponte verso il main e le uscite iniettati, così che
// `scripts/test-esporta-renderer.ts` la provi in Node con un ponte finto. Le decisioni pure
// (che cosa si applica, che testo si compone) stanno in `esporta-calcolo.ts`; il cablaggio con
// `window.api`, il protocollo di chiusura e la barra sta in `esporta.ts`.
//
// Quello che regge il disegno:
//  - il blocco comincia **al clic**: `avvia` mette la fase `avvio` prima di aspettare `export:start`,
//    e gli ingressi restano spenti fino all'esito terminale, anche mentre il dialogo nativo è
//    aperto e non si può chiudere;
//  - `closeAll` non azzera niente: l'esito terminale arriva dopo, dal main, e solo lui chiude il ciclo;
//  - ogni cosa che arriva (evento, fotografia di `export:stato`, risposta di `export:cancel`) passa
//    dallo stesso filtro, `applicaEvento`: id atteso e `seq` crescente, niente dopo l'esito;
//  - **niente testo di errore del ponte** e niente nome di cartella nei canali del registro: la
//    barra riceve solo i testi del catalogo, da `annunciaPrivato`.

import type { StudyInfo } from '../types'
import type { EsitoExportStart, EventoEsportazioneId, RichiestaExportStart } from '../../../shared/esportazione'
import { t } from '../../../shared/testi'
import {
  applicaEvento,
  riepilogoEsito,
  statoEventiIniziale,
  testoRifiutoStart,
  vistaIniziale,
  type StatoEventi,
  type VistaEsportazione,
  type VoceEsportazione
} from './esporta-calcolo'

/** Ciò che il controllo chiede al main: la stessa forma di `window.api`, ridotta a cinque chiamate. */
export interface PonteEsportazione {
  exportStart(richiesta: RichiestaExportStart): Promise<EsitoExportStart>
  exportStato(id: string): Promise<EventoEsportazioneId | null>
  exportCorrente(): Promise<EventoEsportazioneId | null>
  exportCancel(id: string): Promise<EventoEsportazioneId | null>
  exportMostra(id: string): Promise<boolean>
}

export interface DipendenzeEsportazione {
  api: PonteEsportazione
  /** Sessione e generazione delle aperture che il renderer conosce (protocollo di chiusura). */
  protocollo(): { sessione: string | null; generazione: number | null }
  /** La barra di stato, senza passare dal registro (`annunciaPrivato`). */
  annuncia(messaggio: string, tipo: 'info' | 'warn'): void
  /** La vista è cambiata: ridisegna pannello, barra, ingressi. */
  cambiato(): void
}

export interface ControlloEsportazione {
  vista(): VistaEsportazione
  /** Un'esportazione è riservata (o sta partendo): gli ingressi restano spenti. */
  riservata(): boolean
  avvia(studio: StudyInfo, voci: VoceEsportazione[]): Promise<void>
  /** Un evento di `export:progress`. */
  ricevi(e: EventoEsportazioneId): void
  annulla(): Promise<void>
  mostra(): Promise<void>
  /** Chiede di nuovo la fotografia (dopo «Chiudi», che non azzera niente). */
  riallinea(): Promise<void>
  /**
   * Alla nascita della pagina (dopo il ricaricamento): adotta l'esportazione che il main ha in corso, o ne dice in barra
   * l'esito arrivato mentre la pagina non c'era. Da chiamare **dopo** aver registrato gli eventi del canale.
   */
  adotta(): Promise<void>
  /**
   * Una chiusura (di uno studio o «Chiudi») comincia / finisce: gli esiti terminali arrivati in mezzo si
   * ripetono in barra **dopo** i messaggi della chiusura («Studio chiuso»), che altrimenti li coprirebbero.
   * Il pannello con il riepilogo sparisce con la card, e la barra resta l'unico posto in cui leggere come è
   * finita: «conclusa» dopo «Chiudi» durante la pubblicazione, o la pulizia non riuscita.
   */
  inizioChiusura(): void
  fineChiusura(): void
  /** Toglie il riepilogo o il rifiuto dal pannello: la vista torna a riposo. */
  chiudiRiepilogo(): void
}

export function creaControlloEsportazione(d: DipendenzeEsportazione): ControlloEsportazione {
  let vista: VistaEsportazione = vistaIniziale()
  let eventi: StatoEventi = statoEventiIniziale()
  /** «Annulla» premuto mentre `export:start` non aveva ancora risposto: parte appena l'id è noto. */
  let annullaPrenotata = false
  /** Chiusure in corso (si annidano: la crocetta dell'ultimo studio passa da «Chiudi») e l'esito arrivato in mezzo. */
  let chiusure = 0
  let esitoInChiusura: { messaggio: string; tipo: 'info' | 'warn' } | null = null

  const cambiato = (): void => {
    try {
      d.cambiato()
    } catch {
      // il ridisegno non decide niente
    }
  }
  const annuncia = (messaggio: string, tipo: 'info' | 'warn'): void => {
    try {
      d.annuncia(messaggio, tipo)
    } catch {
      // la barra non decide niente
    }
  }
  const riservata = (): boolean => vista.fase === 'avvio' || vista.fase === 'attiva'

  function ricevi(e: EventoEsportazioneId | null | undefined): void {
    const nuovo = applicaEvento(eventi, e)
    if (nuovo === eventi) return
    eventi = nuovo
    vista = { ...vista, evento: nuovo.evento }
    if (nuovo.terminata) {
      vista = { ...vista, fase: 'terminata', annullaChiesta: false }
      const riepilogo = nuovo.evento === null ? null : riepilogoEsito(nuovo.evento)
      if (riepilogo !== null) {
        const tipo = riepilogo.attenzione ? 'warn' : 'info'
        annuncia(riepilogo.barra, tipo)
        if (chiusure > 0) esitoInChiusura = { messaggio: riepilogo.barra, tipo }
      }
    }
    cambiato()
  }

  async function fotografia(id: string): Promise<void> {
    try {
      ricevi(await d.api.exportStato(id))
    } catch {
      // senza fotografia restano gli eventi, che il main manda comunque
    }
  }

  async function avvia(studio: StudyInfo, voci: VoceEsportazione[]): Promise<void> {
    if (riservata()) return
    const { sessione, generazione } = d.protocollo()
    eventi = statoEventiIniziale()
    annullaPrenotata = false
    if (sessione === null || generazione === null) {
      vista = { ...vistaIniziale(), studio: studio.studyInstanceUID, rifiuto: t('esporta.nonAvviata') }
      cambiato()
      return
    }
    // Il blocco comincia qui, prima dell'attesa: da questo istante gli ingressi sono spenti.
    vista = { ...vistaIniziale(), fase: 'avvio', studio: studio.studyInstanceUID }
    cambiato()

    let esito: EsitoExportStart | null = null
    try {
      esito = await d.api.exportStart({ sessione, generazione, studio: studio.studyInstanceUID, voci })
    } catch {
      esito = null
    }
    if (esito === null || esito.esito !== 'riservata') {
      const rifiuto = testoRifiutoStart(esito)
      vista = { ...vistaIniziale(), studio: studio.studyInstanceUID, rifiuto }
      annullaPrenotata = false
      annuncia(rifiuto, 'info')
      cambiato()
      return
    }
    // L'id è noto: da qui gli eventi si applicano; quelli arrivati prima li recupera la fotografia.
    eventi = { ...eventi, id: esito.id }
    vista = { ...vista, fase: 'attiva', annullaChiesta: annullaPrenotata }
    cambiato()
    const prenotata = annullaPrenotata
    annullaPrenotata = false
    if (prenotata) void inviaAnnulla(esito.id)
    await fotografia(esito.id)
  }

  async function inviaAnnulla(id: string): Promise<void> {
    try {
      const risposta = await d.api.exportCancel(id)
      ricevi(risposta)
      // Il main risponde senza esito solo scaduto il suo limite (30 s): un `sync`, una `write` o la
      // pulizia non tornano. La riserva non si libera (un solo esito terminale: un `rename` che riprende
      // pubblicherebbe una cartella già dichiarata interrotta); a chi guarda si dice che cosa fare. Se l'esito
      // è arrivato dal canale nel frattempo, niente.
      if (risposta && risposta.id === id && risposta.esito === undefined && vista.fase === 'attiva') {
        annuncia(t('esporta.annulla.nonRisponde'), 'warn')
      }
    } catch {
      // l'esito terminale arriva comunque dagli eventi
    }
  }

  async function annulla(): Promise<void> {
    if (vista.fase === 'avvio') {
      if (annullaPrenotata) return
      annullaPrenotata = true
      vista = { ...vista, annullaChiesta: true }
      cambiato()
      return
    }
    if (vista.fase !== 'attiva' || vista.annullaChiesta || eventi.id === null) return
    vista = { ...vista, annullaChiesta: true }
    cambiato()
    await inviaAnnulla(eventi.id)
  }

  async function mostra(): Promise<void> {
    const e = vista.evento
    if (vista.fase !== 'terminata' || e === null || e.esito?.tipo !== 'conclusa') return
    let riuscito = false
    try {
      riuscito = await d.api.exportMostra(e.id)
    } catch {
      riuscito = false
    }
    if (!riuscito) annuncia(t('esporta.mostraNonRiuscito'), 'info')
  }

  async function riallinea(): Promise<void> {
    if (vista.fase === 'attiva' && eventi.id !== null) await fotografia(eventi.id)
  }

  async function adotta(): Promise<void> {
    if (vista.fase !== 'inattiva') return
    let e: EventoEsportazioneId | null = null
    try {
      e = await d.api.exportCorrente()
    } catch {
      return
    }
    // Nel frattempo è partita un'esportazione di questa pagina: non si tocca (il main non ne ammette due).
    if (e === null || e === undefined || vista.fase !== 'inattiva') return
    eventi = { ...statoEventiIniziale(), id: e.id }
    vista = { ...vistaIniziale(), fase: 'attiva' }
    ricevi(e)
    if (vista.fase === 'terminata') {
      // L'esito è in barra, con l'avviso della pulizia e dei residui; la card che avrebbe ospitato il pannello non c'è più.
      vista = vistaIniziale()
      eventi = statoEventiIniziale()
      cambiato()
      return
    }
    cambiato()
    // Un evento arrivato fra la fotografia e questo punto si scartava (id non ancora noto): lo recupera la fotografia.
    await fotografia(e.id)
  }

  function chiudiRiepilogo(): void {
    if (riservata()) return
    vista = vistaIniziale()
    eventi = statoEventiIniziale()
    cambiato()
  }

  function inizioChiusura(): void {
    chiusure++
  }

  function fineChiusura(): void {
    if (chiusure > 0) chiusure--
    if (chiusure > 0 || esitoInChiusura === null) return
    const e = esitoInChiusura
    esitoInChiusura = null
    annuncia(e.messaggio, e.tipo)
  }

  return { vista: () => vista, riservata, avvia, ricevi, annulla, mostra, riallinea, adotta, chiudiRiepilogo, inizioChiusura, fineChiusura }
}
