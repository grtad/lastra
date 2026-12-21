/// <reference types="vite/client" />

declare module '*.svg?raw' {
  const content: string
  export default content
}

/** Versione di `package.json`, iniettata a build da `electron.vite.config.ts` (`define`). */
declare const __APP_VERSION__: string
