/**
 * I punti d'aggancio dell'autorun per l'esportazione: cancelli sulle operazioni
 * dei due dischi e l'alterazione del volume della destinazione. Il disco vero resta quello che è:
 * qui lo si **avvolge**, e solo `index.ts` sotto `DVIEW_AUTORUN` lo fa. Senza cancelli accesi un
 * avvolgimento non cambia niente (`passaCancello` torna subito).
 *
 * Cancelli (nomi per `autorun:cancello`, `esporta-*`): `esporta-dialogo`, `esporta-sorgente-realpath`,
 * `esporta-sorgente-stat`, `esporta-lettura` (apertura di un file della sorgente), `esporta-lettura-pezzo`
 * (ogni lettura di un handle), e per la destinazione `esporta-<operazione>`: `realpath`, `stat`,
 * `elenca`, `mkdir` (**dopo** lo `stat` del volume che precede la creazione della provvisoria, e prima
 * della creazione),
 * `apri-wx`, `apri-r`, `fh-stat`, `fh-write`, `fh-sync`, `fh-close`, `unlink`, `rmdir`, `rename`.
 *
 * Alterazione (`autorun:manopola` `alteraDestinazione`): il Mac ha un solo filesystem e quindi un solo
 * `dev`, ma il protocollo di scrittura ricontrolla il volume ovunque. **Forma 1**: ogni `stat` della
 * destinazione (e `fh.stat`) risponde un `dev` diverso da quello registrato, come se la chiavetta
 * fosse stata sostituita dopo la scelta. **Forma 2**: solo il `stat` della **provvisoria appena
 * creata** (il percorso `*.parziale`) risponde un `dev` diverso, una volta, come se fosse nata su un
 * altro supporto (giro 3 di `ESPORTA-DESTINAZIONE-RIMONTATA`). Nessun effetto all'importazione.
 */
import type { LetturaIO } from './esporta-lettura'
import type { DestinazioneIO, HandleDestinazione } from './esporta-scrittura'

export type Cancello = (nome: string, percorso: string) => Promise<void>

/** Lo spostamento di `dev` con cui si altera il volume: grande, perché non coincida mai con un volume vero. */
const SPOSTAMENTO_DEV = 1_000_000

export const alterazioneDestinazione: { forma: 0 | 1 | 2 } = { forma: 0 }

const PROVVISORIA = /\.lastra-[0-9a-f-]{36}\.parziale$/i

function devAlterato(percorso: string): number {
  const f = alterazioneDestinazione.forma
  if (f === 1) return SPOSTAMENTO_DEV
  if (f === 2 && PROVVISORIA.test(percorso.replace(/[\\/]+$/, ''))) {
    alterazioneDestinazione.forma = 0
    return SPOSTAMENTO_DEV
  }
  return 0
}

/** La destinazione con un cancello prima di ogni operazione e l'alterazione del `dev`. */
export function avvolgiDestinazione(d: DestinazioneIO, cancello: Cancello): DestinazioneIO {
  return {
    realpath: async (p) => {
      await cancello('esporta-realpath', p)
      return d.realpath(p)
    },
    stat: async (p) => {
      await cancello('esporta-stat', p)
      const r = await d.stat(p)
      return { dev: r.dev + devAlterato(p) }
    },
    elenca: async (p) => {
      await cancello('esporta-elenca', p)
      return d.elenca(p)
    },
    mkdir: async (p) => {
      await cancello('esporta-mkdir', p)
      return d.mkdir(p)
    },
    apri: async (p, modo) => {
      await cancello(modo === 'wx' ? 'esporta-apri-wx' : 'esporta-apri-r', p)
      const h = await d.apri(p, modo)
      return avvolgiHandle(h, p, cancello)
    },
    unlink: async (p) => {
      await cancello('esporta-unlink', p)
      return d.unlink(p)
    },
    rmdir: async (p) => {
      await cancello('esporta-rmdir', p)
      return d.rmdir(p)
    },
    rename: async (da, a) => {
      await cancello('esporta-rename', da)
      return d.rename(da, a)
    }
  }
}

function avvolgiHandle(h: HandleDestinazione, percorso: string, cancello: Cancello): HandleDestinazione {
  return {
    stat: async () => {
      await cancello('esporta-fh-stat', percorso)
      const r = await h.stat()
      return { dev: r.dev + devAlterato(percorso), size: r.size }
    },
    write: async (buffer, offset, lunghezza, posizione) => {
      await cancello('esporta-fh-write', percorso)
      return h.write(buffer, offset, lunghezza, posizione)
    },
    read: (buffer, offset, lunghezza, posizione) => h.read(buffer, offset, lunghezza, posizione),
    sync: async () => {
      await cancello('esporta-fh-sync', percorso)
      return h.sync()
    },
    close: async () => {
      await cancello('esporta-fh-close', percorso)
      return h.close()
    }
  }
}

/** La sorgente con un cancello sull'apertura di un file, su ogni lettura e sullo `stat` e il `realpath` della radice. */
export function avvolgiSorgente(io: LetturaIO, cancello: Cancello): LetturaIO {
  return {
    open: async (p) => {
      await cancello('esporta-lettura', p)
      const h = await io.open(p)
      return {
        stat: () => h.stat(),
        read: async (...a: Parameters<typeof h.read>) => {
          await cancello('esporta-lettura-pezzo', p)
          return h.read(...a)
        },
        close: () => h.close()
      } as unknown as Awaited<ReturnType<LetturaIO['open']>>
    },
    statDev: async (p) => {
      await cancello('esporta-sorgente-stat', p)
      return io.statDev(p)
    },
    realpath: async (p) => {
      await cancello('esporta-sorgente-realpath', p)
      return io.realpath(p)
    }
  }
}
