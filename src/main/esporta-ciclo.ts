/**
 * Il ciclo di vita dell'esportazione nell'app: ciò che sta **fra** il motore (`esporta.ts`, che non
 * conosce l'app) e `index.ts` (che conosce Electron). Qui vivono la riserva, il contatore degli
 * ingressi (un'esportazione alla volta, a ingressi fermi), l'ammissione di `export:start`, le
 * validazioni dei quattro messaggi del renderer, gli annullamenti che arrivano da fuori («Annulla»,
 * «Chiudi», chiusura dello studio, revoca della radice, perdita della pagina, uscita), l'attesa dopo il punto
 * di conclusione e lo stato terminale che resta fino all'esportazione successiva.
 *
 * **Niente Electron e niente `fs`**: la finestra, il dialogo, i dischi, i contatori, il registro e
 * l'orologio sono iniettati da `index.ts`, e `test:esporta-ciclo` fa girare il vero `index.ts` su un
 * `electron` finto, con questo modulo fra i due. Nessun effetto all'importazione.
 *
 * Il modello è semplice: **una sola riserva alla volta**, presa nello stesso blocco sincrono in cui
 * `export:start` ammette e valida, e rilasciata nel momento in cui il motore emette il suo evento
 * terminale («un solo esito terminale, e la riserva dura fino a quello»). Gli annullamenti non
 * toccano il motore: scrivono un motivo, e il motore lo legge con `annullo()` fra un'operazione e
 * l'altra e nel blocco del punto di conclusione. Dopo quel punto il motivo non conta più: il
 * `rename` ha l'ultima parola e chi ha chiesto di fermare aspetta il suo esito.
 */
import nodePath from 'node:path'
import {
  avviaEsportazione,
  validaRichiestaEsportazione,
  type ContestoEsportazione,
  type ManopoleEsportazione,
  type OperazioneEsportazione
} from './esporta'
import { ammettiEsportazione, type ManopoleAmmissioneEsportazione, type StatoAmmissioneEsportazione } from './esporta-decisione'
import type { LetturaIO } from './esporta-lettura'
import type { TempoPrecedenza } from './esporta-precedenza'
import type { DestinazioneIO, PercorsoEsportazione } from './esporta-scrittura'
import type { SoglieLettura } from './esporta-lettura'
import type { StatoMainChiusura } from '../shared/protocollo-chiusura'
import type {
  EsitoExportStart,
  EventoEsportazione,
  EventoEsportazioneId,
  MotivoInterruzione,
  MotivoOccupatoEsportazione,
  MotivoRifiutoRichiesta
} from '../shared/esportazione'

/**
 * Le regole del ciclo che i controlli negativi spengono. In produzione sono tutte
 * spente. Le manopole del motore (`ManopoleEsportazione`) viaggiano con queste nello stesso oggetto.
 */
export interface ManopoleCiclo {
  /** Una riserva già presa non impedisce la seconda: `senzaRiserva`. */
  senzaRiserva?: boolean
  /** L'ammissione non conta gli ingressi in corso, cioè un ingresso trattenuto prima della riserva: `senzaIngressi`. */
  senzaIngressi?: boolean
  /**
   * A riserva presa gli ingressi, gli avvii di scansione e `autorizza` non rifiutano: né all'ingresso né
   * dopo la propria attesa, prima di `allowedRoots.add`: `senzaRifiutoIngressi`. Insieme a
   * `senzaIngressi` fa riservare con un ingresso in volo, il caso che la regola esiste per fermare.
   */
  senzaRifiutoIngressi?: boolean
}

export type ManopoleEsportazioneApp = ManopoleEsportazione & ManopoleCiclo

/** I nomi delle manopole che `autorun:manopola` accetta per l'esportazione (tutte, motore e ciclo). */
export const NOMI_MANOPOLE_ESPORTAZIONE = [
  'senzaIdentita',
  'senzaSop',
  'senzaMotivo',
  'senzaPrecedenza',
  'senzaPrivato',
  'senzaVolumeDestinazione',
  'senzaVolumeDopoCreazione',
  'senzaRealpathProvvisoria',
  'senzaRealpath',
  'senzaPulizia',
  'senzaLunghezza',
  'senzaVerificatore',
  'senzaElencoProvvisoria',
  'senzaAnonimo',
  'senzaCensito',
  'senzaRiserva',
  'senzaIngressi',
  'senzaRifiutoIngressi'
] as const satisfies ReadonlyArray<keyof ManopoleEsportazioneApp>
// Il controllo inverso: una manopola nuova che non è nell'elenco non compila.
type Dimenticate = Exclude<keyof ManopoleEsportazioneApp, (typeof NOMI_MANOPOLE_ESPORTAZIONE)[number]>
const _nessunaDimenticata: [Dimenticate] extends [never] ? true : never = true
void _nessunaDimenticata

/** Quanto si aspetta, al massimo, l'esito di un'operazione dopo il punto di conclusione: 30 s. */
export const ATTESA_MASSIMA_MS = 30_000

/** Un ingresso in volo (apertura di una cartella, trascinamento, «Apri CD»): il suo `fine` è obbligatorio, in un `finally`. */
export interface Ingresso {
  /**
   * Il rifiuto **dopo la propria attesa**, prima di `allowedRoots.add`: se
   * un'esportazione è riservata la radice non si autorizza e torna `false`; se no la autorizza e torna `true`.
   */
  autorizza(radice: string): boolean
  /** L'ingresso è finito (idempotente: un `finally` vecchio non porta niente sotto zero). */
  fine(): void
}

/**
 * Ciò che serve al motore (`ContestoEsportazione`, senza `annullo` ed `evento`, che il ciclo scrive per ogni
 * esportazione) più ciò che serve al ciclo. In `path`, `insensibile`, `soglie` e `tempo` solo le prove
 * mettono qualcosa: la semantica dei percorsi, le soglie del lettore, l'orologio.
 */
export interface DipendenzeCiclo extends Omit<ContestoEsportazione, 'annullo' | 'evento' | 'radici' | 'manopole'> {
  /** `allowedRoots`, per riferimento: lo legge `consenti` a ogni file e lo scrive `Ingresso.autorizza`. */
  radici: Set<string>
  /** Lo stato del protocollo di chiusura (sessione e generazione delle aperture), per riferimento. */
  stato: StatoMainChiusura
  /** L'id del `webContents` della finestra principale, o `null` se non c'è. */
  finestra(): number | null
  /** Spedisce un evento alla finestra (e solo a quella): il chiamante controlla che esista. */
  invia(e: EventoEsportazioneId): void
  /** L'id di un'esportazione (`crypto.randomUUID`): separato da `nuovoUuid` per non spostare gli UUID dei test. */
  nuovoId(): string
  /** «Mostra nella cartella»: `shell.showItemInFolder`. Il percorso lo conosce solo il main. */
  mostra(percorso: string): void
  manopole?: ManopoleEsportazioneApp
  /** Tetto delle voci di una richiesta. */
  massimoVoci: number
  /** Quanto aspettare l'esito dopo il punto di conclusione e all'uscita (di norma `ATTESA_MASSIMA_MS`). */
  attesaMassimaMs?: number
}

export interface CicloEsportazione {
  /** C'è un'esportazione riservata (dalla riserva al suo esito terminale). */
  attiva(): boolean
  /** `export:start`: ammissione, validazione, riserva e avvio nello stesso blocco sincrono. */
  avvia(mittente: unknown, richiesta: unknown): EsitoExportStart
  /** `export:stato`: la fotografia (con `seq`) dell'esportazione corrente o dell'ultima terminata; `null` per ogni altro id. */
  stato(mittente: unknown, id: unknown): EventoEsportazioneId | null
  /**
   * `export:corrente`: per una pagina appena nata, che non sa niente di ciò che il main ha in corso. L'esportazione
   * riservata, oppure l'ultima terminata il cui esito è arrivato mentre nessuna pagina la conosceva: **si ripete a ogni
   * pagina nuova** finché non comincia un'esportazione nuova (la risposta può andare persa con una seconda ricarica,
   * e non c'è un canale di conferma); `null` altrimenti.
   */
  corrente(mittente: unknown): EventoEsportazioneId | null
  /** `export:cancel`: ferma l'esportazione corrente se l'id è il suo, e risponde a esito terminale (al più dopo `attesaMassimaMs`). */
  annulla(mittente: unknown, id: unknown): Promise<EventoEsportazioneId | null>
  /** `export:mostra`: apre la cartella dell'ultima esportazione conclusa. */
  mostra(mittente: unknown, id: unknown): boolean
  /** Un ingresso in volo, o `null` se un'esportazione è riservata (rifiuto prima di ogni attesa). */
  ingresso(): Ingresso | null
  /** `dicom:scan-start` va rifiutato (a riserva presa). */
  avvioRifiutato(): boolean
  /** Avvolge il gestore di `dicom:close-all`: lo conta come «Chiudi» in corso e, dopo il punto di conclusione, ne trattiene la risposta fino all'esito del `rename`. */
  chiudi<T>(corpo: () => T | Promise<T>): T | Promise<T>
  // Gli annullamenti da fuori (nello stesso blocco sincrono dell'evento che li causa):
  alChiudi(): void
  allaChiusuraStudio(studio: string): void
  /** Da chiamare **prima** di `aperture.revocaRadice`: dopo, le chiavi della radice non si trovano più. */
  allaRevocaRadice(radice: string): void
  allaPaginaPersa(): void
  /** `before-quit`: annulla e aspetta l'esito terminale, al più `attesaMassimaMs`. Senza esportazione torna subito. */
  perUscita(): Promise<void>
}

const FORMA_ID = /^[0-9a-f-]{8,64}$/

interface Esportazione {
  id: string
  sessione: string
  generazione: number
  studio: string
  /** Le chiavi di apertura da cui l'esportazione legge, distinte. */
  chiavi: string[]
  motivo?: MotivoInterruzione
  ultimo: EventoEsportazione
  terminale: Promise<void>
  chiudiTerminale: () => void
  /** La pagina che ha avviato l'esportazione, o che l'ha adottata con `export:corrente`, la conosce ancora. */
  conosciuta: boolean
  op?: OperazioneEsportazione
}

interface Terminata {
  id: string
  evento: EventoEsportazione
  /** La cartella pubblicata, se conclusa: solo per `export:mostra`. */
  percorso?: string
  /** L'esito è arrivato mentre nessuna pagina conosceva l'esportazione: `export:corrente` lo ripete finché non parte un'esportazione nuova. */
  daMostrare: boolean
}

/** Un'attesa con un limite: il timer non resta vivo oltre la promessa. */
function conLimite(p: Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((risolvi) => {
    const timer = setTimeout(risolvi, ms)
    void p.then(() => {
      clearTimeout(timer)
      risolvi()
    })
  })
}

export function creaCicloEsportazione(dep: DipendenzeCiclo): CicloEsportazione {
  const manopole = (): ManopoleEsportazioneApp => dep.manopole ?? {}
  const attesaMax = (): number => dep.attesaMassimaMs ?? ATTESA_MASSIMA_MS
  let corrente: Esportazione | null = null
  let terminata: Terminata | null = null
  let ingressi = 0
  let chiudiInCorso = 0

  const foto = (e: EventoEsportazione, id: string): EventoEsportazioneId => ({ id, ...e })

  const mittenteOk = (mittente: unknown): boolean => {
    const f = dep.finestra()
    return f !== null && mittente === f
  }

  const leggiId = (v: unknown): string | null => (typeof v === 'string' && FORMA_ID.test(v) ? v : null)

  const annullaCon = (motivo: MotivoInterruzione): void => {
    if (corrente !== null && corrente.motivo === undefined) corrente.motivo = motivo
  }

  /** L'`annullo()` del motore: il motivo scritto da fuori, o una sessione che non è più quella della riserva. */
  const annulloDi = (esp: Esportazione): MotivoInterruzione | undefined => {
    if (esp.motivo !== undefined) return esp.motivo
    if (dep.stato.sessione !== esp.sessione) return 'sessione-persa'
    return undefined
  }

  /** Il momento in cui il motore ha emesso l'evento terminale: la riserva finisce qui, e lo stato resta. */
  const concludi = (esp: Esportazione, e: EventoEsportazione): void => {
    if (corrente === esp) corrente = null
    // L'esito arrivato mentre nessuna pagina conosceva l'esportazione (persa, e la nuova non l'ha ancora adottata)
    // non ha avuto nessuno a cui arrivare: resta da mostrare a `export:corrente`.
    terminata = { id: esp.id, evento: e, daMostrare: !esp.conosciuta }
    esp.chiudiTerminale()
  }

  const statoAmmissione = (): StatoAmmissioneEsportazione => ({
    sessione: dep.stato.sessione,
    generazione: dep.stato.generazione,
    finestra: dep.finestra(),
    esportazioneRiservata: corrente !== null,
    chiudiInCorso: chiudiInCorso > 0,
    ingressiInCorso: ingressi,
    avviiInCorso: dep.segnali.avviiInCorso(),
    scansioniInCorso: dep.segnali.scansioniInCorso()
  })

  /** Dopo il punto di conclusione la risposta di «Chiudi» aspetta l'esito del `rename`. */
  const attesaPubblicazione = (): Promise<void> | null =>
    corrente !== null && corrente.ultimo.fase === 'in-pubblicazione' ? conLimite(corrente.terminale, attesaMax()) : null

  const ciclo: CicloEsportazione = {
    attiva: () => corrente !== null,

    avvia(mittente, richiesta) {
      if (typeof richiesta !== 'object' || richiesta === null || Array.isArray(richiesta)) return { esito: 'invalida' }
      const r = richiesta as Record<string, unknown>
      const m = manopole()
      const ammissioneManopole: ManopoleAmmissioneEsportazione = {
        senzaRiserva: m.senzaRiserva,
        senzaIngressi: m.senzaIngressi
      }
      const amm = ammettiEsportazione(
        statoAmmissione(),
        { sessione: r.sessione, generazione: r.generazione, mittente },
        ammissioneManopole
      )
      if (amm.esito === 'occupato') return { esito: 'occupato', motivo: amm.motivo satisfies MotivoOccupatoEsportazione }
      if (amm.esito !== 'ammessa') return { esito: amm.esito }
      const v = validaRichiestaEsportazione(
        { registro: dep.registro, radici: dep.radici, path: dep.path, insensibile: dep.insensibile },
        r,
        dep.massimoVoci
      )
      if (v.esito !== 'ok') return { esito: 'rifiutata', motivo: v.motivo satisfies MotivoRifiutoRichiesta }

      // La riserva. Id e voce esistono **prima** di avviare il motore: le sue prime callback (il
      // registro, l'evento 1) arrivano mentre `avviaEsportazione` non è ancora tornata.
      const id = dep.nuovoId()
      let chiudiTerminale: () => void = () => {}
      const terminale = new Promise<void>((risolvi) => {
        chiudiTerminale = risolvi
      })
      const esp: Esportazione = {
        id,
        sessione: r.sessione as string,
        generazione: r.generazione as number,
        studio: v.richiesta.studio,
        chiavi: [...new Set(v.richiesta.voci.map((c) => c.chiave))],
        ultimo: {
          seq: 0,
          fase: 'riservata',
          fatti: 0,
          totale: v.richiesta.voci.length,
          illeggibili: 0,
          nonRappresentabili: 0,
          inAttesa: false,
          residui: 0
        },
        terminale,
        chiudiTerminale,
        conosciuta: true
      }
      corrente = esp
      // Un'esportazione nuova toglie l'esito vecchio da mostrare (resta a `export:stato` e `export:mostra`).
      if (terminata !== null) terminata.daMostrare = false
      const ctx: ContestoEsportazione = {
        io: dep.io,
        registro: dep.registro,
        radici: dep.radici,
        retry: dep.retry,
        ritentativo: dep.ritentativo,
        soglie: dep.soglie,
        path: dep.path,
        insensibile: dep.insensibile,
        dest: dep.dest,
        scegliCartella: () => dep.scegliCartella(),
        annullo: () => annulloDi(esp),
        segnali: dep.segnali,
        tempo: dep.tempo,
        evento: (e) => {
          esp.ultimo = e
          // Prima lo stato (la riserva finisce con l'evento terminale), poi la consegna: un rifiuto della
          // consegna non deve lasciare la riserva appesa.
          if (e.esito !== undefined) concludi(esp, e)
          try {
            dep.invia(foto(e, id))
          } catch (err) {
            dep.errore?.(err)
          }
        },
        diag: (riga) => dep.diag(riga),
        nuovoUuid: () => dep.nuovoUuid(),
        errore: (err) => dep.errore?.(err),
        manopole: m
      }
      try {
        esp.op = avviaEsportazione(ctx, v.richiesta)
      } catch (err) {
        // Un errore del motore stesso alla partenza: la riserva non resta appesa.
        dep.errore?.(err)
        if (corrente === esp) corrente = null
        esp.chiudiTerminale()
        return { esito: 'invalida' }
      }
      void esp.op.fine.then((esito) => {
        // Il percorso della cartella pubblicata lo porta solo l'esito; l'evento terminale è già passato.
        if (terminata !== null && terminata.id === id && esito.esito === 'conclusa') terminata.percorso = esito.percorso
        esp.chiudiTerminale()
      })
      return { esito: 'riservata', id }
    },

    stato(mittente, idRaw) {
      const id = leggiId(idRaw)
      if (!mittenteOk(mittente) || id === null) return null
      if (corrente !== null && corrente.id === id) return foto(corrente.ultimo, id)
      if (terminata !== null && terminata.id === id) return foto(terminata.evento, id)
      return null
    },

    corrente(mittente) {
      if (!mittenteOk(mittente)) return null
      if (corrente !== null) {
        // Una pagina nuova adotta l'esportazione: da qui gli eventi del canale le arrivano.
        corrente.conosciuta = true
        return foto(corrente.ultimo, corrente.id)
      }
      // Non si consuma: la risposta può andare persa (una seconda ricarica) e l'avviso non deve sparire con lei.
      if (terminata !== null && terminata.daMostrare) return foto(terminata.evento, terminata.id)
      return null
    },

    async annulla(mittente, idRaw) {
      const id = leggiId(idRaw)
      const esp = corrente
      if (!mittenteOk(mittente) || id === null || esp === null || esp.id !== id) return null
      annullaCon('annullata')
      await conLimite(esp.terminale, attesaMax())
      return foto(esp.ultimo, id)
    },

    mostra(mittente, idRaw) {
      const id = leggiId(idRaw)
      if (!mittenteOk(mittente) || id === null) return false
      if (terminata === null || terminata.id !== id || terminata.evento.esito?.tipo !== 'conclusa' || terminata.percorso === undefined) {
        return false
      }
      dep.mostra(terminata.percorso)
      return true
    },

    ingresso() {
      const m = manopole()
      if (corrente !== null && !m.senzaRifiutoIngressi) return null
      ingressi++
      let finito = false
      return {
        autorizza: (radice) => {
          if (corrente !== null && !manopole().senzaRifiutoIngressi) return false
          dep.radici.add(radice)
          return true
        },
        fine: () => {
          if (finito) return
          finito = true
          ingressi--
        }
      }
    },

    avvioRifiutato: () => corrente !== null && !manopole().senzaRifiutoIngressi,

    chiudi<T>(corpo: () => T | Promise<T>): T | Promise<T> {
      chiudiInCorso++
      let rilasciato = false
      const rilascia = (): void => {
        if (rilasciato) return
        rilasciato = true
        chiudiInCorso--
      }
      let r: T | Promise<T>
      try {
        r = corpo()
      } catch (err) {
        rilascia()
        throw err
      }
      const fine = (x: T): T | Promise<T> => {
        const attesa = attesaPubblicazione()
        if (attesa === null) {
          rilascia()
          return x
        }
        return attesa.then(() => {
          rilascia()
          return x
        })
      }
      return r instanceof Promise
        ? r.then(fine, (err) => {
            rilascia()
            throw err
          })
        : fine(r)
    },

    alChiudi: () => annullaCon('chiudi'),

    allaChiusuraStudio(studio) {
      if (corrente !== null && corrente.studio === studio) annullaCon('studio-chiuso')
    },

    allaRevocaRadice(radice) {
      if (corrente === null) return
      const risolvi = (dep.path ?? nodePath).resolve
      const revocata = risolvi(radice)
      // La stessa uguaglianza di `RegistroAperture.revocaRadice`: la radice esatta dell'apertura.
      if (corrente.chiavi.some((k) => dep.registro.get(k)?.root === revocata)) annullaCon('radice-revocata')
    },

    allaPaginaPersa() {
      // La pagina che conosceva l'esportazione non c'è più: la nuova la adotta con `corrente`, e fino ad allora un esito non ha a chi arrivare.
      if (corrente !== null) corrente.conosciuta = false
      annullaCon('sessione-persa')
    },

    async perUscita() {
      const esp = corrente
      if (esp === null) return
      // Non c'è un motivo d'uscita fra i motivi d'interruzione: chi esce ha chiesto di fermare, come «Annulla».
      annullaCon('annullata')
      await conLimite(esp.terminale, attesaMax())
    }
  }
  return ciclo
}

/**
 * Le prove: le cuciture con cui `test:esporta-ciclo` e l'autorun sostituiscono il disco, il dialogo e
 * l'orologio, solo sotto `DVIEW_AUTORUN` (come `provaServizio` di `dicomfs.ts`). In produzione
 * `index.ts` non le guarda.
 */
export const provaEsportazione: {
  io?: LetturaIO
  dest?: DestinazioneIO
  /** Il dialogo: `undefined` = nessuna prova (si usa quello vero), `null` = l'utente rinuncia, una stringa = la cartella scelta. */
  destinazione?: string | null
  /** Trattiene il dialogo finché la promessa non si risolve. */
  inDialogo?: () => Promise<void>
  path?: PercorsoEsportazione
  insensibile?: boolean
  soglie?: SoglieLettura
  tempo?: TempoPrecedenza
  attesaMassimaMs?: number
  /** Gli UUID, deterministici (nome della provvisoria e File-set UID). */
  nuovoUuid?: () => string
  nuovoId?: () => string
  /** «Mostra nella cartella» non apre il Finder: registra il percorso. */
  mostrato?: string[]
  /** `allowedRoots` di `index.ts`, per riferimento: il test legge e imposta le radici autorizzate. */
  radici?: Set<string>
  /** Il dialogo vero (`dialog.showOpenDialog`) anche sotto prova: il test lo sostituisce nel solo `electron` finto. */
  dialogoVero?: boolean
} = {}
