// Rapid scan's eyes: decides when a new card fills the outline. Only calculations, no camera or page code.
// It gets a tiny grayscale copy of the outline plus a border around it, about 16 times a second.
//
// A card is photographed when
//   * its edges line up with the outline (3 or 4 sides, or 2 sides for a bit longer), or, when the edges are hard to see
//     (a black card on a black tray), when a still picture inside the outline replaced the background,
//   * it is steady enough for a sharp picture (it may be held by hand, it doesn't have to lie still), and
//   * it isn't the card that was photographed last.
self.CardWatch = (() => {
  const TW = 128, TH = Math.round((TW * 88) / 63), RING = 18;
  const FW = TW + 2 * RING, FH = TH + 2 * RING;
  const CARD_PX = [];
  for (let y = RING + 2; y < RING + TH - 2; y++) for (let x = RING + 2; x < RING + TW - 2; x++) CARD_PX.push(y * FW + x);
  // Half size, used for comparing pictures.
  const HW = FW >> 1, HH = FH >> 1, HR = RING >> 1, CW = TW >> 1, CH = TH >> 1;

  // Share of pixels that differ by more than thr, after evening out overall brightness (auto-exposure).
  function changed(a, b, idx, thr, evenLight = false) {
    if (!idx.length) return 0;
    let gain = 1;
    if (evenLight) {
      let sa = 1, sb = 1;
      for (const i of idx) { sa += a[i]; sb += b[i]; }
      gain = Math.min(1.25, Math.max(0.8, sb / sa));
    }
    let n = 0;
    for (const i of idx) if (Math.abs(a[i] * gain - b[i]) > thr) n++;
    return n / idx.length;
  }

  // ---------------------------------------------------------------- what one frame shows
  function look(g) {
    const h = new Float32Array(HW * HH);
    for (let y = 0; y < HH; y++) for (let x = 0; x < HW; x++) {
      const p = 2 * y * FW + 2 * x;
      h[y * HW + x] = (g[p] + g[p + 1] + g[p + FW] + g[p + FW + 1]) / 4;
    }
    const u = lightOf(h);
    return { g, h, u, d: detail(h, u), plain: isPlain(h, u), ...sides(g, u) };
  }
  // In dim light everything has less contrast, so the limits below shrink along: 1 in normal light, less when it's dark.
  function lightOf(h) {
    const n = new Uint32Array(256);
    for (const v of h) n[v | 0]++;
    let top = 255, seen = 0;
    while (top > 0 && (seen += n[top]) < h.length * 0.05) top--;
    return Math.min(1, Math.max(0.15, top / 150));
  }
  const limit = (full, u, least) => Math.max(least, full * u); // never so low that camera noise counts
  // Brightness relative to the surroundings, so light and shadow don't matter.
  function detail(h, u) {
    const S = new Float64Array((HW + 1) * (HH + 1)), Q = new Float64Array((HW + 1) * (HH + 1)), W = HW + 1;
    for (let y = 0; y < HH; y++) for (let x = 0, s = 0, q = 0; x < HW; x++) {
      const v = h[y * HW + x]; s += v; q += v * v;
      S[(y + 1) * W + x + 1] = S[y * W + x + 1] + s; Q[(y + 1) * W + x + 1] = Q[y * W + x + 1] + q;
    }
    const o = new Float32Array(HW * HH), R = 7, even = limit(8, u, 2.5);
    for (let y = 0; y < HH; y++) for (let x = 0; x < HW; x++) {
      const x0 = Math.max(0, x - R), x1 = Math.min(HW, x + R + 1), y0 = Math.max(0, y - R), y1 = Math.min(HH, y + R + 1);
      const n = (x1 - x0) * (y1 - y0), sum = (T) => T[y1 * W + x1] - T[y0 * W + x1] - T[y1 * W + x0] + T[y0 * W + x0];
      const m = sum(S) / n;
      o[y * HW + x] = (h[y * HW + x] - m) / (Math.sqrt(Math.max(0, sum(Q) / n - m * m)) + even);
    }
    return o;
  }
  // An empty tray is one colour, maybe with a shadow across it. Blurry cards still have light and dark areas.
  function isPlain(h, u) {
    let n = 0, sx = 0, sy = 0, sv = 0, sxx = 0, syy = 0, sxv = 0, syv = 0;
    const x0 = HR + 4, x1 = HR + CW - 4, y0 = HR + 4, y1 = HR + CH - 4, cx = (x0 + x1 - 1) / 2, cy = (y0 + y1 - 1) / 2;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const v = h[y * HW + x], u = x - cx, w = y - cy;
      n++; sv += v; sxx += u * u; syy += w * w; sxv += u * v; syv += w * v; sx += u; sy += w;
    }
    const m = sv / n, ax = sxv / sxx, ay = syv / syy;
    let e = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const r = h[y * HW + x] - m - ax * (x - cx) - ay * (y - cy); e += r * r; }
    return Math.sqrt(e / n) < limit(7, u, 2);
  }
  // Which sides of the outline have a card edge along them: a straight line, slightly shifted or tilted at most.
  const SHIFT = 13, EDGE = 9, COVER = 0.62;
  function sides(g, u = 1) {
    const edge = limit(EDGE, u, 3);
    const grad = (p, step) => (g[p + step] + g[p + 2 * step] - g[p - step] - g[p - 2 * step]) / 2;
    const find = (len, at, step, tiltMax) => {
      let best = { cover: 0, off: 0, tilt: 0 };
      const N = 44;
      for (let off = -SHIFT; off <= SHIFT; off++) for (let tilt = -tiltMax; tilt <= tiltMax; tilt += 2) {
        let pos = 0, neg = 0, n = 0;
        for (let i = 0; i < N; i++) {
          const t = 0.06 + (0.88 * i) / (N - 1), k = Math.round(off + tilt * (t - 0.5));
          const p = at(Math.round(t * (len - 1)), k);
          if (p < 0) continue;
          n++;
          const v = grad(p, step);
          if (v > edge) pos++; else if (v < -edge) neg++;
        }
        if (n < N * 0.7) continue;
        const c = (Math.max(pos, neg) + 0.7 * Math.min(pos, neg)) / n - Math.abs(off) * 0.004;
        if (c > best.cover) best = { cover: c, off, tilt };
      }
      return best;
    };
    const inside = (x, y) => (x >= 3 && y >= 3 && x < FW - 3 && y < FH - 3 ? y * FW + x : -1);
    const s = {
      left: find(TH, (i, k) => inside(RING + k, RING + i), 1, 12),
      right: find(TH, (i, k) => inside(RING + TW - 1 + k, RING + i), 1, 12),
      top: find(TW, (i, k) => inside(RING + i, RING + k), FW, 8),
      bottom: find(TW, (i, k) => inside(RING + i, RING + TH - 1 + k), FW, 8),
    };
    const has = Object.keys(s).filter((k) => s[k].cover >= COVER);
    return { edges: s, fit: has.length, card: has.length === 4 && cardShaped(s) };
  }
  // Four straight edges with the proportions of a card.
  function cardShaped({ left: l, right: r, top: t, bottom: b }) {
    return Math.abs((r.off - l.off) / TW - (b.off - t.off) / TH) <= 0.07 && Math.abs(l.tilt - r.tilt) / TH <= 0.06 && Math.abs(t.tilt - b.tilt) / TW <= 0.06;
  }

  // ---------------------------------------------------------------- comparing two frames
  // Best match of a's card area in b, allowing for a shift (R, in half-size pixels) and a slightly different size.
  function align(a, b, R, scales = [1]) {
    const cx = HR + CW / 2, cy = HR + CH / 2;
    let best = { score: -1, dx: 0, dy: 0, k: 1 };
    const at = (dx, dy, k) => {
      let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      for (let y = HR + 3; y < HR + CH - 3; y += 2) for (let x = HR + 3; x < HR + CW - 3; x += 2) {
        const X = Math.round(cx + (x - cx) * k + dx), Y = Math.round(cy + (y - cy) * k + dy);
        if (X < 0 || Y < 0 || X >= HW || Y >= HH) continue;
        const u = a.d[y * HW + x], v = b.d[Y * HW + X];
        n++; sa += u; sb += v; saa += u * u; sbb += v * v; sab += u * v;
      }
      const c = (n * sab - sa * sb) / Math.sqrt(Math.max(1e-6, (n * saa - sa * sa) * (n * sbb - sb * sb)));
      if (c > best.score) best = { score: c, dx, dy, k };
    };
    for (const k of scales) for (let dy = -R; dy <= R; dy += 2) for (let dx = -R; dx <= R; dx += 2) at(dx, dy, k);
    const c = best;
    for (let dy = c.dy - 1; dy <= c.dy + 1; dy++) for (let dx = c.dx - 1; dx <= c.dx + 1; dx++) if (dx !== c.dx || dy !== c.dy) at(dx, dy, c.k);
    return best;
  }
  // How much of the last card is (still) in this frame. part: share of its area that looks the same.
  function relate(f, old) {
    const m = align(old, f, 8, [0.93, 1, 1.07]);
    const cx = HR + CW / 2, cy = HR + CH / 2, B = 8;
    let blocks = 0, same = 0;
    for (let by = HR + 2; by + B <= HR + CH; by += B) for (let bx = HR + 2; bx + B <= HR + CW; bx += B) {
      let top = -1, busy = 0;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) { // each part may sit a little differently (tilt)
        let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
        for (let y = by; y < by + B; y++) for (let x = bx; x < bx + B; x++) {
          const X = Math.round(cx + (x - cx) * m.k + m.dx + i), Y = Math.round(cy + (y - cy) * m.k + m.dy + j);
          if (X < 0 || Y < 0 || X >= HW || Y >= HH) continue;
          const u = old.d[y * HW + x], v = f.d[Y * HW + X];
          n++; sa += u; sb += v; saa += u * u; sbb += v * v; sab += u * v;
        }
        if (n < 40) continue;
        busy = (saa - (sa * sa) / n) / n;
        top = Math.max(top, (n * sab - sa * sb) / Math.sqrt(Math.max(1e-6, (n * saa - sa * sa) * (n * sbb - sb * sb))));
      }
      if (busy < 0.05) continue;
      blocks++;
      if (top > 0.72) same++;
    }
    return { score: m.score, part: blocks ? same / blocks : 0, dx: 2 * m.dx, dy: 2 * m.dy };
  }
  // Share of the card area that is different from the background picture (in blocks, so a few edges don't count).
  function replaced(f, bg, ringPx) {
    let blocks = 0, diff = 0, sa = 1, sb = 1;
    const thr = limit(12, Math.max(f.u, bg.u), 4);
    for (const i of ringPx) { sa += f.g[i]; sb += bg.g[i]; } // the camera may have changed its exposure since then
    const gain = Math.min(1.25, Math.max(0.8, sb / sa));
    for (let by = HR + 2; by + 8 <= HR + CH; by += 8) for (let bx = HR + 2; bx + 8 <= HR + CW; bx += 8) {
      let n = 0;
      for (let y = by; y < by + 8; y++) for (let x = bx; x < bx + 8; x++) if (Math.abs(f.h[y * HW + x] * gain - bg.h[y * HW + x]) > thr) n++;
      blocks++;
      if (n > 12) diff++;
    }
    return diff / blocks;
  }

  // ---------------------------------------------------------------- the decision, frame by frame
  const SAME = 0.7, PARTLY = 0.33;
  function create() {
    let hist, last, seen, bg, empty, away, gone, rest, least, tookAt, steadyAt, stillAt, noneAt;
    const forget = () => { hist = []; last = bg = empty = rest = null; seen = []; away = gone = tookAt = 0; least = 1; steadyAt = stillAt = noneAt = null; };
    forget();
    const hand = (f, ringPx) => !!bg && changed(f.g, bg.g, ringPx, limit(28, f.u, 9), true) > 0.04;

    // Returns { take, state, frame, same, better, uncovered }.
    // take: photograph now. same: looks like another copy of the last card. better: the card that was just photographed
    // is in place and steady, so this frame may give a better picture of it. uncovered: the picture so far had something in front.
    function step(g, now, ringPx) {
      const f = look(g), before = hist.length ? hist[hist.length - 1].t : now;
      hist.push({ t: now, f });
      while (hist.length > 1 && now - hist[1].t >= 180) hist.shift();
      const near = hist.filter((x) => now - x.t >= 90).pop(), far = hist[0];
      const out = (state, more) => { if (state !== 'none') noneAt = null; return { take: false, state, frame: f, same: false, better: false, ...more }; };
      if (!near) return out('start');
      const m = align(f, near.f, 4);
      const steady = m.score > 0.8 && Math.hypot(m.dx, m.dy) / (now - near.t) <= 0.028; // about a quarter of a card width per second
      const still = now - far.t >= 150 && Math.max(changed(g, far.f.g, CARD_PX, 12), changed(g, far.f.g, ringPx, 12)) <= 0.008;
      steadyAt = steady ? steadyAt ?? near.t : null;
      stillAt = still ? stillAt ?? far.t : null;
      const steadyFor = steady ? now - steadyAt : 0, stillFor = still ? now - stillAt : 0;

      if (f.plain || (empty && (empty.card || !f.card) && changed(g, empty.g, CARD_PX, limit(22, f.u, 8), true) < 0.12)) {
        if (steadyFor > 60 || stillFor) { last = null; seen = []; away = 0; if (!bg || stillFor > 300) bg = f; }
        return out('empty');
      }
      const exact = (s) => changed(g, s.g, CARD_PX, limit(12, f.u, 8), true) < 0.015;
      let copy = false, alike = false, wait = 0;
      if (last) {
        const { part, dx, dy } = relate(f, last);
        if (part < SAME) away += Math.min(120, now - before); // something covers it, or it's gone
        least = Math.min(least, part);
        alike = part > 0.55;
        const settled = steady && f.fit >= 3;
        const got = () => {
          // It was photographed next to the outline and has been pushed into place since then: that picture has to be replaced.
          if (f.card && part >= SAME && steadyFor >= 100) {
            const { left: l, right: r, top: t, bottom: b } = f.edges, x = (l.off + r.off) / 2, y = (t.off + b.off) / 2;
            if (Math.hypot(x - dx, y - dy) > Math.hypot(x, y) + 6) {
              seen.pop(); last = f; seen.push(f); away = gone = 0; least = 1; rest = null;
              return out('got', { better: true, uncovered: true, moved: true });
            }
          }
          return out('got', { better: settled && now - tookAt < 1000 });
        };
        if (part >= PARTLY && part < SAME && settled && now - tookAt < 700) { // photographed a moment too early: now it's uncovered
          seen.pop(); last = f; seen.push(f); away = 0; least = 1; rest = null;
          return out('got', { better: true, uncovered: true });
        }
        if (part >= SAME) {
          // Another copy, or the same one again? In a tray, a new copy covers the old one for a moment and never lands
          // in exactly the same place. By hand, the card has to be out of view for a moment.
          const landed = stillFor >= 150 && rest && least < 0.85 && !exact(rest);
          if (still && seen.some(exact)) { away = 0; least = 1; rest = f; return got(); }
          if (away < 180 && least >= 0.55 && !landed) {
            if (stillFor >= 150 && (!rest || least >= 0.85)) { rest = f; least = 1; }
            if (steadyFor > 200) away = gone = 0;
            return got();
          }
          copy = true;
          wait = still ? 150 : 350;
        } else if (part < PARTLY) gone += Math.min(120, now - before);
        // Partly the same: a hand over the last card, or the next card with the same frame design. A hand moves on.
        else if (gone < 180) wait = 450;
      }
      if (still) {
        const old = seen.find((s) => s !== last && exact(s));
        if (old) { last = old; away = 0; return out('old'); } // the card on top was lifted off
      }
      // Edges alone aren't enough: a tray or a shelf has them too. The picture inside must have changed as well.
      const fresh = bg ? replaced(f, bg, ringPx) : 1;
      const again = () => copy || alike || (!!last && now - tookAt < 8000 && align(last, f, 16).score > 0.7); // pushed too far for relate
      const known = bg && Object.keys(f.edges).some((k) => f.edges[k].cover >= COVER && bg.edges[k].cover >= COVER && Math.abs(f.edges[k].off - bg.edges[k].off) <= 2);
      if (fresh >= (known ? 0.85 : 0.6)) {
        const need = Math.max(wait, [Infinity, Infinity, bg ? 420 : Infinity, 150, 100][f.fit] + (bg ? 0 : 300));
        if (steadyFor >= need) return out('new', { take: true, same: again() });
        if (bg && fresh > 0.75 && stillFor >= Math.max(330, wait) && !hand(f, ringPx)) return out('new', { take: true, same: again() });
        if (f.fit >= 3) return out('moving');
      }
      // The card may already have been in view, next to the outline or out of focus, when the background was remembered.
      // Then it doesn't look new, but four card edges along the outline are enough.
      if (f.card) return Math.max(steadyFor, stillFor) >= Math.max(wait, 500) ? out('new', { take: true, same: again() }) : out('moving');
      // No card: remember what the background looks like.
      noneAt = noneAt ?? now;
      if (now - noneAt > (bg ? 900 : 400) && (still || steady) && (!bg || fresh < 0.6 || f.fit < 2)) bg = f;
      return out('none');
    }
    return {
      step, forget,
      // The picture got brighter or darker as a whole: the last card is still the last card.
      relight() { const keep = last, old = seen; forget(); last = keep; seen = old; },
      // The card in this frame has been photographed.
      took(f, now) { last = f; seen = [...seen.slice(-11), f]; away = gone = 0; rest = null; least = 1; tookAt = now; },
      setEmpty(g) { empty = bg = look(g); last = null; seen = []; away = 0; },
      isLast: (f) => !!last && relate(f, last).part >= SAME,
      get last() { return last; },
    };
  }
  return { create, look, relate, align, replaced, changed, sides, isPlain, TW, TH, RING, FW, FH, CARD_PX };
})();
