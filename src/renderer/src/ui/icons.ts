import folderOpen from 'lucide-static/icons/folder-open.svg?raw'
import disc from 'lucide-static/icons/disc.svg?raw'
import contrast from 'lucide-static/icons/contrast.svg?raw'
import move from 'lucide-static/icons/move.svg?raw'
import zoomIn from 'lucide-static/icons/zoom-in.svg?raw'
import ruler from 'lucide-static/icons/ruler.svg?raw'
import draftingCompass from 'lucide-static/icons/drafting-compass.svg?raw'
import spline from 'lucide-static/icons/spline.svg?raw'
import locate from 'lucide-static/icons/locate.svg?raw'
import crosshair from 'lucide-static/icons/crosshair.svg?raw'
import square from 'lucide-static/icons/square.svg?raw'
import columns2 from 'lucide-static/icons/columns-2.svg?raw'
import grid2x2 from 'lucide-static/icons/grid-2x2.svg?raw'
import axis3d from 'lucide-static/icons/axis-3d.svg?raw'
import link from 'lucide-static/icons/link.svg?raw'
import alignVerticalJustifyCenter from 'lucide-static/icons/align-vertical-justify-center.svg?raw'
import rotateCcw from 'lucide-static/icons/rotate-ccw.svg?raw'
import trash2 from 'lucide-static/icons/trash-2.svg?raw'
import camera from 'lucide-static/icons/camera.svg?raw'
import folderX from 'lucide-static/icons/folder-x.svg?raw'
import x from 'lucide-static/icons/x.svg?raw'
import hardDriveUpload from 'lucide-static/icons/hard-drive-upload.svg?raw'
// Inverti: icona propria (non Lucide), una lastra metà positiva e metà negativa con un osso che
// attraversa le due metà. Il sun-moon di prima si confondeva con il selettore del tema (luna/sole).
import invertiLastra from './icone/inverti-lastra.svg?raw'
import scanLine from 'lucide-static/icons/scan-line.svg?raw'
import chevronsUpDown from 'lucide-static/icons/chevrons-up-down.svg?raw'
import rotateCcwSquare from 'lucide-static/icons/rotate-ccw-square.svg?raw'
import rotateCwSquare from 'lucide-static/icons/rotate-cw-square.svg?raw'
import flipHorizontal2 from 'lucide-static/icons/flip-horizontal-2.svg?raw'
import moon from 'lucide-static/icons/moon.svg?raw'
import sun from 'lucide-static/icons/sun.svg?raw'
import chevronDown from 'lucide-static/icons/chevron-down.svg?raw'
import ellipsis from 'lucide-static/icons/ellipsis.svg?raw'
import keyboard from 'lucide-static/icons/keyboard.svg?raw'
import chevronLeft from 'lucide-static/icons/chevron-left.svg?raw'
import chevronRight from 'lucide-static/icons/chevron-right.svg?raw'
import minus from 'lucide-static/icons/minus.svg?raw'
import plus from 'lucide-static/icons/plus.svg?raw'
import info from 'lucide-static/icons/info.svg?raw'
import triangleAlert from 'lucide-static/icons/triangle-alert.svg?raw'
import fileText from 'lucide-static/icons/file-text.svg?raw'
// Riquadro di drop della sidebar (le tre tracce del «download» di Lucide) e messaggio centrale del
// primo riquadro: copiati com'erano nel codice (`aria-hidden`, niente `xmlns`, `width` né `height`:
// la dimensione la dà il CSS di chi li ospita) e senza a capo finale, perché finiscono in
// `innerHTML` accanto al testo.
import trascinaCartella from './icone/trascina-cartella.svg?raw'
import statoVuoto from './icone/stato-vuoto.svg?raw'

export const icons = {
  folderOpen,
  disc,
  contrast,
  move,
  zoomIn,
  ruler,
  angle: draftingCompass,
  cobb: spline,
  probe: locate,
  crosshair,
  layout1: square,
  layout2: columns2,
  layout4: grid2x2,
  mpr: axis3d,
  sync: link,
  align: alignVerticalJustifyCenter,
  reset: rotateCcw,
  clear: trash2,
  camera,
  close: folderX,
  // 1.3.8: la crocetta che chiude un solo studio, sulla testata della card
  chiudiStudio: x,
  // 1.3.9: il pulsante «Esporta» sulla testata della card
  esporta: hardDriveUpload,
  invert: invertiLastra,
  reflines: scanLine,
  scroll: chevronsUpDown,
  rotateLeft: rotateCcwSquare,
  rotateRight: rotateCwSquare,
  flipH: flipHorizontal2,
  moon,
  sun,
  chevronDown,
  more: ellipsis,
  keyboard,
  chevronLeft,
  chevronRight,
  minus,
  plus,
  info,
  triangleAlert,
  referto: fileText,
  trascinaCartella,
  statoVuoto
} as const

export type IconKey = keyof typeof icons
