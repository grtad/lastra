"""Confronto al pixel degli screenshot dell'autorun contro una base.

Uso: python3 scripts/confronta-pixel.py <cartella-base> <cartella-nuova>
Esce con 1 se uno screenshot della base manca nella nuova, ha altre dimensioni o supera la soglia.

Soglia: quota di pixel diversi (in un canale qualsiasi) sul totale. 0,002 % per tutti gli screenshot
(rumore misurato su due giri a codice invariato), 0,1 % per `08-mip-slab` (rumore della MIP).

Eccezione: in `09-chiuso` e `18-disco-cambiato` i glifi del
controllo dello zoom (meno, percentuale, più, in basso a destra sotto il riquadro) escono a volte
con un'intensità diversa anche a parità di codice. Le differenze **dentro quel solo riquadro** non
contano; fuori dal riquadro, e in ogni altro screenshot, vale la soglia di sempre. Il riquadro è
in pixel logici di una finestra larga 1680 e si scala con la larghezza dell'immagine.
"""
import os
import sys

import numpy as np
from PIL import Image

SOGLIA = 0.002  # percento
SOGLIA_PER_FILE = {'08-mip-slab.png': 0.1}
RIQUADRO_ZOOM = (1534, 974, 1674, 1017)  # x0, y0, x1, y1 inclusi, in pixel logici
LARGHEZZA_LOGICA = 1680
CON_RIQUADRO_ZOOM = {'09-chiuso.png', '18-disco-cambiato.png'}


def maschera_zoom(forma):
    """Vero dove le differenze contano: tutto tranne il riquadro dello zoom."""
    altezza, larghezza = forma
    scala = larghezza / LARGHEZZA_LOGICA
    x0, y0, x1, y1 = RIQUADRO_ZOOM
    conta = np.ones((altezza, larghezza), dtype=bool)
    conta[round(y0 * scala) : round((y1 + 1) * scala), round(x0 * scala) : round((x1 + 1) * scala)] = False
    return conta


def confronta(base, nuovo):
    problemi = 0
    for nome in sorted(os.listdir(base)):
        if not nome.endswith('.png'):
            continue
        pn = os.path.join(nuovo, nome)
        if not os.path.exists(pn):
            print(f'{nome}: MANCANTE')
            problemi += 1
            continue
        a = np.asarray(Image.open(os.path.join(base, nome)).convert('RGB')).astype(int)
        b = np.asarray(Image.open(pn).convert('RGB')).astype(int)
        if a.shape != b.shape:
            print(f'{nome}: DIMENSIONI {a.shape} contro {b.shape}')
            problemi += 1
            continue
        diversi = np.abs(a - b).max(axis=2) > 0
        nota = ''
        if nome in CON_RIQUADRO_ZOOM:
            conta = maschera_zoom(diversi.shape)
            dentro = int((diversi & ~conta).sum())
            diversi = diversi & conta
            if dentro:
                nota = f' ({dentro} px diversi nel riquadro dello zoom, non contati)'
        quota = diversi.mean() * 100
        soglia = SOGLIA_PER_FILE.get(nome, SOGLIA)
        oltre = quota > soglia
        problemi += oltre
        if quota > 0 or nota:
            print(f"{nome}: {quota:.4f}% {'OLTRE' if oltre else 'ok'}{nota}")
    return problemi


if __name__ == '__main__':
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(2)
    n = confronta(sys.argv[1], sys.argv[2])
    print(f'confronta-pixel: {n} problemi')
    sys.exit(1 if n else 0)
