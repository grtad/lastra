// `npm run test:invio`: l'invio del volume a blocchi con una scheda finta (1.4.1), e l'innesto nella build.
// La scheda finta alza i segnali solo quando glielo si dice: qui si provano gli ordini che sul Mac non capitano.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  annullaInvio,
  inviaABlocchi,
  inviiInVolo,
  MAX_BYTE,
  MAX_STRATI,
  osservaInvio,
  provaInvio,
  RACCOLTA_MS,
  rilasciaInvio,
  statoInvio,
  type ModelloTexture,
  type Ponte
} from '../src/renderer/src/viewer/invio-blocchi'
import { controllaLibreria, FILE_LIBRERIA, IMPRONTA_ATTESA, innesta, pluginInvioBlocchi, VERSIONE_ATTESA } from './plugin-invio-blocchi'

let falliti = 0
function verifica(che: string, ok: boolean, dettaglio?: unknown): void {
  console.log(`${ok ? 'ok  ' : 'NO  '} ${che}${ok || dettaglio === undefined ? '' : ` ${JSON.stringify(dettaglio)}`}`)
  if (!ok) falliti++
}
const pausa = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

interface Chiamata { primo: number; strati: number; dati: number[]; segnaliVivi: number }

/** Una texture di `n` strati da `lato`×`lato`; ogni voxel dello strato `i` vale `i + 1`. */
function banco(n: number, lato = 4, presenti = (_i: number): boolean => true, voxelPerStrato?: number) {
  const tipi = { NO_ERROR: 0, INVALID_OPERATION: 1282, OUT_OF_MEMORY: 1285, CONTEXT_LOST_WEBGL: 37442, SYNC_GPU_COMMANDS_COMPLETE: 1, SYNC_STATUS: 2, SIGNALED: 3, UNPACK_ALIGNMENT: 4 }
  const chiamate: Chiamata[] = []
  const scheda = { perso: false, alza: true, errori: [] as number[], erroriAllInvio: [] as number[], vivi: new Set<object>(), fence: 0, doppi: 0 }
  const gl = {
    ...tipi,
    isContextLost: () => scheda.perso,
    getError: () => scheda.errori.shift() ?? 0,
    pixelStorei: () => undefined,
    flush: () => undefined,
    fenceSync: () => {
      const s = {}
      scheda.fence++
      scheda.vivi.add(s)
      return s
    },
    deleteSync: (s: object) => void (scheda.vivi.delete(s) || scheda.doppi++),
    getSyncParameter: () => (scheda.alza ? tipi.SIGNALED : 0),
    texSubImage3D: (...a: unknown[]) => {
      const dati = a[10] as Int16Array
      chiamate.push({ primo: a[4] as number, strati: a[7] as number, dati: [...(dati.length < 5000 ? dati : dati.subarray(0, 4))], segnaliVivi: scheda.vivi.size })
      scheda.errori.push(...scheda.erroriAllInvio)
    }
  }
  const immagini = new Map<string, Int16Array>()
  const quanti = voxelPerStrato ?? lato * lato
  const metti = (i: number): void => void immagini.set(`i${i}`, new Int16Array(quanti).fill(i + 1))
  for (let i = 0; i < n; i++) if (presenti(i)) metti(i)
  const model = {
    context: gl,
    target: 0,
    format: 0,
    openGLDataType: 0,
    width: lato,
    height: voxelPerStrato ? voxelPerStrato / lato : lato,
    components: 1,
    updatedFrames: Array.from({ length: n }, () => true),
    volumeId: 'vol'
  } as unknown as ModelloTexture
  let disegni = 0
  const ponte: Ponte = {
    publicAPI: { bind: () => undefined, deactivate: () => undefined, modified: () => undefined, updateArrayDataTypeForGL: (_t, d) => d },
    model,
    volume: { imageIds: Array.from({ length: n }, (_, i) => `i${i}`), dataType: 'Int16Array' },
    cache: { getImage: (id) => (immagini.has(id) ? { voxelManager: { getScalarData: () => immagini.get(id) as Int16Array } } : undefined) },
    convertDataType: (d) => d,
    // Come `autoLoad`: un fotogramma dopo, e i tre piani chiamano tutti e tre.
    autoLoad: () => void setTimeout(() => { disegni++; disegna() }, 0)
  }
  const disegna = (): void => { for (let k = 0; k < 3; k++) inviaABlocchi(ponte) }
  return { chiamate, scheda, model, ponte, metti, immagini, disegna, disegni: () => disegni }
}

const eventi: string[] = []
osservaInvio({ avanzato: () => void eventi.push('avanzato'), fermato: (_v, m) => void eventi.push(m) })
const finita = async (): Promise<void> => { for (let i = 0; i < 200 && inviiInVolo() > 0; i++) await pausa(5); await pausa(20) }

/** Ogni strato una volta sola, contiguo, coi voxel giusti. */
const coperti = (c: Chiamata[], lato: number): number[] => c.flatMap((x) => Array.from({ length: x.strati }, (_, k) => (x.dati[k * lato * lato] === x.primo + k + 1 ? x.primo + k : -1)))

{
  const b = banco(150)
  b.disegna()
  verifica('tre piani nello stesso fotogramma: un blocco solo', b.chiamate.length === 1)
  await finita()
  verifica('150 strati in tre blocchi da 64, 64 e 22', b.chiamate.map((c) => c.strati).join() === `${MAX_STRATI},${MAX_STRATI},22`, b.chiamate.map((c) => c.strati))
  verifica('nessun buco né sovrapposizione, voxel giusti', coperti(b.chiamate, 4).join() === Array.from({ length: 150 }, (_, i) => i).join())
  verifica('mai un blocco con un segnale ancora in attesa', b.chiamate.every((c) => c.segnaliVivi === 0))
  const s = statoInvio('vol')
  verifica('alla fine niente in corso e niente manca', s !== null && !s.inCorso && s.mancanti === 0 && s.blocchi === 3, s)
  verifica('nessun segnale superstite', b.scheda.vivi.size === 0 && b.scheda.doppi === 0)
  annullaInvio('vol')
  b.model.updatedFrames[5] = true
  b.disegna()
  verifica('annullare un invio finito non lo spegne', b.chiamate.length === 4)
  await finita()
  rilasciaInvio(b.model)
  verifica('texture distrutta: nessuno stato', statoInvio('vol') === null)
}
{
  const voxel = (9 * 1024 * 1024) / 2
  const b = banco(5, 1024, () => true, voxel)
  provaInvio.traccia = []
  b.disegna()
  await finita()
  const t = provaInvio.traccia
  provaInvio.traccia = null
  verifica('strati da 9 MB: tre per blocco, mai oltre 32 MB', t.map((x) => x.strati).join() === '3,2' && t.every((x) => x.byte <= MAX_BYTE && x.inVolo === 0), t)
  rilasciaInvio(b.model)
  const g = banco(2, 1024, () => true, 20 * 1024 * 1024)
  g.disegna()
  await finita()
  verifica('uno strato da 40 MB va da solo', g.chiamate.map((c) => c.strati).join() === '1,1')
  rilasciaInvio(g.model)
}
{
  const b = banco(10, 4, (i) => i !== 3 && i !== 7)
  b.disegna()
  await finita()
  const s = statoInvio('vol')
  verifica('strati senza immagine: il resto arriva, due mancano, niente in corso', b.chiamate.map((c) => `${c.primo}+${c.strati}`).join() === '0+3,4+3,8+2' && s?.mancanti === 2 && !s.inCorso, s)
  const disegni = b.disegni()
  await pausa(60)
  verifica('con i soli strati mancanti non si ridisegna più', b.disegni() === disegni && disegni === 2, disegni)
  b.metti(3); b.metti(7)
  b.disegna()
  await finita()
  verifica('arrivate tardi, si inviano', statoInvio('vol')?.mancanti === 0 && b.chiamate.length === 5)
  rilasciaInvio(b.model)
}
{
  const b = banco(4)
  b.scheda.alza = false
  b.disegna()
  b.model.updatedFrames[2] = true
  b.scheda.alza = true
  await finita()
  verifica('uno strato rinnovato mentre il blocco è in volo si rimanda', b.chiamate.map((c) => `${c.primo}+${c.strati}`).join() === '0+4,2+1')
  rilasciaInvio(b.model)
}
{
  const b = banco(200, 4, (i) => i < 10)
  const lettura = { loading: true }
  ;(b.ponte.volume as { loadStatus?: { loading: boolean } }).loadStatus = lettura
  const forma = (): string => b.chiamate.map((c) => `${c.primo}+${c.strati}`).join()
  b.disegna()
  await pausa(40)
  verifica('a lettura in corso il primo blocco parte subito', forma() === '0+10', forma())
  for (let i = 10; i < 40; i++) { b.metti(i); b.disegna() }
  await pausa(40)
  verifica('gli strati arrivati uno alla volta aspettano, e risultano in corso', forma() === '0+10' && statoInvio('vol')?.inCorso === true && inviiInVolo() === 1, forma())
  for (let i = 100; i < 164; i++) b.metti(i)
  b.disegna()
  await pausa(40)
  verifica('un blocco pieno parte senza aspettare, ovunque sia', forma() === '0+10,100+64', forma())
  await pausa(RACCOLTA_MS + 60)
  verifica('gli altri non restano in attesa', forma() === '0+10,100+64,10+30' && b.scheda.vivi.size === 0 && statoInvio('vol')?.inCorso === false, forma())
  b.metti(50)
  b.disegna()
  const inAttesa = inviiInVolo()
  lettura.loading = false
  b.disegna()
  await finita()
  verifica('a lettura finita parte subito ciò che resta', inAttesa === 1 && forma().endsWith(',50+1') && statoInvio('vol')?.inCorso === false, forma())
  lettura.loading = true
  b.metti(60)
  b.disegna()
  annullaInvio('vol')
  await pausa(RACCOLTA_MS + 60)
  verifica('annullato mentre raccoglie: niente timer né invio', inviiInVolo() === 0 && !forma().includes('60+'), forma())
  rilasciaInvio(b.model)
}
{
  // Da un disco lento Cornerstone ridisegna di rado: gli strati arrivati partono senza che nessuno disegni.
  const b = banco(200, 4, (i) => i < 10)
  ;(b.ponte.volume as { loadStatus?: { loading: boolean } }).loadStatus = { loading: true }
  b.disegna()
  await pausa(40)
  for (let i = 10; i < 20; i++) b.metti(i)
  await pausa(2 * RACCOLTA_MS + 100)
  verifica('a lettura in corso gli strati arrivati partono anche se nessuno disegna', b.chiamate.map((c) => `${c.primo}+${c.strati}`).join() === '0+10,10+10', b.chiamate.length)
  annullaInvio('vol')
  await pausa(RACCOLTA_MS + 60)
  verifica('annullato mentre aspetta le immagini: niente timer', inviiInVolo() === 0)
  rilasciaInvio(b.model)
}
{
  const b = banco(10)
  b.immagini.set('i4', new Int16Array(7))
  b.disegna()
  await finita()
  const s = statoInvio('vol')
  verifica("uno strato di un'altra misura non parte e resta fra i mancanti", b.chiamate.map((c) => `${c.primo}+${c.strati}`).join() === '0+4,5+5' && s?.mancanti === 1 && !s.inCorso, { s, c: b.chiamate.length })
  const solo = banco(1)
  solo.immagini.set('i0', new Int16Array(7))
  eventi.length = 0
  solo.disegna()
  await finita()
  verifica("se era l'ultimo, chi aspetta lo viene a sapere", eventi.join() === 'avanzato' && solo.chiamate.length === 0, eventi)
  rilasciaInvio(b.model)
  rilasciaInvio(solo.model)
}
async function fermo(che: string, motivo: string, prepara: (b: ReturnType<typeof banco>) => void, dopo?: (b: ReturnType<typeof banco>) => void): Promise<void> {
  const b = banco(100)
  eventi.length = 0
  prepara(b)
  b.disegna()
  const subito = eventi.length
  dopo?.(b)
  await pausa(150)
  const n = b.chiamate.length
  b.disegna()
  await pausa(30)
  const s = statoInvio('vol')
  verifica(`${che}: si ferma una volta, fuori dal disegno, e non riparte`, subito === 0 && eventi.filter((e) => e !== 'avanzato').join() === motivo && b.chiamate.length === n && inviiInVolo() === 0, { eventi, n: b.chiamate.length })
  verifica(`${che}: gli strati non confermati restano da inviare`, (s?.mancanti ?? 0) > 0 || s?.inCorso === true, s)
  provaInvio.fenceNulla = false
  provaInvio.trattieni = false
  provaInvio.scadenzaMs = 10_000
  rilasciaInvio(b.model)
}
await fermo('scadenza', 'scadenza', (b) => { b.scheda.alza = false; provaInvio.scadenzaMs = 40 })
await fermo('segnale nullo', 'fence', () => { provaInvio.fenceNulla = true })
await fermo('contesto già perso', 'contesto', (b) => { b.scheda.perso = true })
await fermo('contesto perso in volo', 'contesto', (b) => { b.scheda.alza = false }, (b) => { b.scheda.perso = true })
await fermo('memoria finita creando la texture', 'errore', (b) => { b.scheda.errori.push(1285) })
await fermo('texture che non accetta i voxel', 'errore', (b) => { b.scheda.erroriAllInvio.push(1282) })
for (const [che, rifiuti] of [['di altri', 1], ['che si ripete', 9]] as const) {
  // Il segnale dice che la scheda ha finito, non che ha accettato gli strati: un errore letto alla fine fa rimandare il blocco.
  const b = banco(200)
  b.disegna()
  b.scheda.alza = false
  await pausa(20)
  b.scheda.alza = true
  for (let i = 0; i < 100 && b.chiamate.length < 2; i++) await pausa(1)
  eventi.length = 0
  b.scheda.errori.push(1282)
  if (rifiuti > 1) b.scheda.erroriAllInvio.push(1282)
  await finita()
  const forma = b.chiamate.map((c) => c.primo).join()
  if (rifiuti === 1) verifica(`un errore lieve ${che} a blocco finito: il blocco si rimanda e il volume è intero`, statoInvio('vol')?.mancanti === 0 && forma === '0,64,64,128,192', forma)
  else verifica(`un errore lieve ${che}: ci si ferma, e il blocco non passa per arrivato`, eventi.includes('errore') && forma === '0,64,64' && statoInvio('vol')?.inCorso === true, { forma, eventi })
  rilasciaInvio(b.model)
}
{
  // Mentre il secondo blocco aspetta arrivano gli strati di prima: si rimanda lui, non loro.
  const b = banco(228, 4, (i) => i >= 100)
  b.disegna()
  for (let i = 0; i < 100 && b.chiamate.length < 2; i++) { b.scheda.alza = b.chiamate.length < 2; await pausa(1) }
  b.scheda.alza = false
  for (let i = 0; i < 64; i++) b.metti(i)
  b.scheda.errori.push(1282)
  b.scheda.alza = true
  await finita()
  const forma = b.chiamate.map((c) => c.primo).join()
  verifica('si rimanda proprio il blocco con l\'errore', forma === '100,164,164,0', forma)
  rilasciaInvio(b.model)
}
{
  const b = banco(4)
  b.scheda.alza = false
  provaInvio.scadenzaMs = 300
  b.disegna()
  eventi.length = 0
  await pausa(10)
  const fine = performance.now() + 700
  while (performance.now() < fine); // la pagina ferma: il timer arriva tardi
  b.scheda.alza = true
  await finita()
  verifica('timer in ritardo con il segnale già alzato: arrivato, non scaduto', eventi.join() === 'avanzato' && statoInvio('vol')?.mancanti === 0, eventi)
  provaInvio.scadenzaMs = 10_000
  rilasciaInvio(b.model)
}
{
  const b = banco(100)
  b.scheda.alza = false
  b.disegna()
  eventi.length = 0
  annullaInvio('vol')
  annullaInvio('vol')
  verifica('annullato in volo, due volte: né timer né segnali', inviiInVolo() === 0 && b.scheda.vivi.size === 0 && b.scheda.doppi === 0)
  b.scheda.alza = true
  b.disegna()
  await pausa(40)
  verifica('annullato non riparte e non avvisa', b.chiamate.length === 1 && eventi.length === 0)
  const nuovo = banco(100)
  nuovo.disegna()
  await finita()
  verifica('il rientro, con una texture nuova, arriva in fondo', nuovo.chiamate.length === 2)
  rilasciaInvio(b.model)
  rilasciaInvio(nuovo.model)
}
{
  const b = banco(100)
  b.scheda.alza = false
  b.disegna()
  // Come fa vtk: `delete()` toglie tutti i campi e lascia il segno.
  for (const k of Object.keys(b.model)) delete (b.model as unknown as Record<string, unknown>)[k]
  b.model.deleted = true
  statoInvio('vol')
  annullaInvio('altro')
  await pausa(30)
  verifica('texture cancellata in volo: niente superstiti', inviiInVolo() === 0 && b.scheda.vivi.size === 0)
}
{
  const b = banco(150)
  provaInvio.senzaAttesa = true
  provaInvio.traccia = []
  b.disegna()
  const t = provaInvio.traccia
  provaInvio.traccia = null
  provaInvio.senzaAttesa = false
  verifica('rosso: senza attesa la traccia mostra blocchi sovrapposti', t.length === 3 && t.some((x) => x.inVolo > 0))
  await finita()
  rilasciaInvio(b.model)
}

// ---- l'innesto nella build
const radice = process.cwd()
const vero = path.join(radice, 'node_modules', FILE_LIBRERIA)
const solleva = (f: () => unknown): boolean => { try { f(); return false } catch { return true } }
verifica('versione e impronta della libreria sono quelle attese', !solleva(() => controllaLibreria(vero)))
verifica('altra versione: si ferma', solleva(() => controllaLibreria(vero, '5.20.0')))
verifica('altra impronta: si ferma', solleva(() => controllaLibreria(vero, VERSIONE_ATTESA, IMPRONTA_ATTESA.replace(/^./, 'x'))))
const codice = fs.readFileSync(vero, 'utf8')
const nuovo = innesta(codice)
verifica('quattro innesti, il resto identico', nuovo.split('\n').length - codice.split('\n').length === 7 && nuovo.includes('inviaABlocchi({') && nuovo.split('rilasciaInvio(model)').length === 3, nuovo.split('\n').length - codice.split('\n').length)
verifica('innestare due volte solleva', solleva(() => innesta(codice + codice)))
{
  const p = pluginInvioBlocchi(radice)
  p.buildStart()
  verifica('build senza il file: fallisce', solleva(() => p.generateBundle()))
  verifica('un altro file non si tocca', p.transform('x', '/a/b.js') === null)
  verifica('il file passa col suffisso, anche dal percorso vero', p.transform(codice, `${vero}?v=1`) !== null)
  verifica('build con un file solo: passa', !solleva(() => p.generateBundle()))
  p.transform(codice, vero)
  verifica('due file: fallisce', solleva(() => p.generateBundle()))
}
{
  const finta = fs.mkdtempSync(path.join(os.tmpdir(), 'lastra-invio-'))
  const f = path.join(finta, FILE_LIBRERIA)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(path.join(finta, '@cornerstonejs/core/package.json'), JSON.stringify({ version: VERSIONE_ATTESA }))
  fs.writeFileSync(f, codice + '\n')
  verifica('una riga in più nel file: la build si ferma', solleva(() => pluginInvioBlocchi(radice).transform(codice, f)))
}
console.log(falliti ? `${falliti} falliti` : 'tutto a posto')
process.exit(falliti ? 1 : 0)
