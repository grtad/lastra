// Operazioni in volo per identità. Non un contatore: ogni operazione riceve un id mai riusato e nel
// suo `finally` toglie **il proprio id**. «Chiudi» svuota l'insieme: un `finally` vecchio che torna
// dopo non trova più il suo id, quindi non porta niente sotto zero e non compensa un ingresso nuovo
// (con un contatore, «Chiudi» durante `enterMpr` lasciava −1 e la crocetta spenta per sempre).
// Niente confronto della generazione: con id unici e lo svuotamento è ridondante (mai visto rosso), e
// se lo svuotamento fallisse terrebbe in vita per sempre l'operazione vecchia. Modulo puro: nessun
// import dell'app, così `test:chiusura` lo prova in Node.

/** Manopola dei passi rossi (controllo negativo dell'autorun), qui perché il modulo è puro; in produzione resta spenta. */
export const provaOperazioni = {
  /** Contatore numerico alla vecchia maniera: `esce` toglie sempre, anche dopo lo svuotamento. */
  senzaOperazioniIdentificate: false
}

export interface Operazione {
  readonly id: number
}

export class OperazioniInVolo {
  private readonly voci = new Set<number>()
  private prossimo = 0
  /** Solo per `senzaOperazioniIdentificate`: il conto alla vecchia maniera. */
  private contatore = 0

  /** `avvisa` è chiamata a ogni variazione dell'insieme (nell'app: `attivita-changed`). */
  constructor(private readonly avvisa: () => void = () => {}) {}

  get size(): number {
    return provaOperazioni.senzaOperazioniIdentificate ? this.contatore : this.voci.size
  }

  entra(): Operazione {
    const op = { id: ++this.prossimo }
    this.voci.add(op.id)
    this.contatore++
    this.avvisa()
    return op
  }

  /** Toglie l'operazione, se c'è ancora (dopo «Chiudi» non c'è più). */
  esce(op: Operazione): void {
    const presente = this.voci.delete(op.id)
    if (presente || provaOperazioni.senzaOperazioniIdentificate) this.contatore--
    if (!presente && !provaOperazioni.senzaOperazioniIdentificate) return
    this.avvisa()
  }

  /** «Chiudi»: via tutte, in un colpo. */
  svuota(): void {
    this.contatore = 0
    if (this.voci.size === 0) return
    this.voci.clear()
    this.avvisa()
  }
}
