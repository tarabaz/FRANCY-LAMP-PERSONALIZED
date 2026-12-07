// Worker di conversione: immagine (già ritagliata sul cerchio interno) -> mappa a max N colori
// pieni, pulita per la stampa 3D, poi vettorializzata per colore.
// Gira in un Web Worker così la pagina resta reattiva e la foto non lascia mai il browser.


const NONE = 255; // pixel fuori dal cerchio

let last = null; // ultima conversione, per riunire le zone senza rifare tutto
let lastFull = null; // "sopra la fascia": etichette PRIMA del taglio al cerchio (anche fuori dal cerchio)
let paintBase = null; // etichette appena convertite, prima delle colorazioni a mano (per rifarle / annullarle)
let penOut = null; // pixel fuori dal cerchio del disegno disegnati con la penna: escono sopra la fascia da soli
let lastCenters = null; // { key, centers, skin }: colori scelti per l'immagine, riusati se cambiano solo grafiche/"sopra la fascia"

self.onmessage = (e) => {
  const { id, imageData, size, ppmm, opts, merge, ovToggle, ovSeeds, paints, stagger } = e.data;
  // giunture sfalsate: layer inferiori calcolati dall'ultima conversione (non la cambia)
  if (stagger) {
    try {
      if (!last) throw new Error('giunture sfalsate: manca la conversione');
      const mmPx = last.opts.scale ?? 1 / last.ppmm;
      const low = staggerLabels(last.labels, last.size, last.palette, mmPx, stagger.grow, stagger.core, stagger.blacks);
      self.postMessage({ id, low: trace(low, last.size, last.palette.length, last.opts) });
    } catch (err) {
      self.postMessage({ id, error: String(err && err.stack || err) });
    }
    return;
  }
  try {
    let result;
    if (merge) result = mergeColors(merge);
    else if (paints) result = repaint(paints);
    else if (ovToggle || ovSeeds) result = overflowAgain(ovToggle, ovSeeds);
    else result = convert(imageData, size, ppmm, opts, (msg) => self.postMessage({ id, progress: msg }));
    last = { labels: result.labels.slice(), palette: result.palette, size: result.size, ppmm: result.ppmm, opts: merge || ovToggle || ovSeeds || paints ? last.opts : opts, framePath: result.framePath, ovSeeds: result.ovSeeds };
    self.postMessage({ id, result }, [result.labels.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err && err.stack || err) });
  }
};

function convert(rgba, size, ppmm, opts, progress) {
  const n = size * size;
  const cx = (size - 1) / 2, r = size / 2;

  // Maschera del cerchio. Con "sopra la fascia" (opts.ov) il raster arriva fino alla fascia: si elabora tutto,
  // ma i colori si scelgono solo dal cerchio del disegno (kin), poi fuori resta solo ciò che il cliente tocca.
  const inside = new Uint8Array(n);
  const rIn = opts.ov ? opts.ov.rArt : r;
  const kin = opts.ov ? new Uint8Array(n) : inside;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const dx = x - cx, dy = y - cx, d2 = dx * dx + dy * dy;
    if (d2 <= r * r) inside[y * size + x] = 1;
    if (opts.ov && d2 <= rIn * rIn) kin[y * size + x] = 1;
    // fuori dal cerchio del disegno conta solo dove c'è davvero l'immagine (oltre il bordo della foto non esce niente)
    const ir = opts.ov && opts.ov.imgRect;
    if (ir && d2 > rIn * rIn && (x < ir[0] || y < ir[1] || x >= ir[2] || y >= ir[3])) inside[y * size + x] = 0;
    // grafiche aggiuntive: contano sempre (anche fuori dalla foto) e i loro colori entrano nella scelta della palette
    if (opts.ov && opts.ov.mask && opts.ov.mask[y * size + x]) { inside[y * size + x] = 1; kin[y * size + x] = 0; }
    // disco intero (disegno pronto elaborato): solo dentro la sagoma vera del disco; bordo semplice: solo dentro
    // l'area del disegno (fuori c'è il bordo nero con i contorni di fori e asola). Vale anche per le grafiche.
    if (opts.discMask && !opts.discMask[y * size + x]) { inside[y * size + x] = 0; if (opts.ov) kin[y * size + x] = 0; }
  }

  // 1. Semplificazione: filtro Kuwahara, appiattisce texture e pennellate mantenendo i bordi netti
  progress('Semplificazione');
  let img = boxBlur(rgba, size, 1);
  // In "grafica pronta" il filtro è più leggero per non cancellare le linee nere sottili
  const radii = opts.mode === 'outline' ? [0, 2, 3, 5, 7] : [0, 1, 1, 2, 3];
  const kr = Math.round((radii[opts.smooth] || 0) * ppmm / 5);
  if (kr > 0) { img = kuwahara(img, size, kr); img = kuwahara(img, size, Math.max(1, kr >> 1)); }

  // 2. Lab + k-means
  progress('Riduzione colori');
  const lab = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const l = rgb2lab(img[i * 4], img[i * 4 + 1], img[i * 4 + 2]);
    lab[i * 3] = l[0]; lab[i * 3 + 1] = l[1]; lab[i * 3 + 2] = l[2];
  }
  const outlines = opts.mode === 'outline';
  // In modalità "contorni automatici" il nero è un colore in più, quindi k = N-1
  let k = Math.max(1, outlines ? opts.colors - 1 : opts.colors);
  let centers;
  // Modalità ritratto: la pelle ha una palette tutta sua (3 toni garantiti), il resto si divide gli altri colori
  let skinSet = new Set();
  // stessi colori se cambiano solo cose che non riguardano l'immagine (grafiche aggiuntive, "sopra la fascia"…):
  // il campionamento casuale del k-means darebbe colori diversi solo perché cambia il numero di pixel
  // progetto .francy riaperto: i colori calcolati allora (il k-means a campione darebbe toni un po' diversi)
  if (opts.centers && opts.centers.centers && opts.centers.centers.length) lastCenters = { key: opts.paletteKey, centers: opts.centers.centers, skin: opts.centers.skin || [] };
  const reuse = opts.paletteKey && lastCenters && lastCenters.key === opts.paletteKey;
  const skin = !reuse && opts.portrait ? skinMask(lab, kin, n, opts.seed || 1) : null;
  if (reuse) {
    centers = lastCenters.centers.map((c) => c.slice());
    skinSet = new Set(lastCenters.skin);
  } else if (skin && k >= 4) {
    const other = new Uint8Array(n);
    for (let i = 0; i < n; i++) other[i] = kin[i] && !skin[i] ? 1 : 0;
    centers = kmeans(lab, other, n, k - 3, opts.seed || 1);
    const sc = kmeans(lab, skin, n, 3, (opts.seed || 1) + 7);
    for (const c of sc) { skinSet.add(centers.length); centers.push(c); }
  } else {
    centers = kmeans(lab, kin, n, k, opts.seed || 1);
  }
  if (!reuse) lastCenters = { key: opts.paletteKey, centers: centers.map((c) => c.slice()), skin: [...skinSet] };
  // grafiche aggiuntive: i colori del disegno restano quelli dell'immagine; quelli della grafica si aggiungono
  // solo se nel disco non c'è già un colore simile (es. Poké Ball: rosso, bianco e nero di solito ci sono già)
  if (opts.ov && opts.ov.mask) {
    let cnt = 0;
    for (let i = 0; i < n; i++) if (opts.ov.mask[i]) cnt++;
    if (cnt > 50) {
      const extra = kmeans(lab, opts.ov.mask, n, Math.min(4, Math.max(1, Math.round(cnt / 2000))), (opts.seed || 1) + 13);
      for (const c of extra) {
        const near = centers.some((d) => (d[0] - c[0]) ** 2 + (d[1] - c[1]) ** 2 + (d[2] - c[2]) ** 2 < 15 * 15);
        if (!near) centers.push(c); // (un nero o un bianco aggiunto qui diventa poi IL nero / IL bianco del disco)
      }
      k = centers.length;
    }
  }

  // Bianco e nero sono le bobine fisse: si usano volentieri anche come colori del disegno.
  // Bianco: soglia larga (grigi chiarissimi, bianchi sporcati dai bordi o un po' rosati, denti, occhi).
  // Nero: tutti i colori quasi neri diventano IL nero delle linee, senza varianti.
  const chroma = (c) => Math.hypot(c[1], c[2]);
  const isWhiteC = (c) => c[0] > 74 && chroma(c) < 15;
  const isBlackC = (c) => c[0] < 18 || (c[0] < 27 && chroma(c) < 22);
  let whiteIdx = -1;
  const darkSet = new Set();
  centers.forEach((c, i) => {
    if (skinSet.has(i)) return; // i toni della pelle restano pelle anche se chiarissimi
    if (isWhiteC(c)) { if (whiteIdx < 0) whiteIdx = i; centers[i] = [98, 0, 0]; }
    else if (isBlackC(c)) { darkSet.add(i); centers[i] = [8, 0, 0]; }
  });
  if (whiteIdx < 0) {
    // nessun cluster bianco ma c'è del bianco (denti, occhi): aggiungo un bianco puro, è la bobina della base
    let tot = 0, wcount = 0;
    for (let i = 0; i < n; i++) {
      if (!kin[i]) continue;
      tot++;
      if (lab[i * 3] > 74 && Math.hypot(lab[i * 3 + 1], lab[i * 3 + 2]) < 15) wcount++;
    }
    if (wcount > tot * 0.0004) { centers.push([98, 0, 0]); whiteIdx = centers.length - 1; k = centers.length; }
  }

  let labels = new Uint8Array(n).fill(NONE);
  assign(lab, inside, labels, centers);

  // 3. Filtro di maggioranza: toglie i puntini isolati
  progress('Pulizia');
  for (let i = 0; i < 2; i++) labels = modeFilter(labels, size, k + 1);

  // Palette RGB (dalla media reale dei pixel di ogni cluster)
  let palette = centers.map((c) => lab2rgb(c[0], c[1], c[2]));
  let blackIdx = -1;

  const minAreaPx = Math.max(1, Math.round(opts.minAreaMm2 * ppmm * ppmm));

  if (outlines) {
    // Aree piccole -> assorbite dal vicino, poi linee nere tra le zone
    blackIdx = k;
    palette.push({ r: 20, g: 20, b: 20 });
    // le zone quasi nere del disegno usano lo stesso nero delle linee
    if (darkSet.size) for (let i = 0; i < n; i++) if (darkSet.has(labels[i])) labels[i] = blackIdx;
    mergeSmallRegions(labels, size, minAreaPx, k, whiteIdx, skinSet);
    progress('Contorni neri');
    drawOutlines(labels, inside, size, blackIdx, (opts.lineMm * ppmm) / 2, false, skinSet);
  } else {
    // Grafica con contorni già presenti: il cluster più scuro diventa il "nero"
    let darkest = 0;
    for (let i = 1; i < centers.length; i++) if (centers[i][0] < centers[darkest][0]) darkest = i;
    if (centers[darkest][0] < 30) {
      blackIdx = darkest;
      palette[darkest] = { r: 20, g: 20, b: 20 };
      // tutti i cluster quasi neri diventano lo stesso nero (niente filamenti sprecati)
      for (let i = 0; i < labels.length; i++) if (labels[i] !== NONE && (centers[labels[i]][0] < 22 || darkSet.has(labels[i]))) labels[i] = blackIdx;
      if (opts.thickenMm > 0) dilateLabel(labels, inside, size, blackIdx, opts.thickenMm * ppmm);
    }
    mergeSmallRegions(labels, size, minAreaPx, palette.length, whiteIdx, skinSet);
    // Immagini senza contorni (o con contorni solo su una parte): aggiungo il nero tra le zone colorate
    // che non ne hanno già, senza toccare quelli esistenti
    if (opts.addOutlines) {
      if (blackIdx < 0) { blackIdx = palette.length; palette.push({ r: 20, g: 20, b: 20 }); }
      progress('Contorni mancanti');
      drawOutlines(labels, inside, size, blackIdx, (opts.lineMm * ppmm) / 2, true, skinSet);
    }
  }

  // Zone colorate troppo strette per essere stampate -> nere (se c'è un nero) o al vicino
  if (blackIdx >= 0) {
    progress('Spessori minimi');
    openColored(labels, inside, size, blackIdx, (opts.minFeatureMm * ppmm) / 2);
    killSmallColored(labels, size, minAreaPx, blackIdx, whiteIdx, skinSet);
    // linee nere più sottili di una passata dell'ugello (~0,45 mm): non si stamperebbero bene -> colore vicino
    openBlack(labels, inside, size, blackIdx, 0.22 * ppmm);
  }

  // Volto riconosciuto (modalità ritratto): occhi e denti disegnati sempre, dopo tutti i filtri
  if (opts.face) {
    progress('Occhi e denti');
    if (whiteIdx < 0) { whiteIdx = palette.length; palette.push({ r: 250, g: 250, b: 250 }); }
    if (blackIdx < 0) { blackIdx = palette.length; palette.push({ r: 20, g: 20, b: 20 }); }
    drawFace(labels, lab, inside, size, ppmm, opts, whiteIdx, blackIdx, skinSet);
  }

  // Compatta la palette togliendo colori spariti
  const counts = new Uint32Array(palette.length);
  for (let i = 0; i < n; i++) if (labels[i] !== NONE) counts[labels[i]]++;
  const remap = new Uint8Array(256).fill(NONE);
  const newPal = [];
  palette.forEach((p, i) => { if (counts[i] > 0) { remap[i] = newPal.length; newPal.push({ ...p, area: counts[i] / (ppmm * ppmm), black: i === blackIdx, white: i === whiteIdx, skin: skinSet.has(i) }); } });
  for (let i = 0; i < n; i++) labels[i] = remap[labels[i]];
  palette = newPal;

  // 4. Sopra la fascia: fuori dal cerchio restano solo le zone toccate dal cliente (con il loro contorno nero)
  // colorazioni a mano (se la conversione è rifatta con le stesse impostazioni, es. "sopra la fascia")
  paintBase = labels.slice();
  penOut = null;
  if (opts.paints && opts.paints.length) applyPaints(labels, palette, size, ppmm, opts, opts.paints);

  let framePath = '', seedsOut = [], frameLabels = null;
  lastFull = null;
  if (opts.ov) {
    if (!palette.some((p) => p.black)) palette.push({ r: 20, g: 20, b: 20, area: 0, black: true, white: false, skin: false });
    lastFull = labels.slice();
    const o = applyOverflow(lastFull, palette, size, ppmm, opts, opts.ov.seeds || []);
    labels = o.labels; frameLabels = o.frameLabels; seedsOut = o.seeds;
  }

  // 5. Vettorializzazione
  progress('Vettorializzazione');
  const tr = traceWithFrame(labels, frameLabels, size, palette.length, opts);
  const layers = tr.layers;
  framePath = tr.framePath;

  return { labels, palette, layers, size, ppmm, framePath, ovSeeds: seedsOut, centers: { centers: lastCenters.centers, skin: lastCenters.skin } };
}

// ---------- sopra la fascia ----------
// Zona dell'asola in basso che resta libera: la "U" del contorno nero (semicerchio in alto, lati dritti fino al
// bordo) più un piccolo margine. dx, dy in pixel dal centro. Senza slotCy (vecchie pagine): striscia verticale.
function inSlot(dx, dy, ov) {
  const w = ov.slotHalf;
  if (ov.slotCy == null) return dy > 0 && Math.abs(dx) < w;
  if (dy >= ov.slotCy) return Math.abs(dx) < w;
  const ey = dy - ov.slotCy;
  return dx * dx + ey * ey < w * w;
}
// full: etichette su tutto il raster. Dentro il cerchio del disegno resta tutto; fuori (fino all'anello nero)
// restano solo le zone toccate (seeds, in mm) e un contorno nero di spessore pari alle linee del disegno,
// tranne la zona dell'asola in basso. Ritorna anche le etichette con la "zona cornice" (vedi frameLabelsOf).
function applyOverflow(full, palette, size, ppmm, opts, seedsMm) {
  const ov = opts.ov, n = size * size, cx = (size - 1) / 2;
  const sc = opts.scale ?? 1, off = opts.offset ?? 0;
  const blackIdx = palette.findIndex((p) => p.black);
  const { comp } = components(full, size);
  const toPx = (v) => (v - off) / sc;
  const sel = new Set(), seeds = [];
  // zone troppo grandi fuori dal cerchio = sfondo: riempirebbero la fascia, non le faccio uscire
  const ringPx = Math.PI * (ov.rKeep * ov.rKeep - ov.rArt * ov.rArt);
  const outerCount = new Map();
  {
    const rA2 = ov.rArt * ov.rArt, rK2 = ov.rKeep * ov.rKeep;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const i = y * size + x;
      if (full[i] === NONE) continue;
      const dx = x - cx, dy = y - cx, d2 = dx * dx + dy * dy;
      if (d2 > rA2 && d2 <= rK2) outerCount.set(comp[i], (outerCount.get(comp[i]) || 0) + 1);
    }
  }
  let tooBig = false;
  for (const [mx, my] of seedsMm) {
    const x = Math.round(toPx(mx)), y = Math.round(toPx(my));
    if (x < 0 || y < 0 || x >= size || y >= size) continue;
    // tocco su una linea nera: prendo la zona colorata più vicina (entro ~1,5 mm)
    let i = -1;
    const R = Math.ceil(1.5 * ppmm);
    for (let rr = 0; rr <= R && i < 0; rr++) {
      for (let yy = y - rr; yy <= y + rr && i < 0; yy++) for (let xx = x - rr; xx <= x + rr; xx++) {
        if (Math.max(Math.abs(xx - x), Math.abs(yy - y)) !== rr || xx < 0 || yy < 0 || xx >= size || yy >= size) continue;
        const j = yy * size + xx;
        if (full[j] !== NONE && full[j] !== blackIdx) { i = j; break; }
      }
    }
    if (i < 0 || sel.has(comp[i])) continue;
    if ((outerCount.get(comp[i]) || 0) > ringPx * 0.3) { tooBig = true; continue; }
    sel.add(comp[i]); seeds.push([mx, my]);
  }
  const isSel = new Uint8Array(n);
  if (sel.size) for (let i = 0; i < n; i++) if (full[i] !== NONE && sel.has(comp[i])) isSel[i] = 1;
  // il contorno nero si aggiunge solo alle parti dell'immagine toccate dal cliente: le grafiche aggiuntive hanno
  // già il loro bordo (disegnato nella grafica o regolato con il suo slider "Bordo"), niente bordo in più
  const dist = sel.size ? distanceFrom(isSel, size) : null;
  // grafiche aggiuntive: la loro sagoma esce sempre dal cerchio (fino all'anello nero)
  let anySel = sel.size > 0;
  if (ov.mask) for (let i = 0; i < n; i++) if (ov.mask[i] && full[i] !== NONE) { isSel[i] = 1; anySel = true; }
  // tratti di penna fuori dal cerchio: escono sempre (anche oltre il bordo della foto)
  if (penOut && penOut.length === n) for (let i = 0; i < n; i++) if (penOut[i] && full[i] !== NONE) { isSel[i] = 1; anySel = true; }
  const lineW = Math.max(1, opts.lineMm * ppmm);
  const labels = new Uint8Array(full);
  const rArt2 = ov.rArt * ov.rArt, rKeep2 = ov.rKeep * ov.rKeep;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = y * size + x;
    if (full[i] === NONE) continue;
    const dx = x - cx, dy = y - cx, d2 = dx * dx + dy * dy;
    if (d2 <= rArt2) continue;
    const slot = inSlot(dx, dy, ov);
    if (d2 > rKeep2 || slot || !anySel) { labels[i] = NONE; continue; }
    if (isSel[i]) continue;
    if (dist && dist[i] <= lineW) { labels[i] = blackIdx; continue; }
    labels[i] = NONE;
  }
  // aree aggiornate (contano solo i pixel stampati)
  const counts = new Uint32Array(palette.length);
  for (let i = 0; i < n; i++) if (labels[i] !== NONE) counts[labels[i]]++;
  palette.forEach((p, i) => { p.area = counts[i] / (ppmm * ppmm); });
  return { labels, fgPath: '', seeds, tooBig, frameLabels: anySel ? frameLabelsOf(labels, size, ov, palette.length) : null };
}

// Etichette con la "zona cornice" (tutto ciò che fuori dal cerchio del disegno NON è disegno) come colore in più:
// vettorializzata insieme al disegno, il suo bordo coincide al millesimo con quello delle parti che escono.
// L'app usa questa zona per ritagliare fascia, linea interna, scritte e asola (niente fessure, niente sovrapposizioni).
function frameLabelsOf(labels, size, ov, frameIdx) {
  const cx = (size - 1) / 2, rA2 = ov.rArt * ov.rArt;
  const out = new Uint8Array(labels);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = y * size + x, dx = x - cx, dy = y - cx;
    if (out[i] === NONE && dx * dx + dy * dy > rA2) out[i] = frameIdx;
  }
  return out;
}
// layers + percorso della zona cornice, in una sola vettorializzazione (stessi bordi)
function traceWithFrame(labels, frameLabels, size, ncolors, opts) {
  if (!frameLabels) return { layers: trace(labels, size, ncolors, opts), framePath: '' };
  const all = trace(frameLabels, size, ncolors + 1, opts);
  const framePath = all.pop();
  return { layers: all, framePath };
}

// ---------- giunture sfalsate ----------
// Layer INFERIORI del motivo: i pixel neri entro `grow` mm da un colore prendono quel colore (il più vicino), così il
// confine colore/nero sotto non è sotto quello del layer in alto e la luce non trova un passaggio dritto fino al
// bianco. Il nero non scende mai sotto `core` mm (linea singola stampabile): sulle linee sottili il colore entra meno,
// sotto `core` non entra per niente. NONE (fuori dal disegno) non conta.
function staggerLabels(labels, size, palette, mmPx, grow, core, blackList) {
  const n = size * size;
  // nero = la voce nera della palette e ogni altra voce che l'app indica come nera (bobina praticamente nera, es. ritocchi
  // con un'altra bobina nera): blackList arriva dall'app, che conosce le bobine vere
  const extra = new Set(blackList || []);
  const isBlk = palette.map((p, i) => !!p.black || extra.has(i));
  const out = labels.slice();
  if (!isBlk.some(Boolean) || !(grow > 0)) return out;
  const blk = (l) => l !== NONE && isBlk[l];
  const R = grow / mmPx, C = core / mmPx, INF = 1e9, S2 = Math.SQRT2;
  const D = new Float32Array(n), N = new Int16Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const l = labels[i];
    if (blk(l)) D[i] = INF;
    else if (l !== NONE) { D[i] = 0; N[i] = l; }
    else D[i] = INF; // fuori dal disegno: non è una sorgente
  }
  const relax = (i, j, w) => { if (blk(labels[i]) && D[j] + w < D[i]) { D[i] = D[j] + w; N[i] = N[j]; } };
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = y * size + x;
    if (!blk(labels[i])) continue;
    if (x > 0) relax(i, i - 1, 1);
    if (y > 0) { relax(i, i - size, 1); if (x > 0) relax(i, i - size - 1, S2); if (x < size - 1) relax(i, i - size + 1, S2); }
  }
  for (let y = size - 1; y >= 0; y--) for (let x = size - 1; x >= 0; x--) {
    const i = y * size + x;
    if (!blk(labels[i])) continue;
    if (x < size - 1) relax(i, i + 1, 1);
    if (y < size - 1) { relax(i, i + size, 1); if (x < size - 1) relax(i, i + size + 1, S2); if (x > 0) relax(i, i + size - 1, S2); }
  }
  // mezza larghezza locale della linea = massimo della distanza nei dintorni (filtro massimo separabile)
  const r = Math.ceil(R + C / 2 + 1);
  const Dm = new Float32Array(n);
  for (let i = 0; i < n; i++) Dm[i] = blk(labels[i]) && D[i] < INF ? D[i] : 0;
  const H1 = new Float32Array(n), H = new Float32Array(n);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let m = 0;
    for (let k = Math.max(0, x - r); k <= Math.min(size - 1, x + r); k++) { const v = Dm[y * size + k]; if (v > m) m = v; }
    H1[y * size + x] = m;
  }
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let m = 0;
    for (let k = Math.max(0, y - r); k <= Math.min(size - 1, y + r); k++) { const v = H1[k * size + x]; if (v > m) m = v; }
    H[y * size + x] = m;
  }
  for (let i = 0; i < n; i++) {
    if (!blk(labels[i]) || N[i] < 0) continue;
    const d = D[i];
    if (d <= R + 1e-6 && d <= H[i] - C / 2 + 1e-6) out[i] = N[i];
  }
  return out;
}

// ---------- colora a mano ----------
// paints: [{ x, y (mm), to (indice della palette) }]: la zona toccata (tocco su una linea nera = zona colorata più
// vicina) prende il colore "to". Zone vicine dello stesso colore senza linea in mezzo diventano una zona sola.
// Le zone sono quelle della conversione di partenza (base): anche dopo "svuota i colori" il pennello riempie
// la zona come era disegnata, non tutto il bianco unito.
function applyPaints(labs, palette, size, ppmm, opts, paints, base = labs.slice()) {
  const sc = opts.scale ?? 1, off = opts.offset ?? 0, toPx = (v) => Math.round((v - off) / sc);
  penOut = null;
  const blackIdx = palette.findIndex((p) => p.black);
  // zone del secchiello: quelle della conversione di partenza (così dopo "svuota i colori" si riempie la zona com'era
  // disegnata), ma divise anche da quello che è fatto a mano: ogni tratto di penna (di qualsiasi colore) è una zona sua e
  // fa da bordo, e anche le zone riempite di nero. Un'area chiusa a mano si riempie da sola; un tratto non viene coperto
  // dal secchiello (toccando il tratto si ricolora solo lui).
  const penMask = new Uint8Array(labs.length);
  let comp = null, zones = base;
  const zonesWithPen = () => {
    const z = base.slice();
    for (let i = 0; i < z.length; i++) {
      if (z[i] === NONE && !penMask[i]) continue;
      if (labs[i] === blackIdx && blackIdx >= 0) z[i] = blackIdx;          // nero (contorni, penna o secchiello nero)
      else if (penMask[i]) z[i] = 128 + labs[i];                            // tratto colorato: zona a parte
    }
    return z;
  };
  for (const pt of paints) {
    if (!(pt.to >= 0 && pt.to < 250)) continue;
    // colore nuovo preso dal catalogo: voce in più nella palette (il colore vero lo decide l'app)
    while (palette.length <= pt.to) {
      const h = /^#[0-9a-f]{6}$/i.test(pt.hex || '') ? parseInt(pt.hex.slice(1), 16) : 0x808080;
      palette.push({ r: h >> 16, g: (h >> 8) & 255, b: h & 255, area: 0, black: false, white: !!pt.clear, skin: false });
    }
    // "svuota i colori": tutto ciò che non è nero diventa il colore "to" (il bianco)
    if (pt.clear) { for (let i = 0; i < labs.length; i++) if (labs[i] !== NONE && labs[i] !== blackIdx) labs[i] = pt.to; continue; }
    // penna: tratto a mano libera (punti in mm, spessore w in mm) disegnato direttamente nelle zone
    if (pt.pen) {
      penStroke(labs, size, pt, sc, off, opts.ov, penMask);
      comp = null; // nuovo tratto: le zone vanno ricalcolate prima del prossimo secchiello
      continue;
    }
    const x = toPx(pt.x), y = toPx(pt.y), R = Math.ceil(1.5 * ppmm);
    let at = -1;
    for (let rr = 0; rr <= R && at < 0; rr++) for (let yy = y - rr; yy <= y + rr && at < 0; yy++) for (let xx = x - rr; xx <= x + rr; xx++) {
      if (Math.max(Math.abs(xx - x), Math.abs(yy - y)) !== rr || xx < 0 || yy < 0 || xx >= size || yy >= size) continue;
      const j = yy * size + xx;
      if (!comp) { zones = zonesWithPen(); comp = components(zones, size).comp; }
      if (zones[j] !== NONE && zones[j] !== blackIdx) { at = j; break; }
    }
    if (at < 0) continue;
    const c = comp[at];
    for (let i = 0; i < labs.length; i++) if (comp[i] === c && labs[i] !== NONE) labs[i] = pt.to;
    if (pt.to === blackIdx) comp = null; // zona riempita di nero: anche lei fa da bordo
  }
  // puntini di colore vecchio rimasti attaccati ai tratti di penna (tra il tratto e un altro colore, o tra un tratto e
  // l'altro): le isolette più piccole dell'area minima del disegno che toccano un tratto prendono il colore del tratto
  if (penMask.some((v) => v)) {
    const minPx = Math.max(2, Math.round((opts.minAreaMm2 || 1) * ppmm * ppmm));
    const { comp: cc, comps } = components(labs, size);
    // pixel delle sole isolette piccole, raccolti in un passaggio
    const px = new Map();
    for (let i = 0; i < labs.length; i++) {
      const k = cc[i];
      if (k < 0 || comps[k].area >= minPx) continue;
      if (!px.has(k)) px.set(k, []);
      px.get(k).push(i);
    }
    for (const [k, list] of px) {
      if (list.some((j) => penMask[j])) continue; // è (parte di) un tratto: resta
      // tocca un tratto? colore del tratto più presente intorno all'isoletta
      const votes = new Map();
      for (const j of list) {
        const x = j % size, y = (j / size) | 0;
        for (const q of [x > 0 ? j - 1 : -1, x < size - 1 ? j + 1 : -1, y > 0 ? j - size : -1, y < size - 1 ? j + size : -1]) {
          if (q >= 0 && penMask[q] && cc[q] !== k && labs[q] !== NONE) votes.set(labs[q], (votes.get(labs[q]) || 0) + 1);
        }
      }
      if (!votes.size) continue;
      const to = [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0];
      for (const j of list) labs[j] = to;
    }
  }
  // le grafiche aggiuntive protette (🔒, il predefinito) stanno sopra tutto, anche sopra secchiello, penna e
  // "svuota i colori": dove c'è una di loro (sagoma + 1 px per il suo contorno) torna la conversione di partenza
  const mask = opts.ov && opts.ov.lock;
  if (mask && mask.length === labs.length) {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const i = y * size + x;
      if (labs[i] === base[i]) continue;
      if (mask[i] || (x > 0 && mask[i - 1]) || (x < size - 1 && mask[i + 1]) || (y > 0 && mask[i - size]) || (y < size - 1 && mask[i + size])) labs[i] = base[i];
    }
  }
}
// Con "sopra la fascia" (ov) la penna disegna anche fuori dal cerchio, fino all'anello nero esterno (asola esclusa),
// pure dove la foto non arriva: quei pixel vanno in penOut e applyOverflow li tiene sempre.
function penStroke(labs, size, pt, sc, off, ov, mark) {
  const pxPerMm = 1 / sc;
  const cx = (size - 1) / 2, rA2 = ov ? ov.rArt * ov.rArt : 0, rK2 = ov ? ov.rKeep * ov.rKeep : 0;
  const ring = (xx, yy) => {
    const dx = xx - cx, dy = yy - cx, d2 = dx * dx + dy * dy;
    return d2 > rA2 && d2 <= rK2 && !inSlot(dx, dy, ov);
  };
  const r = Math.max(0.5, (pt.w / 2) * pxPerMm);
  const R = Math.ceil(r), r2 = r * r;
  const disk = [];
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) if (dx * dx + dy * dy <= r2) disk.push(dy * size + dx, dx, dy);
  const stamp = (fx, fy) => {
    const x = Math.round(fx), y = Math.round(fy);
    for (let k = 0; k < disk.length; k += 3) {
      const xx = x + disk[k + 1], yy = y + disk[k + 2];
      if (xx < 0 || yy < 0 || xx >= size || yy >= size) continue;
      const j = yy * size + xx;
      if (ov && ring(xx, yy)) {
        labs[j] = pt.to;
        if (!penOut) penOut = new Uint8Array(size * size);
        penOut[j] = 1;
        if (mark) mark[j] = 1;
      } else if (labs[j] !== NONE) { labs[j] = pt.to; if (mark) mark[j] = 1; }
    }
  };
  const P = (pt.pts || []).map(([x, y]) => [(x - off) / sc, (y - off) / sc]);
  if (!P.length) return;
  stamp(P[0][0], P[0][1]);
  const step = Math.max(0.5, r / 2);
  for (let i = 1; i < P.length; i++) {
    const [ax, ay] = P[i - 1], [bx, by] = P[i], L = Math.hypot(bx - ax, by - ay), n = Math.ceil(L / step);
    for (let s = 1; s <= n; s++) stamp(ax + (bx - ax) * s / n, ay + (by - ay) * s / n);
  }
}

// Rifà tutte le colorazioni a mano dalla conversione di partenza (serve anche per "Annulla")
function repaint(paints) {
  if (!paintBase) throw new Error('colora a mano: manca la conversione');
  const { palette: pal, size, ppmm, opts } = last;
  const palette = pal.map((p) => ({ ...p }));
  const labs = new Uint8Array(paintBase);
  applyPaints(labs, palette, size, ppmm, opts, paints, paintBase);
  last.opts = { ...opts, paints };
  if (opts.ov) {
    lastFull = labs;
    const seeds = opts.ov.seeds || [];
    const o = applyOverflow(lastFull, palette, size, ppmm, last.opts, seeds);
    const tr = traceWithFrame(o.labels, o.frameLabels, size, palette.length, last.opts);
    return { labels: o.labels, palette, layers: tr.layers, size, ppmm, framePath: tr.framePath, ovSeeds: seeds, merged: true, keep: true };
  }
  const counts = new Uint32Array(palette.length);
  for (let i = 0; i < labs.length; i++) if (labs[i] !== NONE) counts[labs[i]]++;
  palette.forEach((p, i) => { p.area = counts[i] / (ppmm * ppmm); });
  return { labels: labs, palette, layers: trace(labs, size, palette.length, opts), size, ppmm, framePath: '', ovSeeds: [], merged: true, keep: true };
}

// Tocco sull'anteprima: aggiunge la zona toccata, o la toglie se era già fuori. Rifà solo il taglio.
function overflowAgain(toggle, seedsIn) {
  if (!lastFull || !last.opts.ov) throw new Error('sopra la fascia: manca la conversione');
  const { palette: pal, size, ppmm, opts } = last;
  const palette = pal.map((p) => ({ ...p }));
  let seeds = (seedsIn || last.opts.ov.seeds || []).slice();
  if (toggle) {
    const sc = opts.scale ?? 1, off = opts.offset ?? 0, toPx = (v) => Math.round((v - off) / sc);
    const { comp } = components(lastFull, size);
    const blackIdx = palette.findIndex((p) => p.black);
    const at = (m) => {
      const x = toPx(m[0]), y = toPx(m[1]), R = Math.ceil(1.5 * ppmm);
      for (let rr = 0; rr <= R; rr++) for (let yy = y - rr; yy <= y + rr; yy++) for (let xx = x - rr; xx <= x + rr; xx++) {
        if (Math.max(Math.abs(xx - x), Math.abs(yy - y)) !== rr || xx < 0 || yy < 0 || xx >= size || yy >= size) continue;
        const j = yy * size + xx;
        if (lastFull[j] !== NONE && lastFull[j] !== blackIdx) return j;
      }
      return -1;
    };
    const ti = at(toggle);
    if (ti >= 0) {
      const c = comp[ti], before = seeds.length;
      seeds = seeds.filter((m) => { const i = at(m); return i < 0 || comp[i] !== c; });
      if (seeds.length === before) seeds.push(toggle);
    }
  }
  last.opts = { ...opts, ov: { ...opts.ov, seeds } };
  const o = applyOverflow(lastFull, palette, size, ppmm, last.opts, seeds);
  const tr = traceWithFrame(o.labels, o.frameLabels, size, palette.length, last.opts);
  // la zona toccata non arriva fuori dal cerchio? (nessun pixel tenuto oltre il cerchio del disegno)
  let out = 0;
  if (o.frameLabels) { const cx = (size - 1) / 2, rA2 = last.opts.ov.rArt ** 2; for (let i = 0; i < o.labels.length && !out; i++) { if (o.labels[i] === NONE) continue; const x = i % size, y = (i / size) | 0; if ((x - cx) ** 2 + (y - cx) ** 2 > rA2) out = 1; } }
  return { labels: o.labels, palette, layers: tr.layers, size, ppmm, framePath: tr.framePath, ovSeeds: o.seeds, ovTooBig: o.tooBig, ovNoOut: !!toggle && o.seeds.length > (seedsIn || []).length && !out, merged: true, keep: true };
}

// ---------- colore ----------
function srgb2lin(c) { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
function lin2srgb(c) { c = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055; return Math.max(0, Math.min(255, Math.round(c * 255))); }
function rgb2lab(r, g, b) {
  r = srgb2lin(r); g = srgb2lin(g); b = srgb2lin(b);
  let x = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047;
  let y = r * 0.2126 + g * 0.7152 + b * 0.0722;
  let z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  x = f(x); y = f(y); z = f(z);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
function lab2rgb(L, a, b) {
  let y = (L + 16) / 116, x = a / 500 + y, z = y - b / 200;
  const f = (t) => (t * t * t > 0.008856 ? t * t * t : (t - 16 / 116) / 7.787);
  x = f(x) * 0.95047; y = f(y); z = f(z) * 1.08883;
  return {
    r: lin2srgb(x * 3.2406 + y * -1.5372 + z * -0.4986),
    g: lin2srgb(x * -0.9689 + y * 1.8758 + z * 0.0415),
    b: lin2srgb(x * 0.0557 + y * -0.204 + z * 1.057),
  };
}

function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// Zone diverse finite sulla stessa bobina (es. due toni di pelle): diventano una zona sola e si ritraccia,
// così non restano bordi interni. merge[i] = indice della zona in cui confluisce la zona i.
function mergeColors(merge) {
  const { labels: src, palette: pal, size, ppmm, opts } = last;
  const labels = new Uint8Array(src);
  const remap = new Uint8Array(256).fill(NONE), newPal = [];
  pal.forEach((p, i) => { if (merge[i] === i) { remap[i] = newPal.length; newPal.push({ ...p }); } });
  pal.forEach((p, i) => {
    if (merge[i] === i) return;
    const t = newPal[remap[merge[i]]];
    remap[i] = remap[merge[i]];
    t.area += p.area; t.skin = t.skin || p.skin;
  });
  for (let i = 0; i < labels.length; i++) if (labels[i] !== NONE) labels[i] = remap[labels[i]];
  if (lastFull) for (let i = 0; i < lastFull.length; i++) if (lastFull[i] !== NONE) lastFull[i] = remap[lastFull[i]];
  if (paintBase) for (let i = 0; i < paintBase.length; i++) if (paintBase[i] !== NONE) paintBase[i] = remap[paintBase[i]];
  const frameLabels = opts.ov && last.framePath ? frameLabelsOf(labels, size, opts.ov, newPal.length) : null;
  const tr = traceWithFrame(labels, frameLabels, size, newPal.length, opts);
  return { labels, palette: newPal, layers: tr.layers, size, ppmm, merged: true, framePath: tr.framePath, ovSeeds: last.ovSeeds || [] };
}

function kmeans(lab, inside, n, k, seed) {
  const rand = rng(seed);
  // campione
  const idx = [];
  for (let i = 0; i < n; i++) if (inside[i]) idx.push(i);
  const S = Math.min(30000, idx.length);
  const sample = new Float32Array(S * 3);
  for (let s = 0; s < S; s++) {
    const i = idx[Math.floor(rand() * idx.length)];
    sample[s * 3] = lab[i * 3]; sample[s * 3 + 1] = lab[i * 3 + 1]; sample[s * 3 + 2] = lab[i * 3 + 2];
  }
  // k-means++
  const centers = [];
  let s0 = Math.floor(rand() * S);
  centers.push([sample[s0 * 3], sample[s0 * 3 + 1], sample[s0 * 3 + 2]]);
  const d = new Float32Array(S).fill(Infinity);
  while (centers.length < k) {
    const c = centers[centers.length - 1];
    let sum = 0;
    for (let s = 0; s < S; s++) {
      const dd = dist2(sample, s, c);
      if (dd < d[s]) d[s] = dd;
      sum += d[s];
    }
    let t = rand() * sum, pick = 0;
    for (let s = 0; s < S; s++) { t -= d[s]; if (t <= 0) { pick = s; break; } }
    centers.push([sample[pick * 3], sample[pick * 3 + 1], sample[pick * 3 + 2]]);
  }
  // Lloyd
  const asg = new Uint8Array(S);
  for (let it = 0; it < 20; it++) {
    const acc = centers.map(() => [0, 0, 0, 0]);
    for (let s = 0; s < S; s++) {
      let best = 0, bd = Infinity;
      for (let j = 0; j < k; j++) { const dd = dist2(sample, s, centers[j]); if (dd < bd) { bd = dd; best = j; } }
      asg[s] = best;
      const a = acc[best]; a[0] += sample[s * 3]; a[1] += sample[s * 3 + 1]; a[2] += sample[s * 3 + 2]; a[3]++;
    }
    let moved = 0;
    for (let j = 0; j < k; j++) {
      const a = acc[j];
      if (a[3] === 0) continue;
      const nc = [a[0] / a[3], a[1] / a[3], a[2] / a[3]];
      moved += Math.abs(nc[0] - centers[j][0]) + Math.abs(nc[1] - centers[j][1]) + Math.abs(nc[2] - centers[j][2]);
      centers[j] = nc;
    }
    if (moved < 0.5) break;
  }
  return centers;
}
function dist2(arr, s, c) { const a = arr[s * 3] - c[0], b = arr[s * 3 + 1] - c[1], d = arr[s * 3 + 2] - c[2]; return a * a + b * b + d * d; }

function assign(lab, inside, labels, centers) {
  const n = labels.length;
  for (let i = 0; i < n; i++) {
    if (!inside[i]) continue;
    let best = 0, bd = Infinity;
    for (let j = 0; j < centers.length; j++) {
      const a = lab[i * 3] - centers[j][0], b = lab[i * 3 + 1] - centers[j][1], d = lab[i * 3 + 2] - centers[j][2];
      const dd = a * a + b * b + d * d;
      if (dd < bd) { bd = dd; best = j; }
    }
    labels[i] = best;
  }
}

// ---------- filtri ----------
function boxBlur(src, size, rad) {
  const out = new Uint8ClampedArray(src.length);
  const tmp = new Float32Array(src.length);
  const w = 2 * rad + 1;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) for (let c = 0; c < 3; c++) {
    let s = 0;
    for (let k = -rad; k <= rad; k++) { const xx = Math.min(size - 1, Math.max(0, x + k)); s += src[(y * size + xx) * 4 + c]; }
    tmp[(y * size + x) * 4 + c] = s / w;
  }
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    for (let c = 0; c < 3; c++) {
      let s = 0;
      for (let k = -rad; k <= rad; k++) { const yy = Math.min(size - 1, Math.max(0, y + k)); s += tmp[(yy * size + x) * 4 + c]; }
      out[(y * size + x) * 4 + c] = s / w;
    }
    out[(y * size + x) * 4 + 3] = 255;
  }
  return out;
}

function kuwahara(src, size, r) {
  const W = size + 1;
  const I = [new Float64Array(W * W), new Float64Array(W * W), new Float64Array(W * W), new Float64Array(W * W), new Float64Array(W * W)];
  for (let y = 0; y < size; y++) {
    const rs = [0, 0, 0, 0, 0];
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const R = src[i], G = src[i + 1], B = src[i + 2], L = 0.299 * R + 0.587 * G + 0.114 * B;
      rs[0] += R; rs[1] += G; rs[2] += B; rs[3] += L; rs[4] += L * L;
      const o = (y + 1) * W + x + 1;
      for (let c = 0; c < 5; c++) I[c][o] = I[c][o - W] + rs[c];
    }
  }
  const box = (c, x0, y0, x1, y1) => I[c][y1 * W + x1] - I[c][y0 * W + x1] - I[c][y1 * W + x0] + I[c][y0 * W + x0];
  const out = new Uint8ClampedArray(src.length);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let best = Infinity, bx0 = 0, by0 = 0, bx1 = 0, by1 = 0;
    for (let q = 0; q < 4; q++) {
      const x0 = Math.max(0, q & 1 ? x : x - r), x1 = Math.min(size, (q & 1 ? x + r : x) + 1);
      const y0 = Math.max(0, q & 2 ? y : y - r), y1 = Math.min(size, (q & 2 ? y + r : y) + 1);
      const nn = (x1 - x0) * (y1 - y0);
      const m = box(3, x0, y0, x1, y1) / nn;
      const v = box(4, x0, y0, x1, y1) / nn - m * m;
      if (v < best) { best = v; bx0 = x0; by0 = y0; bx1 = x1; by1 = y1; }
    }
    const nn = (bx1 - bx0) * (by1 - by0), o = (y * size + x) * 4;
    out[o] = box(0, bx0, by0, bx1, by1) / nn;
    out[o + 1] = box(1, bx0, by0, bx1, by1) / nn;
    out[o + 2] = box(2, bx0, by0, bx1, by1) / nn;
    out[o + 3] = 255;
  }
  return out;
}

function modeFilter(labels, size, k) {
  const out = new Uint8Array(labels);
  const cnt = new Uint16Array(256);
  for (let y = 1; y < size - 1; y++) for (let x = 1; x < size - 1; x++) {
    const i = y * size + x;
    if (labels[i] === NONE) continue;
    let best = labels[i], bc = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const l = labels[i + dy * size + dx];
      if (l === NONE) continue;
      const c = ++cnt[l];
      if (c > bc) { bc = c; best = l; }
    }
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) cnt[labels[i + dy * size + dx]] = 0;
    if (bc >= 5) out[i] = best;
  }
  return out;
}

// Componenti connesse (4-connettività). Ritorna array comp id e lista info.
function components(labels, size) {
  const n = labels.length;
  const comp = new Int32Array(n).fill(-1);
  const comps = [];
  const stack = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (comp[i] !== -1 || labels[i] === NONE) continue;
    const l = labels[i], id = comps.length;
    let sp = 0, area = 0;
    stack[sp++] = i; comp[i] = id;
    while (sp) {
      const p = stack[--sp]; area++;
      const x = p % size, y = (p / size) | 0;
      if (x > 0 && comp[p - 1] === -1 && labels[p - 1] === l) { comp[p - 1] = id; stack[sp++] = p - 1; }
      if (x < size - 1 && comp[p + 1] === -1 && labels[p + 1] === l) { comp[p + 1] = id; stack[sp++] = p + 1; }
      if (y > 0 && comp[p - size] === -1 && labels[p - size] === l) { comp[p - size] = id; stack[sp++] = p - size; }
      if (y < size - 1 && comp[p + size] === -1 && labels[p + size] === l) { comp[p + size] = id; stack[sp++] = p + size; }
    }
    comps.push({ label: l, area });
  }
  return { comp, comps };
}

// ---------- occhi e denti dal riconoscimento del volto ----------
// opts.face: { eyes: [{ poly, corners: [a, b], iris: { x, y, r } }], mouth: poly } in pixel dell'immagine di lavoro.
// Occhio: la palpebra viene un po' aperta (altezza minima stampabile), dentro bianco, iride nera, contorno nero.
// Bocca: dentro le labbra i pixel chiari diventano denti bianchi, quelli molto scuri nero.
function drawFace(labels, lab, inside, size, ppmm, opts, whiteIdx, blackIdx, skinSet) {
  const set = (i, l) => { if (inside[i]) labels[i] = l; };
  for (const eye of opts.face.eyes || []) {
    const [A, B] = eye.corners;
    const cx = (A[0] + B[0]) / 2, cy = (A[1] + B[1]) / 2;
    const len = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1;
    const u = [(B[0] - A[0]) / len, (B[1] - A[1]) / len];
    let up = [-u[1], u[0]];
    if (up[1] > 0) up = [-up[0], -up[1]];                          // "su" nell'immagine (y verso il basso)
    let bmin = 0, bmax = 0;
    for (const p of eye.poly) { const bb = (p[0] - cx) * up[0] + (p[1] - cy) * up[1]; bmin = Math.min(bmin, bb); bmax = Math.max(bmax, bb); }
    const h = bmax - bmin, minH = 1.5 * ppmm;                     // solo il minimo per poterlo stampare
    const fy = Math.max(1, minH / Math.max(h, 0.5));
    const poly = eye.poly.map((p) => {
      const a = (p[0] - cx) * u[0] + (p[1] - cy) * u[1], bb = (p[0] - cx) * up[0] + (p[1] - cy) * up[1];
      return [cx + u[0] * a + up[0] * bb * fy, cy + u[1] * a + up[1] * bb * fy];
    });
    const inEye = polyMask(poly, size);
    // iride: il suo colore vero (la zona più presente lì, escluse pelle e bianco), pupilla nera al centro
    const ir = eye.iris;
    const R = Math.max(ir ? ir.r : 0, 0.45 * ppmm);
    const ix = ir ? ir.x : cx, iy = ir ? ir.y : cy;
    const votes = new Map();
    const Ls = [];
    for (let i = 0; i < inEye.length; i++) {
      if (!inEye[i]) continue;
      Ls.push(lab[i * 3]);
      const x = (i % size) + 0.5, y = ((i / size) | 0) + 0.5;
      const l = labels[i];
      if ((x - ix) ** 2 + (y - iy) ** 2 <= R * R && l !== whiteIdx && l !== NONE && !(skinSet && skinSet.has(l))) votes.set(l, (votes.get(l) || 0) + 1);
    }
    let irisL = blackIdx, bestV = 0;
    for (const [l, v] of votes) if (v > bestV) { bestV = v; irisL = l; }
    const thr = Ls.length ? otsu(Ls) : 60;                         // chiaro = bianco dell'occhio
    const P = R * (irisL === blackIdx ? 1 : 0.42);
    const hl = R * 0.22, hx = ix + R * 0.3, hy = iy - R * 0.3;
    const showHl = hl >= 0.3 * ppmm;
    for (let i = 0; i < inEye.length; i++) {
      if (!inEye[i]) continue;
      const x = (i % size) + 0.5, y = ((i / size) | 0) + 0.5;
      const d2 = (x - ix) ** 2 + (y - iy) ** 2;
      if (showHl && (x - hx) ** 2 + (y - hy) ** 2 <= hl * hl) set(i, whiteIdx);
      else if (d2 <= P * P) set(i, blackIdx);
      else if (d2 <= R * R) set(i, irisL);
      else if (lab[i * 3] > thr - 4 || fy > 1.05) set(i, whiteIdx); // bianco solo dov'è chiaro (o dove ho dovuto aprire)
    }
    // linea delle ciglia: solo sopra, sottile
    const lw = Math.max(1, 0.35 * ppmm);
    const ring = distanceFrom(inEye, size);
    for (let i = 0; i < ring.length; i++) {
      if (inEye[i] || ring[i] > lw) continue;
      const x = (i % size) + 0.5, y = ((i / size) | 0) + 0.5;
      if ((x - cx) * up[0] + (y - cy) * up[1] > 0) set(i, blackIdx);
    }
  }
  const mouth = opts.face.mouth;
  if (mouth && mouth.length > 2) {
    const inM = polyMask(mouth, size);
    const Ls = [];
    for (let i = 0; i < inM.length; i++) if (inM[i]) Ls.push(lab[i * 3]);
    if (Ls.length > 2 * ppmm * ppmm) {                             // bocca aperta (almeno ~2 mm²)
      const thr = otsu(Ls);
      for (let i = 0; i < inM.length; i++) {
        if (!inM[i]) continue;
        const L = lab[i * 3];
        if (L > thr && L > 45) set(i, whiteIdx);
        else if (L < 35) set(i, blackIdx);
      }
    }
  }
}
function polyMask(poly, size) {
  const m = new Uint8Array(size * size);
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of poly) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
  x0 = Math.max(0, Math.floor(x0)); x1 = Math.min(size - 1, Math.ceil(x1)); y0 = Math.max(0, Math.floor(y0)); y1 = Math.min(size - 1, Math.ceil(y1));
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const px = x + 0.5, py = y + 0.5;
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) c = !c;
    }
    if (c) m[y * size + x] = 1;
  }
  return m;
}
function otsu(vals) {
  const hist = new Float64Array(101);
  for (const v of vals) hist[Math.max(0, Math.min(100, Math.round(v)))]++;
  const tot = vals.length;
  let sum = 0; for (let t = 0; t <= 100; t++) sum += t * hist[t];
  let sB = 0, wB = 0, best = 0, thr = 50;
  for (let t = 0; t <= 100; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = tot - wB; if (!wF) break;
    sB += t * hist[t];
    const mB = sB / wB, mF = (sum - sB) / wF, between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; thr = t; }
  }
  return thr;
}

// Soglia di area minima per ogni regione:
// - bianco (denti, occhi): un quarto
// - ritratto: macchie di pelle più grandi del normale vengono assorbite (niente chiazze sul viso),
//   mentre i dettagli circondati dalla pelle (occhi, sopracciglia, narici, bocca) restano anche se piccoli
function regionThresholds(labels, size, comp, comps, minArea, whiteIdx, skinSet) {
  const th = comps.map((c) => (c.label === whiteIdx ? minArea / 4 : minArea));
  if (!skinSet || !skinSet.size) return th;
  const border = new Float32Array(comps.length), touchSkin = new Float32Array(comps.length);
  const n = labels.length;
  for (let i = 0; i < n; i++) {
    const c = comp[i];
    if (c < 0) continue;
    const x = i % size;
    for (const j of [x > 0 ? i - 1 : -1, x < size - 1 ? i + 1 : -1, i - size, i + size]) {
      if (j < 0 || j >= n || comp[j] === c || labels[j] === NONE) continue;
      border[c]++;
      if (skinSet.has(labels[j])) touchSkin[c]++;
    }
  }
  comps.forEach((c, i) => {
    if (skinSet.has(c.label)) th[i] = minArea * 2.5;
    else if (border[i] && touchSkin[i] / border[i] > 0.6) th[i] = Math.min(th[i], minArea / 3);
  });
  return th;
}

// Pelle: pixel color pelle vicini al tono di pelle principale (che deve occupare almeno il 6% del disco).
// Ritorna la maschera oppure null se nell'immagine non c'è abbastanza pelle.
function skinMask(lab, inside, n, seed) {
  const like = new Uint8Array(n);
  let tot = 0, cnt = 0;
  for (let i = 0; i < n; i++) {
    if (!inside[i]) continue;
    tot++;
    const L = lab[i * 3], a = lab[i * 3 + 1], b = lab[i * 3 + 2];
    const ch = Math.hypot(a, b), h = Math.atan2(b, a) * 180 / Math.PI;
    if (L > 25 && L < 96 && ch > 7 && ch < 60 && h > 15 && h < 85) { like[i] = 1; cnt++; }
  }
  if (cnt < tot * 0.06) return null;
  // il tono principale: il gruppo più numeroso tra quelli abbastanza chiari (i capelli castani sono più scuri)
  const cs = kmeans(lab, like, n, 3, seed);
  const sizes = cs.map(() => 0);
  for (let i = 0; i < n; i++) {
    if (!like[i]) continue;
    let best = 0, bd = Infinity;
    cs.forEach((c, j) => { const d = dist2(lab, i, c); if (d < bd) { bd = d; best = j; } });
    sizes[best]++;
  }
  let main = -1;
  cs.forEach((c, j) => { if (c[0] > 40 && (main < 0 || sizes[j] > sizes[main])) main = j; });
  if (main < 0) return null;
  const m = cs[main], mask = new Uint8Array(n);
  let sk = 0;
  for (let i = 0; i < n; i++) {
    if (like[i] && dist2(lab, i, m) < 30 * 30 && lab[i * 3] > m[0] - 32) { mask[i] = 1; sk++; }
  }
  return sk >= tot * 0.06 ? mask : null;
}

// Le regioni sotto soglia prendono il colore del vicino con cui confinano di più
// (le zone bianche – denti, occhi – restano anche se piccole: soglia a un quarto)
function mergeSmallRegions(labels, size, minArea, k, whiteIdx = -1, skinSet = null) {
  for (let pass = 0; pass < 3; pass++) {
    const { comp, comps } = components(labels, size);
    const th = regionThresholds(labels, size, comp, comps, minArea, whiteIdx, skinSet);
    const small = comps.map((c, i) => c.area < th[i]);
    if (!small.some(Boolean)) return;
    const votes = new Map();
    const n = labels.length;
    for (let i = 0; i < n; i++) {
      const c = comp[i];
      if (c < 0 || !small[c]) continue;
      const x = i % size;
      const nb = [x > 0 ? i - 1 : -1, x < size - 1 ? i + 1 : -1, i - size, i + size];
      for (const j of nb) {
        if (j < 0 || j >= n || labels[j] === NONE || comp[j] === c) continue;
        let v = votes.get(c); if (!v) votes.set(c, (v = new Map()));
        // preferisci vicini grandi
        const w = small[comp[j]] ? 0.1 : 1;
        v.set(labels[j], (v.get(labels[j]) || 0) + w);
      }
    }
    const target = new Int16Array(comps.length).fill(-1);
    for (const [c, v] of votes) { let best = -1, bv = -1; for (const [l, w] of v) if (w > bv) { bv = w; best = l; } target[c] = best; }
    let changed = false;
    for (let i = 0; i < n; i++) { const c = comp[i]; if (c >= 0 && target[c] >= 0) { labels[i] = target[c]; changed = true; } }
    if (!changed) return;
  }
}

// Distanza (chamfer 3-4, in pixel) dai pixel "seed"
function distanceFrom(isSeed, size) {
  const n = size * size, INF = 1e9;
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) d[i] = isSeed[i] ? 0 : INF;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = y * size + x; let v = d[i];
    if (x > 0) v = Math.min(v, d[i - 1] + 3);
    if (y > 0) {
      v = Math.min(v, d[i - size] + 3);
      if (x > 0) v = Math.min(v, d[i - size - 1] + 4);
      if (x < size - 1) v = Math.min(v, d[i - size + 1] + 4);
    }
    d[i] = v;
  }
  for (let y = size - 1; y >= 0; y--) for (let x = size - 1; x >= 0; x--) {
    const i = y * size + x; let v = d[i];
    if (x < size - 1) v = Math.min(v, d[i + 1] + 3);
    if (y < size - 1) {
      v = Math.min(v, d[i + size] + 3);
      if (x < size - 1) v = Math.min(v, d[i + size + 1] + 4);
      if (x > 0) v = Math.min(v, d[i + size - 1] + 4);
    }
    d[i] = v;
  }
  for (let i = 0; i < n; i++) d[i] /= 3;
  return d;
}

// (in modalità ritratto niente linee tra due toni della pelle: sembrerebbero cicatrici)
function drawOutlines(labels, inside, size, blackIdx, halfWidthPx, skipBlack, skinSet = null) {
  const n = labels.length;
  const edge = new Uint8Array(n);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = y * size + x, l = labels[i];
    if (l === NONE || (skipBlack && l === blackIdx)) continue;
    const inSkin = skinSet && skinSet.has(l);
    const diff = (j) => labels[j] !== l && labels[j] !== NONE && !(skipBlack && labels[j] === blackIdx) && !(inSkin && skinSet.has(labels[j]));
    if ((x < size - 1 && diff(i + 1)) || (y < size - 1 && diff(i + size))) edge[i] = 1;
  }
  const d = distanceFrom(edge, size);
  const t = Math.max(0.5, halfWidthPx - 0.5);
  for (let i = 0; i < n; i++) if (inside[i] && d[i] <= t) labels[i] = blackIdx;
}

function dilateLabel(labels, inside, size, idx, px) {
  const seed = new Uint8Array(labels.length);
  for (let i = 0; i < labels.length; i++) seed[i] = labels[i] === idx ? 1 : 0;
  const d = distanceFrom(seed, size);
  for (let i = 0; i < labels.length; i++) if (inside[i] && d[i] <= px) labels[i] = idx;
}

// Apertura morfologica delle zone colorate: tutto ciò che è più stretto di 2*r diventa nero
function openColored(labels, inside, size, blackIdx, r) {
  if (r < 0.75) return;
  const n = labels.length;
  const isBlack = new Uint8Array(n);
  for (let i = 0; i < n; i++) isBlack[i] = labels[i] === blackIdx || labels[i] === NONE ? 1 : 0;
  const d = distanceFrom(isBlack, size);
  const core = new Uint8Array(n);
  for (let i = 0; i < n; i++) core[i] = !isBlack[i] && d[i] >= r ? 1 : 0;
  const d2 = distanceFrom(core, size);
  for (let i = 0; i < n; i++) if (!isBlack[i] && d2[i] > r + 0.5 && inside[i]) labels[i] = blackIdx;
}

// Nero più stretto di 2r (punte sottilissime, linee d'ombra sfumate): diventa il colore della zona accanto
function openBlack(labels, inside, size, blackIdx, r) {
  if (r < 0.75) return;
  const n = labels.length;
  const notBlack = new Uint8Array(n);
  for (let i = 0; i < n; i++) notBlack[i] = labels[i] !== blackIdx ? 1 : 0;
  const d = distanceFrom(notBlack, size);
  const core = new Uint8Array(n);
  for (let i = 0; i < n; i++) core[i] = !notBlack[i] && d[i] >= r ? 1 : 0;
  const d2 = distanceFrom(core, size);
  const thin = [];
  for (let i = 0; i < n; i++) if (!notBlack[i] && inside[i] && d2[i] > r + 0.5) thin.push(i);
  // riempio dal bordo verso l'interno con il colore vicino (mai NONE)
  let todo = thin;
  for (let pass = 0; pass < 2 * r + 4 && todo.length; pass++) {
    const next = [], set = [];
    for (const i of todo) {
      const x = i % size;
      let v = -1;
      for (const j of [i - 1, i + 1, i - size, i + size]) {
        if (j < 0 || j >= n || (j === i - 1 && x === 0) || (j === i + 1 && x === size - 1)) continue;
        const L = labels[j];
        if (L !== blackIdx && L !== NONE) { v = L; break; }
      }
      if (v >= 0) set.push(i, v); else next.push(i);
    }
    for (let k = 0; k < set.length; k += 2) labels[set[k]] = set[k + 1];
    todo = next;
  }
}

function killSmallColored(labels, size, minArea, blackIdx, whiteIdx = -1, skinSet = null) {
  const { comp, comps } = components(labels, size);
  const th = regionThresholds(labels, size, comp, comps, minArea, whiteIdx, skinSet);
  for (let i = 0; i < labels.length; i++) {
    const c = comp[i];
    if (c >= 0 && labels[i] !== blackIdx && comps[c].area < th[c]) labels[i] = blackIdx;
  }
}

// ---------- vettorializzazione ----------
// Vettorializzazione a contorni condivisi.
// Ogni confine tra due zone viene calcolato e smussato UNA volta sola e usato identico (al contrario) da
// entrambe le zone; gli incroci tra 3+ zone sono punti fissi comuni. Così tra i colori non restano né
// fessure né sovrapposizioni. Coordinate: angoli dei pixel (0..size), poi convertite in mm.
function trace(labels, size, ncolors, opts) {
  const W = size + 1;                                   // griglia degli angoli dei pixel
  const OUT = NONE;
  const lab = (x, y) => (x < 0 || y < 0 || x >= size || y >= size ? OUT : labels[y * size + x]);
  // direzioni sugli angoli (y in basso): 0=E 1=S 2=O 3=N, in senso orario
  const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
  // etichetta a SINISTRA del semi-lato che parte dall'angolo (x,y) in direzione d, oppure -1 se lì non c'è confine
  const leftOf = (x, y, d) => {
    let a, b, left;
    if (d === 0) { a = lab(x, y - 1); b = lab(x, y); left = a; }            // E: sopra | sotto
    else if (d === 2) { a = lab(x - 1, y - 1); b = lab(x - 1, y); left = b; } // O
    else if (d === 1) { a = lab(x - 1, y); b = lab(x, y); left = b; }       // S: sinistra | destra
    else { a = lab(x - 1, y - 1); b = lab(x, y - 1); left = a; }            // N
    return a === b ? -1 : left;
  };
  // incrocio = angolo dove si toccano 3+ zone, o 2 zone "a scacchiera"
  const isJunction = (x, y) => {
    const a = lab(x - 1, y - 1), b = lab(x, y - 1), c = lab(x - 1, y), d = lab(x, y);
    const set = new Set([a, b, c, d]);
    return set.size >= 3 || (set.size === 2 && a === d && b === c);
  };

  const visited = new Uint8Array(W * W * 4);
  const ringsByLabel = Array.from({ length: ncolors }, () => []);
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) for (let d = 0; d < 4; d++) {
    const L = leftOf(x, y, d);
    if (L < 0 || L === OUT || L >= ncolors || visited[(y * W + x) * 4 + d]) continue;
    // percorre l'anello della zona L tenendola a sinistra; agli incroci gira il più possibile a sinistra
    const ring = [];
    let cx = x, cy = y, cd = d, guard = 0;
    do {
      visited[(cy * W + cx) * 4 + cd] = 1;
      ring.push(cy * W + cx);
      cx += DX[cd]; cy += DY[cd];
      let nd = -1;
      for (const t of [3, 0, 1]) { const k = (cd + t) % 4; if (leftOf(cx, cy, k) === L) { nd = k; break; } }
      if (nd < 0) break; // non dovrebbe succedere
      cd = nd;
    } while (!(cx === x && cy === y && cd === d) && ++guard < 4 * W * W);
    ringsByLabel[L].push(ring);
  }

  // catene tra incroci, smussate una volta sola e riusate da entrambe le zone
  const cache = new Map();
  const jx = (id) => id % W, jy = (id) => (id / W) | 0;
  const junction = new Uint8Array(W * W);
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) if (isJunction(x, y)) junction[y * W + x] = 1;

  const smoothOpen = (ids) => {
    let P = ids.map((id) => [jx(id), jy(id)]);
    for (let it = 0; it < 4; it++) {
      const Q = P.map((p) => p.slice());
      for (let i = 1; i < P.length - 1; i++) {
        Q[i][0] = 0.25 * P[i - 1][0] + 0.5 * P[i][0] + 0.25 * P[i + 1][0];
        Q[i][1] = 0.25 * P[i - 1][1] + 0.5 * P[i][1] + 0.25 * P[i + 1][1];
      }
      P = Q;
    }
    return simplify(P, 0.2);
  };
  const smoothClosed = (ids) => {
    let P = ids.map((id) => [jx(id), jy(id)]);
    const n = P.length;
    for (let it = 0; it < 4; it++) {
      const Q = P.map((p) => p.slice());
      for (let i = 0; i < n; i++) {
        const a = P[(i - 1 + n) % n], c = P[(i + 1) % n];
        Q[i][0] = 0.25 * a[0] + 0.5 * P[i][0] + 0.25 * c[0];
        Q[i][1] = 0.25 * a[1] + 0.5 * P[i][1] + 0.25 * c[1];
      }
      P = Q;
    }
    const s = simplify([...P, P[0]], 0.2);
    s.pop();
    return s.length >= 3 ? s : P;
  };
  // punti di una catena nel verso richiesto (calcolati una volta nel verso "canonico")
  const chainPoints = (seg) => {
    const n = seg.length;
    const fwd = seg[0] < seg[n - 1] || (seg[0] === seg[n - 1] && seg[1] <= seg[n - 2]);
    const key = fwd ? `${seg[0]},${seg[1]},${seg[n - 1]}` : `${seg[n - 1]},${seg[n - 2]},${seg[0]}`;
    let pts = cache.get(key);
    if (!pts) { pts = smoothOpen(fwd ? seg : seg.slice().reverse()); cache.set(key, pts); }
    return fwd ? pts : pts.slice().reverse();
  };
  const closedPoints = (ring) => {
    // anello senza incroci (isola): stesso inizio e verso canonico per le due zone che lo condividono
    let m = 0;
    for (let i = 1; i < ring.length; i++) if (ring[i] < ring[m]) m = i;
    const n = ring.length;
    const nxt = ring[(m + 1) % n], prv = ring[(m - 1 + n) % n];
    const fwd = nxt < prv;
    const canon = [];
    for (let i = 0; i < n; i++) canon.push(ring[(m + (fwd ? i : -i) + n * 2) % n]);
    const key = `c${canon[0]},${canon[1]}`;
    let pts = cache.get(key);
    if (!pts) { pts = smoothClosed(canon); cache.set(key, pts); }
    return fwd ? pts : [pts[0], ...pts.slice(1).reverse()];
  };

  const sc = opts.scale ?? 1, off = opts.offset ?? 0;
  const f = (v) => Math.round((v * sc + off) * 1000) / 1000;
  return ringsByLabel.map((rings) => {
    let d = '';
    for (const ring of rings) {
      if (ring.length < 3) continue;
      const n = ring.length;
      let start = -1;
      for (let i = 0; i < n; i++) if (junction[ring[i]]) { start = i; break; }
      let pts;
      if (start < 0) {
        pts = closedPoints(ring);
      } else {
        pts = [];
        const rot = [...ring.slice(start), ...ring.slice(0, start), ring[start]];
        let s0 = 0;
        for (let i = 1; i < rot.length; i++) {
          if (junction[rot[i]]) {
            const cp = chainPoints(rot.slice(s0, i + 1));
            for (let k = 0; k < cp.length - 1; k++) pts.push(cp[k]); // l'ultimo è l'inizio della catena dopo
            s0 = i;
          }
        }
      }
      if (pts.length < 3) continue;
      d += `M${f(pts[0][0])} ${f(pts[0][1])}`;
      for (let k = 1; k < pts.length; k++) d += `L${f(pts[k][0])} ${f(pts[k][1])}`;
      d += 'Z';
    }
    return d;
  });
}

// Douglas-Peucker: toglie i punti superflui mantenendo la forma entro tol (pixel); estremi fissi
function simplify(P, tol) {
  if (P.length <= 2) return P;
  const keep = new Uint8Array(P.length);
  keep[0] = keep[P.length - 1] = 1;
  const stack = [[0, P.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = P[a], [bx, by] = P[b];
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
    let best = -1, bd = tol;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = P[i];
      const dist = len < 1e-9 ? Math.hypot(px - ax, py - ay) : Math.abs(dy * px - dx * py + bx * ay - by * ax) / len;
      if (dist > bd) { bd = dist; best = i; }
    }
    if (best > 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  return P.filter((_, i) => keep[i]);
}
