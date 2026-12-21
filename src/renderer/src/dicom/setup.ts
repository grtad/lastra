import { Enums, init as coreInit, cache, imageLoadPoolManager, metaData } from '@cornerstonejs/core'
import { init as dicomImageLoaderInit } from '@cornerstonejs/dicom-image-loader'
import { init as toolsInit } from '@cornerstonejs/tools'
import { installaSessioneDati } from '../viewer/sessione-dati'
import { metadataProvider } from './metadata'

/**
 * Il tetto della memoria delle immagini di Cornerstone, che vale anche per il volume MPR (le sue immagini
 * stanno nella stessa cache). 1 GB fino alla 1.3.15: una TC da 2000 immagini 512×512 occupa 1 GB a 16 bit
 * e 2 GB a 32 bit, e il volume oltre il tetto usciva grigio in parte. **3 GB dalla 1.3.16** (pensati per un PC
 * Windows con 16 GB di RAM), valore **provvisorio**: lo fissa la prova su Windows con volumi
 * crescenti, perché sulle schede video integrate la texture del volume prende la stessa RAM e Direct3D
 * può limitare una texture sola prima della memoria libera. Un posto solo: `entraInMpr` lo rilegge da
 * `cache.getMaxCacheSize()`.
 */
export const MAX_CACHE_BYTES = 3 * 1024 * 1024 * 1024

// CS-AGGANCIO(12): limiti di serie dell'`imageLoadPoolManager` abbassati a 1 prefetch e 2 interazione — verifica: `requestPool/imageLoadPoolManager.js`, `requestPoolManager.js` `maxNumRequests`
// La classe `RequestPoolManager` nasce con cinque richieste di prefetch e sei interattive, ma
// l'istanza che il loader usa davvero (`imageLoadPoolManager.js`) le porta a 1000: di serie
// Cornerstone non pone di fatto alcun limite. Su un lettore ottico più letture contemporanee
// sono altrettanti punti del disco contesi dalla stessa testina, e l'immagine che l'utente sta
// scorrendo si mette in coda dietro di loro. È lo stesso fenomeno misurato sui worker dello
// scanner in una prova su lettore ottico: mediana per singola lettura da 4047 ms con 16 worker a
// 900 ms con 4, a parità di tempo totale. Con un solo prefetch in volo la passata diventa
// ordinata, e le due corsie interattive lasciano sempre libero il posto a chi scorre.
const PREFETCH_REQUESTS = 1
const INTERACTION_REQUESTS = 2

// CS-AGGANCIO(35): indicatore di fedeltà spento — verifica: `init.js` (`dangerouslyDisableFidelityIndicator` nei default), `RenderingEngine/helpers/fidelityIndicator/attachFidelityIndicator.js`
// Dalla 5.17.0 ogni StackViewport e VolumeViewport riceve un `div.fi-root` in alto a destra con
// un'etichetta rossa in inglese («Transient Low Fidelity» mentre la texture del volume si
// riempie, «Low Fidelity» con frame mancanti), un foglio di stile in `head` e ascoltatori che
// fermano mousedown/pointerdown/wheel sopra di sé. Lastra ha già i suoi
// segni: «Caricamento volume MPR in corso…» in barra e l'avviso delle immagini non caricate.
// Si perde l'unico segno persistente sull'immagine di un MPR con frame falliti: scelta voluta.
// Il flag ferma l'aggancio del div, non la raccolta di fedeltà per fotogramma.
const DISATTIVA_INDICATORE_FEDELTA = true

export async function initCornerstone(): Promise<void> {
  // `debug` è obbligatorio nel tipo `Cornerstone3DConfig` della 5.19.6 anche se tutti i suoi campi
  // sono facoltativi; `init` fonde la configurazione parziale con i default (`deepMerge`).
  await coreInit({ dangerouslyDisableFidelityIndicator: DISATTIVA_INDICATORE_FEDELTA, debug: {} })
  dicomImageLoaderInit({
    maxWebWorkers: Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1))
  })
  installaSessioneDati()
  await toolsInit()
  cache.setMaxCacheSize(MAX_CACHE_BYTES)
  imageLoadPoolManager.setMaxSimultaneousRequests(Enums.RequestType.Prefetch, PREFETCH_REQUESTS)
  imageLoadPoolManager.setMaxSimultaneousRequests(Enums.RequestType.Interaction, INTERACTION_REQUESTS)
  // Priorità alta: gli header della scansione sono la fonte di verità per geometria e calibrazione
  metaData.addProvider(metadataProvider, 10001)
}
