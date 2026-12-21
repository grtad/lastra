// L'avvertenza della prima esportazione: una volta capita, non si ripete. Lo
// stato sta nel `localStorage` del renderer (in packaged mode dentro `data/` accanto all'exe), letto e
// scritto con try/catch come il tema (`theme.ts`): un profilo in sola lettura o un deposito bloccato
// non devono mai fermare l'esportazione, e nel dubbio l'avvertenza si mostra. Il deposito si può
// passare, così `scripts/test-esporta-renderer.ts` lo prova in Node con uno finto.

/** La chiave dell'avvertenza: l'autorun dell'esportazione la toglie fra un giro e l'altro. */
export const CHIAVE_AVVERTENZA = 'lastra-export-avvertenza'

/** La parte di `Storage` che serve. */
export interface Deposito {
  getItem(chiave: string): string | null
  setItem(chiave: string, valore: string): void
}

function depositoReale(): Deposito | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** L'utente ha già letto l'avvertenza e ha scelto di continuare. Senza deposito o con un errore, no. */
export function avvertenzaVista(deposito: Deposito | null = depositoReale()): boolean {
  try {
    return deposito?.getItem(CHIAVE_AVVERTENZA) === '1'
  } catch {
    return false
  }
}

/** Ricorda che l'avvertenza è stata letta; se non si può scrivere, la si rivede la volta dopo. */
export function segnaAvvertenzaVista(deposito: Deposito | null = depositoReale()): void {
  try {
    deposito?.setItem(CHIAVE_AVVERTENZA, '1')
  } catch {
    // alla prossima apertura l'avvertenza si rivede: meglio di un'esportazione bloccata
  }
}
