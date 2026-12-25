import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pluginInvioBlocchi } from './scripts/plugin-invio-blocchi'

// La versione che il marchio scrive in barra (D10) si legge da package.json: scritta a mano si dimentica.
const appVersion: string = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')).version

// Il promemoria dei tre mesi conta da qui (`ui/aggiornamenti-calcolo.ts`). Per un pacchetto di prova si imposta da fuori.
const dataCompilazione = process.env.LASTRA_DATA_COMPILAZIONE ?? new Date().toISOString().slice(0, 10)

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    base: './',
    define: { __APP_VERSION__: JSON.stringify(appVersion), __DATA_COMPILAZIONE__: JSON.stringify(dataCompilazione) },
    // dcmjs (via dicom-image-loader) usa events/url/buffer di Node
    // Il volume dell'MPR va alla scheda a blocchi (1.4.1): la build fallisce se Cornerstone non è quella attesa
    plugins: [pluginInvioBlocchi(__dirname), nodePolyfills({ include: ['events', 'url', 'buffer', 'stream', 'util'] })],
    optimizeDeps: {
      exclude: ['@cornerstonejs/dicom-image-loader'],
      include: ['dicom-parser']
    },
    worker: {
      format: 'es' as const
    },
    build: {
      chunkSizeWarningLimit: 10000
    }
  }
})
