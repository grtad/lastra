// Autorun: la sola sequenza dei passi. Gli scenari stanno nei file
// `scenari-*.ts`, gli helper in `util.ts`, le cartelle di DVIEW_AUTORUN nel `Contesto`. Ogni
// snapshot è catturato dallo scenario che lo consuma, nel momento in cui lo era nel file unico.
// Nessun effetto all'importazione: `main.ts` chiama `runAutorun` all'evento `autorun:start`.
import { state } from '../viewer/state'
import { esito, shot } from './util'
import type { Contesto } from './contesto'
import { passoProgressivo } from './scenari-progressivo'
import { scenarioRotazione } from './rotazione'
import {
  scenarioMprIngresso,
  scenarioMprUscita,
  scenarioMipEFinestra,
  passoMprGrezza
} from './scenari-mpr'
import {
  scenarioPresetEMisure,
  scenarioConfronto,
  scenarioInversione,
  scenarioRepere,
  passoScreenshotArea
} from './scenari-screenshot'
import { scenarioMprRiordino } from './scenari-mpr-riordino'
import { scenarioReferto } from './scenari-referto'
import {
  scenarioApertura,
  scenarioCloseAll,
  scenarioMultistudio,
  scenarioRevocaMirata,
  scenarioApriCd,
  passoAperturaDaPercorso,
  passoDiscoCambiato,
  passoApriCdConStudi,
  passoDoppioClicSerie
} from './scenari-apertura'
import { scenarioAllineamento } from './scenari-allineamento'
import { scenarioTastiera } from './scenari-tastiera'
import {
  controlliNegativiChiusuraDati,
  filtraPassi,
  installaContatoriAltriProvider,
  passoAltriProvider,
  scenarioChiusuraDati
} from './scenari-chiusura-dati'
import { filtraPassiChiusuraStudio, scenarioChiusuraStudio, scenarioIsolato } from './scenari-chiusura-studio'
import { filtraPassiEsporta, scenarioEsporta } from './scenari-esporta'
import { scenarioVisualizzatore } from './scenari-visualizzatore'
import { scenarioLingua } from './scenari-lingua'
import { scenarioInformazioni } from './scenari-informazioni'
import { filtraPassiGpu, scenarioGpu } from './scenari-gpu'
import { filtraPassiVersione, scenarioVersione } from './scenari-versione'

interface ScenarioSolo {
  corrisponde: (solo: string) => boolean
  esegui: (ctx: Contesto, solo: string) => Promise<void>
}
/** `solo` è il nome esatto, oppure il nome seguito da una barra e da un argomento. */
const nomeOBarra = (nome: string) => (solo: string): boolean => solo === nome || solo.startsWith(`${nome}/`)
/**
 * I campi `solo=` di `DVIEW_AUTORUN` che eseguono un solo scenario, controllati in quest'ordine; se nessuno
 * corrisponde gira il giro completo. Servono mentre si scrive uno scenario: non sostituiscono il giro completo.
 * `solo=chiusura-studio[/<espressione>]`, `esporta[/<espressione>]`, `chiusura-dati[/<espressione>]`: i soli passi
 * il cui tag corrisponde all'espressione. `solo=mpr-riordino` e `solo=visualizzatore`: solo il nome esatto.
 * `solo=gpu[/<espressione>]`: i passi della scheda video (1.4.1).
 * `solo=versione[/<espressione>]`: i passi dell'avviso di versione nuova (1.4.1).
 * `solo=lingua` vuole `DVIEW_LINGUA=en` e non fa parte del giro completo.
 * `solo=chiusura-isolata/<NOME>[/<manopola>]`: una prova in processo isolato della chiusura di uno studio, solo con
 * la barra.
 */
const SCENARI_SOLO: ScenarioSolo[] = [
  {
    corrisponde: nomeOBarra('chiusura-studio'),
    esegui: async (ctx, solo) => {
      filtraPassiChiusuraStudio(solo.split('/')[1])
      await scenarioChiusuraStudio(ctx)
    }
  },
  {
    corrisponde: nomeOBarra('esporta'),
    esegui: async (ctx, solo) => {
      filtraPassiEsporta(solo.split('/')[1])
      await scenarioEsporta(ctx)
    }
  },
  {
    corrisponde: (solo) => solo === 'mpr-riordino',
    esegui: (ctx) => scenarioMprRiordino(ctx)
  },
  {
    corrisponde: (solo) => solo === 'visualizzatore',
    esegui: (ctx) => scenarioVisualizzatore(ctx)
  },
  {
    corrisponde: (solo) => solo === 'informazioni',
    esegui: (ctx) => scenarioInformazioni(ctx)
  },
  {
    corrisponde: nomeOBarra('gpu'),
    esegui: async (ctx, solo) => {
      filtraPassiGpu(solo.split('/')[1])
      await scenarioGpu(ctx)
    }
  },
  {
    corrisponde: nomeOBarra('versione'),
    esegui: async (ctx, solo) => {
      filtraPassiVersione(solo.split('/')[1])
      await scenarioVersione(ctx)
    }
  },
  {
    corrisponde: (solo) => solo === 'lingua',
    esegui: (ctx) => scenarioLingua(ctx)
  },
  {
    corrisponde: (solo) => solo.startsWith('chiusura-isolata/'),
    esegui: (ctx, solo) => scenarioIsolato(ctx, solo.slice('chiusura-isolata/'.length))
  },
  {
    corrisponde: nomeOBarra('chiusura-dati'),
    esegui: async (ctx, solo) => {
      filtraPassi(solo.split('/')[1])
      await scenarioChiusuraDati(ctx)
      await controlliNegativiChiusuraDati(ctx)
      passoAltriProvider()
    }
  }
]

/** Scenario di verifica end-to-end pilotato da DVIEW_AUTORUN (solo per i test). */
export async function runAutorun(dirSpec: string): Promise<void> {
  installaContatoriAltriProvider()
  // La misura reale della finestra: un giro su uno schermo con l'area utile più bassa ha la
  // finestra tagliata e lo si riconosce da qui. Comincia in minuscolo: non è un esito.
  console.log(
    `finestra dell'autorun: ${window.outerWidth}x${window.outerHeight}, contenuto ${window.innerWidth}x${window.innerHeight}, ` +
      `area utile dello schermo ${window.screen.availWidth}x${window.screen.availHeight}, scala ${window.devicePixelRatio}`
  )
  // Controllo **negativo** del bridge: un File sintetico attraversa il bridge in
  // sandbox e torna '' senza sollevare. Non dimostra che un file trascinato dal sistema porti
  // il percorso vero: quello è la prova manuale.
  try {
    const p = window.api.pathForDroppedFile(new File([], 'x'))
    console.log(`PRELOAD-FILE (controllo negativo del bridge): new File([], 'x') → ${JSON.stringify(p)} (${esito(p === '')})`)
  } catch (err) {
    console.log(`PRELOAD-FILE: ${String(err)} (FALLITO)`)
  }

  // La terza cartella è facoltativa: senza, lo scenario è identico a quello di prima.
  // Un campo `solo=chiusura-dati` in coda a DVIEW_AUTORUN esegue soltanto i passi della chiusura dei dati:
  // serve mentre li si scrive, non sostituisce il giro completo.
  const campi = dirSpec.split(';')
  const solo = campi.find((c) => c.startsWith('solo='))?.slice(5)
  const [dir, dir2, dirBig] = campi.filter((c) => !c.startsWith('solo='))
  const ctx: Contesto = { dir, dir2, dirBig }
  // I campi `solo=` che eseguono un solo scenario: vedi `SCENARI_SOLO`.
  const scenarioSolo = solo === undefined ? undefined : SCENARI_SOLO.find((s) => s.corrisponde(solo))
  if (solo !== undefined && scenarioSolo) {
    try {
      await scenarioSolo.esegui(ctx, solo)
    } catch (err) {
      console.error('AUTORUN ERROR:', err)
    } finally {
      window.api.autorunDone()
    }
    return
  }
  try {
    // Ad app vuota il tasto sinistro non deve avere alcuno strumento
    console.log(
      `TOOL-INIZIALE: ${state.activeTool === null ? 'nessuno (OK)' : `atteso nessuno, trovato ${state.activeTool}`}`
    )
    await scenarioApertura(ctx)

    // 02-03 — preset osso e misure
    await scenarioPresetEMisure()

    // 04 — MPR: ingresso controllato, crosshair, presa dal centro, piano singolo
    await scenarioMprIngresso()

    // Uscita dall'MPR dal pulsante di layout, a piano singolo
    await scenarioMprUscita()

    // 05 — confronto 1×2 sincronizzato
    await scenarioConfronto()

    // 21 — tastiera: tasti sintetici sul confronto 1×2 appena fatto; lascia la
    // scena com'era, perché gli screenshot seguenti restino identici.
    await scenarioTastiera()

    // 06 — inversione finestra sulla radiografia
    await scenarioInversione()

    // 19 — rotazione a 90° e specchio negli stack; riporta la scena a 1×1
    await scenarioRotazione()

    // 07 — repere di livello: assiale + localizer sagittale (stesso FoR)
    await scenarioRepere()

    // 08 — MIP a slab sui tre piani MPR insieme, poi il reset che deve toglierlo davvero
    await scenarioMipEFinestra()

    // 09 — chiusura studio: stato vuoto e revoca dell'accesso ai file (403)
    await scenarioCloseAll()

    // 10 — multi-studio: riapertura di entrambe le cartelle + verifica dedup
    await scenarioMultistudio(ctx)

    // 20 — allineamento manuale fra studi: «Allinea qui» sul confronto 1×2
    // appena aperto; lascia la scena com'era.
    await scenarioAllineamento()

    // 21 — referti PDF incapsulati: dall'indice alla finestra e alla sua
    // chiusura. Sta dopo `scenarioMultistudio` (servono entrambe le cartelle, la prima col PDF nel
    // DICOMDIR, la seconda con PDF e CDA da header) e **prima** di `passoMprGrezza`; con «Chiudi» in
    // fondo (il 403 e la chiusura della finestra) lo scenario riapre le cartelle e rimette il 1×2.
    // Va dopo ALLINEAMENTO, che pure sta qui e riporta la scena a com'era.
    await scenarioReferto(ctx)

    // 10a — MPR grezza: `testdata2/` ha una serie da 10 slice a 4 mm su pixel da
    // 0.5 mm (8:1), che la politica precedente rifiutava. Deve avere il badge attenuato,
    // entrare in MPR, dichiararlo nella barra di stato e nei tre riquadri, e uscire pulita.
    await passoMprGrezza()

    // 10b — revoca mirata: revocare la radice
    // di UNA cartella non deve toccare l'altra ancora aperta nello stesso studio multi-studio.
    // Prima della correzione questo passo usava `closeAll()`, che nel main fa
    // `allowedRoots.clear()` e avrebbe portato a 403 anche `dir2`.
    await scenarioRevocaMirata(ctx)

    // 11 — "Apri CD": rilevamento automatico via DVIEW_MEDIA_ROOTS (impostata dal chiamante)
    // + fallback senza header (CD non conforme, cartella testdata-headerless).
    await scenarioApriCd()

    // 11b — "Apri CD" con studi aperti (la scelta fra chiudere e aggiungere) e premuto due volte.
    await passoApriCdConStudi(dir2)

    // 16 — screenshot dell'intera area di visualizzazione
    await passoScreenshotArea(dir, dir2)

    // Apertura da percorso, scenario isolato: chiude gli studi prima di provare gli ingressi nuovi.
    await passoAperturaDaPercorso(dir, dir2)

    // 18 — cambio di disco nello stesso lettore senza "Chiudi".
    await passoDiscoCambiato()

    // Doppio clic su una serie della sidebar: vista normale, mai MPR. Parte e finisce
    // ad app vuota, prima del progressivo che comincia con «Chiudi».
    await passoDoppioClicSerie(dir2)

    // «Chiudi» chiude davvero: memorie vuote, niente che rientra, volumi, coda, dieci
    // cicli. Parte e finisce ad app vuota, come il passo di sopra.
    await scenarioChiusuraDati(ctx)

    // «Chiudi un solo studio»: parte e finisce ad app vuota, dopo la
    // chiusura dei dati e prima del progressivo.
    await scenarioChiusuraStudio(ctx)

    // 12 — caricamento progressivo su uno studio grande. Va in coda e non in testa perché lo
    // scenario di sopra comincia verificando che ad app vuota nessuno strumento sia attivo:
    // anteporgli un'apertura lo renderebbe cieco proprio su quel controllo.
    if (dirBig) {
      await passoProgressivo(dirBig)
    } else {
      console.log('PROGRESSIVO: saltato (nessuna terza cartella in DVIEW_AUTORUN)')
    }
    // In coda a tutto: i controlli negativi della chiusura dei dati (un rimedio spento per volta) e le
    // quattro memorie con stato di Cornerstone che «Chiudi» non svuota
    await controlliNegativiChiusuraDati(ctx)
    passoAltriProvider()
    // L'esportazione di uno studio: **in coda a tutto**, perché le righe d'esito di prima
    // restino le stesse e nello stesso ordine; parte e finisce ad app vuota.
    await scenarioEsporta(ctx)
    // Da una TC reale: l'MPR di una serie numerata dalla testa ai piedi, e quello di più serie di
    // seguito: in coda anche all'esportazione, per la stessa ragione.
    await scenarioMprRiordino(ctx)
    // I passi nuovi del visualizzatore che non stanno in uno scenario esistente: in coda a
    // tutto, per la stessa ragione.
    await scenarioVisualizzatore(ctx)
    // Informazioni, segnalazioni e primo avvio: in coda a tutto, ad app vuota.
    await scenarioInformazioni(ctx)
    // Versioni nuove (1.4.1).
    await scenarioVersione(ctx)
    // La scheda video (1.4.1): in coda a tutto, parte e finisce ad app vuota.
    await scenarioGpu(ctx)
  } catch (err) {
    console.error('AUTORUN ERROR:', err)
    await shot('99-errore')
  } finally {
    window.api.autorunDone()
  }
}
