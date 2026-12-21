import type { Api } from './index'

declare global {
  interface Window {
    // Include pathForDroppedFile(File): string e openDroppedPath(string): Promise<string>.
    api: Api
  }
}

export {}
