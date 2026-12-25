// L'MPR di una TC numerata dalla testa ai piedi (come su un disco reale), su `testdata-riordino/`.
// Tre passi, in coda a tutta la suite perché le righe d'esito di prima restino le stesse; partono e
// finiscono ad app vuota. I dati li rigenera `npm run make-testdata-chiusura`.
import { cache } from '@cornerstonejs/core'
import { closeAll, openPath } from '../app'
import { showSeriesInViewport } from '../viewer/display'
import { enterMpr, volumeIdFor } from '../viewer/mpr'
import { state } from '../viewer/state'
import type { SeriesInfo } from '../types'
import type { Contesto } from './contesto'
import { attendiBarra, esito, shot, sleep } from './util'

/**
 * Quante immagini della serie ha ricevuto il suo volume. Una rifiutata dalla memoria piena non arriva
 * mai: il volume resta a zero in quel tratto e i piani escono grigi, con «MPR attiva» in barra.
 */
const arrivate = (s: SeriesInfo): number =>
  cache.getVolume(volumeIdFor(s.seriesInstanceUID)) ? s.imageIds.filter((id) => cache.getImage(id) !== undefined).length : 0

/**
 * `MPR-RIORDINO`: la serie si apre e si entra subito in MPR, senza aspettare la lettura. All'ultima
 * geometria la serie si capovolge, e l'ingresso deve riuscire al **primo** tentativo.
 * `MPR-VOLUMI`: con una memoria in cui sta un volume solo, il volume della seconda serie deve
 * riempirsi per intero; i volumi delle altre serie non restano a occupare la memoria.
 * `MPR-TRATTO`: una serie con un tratto continuo e quattro immagini staccate si ricostruisce dal solo
 * tratto e lo dichiara in barra, nei tre riquadri e nel badge; una di strati sparsi si rifiuta dicendo
 * che mancano immagini.
 */
export async function scenarioMprRiordino(ctx: Contesto): Promise<void> {
  const tetto = cache.getMaxCacheSize()
  await closeAll()
  await sleep(300)
  await openPath(ctx.dir.replace(/testdata$/, 'testdata-riordino'))
  try {
    const [prima, seconda, tratto, sparsa] = [...state.seriesByUID.values()].sort((a, b) => (a.seriesNumber ?? 0) - (b.seriesNumber ?? 0))
    if (!prima || !seconda || !tratto || !sparsa) {
      console.log('MPR-RIORDINO: mancano le quattro serie di testdata-riordino/ (FALLITO)')
      return
    }
    const geometria = prima.geometry
    const ordinePrima = prima.imageIds.join()
    await showSeriesInViewport(state.activeViewportId, prima.seriesInstanceUID)
    await enterMpr(prima.seriesInstanceUID)
    const entrata = state.layout === 'mpr'
    const riordinata = prima.imageIds.join() !== ordinePrima
    await sleep(1500)
    const nelVolumeA = arrivate(prima)
    console.log(
      `MPR-RIORDINO: geometria ${geometria} → ${prima.geometry}, serie riordinata ${riordinata ? 'sì' : 'no'}, ` +
        `MPR al primo tentativo ${entrata ? 'sì' : 'NO'}, immagini nel volume ${nelVolumeA}/${prima.imageIds.length} ` +
        `(${esito(geometria === 'sample' && riordinata && entrata && nelVolumeA === prima.imageIds.length)})`
    )

    // Se la prima non è entrata al primo colpo si ritenta: questo passo misura un'altra cosa.
    if (!entrata) await enterMpr(prima.seriesInstanceUID)
    await sleep(500)
    const byteVolume = prima.imageIds.reduce((n, id) => n + (cache.getImage(id)?.sizeInBytes ?? 0), 0)
    cache.setMaxCacheSize(Math.round(byteVolume * 1.5))
    await enterMpr(seconda.seriesInstanceUID)
    if (state.mprSeriesUID !== seconda.seriesInstanceUID) await enterMpr(seconda.seriesInstanceUID)
    await sleep(1500)
    const nelVolumeB = arrivate(seconda)
    const liberato = cache.getVolume(volumeIdFor(prima.seriesInstanceUID)) === undefined
    console.log(
      `MPR-VOLUMI: memoria per un volume solo, seconda serie in MPR ${state.mprSeriesUID === seconda.seriesInstanceUID ? 'sì' : 'NO'}, ` +
        `immagini nel volume ${nelVolumeB}/${seconda.imageIds.length}, volume della prima liberato ${liberato ? 'sì' : 'NO'} ` +
        `(${esito(byteVolume > 0 && nelVolumeB === seconda.imageIds.length && liberato)})`
    )

    cache.setMaxCacheSize(tetto)
    const barra = (): string => document.getElementById('status-msg')?.textContent ?? ''
    await enterMpr(tratto.seriesInstanceUID)
    const entrato = state.mprSeriesUID === tratto.seriesInstanceUID
    const inBarra = (await attendiBarra((b) => b.includes('16 immagini su 20'))).includes('16 immagini su 20')
    await sleep(1500)
    // Le staccate hanno numero oltre 16 e nella pila vengono prima: si contano le immagini giuste, e un
    // volume spostato o con un'immagine in più non passa.
    const delVolume = cache.getVolume(volumeIdFor(tratto.seriesInstanceUID))?.imageIds ?? []
    const continue_ = new Set(tratto.instances.filter((i) => (i.instanceNumber ?? 99) <= 16).map((i) => i.imageId))
    const nelVolume = delVolume.every((id) => continue_.has(id)) ? delVolume.length : -1
    const inizio = tratto.mprTratto?.inizio
    const dichiarati = [...document.querySelectorAll('.cell .ov-tr > .warn-tag')].filter((el) => el.textContent?.includes('SOLO 16 IMMAGINI SU 20')).length
    const badge = document.querySelector(`.series-item[data-series-uid="${CSS.escape(tratto.seriesInstanceUID)}"] .badge-mpr`)
    const badgeAttenuato = badge?.classList.contains('badge-mpr-grezza') === true
    await shot('29-mpr-tratto')
    await enterMpr(sparsa.seriesInstanceUID)
    const rifiutata = state.mprSeriesUID !== sparsa.seriesInstanceUID
    const motivo = barra().includes('sul disco mancano immagini')
    console.log(
      `MPR-TRATTO: serie di ${tratto.imageIds.length} immagini, nel volume ${nelVolume}, in barra ${inBarra ? 'sì' : 'NO'}, ` +
        `dichiarato in ${dichiarati}/3 riquadri, badge attenuato ${badgeAttenuato ? 'sì' : 'NO'}; ` +
        `serie di strati sparsi rifiutata ${rifiutata ? 'sì' : 'NO'}, col motivo ${motivo ? 'sì' : 'NO'} ` +
        `(${esito(entrato && tratto.imageIds.length === 20 && nelVolume === 16 && inizio === 4 && inBarra && dichiarati === 3 && badgeAttenuato && rifiutata && motivo)})`
    )
  } finally {
    cache.setMaxCacheSize(tetto)
    await closeAll()
    await sleep(300)
  }
}
