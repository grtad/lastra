/**
 * Il disco dell'autorun per l'esportazione: il renderer è in sandbox e non
 * ha filesystem, ma i passi `ESPORTA-*` devono creare la destinazione con la sua sentinella, ispezionarla
 * per intero dopo ogni interruzione, copiare e alterare una sorgente di prova, e lanciare lo script
 * Python che rilegge la cartella esportata con pydicom. Un solo canale a comandi (`autorun:esporta`), come
 * `autorun:cancello`, vivo solo sotto `DVIEW_AUTORUN`.
 *
 * **Base per giro**: una cartella nuova sotto il **percorso reale** di `os.tmpdir()` (su macOS `/var` è un
 * collegamento a `/private/var`, e il protocollo di scrittura rifiuta una destinazione il cui `realpath`
 * differisce dal percorso scelto), creata con `mkdtemp`: la destinazione è nuova per ogni passo e giro, e non sta mai
 * nel repository né nella cartella degli screenshot. Ogni scrittura è confinata alla base; la lettura
 * (impronte) può guardare anche le sorgenti. Nessun effetto all'importazione.
 */
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app } from 'electron'
import { registroIntero } from './diagnostics'
import { provaEsportazione } from './esporta-ciclo'

/** Il contenuto della sentinella: la destinazione la deve ritrovare identica dopo ogni prova. */
export const TESTO_SENTINELLA = 'sentinella dell\'autorun: estranea a Lastra, non va toccata\n'
export const NOME_SENTINELLA = 'SENTINELLA.txt'

let base: string | undefined
let progressivo = 0

async function laBase(): Promise<string> {
  if (base === undefined) {
    const reale = await fs.promises.realpath(os.tmpdir())
    base = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(reale, 'lastra-esporta-')))
  }
  return base
}

/** Vero se `p` sta sotto la base (testo, senza seguire i collegamenti: le scritture sono dell'autorun). */
function dentro(p: string): boolean {
  if (base === undefined) return false
  const r = path.resolve(p)
  return r === base || r.startsWith(base + path.sep)
}

const testo = (v: unknown): string => {
  if (typeof v !== 'string' || v === '') throw new Error('argomento non valido')
  return v
}

const impronta = (buf: Buffer): string => crypto.createHash('sha256').update(buf).digest('hex')

export interface VoceElenco {
  /** Percorso relativo, con `/`. */
  rel: string
  tipo: 'file' | 'cartella' | 'collegamento'
  byte: number
  /** SHA-256 del contenuto, solo per i file. */
  sha: string
}

/** L'intera destinazione, ordinata: file, cartelle e collegamenti, senza seguire i collegamenti. */
async function elenco(dir: string): Promise<VoceElenco[]> {
  const voci: VoceElenco[] = []
  const visita = async (assoluto: string, rel: string): Promise<void> => {
    for (const nome of (await fs.promises.readdir(assoluto)).sort()) {
      const p = path.join(assoluto, nome)
      const r = rel === '' ? nome : `${rel}/${nome}`
      const st = await fs.promises.lstat(p)
      if (st.isSymbolicLink()) voci.push({ rel: r, tipo: 'collegamento', byte: 0, sha: '' })
      else if (st.isDirectory()) {
        voci.push({ rel: r, tipo: 'cartella', byte: 0, sha: '' })
        await visita(p, r)
      } else voci.push({ rel: r, tipo: 'file', byte: st.size, sha: impronta(await fs.promises.readFile(p)) })
    }
  }
  await visita(dir, '')
  return voci
}

/** Lo script Python di verifica, accanto alla cartella dell'app (`electron .` e `electron-vite preview` partono da lì). */
function percorsoScriptPython(): string {
  return path.join(app.getAppPath(), 'scripts', 'verifica-esportazione.py')
}

/** I comandi di `autorun:esporta`. Un comando sconosciuto o un argomento non valido rigetta: l'autorun lo vede. */
export async function comandoProvaEsporta(cmd: unknown, args: unknown[]): Promise<unknown> {
  const b = await laBase()
  switch (cmd) {
    case 'base':
      return b
    case 'nuova': {
      // Una cartella nuova con la sola sentinella, per ogni passo e giro.
      const d = path.join(b, `${String(++progressivo).padStart(3, '0')}-${testo(args[0]).replace(/[^A-Za-z0-9_-]/g, '_')}`)
      await fs.promises.mkdir(d)
      await fs.promises.writeFile(path.join(d, NOME_SENTINELLA), TESTO_SENTINELLA)
      return d
    }
    case 'copia': {
      // Una copia di una sorgente di prova (cartella), per i passi che la alterano: `testdata*` non si tocca mai.
      const d = path.join(b, `${String(++progressivo).padStart(3, '0')}-${testo(args[1]).replace(/[^A-Za-z0-9_-]/g, '_')}`)
      await fs.promises.cp(testo(args[0]), d, { recursive: true })
      return d
    }
    case 'elenco':
      return elenco(testo(args[0]))
    case 'ispeziona': {
      // L'intera destinazione dopo una prova: `soloSentinella` se resta la sola sentinella, intatta (stesso testo).
      const voci = await elenco(testo(args[0]))
      const sentinella = voci.find((v) => v.rel === NOME_SENTINELLA)
      const intatta = sentinella !== undefined && sentinella.tipo === 'file' && sentinella.sha === impronta(Buffer.from(TESTO_SENTINELLA))
      return { voci, sentinellaIntatta: intatta, soloSentinella: intatta && voci.length === 1, altri: voci.filter((v) => v.rel !== NOME_SENTINELLA).map((v) => v.rel) }
    }
    case 'leggi': {
      // `n` byte di un file a partire da `da`, in base64 (il preambolo e le intestazioni di una copia esportata).
      const fh = await fs.promises.open(testo(args[0]), 'r')
      try {
        const buf = Buffer.alloc(typeof args[2] === 'number' ? args[2] : 0)
        const { bytesRead } = await fh.read(buf, 0, buf.length, typeof args[1] === 'number' ? args[1] : 0)
        return buf.subarray(0, bytesRead).toString('base64')
      } finally {
        await fh.close()
      }
    }
    case 'tronca': {
      // Un file della base accorciato di `byte`: un troncamento silenzioso, a scrittura finita.
      const p = testo(args[0])
      if (!dentro(p)) throw new Error('fuori dalla base')
      const dim = (await fs.promises.stat(p)).size
      await fs.promises.truncate(p, Math.max(0, dim - (typeof args[1] === 'number' ? args[1] : 1)))
      return dim
    }
    case 'impronte': {
      // Le impronte di una lista di file (anche fuori dalla base): stringa vuota se non esistono.
      const lista = Array.isArray(args[0]) ? (args[0] as unknown[]) : []
      return Promise.all(lista.map(async (p) => fs.promises.readFile(testo(p)).then(impronta, () => '')))
    }
    case 'registro': {
      // Quante volte ogni frase compare nel registro e nel dettaglio per file di questo giro (`ESPORTA-REGISTRO`).
      const r = registroIntero()
      if (r === null) throw new Error('registro spento')
      const frasi = (args[0] as unknown[]).map(testo)
      const conta = (t: string, f: string): number => (f === '' ? 0 : t.split(f).length - 1)
      return {
        log: frasi.map((f) => conta(r.log, f)),
        csv: frasi.map((f) => conta(r.csv, f)),
        righe: r.log.split('\n').filter((x) => x !== '').length
      }
    }
    case 'esiste':
      return fs.promises.lstat(testo(args[0])).then(
        () => true,
        () => false
      )
    case 'scrivi': {
      const p = testo(args[0])
      if (!dentro(p)) throw new Error('fuori dalla base')
      await fs.promises.mkdir(path.dirname(p), { recursive: true })
      await fs.promises.writeFile(p, Buffer.from(typeof args[1] === 'string' ? args[1] : '', 'base64'))
      return true
    }
    case 'sostituisci': {
      // Il file `a` diventa una copia di `da` (stesso percorso, altro contenuto): la sorgente alterata.
      const a = testo(args[1])
      if (!dentro(a)) throw new Error('fuori dalla base')
      await fs.promises.copyFile(testo(args[0]), a)
      return true
    }
    case 'elimina': {
      const p = testo(args[0])
      if (!dentro(p) || path.resolve(p) === b) throw new Error('fuori dalla base')
      await fs.promises.rm(p, { recursive: true, force: true })
      return true
    }
    case 'cartella': {
      const p = testo(args[0])
      if (!dentro(p)) throw new Error('fuori dalla base')
      await fs.promises.mkdir(p, { recursive: true })
      return true
    }
    case 'collegamento': {
      // Un collegamento simbolico `link` verso `bersaglio`: la destinazione scelta che non è una cartella vera.
      const link = testo(args[1])
      if (!dentro(link)) throw new Error('fuori dalla base')
      await fs.promises.symlink(testo(args[0]), link)
      return true
    }
    case 'python':
      // Lo script che rilegge la cartella con pydicom e rifà la verifica di fine scrittura (il DICOMDIR
      // descrive esattamente i file scritti). Uscita 0 = nessuna discordanza.
      return new Promise((risolvi) => {
        execFile('python3', [percorsoScriptPython(), testo(args[0])], { timeout: 120_000 }, (err, stdout, stderr) => {
          const codice = err === null ? 0 : typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : -1
          risolvi({ codice, uscita: `${stdout}${stderr}`.slice(0, 2000) })
        })
      })
    case 'mostrato': {
      // I percorsi di «Mostra nella cartella» (il Finder non si apre sotto autorun), poi si azzerano.
      const l = provaEsportazione.mostrato ?? []
      provaEsportazione.mostrato = []
      return l
    }
    case 'pulisci':
      // Fine del giro: si toglie la base. Chi la usa dopo ne riceve una nuova.
      await fs.promises.rm(b, { recursive: true, force: true })
      base = undefined
      return true
    default:
      throw new Error(`comando sconosciuto: ${String(cmd)}`)
  }
}
