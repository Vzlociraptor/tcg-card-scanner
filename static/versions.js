// Version matching: cards of one game that share a printed code (normal, alternate art, stamped promo…) can only be
// told apart by their looks. This compares the scan with TCGplayer's picture of every version, in the browser.
//
// 1. Line the scan up with the pictures (the card is never perfectly straight in front of the camera).
// 2. For every two versions, find the spots where their pictures differ, and check which one the scan agrees with
//    there. That way a small "Pre-Release" stamp counts even though the rest of the card is the same.
// Versions whose pictures don't differ, like plain reprints, are reported as looking the same.
// The page runs this file as a background worker (see matchVersions in app.js), so it never holds up typing.
self.VersionMatch = (() => {
  const W = 144, H = 201, N = W * H;         // rough size: lining up, different artwork
  const FW = 288, FH = 402, FN = FW * FH;    // fine size: small stamps
  const SURE = 0.15;                 // how clearly the scan must side with one version (0.5 = perfectly)
  const MIN_DIFF = 0.0028;           // smaller differences between two pictures (share of the card) are only noise: the
                                     // smallest stamps ("1st Anniversary") cover 0.0036
  const CLOSE = 0.07;                // versions that differ less than this are compared again at the fine size
  const ALIKE = 0.5;                 // below this the scan doesn't look like any of the pictures (the right one: 0.75+)

  // ---------------------------------------------------------------- pictures
  async function fetchPicture(url) {
    // A copy the page already shows may be stored without permission to read its pixels: then load it again.
    for (const cache of ['default', 'reload']) {
      try {
        const r = await fetch(url, { cache, signal: AbortSignal.timeout(6000) });
        if (!r.ok) return null;
        return await createImageBitmap(await r.blob());
      } catch (e) { /* second try, then give up */ }
    }
    return null;
  }
  const cache = new Map(); // url -> Promise<planes | null>
  function picture(url) {
    if (!cache.has(url)) {
      if (cache.size > 60) cache.delete(cache.keys().next().value); // about 1.7 MB each
      cache.set(url, (async () => {
        // Some listings lack the larger picture.
        const img = await fetchPicture(url) || (/_400w\.jpg$/.test(url) && await fetchPicture(url.replace('_400w.jpg', '_200w.jpg')));
        if (!img) { setTimeout(() => cache.delete(url), 60000); return null; }
        return read(img);
      })());
    }
    return cache.get(url);
  }
  // Red, green and blue as separate arrays, at both sizes.
  const read = (src) => { const fine = planes(src, FW, FH); return { fine, rough: planes(src, W, H) }; };
  function planes(src, w, h) {
    let sw = src.width, sh = src.height, from = src;
    while (sw > w * 2.2) { // halve step by step: shrinking in one go skips pixels
      const c = new OffscreenCanvas(Math.round(sw / 2), Math.round(sh / 2));
      const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(from, 0, 0, c.width, c.height);
      from = c; sw = c.width; sh = c.height;
    }
    const c = new OffscreenCanvas(w, h), n = w * h;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingQuality = 'high';
    x.drawImage(from, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data;
    const p = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
    for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) p[k][i] = d[i * 4 + k];
    return p;
  }

  // ---------------------------------------------------------------- small image tools
  function boxBlur(a, w, h, r) {
    const t = new Float32Array(a.length), out = new Float32Array(a.length), n = 2 * r + 1;
    for (let y = 0; y < h; y++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += a[y * w + Math.min(w - 1, Math.max(0, k))];
      for (let x = 0; x < w; x++) { t[y * w + x] = s / n; s += a[y * w + Math.min(w - 1, x + r + 1)] - a[y * w + Math.max(0, x - r)]; }
    }
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += t[Math.min(h - 1, Math.max(0, k)) * w + x];
      for (let y = 0; y < h; y++) { out[y * w + x] = s / n; s += t[Math.min(h - 1, y + r + 1) * w + x] - t[Math.max(0, y - r) * w + x]; }
    }
    return out;
  }
  function half(a, w, h) {
    const W2 = w >> 1, H2 = h >> 1, out = new Float32Array(W2 * H2);
    for (let y = 0; y < H2; y++) for (let x = 0; x < W2; x++) {
      const i = 2 * y * w + 2 * x;
      out[y * W2 + x] = (a[i] + a[i + 1] + a[i + w] + a[i + w + 1]) / 4;
    }
    return { a: out, w: W2, h: H2 };
  }
  // Brightness with lighting removed: what matters is the drawing, not lamps, glare or white balance.
  function detail(p, w, h) {
    const n = w * h, R = Math.round(w / 12), g = new Float32Array(n);
    for (let i = 0; i < n; i++) g[i] = 0.3 * p[0][i] + 0.59 * p[1][i] + 0.11 * p[2][i];
    const mean = boxBlur(g, w, h, R), sq = new Float32Array(n);
    for (let i = 0; i < n; i++) sq[i] = (g[i] - mean[i]) ** 2;
    const dev = boxBlur(sq, w, h, R);
    for (let i = 0; i < n; i++) g[i] = Math.max(-2.5, Math.min(2.5, (g[i] - mean[i]) / (Math.sqrt(dev[i]) + 8)));
    return boxBlur(g, w, h, 1);
  }
  function pyramid(a) {
    const l0 = { a, w: W, h: H }, l1 = half(boxBlur(a, W, H, 1), W, H), l2 = half(boxBlur(l1.a, l1.w, l1.h, 1), l1.w, l1.h);
    return [l0, l1, l2];
  }
  // The band where many listing pictures say SAMPLE (real cards don't).
  const inMark = (y) => y > 0.41 && y < 0.59;

  // ---------------------------------------------------------------- lining up
  // A warp maps card positions (-0.5…0.5, relative to the middle) to positions in the other picture:
  // x' = x + p0·x + p1·y + p2,  y' = y + p3·x + p4·y + p5, in units of card width / height.
  function solve(A, b, n) {
    for (let i = 0; i < n; i++) {
      let p = i;
      for (let r = i + 1; r < n; r++) if (Math.abs(A[r * n + i]) > Math.abs(A[p * n + i])) p = r;
      if (Math.abs(A[p * n + i]) < 1e-9) return null;
      if (p !== i) { for (let c = 0; c < n; c++) { const t = A[i * n + c]; A[i * n + c] = A[p * n + c]; A[p * n + c] = t; } const t = b[i]; b[i] = b[p]; b[p] = t; }
      for (let r = 0; r < n; r++) {
        if (r === i) continue;
        const f = A[r * n + i] / A[i * n + i];
        if (f) { for (let c = i; c < n; c++) A[r * n + c] -= f * A[i * n + c]; b[r] -= f * b[i]; }
      }
    }
    return b.map((v, i) => v / A[i * n + i]);
  }
  const sample = (a, w, h, x, y) => {
    if (x < 0 || y < 0 || x > w - 1.001 || y > h - 1.001) return NaN;
    const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0;
    return (a[i] * (1 - fx) + a[i + 1] * fx) * (1 - fy) + (a[i + w] * (1 - fx) + a[i + w + 1] * fx) * fy;
  };
  function at(p, u, v, w, h) {
    return [(u + p[0] * u + p[1] * v + p[2] + 0.5) * w - 0.5, (v + p[3] * u + p[4] * v + p[5] + 0.5) * h - 0.5];
  }
  // Improves warp p so that `other`, seen through it, matches `card` (Lucas-Kanade).
  function refine(card, other, p, steps) {
    const { w, h } = card, n = 8;
    p = p.slice();
    for (let it = 0; it < steps; it++) {
      const A = new Float64Array(n * n), b = new Float64Array(n), J = new Float64Array(n);
      let used = 0;
      for (let y = 1; y < h - 1; y++) {
        const v = (y + 0.5) / h - 0.5;
        if (inMark(v + 0.5)) continue;
        for (let x = 1; x < w - 1; x++) {
          const u = (x + 0.5) / w - 0.5;
          const [X, Y] = at(p, u, v, w, h);
          const o = sample(other.a, w, h, X, Y);
          const gx = (sample(other.a, w, h, X + 1, Y) - sample(other.a, w, h, X - 1, Y)) / 2 * w;
          const gy = (sample(other.a, w, h, X, Y + 1) - sample(other.a, w, h, X, Y - 1)) / 2 * h;
          if (!(gx === gx && gy === gy && o === o)) continue;
          const c = card.a[y * w + x], e = o - c, k = 1 / (1 + e * e); // parts that don't fit count less
          J[0] = gx * u; J[1] = gx * v; J[2] = gx; J[3] = gy * u; J[4] = gy * v; J[5] = gy; J[6] = c; J[7] = 1;
          for (let i = 0; i < n; i++) { b[i] -= k * J[i] * e; for (let j = i; j < n; j++) A[i * n + j] += k * J[i] * J[j]; }
          used++;
        }
      }
      if (used < w * h * 0.3) return null;
      for (let i = 0; i < n; i++) { for (let j = 0; j < i; j++) A[i * n + j] = A[j * n + i]; A[i * n + i] *= 1.0005; }
      // The brightness terms (last two) absorb contrast changes; only the six position terms are kept.
      const d = solve(A, b, n);
      if (!d) return null;
      let big = 0;
      for (let i = 0; i < 6; i++) { p[i] += Math.max(-0.05, Math.min(0.05, d[i])); big = Math.max(big, Math.abs(d[i])); }
      if (p.some((q) => Math.abs(q) > 0.22)) return null;
      if (big < 0.0004) break;
    }
    return p;
  }
  function ncc(card, other, p) {
    const { w, h } = card;
    let n = 0, sa = 0, sb = 0, aa = 0, bb = 0, ab = 0;
    for (let y = 1; y < h - 1; y++) {
      const v = (y + 0.5) / h - 0.5;
      if (inMark(v + 0.5)) continue;
      for (let x = 1; x < w - 1; x++) {
        const [X, Y] = at(p, (x + 0.5) / w - 0.5, v, w, h), o = sample(other.a, w, h, X, Y);
        if (o !== o) continue;
        const c = card.a[y * w + x];
        n++; sa += c; sb += o; aa += c * c; bb += o * o; ab += c * o;
      }
    }
    if (n < w * h * 0.3) return -1;
    return (ab - sa * sb / n) / Math.sqrt((aa - sa * sa / n) * (bb - sb * sb / n) + 1e-9);
  }
  const STARTS = [[0, 0, 0, 0, 0, 0], [-0.06, 0, 0, 0, -0.06, 0], [-0.12, 0, 0, 0, -0.12, 0], [0.05, 0, 0, 0, 0.05, 0]];
  function align(card, other, starts, fine) {
    let best = null, score = -1;
    for (const s of starts) {
      let p = s;
      if (!fine) p = refine(card[2], other[2], p, 12);
      if (p) p = refine(card[1], other[1], p, 8);
      if (!p) continue;
      const q = ncc(card[1], other[1], p);
      if (q > score) { score = q; best = p; }
      if (score > 0.75) break;
    }
    if (best) { const p = refine(card[0], other[0], best, 4); if (p) best = p; }
    return { p: best || STARTS[0], ncc: best ? ncc(card[0], other[0], best) : -1 };
  }
  // `src` resampled so that it lies on top of the card. NaN where it doesn't reach.
  function warp(src, p, w, h) {
    if (p === STARTS[0]) return src;
    return src.map((a) => {
      const out = new Float32Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const [X, Y] = at(p, (x + 0.5) / w - 0.5, (y + 0.5) / h - 0.5, w, h);
        out[y * w + x] = sample(a, w, h, X, Y);
      }
      return out;
    });
  }

  // ---------------------------------------------------------------- comparing
  // Recolors `a` to look like it was photographed the way `to` was: contrast, brightness and a slope of light.
  function relight(a, to, w, h) {
    const n = 6, step = Math.round(w / 72);
    return a.map((plane, k) => {
      let coef = null;
      const J = new Float64Array(n);
      const fill = (x, y, v) => { const u = x / w - 0.5, t = y / h - 0.5; J[0] = v; J[1] = v * u; J[2] = v * t; J[3] = 1; J[4] = u; J[5] = t; };
      for (let round = 0; round < 3; round++) {
        const A = new Float64Array(n * n), b = new Float64Array(n);
        for (let y = 2; y < h - 2; y += step) {
          if (inMark(y / h)) continue;
          for (let x = 2; x < w - 2; x += step) {
            const i = y * w + x, v = plane[i] / 255, t = to[k][i] / 255;
            if (v !== v || t !== t) continue;
            fill(x, y, v);
            let weight = 1;
            if (coef) { let f = 0; for (let j = 0; j < n; j++) f += coef[j] * J[j]; weight = 1 / (1 + ((t - f) / 0.08) ** 2); }
            for (let r = 0; r < n; r++) { b[r] += weight * J[r] * t; for (let c = 0; c < n; c++) A[r * n + c] += weight * J[r] * J[c]; }
          }
        }
        for (let r = 0; r < n; r++) A[r * n + r] += 1e-3;
        coef = solve(A, b, n);
        if (!coef) return plane;
      }
      const out = new Float32Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        fill(x, y, plane[y * w + x] / 255);
        let f = 0; for (let j = 0; j < n; j++) f += coef[j] * J[j];
        out[y * w + x] = 255 * f;
      }
      return out;
    });
  }
  // Darkest and brightest value within a pixel of every spot.
  function range(a, w, h) {
    const lo = new Float32Array(a.length), hi = new Float32Array(a.length), l = new Float32Array(a.length), t = new Float32Array(a.length);
    for (let y = 0; y < h; y++) for (let x = 0, i = y * w; x < w; x++, i++) {
      const p = a[x ? i - 1 : i], q = a[i], r = a[x < w - 1 ? i + 1 : i];
      l[i] = Math.min(p, q, r); t[i] = Math.max(p, q, r);
    }
    for (let y = 0; y < h; y++) for (let x = 0, i = y * w; x < w; x++, i++) {
      const u = y ? i - w : i, d = y < h - 1 ? i + w : i;
      lo[i] = Math.min(l[u], l[i], l[d]); hi[i] = Math.max(t[u], t[i], t[d]);
    }
    return { lo, hi };
  }
  // Where do two pictures (lying on top of each other) really differ? Returns the spots, and their share of the card.
  // What the other picture has within a pixel doesn't count: they are never lined up perfectly.
  function differing(a, b, w, h, apart) {
    const n = w * h, hit = new Float32Array(n), edge = Math.round(w / 36);
    for (let k = 0; k < 3; k++) {
      const A = a[k], B = b[k], ra = range(A, w, h), rb = range(B, w, h);
      for (let y = edge; y < h - edge; y++) for (let x = edge, i = y * w + edge; x < w - edge; x++, i++) {
        if (A[i] > rb.hi[i] + apart || A[i] < rb.lo[i] - apart || B[i] > ra.hi[i] + apart || B[i] < ra.lo[i] - apart) hit[i] = 1;
      }
    }
    const near = boxBlur(hit, w, h, 1), mask = new Uint8Array(n), cols = new Array(12).fill(0);
    let outside = 0, inside = 0;
    for (let i = 0; i < n; i++) {
      if (!hit[i] || near[i] < 0.3) continue; // specks
      mask[i] = 1;
      if (inMark(((i / w) | 0) / h)) { inside++; cols[((i % w) / w * 12) | 0]++; } else outside++;
    }
    // A SAMPLE mark on only one of the two runs across the whole card; a stamp takes up half of the width at most.
    const half = cols.sort((p, q) => q - p).slice(0, 6).reduce((p, q) => p + q, 0);
    const useBand = outside < n * 0.15 && half > inside * 0.8;
    if (!useBand) for (let i = 0; i < n; i++) if (inMark(((i / w) | 0) / h)) mask[i] = 0;
    return { mask, share: (outside + (useBand ? inside : 0)) / n };
  }
  // Which of two versions does the scan side with, in the spots where they differ?
  // +0.5: exactly like a, -0.5: exactly like b.
  function sideRough(S, A, B, mask) {
    let up = 0, down = 0;
    for (let i = 0; i < N; i++) {
      if (!mask[i]) continue;
      for (let k = 0; k < 3; k++) {
        const q = A[k][i] - B[k][i], r = S[k][i] - (A[k][i] + B[k][i]) / 2;
        if (r !== r) continue;
        up += Math.max(-1.5 * Math.abs(q), Math.min(1.5 * Math.abs(q), r)) * q; down += q * q;
      }
    }
    return down ? up / down : 0;
  }
  // The same for small spots at the fine size. Every spot (say, a stamp) is matched on its own: the light may be
  // different there, and the card may be off by a pixel or two.
  function spots(mask, w, h) {
    const cell = 8, cw = Math.ceil(w / cell), ch = Math.ceil(h / cell), count = new Uint16Array(cw * ch), seen = new Uint8Array(cw * ch), out = [];
    for (let i = 0; i < mask.length; i++) if (mask[i]) count[(((i / w) | 0) / cell | 0) * cw + ((i % w) / cell | 0)]++;
    for (let c = 0; c < count.length; c++) {
      if (!count[c] || seen[c]) continue;
      const todo = [c], box = [cw, ch, 0, 0]; let n = 0; seen[c] = 1;
      while (todo.length) {
        const k = todo.pop(), x = k % cw, y = (k / cw) | 0;
        n += count[k]; box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          const X = x + dx, Y = y + dy, j = Y * cw + X;
          if (X >= 0 && Y >= 0 && X < cw && Y < ch && count[j] && !seen[j]) { seen[j] = 1; todo.push(j); }
        }
      }
      if (n >= 12) out.push({ n, x0: Math.max(3, box[0] * cell - 10), y0: Math.max(3, box[1] * cell - 10), x1: Math.min(w - 4, box[2] * cell + cell + 10), y1: Math.min(h - 4, box[3] * cell + cell + 10) });
    }
    return out;
  }
  function sideFine(S, A, B, mask) {
    const w = FW, h = FH;
    let up = 0, down = 0, all = 0;
    for (const box of spots(mask, w, h)) {
      const area = (box.x1 - box.x0) * (box.y1 - box.y0), reach = area > w * h * 0.3 ? 0 : 2, step = area > 12000 ? 2 : 1;
      // Light and position from the surroundings of the spot, where both versions look the same.
      let best = null;
      for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
        const fit = [];
        let err = 0, count = 0;
        for (let k = 0; k < 3; k++) {
          const pic = (i) => (A[k][i] + B[k][i]) / 2;
          let n = 0, sx = 0, sy = 0, xx = 0, xy = 0;
          for (let y = box.y0; y <= box.y1; y += step) for (let x = box.x0; x <= box.x1; x += step) {
            const i = y * w + x;
            if (mask[i]) continue;
            const v = pic(i), t = S[k][i + dy * w + dx];
            if (t !== t || v !== v) continue;
            const e = 1 / (1 + ((t - v) / 40) ** 2); // glare counts less
            n += e; sx += e * v; sy += e * t; xx += e * v * v; xy += e * v * t;
          }
          if (n < 40) { fit.push([1, 0]); continue; }
          const g = Math.max(0.4, Math.min(1.6, (xy / n - sx * sy / n / n + 100) / (xx / n - (sx / n) ** 2 + 100))), o = sy / n - g * sx / n; // flat surroundings: keep the contrast
          fit.push([g, o]);
          for (let y = box.y0; y <= box.y1; y += step) for (let x = box.x0; x <= box.x1; x += step) {
            const i = y * w + x;
            if (mask[i]) continue;
            const e = (S[k][i + dy * w + dx] - g * pic(i) - o) ** 2;
            if (e === e) { err += e / (e + 400); count++; }
          }
        }
        err = err / (count || 1) + 0.002 * (dx * dx + dy * dy); // in doubt, don't move
        if (!best || err < best.err) best = { err, fit, dx, dy };
      }
      for (let y = box.y0; y <= box.y1; y++) for (let x = box.x0; x <= box.x1; x++) {
        const i = y * w + x;
        if (!mask[i]) continue;
        let rq = 0, qq = 0, rr = 0;
        for (let k = 0; k < 3; k++) {
          const [g, o] = best.fit[k], q = g * (A[k][i] - B[k][i]), r = S[k][(y + best.dy) * w + x + best.dx] - g * (A[k][i] + B[k][i]) / 2 - o;
          rq += r * q; qq += q * q; rr += r * r;
        }
        if (rq !== rq || !qq) continue;
        all += qq;
        // Like neither of the two: glare, or the SAMPLE mark that only the pictures have.
        const t = rq / qq;
        if (Math.abs(t) > 1.2 || rr / qq - t * t > 1) continue;
        up += rq; down += qq;
      }
    }
    return down > all * 0.2 ? up / down * Math.min(1, 0.4 + down / all) : 0;
  }

  // scan: canvas of the card. urls: one picture per version.
  // Returns { order, best, same, looks, missing }: indexes into urls, best first; `same` = versions that can't be told
  // from the best one; `missing` = no picture. best is -1 if the scan doesn't look like any of them, or if the
  // pictures took too long to load.
  async function compare(scan, urls, waitMs = 5000) {
    const late = new Promise((r) => setTimeout(() => r('late'), waitMs));
    const pics = await Promise.all(urls.map((u) => Promise.race([picture(u), late])));
    if (pics.includes('late')) return { order: urls.map((_, i) => i), best: -1, same: [], missing: [], looks: [], pairs: {}, late: true };
    return rank(read(scan), pics);
  }
  // Compares every two of the pictures; the best is the one that no other beats clearly.
  function contest(list, S, w, h, fine) {
    const n = list.length, side = list.map(() => new Array(n).fill(0)), share = list.map(() => new Array(n).fill(0)), alike = list.map(() => new Array(n).fill(false));
    for (const v of list) v.lit = relight(v.pic, S, w, h);
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
      const d = differing(list[a].pic, relight(list[b].pic, list[a].pic, w, h), w, h, fine ? 24 : 28);
      share[a][b] = share[b][a] = d.share;
      if (d.share < (fine ? MIN_DIFF : 0.0011)) { alike[a][b] = alike[b][a] = true; continue; }
      const t = (fine ? sideFine : sideRough)(S, list[a].lit, list[b].lit, d.mask);
      side[a][b] = t; side[b][a] = -t;
    }
    const worst = list.map((_, a) => Math.min(1, ...list.map((__, b) => (a === b || alike[a][b] ? 1 : side[a][b]))));
    const idx = list.map((_, a) => a).sort((a, b) => worst[b] - worst[a] || list[b].ncc - list[a].ncc);
    return { idx, side, share, alike };
  }
  function rank(scan, pics) {
    const have = pics.map((p, i) => i).filter((i) => pics[i]);
    const missing = pics.map((p, i) => i).filter((i) => !pics[i]);
    const none = { order: pics.map((_, i) => i), best: -1, same: [], missing, looks: [], pairs: {} };
    if (!have.length) return none;
    const scanDetail = detail(scan.rough, W, H), scanPyr = pyramid(scanDetail);
    const V = have.map((i) => ({ i, pyr: pyramid(detail(pics[i].rough, W, H)) }));
    // The version that fits best shows how the card lies in the scan; the others get a second chance from there.
    for (const v of V) Object.assign(v, align(v.pyr, scanPyr, STARTS, false));
    V.sort((a, b) => b.ncc - a.ncc);
    const ref = V[0];
    for (const v of V.slice(1)) {
      const again = align(v.pyr, scanPyr, [ref.p], true);
      if (again.ncc > v.ncc) Object.assign(v, again);
    }
    V.sort((a, b) => b.ncc - a.ncc);
    const top = V[0], looks = V.map((v) => [v.i, Math.round(v.ncc * 1000) / 1000]);
    if (top.ncc < ALIKE) return { ...none, looks };
    const others = V.filter((v) => v.ncc <= top.ncc - 0.3).map((v) => v.i); // clearly something else
    V.splice(V.findIndex((v) => v.ncc <= top.ncc - 0.3) >>> 0);
    // Put everything on top of the best-fitting picture.
    for (const v of V) {
      const direct = v === top ? null : align(top.pyr, v.pyr, [STARTS[0]], false);
      v.toTop = direct && direct.ncc > 0.35 ? direct.p : STARTS[0];
      v.pic = warp(pics[v.i].rough, v.toTop, W, H);
    }
    const pairs = {}, r3 = (x) => Math.round(x * 10000) / 10000;
    const note = (list, c, tag) => { for (let a = 0; a < list.length; a++) for (let b = a + 1; b < list.length; b++) pairs[`${tag}${list[a].i}-${list[b].i}`] = [r3(c.side[a][b]), r3(c.share[a][b])]; };
    const rough = contest(V, warp(scan.rough, top.p, W, H), W, H, false);
    note(V, rough, '');
    let list = V, c = rough, w = rough.idx[0];
    const close = V.map((_, b) => b).filter((b) => b === w || rough.share[w][b] < CLOSE);
    if (close.length > 1) {
      list = close.map((b) => V[b]);
      // The pictures and the scan aren't equally sharp: soften them all a little (before warping: that leaves gaps).
      const soft = (P) => P.map((a) => boxBlur(a, FW, FH, 1));
      const base = V[w], fineDetail = (p) => ({ a: detail(p, FW, FH), w: FW, h: FH });
      const F = fineDetail(pics[base.i].fine);
      const p = refine(F, fineDetail(scan.fine), base.p, 4) || base.p;
      for (const v of list) {
        let q = STARTS[0];
        if (v !== base) {
          const d = align(base.pyr, v.pyr, [STARTS[0]], false);
          q = (d.ncc > 0.35 && refine(F, fineDetail(pics[v.i].fine), d.p, 4)) || STARTS[0];
        }
        v.pic = warp(soft(pics[v.i].fine), q, FW, FH);
      }
      c = contest(list, warp(soft(scan.fine), p, FW, FH), FW, FH, true);
      note(list, c, 'f');
      w = c.idx[0];
    }
    const same = list.map((_, b) => b).filter((b) => b !== w && (c.alike[w][b] || c.side[w][b] < SURE)).map((b) => list[b].i);
    if (list !== V) V.forEach((v, b) => { if (!list.includes(v) && rough.side[V.indexOf(list[w])][b] < SURE) same.push(v.i); });
    // Too close to call: the original printing, which comes first in the list, is the likeliest.
    const best = Math.min(list[w].i, ...same), rest = [list[w].i, ...c.idx.map((a) => list[a].i), ...rough.idx.map((a) => V[a].i)];
    if (best !== list[w].i) same.splice(same.indexOf(best), 1, list[w].i);
    const order = [...new Set([best, ...rest.filter((i) => same.includes(i)), ...rest])];
    return { order: [...order, ...others, ...missing], best, same, missing, looks, pairs };
  }
  return { compare, rank, read, picture };
})();

if (typeof window === 'undefined') {
  self.onmessage = async ({ data: { id, scan, urls } }) => {
    let result = null;
    try { result = await self.VersionMatch.compare(scan, urls); } catch (e) { result = { error: String(e) }; }
    self.postMessage({ id, result });
  };
}
