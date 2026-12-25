// Che cosa Lastra ricorda e quando parla di versioni nuove (1.4.1). Puro: niente DOM, rete o orologio (`test:versione`).

const GIORNO_MS = 86_400_000
/** Dalla compilazione al promemoria, e da un controllo riuscito al promemoria. */
export const GIORNI_PROMEMORIA = 90
/** Quanto dura «Più tardi». */
export const GIORNI_ZITTO_VERSIONE = 7
export const GIORNI_ZITTO_PROMEMORIA = 30

export interface Ricordi {
  /** Assente finché la domanda non ha avuto risposta. */
  consenso?: 'si' | 'no'
  /** Quando un controllo è riuscito l'ultima volta (ms). */
  ultimoControllo?: number
  /** «Più tardi» sull'avviso di una versione. */
  zittoVersione?: { versione: string; da: number }
  /** «Più tardi» sul promemoria (ms). */
  zittoPromemoria?: number
}

const istante = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** Ciò che è salvato, tolto quello che non si riconosce: un valore rovinato vale «mai chiesto». */
export function leggiRicordi(testo: string | null): Ricordi {
  let v: unknown
  try {
    v = JSON.parse(testo ?? '')
  } catch {
    return {}
  }
  if (typeof v !== 'object' || v === null) return {}
  const r = v as Record<string, unknown>
  const z = r.zittoVersione as { versione?: unknown; da?: unknown } | null | undefined
  const da = istante(z?.da)
  return {
    consenso: r.consenso === 'si' || r.consenso === 'no' ? r.consenso : undefined,
    ultimoControllo: istante(r.ultimoControllo),
    zittoVersione: typeof z?.versione === 'string' && da !== undefined ? { versione: z.versione, da } : undefined,
    zittoPromemoria: istante(r.zittoPromemoria)
  }
}

/** Vero se da `da` sono passati meno di `giorni`. Una data nel futuro (orologio spostato) non zittisce per sempre. */
function entro(da: number | undefined, giorni: number, adesso: number): boolean {
  return da !== undefined && Math.abs(adesso - da) < giorni * GIORNO_MS
}

/** Vero se «Più tardi» vale ancora per `versione`: una versione diversa si annuncia subito. */
export function versioneZittita(r: Ricordi, versione: string, adesso: number): boolean {
  return r.zittoVersione?.versione === versione && entro(r.zittoVersione.da, GIORNI_ZITTO_VERSIONE, adesso)
}

/**
 * Vero se questa copia ha più di 90 giorni e nessun controllo è riuscito negli ultimi 90. Con l'orologio indietro rispetto
 * alla compilazione tace. `compilata` è la data scritta nell'app (`AAAA-MM-GG`).
 */
export function promemoriaDovuto(r: Ricordi, compilata: string, adesso: number): boolean {
  const eta = adesso - Date.parse(compilata)
  if (!(eta >= GIORNI_PROMEMORIA * GIORNO_MS)) return false
  return !entro(r.ultimoControllo, GIORNI_PROMEMORIA, adesso) && !entro(r.zittoPromemoria, GIORNI_ZITTO_PROMEMORIA, adesso)
}
