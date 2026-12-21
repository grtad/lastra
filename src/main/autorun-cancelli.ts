// Cancelli dell'autorun: servono a imporre un ordine senza attese a tempo. Il solo cancello di oggi è
// `dicomfs`: trattiene una risposta di `dicomfs://` **dopo** l'ultimo ricontrollo del gestore, cioè un
// 200 già deciso e non ancora consegnato al renderer. Senza `DVIEW_AUTORUN` nessuno li accende e
// `passaCancello` torna subito. Nessun effetto all'importazione.

interface Cancello {
  attivo: boolean
  /** Sigillato: chi è già fermo resta fermo, chi arriva dopo passa. */
  sigillato: boolean
  /** Chi è fermo: stato della risposta e percorso del file, per attribuire la prova alla lettura giusta. */
  attese: Array<{ rilascia: () => void; rifiuta: (e: Error) => void; stato: number; percorso: string }>
  entrati: number
}

const cancelli = new Map<string, Cancello>()

/** Richieste di `dicomfs://` ammesse al gestore (dopo il controllo della chiave), per stato della risposta. */
const contatori = { richieste: 0, stati: {} as Record<string, number> }

function cancello(nome: string): Cancello {
  let c = cancelli.get(nome)
  if (!c) {
    c = { attivo: false, sigillato: false, attese: [], entrati: 0 }
    cancelli.set(nome, c)
  }
  return c
}

export function passaCancello(nome: string, stato = 0, percorso = ''): Promise<void> {
  const c = cancelli.get(nome)
  if (!c || !c.attivo || c.sigillato) return Promise.resolve()
  c.entrati++
  return new Promise<void>((rilascia, rifiuta) => c.attese.push({ rilascia, rifiuta, stato, percorso }))
}

export function contaRichiesta(): void {
  contatori.richieste++
}

export function contaRisposta(stato: number): void {
  contatori.stati[String(stato)] = (contatori.stati[String(stato)] ?? 0) + 1
}

/** Il gestore del canale `autorun:cancello`. */
export function comandoCancello(cmd: string, nome = 'dicomfs'): unknown {
  if (cmd === 'on') {
    const c = cancello(nome)
    c.attivo = true
    c.sigillato = false
    c.entrati = 0
    return true
  }
  if (cmd === 'sigilla') {
    cancello(nome).sigillato = true
    return true
  }
  if (cmd === 'rilascia') {
    const c = cancello(nome)
    c.attivo = false
    c.sigillato = false
    const n = c.attese.length
    for (const a of c.attese.splice(0)) a.rilascia()
    return n
  }
  // Libera le sole letture ferme di un percorso, le altre restano ferme.
  if (cmd.startsWith('rilascia:')) {
    const percorso = cmd.slice('rilascia:'.length)
    const c = cancello(nome)
    const scelte = c.attese.filter((a) => a.percorso === percorso)
    c.attese = c.attese.filter((a) => a.percorso !== percorso)
    for (const a of scelte) a.rilascia()
    return scelte.length
  }
  // Libera chi è fermo facendogli **rigettare** l'attesa, per provare il ramo di
  // rigetto di chi chiama (`-REFERTO-ESITO` seconda variante: `openDocument` che rigetta).
  if (cmd === 'rifiuta') {
    const c = cancello(nome)
    c.attivo = false
    c.sigillato = false
    const n = c.attese.length
    for (const a of c.attese.splice(0)) a.rifiuta(new Error('rigetto iniettato dalla prova')) // fuori catalogo: solo per i test
    return n
  }
  if (cmd === 'stato') {
    const c = cancello(nome)
    return {
      inAttesa: c.attese.length,
      entrati: c.entrati,
      trattenute: c.attese.map((a) => ({ stato: a.stato, percorso: a.percorso }))
    }
  }
  if (cmd === 'contatori') return { richieste: contatori.richieste, stati: { ...contatori.stati } }
  return null
}
