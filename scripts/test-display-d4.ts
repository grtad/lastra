// Test in memoria della regola «una serie aperta parte dritta» con il completamento progressivo.
// Gira il vero `viewer/display.ts` (e `orientamento.ts`, `state.ts`) contro un viewport finto i cui `setStack`
// si sbloccano a mano, così gli interleaving fra un'apertura e un `refreshCompletedSeries` della
// stessa serie sono esatti; `@cornerstonejs/core` è sostituito da `scripts/mock-cs-core.ts`.
// Il viewport finto imita ciò che Cornerstone fa davvero: `setStack` azzera lo specchio e **non**
// la rotazione, la camera porta rotazione e specchio, la finestra si azzera.
import assert from 'node:assert/strict'
import { refreshCompletedSeries, showSeriesInViewport } from '../src/renderer/src/viewer/display'
import { createEngine, getEngine } from '../src/renderer/src/viewer/engine'
import { on, state } from '../src/renderer/src/viewer/state'
import type { SeriesInfo } from '../src/renderer/src/types'

;(globalThis as unknown as { window: unknown }).window = { api: { diagMark: async () => undefined } }

/** L'elemento del riquadro: riceve `STACK_NEW_IMAGE` come quello vero. */
class ElementoFinto extends EventTarget {
  closest(): { classList: { add: () => undefined } } {
    return { classList: { add: () => undefined } }
  }
}

const STACK_NEW_IMAGE = 'CORNERSTONE_STACK_NEW_IMAGE'

class VpFinto {
  type = 'stackViewport'
  element = new ElementoFinto()
  imageIds: string[] = []
  corrente = 0
  /**
   * L'immagine a schermo (`getCornerstoneImage`). Due comportamenti, come in Cornerstone 5.19.6:
   * sul GPU la risposta di una pila già sostituita si scarta; sul ripiego CPU (`useCPURendering`)
   * si accetta **per indice** (`StackViewport.js`, `successCallback`), e se l'indice è cambiato
   * prima dell'arrivo la promessa di `setStack` non si conclude più.
   */
  mostrata: string | undefined = undefined
  useCPURendering = false
  rot = 0
  flip = false
  voi = 'default'
  rendering = 0
  sblocchi: Array<{ ok: () => void; ko: (e: Error) => void }> = []
  constructor(public id: string) {}
  /** `imageIds` si scrive subito, come in Cornerstone; la fine del caricamento la decide il test. */
  setStack(ids: string[], indice: number): Promise<string> {
    this.imageIds = ids
    this.corrente = indice
    return new Promise((risolvi, rigetta) =>
      this.sblocchi.push({
        ok: () => {
          if (this.useCPURendering) {
            if (this.corrente !== indice) return // né risolta né rigettata
            this.mostrata = ids[indice] // accettata per indice, anche se la pila è un'altra
          } else if (this.imageIds === ids) {
            this.mostrata = ids[indice]
          }
          this.flip = false // setStack azzera lo specchio, non la rotazione
          this.voi = 'default'
          risolvi(ids[indice])
        },
        ko: (e) => rigetta(e)
      })
    )
  }
  sblocca(): void {
    this.sblocchi.shift()?.ok()
  }
  /** Fa rigettare il prossimo `setStack` in coda. */
  rigetta(): void {
    this.sblocchi.shift()?.ko(new Error('setStack rigettato'))
  }
  getImageIds(): string[] {
    return this.imageIds
  }
  getCornerstoneImage(): { imageId: string } | undefined {
    return this.mostrata === undefined ? undefined : { imageId: this.mostrata }
  }
  /** L'utente scorre: l'immagine nuova arriva e il riquadro emette `STACK_NEW_IMAGE`, come `_setImageIdIndex`. */
  scorri(indice: number): void {
    this.corrente = indice
    this.mostrata = this.imageIds[indice]
    this.element.dispatchEvent(new CustomEvent(STACK_NEW_IMAGE, { detail: { imageId: this.mostrata, imageIdIndex: indice } }))
  }
  getCurrentImageId(): string {
    return this.imageIds[this.corrente]
  }
  getCurrentImageIdIndex(): number {
    return this.corrente
  }
  getProperties(): { voi: string } {
    return { voi: this.voi }
  }
  setProperties(p: { voi: string }): void {
    this.voi = p.voi
  }
  getCamera(): { rot: number; flipHorizontal: boolean } {
    return { rot: this.rot, flipHorizontal: this.flip }
  }
  setCamera(c: { rot?: number; flipHorizontal?: boolean }): void {
    if (c.flipHorizontal !== undefined) this.flip = c.flipHorizontal
    if (c.rot !== undefined) this.rot = c.rot
  }
  setViewPresentation(p: { rotation?: number }): void {
    if (p.rotation !== undefined && p.rotation >= 0) this.rot = p.rotation
  }
  getRotation(): number {
    return this.rot
  }
  render(): void {
    this.rendering++
  }
}

function serie(uid: string, n: number): SeriesInfo {
  return {
    seriesInstanceUID: uid,
    seriesNumber: 1,
    seriesDescription: uid,
    effectivePixelSpacing: [1, 1],
    detectorCalibration: false,
    imageIds: Array.from({ length: n }, (_, i) => `${uid}/${i}`)
  } as unknown as SeriesInfo
}

const microtask = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

/** Scena: viewport vp-1 con la serie A aperta e ruotata di 90° e specchiata; B e B' (cresciuta) nello stato. */
async function scena(): Promise<{ vp: VpFinto; B: SeriesInfo; Bcresciuta: SeriesInfo; assegnazioni: () => number }> {
  createEngine()
  const vp = new VpFinto('vp-1')
  ;(getEngine() as unknown as { viewports: Map<string, unknown> }).viewports.set('vp-1', vp)
  state.seriesByUID.clear()
  state.assignments.clear()
  // Una scansione finta in corso: `showSeriesInViewport` non fa partire la passata di lettura vera.
  state.scans.set('s', {} as never)
  const A = serie('A', 5)
  const B = serie('B', 5)
  const Bcresciuta = serie('B', 8)
  state.seriesByUID.set('A', A)
  state.seriesByUID.set('B', B)
  const aperta = showSeriesInViewport('vp-1', 'A')
  await microtask()
  vp.sblocca()
  await aperta
  vp.rot = 90
  vp.flip = true
  let n = 0
  on('assignment-changed', () => n++)
  return { vp, B, Bcresciuta, assegnazioni: () => n }
}

type Caso = [string, () => Promise<void>]
const casi: Caso[] = []

// B cresce mentre la sua apertura aspetta setStack: il refresh prende il token di pila e l'apertura,
// non scavalcata da nessun'altra serie, deve comunque finalizzare. Due ordini di fine caricamento.
for (const ordine of ['apertura-prima', 'refresh-prima'] as const) {
  casi.push([
    `D4: apertura di B scavalcata da un refresh della stessa B (${ordine}) → dritta, assignment-changed`,
    async () => {
      const { vp, Bcresciuta, assegnazioni } = await scena()
      const apertura = showSeriesInViewport('vp-1', 'B')
      await microtask()
      state.seriesByUID.set('B', Bcresciuta)
      const refresh = refreshCompletedSeries([Bcresciuta])
      await microtask()
      assert.equal(vp.sblocchi.length, 2, 'due setStack in volo (apertura e refresh)')
      if (ordine === 'apertura-prima') {
        vp.sblocca()
        await microtask()
        vp.sblocca()
      } else {
        // il refresh è il secondo setStack in coda: lo si fa finire per primo
        const [primo, secondo] = vp.sblocchi
        vp.sblocchi = [secondo, primo]
        vp.sblocca()
        await microtask()
        vp.sblocca()
      }
      await Promise.all([apertura, refresh])
      await microtask()
      assert.equal(vp.rot, 0, `rotazione dopo l'apertura: ${vp.rot}`)
      assert.equal(vp.flip, false)
      assert.equal(vp.voi, 'default', 'la finestra della serie precedente non passa alla nuova')
      assert.equal(assegnazioni(), 1, 'assignment-changed emesso una volta')
      assert.equal(vp.imageIds.length, 8, 'la pila mostrata è quella cresciuta')
      assert.equal(state.assignments.get('vp-1'), 'B')
    }
  ])
}

casi.push([
  'D4: una serie già aperta che si completa conserva rotazione e specchio',
  async () => {
    const { vp, B, Bcresciuta } = await scena()
    const apertura = showSeriesInViewport('vp-1', 'B')
    await microtask()
    vp.sblocca()
    await apertura
    assert.equal(vp.rot, 0)
    vp.rot = 90 // l'utente ruota B
    vp.flip = true
    vp.voi = 'osso'
    state.seriesByUID.set('B', Bcresciuta)
    const refresh = refreshCompletedSeries([Bcresciuta])
    await microtask()
    vp.sblocca()
    await refresh
    assert.equal(vp.rot, 90, 'la rotazione scelta dall\'utente sopravvive al completamento')
    assert.equal(vp.flip, true)
    assert.equal(vp.voi, 'osso')
    void B
  }
])

casi.push([
  'D4: apertura scavalcata da un\'altra apertura (altra serie) → la vecchia non finalizza, la nuova sì',
  async () => {
    const { vp, assegnazioni } = await scena()
    state.seriesByUID.set('C', serie('C', 4))
    const aB = showSeriesInViewport('vp-1', 'B')
    await microtask()
    const aC = showSeriesInViewport('vp-1', 'C')
    await microtask()
    vp.sblocca()
    await microtask()
    vp.sblocca()
    await Promise.all([aB, aC])
    await microtask()
    assert.equal(state.assignments.get('vp-1'), 'C')
    assert.equal(vp.rot, 0)
    assert.equal(assegnazioni(), 1, 'solo l\'apertura vincente annuncia l\'assegnazione')
  }
])

// Tre aperture sullo stesso viewport: la prima (B) resta in attesa, la seconda (C) finisce, la terza (D)
// parte, e solo allora la prima torna. Il numero della terza non deve coincidere con quello della
// prima (cosa che accadrebbe se la chiusura della seconda azzerasse il contatore): la prima, credendosi
// l'ultima, chiuderebbe l'apertura della terza, e un refresh di D arrivato prima della sua fine
// riporterebbe sulla pila nuova rotazione, specchio e finestra di C.
casi.push([
  'D4: apertura vecchia che torna dopo una seconda finita e una terza partita → la terza resta pendente',
  async () => {
    const { vp, assegnazioni } = await scena()
    state.seriesByUID.set('C', serie('C', 4))
    state.seriesByUID.set('D', serie('D', 4))
    const aB = showSeriesInViewport('vp-1', 'B')
    await microtask()
    const aC = showSeriesInViewport('vp-1', 'C')
    await microtask()
    // C finisce per prima: è il secondo setStack in coda
    const [primo, secondo] = vp.sblocchi
    vp.sblocchi = [secondo, primo]
    vp.sblocca()
    await aC
    assert.equal(state.assignments.get('vp-1'), 'C')
    // l'utente lavora su C: rotazione, specchio e finestra
    vp.rot = 90
    vp.flip = true
    vp.voi = 'osso'
    const aD = showSeriesInViewport('vp-1', 'D')
    await microtask()
    assert.equal(vp.sblocchi.length, 2, 'in volo i setStack di B e di D')
    vp.sblocca() // torna B: scavalcata due volte, non finalizza
    await aB
    // D cresce mentre la sua apertura aspetta: il refresh prende il token di pila
    const Dcresciuta = serie('D', 7)
    state.seriesByUID.set('D', Dcresciuta)
    const refresh = refreshCompletedSeries([Dcresciuta])
    await microtask()
    assert.equal(vp.sblocchi.length, 2, 'in volo i setStack di D e del refresh')
    vp.sblocca() // finisce l'apertura di D
    await aD
    vp.sblocca() // finisce il refresh: l'apertura è chiusa, ma al momento del refresh era pendente
    await refresh
    await microtask()
    assert.equal(vp.rot, 0, `rotazione dopo l'apertura di D: ${vp.rot}`)
    assert.equal(vp.flip, false)
    assert.equal(vp.voi, 'default', 'la finestra di C non passa a D')
    assert.equal(assegnazioni(), 2, 'annunciano solo C e D')
    assert.equal(vp.imageIds.length, 7, 'la pila mostrata è quella cresciuta')
  }
])

// L'apertura è scavalcata da un refresh e, quando il suo setStack finisce, la pila vincente è già
// un'altra (la serie è cresciuta ancora): la riapplicazione è un terzo setStack, e se rigetta
// l'apertura non deve restare pendente, o il refresh successivo non riporterebbe camera e finestra.
casi.push([
  'D4: rigetto della riapplicazione → apertura chiusa, il refresh successivo conserva camera e finestra',
  async () => {
    const { vp, Bcresciuta } = await scena()
    const apertura = showSeriesInViewport('vp-1', 'B')
    await microtask()
    state.seriesByUID.set('B', Bcresciuta)
    const refresh = refreshCompletedSeries([Bcresciuta])
    await microtask()
    const Bancora = serie('B', 11)
    state.seriesByUID.set('B', Bancora) // la pila vincente non è più quella in vista
    vp.sblocca() // fine del setStack dell'apertura → serve la riapplicazione (terzo setStack)
    await microtask()
    assert.equal(vp.sblocchi.length, 2, 'refresh e riapplicazione in volo')
    // il rigetto è quello della riapplicazione (l'ultimo accodato)
    const [primo, secondo] = vp.sblocchi
    vp.sblocchi = [primo]
    secondo.ko(new Error('setStack rigettato'))
    await assert.rejects(apertura, /rigettato/)
    vp.sblocca() // finisce il refresh
    await refresh
    // adesso l'utente ruota e regola la finestra; un refresh successivo deve conservarli
    vp.rot = 90
    vp.flip = true
    vp.voi = 'osso'
    const Bultima = serie('B', 12)
    state.seriesByUID.set('B', Bultima)
    const dopo = refreshCompletedSeries([Bultima])
    await microtask()
    vp.sblocca()
    await dopo
    assert.equal(vp.rot, 90, 'rotazione conservata dal refresh successivo')
    assert.equal(vp.flip, true)
    assert.equal(vp.voi, 'osso', 'finestra conservata dal refresh successivo')
  }
])

casi.push([
  'D4: apertura ordinaria (nessun refresh) → dritta',
  async () => {
    const { vp, assegnazioni } = await scena()
    const apertura = showSeriesInViewport('vp-1', 'B')
    await microtask()
    vp.sblocca()
    await apertura
    assert.equal(vp.rot, 0)
    assert.equal(vp.flip, false)
    assert.equal(assegnazioni(), 1)
  }
])

// Sul ripiego CPU l'immagine di una pila abbandonata, arrivata per
// ultima allo stesso indice, resta a schermo sotto la pila vincente. `riapplicaPilaVincente` vedeva
// `imageIds` già uguali (Cornerstone li scrive subito) e non rimetteva niente.
casi.push([
  'V12: ripiego CPU, l\'immagine tardiva di B arriva dopo quella di C → a schermo resta C',
  async () => {
    const { vp } = await scena()
    vp.useCPURendering = true
    state.seriesByUID.set('C', serie('C', 4))
    const aB = showSeriesInViewport('vp-1', 'B')
    await microtask()
    const aC = showSeriesInViewport('vp-1', 'C')
    await microtask()
    // C finisce per prima, poi arriva B allo stesso indice 0
    const [primo, secondo] = vp.sblocchi
    vp.sblocchi = [secondo, primo]
    vp.sblocca()
    await aC
    assert.equal(vp.mostrata, 'C/0')
    vp.sblocca()
    await microtask()
    assert.equal(vp.mostrata, 'B/0', 'premessa: Cornerstone CPU accetta per indice')
    // la riapplicazione, se c'è, è un setStack in più da concludere
    while (vp.sblocchi.length > 0) {
      vp.sblocca()
      await microtask()
    }
    await aB
    assert.equal(state.assignments.get('vp-1'), 'C')
    assert.ok(vp.mostrata?.startsWith('C/'), `immagine a schermo: ${vp.mostrata}`)
  }
])

casi.push([
  'V12: sul GPU la risposta tardiva è già scartata → nessun setStack in più',
  async () => {
    const { vp } = await scena()
    state.seriesByUID.set('C', serie('C', 4))
    const aB = showSeriesInViewport('vp-1', 'B')
    await microtask()
    const aC = showSeriesInViewport('vp-1', 'C')
    await microtask()
    const [primo, secondo] = vp.sblocchi
    vp.sblocchi = [secondo, primo]
    vp.sblocca()
    await aC
    vp.sblocca()
    await aB
    assert.equal(vp.sblocchi.length, 0, 'nessuna riapplicazione')
    assert.equal(vp.mostrata, 'C/0')
  }
])

// Sul ripiego CPU, scorrere prima che arrivi la prima immagine lascia la promessa di `setStack`
// per sempre in attesa: l'apertura non finisce, niente `assignment-changed`, la passata non parte.
casi.push([
  'V13: ripiego CPU, scorrimento prima della prima immagine → l\'apertura si conclude',
  async () => {
    const { vp, assegnazioni } = await scena()
    vp.useCPURendering = true
    const aB = showSeriesInViewport('vp-1', 'B')
    await microtask()
    vp.scorri(3)
    vp.sblocca() // la prima immagine arriva tardi: Cornerstone CPU la ignora e non risolve
    const esito = await Promise.race([
      aB.then(() => 'conclusa'),
      new Promise<string>((r) => setTimeout(() => r('pendente'), 200))
    ])
    assert.equal(esito, 'conclusa')
    assert.equal(assegnazioni(), 1, 'assignment-changed emesso')
    assert.equal(vp.mostrata, 'B/3')
  }
])

casi.push([
  'V13: uno STACK_NEW_IMAGE di un\'altra pila non conclude l\'apertura',
  async () => {
    const { vp } = await scena()
    vp.useCPURendering = true
    const aB = showSeriesInViewport('vp-1', 'B')
    await microtask()
    vp.element.dispatchEvent(new CustomEvent(STACK_NEW_IMAGE, { detail: { imageId: 'A/3', imageIdIndex: 3 } }))
    const esito = await Promise.race([
      aB.then(() => 'conclusa'),
      new Promise<string>((r) => setTimeout(() => r('pendente'), 100))
    ])
    assert.equal(esito, 'pendente')
    vp.sblocca()
    await aB
  }
])

let falliti = 0
for (const [nome, fn] of casi) {
  try {
    await fn()
    console.log(`ok   ${nome}`)
  } catch (err) {
    falliti++
    console.log(`FALLITO ${nome}\n     ${(err as Error).message.split('\n')[0]}`)
  }
}
console.log(`\n${casi.length - falliti} casi passati${falliti ? `, ${falliti} FALLITI` : ''}`)
process.exit(falliti ? 1 : 0)
