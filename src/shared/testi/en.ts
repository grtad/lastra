// I testi in inglese, con le stesse chiavi e gli stessi segnaposti di `it.ts`. Ortografia britannica e
// termini di un glossario fisso.
// Dove l'italiano mette un numero davanti a un nome invariabile («1 file») o non concorda («1 studi»), e la
// voce non è un plurale, l'inglese usa una forma che regge con ogni numero («files: 1»).
// In fondo al file il vincolo di tipo: una voce che non corrisponde all'italiano è un errore di `typecheck`.

import type { it } from './it'

export const en = {
  // ── Processo principale: dialoghi nativi ─────────────────────────────────────────────────────
  'dialogo.annulla': 'Cancel',
  'dialogo.discoTrovato.titolo': 'Disc found',
  'dialogo.discoTrovato.messaggio': 'Disc "{etichetta}" found. There are studies already open: what would you like to do?',
  'dialogo.discoTrovato.dettaglio':
    'If this disc belongs to another patient, close the open studies. "Add for comparison" also keeps the studies from the previous disc open.',
  'dialogo.discoTrovato.chiudiEApri': 'Close studies and open disc',
  'dialogo.discoTrovato.aggiungi': 'Add for comparison',
  'dialogo.apriCartella.titolo': 'Open DICOM folder or disc',
  'dialogo.piuDischi.titolo': 'Several discs found',
  'dialogo.piuDischi.messaggio': 'Several discs with DICOM images were found. Which one do you want to open?',
  'dialogo.salvaScreenshot.titolo': 'Save screenshot',
  'dialogo.salvaScreenshot.filtroPng': 'PNG image',
  'esporta.dialogo.titolo': 'Choose the folder to export the study to',

  // ── Processo principale: errori che la barra di stato mostra ─────────────────────────────────
  'errore.trascinatoNonValido': 'The dropped item is not valid',
  'errore.cartellaNonAutorizzata': 'Folder not authorised',
  'errore.idScansioneNonValido': 'Invalid disc reading identifier',
  'errore.cartellaIlleggibile': 'folder unreadable ({codice})',
  'errore.catturaNonValida': 'invalid capture rectangle',
  'errore.catturaFuoriFinestra': 'capture rectangle outside the window',
  'errore.catturaVuota': 'empty capture',
  'errore.esportazioneInCorso': 'Export in progress: wait for it to finish or cancel it',

  // ── Referto PDF ──────────────────────────────────────────────────────────────────────────────
  'referto.titoloFinestra': 'Report · Lastra',
  'referto.motivo.richiestaNonValida': 'invalid request',
  'referto.motivo.chiaveSconosciuta': 'unknown key',
  'referto.motivo.fuoriRadice': 'outside the open folder',
  'referto.motivo.radiceRevocata': 'access to the folder revoked',
  'referto.motivo.studioChiuso': 'study closed',

  // ── Barra di stato ───────────────────────────────────────────────────────────────────────────
  'stato.ricercaDiscoTentativo': 'Looking for a DICOM disc… (attempt {tentativo})',

  'stato.avvio': 'Starting…',
  'stato.schermoIntero': 'Full screen: press F11 or Esc to exit',
  'stato.schermoInteroDisattivato': 'Full screen off',
  // La formula della destinazione d'uso, uguale a README e sito
  'stato.avvertenzaAvvio': 'Not a medical device. Not for diagnostic use: viewing and consultation only.',
  'stato.avvioNonRiuscito': 'Startup failed: {messaggio}',
  'stato.unaCartellaAllaVolta': 'Drop one folder at a time',

  // ── Azioni lanciate da un gesto: in barra di stato «<azione>: <errore>» se falliscono ───────
  // L'etichetta si legge solo quando l'azione fallisce: in inglese lo dice da sé
  'azione.aperturaCartella': 'Could not open the folder',
  'azione.aperturaReferto': 'Could not open the report',

  // ── Barra degli strumenti, tema, barra di stato (index.html) ─────────────────────────────────
  'barra.strumenti': 'Tools',
  'tema.gruppo': 'Theme',
  'tema.scuro': 'Dark theme',
  'tema.chiaro': 'Light theme',
  'barra.seriePrecedente': 'Previous series',
  'barra.serieSuccessiva': 'Next series',
  'barra.serie': 'Series',
  'barra.nessunaCartella': 'no folder',
  'zoom.riduci': 'Zoom out',
  'zoom.aumenta': 'Zoom in',
  'zoom.valore': 'Zoom of the active viewport',
  'mip.sottile': 'Thin',
  'mip.sottile.titolo': 'Thin plane: removes the maximum intensity projection from the three planes',
  'mip.spessore5': 'Maximum intensity projection, 5 mm slab, on all three planes',
  'mip.spessore10': 'Maximum intensity projection, 10 mm slab, on all three planes',
  'mip.spessore20': 'Maximum intensity projection, 20 mm slab, on all three planes',
  'mip.spessore50': 'Maximum intensity projection, 50 mm slab, on all three planes',

  // ── Colonna degli studi ──────────────────────────────────────────────────────────────────────
  'sidebar.studi': 'Studies',
  'sidebar.nota':
    "<b>Click</b> to show the series<br /><b>MPR</b> in the toolbar: reconstruction<br /><b>Drag</b> onto a viewport to place it there<br /><span class=\"badge-mpr badge-mpr-stima\">MPR?</span> estimate from the CD index, checked when MPR opens",
  'sidebar.vuoto':
    '<strong>No study open</strong><span>Insert the disc and press <b>Open CD</b>, or press <b>Open</b> to choose a folder.</span>',
  'sidebar.vuoto.trascina': 'Or drag the CD folder here',
  'sidebar.rilascia': 'Drop to open the folder',
  'sidebar.immagini': '{n} img',
  'sidebar.idPaziente': 'ID {id}',
  'sidebar.letturaInCorso': 'Reading the disc, more series to come',
  'sidebar.badge.stima':
    'Probably a volumetric series, to be confirmed: the MPR button in the toolbar reads the series, then reconstructs it{dettaglio}',
  'sidebar.badge.grezza': 'Series that can be reconstructed at low resolution: press MPR in the toolbar for the three planes{dettaglio}',
  'sidebar.badge.tratto': 'Series that can be reconstructed in part: press MPR in the toolbar for the three planes{dettaglio}',
  'sidebar.badge.volumetrica': 'Volumetric series: press MPR in the toolbar for the three planes{dettaglio}',
  'sidebar.chiudiStudio.titolo': 'Close this study',
  'sidebar.chiudiStudio.attendi': 'Wait until reading has finished, or use Close',
  'sidebar.chiudiStudio.ambiguo': 'This study cannot be closed on its own: use Close',
  'sidebar.chiudiStudio.etichetta': 'Confirm closing the study',
  'sidebar.chiudiStudio.domanda': 'The measurements will be lost. Close the study?',
  'sidebar.chiudiStudio.testo': 'The measurements in this study are removed, those in the other studies stay. This cannot be undone.',
  'sidebar.chiudiStudio.testoUltimo':
    'This is the only open study: everything closes, as with Close, and its measurements are removed. This cannot be undone.',
  'sidebar.chiudiStudio.conferma': 'Close study',
  'referto.chip': 'Report',
  'referto.chipData': 'Report · {data}',
  'referto.chipTitolo': 'PDF report: {titolo}',
  'referto.chipPdf': 'PDF report',
  'referto.aperto': 'Report opened in a separate window',
  'referto.nonAperto': 'The report did not open: {motivo}',
  'referto.motivo.errore': 'error {codice}',

  // ── Età alla data dello studio (riga della nascita) ──────────────────────────────────────────
  'eta.anni': { one: '{n} year', other: '{n} years' },
  'eta.mesi': { one: '{n} month', other: '{n} months' },
  'eta.giorni': { one: '{n} day', other: '{n} days' },

  // ── Barra degli strumenti ────────────────────────────────────────────────────────────────────
  'strumento.scorri': 'Scroll through images — drag with the left button (or use the wheel)',
  'strumento.finestra': 'Window (W/L) — drag with the left button',
  'strumento.sposta': 'Pan',
  'strumento.zoom': 'Zoom',
  'strumento.distanza': 'Measure length (mm)',
  'strumento.angolo': 'Measure angle',
  'strumento.cobb': 'Cobb angle (two lines)',
  'strumento.cobb.etichetta': 'Cobb',
  'strumento.valorePixel': 'Pixel value / HU',
  'comando.apri': 'Open',
  'comando.apri.titolo': 'Open a DICOM folder or disc (added to the studies already open)',
  'comando.apriCd': 'Open CD',
  'comando.apriCd.titolo': 'Find the inserted CD and open its DICOM images automatically',
  'comando.chiudi': 'Close',
  'comando.chiudi.titolo': 'Close all studies and free the memory (measurements are lost)',
  'comando.sincronizza': 'Sync viewports',
  'comando.sincronizza.titolo': 'Sync scrolling and zoom across the viewports',
  'comando.allinea': 'Align here',
  'comando.allinea.titolo':
    'Align here: the image in each viewport becomes the starting point and they scroll together from there, even with different slice spacing — press again to turn it off',
  'comando.repere': 'Reference lines',
  'comando.repere.titolo': 'Reference lines: show the level of the active viewport on the others',
  'comando.crosshair': 'MPR crosshair',
  'comando.crosshair.titolo': 'MPR crosshair: show the planes and drag them (MPR only)',
  'comando.inverti': 'Invert greyscale',
  'comando.inverti.titolo': 'Invert the greyscale (radiographs)',
  'comando.ruotaSinistra': 'Rotate left',
  'comando.ruotaSinistra.titolo': 'Rotate 90° left',
  'comando.ruotaDestra': 'Rotate right',
  'comando.ruotaDestra.titolo': 'Rotate 90° right',
  'comando.specchia': 'Flip horizontally',
  'comando.reimposta': 'Reset view and window',
  'comando.eliminaMisure': 'Delete all measurements',
  'comando.eliminaMisure.titolo': 'Delete all measurements — Del deletes only the selected one',
  'comando.screenshot': 'Save screenshot of the viewing area',
  'comando.screenshot.titolo': 'Save a screenshot of the viewing area (all viewports)',
  'comando.scorciatoie': 'Keyboard shortcuts',
  'comando.altro': 'More',
  'comando.altro.titolo':
    'More commands: sync, align, reference lines, crosshair, invert, rotate, reset, delete measurements, screenshot, keyboard shortcuts',
  // L'italiano dice «addome», che fra i preset non c'è: qui i nomi sono quelli del menu
  'preset.titolo': 'Window presets (CT): brain, bone, soft tissue, lung',
  'preset.etichetta': 'Preset',
  'preset.valore': 'Window',
  'preset.scegli': 'Window…',
  'layout.uno': 'One viewport',
  'layout.due': 'Two viewports side by side',
  'layout.griglia': '2×2 grid',
  'layout.mpr': 'Multiplanar reconstruction (MPR) of the active series — press again to return to the viewports',
  'conferma.etichetta': 'Confirmation',
  'conferma.misure': { one: '{n} measurement', other: '{n} measurements' },
  'conferma.domanda': 'Delete {quante}?',
  'conferma.testo': 'The measurements in all viewports are removed. This cannot be undone.',
  'conferma.elimina': 'Delete {quante}',
  'stato.selezionaSerie': 'Select a series first',
  'azione.ricostruzioneMpr': 'MPR reconstruction failed',
  'azione.aperturaCd': 'Could not open the CD',
  'azione.chiusuraStudi': 'Could not close the studies',
  'azione.chiusuraStudio': 'Could not close the study',
  'azione.salvataggioScreenshot': 'Could not save the screenshot',

  // ── Scorciatoie da tastiera (tabella e popover) ──────────────────────────────────────────────
  'tasti.gruppo.scorrimento': 'Scrolling',
  'tasti.gruppo.strumenti': 'Tools',
  'tasti.gruppo.vista': 'View',
  'tasti.gruppo.confronto': 'Comparison and layout',
  'tasti.gruppo.file': 'File',
  'tasti.gruppo.altro': 'Other',
  'tasti.immagineSuccessiva': 'Next image',
  'tasti.immaginePrecedente': 'Previous image',
  'tasti.dieciAvanti': 'Ten images forward',
  'tasti.dieciIndietro': 'Ten images back',
  'tasti.primaImmagine': 'First image (stack)',
  'tasti.ultimaImmagine': 'Last image (stack)',
  'tasti.scorri': 'Scroll',
  'tasti.finestra': 'Window (W/L)',
  'tasti.distanza': 'Length',
  'tasti.angolo': 'Angle',
  'tasti.cobb': 'Cobb angle',
  'tasti.dueRiquadri': 'Two viewports',
  'tasti.mpr': 'MPR (enter / exit)',
  'tasti.apriCartella': 'Open folder',
  'tasti.eliminaSelezionata': 'Delete selected measurement',
  'tasti.nota':
    'A command that is hidden or disabled at the time (the layouts in MPR, for example) does not respond. While the "More" menu is open, letter keys do nothing.',
  // Come si scrive un tasto con nome (gli altri sono simboli o lettere e restano nel codice)
  'tasto.inizio': 'Home',
  'tasto.fine': 'End',
  'tasto.canc': 'Del',
  'tasto.pagGiu': 'PgDn',
  'tasto.pagSu': 'PgUp',

  // ── Stato vuoto del riquadro ─────────────────────────────────────────────────────────────────
  'vuoto.titolo': 'No study open',
  'vuoto.testo': 'Insert the CD and press <b>Open CD</b>, or drag the image folder onto the column on the left.',
  'vuoto.lettura.titolo': 'Reading the CD',
  'vuoto.lettura.testo': 'Series appear in the column on the left as they are read: you can already click one to open it.',

  // ── Barra di stato: suggerimento, avanzamento, cartelle, tema ────────────────────────────────
  'suggerimento.mpr':
    'Drag the crosshair lines to move the planes, rotate them by the handles · double-click a plane to show it on its own',
  'progresso.letturaSerie': 'reading "{descrizione}"',
  'progresso.illeggibili': { one: '{n} unreadable', other: '{n} unreadable' },
  'progresso.ricercaFile': 'looking for files…',
  'progresso.file': '{fatti}/{totale} files',
  'progresso.serie': '{n} series',
  'progresso.immagini': { one: '{n} image', other: '{n} images' },
  'barra.cartelleAperte': 'Open folders: {cartelle}',
  'tema.passaChiaro': 'Switch to light theme',
  'tema.passaScuro': 'Switch to dark theme',
  'eta.menoDi10s': 'under 10 s left',
  'eta.circaSecondi': 'about {s} s left',
  'eta.circaMinuti': 'about {min} min left',
  'azione.aperturaSerie': 'Could not open the series',

  // ── Sovrimpressioni dei riquadri ─────────────────────────────────────────────────────────────
  'overlay.finestra': 'W {w}  L {l}',
  'overlay.mip': 'MIP {mm} mm',
  'overlay.bassaRisoluzione': 'LOW RESOLUTION (thick slices)',
  'overlay.tratto': 'ONLY {n} OF {totale} IMAGES',
  'overlay.immagine': 'IM {i}/{n}',
  'overlay.allineato': 'ALIGNED',
  'overlay.posizione': 'SL {mm} mm',
  'riquadro.trascinaQui': 'Drag a series here',
  'azione.ripristinoSerie': 'Could not restore the series',

  // ── Ricostruzione multiplanare ───────────────────────────────────────────────────────────────
  'mpr.etichetta.assiale': 'AXIAL',
  'mpr.etichetta.sagittale': 'SAGITTAL',
  'mpr.etichetta.coronale': 'CORONAL',
  'mpr.piano.assiale': 'axial',
  'mpr.piano.sagittale': 'sagittal',
  'mpr.piano.coronale': 'coronal',
  'mpr.avviso.bassaRisoluzione': 'low resolution ({nota})',
  'mpr.avviso.tratto': 'continuous stretch only, {n} of {totale} images: the others are separate and left out',
  'mpr.avviso.stratoSpesso': 'slices thick compared with the pixel size',
  'mpr.avviso.fileNonLetti': 'some files on this disc could not be read: the reconstruction may be incomplete',
  // Gli avvisi si uniscono con «; » nel codice
  'mpr.attivaConAvvisi': 'MPR active on "{serie}": {avvisi}',
  'mpr.attiva': 'MPR active on "{serie}"',
  'mpr.serieInCaricamento': 'Series still loading: MPR will be available once reading has finished',
  'mpr.nonRicostruibile': 'This series cannot be reconstructed in MPR: {motivo}',
  'mpr.geometriaNonRegolare': 'irregular geometry',
  'mpr.letturaSerie': 'Reading "{serie}" ({n} images) for the reconstruction…',
  'mpr.annullata': 'Reconstruction cancelled: reading of the series was interrupted',
  'mpr.geometriaIncompleta': 'Reconstruction not possible: the geometry of "{serie}" was not read in full',
  'mpr.caricamentoVolume': 'Loading the MPR volume…',
  'mpr.nonRiuscita': 'MPR reconstruction failed: {messaggio}',
  'mpr.immagineIllegibile': 'an image could not be read',
  'mpr.troppoGrande': 'Series too large for MPR: the volume needs {volume}, the memory for images is {tetto}',
  'mpr.troppeImmagini': 'Too many images for MPR: {n}, the maximum is {massimo} ({sistema} graphics limit)',
  'mpr.immaginiTroppoGrandi': 'Images too large for MPR: {colonne} × {righe}, the maximum is {massimo} ({sistema} graphics limit)',
  'mpr.incompleta': {
    one: 'MPR incomplete: {n} of {totale} images is missing',
    other: 'MPR incomplete: {n} of {totale} images are missing'
  },
  'mpr.interrotta': 'MPR stopped: the graphics card is not responding. The images can still be viewed',
  'scheda.riavviata': 'The graphics card restarted: images restored',
  'scheda.riavviataMpr': 'The graphics card restarted: images restored, MPR closed',
  'scheda.riavviataInParte': 'The graphics card restarted, but not all images came back: reopen the series from the list',
  'scheda.riavviataAncora': 'The graphics card restarted again: it is best to close and reopen Lastra',
  'scheda.continua': 'The graphics card keeps restarting: close and reopen Lastra',
  'scheda.nonRisponde': 'The graphics card is not responding: close and reopen Lastra',
  'mpr.memoriaPiena': 'Image memory full: the MPR may be incomplete',
  'mpr.volumeInCaricamento': 'MPR volume still loading: try again in a moment',
  'mpr.mip': '{mm} mm MIP on all three planes',
  'mpr.pianoSottile': 'Thin planes restored',
  'mpr.reimpostata': 'View, window and MIP reset on all three planes',
  'mpr.pianoInPrimoPiano': 'Showing only the {piano} plane (double-click to return to the three planes)',
  'mpr.trePiani': 'Three planes',
  'mpr.pianoSingoloErrore': 'Single plane: {messaggio}',

  // ── Allineamento («Allinea qui») ─────────────────────────────────────────────────────────────
  'allinea.tolto': 'Alignment removed',
  'allinea.tolto.serieRiaperta': 'Alignment removed: series reopened',
  'allinea.tolto.serieCambiata': 'Alignment removed: series changed',
  'allinea.tolto.layout': 'Alignment removed: layout changed',
  'allinea.tolto.riordinata': 'Alignment removed: series reordered',
  'allinea.tolto.nuoveImmagini': 'Alignment removed: series changed (new images)',
  'allinea.nonInMpr': '"Align here" is not available in MPR',
  'allinea.dueRiquadri': 'Two viewports are needed, each with a series',
  'allinea.senzaImmagine': 'One viewport is not showing an image yet: try again in a moment',
  'allinea.attendi': 'Wait for the image to load, then align',
  'allinea.fatto': 'Viewports aligned on the current image ({modo})',
  'allinea.aggiornato': 'Alignment updated with the full geometry ({modo})',
  // Il modo, dentro le due frasi sopra; i passi e i motivi si uniscono con «, » nel codice
  'allinea.elenco': '{primi} and {ultimo}',
  'allinea.perPosizione': 'by position: slice spacing {passi} mm',
  'allinea.perIndice': 'by image number: {motivi}',
  'allinea.misto': 'by position where the geometry allows, otherwise by image number: {motivi}',
  'allinea.motivo.orientamenti': 'different orientations',
  'allinea.motivo.geometria': 'incomplete geometry',

  // ── Visore: misure, letture, memoria, sincronizzazione, repere, screenshot ───────────────────
  'annotazioni.eliminate': { one: '{n} measurement deleted', other: '{n} measurements deleted' },
  'annotazioni.tutteEliminate': 'All measurements have been deleted',
  'misure.nonCalibrate': 'Series without PixelSpacing: measurements on "{serie}" are not calibrated',
  'misure.calibrazioneDetettore': 'Calibrated at the detector (ImagerPixelSpacing): measurements may include geometric magnification',
  'lettura.discoCambiato': 'The disc in the drive has changed: press Close and open the new disc',
  'lettura.errore403': 'access to the file revoked',
  'lettura.errore404': 'file not found on the disc',
  'lettura.errore422': 'file not recognised as DICOM',
  'lettura.errore500': 'disc read error (damaged or ejected?)',
  'lettura.nonRiuscita': 'reading failed',
  'lettura.immaginiNonCaricate': 'Images of "{serie}" not loaded: {motivo}',
  'passata.nonLetteDisco': {
    one: 'Series "{serie}" read: {n} image out of {totale} could not be read (damaged disc?)',
    other: 'Series "{serie}" read: {n} images out of {totale} could not be read (damaged disc?)'
  },
  'passata.nonDecodificate': {
    one: 'Series "{serie}" read: {n} image out of {totale} could not be decoded',
    other: 'Series "{serie}" read: {n} images out of {totale} could not be decoded'
  },
  'passata.nonLette': {
    one: 'Series "{serie}" read: {n} image out of {totale} could not be read',
    other: 'Series "{serie}" read: {n} images out of {totale} could not be read'
  },
  'memoria.piena': 'Memory full: "{serie}" is no longer entirely in memory, scrolling will read from the disc again',
  'orientamento.nessunaImmagine': 'No image to rotate in the active viewport',
  'preset.encefalo': 'Brain',
  'preset.subdurale': 'Subdural',
  'preset.osso': 'Bone',
  'preset.tessutiMolli': 'Soft tissue',
  'preset.polmone': 'Lung',
  'preset.angio': 'Angio',
  'preset.defaultDicom': 'DICOM default',
  'screenshot.nessunaImmagine': 'No image to save',
  'screenshot.areaNonVisibile': 'Viewing area not visible: screenshot not taken',
  'screenshot.salvato': 'Screenshot saved: {percorso}',
  'screenshot.annullato': 'Saving cancelled',
  // parti del nome proposto per il file: uguali nelle due lingue
  'screenshot.nome.confronto': 'confronto',
  'screenshot.nome.paziente': 'paziente',
  'screenshot.nome.immagine': 'immagine',
  'sync.attiva': 'Scrolling and zoom synced across the viewports',
  'sync.disattivata': 'Sync off',
  'repere.forDiversi': 'Series with different frames of reference: the reference lines are not comparable',
  'repere.attive': 'Reference lines on: the line shows the level of the active viewport',
  'repere.disattivate': 'Reference lines off',
  'crosshair.attivi': 'Crosshair on: drag a line to move or rotate the planes',
  'crosshair.nascosti': 'Crosshair hidden',

  // ── Scansione: esito in barra di stato ───────────────────────────────────────────────────────
  // «Scansione» qui è la lettura del disco: in inglese «reading», perché «scan» è l'esame del paziente.
  // Le note che seguono l'esito si uniscono con « — » nel codice.
  'scansione.nonAvviata': 'Reading not started: {messaggio}',
  'scansione.interrotta': 'Reading interrupted by an error: {errore}. The index is incomplete',
  'scansione.nessunLeggibile': {
    one: 'No readable DICOM files: {n} unreadable item (disc damaged or ejected?)',
    other: 'No readable DICOM files: {n} unreadable items (disc damaged or ejected?)'
  },
  'scansione.nessunTrovato': 'No DICOM files found in the selected folder',
  'scansione.via.dicomdir': 'from the DICOMDIR',
  'scansione.via.completa': 'file by file (no DICOMDIR)',
  'scansione.conteggio.studi': { one: '{n} study', other: '{n} studies' },
  'scansione.contenuto.immagini': { one: '{studi}, {serie} series, {n} image', other: '{studi}, {serie} series, {n} images' },
  'scansione.contenuto.referti': { one: '{studi}, {n} report, no images', other: '{studi}, {n} reports, no images' },
  'scansione.esito': '{contenuto}, indexed {via} in {secondi} s',
  'scansione.esitoConRicerca': '{contenuto}, indexed {via} in {secondi} s (+ {ricerca} s to find the disc)',
  'scansione.nota.refertiMancanti': {
    one: '{n} report listed on the disc was not found',
    other: '{n} reports listed on the disc were not found'
  },
  'scansione.nota.parziale': {
    one: 'DICOMDIR only partly verified: {n} unlisted file not checked ({cartelle})',
    other: 'DICOMDIR only partly verified: {n} unlisted files not checked ({cartelle})'
  },
  'scansione.nota.discoMuto': 'The disc stopped responding while it was being read: take it out and reinsert it (or try another drive)',
  'scansione.nota.illeggibili': {
    one: 'warning: {n} unreadable file or folder, the index may be incomplete',
    other: 'warning: {n} unreadable files or folders, the index may be incomplete'
  },
  'stato.aperturaNonRiuscita': 'Opening failed: {messaggio}',
  'stato.ricercaGiaInCorso': 'Already looking for the disc',
  'stato.ricercaDisco': 'Looking for a DICOM disc…',
  'stato.nessunDisco': 'No disc with DICOM images found: insert the CD or use "Open"',
  'stato.aperturaAnnullata': 'Opening cancelled',
  // Si legge dopo «Chiudi», che chiude tutti gli studi
  'stato.studioChiuso': 'All studies closed, memory freed',
  'stato.unoStudioChiuso': { one: 'Study closed: {n} study still open', other: 'Study closed: {n} studies still open' },
  'stato.chiusuraDiventataChiudi': 'This study could not be closed on its own: all studies have been closed',
  'stato.chiusuraNonConfermata': 'Closing not confirmed: Lastra is trying again; if it fails, quit and reopen Lastra',
  'stato.chiusuraAttesaEsportazione': 'Closing: waiting for the export to finish',
  'stato.chiusuraIncompleta': 'Closing incomplete: quit and reopen Lastra',
  'stato.avvioInAttesa': 'Lastra is getting ready…',
  'stato.avvioRiprovo': 'Lastra is not ready to read yet: trying again',

  // ── Dati dello studio: etichette di ripiego ──────────────────────────────────────────────────
  'studio.senzaDescrizione': 'Study without description',
  'studio.uidMancante': '(UID missing)',
  'studio.pazienteSconosciuto': 'Unknown patient',
  'serie.senzaDescrizione': 'Series {n}',

  // ── Perché una serie è (o non è) ricostruibile in MPR: tooltip del badge e barra di stato ────
  // Le parti si uniscono con « — » nel codice.
  'mpr.nota.poche': { one: '{n} image: MPR needs at least {minimo}', other: '{n} images: MPR needs at least {minimo}' },
  'mpr.nota.geometriaParziale': 'geometry read for {lette} of {n} images: open the series to complete it',
  'mpr.nota.senzaOrientamento': 'plane orientation missing',
  'mpr.nota.multiframe': 'multiframe series: MPR not supported',
  'mpr.nota.nonUniforme': 'geometry or format not uniform across the series',
  'mpr.nota.senzaPixelSpacing': 'PixelSpacing missing',
  'mpr.nota.pixelSpacingNonValido': 'invalid PixelSpacing',
  'mpr.nota.sovrapposte': 'overlapping slices or non-progressive positions',
  'mpr.nota.passoIrregolare': 'irregularly spaced images, {min} to {max} mm apart',
  'mpr.nota.mancanoImmagini':
    'images are missing from the disc ({n} present, numbered {primo} to {ultimo}, {min} to {max} mm apart)',
  'mpr.nota.tratto': 'continuous stretch of {n} images out of {totale}, the others are separate and left out',
  'mpr.nota.fuoriGriglia': 'slices not aligned with the volume grid (spacing {mm} mm)',
  'mpr.nota.obliqua': 'slices shift within the plane: a skewed stack cannot be reconstructed',
  'mpr.nota.geometria': '{n} slices, spacing {passo} mm, pixel {pixel} mm (ratio {rapporto}:1)',
  'mpr.nota.geometriaDichiarata': '{n} slices, declared spacing {passo} mm, pixel {pixel} mm (ratio {rapporto}:1)',
  'mpr.nota.troppoSpesso': 'slices too thick for MPR (over {massimo}:1)',
  'mpr.nota.estensioneRidotta': 'few slices: reconstruction of limited extent',
  'mpr.nota.bassaRisoluzione': 'thick slices: low-resolution reconstruction along the slice normal',
  'mpr.nota.stima': 'estimate from the DICOMDIR',
  'mpr.nota.stimaDaConfermare': '{nota}; to be confirmed when the series is read',
  'mpr.nota.senzaCampione': 'no sample header for this series',
  'mpr.nota.localizer': 'the sample is a localiser (ImageType): no MPR',
  'mpr.nota.campioneSenzaPixelSpacing': 'PixelSpacing missing in the sample',
  'mpr.nota.campionePixelSpacingNonValido': 'invalid PixelSpacing in the sample',
  'mpr.nota.passoSconosciuto': 'slice spacing unknown in the sample',
  'mpr.nota.scansioneInCorso': 'reading in progress: MPR cannot be assessed yet',

  // ── Esportazione dello studio ────────────────────────────────────────────────────────────────
  // Il pulsante sulla testata della card e il suo motivo, quando è spento.
  'esporta.pulsante.titolo': 'Export this study to a folder or a USB stick',
  'esporta.pulsante.attendi': 'Wait until reading has finished, then you can export the study',
  'esporta.pulsante.chiusura': 'Wait until closing has finished, then you can export the study',
  'esporta.pulsante.ambiguo': 'This study cannot be exported: Lastra cannot reliably separate its series from those of another study',
  // Il pannello nella card.
  'esporta.pannello.etichetta': 'Study export',
  'esporta.pannello.titolo': 'Export study',
  'esporta.pannello.serie': 'Series',
  'esporta.pannello.referti': 'Reports',
  'esporta.pannello.nFile': 'files: {n}',
  'esporta.pannello.selezionati': { one: '{n} file selected', other: '{n} files selected' },
  'esporta.pannello.nulla': 'Choose at least one series or report',
  'esporta.pannello.scegli': 'Choose folder…',
  'esporta.pannello.attesa': 'Export in progress. The images you are viewing take priority over the copy.',
  'esporta.pannello.cartella': 'Folder: {nome}',
  'esporta.pannello.mostra': 'Show in folder',
  'esporta.pannello.fatto': 'Done',
  'esporta.mostraNonRiuscito': 'The folder could not be opened',
  // L'avvertenza del primo uso.
  'esporta.avvertenza.titolo': 'Before exporting',
  'esporta.avvertenza.testo':
    'The exported files contain health data that identify the patient (name, date of birth, identifier) and are not anonymised. Save them to an encrypted USB stick and delete them when they are no longer needed: you are responsible for how the copy is used.',
  'esporta.avvertenza.continua': 'I understand, continue',
  // La barra di stato mentre si esporta, e «Annulla» accanto.
  'progresso.esportazione': 'Export: {fatti} of {totale} files · {percento}%',
  'esporta.progresso.scelta': 'Export: choosing the folder…',
  'esporta.progresso.inAttesa': 'waiting for images to be read',
  'esporta.progresso.controllo': 'Export: checking the written files…',
  'esporta.progresso.pubblicazione': 'Export: completing the folder…',
  'esporta.progresso.pulizia': 'Export: cleaning up…',
  'esporta.progresso.annullamento': 'Export: cancelling…',
  'esporta.annulla.etichetta': 'Cancel',
  'esporta.annulla.titolo': 'Cancel the export: the files already written are removed',
  'esporta.annulla.nonRisponde': 'The destination drive is not responding; if it does not recover, quit Lastra',
  // Come finisce: titolo, righe del riepilogo e avvisi sulla cartella provvisoria.
  'esporta.esito.conclusa': 'Export complete',
  'esporta.esito.annullata': 'Export cancelled',
  'esporta.esito.interrotta': 'Export interrupted: {motivo}',
  'esporta.riepilogo.copiati': { one: '{n} file copied', other: '{n} files copied' },
  'esporta.riepilogo.illeggibili': { one: '{n} unreadable file, skipped', other: '{n} unreadable files, skipped' },
  'esporta.riepilogo.nonCopiati': {
    one: '{n} file not copied: its data are incomplete or inconsistent',
    other: '{n} files not copied: their data are incomplete or inconsistent'
  },
  'esporta.riepilogo.residui': {
    one: 'The chosen folder still contains {n} temporary folder from an interrupted export (its name starts with ".lastra-" and ends with ".parziale"): delete it by hand after checking that no other Lastra window is exporting there.',
    other: 'The chosen folder still contains {n} temporary folders from interrupted exports (their names start with ".lastra-" and end with ".parziale"): delete them by hand after checking that no other Lastra window is exporting there.'
  },
  'esporta.riepilogo.codice': 'Error code: {codice}',
  'esporta.riepilogo.nulla': 'Nothing was written.',
  'esporta.riepilogo.puliziaRiuscita': 'The files already written have been removed: nothing is left in the chosen folder.',
  'esporta.riepilogo.puliziaNonRiuscita':
    'Not everything could be removed: a temporary folder may be left (its name starts with ".lastra-" and ends with ".parziale"), to be deleted by hand.',
  'esporta.barra.puliziaNonRiuscita': 'a temporary folder may be left, to be deleted by hand',
  // Perché un'esportazione si ferma, da leggere dopo «Export interrupted: ».
  'esporta.motivo.discoCambiato': 'the source disc has been changed',
  'esporta.motivo.contenutoCambiato': 'a file on the source disc changed while it was being read',
  'esporta.motivo.supportoPerso': 'the source disc or the USB stick is no longer responding',
  'esporta.motivo.destinazioneCambiata': 'the USB stick or the destination folder has changed',
  'esporta.motivo.destinazioneNonValida': 'the chosen folder cannot be used, choose another one',
  'esporta.motivo.studioChiuso': 'the study has been closed',
  'esporta.motivo.radiceRevocata': 'the source disc or folder has been closed',
  'esporta.motivo.conflittoIdentita': 'the files in the study do not all belong to the same patient',
  'esporta.motivo.identitaNonVerificabile': 'there is no way to verify that all the files belong to the same patient (identifier or name missing)',
  'esporta.motivo.voceInattesa': 'the temporary folder contains something that Lastra did not create',
  'esporta.motivo.studioIlleggibile': 'the files in the study cannot be read',
  'esporta.motivo.annullata': 'cancelled by you',
  'esporta.motivo.chiudi': 'you pressed Close',
  'esporta.motivo.spazioEsaurito': 'the USB stick has run out of space',
  'esporta.motivo.erroreScrittura': 'error while writing the files',
  'esporta.motivo.verificaFallita': 'the check of the written files failed',
  'esporta.motivo.sessionePersa': 'the Lastra window was reloaded',
  'esporta.motivo.studioGiaEsportato': 'this study has already been exported to that folder',
  'esporta.motivo.percorsoTroppoLungo': 'the path of the chosen folder is too long, choose a shorter one',
  // Perché l'esportazione non parte (risposta di `export:start`).
  'esporta.nonAvviata': 'Export not started',
  'esporta.rifiuto.chiusura': 'Export not started: closing is in progress, try again in a moment',
  'esporta.rifiuto.lettura': 'Export not started: Lastra is still reading a disc or folder, try again when it has finished',
  'esporta.rifiuto.riprova': 'Export not started: the open studies have changed, try again',
  'esporta.rifiuto.ambiguo': 'Export not started: one series in the study is also assigned to another study',
  'esporta.rifiuto.nonPiuAperto': 'Export not started: the study is no longer open, reopen it and try again',
  'esporta.rifiuto.troppe': 'Export not started: the study has too many files for a single export',
  'esporta.rifiuto.vuota': 'Export not started: there is nothing to export',
  'esporta.rifiuto.incoerente': 'Export not started: the files in the study do not match those read from the disc',

  // ── Informazioni, segnalazioni, primo avvio ──────────────────────────────────────────────────
  'info.titolo': 'About Lastra',
  'info.licenza.riga': 'PolyForm Noncommercial License 1.0.0 with the Lastra Additional Terms.',
  'info.licenza': 'Licence text',
  'info.termini': 'Additional terms',
  'info.avvisi': 'Third-party notices',
  'info.testoMancante': 'Text not found: it should be in the Lastra folder.',
  'info.registro.nota':
    'Lastra keeps a diagnostic log on this computer and sends it to no one. It contains technical data and the descriptions of the series: read it through before attaching it to an email.',
  'info.registro.apri': 'Open the log folder',
  'info.registro.nonAperta': 'folder not available',
  'azione.copia': 'Could not copy',
  'azione.aperturaRegistro': 'Could not open the log folder',

  // ── New versions (1.4.1) ────────────────────────────────────────────────────────────────────
  'versione.domanda.titolo': 'Would you like to know when a new version is out?',
  'versione.domanda.testo':
    'Updates fix bugs and add improvements. If you agree, each time it starts Lastra checks lastra.cc for a newer version and tells you. It never downloads or installs anything by itself.',
  'versione.domanda.privacy':
    "It sends no images, patient data or usage information. As with any website, the server receives the computer's IP address.",
  'versione.domanda.nota': 'You can change your mind in the "i" panel.',
  'versione.domanda.si': 'Yes, check',
  'versione.domanda.no': 'No, thanks',
  'versione.avviso.titolo': 'Lastra {nuova} is available (you have {mia}).',
  'versione.promemoria.titolo': 'This copy of Lastra is more than three months old.',
  'versione.promemoria.testo': 'We recommend visiting lastra.cc to check whether a new version has been released.',
  'versione.comeAggiornare': 'How to update',
  'versione.piuTardi': 'Later',
  'versione.casella': 'Check for a new version at startup',
  'versione.esito.nuova': 'Version {versione} is available',
  'versione.esito.ultima': 'You have the latest version',
  'versione.esito.nonRiuscito': 'Check failed',
  'versione.guidaNonAperta': 'the browser did not open; the guide is on lastra.cc',
  'azione.guidaAggiornamento': 'Could not open the update guide',
  'azione.segnalazione': 'Could not prepare the report',
  'segnala.titolo': 'Report a bug or suggest a feature',
  'segnala.istruzioni':
    'Click the address to open your email program, with the technical data below already filled in. You check the email and send it yourself.',
  'segnala.seNonSiApre': 'If your email program did not open, copy the address and the technical data.',
  'segnala.avvertenza': 'Do not attach images or reports, and do not write patient names.',
  'segnala.copiaIndirizzo': 'Copy address',
  'segnala.copiaDati': 'Copy technical data',
  'segnala.copiato': 'Copied',
  'segnala.oggetto': 'Lastra {versione} · report',
  'segnala.corpo': 'Describe the problem or suggestion here.',
  'segnala.lingua': 'language {lingua}',
  'segnala.webgl2Si': 'WebGL2 yes',
  'segnala.webgl2No': 'no WebGL2',
  'primoAvvio.titolo': 'Before you start',
  'primoAvvio.cheCosa': 'Lastra shows the images of a scan, from a CD or a folder, on your computer.',
  'primoAvvio.cheCosaNo': 'It does not interpret them and does not replace the report: what the images show is for the doctor to explain.',
  'primoAvvio.capito': 'I understand'
} as const

// ── Vincolo con l'italiano ─────────────────────────────────────────────────────────────────────
// `DifettiEn` si compila solo se è vuoto: l'errore di `typecheck` riporta il difetto e la chiave, per
// esempio «Type '"segnaposti diversi: overlay.mip"' does not satisfy the constraint 'never'».

type Segnaposti<S> = S extends `${string}{${infer P}}${infer R}` ? P | Segnaposti<R> : never
type StessiSegnaposti<A, B> = [Segnaposti<A>] extends [Segnaposti<B>] ? ([Segnaposti<B>] extends [Segnaposti<A>] ? true : false) : false

/** Il difetto di una voce `E` rispetto all'italiana `I`, `never` se corrispondono. */
type DifettoVoce<K extends string, I, E> = I extends { one: infer I1; other: infer In }
  ? E extends { one: infer E1 extends string; other: infer En extends string }
    ? [StessiSegnaposti<I1, E1>, StessiSegnaposti<In, En>, Exclude<keyof E, keyof I>] extends [true, true, never]
      ? never
      : `forme o segnaposti diversi nel plurale: ${K}`
    : `qui serve un plurale: ${K}`
  : E extends string
    ? StessiSegnaposti<I, E> extends true
      ? never
      : `segnaposti diversi: ${K}`
    : `qui serve un testo semplice: ${K}`

type Difetti<I, E> =
  | `chiave mancante: ${Exclude<keyof I, keyof E> & string}`
  | `chiave in più: ${Exclude<keyof E, keyof I> & string}`
  | { [K in keyof I & keyof E & string]: DifettoVoce<K, I[K], E[K]> }[keyof I & keyof E & string]

type Nessuno<T extends never> = T
export type DifettiEn = Nessuno<Difetti<typeof it, typeof en>>
