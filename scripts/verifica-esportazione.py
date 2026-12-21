#!/usr/bin/env python3
"""Verifica di una cartella d'esportazione di Lastra con pydicom.

Uso: python3 scripts/verifica-esportazione.py CARTELLA

Legge CARTELLA/DICOMDIR e tutti gli altri file della cartella con pydicom e rifà, in un
secondo lettore indipendente da quello di Lastra, i controlli del verificatore TypeScript
(src/main/dicomdir-verifica.ts):

 - gerarchia per offset: ogni offset diverso da zero è l'inizio esatto di un item; la catena
   di radice è di soli PATIENT e (0004,1202) è il suo ultimo record; ogni item è visitato una
   sola volta (un ciclo è un errore); i raggiungibili sono tutti e soli i fisici; flag
   (0004,1410) tutti FFFF; tipo di ogni record nella gerarchia ammessa (PS3.3 Table F.4-1);
 - corrispondenza uno a uno fra i file della cartella, i File ID e i record: nessun file senza
   record, nessun record senza file, (0004,1510-1512) uguali a SOP Class, SOP Instance e
   Transfer Syntax del file, StudyInstanceUID e SeriesInstanceUID degli antenati uguali a
   quelli del file, PatientID del PATIENT uguale a quello dei file (confrontato decodificato:
   pydicom lo decodifica col set di caratteri del record), tipo di foglia (IMAGE o ENCAP DOC)
   corrispondente alla SOP Class, nessun File ID né SOP ripetuto.

pydicom NON controlla da sé i riferimenti di un file-set (riprodotto: due File ID
scambiati si ricaricano senza avvisi): i controlli sono scritti qui, leggendo gli offset che
pydicom conserva in `seq_item_tell`.

Esce 0 se non trova discordanze, 1 se ne trova (una riga «CODICE: dettaglio» ciascuna), 2 se
l'uso è sbagliato. I codici sono quelli del verificatore TypeScript. Nel dettaglio nessun dato
anagrafico: solo offset, File ID e UID.
"""
import os
import re
import sys

import pydicom

MEDIA_STORAGE_DIRECTORY = "1.2.840.10008.1.3.10"
EXPLICIT_LE = "1.2.840.10008.1.2.1"
# SOP Class del solo PDF incapsulato (104.1): è la sola che Lastra scrive come ENCAP DOC. CDA, STL, OBJ e
# MTL (104.2-104.5) non sono immagini e il motore non li copia: non valgono né come ENCAP DOC né come IMAGE.
CLASSI_DOCUMENTO = {"1.2.840.10008.5.1.4.1.1.104.1"}
PREFISSO_DOCUMENTI_INCAPSULATI = "1.2.840.10008.5.1.4.1.1.104."
FILE_ID_COMPONENTE = re.compile(r"^[A-Z0-9_]{1,8}$")

FOGLIE = [
    "IMAGE", "RT DOSE", "RT STRUCTURE SET", "RT PLAN", "RT TREAT RECORD", "PRESENTATION",
    "WAVEFORM", "SR DOCUMENT", "KEY OBJECT DOC", "SPECTROSCOPY", "RAW DATA", "REGISTRATION",
    "FIDUCIAL", "ENCAP DOC", "VALUE MAP", "STEREOMETRIC", "PLAN", "MEASUREMENT", "SURFACE",
    "TRACT", "ASSESSMENT", "RADIOTHERAPY", "ANNOTATION", "WF PRESENTATION",
]
SOTTO = {
    "RADICE": ["PATIENT", "HANGING PROTOCOL", "PALETTE", "IMPLANT", "IMPLANT ASSY",
               "IMPLANT GROUP", "INVENTORY", "PRIVATE"],
    "PATIENT": ["STUDY", "PRIVATE"],
    "STUDY": ["SERIES", "PRIVATE"],
    "SERIES": FOGLIE + ["PRIVATE"],
}
for _f in FOGLIE:
    SOTTO[_f] = ["PRIVATE"]
TIPI_NOTI = {t for lista in SOTTO.values() for t in lista} | set(SOTTO) - {"RADICE"}

T_NEXT = (0x0004, 0x1400)
T_FLAG = (0x0004, 0x1410)
T_FIGLIO = (0x0004, 0x1420)
T_TIPO = (0x0004, 0x1430)
T_FILE_ID = (0x0004, 0x1500)
T_SOP_CLASS = (0x0004, 0x1510)
T_SOP_INST = (0x0004, 0x1511)
T_TS = (0x0004, 0x1512)
T_PRIMO = (0x0004, 0x1200)
T_ULTIMO = (0x0004, 0x1202)

errori = []


def err(codice, dettaglio):
    errori.append((codice, dettaglio))


def testo(v):
    return "" if v is None else str(v).strip()


def file_id_di(item):
    v = item.get(T_FILE_ID)
    if v is None or v.value in (None, ""):
        return None
    valore = v.value
    # Un solo componente arriva come stringa, più componenti come sequenza di stringhe.
    comp = [valore] if isinstance(valore, str) else list(valore)
    return "\\".join(str(c).strip() for c in comp)


def numero(item, tag):
    e = item.get(tag)
    return None if e is None else int(e.value)


def leggi_file_scritti(radice):
    """Tutti i file della cartella tranne il DICOMDIR di radice, con ciò che serve al confronto."""
    scritti = {}
    for cartella, _sotto, nomi in os.walk(radice):
        for nome in nomi:
            p = os.path.join(cartella, nome)
            rel = os.path.relpath(p, radice)
            if rel == "DICOMDIR":
                continue
            fid = "\\".join(rel.split(os.sep))
            try:
                ds = pydicom.dcmread(p, stop_before_pixels=True)
                scritti[fid] = {
                    "classe": str(ds.SOPClassUID),
                    "sop": str(ds.SOPInstanceUID),
                    "ts": str(ds.file_meta.TransferSyntaxUID),
                    "studio": str(ds.StudyInstanceUID),
                    "serie": str(ds.SeriesInstanceUID),
                    "paziente": testo(ds.get("PatientID", "")),
                }
            except Exception as e:  # file non DICOM nella cartella
                err("FILE_ILLEGGIBILE", "File ID %s: %s" % (fid, type(e).__name__))
    return scritti


def main():
    if len(sys.argv) != 2 or not os.path.isdir(sys.argv[1]):
        print("uso: verifica-esportazione.py CARTELLA", file=sys.stderr)
        return 2
    radice = sys.argv[1]
    percorso = os.path.join(radice, "DICOMDIR")
    if not os.path.isfile(percorso):
        err("NON_DICOM", "DICOMDIR assente nella radice della cartella")
        return fine()
    try:
        dd = pydicom.dcmread(percorso)
        records = list(dd.DirectoryRecordSequence)
    except Exception as e:
        err("STRUTTURA", "DICOMDIR illeggibile: %s" % type(e).__name__)
        return fine()

    # --- meta ----------------------------------------------------------------------------
    if str(dd.file_meta.MediaStorageSOPClassUID) != MEDIA_STORAGE_DIRECTORY:
        err("META", "(0002,0002) non è Media Storage Directory")
    if str(dd.file_meta.TransferSyntaxUID) != EXPLICIT_LE:
        err("META", "(0002,0010) non è Explicit VR Little Endian")
    if not testo(dd.file_meta.get("MediaStorageSOPInstanceUID", "")):
        err("META", "(0002,0003) File-set UID vuoto")
    if numero(dd, (0x0004, 0x1212)) != 0:
        err("CONSISTENZA", "(0004,1212) diverso da 0000")

    # --- offset d'inizio degli item: pydicom li conserva in seq_item_tell ------------------
    per_offset = {}
    for r in records:
        inizio = getattr(r, "seq_item_tell", None)
        if inizio is None:
            err("STRUTTURA", "pydicom non ha conservato l'offset di un item")
            return fine()
        per_offset[inizio] = r
    primo = numero(dd, T_PRIMO)
    ultimo = numero(dd, T_ULTIMO)
    if records and primo == 0:
        err("RADICE_VUOTA_CON_RECORD", "record presenti ma (0004,1200) è zero")
    if primo and primo not in per_offset:
        err("RADICE_PRIMO_NON_ITEM", "(0004,1200) = %d non è l'inizio di un item" % primo)
    if ultimo and ultimo not in per_offset:
        err("RADICE_ULTIMO_NON_ITEM", "(0004,1202) = %d non è l'inizio di un item" % ultimo)

    # --- cammino per offset ----------------------------------------------------------------
    visitati = set()
    foglie = []
    per_tipo = {"PATIENT": [], "STUDY": [], "SERIES": []}
    ultimo_radice = [None]

    def tipo_di(item):
        return testo(item.get(T_TIPO).value) if item.get(T_TIPO) is not None else ""

    def catena(inizio, tipo_genitore, antenati, come):
        nella_catena = set()
        corrente = inizio
        primo_giro = True
        while corrente:
            r = per_offset.get(corrente)
            if r is None:
                if tipo_genitore != "RADICE" or not primo_giro:
                    err(come, "offset %d non è l'inizio di un item" % corrente)
                return
            if corrente in nella_catena:
                err("CICLO", "l'item a %d è già nella catena" % corrente)
                return
            if corrente in visitati:
                err("ITEM_RIFERITO_DUE_VOLTE", "l'item a %d è raggiunto da due catene" % corrente)
                return
            nella_catena.add(corrente)
            visitati.add(corrente)
            tipo = tipo_di(r)
            if tipo_genitore == "RADICE":
                ultimo_radice[0] = corrente
            if tipo not in TIPI_NOTI:
                err("TIPO_SCONOSCIUTO", "item a %d: tipo non ammesso" % corrente)
            elif tipo_genitore == "RADICE":
                if tipo != "PATIENT":
                    err("RADICE_NON_PATIENT", "item a %d: %s nella catena di radice" % (corrente, tipo))
            elif tipo not in SOTTO.get(tipo_genitore, []):
                err("GERARCHIA", "item a %d: %s sotto %s" % (corrente, tipo, tipo_genitore))
            if numero(r, T_FLAG) != 0xFFFF:
                err("FLAG_NON_FFFF", "item a %d" % corrente)
            nuovi = dict(antenati)
            if tipo in ("PATIENT", "STUDY", "SERIES"):
                nuovi[tipo] = r
                per_tipo[tipo].append(r)
            elif tipo in FOGLIE:
                foglie.append((corrente, r, antenati))
            figlio = numero(r, T_FIGLIO)
            if figlio:
                catena(figlio, tipo, nuovi, "FIGLIO_NON_ITEM")
            prossimo = numero(r, T_NEXT)
            if prossimo is None:
                err("CHIAVE_MANCANTE", "item a %d: manca (0004,1400)" % corrente)
                return
            corrente = prossimo
            primo_giro = False
            come = "NEXT_NON_ITEM"

    if primo:
        catena(primo, "RADICE", {}, "RADICE_PRIMO_NON_ITEM")
    # Anche a zero: con la catena di radice piena (0004,1202) è esattamente il suo ultimo record.
    if ultimo_radice[0] is not None and ultimo_radice[0] != ultimo and (not ultimo or ultimo in per_offset):
        err("ULTIMO_RADICE_DIVERSO",
            "(0004,1202) = %d, l'ultimo record della radice è a %d" % (ultimo, ultimo_radice[0]))
    for off, r in per_offset.items():
        if off not in visitati:
            err("IRRAGGIUNGIBILE", "item a %d (%s) non raggiungibile dalla radice" % (off, tipo_di(r)))

    # --- unicità (PS3.3 F.5): Patient ID, Study UID e Series UID unici nel file-set -----------
    for tipo, parola, codice in (("PATIENT", "PatientID", "PAZIENTE_ID_RIPETUTO"),
                                 ("STUDY", "StudyInstanceUID", "STUDY_UID_RIPETUTO"),
                                 ("SERIES", "SeriesInstanceUID", "SERIE_UID_RIPETUTA")):
        visti = set()
        for r in per_tipo[tipo]:
            v = testo(r.get(parola, ""))
            if v and v in visti:
                err(codice, "valore ripetuto nei record di tipo %s" % tipo)
            visti.add(v)

    # --- corrispondenza uno a uno con i file della cartella ---------------------------------
    scritti = leggi_file_scritti(radice)
    # PatientID: quello che i file portano (devono essere tutti uguali), vuoto se nessuno lo porta.
    nei_file = {x["paziente"] for x in scritti.values() if x["paziente"]}
    if len(nei_file) > 1:
        err("PAZIENTE_NON_CORRISPONDE", "i file portano più di un PatientID")
    paziente_atteso = next(iter(nei_file)) if len(nei_file) == 1 else ""
    id_nei_record = set()
    sop_nei_record = set()
    coperti = set()
    for off, r, antenati in foglie:
        fid = file_id_di(r)
        if fid is None:
            err("FILEID_MANCANTE", "record a %d senza File ID" % off)
            continue
        comp = fid.split("\\")
        if len(comp) > 8 or any(not FILE_ID_COMPONENTE.match(c) for c in comp):
            err("FILEID_NON_VALIDO", "record a %d: File ID %s" % (off, fid))
        if fid in id_nei_record:
            err("FILEID_RIPETUTO", "File ID %s in più record" % fid)
        id_nei_record.add(fid)
        sop = testo(r.get(T_SOP_INST).value) if r.get(T_SOP_INST) is not None else ""
        if sop in sop_nei_record:
            err("SOP_RIPETUTO", "SOP %s in più record" % sop)
        sop_nei_record.add(sop)
        f = scritti.get(fid)
        if f is None:
            err("RECORD_SENZA_FILE", "record a %d: nessun file nella cartella con File ID %s" % (off, fid))
            continue
        coperti.add(fid)
        if testo(r.get(T_SOP_CLASS).value if r.get(T_SOP_CLASS) is not None else "") != f["classe"]:
            err("SOP_CLASSE_DIVERSA", "File ID %s" % fid)
        if sop != f["sop"]:
            err("SOP_ISTANZA_DIVERSA", "File ID %s" % fid)
        if testo(r.get(T_TS).value if r.get(T_TS) is not None else "") != f["ts"]:
            err("SINTASSI_DIVERSA", "File ID %s" % fid)
        if f["classe"] in CLASSI_DOCUMENTO:
            tipo_atteso = "ENCAP DOC"
        elif f["classe"].startswith(PREFISSO_DOCUMENTI_INCAPSULATI):
            tipo_atteso = None  # un documento che Lastra non scrive: nessuna foglia lo giustifica
        else:
            tipo_atteso = "IMAGE"
        if tipo_di(r) != tipo_atteso:
            err("TIPO_FOGLIA", "File ID %s: record %s, file %s" % (fid, tipo_di(r), tipo_atteso or "documento non ammesso"))
        if not all(k in antenati for k in ("PATIENT", "STUDY", "SERIES")):
            err("ANTENATO_MANCANTE", "File ID %s" % fid)
            continue
        if testo(antenati["STUDY"].get("StudyInstanceUID", "")) != f["studio"]:
            err("STUDY_NON_CORRISPONDE", "File ID %s" % fid)
        if testo(antenati["SERIES"].get("SeriesInstanceUID", "")) != f["serie"]:
            err("SERIE_NON_CORRISPONDE", "File ID %s" % fid)
        if testo(antenati["PATIENT"].get("PatientID", "")) != paziente_atteso:
            err("PAZIENTE_NON_CORRISPONDE", "File ID %s" % fid)
    for fid in scritti:
        if fid not in coperti:
            err("FILE_SENZA_RECORD", "nessun record raggiungibile per il File ID %s" % fid)
    return fine(len(scritti), len(records))


def fine(n_file=0, n_record=0):
    if errori:
        for codice, dettaglio in errori:
            print("%s: %s" % (codice, dettaglio))
        print("ERRORI: %d" % len(errori))
        return 1
    print("OK: %d file, %d record" % (n_file, n_record))
    return 0


if __name__ == "__main__":
    sys.exit(main())
