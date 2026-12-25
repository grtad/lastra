// Innesta nella build l'invio del volume a blocchi (`src/renderer/src/viewer/invio-blocchi.ts`) in un solo file di
// Cornerstone, senza toccare `node_modules`. La build **fallisce** se la versione della libreria o l'impronta del file
// non sono quelle lette, o se il file modificato non è esattamente uno: un innesto perso riporterebbe in silenzio
// l'invio che fa cadere la scheda. A ogni aggiornamento di Cornerstone si rilegge il file, poi si cambiano i due valori
// (CS-AGGANCIO 65).
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'

export const VERSIONE_ATTESA = '5.19.6'
export const IMPRONTA_ATTESA = '47445d062ce45901e4a5c581ce35514a1376a597f9c578ef00aa6784797e7615'
/** Per suffisso: nel progetto `node_modules` è un collegamento, e il percorso vero ha un altro nome. */
export const FILE_LIBRERIA = '@cornerstonejs/core/dist/esm/RenderingEngine/vtkClasses/vtkStreamingOpenGLTexture.js'
const MODULO = 'lastra:invio-blocchi'

const INNESTI: Array<[string, string]> = [
  [
    `import macro from '@kitware/vtk.js/macros.js';`,
    `import macro from '@kitware/vtk.js/macros.js';
import { dichiaraAggancio, inviaABlocchi, rilasciaInvio } from '${MODULO}';
dichiaraAggancio();`
  ],
  [
    `    function updateTextureImagesUsingVoxelManager() {
        const volume = cache.getVolume(model.volumeId);`,
    `    function updateTextureImagesUsingVoxelManager() {
        const volume = cache.getVolume(model.volumeId);
        if (inviaABlocchi({ publicAPI, model, volume, cache, convertDataType, autoLoad })) {
            return true;
        }`
  ],
  [
    `        releaseInitFence();
        superReleaseGraphicsResources(`,
    `        releaseInitFence();
        rilasciaInvio(model);
        superReleaseGraphicsResources(`
  ],
  [
    `        releaseInitFence();
        superDelete();`,
    `        releaseInitFence();
        rilasciaInvio(model);
        superDelete();`
  ]
]

export function innesta(codice: string): string {
  let s = codice
  for (const [prima, dopo] of INNESTI) {
    if (s.split(prima).length !== 2) throw new Error(`invio a blocchi: testo atteso non trovato una volta sola: ${prima.trim().split('\n')[0]}`)
    s = s.replace(prima, () => dopo)
  }
  return s
}

export const improntaDi = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex')

/** Solleva se il file sul disco non è quello letto quando l'innesto è stato scritto. */
export function controllaLibreria(file: string, versione = VERSIONE_ATTESA, impronta = IMPRONTA_ATTESA): void {
  const pacchetto = path.join(file.slice(0, -FILE_LIBRERIA.length), '@cornerstonejs/core/package.json')
  const trovata = (JSON.parse(readFileSync(pacchetto, 'utf8')) as { version: string }).version
  if (trovata !== versione) throw new Error(`invio a blocchi: Cornerstone ${trovata}, atteso ${versione}: rileggere il file e aggiornare il plugin`)
  if (improntaDi(file) !== impronta) throw new Error('invio a blocchi: il file di Cornerstone è cambiato: rileggerlo e aggiornare il plugin')
}

export function pluginInvioBlocchi(radice: string): {
  name: string
  enforce: 'pre'
  buildStart: () => void
  resolveId: (id: string) => string | null
  transform: (codice: string, id: string) => { code: string; map: null } | null
  generateBundle: () => void
} {
  const modulo = realpathSync(path.join(radice, 'src/renderer/src/viewer/invio-blocchi.ts'))
  let innestati = 0
  return {
    name: 'lastra-invio-blocchi',
    enforce: 'pre',
    buildStart() {
      innestati = 0
    },
    resolveId: (id) => (id === MODULO ? modulo : null),
    transform(codice, id) {
      const file = id.split('?')[0].split(path.sep).join('/')
      if (!file.endsWith(FILE_LIBRERIA)) return null
      controllaLibreria(file)
      innestati++
      return { code: innesta(codice), map: null }
    },
    generateBundle() {
      if (innestati !== 1) throw new Error(`invio a blocchi: file di Cornerstone modificati ${innestati}, atteso 1`)
    }
  }
}
