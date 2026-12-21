// Collaudo dei dati di prova di «chiudi un solo studio» (`testdata-coppia/`, `testdata-ambiguo/`, generati da
// `npm run make-testdata-chiusura`): li fa passare dallo scanner **vero** (`scanDirectory`), dal
// registro delle aperture **vero** (`RegistroAperture`), dal gestore **vero** di `dicomfs://`
// (`serveDicomFile`, con il filesystem vero) e dall'indice **vero** del renderer (`addRecords`).
// Non serve Electron. Dice se i dati fanno ciò che lo scenario `scenari-chiusura-studio.ts` si
// aspetta, prima di scrivere lo scenario.
//
// Le cartelle sulla radice del progetto vengono lette e **mai riscritte**. Per le prove rosse il
// collaudo rigenera varianti rotte di proposito in `node_modules/.cache/dati-chiusura/` e le fa
// passare dagli stessi controlli: ognuna deve far fallire quello che il dato era fatto per
// proteggere. Le prove rosse sull'esistente (manopole del registro) accendono `manopoleGuardia`.
import assert from 'node:assert/strict'
import { promises as fsp, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import dicomParser from 'dicom-parser'
import { scanDirectory, type RawDocument, type RawInstance } from '../src/main/scanner'
import { manopoleGuardia, RegistroAperture } from '../src/main/dicomfs-guard'
import { preparaAttesa, serveDicomFile, type ServeContext } from '../src/main/dicomfs-serve'
import { addRecords, getStudies, markScanComplete, resetIndex } from '../src/renderer/src/dicom/index'
import { studyKeyOf } from '../src/shared/chiave-studio'
import type { StudyInfo } from '../src/renderer/src/types'
import { generaAmbiguo, generaCoppia, SOGLIA_SCANNER } from './chiusura-dati.mjs'

// Il collaudo gira da `npm run`, quindi la directory corrente è la radice del progetto (il file
// compilato sta in node_modules/.cache, non accanto a scripts/).
const RADICE_PROGETTO = process.cwd()
const COPPIA = path.join(RADICE_PROGETTO, 'testdata-coppia')
const AMBIGUO = path.join(RADICE_PROGETTO, 'testdata-ambiguo')
const CACHE = path.join(RADICE_PROGETTO, 'node_modules', '.cache', 'dati-chiusura')

type Voce = ReturnType<typeof generaCoppia>['voci'][number] & Record<string, any>

// =================================================================================================
// Registro dei controlli: ogni controllo ha un nome; i falliti si raccolgono invece di lanciare,
// così le prove rosse possono dire **quali** controlli si sono accesi.
// =================================================================================================

class Controlli {
  readonly nomi: string[] = []
  readonly falliti: string[] = []
  verifica(nome: string, ok: boolean, dettaglio = ''): void {
    this.nomi.push(nome)
    if (!ok) this.falliti.push(dettaglio ? `${nome} [${dettaglio}]` : nome)
  }
}

const rel = (s: string): string => s.split(path.sep).join('/')
const assoluto = (radice: string, r: string): string => path.join(radice, ...r.split('/'))

// =================================================================================================
// Scansione vera
// =================================================================================================

interface Scansione {
  res: Awaited<ReturnType<typeof scanDirectory>>
  records: RawInstance[]
  documenti: RawDocument[]
  aperti: string[]
}

async function scansiona(radice: string): Promise<Scansione> {
  const records: RawInstance[] = []
  const documenti: RawDocument[] = []
  const aperti: string[] = []
  const res = await scanDirectory(radice, {
    onProgress: () => {},
    onBatch: (r, _p, d) => {
      records.push(...r)
      if (d) documenti.push(...d)
    },
    isCancelled: () => false,
    onFileDiag: (d) => aperti.push(rel(d.relPath))
  })
  return { res, records, documenti, aperti }
}

function pixelDi(file: string): Buffer {
  const ds = dicomParser.parseDicom(readFileSync(file))
  const e = ds.elements.x7fe00010
  return Buffer.from(ds.byteArray.buffer, ds.byteArray.byteOffset + e.dataOffset, e.length)
}

// =================================================================================================
// Coppia
// =================================================================================================

/** Gestore vero di `dicomfs://` sul filesystem vero, come in src/main/dicomfs.ts. */
async function servi(
  reg: RegistroAperture,
  chiave: string,
  radice: string,
  relativo: string,
  opz: { documento?: boolean; conta?: { uidDiscordanti: number } } = {}
): Promise<number> {
  const filePath = assoluto(radice, relativo)
  const radici = [radice]
  // Stessa sequenza del protocollo: prima il registro, poi il gestore.
  const prima = reg.consenti(chiave, filePath, radici)
  if (prima.esito !== 'ok') return prima.status
  const ctx: ServeContext = {
    documento: opz.documento,
    io: { open: (p) => fsp.open(p, 'r'), statDev: async (p) => (await fsp.stat(p)).dev },
    ancoraValida: (sop, studio) => {
      const e = reg.consenti(chiave, filePath, radici, sop, studio)
      return e.esito === 'ok' ? { esito: 'ok' } : { esito: 'rifiuto', motivo: e.motivo }
    },
    retry: (op) => op(),
    diag: {
      servita: () => {},
      ritentativo: () => {},
      uidDiscordanteServito: () => {
        if (opz.conta) opz.conta.uidDiscordanti++
      },
      fallita: (status, codice, corpo) => new Response(corpo ?? codice, { status }),
      flussoInterrotto: () => {},
      rifiutoStudioChiuso: () => new Response('forbidden', { status: 403 })
    }
  }
  const r = await serveDicomFile(filePath, prima.apertura, preparaAttesa(reg, chiave, filePath), ctx)
  await r.arrayBuffer()
  return r.status
}

async function controllaCoppia(radice: string, c: Controlli, opz: { senzaE2E?: boolean } = {}): Promise<void> {
  const att = generaCoppia() // la specifica: sempre i dati veri, mai la variante rotta
  const voci = att.voci as Voce[]
  const perRuolo = (ruolo: string): Voce => {
    const v = voci.find((x) => x.ruolo === ruolo)
    assert.ok(v, `ruolo «${ruolo}» assente nel manifesto`)
    return v
  }
  const serie = (s: string): Voce[] => voci.filter((x) => x.serie === s && x.nelDicomdir)
  const XB = serie('XB')
  const YB = serie('YB')
  const XL = serie('XL').filter((v) => v.ruolo !== 'copia immagine X')
  const tollerante = perRuolo('tollerante S1/S2')
  const senzaSop = perRuolo('senza SOP')
  const sentinella = perRuolo('sentinella')
  const nonCensito = perRuolo('non censito')
  const copiaImg = perRuolo('copia immagine X')
  const copiaRef = perRuolo('copia referto X')
  const copiaS2 = perRuolo('copia S2 sotto Y')
  const refX = perRuolo('referto X')
  const refY = perRuolo('referto Y')
  const { S1, S2, studioX, studioY } = att.uid

  if (!existsSync(radice)) {
    c.verifica('cartella presente', false, radice)
    return
  }
  const s = await scansiona(radice)

  // --- DICOMDIR letto, nessuna scansione completa, niente sorprese ------------------------------
  const dd = s.res.stats.dicomdir
  const immaginiElencate = voci.filter((v) => v.nelDicomdir && ['XB', 'XL', 'YB'].includes(String(v.serie)) || String(v.serie).startsWith('MINI'))
  c.verifica('DICOMDIR: percorso rapido usato', s.res.usedDicomdir === true && dd?.esito === 'usato', String(dd?.esito))
  c.verifica('DICOMDIR: nove serie di immagini (XB, XL, sei MINI, YB), tutti i file elencati trovati', dd?.esito === 'usato' && dd.serie === 9 && dd.fileReferenziati === immaginiElencate.length && dd.verificaMancanti === 0, JSON.stringify({ serie: dd?.serie, ref: dd?.fileReferenziati, att: immaginiElencate.length }))
  c.verifica('DICOMDIR: nessuna discordanza fra indice e campioni (uidDiscordanti 0, campioni falliti 0)', dd?.esito === 'usato' && dd.uidDiscordanti === 0 && dd.campioniFalliti === 0, JSON.stringify({ d: (dd as any)?.uidDiscordanti, f: (dd as any)?.campioniFalliti }))
  c.verifica('verifica: nessun file in eccesso sondato, un solo escluso per estensione', dd?.esito === 'usato' && dd.verificaInEccesso === 0 && dd.verificaEsclusi === 1 && dd.verificaPossibili === 0, JSON.stringify({ ecc: (dd as any)?.verificaInEccesso, esc: (dd as any)?.verificaEsclusi, pos: (dd as any)?.verificaPossibili }))
  c.verifica('nessun file illeggibile né referto mancante', s.res.unreadableFiles === 0 && s.res.documentiMancanti === 0)

  // --- Campionamento: quali file lo scanner apre davvero ---------------------------------------
  const MINI = voci.filter((v) => String(v.serie).startsWith('MINI'))
  const apertiAtt = new Set([...XB, ...YB, ...MINI, XL[0]].map((v) => String(v.rel)))
  const apertiVeri = new Set(s.aperti)
  c.verifica(
    'campioni: aperte per intero le serie fino a dodici (XB, YB, sei MINI) e **una sola** immagine della lunga (indice 0)',
    apertiVeri.size === apertiAtt.size && [...apertiAtt].every((p) => apertiVeri.has(p)),
    `aperti ${apertiVeri.size}, attesi ${apertiAtt.size}`
  )
  const nLungaVera = s.records.filter((r) => r.seriesInstanceUID === att.uid.serieXL && !String(r.filePath).includes(`${path.sep}COPIE${path.sep}`)).length
  c.verifica('serie lunga di X: più di dodici slice consegnate (copia esclusa)', nLungaVera > SOGLIA_SCANNER, String(nLungaVera))
  c.verifica('tollerante: nella serie lunga, fuori dai campioni (mai aperto)', !apertiVeri.has(String(tollerante.rel)) && (tollerante.indice as number) > 0)
  c.verifica('senza SOP, sentinella e non censito: mai aperti', ![senzaSop, sentinella, nonCensito].some((v) => apertiVeri.has(String(v.rel))))

  // --- Che cosa consegna lo scanner ------------------------------------------------------------
  const percorsiRec = new Map(s.records.map((r) => [rel(path.relative(radice, r.filePath)), r]))
  const percorsiDoc = new Map(s.documenti.map((d) => [rel(path.relative(radice, d.filePath)), d]))
  const consegnatiSottoAltro = [...percorsiRec.keys(), ...percorsiDoc.keys()].filter((p) => p.startsWith('ALTRO/'))
  c.verifica('non censito: nulla consegnato dalla cartella ALTRO (né immagine né referto)', consegnatiSottoAltro.length === 0, consegnatiSottoAltro.join(','))
  const rTol = percorsiRec.get(String(tollerante.rel))
  c.verifica('tollerante: record dell\'indice con SOP atteso S1 (non quello del contenuto)', rTol?.sopInstanceUID === S1 && rTol?.fromHeader === false, rTol?.sopInstanceUID)
  const rNoSop = percorsiRec.get(String(senzaSop.rel))
  c.verifica('senza SOP: consegnato, senza SOPInstanceUID', rNoSop !== undefined && rNoSop.sopInstanceUID === undefined)
  c.verifica('sentinella: consegnata col nome nel percorso', [...percorsiRec.keys()].some((p) => p.includes('SENTINELLA-REGISTRO')))
  c.verifica('copie di X: consegnate dallo scanner con lo stesso SOP degli originali', percorsiRec.get(String(copiaImg.rel))?.sopInstanceUID === copiaImg.sop && percorsiDoc.get(String(copiaRef.rel))?.sopInstanceUID === copiaRef.sop)
  c.verifica('referti: due elencati più la copia, tutti PDF', s.documenti.length === 3 && s.documenti.every((d) => d.mimeType === 'application/pdf'), String(s.documenti.length))

  // --- Due pazienti distinti, FrameOfReference, pixel ------------------------------------------
  const pazientiX = new Set(s.records.filter((r) => r.studyInstanceUID === studioX).map((r) => `${r.patientId}|${r.patientName}`))
  const pazientiY = new Set(s.records.filter((r) => r.studyInstanceUID === studioY).map((r) => `${r.patientId}|${r.patientName}`))
  c.verifica('due studi di due pazienti diversi (ID e nome distinti, un solo paziente per studio)', pazientiX.size === 1 && pazientiY.size === 1 && [...pazientiX][0] !== [...pazientiY][0] && !!studioY && studioX !== studioY, JSON.stringify([...pazientiX, ...pazientiY]))
  const idX = [...pazientiX][0]?.split('|')[0]
  const idY = [...pazientiY][0]?.split('|')[0]
  c.verifica('ID paziente distinti', !!idX && !!idY && idX !== idY)

  resetIndex()
  const scanId = 'scan-prova-coppia'
  addRecords(s.records, scanId, s.documenti)
  markScanComplete(scanId)
  const studi = getStudies()
  const sX = studi.find((x) => x.studyInstanceUID === studioX)
  const sY = studi.find((x) => x.studyInstanceUID === studioY)
  c.verifica('indice del renderer: due studi, nessuno ambiguo', studi.length === 2 && !!sX && !!sY && !sX.ambiguo && !sY.ambiguo, String(studi.length))
  const serieDi = (st: StudyInfo | undefined, uid: string) => st?.series.find((x) => x.seriesInstanceUID === uid)
  const sXB = serieDi(sX, att.uid.serieXB)
  const sXL = serieDi(sX, att.uid.serieXL)
  const sYB = serieDi(sY, att.uid.serieYB)
  c.verifica('indice: serie lunga di X con SeriesDescription SENTINELLA-SERIE (dal campione)', !!sXL && sXL.seriesDescription.includes('SENTINELLA-SERIE'), sXL?.seriesDescription)
  c.verifica('indice: la serie lunga ha tutte le slice di X; le copie scartate come duplicati', sXL?.instances.length === XL.length, String(sXL?.instances.length))
  c.verifica('indice: un referto per studio (la copia di X non lo raddoppia)', sX?.documenti.length === 1 && sY?.documenti.length === 1, `${sX?.documenti.length}/${sY?.documenti.length}`)
  c.verifica('FrameOfReference: la serie breve di X e quella di Y coincidono, la lunga di X è un\'altra', !!sXB && !!sYB && sXB.frameOfReferenceUID === att.uid.forComune && sYB.frameOfReferenceUID === att.uid.forComune && sXL?.frameOfReferenceUID === att.uid.forLunga && att.uid.forLunga !== att.uid.forComune, `${sXB?.frameOfReferenceUID}|${sYB?.frameOfReferenceUID}`)
  c.verifica('MPR: le due serie brevi sono volumetriche (12 slice, passo regolare)', sXB?.isVolumetric === true && sYB?.isVolumetric === true, `${sXB?.isVolumetric}/${sYB?.isVolumetric}: ${sXB?.mprNote}`)
  const distinti = (voc: Voce[]): boolean => {
    try {
      const h = new Set(voc.map((v) => pixelDi(assoluto(radice, String(v.rel))).toString('base64')))
      return h.size === voc.length
    } catch {
      return false
    }
  }
  c.verifica('pixel: ogni slice della serie lunga di X e delle brevi di X e Y ha pixel diversi dalle altre', distinti(XL) && distinti(XB) && distinti(YB))

  // --- Registro delle aperture: la scansione vera lo riempie come in scan-runner ----------------
  const chiave = 'scan-prova-chiusura'
  const reg = new RegistroAperture()
  reg.registra(chiave, radice, statSync(radice).dev)
  const discordanti = reg.registraIstanze(chiave, s.records) + reg.registraIstanze(chiave, s.documenti)
  c.verifica('registro: nessuna discordanza indice/header (l\'indice resta vincolante)', discordanti === 0 && reg.get(chiave)?.discordanti === 0, String(discordanti))
  const attTol = reg.attesa(chiave, assoluto(radice, String(tollerante.rel)))
  c.verifica('registro: il file tollerante è atteso S1, fonte DICOMDIR, nessun primo contenuto', attTol.uid === S1 && attTol.fonte === 'dicomdir' && attTol.primoContenuto === false, JSON.stringify(attTol))
  const conS2 = [...(reg.get(chiave)?.sop.entries() ?? [])].filter(([, v]) => v.uid === S2).map(([k]) => k)
  c.verifica('registro: S2 compare **solo** sotto Y (nessuna voce di X nega già S2)', conS2.length === 1 && conS2[0].replace(/\\/g, '/').toLowerCase().includes('studio_y'), JSON.stringify(conS2))
  c.verifica('registro: ogni file elencato ha lo studio (anche senza SOP), il non censito no', (() => {
    const a = reg.get(chiave)
    if (!a) return false
    const censiti = voci.filter((v) => v.nelDicomdir && v.rel !== 'DICOMDIR')
    return a.studioDi.size === censiti.length && !([...a.studioDi.keys()].some((k) => k.includes('noncensito')))
  })())

  if (opz.senzaE2E) return

  // --- Dalla scansione alla chiusura, con il gestore vero --------------------------------------
  const pre = async (v: Voce, doc = false): Promise<number> => servi(reg, chiave, radice, String(v.rel), { documento: doc })
  const contaServito = { uidDiscordanti: 0 }
  const codiciPre = {
    tollerante: await servi(reg, chiave, radice, String(tollerante.rel), { conta: contaServito }),
    senzaSop: await pre(senzaSop),
    sentinella: await pre(sentinella),
    copiaImg: await pre(copiaImg),
    copiaS2: await pre(copiaS2),
    nonCensito: await pre(nonCensito),
    refX: await pre(refX, true),
    copiaRef: await pre(copiaRef, true),
    refY: await pre(refY, true),
    xb: await pre(XB[0]),
    yb: await pre(YB[0])
  }
  c.verifica('prima della chiusura: tutto si serve (200), compreso il non censito chiesto a mano', Object.values(codiciPre).every((x) => x === 200), JSON.stringify(codiciPre))
  const ap = reg.get(chiave)
  const servitiS2 = [...(ap?.sopServiti.entries() ?? [])].filter(([, ins]) => ins.has(S2))
  c.verifica('ramo tollerante: servito con UID discordante, S2 in sopServiti del solo file tollerante, primoContenuto vuoto', contaServito.uidDiscordanti === 1 && servitiS2.length === 1 && servitiS2[0][0].toLowerCase().includes('tc_lunga') && ap?.primoContenuto.size === 0, JSON.stringify({ n: contaServito.uidDiscordanti, s: servitiS2.map((x) => x[0]), pc: ap?.primoContenuto.size }))

  const esito = reg.chiudiStudio(studioX, [], [chiave])
  c.verifica('chiusura di X: un\'apertura, 43 file censiti di X (12 + 16 + 12 delle sei MINI + copia + referto + copia referto)', esito.aperture === 1 && esito.file === 43, JSON.stringify(esito))
  const dopo = {
    xb: await pre(XB[0]),
    xl0: await pre(XL[0]),
    tollerante: await pre(tollerante),
    senzaSop: await pre(senzaSop),
    sentinella: await pre(sentinella),
    copiaImg: await pre(copiaImg),
    refX: await pre(refX, true),
    copiaRef: await pre(copiaRef, true)
  }
  c.verifica('dopo la chiusura di X: ogni file di X, copie, senza SOP e sentinella → 403', Object.values(dopo).every((x) => x === 403), JSON.stringify(dopo))
  const y = { yb: await pre(YB[0]), refY: await pre(refY, true) }
  c.verifica('dopo la chiusura di X: Y resta 200 (immagine e referto)', y.yb === 200 && y.refY === 200, JSON.stringify(y))
  c.verifica('dopo la chiusura di X: la copia di S2 sotto Y → 403 (solo per il SOP servito)', (await pre(copiaS2)) === 403)
  c.verifica('dopo la chiusura di X: il file non censito chiesto a mano → 403', (await pre(nonCensito)) === 403)
}

// =================================================================================================
// Ambiguo
// =================================================================================================

async function controllaAmbiguo(radice: string, c: Controlli): Promise<void> {
  const att = generaAmbiguo()
  if (!existsSync(radice)) {
    c.verifica('cartella presente', false, radice)
    return
  }
  const s = await scansiona(radice)
  c.verifica('ambiguo: scansione completa (nessun DICOMDIR), 11 immagini', s.res.usedDicomdir === false && s.records.length === 11, `${s.res.usedDicomdir} ${s.records.length}`)
  for (const ordine of ['arrivo', 'inverso'] as const) {
    resetIndex()
    const records = ordine === 'arrivo' ? s.records : [...s.records].reverse()
    addRecords(records, `scan-prova-ambiguo-${ordine}`, s.documenti)
    markScanComplete(`scan-prova-ambiguo-${ordine}`)
    const studi = getStudies()
    const a = studi.find((x) => x.studyInstanceUID === att.uid.studioA)
    const b = studi.find((x) => x.studyInstanceUID === att.uid.studioB)
    const senzaUid = studi.filter((x) => x.uidMissing === true)
    const k = (nome: string): string => `ambiguo (${ordine}): ${nome}`
    c.verifica(k('tre studi'), studi.length === 3, String(studi.length))
    c.verifica(k('A e B marcati ambigui, con UID dichiarato'), a?.ambiguo === true && b?.ambiguo === true && !a.uidMissing && !b.uidMissing)
    c.verifica(k('lo studio senza StudyInstanceUID è riconosciuto (uidMissing) e ambiguo, con chiave sintetica'), senzaUid.length === 1 && senzaUid[0].ambiguo === true && senzaUid[0].studyInstanceUID.startsWith('senza-uid|'), JSON.stringify(senzaUid.map((x) => x.studyInstanceUID)))
    c.verifica(k('pazienti distinti nei tre studi'), new Set(studi.map((x) => x.patientId)).size === 3)
    const studiDelleImmagini = new Set(s.records.filter((r) => r.seriesInstanceUID === att.uid.serieComune).map((r) => r.studyInstanceUID))
    c.verifica(k('la serie condivisa è dichiarata da due studi e nell\'indice sta in uno solo'), studiDelleImmagini.size === 2 && studi.filter((x) => x.series.some((y) => y.seriesInstanceUID === att.uid.serieComune)).length === 1, String(studiDelleImmagini.size))
    c.verifica(k('la chiave dello studio senza UID è quella del ripiego (1 sola cartella)'), senzaUid.length === 1 && senzaUid[0].series.length === 1 && senzaUid[0].series[0].instances.length === 3)
    // L'identità che usa il main per il censimento è la stessa del renderer.
    const recC = s.records.find((r) => r.studyInstanceUID === undefined)
    c.verifica(k('chiave condivisa main/renderer per lo studio senza UID'), !!recC && studyKeyOf(recC).uidMissing === true && senzaUid[0]?.studyInstanceUID === studyKeyOf(recC).key)
  }
}

// =================================================================================================
// Dati su disco = dati del generatore; due generazioni identiche
// =================================================================================================

function elencoFile(dir: string, base = dir): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...elencoFile(p, base))
    else out.push(rel(path.relative(base, p)))
  }
  return out.sort()
}

function controllaDisco(radice: string, files: Map<string, Buffer>, nome: string, c: Controlli): void {
  if (!existsSync(radice)) {
    c.verifica(`${nome}: cartella presente`, false, radice)
    return
  }
  const suDisco = elencoFile(radice)
  const attesi = [...files.keys()].sort()
  c.verifica(`${nome}: stessi file del generatore`, JSON.stringify(suDisco) === JSON.stringify(attesi), `${suDisco.length} su disco, ${attesi.length} attesi`)
  c.verifica(`${nome}: stessi byte del generatore`, attesi.every((p) => existsSync(assoluto(radice, p)) && readFileSync(assoluto(radice, p)).equals(files.get(p) as Buffer)))
}

// =================================================================================================
// Prove rosse
// =================================================================================================

function scriviVariante(nome: string, sotto: string, files: Map<string, Buffer>): string {
  const dir = path.join(CACHE, nome, sotto)
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  for (const [r, buf] of files) {
    const dest = assoluto(dir, r)
    mkdirSync(path.dirname(dest), { recursive: true })
    writeFileSync(dest, buf)
  }
  return dir
}

interface Mutazione {
  nome: string
  descr: string
  opz?: Parameters<typeof generaCoppia>[0]
  ambiguo?: Parameters<typeof generaAmbiguo>[0]
  manopola?: keyof typeof manopoleGuardia
  /** Parte del nome di almeno un controllo che deve essere fallito. */
  deveFallire: string
}

const MUTAZIONI: Mutazione[] = [
  { nome: 'tollerante-nei-campioni', descr: 'il file tollerante è l\'indice 0 della serie lunga (letto come campione)', opz: { tolleranteIndice: 0 }, deveFallire: 'tollerante' },
  { nome: 'serie-lunga-di-dodici', descr: 'la serie lunga ha 11 slice + la copia = 12 record DICOMDIR (letta per intero)', opz: { serieLungaSlice: 11 }, deveFallire: 'campioni' },
  { nome: 'campione-discordante', descr: 'il campione (indice 0) ha un SOP diverso da quello del DICOMDIR', opz: { campioneDiscordante: true }, deveFallire: 'discordanza' },
  { nome: 'non-censito-raw', descr: 'il file non censito ha estensione .raw (la verifica lo sonda e lo censisce)', opz: { estensioneNonCensito: 'raw' }, deveFallire: 'non censito' },
  { nome: 'pazienti-uguali', descr: 'Y ha nome e ID di X', opz: { pazienteYComeX: true }, deveFallire: 'due pazienti' },
  { nome: 'stesso-studio', descr: 'Y ha lo StudyInstanceUID di X', opz: { stessoStudio: true }, deveFallire: 'due studi' },
  { nome: 'for-diverso', descr: 'la serie di Y non condivide il FrameOfReference con X', opz: { forYDiverso: true }, deveFallire: 'FrameOfReference' },
  { nome: 'senza-sentinella', descr: 'nessun file col nome SENTINELLA-REGISTRO', opz: { senzaSentinella: true }, deveFallire: 'sentinella' },
  { nome: 'senza-copie', descr: 'nessuna copia di X', opz: { senzaCopie: true }, deveFallire: 'copie' },
  { nome: 'serie-lunga-senza-sentinella', descr: 'la serie lunga senza SENTINELLA-SERIE', opz: { descrizioneLungaNormale: true }, deveFallire: 'SENTINELLA-SERIE' },
  { nome: 'campione-troncato', descr: 'il campione della serie lunga è un file troncato (illeggibile)', opz: { campioneTroncato: true }, deveFallire: 'illeggibile' },
  { nome: 'senza-dicomdir', descr: 'nessun DICOMDIR nella radice', opz: { senzaDicomdir: true }, deveFallire: 'DICOMDIR' },
  { nome: 'ambiguo-serie-distinte', descr: 'A e B non condividono la serie', ambiguo: { serieDistinte: true }, deveFallire: 'ambigui' },
  { nome: 'ambiguo-senza-studio-C', descr: 'manca lo studio senza StudyInstanceUID', ambiguo: { senzaStudioC: true }, deveFallire: 'tre studi' },
  { nome: 'ambiguo-pazienti-uguali', descr: 'A e B con lo stesso paziente', ambiguo: { pazienteBComeA: true }, deveFallire: 'pazienti distinti' },
  { nome: 'ambiguo-con-uid-su-C', descr: 'lo studio C ha uno StudyInstanceUID', ambiguo: { conUidStudioC: true }, deveFallire: 'senza StudyInstanceUID' },
  { nome: 'manopola-senzaSopServiti', descr: 'la guardia non conta i SOP serviti: la copia di S2 sotto Y deve passare', manopola: 'senzaSopServiti', deveFallire: 'copia di S2' },
  { nome: 'manopola-senzaAppartenenza', descr: 'la guardia non decide per appartenenza: dopo la chiusura passa tutto', manopola: 'senzaAppartenenza', deveFallire: 'dopo la chiusura' },
  { nome: 'manopola-senzaStudioLetto', descr: 'la guardia non guarda lo studio letto: i dati non cambiano (la copia di S2 ha lo studio di Y)', manopola: 'senzaStudioLetto', deveFallire: '' }
]

// =================================================================================================
// Esecuzione
// =================================================================================================

const rosse: string[] = []
const maiRossi = new Set<string>()
const visti = new Set<string>()
async function main(): Promise<void> {
  if (!existsSync(COPPIA) || !existsSync(AMBIGUO)) {
    console.error('Cartelle di prova assenti: eseguire prima `npm run make-testdata-chiusura`.')
    process.exit(2)
  }

  // Determinismo: due generazioni uguali, e le cartelle su disco sono quelle del generatore.
  const c = new Controlli()
  const g1 = generaCoppia()
  const g2 = generaCoppia()
  c.verifica('determinismo: due generazioni di testdata-coppia sono identiche', g1.files.size === g2.files.size && [...g1.files].every(([k, v]) => g2.files.get(k)?.equals(v)))
  const a1 = generaAmbiguo()
  const a2 = generaAmbiguo()
  c.verifica('determinismo: due generazioni di testdata-ambiguo sono identiche', a1.files.size === a2.files.size && [...a1.files].every(([k, v]) => a2.files.get(k)?.equals(v)))
  controllaDisco(COPPIA, g1.files, 'testdata-coppia', c)
  controllaDisco(AMBIGUO, a1.files, 'testdata-ambiguo', c)

  // Dati veri sulle cartelle vere.
  await controllaCoppia(COPPIA, c)
  await controllaAmbiguo(AMBIGUO, c)

  console.log(`Controlli sui dati veri: ${c.nomi.length - c.falliti.length}/${c.nomi.length} verdi`)
  for (const n of c.nomi) console.log(`  ${c.falliti.some((f) => f === n || f.startsWith(`${n} [`)) ? 'ROSSO' : 'ok   '} ${n}`)
  if (c.falliti.length > 0) {
    console.error(`\nFALLITI:\n  ${c.falliti.join('\n  ')}`)
    process.exitCode = 1
    return
  }

  // Prove rosse.
  console.log('\nProve rosse (ogni variante rotta deve far fallire il controllo che protegge):')
  for (const m of MUTAZIONI) {
    const cm = new Controlli()
    let coppia = COPPIA
    let ambiguo = AMBIGUO
    if (m.opz) coppia = scriviVariante(m.nome, 'testdata-coppia', generaCoppia(m.opz).files)
    if (m.ambiguo) ambiguo = scriviVariante(m.nome, 'testdata-ambiguo', generaAmbiguo(m.ambiguo).files)
    if (m.manopola) manopoleGuardia[m.manopola] = true
    try {
      if (!m.ambiguo) await controllaCoppia(coppia, cm)
      else await controllaAmbiguo(ambiguo, cm)
    } finally {
      if (m.manopola) manopoleGuardia[m.manopola] = false
    }
    for (const n of cm.nomi) visti.add(n)
    for (const f of cm.falliti) maiRossi.add(f.split(' [')[0])
    const colpito = cm.falliti.filter((f) => f.includes(m.deveFallire))
    const atteso = m.deveFallire === '' ? cm.falliti.length === 0 : colpito.length > 0
    console.log(`  ${atteso ? 'ok  ' : 'MANCA'} ${m.nome}: ${m.descr}`)
    console.log(`        controlli rossi (${cm.falliti.length}): ${cm.falliti.map((f) => f.split(' [')[0]).join(' | ') || 'nessuno'}`)
    if (!atteso) rosse.push(m.nome)
  }
  if (rosse.length > 0) {
    console.error(`\nProve rosse non riuscite: ${rosse.join(', ')}`)
    process.exitCode = 1
    return
  }
  const scoperti = [...visti].filter((n) => !maiRossi.has(n))
  console.log(`\nControlli visti rossi da almeno una prova: ${visti.size - scoperti.length}/${visti.size}`)
  for (const n of scoperti) console.log(`  mai rosso: ${n}`)
  console.log('\nTutto verde: dati veri conformi, ogni prova rossa accende il controllo previsto.')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
