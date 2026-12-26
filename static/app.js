/* TCG Card Scanner - browser side: camera, on-device OCR (Tesseract.js), confirm screen. */
(() => {
  'use strict';

  const CARD_ASPECT = 63 / 88;      // standard trading card width / height
  const CARD_W = 1000;              // normalized card image size for OCR
  const CARD_H = Math.round(CARD_W / CARD_ASPECT);
  // Sharpness score of the card's text areas (see sharpness()). Below OK the text reader usually fails.
  const SHARP_OK = 45;
  const SHARP_GOOD = 70;

  const GAMES = {
    pokemon: { label: 'Pokémon', printings: ['Normal', 'Holofoil', 'Reverse Holofoil'], number: '025/165' },
    mtg: { label: 'Magic', printings: ['Normal', 'Foil'], number: '146' },
    // Every version of a card (alternate art, reprint, foil) has the same code and its own TCGplayer listing.
    digimon: { label: 'Digimon', printings: ['Normal', 'Foil'], number: 'BT14-011', byCode: true },
    onepiece: { label: 'One Piece', printings: ['Normal', 'Foil'], number: 'OP01-019', byCode: true },
  };

  const $ = (id) => document.getElementById(id);
  const video = $('video');
  const state = {
    guide: Number(localStorage.getItem('guideSize') || 92) / 100,
    track: null,
    game: localStorage.getItem('game') || 'auto',
    stream: null,
    busy: false,
    confirmOpen: false,
    result: null,
    candidates: [],
    selected: null,
    prices: [],
    priceSource: '',
    recent: [],
    mode: 'single',  // 'single' | 'rapid' | 'review'
    adding: false,
    scans: [],       // rapid-scan pictures waiting for review, oldest first
  };
  const rapid = {
    on: false, paused: false, timer: 0, items: [], finish: 'normal', frame: 0, seenFrame: -1, seenAt: 0,
    shot: null, waitUntil: 0, foundAt: 0, ringPx: [], ringKey: '',
  };
  const review = { cur: null, order: localStorage.getItem('reviewOrder') === 'new' ? 'new' : 'old', reading: false, did: false, shownAt: 0 };

  // ------------------------------------------------------------------ helpers
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  function toast(msg, bad = false) {
    const t = $('toast');
    t.textContent = msg;
    t.className = 'show' + (bad ? ' bad' : '');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.className = bad ? 'bad' : ''; }, bad ? 6000 : 3500);
  }
  // Must match APP_BUILD in server.py. A scanner window left open from before an update serves this new page
  // but not its new features, so say how to fix that instead of showing "not found".
  const APP_BUILD = 11;
  const RESTART_MSG = 'The scanner program running in the background is an older version than this page, so new features (like boxes) won\'t work. Close every black "TCG Card Scanner" window, then double-click Start Scanner.bat again.';
  async function api(path, body) {
    const res = await fetch(path, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).catch(() => { throw new Error('The scanner program isn\'t running. Double-click Start Scanner.bat and leave its window open.'); });
    const data = await res.json().catch(() => ({}));
    if (res.status === 404 && path.startsWith('/api/')) { showRestartBanner(true); throw new Error(RESTART_MSG); }
    if (!res.ok) throw new Error(data.error || `Server error ${res.status}`);
    return data;
  }
  function showRestartBanner(serverOld) {
    const b = $('restart-banner');
    b.textContent = serverOld ? RESTART_MSG : 'The scanner was updated. Press Ctrl+F5 to reload this page.';
    b.hidden = false;
  }
  const money = (v) => (v == null || v === '' || isNaN(v)) ? '—' : `$${Number(v).toFixed(2)}`;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ------------------------------------------------------------------ condition pricing
  // TCGplayer's free price data has one Market Price per printing, which mostly reflects Near Mint sales.
  // Other conditions are priced as a percentage of it; the percentages are editable in Settings.
  const CONDITIONS = ['Near Mint', 'Lightly Played', 'Moderately Played', 'Heavily Played', 'Damaged'];
  const DEFAULT_PCT = { 'Near Mint': 100, 'Lightly Played': 85, 'Moderately Played': 70, 'Heavily Played': 50, 'Damaged': 30 };
  function loadPct() {
    try {
      const saved = JSON.parse(localStorage.getItem('conditionPct') || '{}');
      const out = { ...DEFAULT_PCT };
      for (const c of CONDITIONS) if (Number.isFinite(saved[c])) out[c] = saved[c];
      return out;
    } catch (e) { return { ...DEFAULT_PCT }; }
  }
  state.conditionPct = loadPct();
  // Whole cents, so 0.30 at 85% is 0.26 (no floating-point surprises).
  const conditionPrice = (base, pct) => Math.round((Math.round(base * 100) * pct) / 100) / 100;
  function renderConditionOptions() {
    const sel = $('f-condition');
    const cur = sel.value || localStorage.getItem('condition') || 'Near Mint';
    sel.innerHTML = CONDITIONS.map((c) => {
      const pct = state.conditionPct[c];
      return `<option value="${esc(c)}">${esc(c)}${pct === 100 ? '' : ` · ${pct}%`}</option>`;
    }).join('');
    sel.value = CONDITIONS.includes(cur) ? cur : 'Near Mint';
  }

  // ------------------------------------------------------------------ status chips
  async function pollStatus() {
    try {
      const s = await api('/api/status');
      if ((s.build || 0) !== APP_BUILD) showRestartBanner((s.build || 0) < APP_BUILD);
      else $('restart-banner').hidden = true;
      setCardsChip(s);
      setSheetChip(s);
      $('csv-path').textContent = s.csvPath;
      const done = Object.keys(GAMES).every((g) => s[g] && !['loading', 'building'].includes(s[g].state));
      setTimeout(pollStatus, done ? 30000 : 2000);
    } catch (e) {
      $('chip-cards').textContent = 'Server not running';
      $('chip-cards').className = 'chip bad';
      setTimeout(pollStatus, 4000);
    }
  }
  function setSheetChip(s) {
    const sheet = $('chip-sheet');
    if (s.sheetConfigured && s.sheetOutdated) {
      sheet.textContent = 'Google Sheet: update connector';
      sheet.className = 'chip warn';
      sheet.title = 'Your sheet has an older connector script. Update it to get price updates and the newest columns: open Settings → Update the connector.';
    } else {
      sheet.textContent = s.sheetConfigured ? 'Google Sheet: connected' : 'Google Sheet: not connected';
      sheet.className = 'chip ' + (s.sheetConfigured ? 'ok' : 'warn');
      sheet.title = '';
    }
    $('connector-update').hidden = !(s.sheetConfigured && s.sheetOutdated);
  }
  function markSheetOutdated(flag) { setSheetChip({ sheetConfigured: true, sheetOutdated: flag }); }
  // One chip for all games' card lists; hover shows each of them.
  function setCardsChip(s) {
    const el = $('chip-cards');
    const all = Object.entries(GAMES).filter(([g]) => s[g]).map(([g, { label }]) => ({ label, ...s[g] }));
    el.title = all.map((g) => g.message).join('\n');
    const failed = all.filter((g) => g.state === 'error');
    const building = all.find((g) => g.state === 'building');
    if (failed.length) { el.textContent = `${failed.map((g) => g.label).join(', ')}: error (hover)`; el.className = 'chip bad'; }
    else if (building) {
      const [d, t] = building.progress || [0, 0];
      el.textContent = `Downloading ${building.label} card list ${t ? Math.round((100 * d) / t) : 0}%`;
      el.className = 'chip warn';
    } else if (all.some((g) => g.state !== 'ready')) { el.textContent = 'Card lists: loading…'; el.className = 'chip'; }
    else { el.textContent = 'Card lists: ready'; el.className = 'chip ok'; }
  }

  // ------------------------------------------------------------------ game selector
  function renderGame() {
    document.querySelectorAll('[data-game]').forEach((b) => {
      b.setAttribute('aria-checked', String(b.dataset.game === state.game));
    });
  }
  document.querySelectorAll('[data-game]').forEach((b) => b.addEventListener('click', () => {
    state.game = b.dataset.game;
    localStorage.setItem('game', state.game);
    renderGame();
    if (state.mode === 'review' && review.cur) reviewGo(review.cur); // read it again as that game
  }));

  // ------------------------------------------------------------------ camera
  // Zoom: the camera's own zoom comes first, the scanner enlarges the middle of the picture for the rest.
  const zoom = { total: 1, soft: 1, max: 3, key: '', cam: null };
  // The part of the camera picture inside the outline.
  function guideRect(vw, vh, soft = zoom.soft) {
    let h = (vh / soft) * state.guide;
    let w = h * CARD_ASPECT;
    if (w > (vw / soft) * 0.92) { w = (vw / soft) * 0.92; h = w / CARD_ASPECT; }
    return { x: (vw - w) / 2, y: (vh - h) / 2, w, h };
  }
  $('guide-size').value = String(Math.round(state.guide * 100));
  $('guide-size').addEventListener('input', (e) => {
    state.guide = Number(e.target.value) / 100;
    localStorage.setItem('guideSize', e.target.value);
    layoutGuide();
    rapidForget();
  });
  function layoutGuide() {
    const vw = video.videoWidth || 1280;
    const vh = video.videoHeight || 720;
    $('video-wrap').style.aspectRatio = `${vw} / ${vh}`;
    const r = guideRect(vw, vh, 1); // the picture is enlarged on the page, the outline isn't
    const g = $('guide');
    video.style.transform = zoom.soft > 1 ? `scale(${zoom.soft})` : '';
    g.style.left = `${(100 * r.x) / vw}%`;
    g.style.top = `${(100 * r.y) / vh}%`;
    g.style.width = `${(100 * r.w) / vw}%`;
    g.style.height = `${(100 * r.h) / vh}%`;
  }
  async function startCamera(deviceId) {
    const msg = $('camera-msg');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      msg.textContent = 'This browser cannot use a camera here. Open the scanner at http://localhost:8765 in Chrome or Edge.';
      msg.hidden = false;
      return;
    }
    if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
    // Ask for the camera's highest resolution: more pixels = readable text with the card held farther back.
    const video_c = { width: { ideal: 3840 }, height: { ideal: 2160 } };
    if (deviceId) video_c.deviceId = { exact: deviceId };
    try {
      // Browsers only let a page use the camera's own zoom if it asks for it here. The user may allow just the camera.
      const open = (v) => navigator.mediaDevices.getUserMedia({ video: v, audio: false });
      state.stream = await open({ ...video_c, zoom: true }).catch((e) => {
        if (e.name === 'NotAllowedError' || e.name === 'TypeError') return open(video_c);
        throw e;
      });
    } catch (e) {
      if (deviceId && e.name !== 'NotAllowedError') return startCamera(); // saved camera unplugged: use default
      msg.textContent = e.name === 'NotAllowedError'
        ? 'Camera access was blocked. Click the camera icon in the address bar to allow it, then reload. You can still use "Scan a photo…".'
        : `No camera found (${e.name}). Plug in your webcam and reload, or use "Scan a photo…".`;
      msg.hidden = false;
      return;
    }
    video.srcObject = state.stream;
    await video.play().catch(() => {});
    msg.hidden = true;
    const track = state.stream.getVideoTracks()[0];
    const settings = track.getSettings();
    localStorage.setItem('camera', settings.deviceId || '');
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const sel = $('camera-select');
    sel.innerHTML = devices.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Camera ${i + 1}`)}</option>`).join('');
    sel.value = settings.deviceId || '';
    state.track = track;
    rapidForget();
    track.addEventListener('ended', () => {
      if (state.track !== track) return;
      rapidStop('The camera was disconnected. Plug it in and reload the page.');
      toast('The camera was disconnected. Plug it in and reload the page.', true);
    });
    setupCameraControls(track);
    layoutGuide();
    if (state.mode === 'rapid' && !rapid.paused) rapidStart();
  }
  video.addEventListener('loadedmetadata', layoutGuide);

  // The focus slider is shown only when the webcam lets the browser control it.
  function throttled(fn) {
    let busy = false, again = false;
    const run = async () => {
      if (busy) { again = true; return; }
      busy = true;
      try { await fn(); } finally {
        busy = false;
        if (again) { again = false; run(); }
      }
    };
    return run;
  }
  function setupCameraControls(track) {
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    const st = track.getSettings();
    const key = st.deviceId || 'default';
    $('cam-res').textContent = st.width && st.height ? `Camera: ${st.width}×${st.height}` : '';

    const fr = $('focus-range'), fa = $('focus-auto');
    const canFocus = !!(caps.focusDistance && caps.focusMode && caps.focusMode.includes('manual'));
    $('focus-wrap').hidden = !canFocus;
    if (canFocus) {
      const fd = caps.focusDistance;
      fr.min = fd.min; fr.max = fd.max; fr.step = fd.step || (fd.max - fd.min) / 100;
      const applyFocus = throttled(async () => {
        try {
          if (fa.checked) {
            const modes = caps.focusMode || [];
            await track.applyConstraints({ advanced: [{ focusMode: modes.includes('continuous') ? 'continuous' : 'single-shot' }] });
          } else {
            await track.applyConstraints({ advanced: [{ focusMode: 'manual', focusDistance: Number(fr.value) }] });
          }
          localStorage.setItem(`focus:${key}`, fa.checked ? 'auto' : fr.value);
        } catch (e) {
          toast(`Your camera didn't accept the focus change (${e.name}).`, true);
        }
      });
      const saved = localStorage.getItem(`focus:${key}`);
      if (saved && saved !== 'auto') { fr.value = saved; fa.checked = false; applyFocus(); }
      else { fa.checked = true; fr.value = st.focusDistance ?? fd.min; }
      fr.oninput = () => { fa.checked = false; applyFocus(); };
      fa.onchange = () => applyFocus();
    }

    setupZoom(track, caps.zoom, st.zoom, key);
    setupLight(track, caps, st, key);
  }

  function setupZoom(track, range, current, key) {
    zoom.key = `zoomx:${key}`;
    zoom.cam = null;
    if (range && range.max > range.min) {
      // Most webcams count from 100 (= 1×). If one starts at 0, there is no way to know how far it zooms: call it 4×.
      const max = range.min > 0 ? range.max / range.min : 4;
      const toCam = (z) => {
        const v = range.min > 0 ? range.min * z : range.min + ((range.max - range.min) * (z - 1)) / (max - 1);
        const step = range.step || 0;
        return Math.min(range.max, step ? range.min + Math.round((v - range.min) / step) * step : v);
      };
      const now = current == null ? 1 : range.min > 0 ? current / range.min : 1 + ((current - range.min) / (range.max - range.min)) * (max - 1);
      zoom.cam = { track, max, toCam, now };
    }
    zoom.max = Math.max(3, Math.min(10, zoom.cam ? Math.floor(zoom.cam.max * 10) / 10 : 3));
    $('zoom-range').max = zoom.max;
    const saved = Number(localStorage.getItem(zoom.key));
    setZoom(saved || (zoom.cam ? zoom.cam.now : 1), false);
  }
  const moveCameraZoom = throttled(async () => {
    const cam = zoom.cam;
    const want = Math.min(zoom.total, cam ? cam.max : 1);
    if (cam && Math.abs(want - cam.now) > 0.001) {
      try {
        await cam.track.applyConstraints({ advanced: [{ zoom: cam.toCam(want) }] });
        cam.now = want;
      } catch (e) { cam.max = cam.now; } // the camera refused: it stays where it is and the scanner does the rest
    }
    showZoom();
  });
  function showZoom() {
    zoom.soft = Math.max(1, zoom.total / (zoom.cam ? zoom.cam.now : 1));
    $('zoom-note').hidden = zoom.soft < 2.05; // enlarging adds no detail
    layoutGuide();
    rapidForget();
  }
  function setZoom(z, save = true) {
    zoom.total = Math.min(zoom.max, Math.max(1, Math.round(z * 10) / 10));
    $('zoom-range').value = zoom.total;
    $('zoom-value').textContent = `${zoom.total.toFixed(1)}×`;
    $('zoom-out').disabled = zoom.total <= 1;
    $('zoom-in').disabled = zoom.total >= zoom.max;
    if (save) localStorage.setItem(zoom.key || 'zoomx:default', zoom.total);
    if (zoom.cam) moveCameraZoom(); else showZoom();
  }
  $('zoom-range').addEventListener('input', (e) => setZoom(Number(e.target.value)));
  $('zoom-out').addEventListener('click', (e) => { e.currentTarget.blur(); setZoom(zoom.total - 0.1); });
  $('zoom-in').addEventListener('click', (e) => { e.currentTarget.blur(); setZoom(zoom.total + 0.1); });

  // Low light: a longer exposure first, if the camera lets the browser set it (that adds real detail). The scanner
  // brightens the picture for the rest. The camera's own automatic goes by the whole view, so a dark card stays dark.
  const light = { on: false, gain: 1, trim: 1, cam: null, key: '', run: 0 };
  const LIGHT_GOAL = 190;
  const lightCanvas = document.createElement('canvas');
  lightCanvas.width = 48; lightCanvas.height = 66;
  const lctx = lightCanvas.getContext('2d', { willReadFrequently: true });
  // How bright the light parts of the outline are, as the camera sees them (0 to 255).
  function brightness() {
    const r = guideRect(video.videoWidth, video.videoHeight);
    lctx.drawImage(video, r.x, r.y, r.w, r.h, 0, 0, 48, 66);
    const d = lctx.getImageData(0, 0, 48, 66).data, v = [];
    for (let i = 0; i < d.length; i += 4) v.push(d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114);
    return v.sort((a, b) => a - b)[Math.floor(v.length * 0.95)];
  }
  function setGain(g) {
    light.gain = Math.min(6, Math.max(1, g));
    video.style.filter = light.gain > 1.01 ? `brightness(${light.gain.toFixed(2)})` : '';
    $('light-range').value = light.gain;
    rapidForget(true);
  }
  function setupLight(track, caps, st, key) {
    const e = caps.exposureTime, modes = caps.exposureMode || [];
    // In units of 0.1 ms. Longer than 1/15 second would blur cards and slow the camera down.
    light.cam = e && e.max > e.min && modes.includes('manual')
      ? { track, min: e.min || 1, max: Math.min(e.max, 667), time: st.exposureTime || 156, auto: modes.includes('continuous') } : null;
    light.key = `light:${key}`;
    const saved = Number(localStorage.getItem(light.key)); // 0: off, otherwise the user's correction of the automatic brightness
    light.trim = saved || 1;
    setLight(saved > 0, false);
  }
  async function setLight(on, save = true) {
    const run = ++light.run, was = light.on;
    light.on = on;
    $('light-on').checked = on;
    $('light-range').disabled = !on;
    if (save) localStorage.setItem(light.key || 'light:default', on ? light.trim : 0);
    const cam = light.cam, wait = (ms) => new Promise((r) => setTimeout(r, ms));
    setGain(1);
    if (!on) {
      if (was && cam && cam.auto) await cam.track.applyConstraints({ advanced: [{ exposureMode: 'continuous' }] }).catch(() => {});
      return;
    }
    if (!video.videoWidth) return;
    for (let k = 0; cam && k < 6; k++) {
      const now = Math.max(6, brightness());
      if (now > LIGHT_GOAL * 0.87 && now < LIGHT_GOAL * 1.15) break;
      const time = Math.min(cam.max, Math.max(cam.min, cam.time * Math.min(4, Math.max(0.25, (LIGHT_GOAL / now) ** 2))));
      if (k && Math.abs(time / cam.time - 1) < 0.1) break;
      try { await cam.track.applyConstraints({ advanced: [{ exposureMode: 'manual', exposureTime: time }] }); } catch (e) { light.cam = null; break; }
      cam.time = time;
      await wait(450); // until the camera shows it
      if (run !== light.run) return;
    }
    setGain((LIGHT_GOAL / Math.max(6, brightness())) * light.trim);
  }
  $('light-on').addEventListener('change', (e) => { light.trim = 1; setLight(e.target.checked); });
  $('light-range').addEventListener('input', (e) => {
    const auto = Math.min(6, Math.max(1, light.gain / light.trim));
    light.run++;
    light.trim = Number(e.target.value) / auto;
    localStorage.setItem(light.key || 'light:default', light.trim);
    setGain(Number(e.target.value));
  });
  // Copies part of the camera picture, or of another picture. Low light mode only applies to the camera.
  function drawBright(ctx, src, ...box) {
    if (src === video && light.gain > 1.01) ctx.filter = `brightness(${light.gain.toFixed(2)})`;
    ctx.drawImage(src, ...box);
    ctx.filter = 'none';
  }

  // ------------------------------------------------------------------ sharpness
  // How crisp the card's text areas are (name strip + bottom strip), measured at a fixed card size so that
  // both focus blur and "card too small in the frame" lower the score. Contrast-normalized Laplacian.
  const SW = 500, SH = Math.round(SW / CARD_ASPECT);
  const sharpCanvas = document.createElement('canvas');
  sharpCanvas.width = SW; sharpCanvas.height = SH;
  const sctx = sharpCanvas.getContext('2d', { willReadFrequently: true });
  function sharpness(src, sx, sy, sw, sh) {
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(src, sx, sy, sw, sh, 0, 0, SW, SH);
    let total = 0;
    const strips = [[0.02, 0.16], [0.86, 0.99]];
    for (const [a, b] of strips) {
      const y0 = Math.round(a * SH), h = Math.round((b - a) * SH);
      const d = sctx.getImageData(0, y0, SW, h).data;
      const g = new Float32Array(SW * h);
      const hist = new Uint32Array(256);
      for (let i = 0, p = 0; p < g.length; i += 4, p++) {
        const v = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
        g[p] = v; hist[v]++;
      }
      let lo = 0, hi = 255, acc = 0;
      for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > g.length * 0.02) { lo = v; break; } }
      acc = 0;
      for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > g.length * 0.02) { hi = v; break; } }
      const range = Math.max(24, hi - lo);
      let s = 0;
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1, p = y * SW + 1; x < SW - 1; x++, p++) {
          s += Math.abs(4 * g[p] - g[p - 1] - g[p + 1] - g[p - SW] - g[p + SW]);
        }
      }
      total += s / ((SW - 2) * (h - 2)) / range;
    }
    return Math.round((total / strips.length) * 1000);
  }
  function sharpLabel(s) { return s >= SHARP_GOOD ? 'good' : s >= SHARP_OK ? 'ok' : 'bad'; }
  function meterLoop() {
    if (video.videoWidth && !document.hidden && !state.busy && state.mode !== 'review') {
      const r = guideRect(video.videoWidth, video.videoHeight);
      const s = sharpness(video, r.x, r.y, r.w, r.h);
      const m = $('focus-meter');
      m.hidden = false;
      const lvl = sharpLabel(s);
      m.className = 'focus-meter ' + lvl;
      $('focus-bar').style.width = `${Math.min(100, (100 * s) / (SHARP_GOOD * 1.4))}%`;
      $('focus-label').textContent = lvl === 'good' ? 'Sharp' : lvl === 'ok' ? 'Okay' : 'Blurry';
      $('light-note').hidden = light.on || brightness() > 110;
    }
    setTimeout(meterLoop, 300);
  }
  // Grab several frames and keep the sharpest one (hands shake, autofocus hunts).
  async function captureSharpest(frames = 6, gapMs = 110) {
    let best = null, bestScore = -1;
    for (let k = 0; k < frames; k++) {
      const r = guideRect(video.videoWidth, video.videoHeight);
      const s = sharpness(video, r.x, r.y, r.w, r.h);
      if (s > bestScore) { bestScore = s; best = cardFromSource(video, r.x, r.y, r.w, r.h); }
      if (k < frames - 1) await new Promise((res) => setTimeout(res, gapMs));
    }
    return { card: best, sharp: bestScore };
  }
  $('camera-select').addEventListener('change', (e) => startCamera(e.target.value));

  // ------------------------------------------------------------------ image capture + preprocessing
  function cardFromSource(src, sx, sy, sw, sh) {
    const c = document.createElement('canvas');
    c.width = CARD_W; c.height = CARD_H;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    drawBright(ctx, src, sx, sy, sw, sh, 0, 0, CARD_W, CARD_H);
    return c;
  }
  function captureFromVideo() {
    const r = guideRect(video.videoWidth, video.videoHeight);
    return cardFromSource(video, r.x, r.y, r.w, r.h);
  }
  function cardFromImage(img) {
    const iw = img.naturalWidth, ih = img.naturalHeight;
    const aspect = iw / ih;
    if (Math.abs(aspect - CARD_ASPECT) / CARD_ASPECT < 0.12) return cardFromSource(img, 0, 0, iw, ih);
    // Photo with background: take the largest centered card-shaped area.
    let h = ih * 0.95, w = h * CARD_ASPECT;
    if (w > iw * 0.95) { w = iw * 0.95; h = w / CARD_ASPECT; }
    return cardFromSource(img, (iw - w) / 2, (ih - h) / 2, w, h);
  }

  function otsu(hist, total) {
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, best = 0, thr = 127;
    for (let t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = total - wB; if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; thr = t; }
    }
    return thr;
  }
  // Crop a region of the card (fractions), grayscale + contrast-stretch (or binarize), optional invert.
  // even: gives every spot the same contrast, looking at that many pixels around it. For dark or unevenly lit print.
  function region(card, x0, y0, x1, y1, { scale = 1, invert = false, binarize = false, soften = 0, even = 0 } = {}) {
    const sx = Math.round(x0 * card.width), sy = Math.round(y0 * card.height);
    const sw = Math.round((x1 - x0) * card.width), sh = Math.round((y1 - y0) * card.height);
    const c = document.createElement('canvas');
    c.width = Math.round(sw * scale); c.height = Math.round(sh * scale);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    if (soften) ctx.filter = `blur(${soften}px)`; // evens out camera noise around tiny print
    ctx.drawImage(card, sx, sy, sw, sh, 0, 0, c.width, c.height);
    const img = ctx.getImageData(0, 0, c.width, c.height);
    const d = img.data, n = c.width * c.height;
    const gray = new Uint8ClampedArray(n), hist = new Uint32Array(256);
    for (let i = 0, p = 0; p < n; i += 4, p++) {
      const g = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
      gray[p] = g; hist[g]++;
    }
    if (even) {
      evenOut(gray, c.width, c.height, even);
      hist.fill(0);
      for (let p = 0; p < n; p++) hist[gray[p]]++;
    }
    let lo = 0, hi = 255, acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > n * 0.01) { lo = v; break; } }
    acc = 0;
    for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > n * 0.01) { hi = v; break; } }
    const range = Math.max(1, hi - lo);
    const thr = binarize ? otsu(hist, n) : 0;
    for (let i = 0, p = 0; p < n; i += 4, p++) {
      let v = binarize ? (gray[p] > thr ? 255 : 0) : ((gray[p] - lo) * 255) / range;
      if (invert) v = 255 - v;
      d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    return c;
  }

  // Subtracts the average around each pixel and divides by how much the brightness varies there.
  function evenOut(gray, w, h, r) {
    const W = w + 1, sum = new Float64Array(W * (h + 1)), sq = new Float64Array(W * (h + 1));
    for (let y = 0; y < h; y++) {
      for (let x = 0, s = 0, q = 0; x < w; x++) {
        const v = gray[y * w + x], i = (y + 1) * W + x + 1;
        s += v; q += v * v;
        sum[i] = sum[i - W] + s; sq[i] = sq[i - W] + q;
      }
    }
    for (let y = 0; y < h; y++) {
      const a = Math.max(0, y - r) * W, b = Math.min(h, y + r + 1) * W;
      for (let x = 0; x < w; x++) {
        const l = Math.max(0, x - r), k = Math.min(w, x + r + 1), n = ((b - a) / W) * (k - l);
        const mean = (sum[b + k] - sum[a + k] - sum[b + l] + sum[a + l]) / n;
        const dev = Math.sqrt(Math.max(0, (sq[b + k] - sq[a + k] - sq[b + l] + sq[a + l]) / n - mean * mean));
        gray[y * w + x] = 128 + ((gray[y * w + x] - mean) / Math.max(12, dev)) * 55; // 12: don't blow up plain areas
      }
    }
  }
  // Smallest (or biggest) value within r pixels, along rows and then along columns.
  function extreme(a, w, h, r, big) {
    const along = (src, n, m, at) => {
      const out = new Float32Array(src.length), q = new Int32Array(n);
      for (let j = 0; j < m; j++) {
        for (let i = 0, s = 0, e = 0; i < n + r; i++) {
          if (i < n) {
            const v = src[at(i, j)];
            while (e > s && (big ? src[at(q[e - 1], j)] <= v : src[at(q[e - 1], j)] >= v)) e--;
            q[e++] = i;
          }
          if (i < r) continue;
          while (q[s] < i - 2 * r) s++;
          out[at(i - r, j)] = src[at(q[s], j)];
        }
      }
      return out;
    };
    return along(along(a, w, h, (i, j) => j * w + i), h, w, (i, j) => i * w + j);
  }
  // White letters with art behind them. Letters are bright in red, green and blue alike and art rarely is, so the
  // darkest of the three colors hides most of the art. Then one more step, because no single one reads every card:
  // 'cut' drops the darker half, 'even' gives every spot the same contrast, 'thin' keeps only thin bright shapes.
  function whiteLetters(card, x0, y0, x1, y1, step) {
    const c = document.createElement('canvas'), sw = (x1 - x0) * card.width, sh = (y1 - y0) * card.height;
    const w = c.width = Math.round(sw * 2), h = c.height = Math.round(sh * 2), n = w * h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.filter = `blur(${step === 'thin' ? 1.2 : 1.6}px)`;
    ctx.drawImage(card, x0 * card.width, y0 * card.height, sw, sh, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h), d = img.data;
    const white = [0, 1, 2].map((k) => { // what counts as full brightness in this light
      const hist = new Uint32Array(256);
      for (let i = k; i < d.length; i += 4) hist[d[i]]++;
      let v = 255;
      for (let acc = hist[255]; v > 40 && acc <= n * 0.02; acc += hist[v]) v--;
      return v;
    });
    let g = new Float32Array(n);
    for (let i = 0; i < n; i++) g[i] = 255 * Math.min(d[i * 4] / white[0], d[i * 4 + 1] / white[1], d[i * 4 + 2] / white[2]);
    if (step === 'thin') {
      const wide = extreme(extreme(g, w, h, 8, false), w, h, 8, true);
      g = g.map((v, i) => v - wide[i]);
    }
    const sorted = Float32Array.from(g).sort(), lo = sorted[Math.floor(n * 0.02)], hi = sorted[Math.floor(n * 0.985)];
    const cut = step === 'cut' ? 0.45 : 0;
    const out = new Uint8ClampedArray(n);
    for (let i = 0; i < n; i++) out[i] = 255 - 255 * Math.max(0, ((g[i] - lo) / Math.max(1, hi - lo) - cut) / (1 - cut));
    if (step === 'even') evenOut(out, w, h, 44);
    for (let i = 0; i < n; i++) { d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = out[i]; d[i * 4 + 3] = 255; }
    ctx.putImageData(img, 0, 0);
    return c;
  }
  // The same card turned upside down.
  function turnAround(card) {
    const c = document.createElement('canvas');
    c.width = card.width; c.height = card.height;
    const ctx = c.getContext('2d');
    ctx.translate(c.width, c.height);
    ctx.rotate(Math.PI);
    ctx.drawImage(card, 0, 0);
    return c;
  }

  // ------------------------------------------------------------------ OCR (Tesseract.js, runs in this browser)
  let workersPromise = null;
  function getWorkers() {
    if (!workersPromise) {
      const chip = $('chip-ocr');
      workersPromise = (async () => {
        if (!window.Tesseract) throw new Error('The text reader (Tesseract.js) did not load. Check your internet connection and reload.');
        const make = async () => {
          const w = await Tesseract.createWorker('eng', 1);
          await w.setParameters({ preserve_interword_spaces: '1', user_defined_dpi: '300' });
          return w;
        };
        const ws = await Promise.all([make(), make()]);
        chip.textContent = 'Reader: ready'; chip.className = 'chip ok';
        return ws;
      })().catch((e) => {
        chip.textContent = 'Reader: failed (hover)'; chip.className = 'chip bad'; chip.title = e.message;
        workersPromise = null;
        throw e;
      });
    }
    return workersPromise;
  }
  async function ocr(worker, canvas, psm) {
    await worker.setParameters({ tessedit_pageseg_mode: String(psm) });
    const { data } = await worker.recognize(canvas, {}, { text: true, blocks: true });
    const lines = [];
    for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
      const t = (l.text || '').replace(/\s+/g, ' ').trim();
      if (t.length < 2) continue;
      lines.push({ text: t, h: l.bbox ? l.bbox.y1 - l.bbox.y0 : 0, conf: Math.round(l.confidence || 0) });
    }
    return { text: data.text || '', lines };
  }
  // Reads the parts of the card where each game prints its name and number. With a game selected, only its parts
  // are read, which is quicker. closer: read the same places once more in ways that bring out dark, grainy or tiny
  // print (see identifyCard).
  const TEXT_BOX = [0.06, 0.52, 0.94, 0.9];
  // How much real text there is in the text box: 12 or more on nearly every upright card, never on one that is upside down.
  const legible = (found) => found.reduce((n, l) => n + (l.conf > 30 ? (l.conf / 100) * (l.text.match(/[a-z]{3,}/gi) || []).join('').length : 0), 0);
  async function readCard(card, game, closer = false, named = false) {
    const workers = await getWorkers();
    const only = GAMES[game] ? game : null;
    const jobs = [];
    const read = (part, box, psm, opts) => jobs.push({ part, psm, canvas: region(card, ...box, opts) });
    if (!closer) read('box', TEXT_BOX, 6);
    if (closer) {
      const print = { scale: 2, soften: 1.5, even: 40 };
      if (only === 'pokemon' || only === 'mtg') {
        read('top', [0.08, 0.03, 0.75, 0.12], 11, { soften: 1.5, even: 40 });
        read('top', [0.03, 0.015, 0.97, 0.17], 6, { soften: 1.5, even: 40 });
        read('top', [0.03, 0.015, 0.97, 0.17], 11, { soften: 1.5, even: 40 });
        read('bottom', [0.0, 0.85, 0.5, 0.985], 6, print);
        read('bottom', [0.0, 0.85, 0.5, 0.985], 11, print);
        read('bottom', [0.07, 0.86, 0.45, 0.95], 6, print);
      }
      if (only === 'mtg') {
        for (const step of named ? [] : ['cut', 'even', 'thin']) jobs.push({ part: 'top', psm: 6, canvas: whiteLetters(card, 0.05, 0.03, 0.82, 0.135, step) });
        read('bottom', [0.07, 0.86, 0.45, 0.95], 6, { scale: 2, soften: 2.5, even: 30 });
        // "Basic Land — Swamp": in the middle of the card, or near the bottom when the art fills the card.
        read('type', [0.05, 0.74, 0.95, 0.9], 6);
        read('type', [0.05, 0.74, 0.95, 0.9], 11, { soften: 1.5, even: 40 });
        read('type', [0.05, 0.5, 0.95, 0.66], 6);
      } else if (only === 'pokemon') {
        read('bottom', [0.5, 0.85, 1.0, 0.985], 6, print);
        read('bottom', [0.5, 0.85, 1.0, 0.985], 11, print);
      } else if (only === 'digimon') {
        read('band', [0.14, 0.7, 0.84, 0.86], 6, { soften: 1.5, even: 40 });
        read('band', [0.2, 0.85, 0.84, 0.94], 6, { soften: 1.5, even: 40 });
        read('codes', [0.6, 0.7, 0.98, 0.83], 6, print);
        read('codes', [0.6, 0.7, 0.98, 0.83], 11, print);
        read('codes', [0.7, 0.85, 0.98, 0.94], 6, print);
      } else if (only === 'onepiece') {
        read('low', [0.08, 0.84, 0.9, 0.935], 6, { soften: 1.5, even: 40 });
        read('low', [0.08, 0.84, 0.9, 0.935], 11, { soften: 1.5, even: 40 });
        read('codes', [0.7, 0.89, 0.97, 0.975], 6, print);
        read('codes', [0.7, 0.89, 0.97, 0.975], 11, print);
        read('codes', [0.7, 0.89, 0.97, 0.975], 6, { ...print, scale: 3, soften: 2.5, even: 50 });
      }
    }
    if (!closer && (!only || only === 'pokemon' || only === 'mtg')) {
      const name = [0.03, 0.015, 0.97, 0.17], edge = [0.0, 0.86, 1.0, 0.995];
      read('top', name, 6);
      read('top', name, 11);
      read('top', name, 11, { invert: true });
      // Set code + number are tiny print in a bottom corner: bottom-left on Magic and newer Pokémon,
      // bottom-right on older Pokémon (Base Set through Sun & Moon). Zoom in on both.
      read('bottom', [0.0, 0.9, 0.45, 0.995], 6, { scale: 3 });
      read('bottom', [0.55, 0.9, 1.0, 0.995], 6, { scale: 3 });
      read('bottom', edge, 6, { scale: 2 });
      read('bottom', edge, 11, { scale: 2, binarize: true });
      read('bottom', edge, 11, { scale: 2, binarize: true, invert: true });
    }
    if (!closer && (!only || only === 'digimon')) {
      // The name is on a bar in the lower part of the card, with the code at its right end. Digimon without an
      // inherited effect (mostly Lv. 6 and up) have that bar at the very bottom.
      read('band', [0.14, 0.7, 0.84, 0.86], 6);
      read('band', [0.2, 0.868, 0.84, 0.94], 6);
      const code = [0.6, 0.715, 0.98, 0.825];
      read('codes', [0.75, 0.722, 0.975, 0.818], 6, { scale: 2 });
      read('codes', code, 6, { scale: 2, soften: 1.2 });
      read('codes', code, 11, { scale: 2, soften: 1.2 });
      read('codes', [0.75, 0.866, 0.975, 0.935], 6, { scale: 2 });
    }
    if (!closer && (!only || only === 'onepiece')) {
      // The name is centered near the bottom edge, the code is tiny print in the bottom-right corner.
      read('low', [0.08, 0.86, 0.9, 0.935], 6);
      const code = [0.73, 0.918, 0.965, 0.968];
      const tight = [0.72, 0.925, 0.91, 0.968];
      read('codes', tight, 6, { scale: 2 });
      read('codes', tight, 6, { scale: 3, soften: 2, invert: true });
      read('codes', code, 6, { scale: 3, soften: 2 });
      read('codes', code, 11, { scale: 3, soften: 2 });
    }
    const results = [];
    let next = 0;
    await Promise.all(workers.map(async (w) => {
      while (next < jobs.length) { const k = next++; results[k] = await ocr(w, jobs[k].canvas, jobs[k].psm); }
    }));
    const lines = (part) => {
      const seen = new Set();
      return jobs.flatMap((j, k) => (j.part === part ? results[k].lines : []))
        .filter((l) => !closer || /[a-z]{3}/i.test(l.text)) // evening out the contrast also brings out grain
        .filter((l) => !seen.has(l.text.toLowerCase()) && seen.add(l.text.toLowerCase()));
    };
    const texts = (part) => jobs.flatMap((j, k) => (j.part === part ? [results[k].text] : []));
    return { top: lines('top'), bottom: texts('bottom'), band: lines('band'), low: lines('low'), codes: texts('codes'), type: lines('type'), mid: lines('box'), box: legible(lines('box')) };
  }
  // Finds out which way up the card is, reads it and looks it up. If that doesn't clearly find a card, takes a closer
  // look at the small or dark print. The server says how well a reading fits: trust (higher is better), sure (this is
  // the card), exact (and this is the printing).
  async function identifyCard(card, game, sharp) {
    // quick: don't fetch matches for a reading that makes no sense, like that of an upside down card.
    const lookUp = async (text, g, quick) => {
      const result = await api('/api/identify', { game: g, ...text, blurry: sharp < SHARP_OK, quick });
      if (result.error) throw new Error(result.error);
      return result;
    };
    const first = async (c, turned, read) => {
      const text = read || await readCard(c, game);
      return { card: c, turned, text, result: await lookUp(text, game, true) };
    };
    const closer = async (r) => {
      const more = await readCard(r.card, r.result.game, true, r.result.sure);
      const text = { ...r.text };
      for (const k of Object.keys(more)) if (k !== 'box') text[k] = [...r.text[k], ...more[k]];
      const result = await lookUp(text, r.result.game, true);
      return result.trust >= r.result.trust ? { ...r, text, result } : r;
    };
    const asIs = await readCard(card, game);
    let best = null, other = null;
    // In doubt, leave the picture as it was taken.
    const fit = (r) => r.result.trust + (r.result.sure ? 0.3 : 0) + (r.turned ? 0 : 0.1);
    const pick = () => { if (other && fit(other) > fit(best)) [best, other] = [other, best]; };
    if (asIs.box < 14) { // little or no text: is there more the other way up?
      const flipped = turnAround(card), [worker] = await getWorkers();
      const box = legible((await ocr(worker, region(flipped, ...TEXT_BOX), 6)).lines);
      if (box >= 14) best = await first(flipped, true);
      else { // can't say, for example a land with art all over: see which way makes sense
        best = await first(card, false, asIs);
        if (!best.result.exact) { other = await first(flipped, true); pick(); }
      }
    }
    best = best || await first(card, false, asIs);
    if (!best.result.exact) best = await closer(best);
    if (other && !best.result.sure) { other = await closer(other); pick(); }
    if (best.result.quick) best.result = await lookUp(best.text, best.result.game, false);
    best.result.turned = best.turned;
    return best;
  }

  // ------------------------------------------------------------------ scanning flow
  function show(which) {
    $('empty-state').hidden = which !== 'empty';
    $('busy-state').hidden = which !== 'busy';
    $('confirm').hidden = which !== 'confirm';
    $('rapid-state').hidden = which !== 'rapid';
    $('review-empty').hidden = which !== 'review-empty';
    state.confirmOpen = which === 'confirm';
  }
  async function scanCard(card, sharp) {
    if (state.busy) return;
    state.busy = true;
    $('scan-btn').disabled = true;
    show('busy');
    $('busy-text').textContent = 'Reading card…';
    state.lastSharp = sharp ?? sharpness(card, 0, 0, card.width, card.height);
    const prev = $('scan-preview');
    prev.width = card.width; prev.height = card.height;
    prev.getContext('2d').drawImage(card, 0, 0);
    try {
      const { card: upright, text, result } = await identifyCard(card, state.game, state.lastSharp);
      if (result.turned) prev.getContext('2d').drawImage(upright, 0, 0);
      if (GAMES[result.game]?.byCode) $('busy-text').textContent = 'Comparing the pictures…';
      const found = await matchVersions(upright, result, text);
      state.result = found;
      openConfirm(found, text);
    } catch (e) {
      show('empty');
      toast(e.message || String(e), true);
    } finally {
      state.busy = false;
      $('scan-btn').disabled = false;
    }
  }
  function flash() {
    const f = $('flash');
    f.classList.add('on');
    requestAnimationFrame(() => requestAnimationFrame(() => f.classList.remove('on')));
  }
  $('scan-btn').addEventListener('click', async () => {
    if (!video.videoWidth) { toast('No camera image yet. Use "Scan a photo…" if you have no webcam.', true); return; }
    if (state.busy) return;
    $('scan-btn').disabled = true;
    const { card, sharp } = await captureSharpest();
    flash();
    scanCard(card, sharp);
  });
  $('file-input').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const img = new Image();
    img.onload = () => { scanCard(cardFromImage(img)); URL.revokeObjectURL(img.src); };
    img.onerror = () => toast('Could not open that image.', true);
    img.src = URL.createObjectURL(file);
    e.target.value = '';
  });

  // ------------------------------------------------------------------ version matching
  // Digimon and One Piece: every version of a card has the same code, so only the picture tells them apart.
  // Compares the scan with TCGplayer's pictures (versions.js) and puts the version that looks most like it first.
  const matcher = { worker: null, next: 1, waiting: new Map() };
  function askMatcher(card, urls) {
    return new Promise((resolve) => {
      const id = matcher.next++;
      const done = (r) => { clearTimeout(timer); matcher.waiting.delete(id); resolve(r); };
      const timer = setTimeout(() => done(null), 9000);
      matcher.waiting.set(id, done);
      if (!matcher.worker) {
        matcher.worker = new Worker('/versions.js');
        matcher.worker.onmessage = ({ data }) => matcher.waiting.get(data.id)?.(data.result);
        matcher.worker.onerror = () => { matcher.worker = null; [...matcher.waiting.values()].forEach((f) => f(null)); };
      }
      createImageBitmap(card).then((scan) => matcher.worker.postMessage({ id, scan, urls }, [scan])).catch(() => done(null));
    });
  }
  const sameCode = (list, code) => list.filter((c) => c.number && c.number === code && GAMES[c.game]?.byCode);
  // Pokémon and Magic: the number usually says which printing it is. When it couldn't be read, compare the pictures of
  // the printings that are left.
  async function matchPrinting(card, result, text) {
    const found = await comparePrintings(card, result);
    const unlike = found.versions && !found.versions.found && !found.versions.noPictures;
    if (text && result.game === 'mtg' && (!result.sure || unlike)) {
      // The name couldn't be read for sure, or none of its printings look like the scan: see what else it could be.
      const name = await spotCard(card, text, result.sure);
      if (name) return comparePrintings(card, { ...await api('/api/identify', { game: 'mtg', ...text, name }), turned: result.turned });
    }
    return found;
  }
  // Compares the scan with the pictures of all Magic cards that fit what was read a little. Returns the name of the
  // card that clearly looks like the scan.
  async function spotCard(card, text, sure) {
    const { candidates: list } = await api('/api/identify', { game: 'mtg', ...text, spot: true });
    if (!list || !list.length) return null;
    const r = await askMatcher(card, list.map((c) => c.thumb));
    if (!r || r.error || !r.looks.length) return null;
    const [[best, look]] = r.looks, name = list[best].name;
    const next = r.looks.find(([i]) => list[i].name !== name);
    // Two cards can look a bit alike, so a name that was read for sure only gives way to a very good likeness, or to a
    // card whose name nearly fits too.
    const enough = sure && list[best].score < 0.84 ? 0.75 : 0.65;
    return look >= enough && (!next || look > next[1] + 0.08) ? name : null;
  }
  async function comparePrintings(card, result) {
    const all = result.candidates, list = all.slice(0, 40), plain = (c) => c.name.replace(/\s*[([].*$/, '');
    result.candidates = list;
    const settled = result.game === 'mtg' ? result.proven : result.exact; // no need to look at pictures
    if (!list.length || settled || (result.sure === false && !result.unproven)) return result;
    const near = (c) => list[0].score - c.score < (plain(c) === plain(list[0]) ? 0.45 : 0.15); // or a card with a similar name
    const fits = result.exact ? list.slice(0, 1) : all.filter((c) => c.image && near(c));
    let group = fits.slice(0, 30);
    if (group.length < (result.unproven || result.exact ? 1 : 2) || !group[0].image) return result;
    let r = await askMatcher(card, group.map((c) => c.image));
    if (r && !r.error && !r.late && r.best < 0 && fits.length > group.length) { // some cards have over 100 printings
      const rest = fits.slice(30);
      const more = await askMatcher(card, rest.map((c) => c.thumb || c.image));
      if (more && !more.error && more.best >= 0) { r = more; group = rest; }
    }
    if (!r || r.error || r.best < 0) {
      result.versions = { found: false, noPictures: !r || !!r.error || !!r.late || r.missing.length === group.length };
      return result;
    }
    if (result.exact) return result;
    const order = r.order.map((i) => group[i]);
    result.versions = { found: true, alike: r.same.length, missing: r.missing.length };
    result.candidates = [...order, ...list.filter((c) => !order.includes(c))].slice(0, 40);
    return result;
  }
  async function matchVersions(card, result, text) {
    const list = result.candidates = result.candidates || [];
    if (!list.length && result.game !== 'mtg') return result;
    if (!GAMES[(list[0] || result).game]?.byCode) return matchPrinting(card, result, text);
    // Puts all versions of a card first, in the order the pictures suggest.
    const compare = async (some) => {
      const r = await askMatcher(card, some.map((c) => c.image));
      if (!r || r.error || r.best < 0) return { found: false, noPictures: !r || !!r.error || !!r.late || r.missing.length === some.length };
      const code = some[r.best].number;
      const order = r.order.map((i) => some[i]).filter((c) => c.number === code);
      return { found: true, code, order, alike: r.same.filter((i) => some[i].number === code).length, missing: r.missing.filter((i) => some[i].number === code).length };
    };
    let v = null, group = sameCode(list, list[0].number);
    const codeRead = (result.parsed?.numbers || []).includes(list[0].number);
    if (codeRead) v = await compare(group);
    // The code couldn't be read, or its pictures look nothing like the scan: try all matches.
    if (!v || (!v.found && !v.noPictures && list.length > group.length)) {
      const all = await compare(list.slice(0, 24));
      if (all.found) {
        // For common names the list is cut off: get every version of the card that was found.
        const q = new URLSearchParams({ game: list[0].game, q: '', number: all.code, set: '' });
        const more = sameCode((await api(`/api/search?${q}`).catch(() => ({}))).candidates || [], all.code);
        group = sameCode(list, all.code);
        group.push(...more.filter((c) => !group.some((g) => g.pid === c.pid)));
        v = group.length > all.order.length ? await compare(group) : all;
      } else v = all;
    }
    if (v.found) group = v.order;
    delete v.order;
    result.versions = v;
    result.candidates = [...group, ...list.filter((c) => !group.includes(c))];
    return result;
  }

  // ------------------------------------------------------------------ confirm screen
  function openConfirm(result, text) {
    state.candidates = result.candidates || [];
    state.versions = result.versions || null;
    const p = result.parsed || {};
    const game = GAMES[result.game] || GAMES.pokemon;
    const gameLabel = game.label;
    const read = [];
    const blurry = state.lastSharp != null && state.lastSharp < SHARP_OK;
    if (p.names && p.names[0] && p.names[0][1] >= (blurry ? 0.8 : 0.6)) read.push(`name “${p.names[0][0]}”`);
    if (p.numbers && p.numbers.length) read.push(`# ${p.numbers.join(', ')}`);
    if (p.number) read.push(`# ${p.number}`);
    if (p.setCode) read.push(`set ${p.setCode}`);
    if (p.setCodes && p.setCodes.length) read.push(`set ${p.setCodes.join(', ').toUpperCase()}`);
    $('ocr-read').textContent = read.length ? `${gameLabel} · read ${read.join(' · ')}` : `${gameLabel} · couldn't read much: try search`;
    $('ocr-read').title = text
      ? `Text the scanner read:\n\n${[['Top', text.top.map((l) => l.text).join('\n')], ['Name bar', [...text.band, ...text.low].map((l) => l.text).join('\n')],
        ['Card code', text.codes.join('\n---\n')], ['Bottom', text.bottom.join('\n---\n')]].filter(([, t]) => t.trim()).map(([k, t]) => `${k}:\n${t.trim()}`).join('\n\n')}`
      : '';
    $('scan-caption').textContent = result.turned ? 'Your scan (it was upside down)' : 'Your scan';
    const warn = $('blur-warning');
    $('dup-warning').hidden = true;
    if (blurry && state.mode === 'review') {
      warn.textContent = 'This picture is blurry, so the match may be wrong. Check it carefully, search by name below, or discard it and scan the card again.';
      warn.hidden = false;
    } else if (blurry) {
      warn.textContent = state.candidates.length
        ? 'This scan is blurry, so the match below may be wrong. Check the picture carefully, or rescan: make the outline smaller and hold the card farther from the camera (or use the Focus slider) until the sharpness bar is green.'
        : 'This scan was too blurry to read. Make the outline smaller and hold the card farther from the camera (or use the Focus slider) until the sharpness bar is green, then scan again. Or search by name below.';
      warn.hidden = false;
    } else {
      warn.hidden = true;
    }
    $('ocr-read').title += state.lastSharp != null ? `\n\nSharpness: ${state.lastSharp} (needs ${SHARP_OK}+, best ${SHARP_GOOD}+)` : '';
    $('search-name').value = '';
    $('search-number').value = '';
    $('search-set').value = '';
    $('search-number').placeholder = `# e.g. ${game.number}`;
    state.detectedLanguage = p.language || null;
    state.game_of_result = result.game;
    resetQty();
    renderCandidates();
    show('confirm');
    if (state.candidates.length) selectCandidate(0);
    else { clearForm(); $('search-name').focus(); }
  }
  function renderCandidates() {
    const box = $('candidates');
    const [first] = state.candidates, v = state.versions, n = first ? sameCode(state.candidates, first.number).length : 0;
    $('cand-count').textContent = !first ? 'No match found'
      : n > 1 ? `Matches (${state.candidates.length}) — ${first.number} comes in ${n} versions`
        : `Matches (${state.candidates.length}) — pick the exact printing`;
    const note = $('version-note');
    note.hidden = !first || (n < 2 && !v);
    note.classList.toggle('check', !(v && v.found && !v.alike));
    if (!note.hidden) {
      note.textContent = !v || v.noPictures ? 'The pictures didn\'t load, so the scanner couldn\'t compare them. Pick yours by its picture.'
        : !v.found ? 'None of these look much like your scan. Pick your card if you see it, or search by name or number below.'
          : v.alike ? `The first ${v.alike + 1} look alike. Check your card for a stamp or foil pattern, then pick yours.`
            : state.candidates.length > 1 ? 'The first one looks most like your card.' : 'It looks like your card.';
      if (v && v.found && v.missing) note.textContent += ` ${v.missing === 1 ? '1 version has' : `${v.missing} versions have`} no picture to compare.`;
    }
    const badge = (i) => (!v || !v.found || i > v.alike ? '' : `<span class="c-badge${v.alike ? ' alike' : ''}">${v.alike ? 'Looks alike' : 'Best match'}</span>`);
    if (!state.candidates.length) {
      box.innerHTML = '<div class="no-cands">Nothing matched what the scanner read. Type the card name (and number if you can) below and press Search, or rescan with better lighting.</div>';
      return;
    }
    box.innerHTML = state.candidates.map((c, i) => `
      <button type="button" class="cand" data-i="${i}" aria-pressed="false" title="${esc(c.name)}${c.shownName ? ` (“${esc(c.shownName)}”)` : ''} — ${esc(c.set)} ${esc(c.number)}">
        ${badge(i)}<img loading="lazy" src="${esc(c.image)}" alt="">
        <div class="c-name">${esc(c.name)}</div>${c.shownName ? `
        <div class="c-set">“${esc(c.shownName)}”</div>` : ''}
        <div class="c-set">${esc(c.setCode || c.set)} ${esc(c.number)}</div>
      </button>`).join('');
    box.querySelectorAll('.cand').forEach((b) => b.addEventListener('click', () => selectCandidate(Number(b.dataset.i))));
    box.querySelectorAll('.cand img').forEach(imageFallback);
  }
  // Some TCGplayer products have no large image: try the small one, then hide the broken icon.
  function imageFallback(img) {
    img.addEventListener('error', () => {
      if (img.src.includes('_400w')) img.src = img.src.replace('_400w', '_200w');
      else img.style.visibility = 'hidden';
    });
  }
  imageFallback($('match-image'));
  function clearForm() {
    state.selected = null;
    ['f-name', 'f-set', 'f-setcode', 'f-number', 'f-rarity', 'f-price', 'f-colorid', 'f-cardtype', 'f-subtype', 'f-mv']
      .forEach((id) => { $(id).value = ''; });
    $('f-printing').innerHTML = '<option>Normal</option>';
    $('match-image').removeAttribute('src');
    $('match-image').style.visibility = 'hidden';
    $('match-caption').textContent = '';
    $('price-note').textContent = '';
    $('finish-note').hidden = true;
    $('tcg-link').hidden = true;
    state.prices = [];
    if (state.mode === 'review' && review.cur) {
      $('f-condition').value = review.cur.condition;
      $('f-printing').innerHTML = `<option>${review.cur.finish === 'foil' ? 'Foil' : 'Normal'}</option>`;
    }
    updateTotal();
  }
  // Which printing fits the foil / non-foil choice made while rapid scanning. note: something to double-check.
  function printingFor(rows, finish, byCode) {
    const first = (list) => list.find((r) => r.market != null) || list[0];
    if (!finish || !rows.length) return { row: first(rows), note: '' };
    const foils = rows.filter((r) => /foil/i.test(r.printing));
    const plain = rows.filter((r) => !/foil/i.test(r.printing));
    const names = foils.map((r) => r.printing).join(' and ');
    if (finish === 'foil') {
      if (!foils.length && byCode) return { row: first(rows), note: 'You scanned this as foil, but TCGplayer lists this version as non-foil. Check whether yours is one of the other versions above.' };
      if (!foils.length) return { row: first(rows), note: 'You scanned this as foil, but TCGplayer lists no foil version of this printing. Check that it\'s the right one.' };
      return { row: first(foils), note: foils.length > 1 ? `This card comes as ${names}. Check which one you have.` : '' };
    }
    // (Digimon and One Piece rares are always listed as foil, so there it isn't worth a remark.)
    if (!plain.length) return { row: first(foils), note: byCode ? '' : `You scanned this as non-foil, but TCGplayer only lists it as ${names}.` };
    return { row: first(plain), note: '' };
  }
  // The price arrives a moment after the card; adding waits for it (see the submit handler).
  function selectCandidate(i) { state.pricesReady = loadCandidate(i); return state.pricesReady; }
  async function loadCandidate(i) {
    const c = state.candidates[i];
    state.selected = c;
    document.querySelectorAll('.cand').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.i) === i)));
    $('match-image').style.visibility = '';
    $('match-image').src = c.image;
    $('match-caption').textContent = `${c.set} · ${c.number}`;
    $('f-name').value = c.name;
    $('f-set').value = c.set;
    $('f-setcode').value = c.setCode || '';
    $('f-number').value = c.number || '';
    $('f-rarity').value = c.rarity || '';
    $('f-colorid').value = c.colorIdentity || '';
    $('f-cardtype').value = c.cardType || '';
    $('f-subtype').value = c.subtype || '';
    $('f-mv').value = c.manaValue ?? '';
    $('f-language').value = (c.game === 'mtg' ? state.detectedLanguage : c.language) || state.detectedLanguage || 'English';
    const scan = state.mode === 'review' ? review.cur : null;
    const savedCond = scan ? scan.condition : localStorage.getItem('condition');
    $('f-condition').value = CONDITIONS.includes(savedCond) ? savedCond : 'Near Mint';
    $('tcg-link').hidden = !c.url;
    if (c.url) $('tcg-link').href = c.url;
    $('f-printing').innerHTML = '<option>Loading prices…</option>';
    $('f-price').value = '';
    state.prices = [];
    updateTotal();
    $('price-note').textContent = '';
    $('finish-note').hidden = true;
    let rows = [];
    let source = '';
    try {
      if (c.gid && c.pid) {
        const q = new URLSearchParams({ cat: c.cat, gid: c.gid, pid: c.pid });
        if (c.etchedPid) q.set('etchedPid', c.etchedPid);
        const r = await api(`/api/prices?${q}`);
        rows = r.prices || [];
        source = 'TCGplayer Market Price, updated daily';
      }
    } catch (e) { /* fall through to Scryfall prices */ }
    if (!rows.length && c.scryfallPrices) {
      const sp = c.scryfallPrices;
      if (sp.usd) rows.push({ printing: 'Normal', market: Number(sp.usd) });
      if (sp.usd_foil) rows.push({ printing: 'Foil', market: Number(sp.usd_foil) });
      if (sp.usd_etched) rows.push({ printing: 'Foil Etched', market: Number(sp.usd_etched) });
      source = 'TCGplayer Market Price via Scryfall';
    }
    if (state.selected !== c) return; // user clicked another card meanwhile
    state.prices = rows;
    state.priceSource = source;
    const sel = $('f-printing');
    if (!rows.length) {
      sel.innerHTML = (GAMES[c.game] || GAMES.pokemon).printings.map((p) => `<option>${p}</option>`).join('');
      if (scan && scan.finish === 'foil') sel.selectedIndex = 1;
      $('price-note').textContent = 'TCGplayer has no price for this printing right now. Type a price if you know it.';
      return;
    }
    sel.innerHTML = rows.map((r, k) => `<option value="${k}">${esc(r.printing)} — ${money(r.market ?? r.mid ?? r.low)}</option>`).join('');
    const pick = printingFor(rows, scan && scan.finish, GAMES[c.game]?.byCode);
    sel.value = String(rows.indexOf(pick.row));
    $('finish-note').textContent = pick.note;
    $('finish-note').hidden = !pick.note;
    applyPrinting();
  }
  // ------------------------------------------------------------------ storage boxes
  // The server hands out the numbers when a card is added; this side only shows what the next ID will be.
  state.boxes = { current: '', boxes: [] };
  const boxLabel = (name, n) => `${name}${/\d$/.test(name) ? '-' : ''}${String(n).padStart(4, '0')}`;
  const boxRange = (name, start, count) => (count > 1
    ? `${boxLabel(name, start)}–${boxLabel(name, start + count - 1)}` : boxLabel(name, start));
  // The box the next card goes into. In review every picture has its own box, chosen while scanning.
  const boxName = () => (state.mode === 'review' && review.cur ? review.cur.box : state.boxes.current) || '';
  const currentBox = () => state.boxes.boxes.find((b) => b.name === boxName()) || null;

  async function loadBoxes() {
    try { setBoxes(await api('/api/boxes')); } catch (e) { toast(e.message, true); }
  }
  async function changeBoxes(body) {
    const r = await api('/api/boxes', body);
    setBoxes(r);
    return r;
  }
  function setBoxes(b) {
    state.boxes = b;
    renderBoxBar();
    renderBoxRows();
    updateBoxPreview();
  }
  function renderBoxBar() {
    const sel = $('box-select');
    sel.innerHTML = '<option value="">No box</option>'
      + state.boxes.boxes.map((b) => `<option value="${esc(b.name)}">${esc(b.name)}</option>`).join('');
    const name = boxName();
    if (name && !currentBox()) sel.innerHTML += `<option value="${esc(name)}">${esc(name)} (deleted)</option>`;
    sel.value = name;
    const b = currentBox();
    $('box-next').innerHTML = b
      ? `${{ review: 'Its number', rapid: 'Numbers are given out in Review, from' }[state.mode] || 'Next card:'} <b>${esc(b.nextId)}</b>`
      : (state.boxes.boxes.length ? 'Cards won\'t get a box number.' : 'Add a box to number cards as you sort them.');
  }
  function updateBoxPreview() {
    const b = currentBox();
    const wrap = $('f-boxid').closest('.box-preview');
    $('box-preview-label').textContent = b ? `Box ${b.name} · ID` : 'Box ID';
    $('f-boxid').textContent = b ? boxRange(b.name, b.next, qtyValue() || 1) : 'No box selected';
    wrap.classList.toggle('none', !b);
  }
  $('box-select').addEventListener('change', async (e) => {
    const name = e.target.value;
    e.target.blur();
    if (state.mode === 'review') {
      if (review.cur) await patchScan(review.cur, { box: name });
      renderBoxBar();
      updateBoxPreview();
      return;
    }
    try { await changeBoxes({ action: 'select', name }); } catch (err) { toast(err.message, true); renderBoxBar(); }
  });

  // Manage boxes window
  function boxStatus(msg, kind = '') {
    const st = $('box-status');
    st.textContent = msg;
    st.className = `small ${kind}`;
  }
  function renderBoxRows() {
    const list = state.boxes.boxes;
    $('box-empty').hidden = list.length > 0;
    $('box-rows').innerHTML = list.map((b, i) => `
      <tr data-name="${esc(b.name)}">
        <td><input class="box-name" value="${esc(b.name)}" maxlength="24" aria-label="Box name" autocomplete="off"></td>
        <td><input class="box-next-in num-in" value="${b.next}" inputmode="numeric" aria-label="Next number for ${esc(b.name)}" autocomplete="off"></td>
        <td class="next-id">${esc(b.nextId)}${b.name === state.boxes.current ? ' <span class="muted small">(in use)</span>' : ''}</td>
        <td class="acts">
          <button type="button" class="btn ghost" data-act="up" ${i === 0 ? 'disabled' : ''} aria-label="Move ${esc(b.name)} up">↑</button>
          <button type="button" class="btn ghost" data-act="down" ${i === list.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(b.name)} down">↓</button>
          <button type="button" class="btn ghost" data-act="use" ${b.name === state.boxes.current ? 'disabled' : ''}>Use</button>
          <button type="button" class="btn ghost danger" data-act="delete">Delete</button>
        </td>
      </tr>`).join('');
  }
  async function saveBoxRow(tr, field) {
    const name = tr.dataset.name;
    const input = tr.querySelector(field === 'name' ? '.box-name' : '.box-next-in');
    const value = input.value.trim();
    const box = state.boxes.boxes.find((b) => b.name === name);
    if (!box || value === String(field === 'name' ? box.name : box.next)) return;
    try {
      await changeBoxes(field === 'name' ? { action: 'update', name, newName: value } : { action: 'update', name, next: value });
      if (field === 'name') {
        // Pictures waiting for review follow the box to its new name (the server renamed the saved ones).
        for (const s of new Set([...state.scans, ...rapid.items])) if (s.box === name) { s.box = value; if (!s.id) s.dirty = true; drawShot(s); }
        renderBoxBar();
        updateBoxPreview();
      }
      boxStatus(field === 'name'
        ? `Renamed "${name}" to "${value}". Cards already added keep their old IDs.`
        : `Box ${name} continues at ${boxLabel(name, Number(value))}.`, 'ok');
    } catch (e) {
      boxStatus(e.message, 'bad');
      input.value = field === 'name' ? box.name : box.next;
    }
  }
  $('box-rows').addEventListener('change', (e) => {
    const tr = e.target.closest('tr');
    if (e.target.classList.contains('box-name')) saveBoxRow(tr, 'name');
    else if (e.target.classList.contains('box-next-in')) saveBoxRow(tr, 'next');
  });
  $('box-rows').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const name = btn.closest('tr').dataset.name;
    const act = btn.dataset.act;
    try {
      if (act === 'delete') {
        if (!confirm(`Delete box "${name}" from the scanner?\n\nCards already in your sheet keep their box IDs. If you add a box with this name again, choose its next number so IDs don't repeat.`)) return;
        await changeBoxes({ action: 'delete', name });
        boxStatus(`Deleted box "${name}".`, 'ok');
      } else if (act === 'use') {
        await changeBoxes({ action: 'select', name });
        if (state.mode === 'review' && review.cur) { await patchScan(review.cur, { box: name }); renderBoxBar(); updateBoxPreview(); }
        boxStatus(`New cards go in box ${name}.`, 'ok');
      } else {
        await changeBoxes({ action: 'move', name, direction: act });
      }
    } catch (err) { boxStatus(err.message, 'bad'); }
  });
  async function addBox() {
    const name = $('new-box-name').value.trim();
    const next = $('new-box-next').value.trim() || '1';
    try {
      await changeBoxes({ action: 'add', name, next });
      if (state.mode === 'review' && review.cur) { await patchScan(review.cur, { box: state.boxes.current }); renderBoxBar(); updateBoxPreview(); }
      $('new-box-name').value = '';
      $('new-box-next').value = '1';
      boxStatus(`Added box ${name}. New cards go in it, starting at ${boxLabel(name, Number(next))}.`, 'ok');
      $('new-box-name').focus();
    } catch (e) { boxStatus(e.message, 'bad'); }
  }
  $('add-box').addEventListener('click', addBox);
  // Enter inside the window saves the field instead of closing the window.
  $('boxes-form').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
    e.preventDefault();
    if (e.target.id === 'new-box-name' || e.target.id === 'new-box-next') addBox();
    else e.target.dispatchEvent(new Event('change', { bubbles: true }));
  });
  $('manage-boxes').addEventListener('click', async () => {
    boxStatus('');
    await loadBoxes();
    $('boxes-dialog').showModal();
    if (!state.boxes.boxes.length) $('new-box-name').focus();
  });

  // ------------------------------------------------------------------ quantity
  const qtyValue = () => {
    const n = parseInt($('f-qty').value, 10);
    return Number.isFinite(n) && n >= 1 ? n : null;
  };
  function updateTotal() {
    updateBoxPreview();
    const q = qtyValue();
    const p = parseFloat(String($('f-price').value).replace(/[$,]/g, ''));
    $('f-total').textContent = q && Number.isFinite(p)
      ? `${q > 1 ? `${q} × ${money(p)} = ` : ''}${money(Math.round(q * Math.round(p * 100)) / 100)}`
      : '—';
  }
  function resetQty() { $('f-qty').value = '1'; updateTotal(); }
  $('f-qty').addEventListener('input', (e) => {
    const digits = e.target.value.replace(/\D/g, '').slice(0, 4);
    if (digits !== e.target.value) e.target.value = digits;
    updateTotal();
  });
  $('f-qty').addEventListener('focus', (e) => e.target.select());
  $('f-qty').addEventListener('blur', (e) => { if (!qtyValue()) { e.target.value = '1'; updateTotal(); } });
  $('f-price').addEventListener('input', updateTotal);

  function applyPrinting() {
    const r = state.prices[Number($('f-printing').value)];
    if (!r) { updateTotal(); return; }
    const base = r.market ?? r.mid ?? r.low;
    const cond = $('f-condition').value;
    const pct = state.conditionPct[cond] ?? 100;
    if (base == null) { $('f-price').value = ''; updateTotal(); return; }
    const price = conditionPrice(Number(base), pct);
    $('f-price').value = price.toFixed(2);
    updateTotal();
    const basis = r.market != null ? 'Market Price' : r.mid != null ? 'Mid price' : 'Low price';
    const extra = [r.low != null ? `low ${money(r.low)}` : '', r.mid != null ? `mid ${money(r.mid)}` : ''].filter(Boolean).join(', ');
    $('price-note').textContent = pct === 100
      ? `${basis} ${money(base)} (${state.priceSource}${extra ? `; ${extra}` : ''}). This mostly reflects Near Mint sales.`
      : `${cond}: ${pct}% of the ${basis} ${money(base)} = ${money(price)}. An estimate: TCGplayer's free data has one price per printing, mostly from Near Mint sales. Change the percentages in Settings.`;
  }
  $('f-printing').addEventListener('change', (e) => {
    $('finish-note').hidden = true;
    const text = e.target.options[e.target.selectedIndex]?.text || '';
    if (state.mode === 'review' && review.cur) patchScan(review.cur, { finish: /foil/i.test(text) ? 'foil' : 'normal' });
    applyPrinting();
  });
  $('f-condition').addEventListener('change', (e) => {
    if (state.mode === 'review' && review.cur) patchScan(review.cur, { condition: e.target.value });
    else setCondition(e.target.value);
    applyPrinting();
  });

  async function doSearch() {
    const q = $('search-name').value.trim();
    const number = $('search-number').value.trim();
    const set = $('search-set').value.trim();
    if (!q && !number) { $('search-name').focus(); return; }
    let game = state.game_of_result || (state.game === 'auto' ? 'pokemon' : state.game);
    if (state.game !== 'auto') game = state.game;
    const params = new URLSearchParams({ game, q, number, set });
    const card = state.result; // the scan this search is for
    const turn = state.searchTurn = (state.searchTurn || 0) + 1;
    $('cand-count').textContent = 'Searching…';
    $('version-note').hidden = true;
    try {
      const r = await matchVersions($('scan-preview'), await api(`/api/search?${params}`));
      if (turn !== state.searchTurn || card !== state.result || !state.confirmOpen) return; // moved on meanwhile
      state.candidates = r.candidates || [];
      state.versions = r.versions || null;
      renderCandidates();
      if (state.candidates.length) selectCandidate(0); else clearForm();
    } catch (e) { toast(e.message, true); }
  }
  $('search-btn').addEventListener('click', doSearch);
  ['search-name', 'search-number', 'search-set'].forEach((id) => $(id).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); doSearch(); }
  }));

  $('confirm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.adding) return; // Enter pressed twice
    if (state.mode === 'review' && performance.now() - review.shownAt < 400) return; // meant for the previous card
    state.adding = true;
    const btn = $('add-btn');
    btn.disabled = true;
    try { await addCard(); } finally { state.adding = false; btn.disabled = false; }
  });
  async function addCard() {
    // Pressed Enter before the price arrived: wait for it instead of recording a card without one.
    for (let p = null; p !== state.pricesReady;) { p = state.pricesReady; await p; }
    const c = state.selected || {};
    const scan = state.mode === 'review' ? review.cur : null;
    const printingSel = $('f-printing');
    const pr = state.prices[Number(printingSel.value)];
    const row = {
      game: c.game || state.game_of_result || 'pokemon',
      name: $('f-name').value.trim(),
      set: $('f-set').value.trim(),
      setCode: $('f-setcode').value.trim(),
      number: $('f-number').value.trim(),
      rarity: $('f-rarity').value.trim(),
      printing: pr ? pr.printing : printingSel.options[printingSel.selectedIndex]?.text || '',
      condition: $('f-condition').value,
      language: $('f-language').value,
      colorIdentity: $('f-colorid').value.trim(),
      cardType: $('f-cardtype').value.trim(),
      subtype: $('f-subtype').value.trim(),
      manaValue: $('f-mv').value.trim(),
      box: boxName(),
      scanId: scan ? scan.id : '',
      quantity: qtyValue(),
      price: $('f-price').value.trim(),
      url: c.url || '',
      productId: c.pid || '',
    };
    if (!row.name) { toast('Card name is empty.', true); $('f-name').focus(); return; }
    if (!row.quantity) { toast('Quantity must be 1 or more.', true); $('f-qty').focus(); return; }
    try {
      const r = await api('/api/add', { row });
      if (r.scanGone && scan) reviewGo(dropScan(scan));
      if (!r.ok) throw new Error(r.error || 'Could not save.');
      row.boxId = r.boxId || '';
      if (r.boxes) setBoxes(r.boxes);
      row.savedTo = r.sheet ? 'Sheet + CSV' : 'CSV only';
      row.sheetError = r.sheetError;
      if (r.sheetOutdated) {
        row.savedTo = 'Sheet (partial) + CSV';
        row.sheetError = 'Your sheet connector is out of date, so the sheet is missing the newest columns (box ID, card details, quantity). collection.csv has everything.';
      }
      state.recent.unshift(row);
      renderRecent();
      const what = `${row.quantity > 1 ? `${row.quantity} × ` : ''}${row.name}${row.boxId ? ` as ${row.boxId}` : ''}`;
      const totalTxt = row.price ? ` (${money(row.quantity * Number(row.price))})` : '';
      if (r.sheet && r.sheetOutdated) {
        toast(`Added ${what}, but your Google Sheet connector is out of date, so the sheet is missing the box ID, card details and quantity. Update it in Settings (see "Update the connector").`, true);
        markSheetOutdated(true);
      } else if (r.sheet) toast(`Added ${what}${totalTxt} to your Google Sheet`);
      else if (r.sheetError) toast(`Saved ${what} to collection.csv, but the Google Sheet failed: ${r.sheetError}`, true);
      else toast(`Saved ${what} to collection.csv. Connect a Google Sheet in Settings.`);
      if (scan) {
        document.activeElement?.blur();
        review.did = true;
        const next = dropScan(scan);
        if (review.cur === scan) reviewGo(next);
      } else {
        show('empty');
        $('scan-btn').focus();
      }
    } catch (err) {
      toast(err.message, true);
    }
  }
  $('cancel-btn').addEventListener('click', (e) => {
    if (state.mode === 'review') { e.currentTarget.blur(); if (!state.adding) reviewStep(1); return; }
    show('empty');
    $('scan-btn').focus();
  });

  function renderRecent() {
    const tbody = $('recent-table').querySelector('tbody');
    const lineTotal = (r) => (r.price === '' || r.price == null ? null : r.quantity * Number(r.price));
    tbody.innerHTML = state.recent.map((r) => `
      <tr><td class="box-cell">${esc(r.boxId || '—')}</td><td>${esc(r.name)}</td><td>${esc(r.set)}</td><td>${esc(r.number)}</td><td>${esc(r.printing)}</td>
      <td>${esc(r.condition)}</td><td>${esc(r.language)}</td><td class="num">${r.quantity}</td>
      <td class="num">${money(r.price)}</td><td class="num">${money(lineTotal(r))}</td>
      <td class="${r.savedTo === 'Sheet + CSV' ? 'saved-ok' : 'saved-warn'}" title="${esc(r.sheetError || '')}">${esc(r.savedTo)}</td></tr>`).join('');
    $('recent-empty').hidden = state.recent.length > 0;
    const cards = state.recent.reduce((s, r) => s + r.quantity, 0);
    const total = state.recent.reduce((s, r) => s + (lineTotal(r) || 0), 0);
    $('recent-total').textContent = state.recent.length ? `${cards} card${cards > 1 ? 's' : ''} · ${money(total)}` : '';
  }

  // ------------------------------------------------------------------ keyboard
  document.addEventListener('keydown', (e) => {
    const el = document.activeElement;
    const typing = ['INPUT', 'SELECT', 'TEXTAREA'].includes(el?.tagName) && el.type !== 'range'; // sliders don't take text
    if (document.querySelector('dialog[open]')) return;
    const plainKey = !typing && !e.ctrlKey && !e.altKey && !e.metaKey;
    if (plainKey && state.mode !== 'review' && ['+', '=', '-'].includes(e.key)) {
      e.preventDefault();
      setZoom(zoom.total + (e.key === '-' ? -0.1 : 0.1));
      return;
    }
    if (state.mode === 'rapid') {
      if (!plainKey || e.repeat) return;
      const k = e.key.toLowerCase();
      if (k === ' ') { if (rapid.on) shootNow(); else rapidStart(); }
      else if (k === 'escape') rapidPause();
      else if (k === 'backspace') rapidUndo();
      else if (k === 'f') setFinish(rapid.finish === 'foil' ? 'normal' : 'foil');
      else if (k === 'l') rapidApply();
      else if (/^[1-5]$/.test(k)) setCondition(CONDITIONS[Number(k) - 1]);
      else return;
      e.preventDefault();
      return;
    }
    if (state.mode === 'review' && plainKey && ['ArrowLeft', 'ArrowRight', 'Delete'].includes(e.key)) {
      e.preventDefault();
      if (state.adding) return;
      if (e.key === 'Delete') reviewDiscard(); else reviewStep(e.key === 'ArrowLeft' ? -1 : 1);
      return;
    }
    if (e.key === ' ' && !typing && !state.confirmOpen && state.mode === 'single') { e.preventDefault(); $('scan-btn').click(); }
    else if (/^[0-9]$/.test(e.key) && state.confirmOpen && !typing && !e.ctrlKey && !e.altKey && !e.metaKey) {
      // Number keys go straight to Quantity: scan, type 16, press Enter.
      e.preventDefault();
      const q = $('f-qty');
      q.focus();
      q.value = e.key === '0' ? '' : e.key;
      q.setSelectionRange(q.value.length, q.value.length);
      updateTotal();
    }
    else if (e.key === 'Escape' && state.confirmOpen) { e.preventDefault(); $('cancel-btn').click(); }
    else if (e.key === 'Enter' && state.confirmOpen && !typing && document.activeElement?.tagName !== 'BUTTON') {
      e.preventDefault(); if (!e.repeat) $('confirm').requestSubmit();
    }
  });

  // ------------------------------------------------------------------ rapid scan
  // Photographs every card by itself as soon as it fills the outline. watch.js decides when; it looks at a tiny
  // grayscale copy of the outline plus a border around it.
  const { TW, TH, RING, FW, FH } = CardWatch;
  const watch = CardWatch.create();
  const tinyCanvas = document.createElement('canvas');
  tinyCanvas.width = FW; tinyCanvas.height = FH;
  const tctx = tinyCanvas.getContext('2d', { willReadFrequently: true });

  function tinyFrame() {
    const vw = video.videoWidth, vh = video.videoHeight;
    const r = guideRect(vw, vh);
    const k = r.w / TW;
    tctx.fillStyle = '#000';
    tctx.fillRect(0, 0, FW, FH);
    tctx.imageSmoothingQuality = 'medium';
    tctx.drawImage(video, r.x - RING * k, r.y - RING * k, FW * k, FH * k, 0, 0, FW, FH);
    const d = tctx.getImageData(0, 0, FW, FH).data;
    const g = new Uint8ClampedArray(FW * FH);
    for (let i = 0, p = 0; p < g.length; i += 4, p++) g[p] = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) * light.gain;
    // The part of the border that is inside the camera picture (a big outline leaves none above and below).
    const key = `${vw}x${vh}@${state.guide}/${zoom.soft}`;
    if (rapid.ringKey !== key) {
      rapid.ringKey = key;
      rapid.ringPx = [];
      for (let y = 0; y < FH; y++) {
        for (let x = 0; x < FW; x++) {
          if (x >= RING - 5 && x < RING + TW + 5 && y >= RING - 5 && y < RING + TH + 5) continue;
          const px = r.x + (x + 0.5 - RING) * k, py = r.y + (y + 0.5 - RING) * k;
          if (px > k && py > k && px < vw - k && py < vh - k) rapid.ringPx.push(y * FW + x);
        }
      }
    }
    return g;
  }

  function rapidStatus(text, cls = '') {
    const el = $('rapid-status');
    if (uploads.error) { text = uploads.error; cls = 'bad'; } // stays up until saving works again
    if (el.textContent !== text) el.textContent = text;
    el.className = cls;
  }
  function watchFrames() {
    if (!rapid.on || !video.requestVideoFrameCallback) return;
    video.requestVideoFrameCallback(() => { rapid.frame++; watchFrames(); });
  }
  const READY = 'Ready. Fill the outline with a card.';
  function rapidTick() {
    if (!rapid.on) return;
    rapid.timer = setTimeout(rapidTick, 60);
    if (!video.videoWidth || video.readyState < 2) return;
    const now = performance.now();
    // Slow webcams repeat frames; comparing a frame with itself would look like "not moving".
    if (video.requestVideoFrameCallback && rapid.frame === rapid.seenFrame && now - rapid.seenAt < 500) return;
    rapid.seenFrame = rapid.frame; rapid.seenAt = now;
    if (now < rapid.waitUntil) return; // the outline is being changed
    const g = tinyFrame();
    const r = watch.step(g, now, rapid.ringPx);
    $('guide').classList.toggle('fit', r.take || r.state === 'got');
    if (r.take) { rapidShoot(r.frame, r.same); return; }
    if (r.moved && !rapid.shot) { retakeLast(r.frame); return; }
    if (rapid.shot) improveShot(r, now);
    if (r.state === 'moving') {
      rapid.foundAt = rapid.foundAt || now;
      if (!rapid.shot && now - rapid.foundAt > 500) rapidStatus('Hold the card still for a moment.', 'warn');
      return;
    }
    rapid.foundAt = 0;
    if (r.state === 'old') rapidStatus('This card already has a picture. Waiting for the next one.');
    else if (r.state === 'empty' || r.state === 'none') rapidStatus(READY);
  }

  function beep(good) {
    if (!$('rapid-sound').checked) return;
    try {
      rapid.audio = rapid.audio || new AudioContext();
      const ctx = rapid.audio;
      if (ctx.state === 'suspended') {
        if (!navigator.userActivation || navigator.userActivation.hasBeenActive) ctx.resume().then(() => beep(good)).catch(() => {});
        return;
      }
      (good ? [[880, 0]] : [[300, 0], [300, 0.16]]).forEach(([hz, at]) => {
        const o = ctx.createOscillator(), v = ctx.createGain();
        const t = ctx.currentTime + at;
        o.frequency.value = hz;
        v.gain.setValueAtTime(0.12, t);
        v.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
        o.connect(v).connect(ctx.destination);
        o.start(t); o.stop(t + 0.13);
      });
    } catch (e) { /* no sound device */ }
  }
  function cropTo(src, r, w) {
    const c = document.createElement('canvas');
    c.width = Math.round(w); c.height = Math.round(w / CARD_ASPECT);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    drawBright(ctx, src, r.x, r.y, r.w, r.h, 0, 0, c.width, c.height);
    return c;
  }
  // Take a picture now. The first sharp frame counts right away; for up to a second after that, a better one of
  // the same card replaces it (sharper, or without the hand that was still in front of it).
  function rapidShoot(frame, same, more = {}) {
    saveShot();
    const now = performance.now();
    watch.took(frame, now);
    rapid.shot = { at: now, betterAt: now, score: -1, best: null, frames: 0, item: null, same,
      box: state.boxes.current || '', condition: $('rapid-condition').value, finish: rapid.finish, ...more };
    grabFrame(rapid.shot, now);
    if (rapid.shot.score >= SHARP_OK) showShot(rapid.shot);
  }
  // The last card was photographed before it was in place: take it again with the same settings.
  function retakeLast(frame) {
    const prev = rapid.items[rapid.items.length - 1];
    if (!prev) return;
    const { box, condition, finish, dup } = prev;
    deleteScan(prev);
    rapidShoot(frame, dup, { box, condition, finish, quiet: true });
  }
  function grabFrame(shot, now) {
    const r = guideRect(video.videoWidth, video.videoHeight);
    const score = sharpness(video, r.x, r.y, r.w, r.h);
    shot.frames++;
    if (score < shot.score * 0.97) return;
    if (score > shot.score + 3) shot.betterAt = now;
    shot.score = score;
    shot.best = cropTo(video, r, Math.min(1400, r.w));
    if (shot.item) {
      Object.assign(shot.item, { sharp: score, thumb: thumbOf(shot.best) });
      if (shot.item.el) shot.item.el.querySelector('img').src = shot.item.thumb;
      drawShot(shot.item);
    }
  }
  function improveShot(r, now) {
    const shot = rapid.shot, age = now - shot.at, here = r.state === 'got';
    if (r.uncovered) shot.score = -1; // the earlier frames show something in front of the card
    if (r.better) grabFrame(shot, now);
    // A blurry picture gets a moment for the camera to focus before it counts.
    if (!shot.item && (shot.score >= SHARP_OK || !here || age > 700 || now - shot.betterAt > 300)) showShot(shot);
    if (!here || age > 1000) saveShot();
  }
  const thumbOf = (c) => cropTo(c, { x: 0, y: 0, w: c.width, h: c.height }, 160).toDataURL('image/jpeg', 0.75);
  function showShot(shot) {
    const { box, condition, finish, score } = shot;
    shot.item = { id: '', sharp: score, dup: !!shot.same, box, condition, finish, thumb: thumbOf(shot.best) };
    addShot(shot.item);
    if (!shot.quiet) { flash(); beep(score >= SHARP_OK); }
    if (score < SHARP_OK) rapidStatus('Got it, but the picture is blurry. Check the focus.', 'warn');
    else if (shot.same) rapidStatus('Got it. Looks the same as the last card, so it\'s marked to check.');
    else rapidStatus('Got it. Next card.');
  }
  function saveShot() {
    const shot = rapid.shot;
    if (!shot) return;
    if (!shot.item) showShot(shot);
    rapid.shot = null;
    queueUpload(shot.item, new Promise((res) => shot.best.toBlob(res, 'image/jpeg', 0.92)));
  }

  // Pictures are saved one after another so they keep their order. A failed save is retried until it works.
  const uploads = { chain: Promise.resolve(), waiting: 0, error: '' };
  const toBase64 = (blob) => new Promise((res, rej) => {
    const f = new FileReader();
    f.onload = () => res(String(f.result).split(',')[1]);
    f.onerror = () => rej(f.error);
    f.readAsDataURL(blob);
  });
  function queueUpload(item, blob) {
    uploads.waiting++;
    uploads.chain = uploads.chain.then(async () => {
      const image = await toBase64(await blob);
      while (!item.removed) {
        try {
          item.dirty = false;
          const { box, condition, finish, sharp, dup } = item;
          const r = await api('/api/scans', { image, thumb: item.thumb.split(',')[1], box, condition, finish, sharp, dup });
          item.id = r.scan.id;
          item.failed = false;
          if (uploads.error) { uploads.error = ''; rapidStatus('Saving works again. All pictures are kept.'); }
          state.scans.push(item);
          if (item.removed) await deleteScan(item);
          else if (item.dirty) await patchScan(item, { box: item.box, condition: item.condition, finish: item.finish });
          break;
        } catch (e) {
          item.failed = true;
          drawShot(item);
          if (!uploads.error) beep(false);
          uploads.error = `Pictures aren't being saved: ${e.message} Trying again. Keep this page open.`;
          rapidStatus('');
          await sleep(2000);
        }
      }
    }).catch((e) => toast(e.message || String(e), true)).finally(() => {
      uploads.waiting--;
      if (!uploads.waiting && uploads.error) { uploads.error = ''; rapidStatus('Nothing left to save.'); }
      if (!item.removed) drawShot(item);
      renderCounts();
    });
  }
  window.addEventListener('beforeunload', (e) => { if (uploads.waiting) e.preventDefault(); });

  async function loadScans() {
    const r = await api('/api/scans');
    const old = new Map(state.scans.map((s) => [s.id, s]));
    state.scans = r.scans.map((s) => Object.assign(old.get(s.id) || {}, s));
    renderCounts();
  }
  // Change the box, condition or foil setting of one picture.
  async function patchScan(item, fields) {
    Object.assign(item, fields);
    drawShot(item);
    if (!item.id) { item.dirty = true; return; }
    try { await api('/api/scans/update', { id: item.id, ...fields }); } catch (e) { toast(e.message, true); }
  }
  // Take a picture off the lists (recorded or deleted). Returns the picture that follows it in the review order.
  function dropScan(item) {
    const list = reviewList();
    const i = list.indexOf(item);
    item.removed = true;
    state.scans = state.scans.filter((s) => s !== item);
    rapid.items = rapid.items.filter((s) => s !== item);
    if (item.el) item.el.remove();
    const thumb = $('review-thumbs').querySelector(`[data-id="${item.id}"]`);
    if (item.id && thumb) thumb.remove();
    renderCounts();
    const left = reviewList();
    return left[i] || left[0] || null;
  }
  async function deleteScan(item) {
    const next = dropScan(item);
    if (item.id) await api('/api/scans/delete', { id: item.id }).catch((e) => toast(e.message, true));
    return next;
  }

  const SHORT = { 'Near Mint': 'NM', 'Lightly Played': 'LP', 'Moderately Played': 'MP', 'Heavily Played': 'HP', 'Damaged': 'DMG' };
  function drawShot(item) {
    if (!item.el) return;
    const flags = [item.sharp != null && item.sharp < SHARP_OK ? 'blurry' : '', item.dup ? 'same as last?' : ''].filter(Boolean).join(', ');
    item.el.querySelector('.tags').innerHTML = `${esc(item.box || 'No box')} · ${SHORT[item.condition]}${item.finish === 'foil' ? ' · Foil' : ''}`
      + (flags ? `<div class="flag">${flags}</div>` : '')
      + (item.failed ? '<div class="err">not saved yet</div>' : '');
  }
  function addShot(item) {
    const el = document.createElement('div');
    el.className = 'shot';
    el.innerHTML = `<img alt="" src="${item.thumb}"><button type="button" aria-label="Delete this picture" title="Delete this picture">×</button><div class="tags"></div>`;
    el.querySelector('button').addEventListener('click', () => deleteScan(item));
    item.el = el;
    rapid.items.push(item);
    drawShot(item);
    $('rapid-grid').prepend(el);
    renderCounts();
  }
  function renderCounts() {
    const n = rapid.items.length;
    const waiting = state.scans.length + rapid.items.filter((i) => !i.id).length;
    $('review-count').textContent = waiting;
    $('review-count').hidden = !waiting;
    $('rapid-count').textContent = n;
    $('rapid-count-label').textContent = `${n === 1 ? 'picture' : 'pictures'} · ${waiting} to review`;
    $('rapid-undo').disabled = $('rapid-apply').disabled = !n;
    $('rapid-review').disabled = !waiting;
    $('rapid-badge').textContent = rapid.on ? `Live · ${n}` : rapid.paused ? 'Paused' : 'Starting…';
  }

  // Runs whenever the Rapid scan tab is open and the camera is on, unless the user paused it.
  async function rapidStart() {
    rapid.paused = false;
    if (rapid.on) return;
    if (!video.videoWidth) { rapidStatus('Waiting for the camera…'); renderRapidButtons(); return; }
    Object.assign(rapid, { on: true, frame: 0, seenFrame: -1, seenAt: 0, waitUntil: 0, foundAt: 0 });
    watch.forget();
    renderRapidButtons();
    rapidStatus(READY);
    clearTimeout(rapid.timer);
    watchFrames();
    rapidTick();
    // Nobody touches the mouse during a long stack: keep the screen from going to sleep.
    try { rapid.lock = await navigator.wakeLock.request('screen'); } catch (e) { rapid.lock = null; }
    if (!rapid.on && rapid.lock) rapid.lock.release().catch(() => {});
  }
  function rapidStop(why) {
    if (!rapid.on) return;
    saveShot();
    rapid.on = false;
    clearTimeout(rapid.timer);
    if (rapid.lock) { rapid.lock.release().catch(() => {}); rapid.lock = null; }
    $('guide').classList.remove('fit');
    rapidStatus(why);
    renderRapidButtons();
  }
  function rapidPause() { rapid.paused = true; rapidStop('Paused. Press Resume to go on.'); }
  // The outline or camera changed, so earlier pictures can't be compared any more. Look again once it stays put.
  function rapidForget(onlyLight = false) {
    saveShot();
    if (onlyLight) watch.relight(); else watch.forget();
    rapid.waitUntil = performance.now() + 700;
  }
  function renderRapidButtons() {
    $('rapid-toggle').innerHTML = rapid.on ? 'Pause <kbd>Esc</kbd>' : 'Resume <kbd>Space</kbd>';
    $('rapid-toggle').classList.toggle('primary', !rapid.on);
    $('rapid-toggle').disabled = !rapid.on && !rapid.paused;
    $('rapid-shot').disabled = $('rapid-empty').disabled = !rapid.on;
    $('rapid-badge').hidden = state.mode !== 'rapid';
    $('rapid-badge').classList.toggle('live', rapid.on);
    renderCounts();
  }
  function setFinish(f) {
    rapid.finish = f;
    document.querySelectorAll('[data-finish]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.finish === f)));
  }
  function setCondition(c) {
    $('rapid-condition').value = c;
    localStorage.setItem('condition', c);
  }
  $('rapid-condition').innerHTML = CONDITIONS.map((c) => `<option>${esc(c)}</option>`).join('');
  $('rapid-condition').value = CONDITIONS.includes(localStorage.getItem('condition')) ? localStorage.getItem('condition') : 'Near Mint';
  $('rapid-condition').addEventListener('change', (e) => { setCondition(e.target.value); e.target.blur(); });
  document.querySelectorAll('[data-finish]').forEach((b) => b.addEventListener('click', () => { setFinish(b.dataset.finish); b.blur(); }));
  $('rapid-sound').checked = localStorage.getItem('rapidSound') !== 'off';
  $('rapid-sound').addEventListener('change', (e) => { localStorage.setItem('rapidSound', e.target.checked ? 'on' : 'off'); e.target.blur(); });
  const onRapidButton = (id, fn) => $(id).addEventListener('click', (e) => { e.currentTarget.blur(); fn(); });
  function shootNow() { const f = CardWatch.look(tinyFrame()); rapidShoot(f, watch.isLast(f)); }
  onRapidButton('rapid-toggle', () => (rapid.on ? rapidPause() : rapidStart()));
  onRapidButton('rapid-shot', shootNow);
  onRapidButton('rapid-undo', rapidUndo);
  onRapidButton('rapid-apply', rapidApply);
  onRapidButton('rapid-review', () => setMode('review'));
  onRapidButton('rapid-empty', () => {
    const g = tinyFrame();
    const last = rapid.items[rapid.items.length - 1];
    if (last && watch.isLast(CardWatch.look(g))) deleteScan(last); // it was photographed by mistake
    watch.setEmpty(g);
    rapidStatus('OK, that\'s what it looks like without a card. Ready.');
  });
  function rapidUndo() {
    if (rapid.shot && !rapid.shot.item) showShot(rapid.shot);
    const last = rapid.items[rapid.items.length - 1];
    if (!last) return;
    deleteScan(last);
    rapidStatus('Deleted the last picture. To take that card again, press Space.');
  }
  function rapidApply() {
    const last = rapid.items[rapid.items.length - 1];
    if (!last) return;
    patchScan(last, { box: state.boxes.current || '', condition: $('rapid-condition').value, finish: rapid.finish });
    rapidStatus('Changed the last picture to the settings on the left.');
  }

  // ------------------------------------------------------------------ review
  // Goes through the saved pictures: the same reading, matching and confirm screen as a single scan, with the
  // next few pictures read ahead in the background so there is no waiting between cards.
  function reviewList() { return review.order === 'new' ? [...state.scans].reverse() : state.scans; }
  const loadImage = (src) => new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('The picture could not be opened.'));
    img.src = src;
  });
  const needsReading = (it) => it && (!it.read || it.readGame !== state.game);
  function nextToRead() {
    if (needsReading(review.cur)) return review.cur;
    const list = reviewList();
    const i = list.indexOf(review.cur);
    for (let k = 1; k <= 4; k++) if (needsReading(list[i + k]) && !list[i + k].readFailed) return list[i + k];
    return null;
  }
  async function readAhead() {
    if (review.reading) return;
    review.reading = true;
    try {
      while (state.mode === 'review') {
        const it = nextToRead();
        if (!it) break;
        const game = state.game;
        let read;
        try {
          const img = await loadImage(`/scans/${it.id}.jpg`);
          const card = cardFromSource(img, 0, 0, img.naturalWidth, img.naturalHeight);
          if (it.sharp == null) it.sharp = sharpness(card, 0, 0, card.width, card.height);
          const { card: upright, text, result } = await identifyCard(card, game, it.sharp);
          read = { result: await matchVersions(upright, result, text), text };
        } catch (e) {
          read = { error: e.message || String(e), result: { game: GAMES[game] ? game : 'pokemon', candidates: [], parsed: {} }, text: null };
        }
        if (read.error && it !== review.cur) { it.readFailed = true; continue; } // tried again when it's this card's turn
        it.read = read; it.readGame = game;
        showTurned(it);
        if (state.mode === 'review' && it === review.cur && game === state.game) presentScan(it);
      }
    } finally { review.reading = false; }
  }
  function presentScan(item) {
    state.lastSharp = item.sharp;
    state.result = item.read.result;
    openConfirm(item.read.result, item.read.text);
    $('dup-warning').hidden = !item.dup;
    review.shownAt = performance.now();
    showTurned(item);
    if (item.read.error) toast(item.read.error, true);
    loadImage(`/scans/${item.id}.jpg`).then((img) => {
      if (review.cur !== item) return;
      const prev = $('scan-preview');
      const shot = cardFromSource(img, 0, 0, img.naturalWidth, img.naturalHeight);
      const card = item.read?.result.turned ? turnAround(shot) : shot;
      prev.width = card.width; prev.height = card.height;
      prev.getContext('2d').drawImage(card, 0, 0);
    }).catch((e) => toast(e.message, true));
  }
  // A card that was photographed upside down is shown the right way up. The saved picture stays as it is.
  function showTurned(item) {
    const turned = !!item.read?.result.turned;
    $('review-photo').classList.toggle('turned', turned);
    $('review-thumbs').querySelector(`[data-id="${item.id}"]`)?.classList.toggle('turned', turned);
  }
  function reviewGo(item) {
    review.cur = item || null;
    renderBoxBar();
    updateBoxPreview();
    $('review-stage').hidden = !item;
    if (!item) {
      $('review-empty-title').textContent = review.did ? 'All done' : 'No pictures waiting';
      $('review-empty-text').textContent = review.did
        ? 'Every picture has been recorded or discarded.'
        : 'Use Rapid scan to photograph a stack of cards. They show up here to check and record.';
      show('review-empty');
      return;
    }
    const list = reviewList();
    $('review-pos').textContent = `${list.indexOf(item) + 1} of ${list.length}`;
    $('review-photo').src = `/scans/${item.id}.jpg`;
    $('review-photo').classList.toggle('turned', !!item.read?.result.turned);
    const strip = $('review-thumbs');
    strip.querySelectorAll('[aria-pressed="true"]').forEach((b) => b.setAttribute('aria-pressed', 'false'));
    const mine = strip.querySelector(`[data-id="${item.id}"]`);
    if (mine) {
      mine.setAttribute('aria-pressed', 'true');
      strip.scrollLeft = mine.offsetLeft - strip.offsetLeft - strip.clientWidth / 2 + mine.offsetWidth / 2;
    }
    if (item.read && item.read.error) item.read = null; // try again
    if (!needsReading(item)) presentScan(item);
    else { $('busy-text').textContent = 'Reading card…'; show('busy'); }
    readAhead();
  }
  function renderReviewThumbs() {
    $('review-thumbs').innerHTML = reviewList().map((s) => {
      const why = [s.dup ? 'same as last?' : '', s.sharp != null && s.sharp < SHARP_OK ? 'blurry' : ''].filter(Boolean).join(', ');
      return `<button type="button" data-id="${esc(s.id)}" class="${s.read?.result.turned ? 'turned' : ''}" aria-pressed="false" title="${esc(why)}" aria-label="Open picture${why ? ` (${why})` : ''}"><img loading="lazy" alt="" src="${s.thumb || `/scans/${esc(s.id)}.thumb.jpg`}">${why ? '<i></i>' : ''}</button>`;
    }).join('');
  }
  async function openReview() {
    $('review-stage').hidden = true;
    $('busy-text').textContent = 'Loading pictures…';
    show('busy');
    review.did = false;
    await Promise.race([uploads.chain, sleep(4000)]);
    try { await loadScans(); } catch (e) { toast(e.message, true); }
    if (state.mode !== 'review') return;
    renderReviewThumbs();
    reviewGo(reviewList()[0]);
  }
  function reviewStep(d) {
    const list = reviewList();
    if (!review.cur || !list.length) return;
    if (list.length === 1) { toast('This is the only picture left.'); return; }
    const i = list.indexOf(review.cur) + d;
    if (i >= list.length) toast(`Back to the start: ${list.length} pictures still waiting.`);
    reviewGo(list[(i + list.length) % list.length]);
  }
  async function reviewDiscard() {
    const item = review.cur;
    if (!item || state.adding) return;
    if (!confirm('Discard this picture? The card won\'t be recorded.')) return;
    review.did = true;
    reviewGo(await deleteScan(item));
  }
  $('review-prev').addEventListener('click', () => reviewStep(-1));
  $('review-next').addEventListener('click', () => reviewStep(1));
  $('review-discard').addEventListener('click', (e) => { e.currentTarget.blur(); reviewDiscard(); });
  $('review-thumbs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-id]');
    const item = b && state.scans.find((s) => s.id === b.dataset.id);
    if (item) { b.blur(); reviewGo(item); }
  });
  $('review-order').value = review.order;
  $('review-order').addEventListener('change', (e) => {
    review.order = e.target.value;
    localStorage.setItem('reviewOrder', review.order);
    e.target.blur();
    renderReviewThumbs();
    reviewGo(reviewList()[0]);
  });
  $('box-all').addEventListener('click', async (e) => {
    e.currentTarget.blur();
    const box = boxName();
    const n = state.scans.length;
    if (!n || !confirm(box ? `Set all ${n} waiting pictures to box "${box}"?` : `Set all ${n} waiting pictures to "No box"?`)) return;
    try {
      await api('/api/scans/update', { all: true, box });
      await loadScans();
      state.scans.forEach(drawShot);
      toast(box ? `All ${n} waiting pictures will go in box ${box}.` : 'The waiting pictures won\'t get a box number.');
    } catch (err) { toast(err.message, true); }
  });

  // ------------------------------------------------------------------ mode switch
  function setMode(mode) {
    if (state.busy || state.adding) { toast('One moment, still working on the current card.'); return; }
    rapidStop('');
    state.mode = mode;
    if (mode !== 'review') { review.cur = null; localStorage.setItem('mode', mode); }
    document.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === mode)));
    document.querySelectorAll('[data-modes]').forEach((el) => { el.hidden = !el.dataset.modes.split(' ').includes(mode); });
    $('box-select-label').textContent = mode === 'review' ? 'Put this card in' : 'Put cards in';
    $('cancel-label').textContent = mode === 'review' ? 'Skip for now' : 'Skip';
    renderRapidButtons();
    renderBoxBar();
    updateBoxPreview();
    if (mode === 'review') openReview();
    else show(mode === 'rapid' ? 'rapid' : 'empty');
    if (mode === 'rapid') rapidStart();
  }
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => {
    b.blur();
    if (b.dataset.mode !== state.mode) setMode(b.dataset.mode);
  }));

  // ------------------------------------------------------------------ update prices
  // Looks up today's price of every recorded card and shows what would change. Only what stays ticked is written.
  const pu = { source: '', cards: [], turn: 0, saving: false };
  const cents = (c, price) => c.quantity * Math.round((price || 0) * 100);
  const signed = (v) => `${v < 0 ? '−' : '+'}${money(Math.abs(v))}`;
  const count = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
  function dialogMsg(id, text, cls) {
    $(id).className = `prices-msg ${cls}`;
    $(id).querySelector('p').textContent = text;
    $(id).hidden = !text;
  }
  const SHEET_TOO_OLD = 'Your Google Sheet needs the newer connector script first. It takes about a minute: open Settings and follow "Update the connector".';
  const pricesMsg = (text, cls = '') => dialogMsg('prices-msg', text, cls);
  function pricesView(result) {
    $('prices-result').hidden = !result;
    $('prices-apply').hidden = !result;
    $('prices-rest').hidden = true;
    $('prices-settings').hidden = true;
    $('prices-close').textContent = result ? 'Cancel' : 'Close';
  }
  function pricesOutdated() {
    markSheetOutdated(true);
    pricesView(false);
    pricesMsg(SHEET_TOO_OLD, 'bad');
    $('prices-settings').hidden = false;
  }
  function newPrice(c) {
    const pct = state.conditionPct[c.condition];
    const next = c.base == null || c.formula ? null : conditionPrice(c.base, pct ?? 100);
    const notes = [];
    if (c.foreign) notes.push(`${c.language} card, but this is the price of the English one`);
    if (pct === undefined) notes.push(c.condition ? `Unknown condition "${c.condition}", so this is the Near Mint price` : 'No condition, so this is the Near Mint price');
    const changed = next != null && next !== c.price;
    return { ...c, next, changed, notes, on: changed && !notes.length };
  }
  async function openPrices() {
    const turn = pu.turn += 1;
    pricesView(false);
    pricesMsg('Getting today\'s prices for your cards…', 'busy');
    $('prices-dialog').showModal();
    try {
      const r = await api('/api/current-prices', {});
      if (turn !== pu.turn) return;
      if (r.sheetOutdated) { pricesOutdated(); return; }
      pu.source = r.source;
      pu.cards = r.cards.map(newPrice);
      renderPrices(r.failedSets);
    } catch (e) { if (turn === pu.turn) pricesMsg(e.message, 'bad'); }
  }
  function renderPrices(failed) {
    const changes = pu.cards.filter((c) => c.changed)
      .sort((a, b) => Math.abs(cents(b, b.next) - cents(b, b.price)) - Math.abs(cents(a, a.next) - cents(a, a.price)));
    pricesView(changes.length > 0);
    if (!pu.cards.length) { pricesMsg(`There are no cards in your ${pu.source === 'sheet' ? 'sheet' : 'collection'} yet.`); return; }
    const none = pu.cards.filter((c) => c.next == null && !c.formula);
    const own = pu.cards.filter((c) => c.formula).length;
    const rest = [];
    if (failed) rest.push('Some prices couldn\'t be downloaded. Check your internet connection and try again later.');
    if (none.length) {
      const names = none.slice(0, 5).map((c) => c.name || `row ${c.row}`).join(', ');
      rest.push(`No price found today for ${count(none.length, 'card')}, so ${none.length === 1 ? 'it stays as it is' : 'they stay as they are'}: ${names}${none.length > 5 ? ` and ${none.length - 5} more` : ''}.`);
    }
    if (own) rest.push(`${count(own, 'price')} in your sheet ${own === 1 ? 'is a formula' : 'are formulas'} and won't be changed.`);
    $('prices-rest').textContent = rest.join(' ');
    $('prices-rest').hidden = !rest.length;
    if (!changes.length) {
      const same = pu.cards.length - none.length - own;
      pricesMsg(same ? `Nothing to change: ${same === 1 ? '1 price is' : `${same.toLocaleString('en-US')} prices are`} already up to date.` : 'Nothing to change.', same ? 'ok' : '');
      return;
    }
    pricesMsg('');
    $('prices-rows').innerHTML = changes.map((c) => {
      const id = pu.cards.indexOf(c);
      const diff = (cents(c, c.next) - cents(c, c.price)) / 100;
      const about = [[c.setCode, c.number && `#${c.number}`].filter(Boolean).join(' '), c.printing, c.condition, c.boxId].filter(Boolean).join(' · ');
      return `<tr><td><input type="checkbox" id="pu-${id}" data-id="${id}"></td>
        <td><label for="pu-${id}">${esc(c.name)}<br><span class="muted small">${esc(about)}</span>${c.notes.length ? `<br><span class="note small">${esc(c.notes.join('. '))}</span>` : ''}</label></td>
        <td class="num">${c.quantity}</td><td class="num">${money(c.price)}</td><td class="num">${money(c.next)}</td>
        <td class="num ${diff < 0 ? 'down' : 'up'}">${signed(diff)}</td></tr>`;
    }).join('');
    updatePricesSum();
  }
  function updatePricesSum() {
    const changes = pu.cards.filter((c) => c.changed);
    const on = changes.filter((c) => c.on).length;
    $('prices-rows').querySelectorAll('input').forEach((b) => {
      b.checked = pu.cards[b.dataset.id].on;
      b.closest('tr').classList.toggle('off', !b.checked);
    });
    $('prices-all').checked = on === changes.length;
    $('prices-all').indeterminate = on > 0 && on < changes.length;
    const now = pu.cards.reduce((s, c) => s + cents(c, c.price), 0) / 100;
    const next = pu.cards.reduce((s, c) => s + cents(c, c.on ? c.next : c.price), 0) / 100;
    $('prices-sum').innerHTML = `${changes.length.toLocaleString('en-US')} of ${count(pu.cards.length, 'price')} changed. Your collection: <b>${money(now)}</b> → <b>${money(next)}</b> (${signed(next - now)})`;
    $('prices-apply').textContent = `Update ${count(on, 'price')}`;
    $('prices-apply').disabled = !on;
  }
  $('prices-rows').addEventListener('change', (e) => {
    pu.cards[e.target.dataset.id].on = e.target.checked;
    updatePricesSum();
  });
  $('prices-all').addEventListener('change', (e) => {
    for (const c of pu.cards) if (c.changed) c.on = e.target.checked;
    updatePricesSum();
  });
  $('prices-apply').addEventListener('click', async () => {
    const changes = pu.cards.filter((c) => c.on).map((c) => ({
      row: c.row, productId: c.productId, printing: c.printing, condition: c.condition, boxId: c.boxId, old: c.price, price: c.next,
    }));
    pu.saving = true;
    pricesView(false);
    $('prices-close').disabled = true;
    pricesMsg(`Updating ${count(changes.length, 'price')}…`, 'busy');
    try {
      const r = await api('/api/save-prices', { source: pu.source, changes });
      if (r.sheetOutdated) { pricesOutdated(); return; }
      const said = [`Updated ${count(r.updated, 'price')} in ${pu.source === 'sheet' ? 'your Google Sheet' : 'collection.csv'}.`];
      if (r.missed) said.push(`${count(r.missed, 'row')} changed in the meantime and ${r.missed === 1 ? 'was' : 'were'} left alone. Click Update prices again to check ${r.missed === 1 ? 'it' : 'them'}.`);
      if (r.sheetError) said.push(`Then Google Sheets stopped (${r.sheetError}). Click Update prices again to do the rest.`);
      if (r.csvError) said.push(r.csvError);
      pricesMsg(said.join(' '), r.missed || r.sheetError || r.csvError ? 'warn' : 'ok');
    } catch (e) {
      pricesMsg(`The prices may not have been updated: ${e.message}`, 'bad');
    } finally {
      pu.saving = false;
      $('prices-close').disabled = false;
    }
  });
  $('open-prices').addEventListener('click', openPrices);
  $('prices-close').addEventListener('click', () => $('prices-dialog').close());
  $('prices-dialog').addEventListener('cancel', (e) => { if (pu.saving) e.preventDefault(); });
  $('prices-dialog').addEventListener('close', () => { if (!$('prices-dialog').open) pu.turn += 1; }); // unless opened again already
  $('prices-settings').addEventListener('click', () => { $('prices-dialog').close(); $('open-settings').click(); });

  // ------------------------------------------------------------------ export for Mana Pool
  // Makes a file for Mana Pool's seller import. The server looks up each card's listing number (it stands for the card in
  // one printing, condition and language) and the lowest price there. Nothing is uploaded: the user does that.
  const MP_FLOOR = 0.15; // the lowest price Mana Pool allows
  const mp = { cards: [], listings: [], typed: new Map(), ticked: new Map(), otherGames: 0, turn: 0, opts: { price: 'mine', pct: 100, min: MP_FLOOR } };
  try {
    const saved = JSON.parse(localStorage.getItem('manapool')) || {};
    if (saved.price === 'low') mp.opts.price = 'low';
    if (saved.pct >= 1 && saved.pct <= 500) mp.opts.pct = saved.pct;
    if (saved.min >= MP_FLOOR && saved.min < 10000) mp.opts.min = saved.min;
  } catch (e) { /* keep the defaults */ }
  const mpMsg = (text, cls = '') => dialogMsg('mp-msg', text, cls);
  function mpView(view) { // 'list', 'saved' or '' (only the message)
    $('mp-result').hidden = view !== 'list';
    $('mp-save').hidden = view !== 'list';
    $('mp-next').hidden = view !== 'saved';
    $('mp-back').hidden = view !== 'saved';
    $('mp-rest').hidden = view !== 'list' || !$('mp-rest').textContent;
    $('mp-settings').hidden = true;
    $('mp-close').textContent = view === 'list' ? 'Cancel' : 'Close';
  }
  async function openManaPool() {
    const turn = mp.turn += 1;
    mp.typed.clear();
    mp.ticked.clear();
    $('mp-rest').textContent = '';
    mpView('');
    mpMsg('Looking up your Magic cards on Mana Pool…', 'busy');
    $('mp-dialog').showModal();
    try {
      const r = await api('/api/manapool', {});
      if (turn !== mp.turn) return;
      if (r.sheetOutdated) {
        markSheetOutdated(true);
        mpMsg(SHEET_TOO_OLD, 'bad');
        $('mp-settings').hidden = false;
        return;
      }
      mp.cards = r.cards.map((c) => ({ ...c, quantity: Math.floor(c.quantity) })).filter((c) => c.quantity > 0);
      mp.otherGames = r.otherGames;
      if (!mp.cards.length) {
        mpMsg(`There are no Magic cards in your ${r.source === 'sheet' ? 'sheet' : 'collection'} yet. Mana Pool only sells Magic.`);
        return;
      }
      const boxes = [...new Set(mp.cards.map((c) => c.box))].sort((a, b) => (!a) - (!b) || a.localeCompare(b, 'en', { numeric: true }));
      const copies = (list) => list.reduce((s, c) => s + c.quantity, 0);
      $('mp-box').innerHTML = `<option value="all">All boxes (${copies(mp.cards)})</option>`
        + boxes.map((b, i) => `<option value="${i}">${b ? esc(b) : 'No box'} (${copies(mp.cards.filter((c) => c.box === b))})</option>`).join('');
      mp.boxes = boxes;
      $('mp-price').value = mp.opts.price;
      $('mp-pct').value = mp.opts.pct;
      $('mp-min').value = mp.opts.min.toFixed(2);
      renderManaPool();
    } catch (e) { if (turn === mp.turn) mpMsg(e.message, 'bad'); }
  }
  // What a listing costs by the chosen rule, and anything the user should know about it. "check" starts it unticked.
  function mpPrice(l) {
    const { price, pct, min } = mp.opts;
    const mine = l.prices.length ? Math.max(...l.prices) : null;
    const useLow = l.low != null && (price === 'low' || mine == null);
    const base = useLow ? l.low : mine;
    const auto = base == null ? null : Math.max(min, conditionPrice(base, pct));
    const notes = [];
    let check = false;
    if (l.theirName && !sameName(l.theirName, l.name)) notes.push(`Mana Pool calls it ${l.theirName}`);
    if (mine == null) { check = true; notes.push(useLow ? 'No saved price, so this is from the lowest there' : 'No saved price: type one'); }
    if (price === 'low' && !useLow && mine != null) notes.push('Nobody else sells it, so this is from your price');
    if (!useLow && new Set(l.prices).size > 1) notes.push(`Saved at ${money(Math.min(...l.prices))} to ${money(mine)}, so the highest counts`);
    if (!useLow && mine != null && l.language && l.language !== 'English') { check = true; notes.push(`${l.language} card: your price may be the English one's`); }
    if (useLow && mine != null && l.low < mine / 2 && mine - l.low >= 1) { check = true; notes.push('The lowest there is less than half your price'); }
    if (auto != null && l.low != null && auto > l.low * 3 && auto - l.low >= 1) notes.push('Over 3 times the lowest there. Mana Pool may hide cards priced far too high');
    return { mine, auto, check, notes };
  }
  const sameName = (a, b) => {
    const plain = (s) => s.split(' // ')[0].normalize('NFD').toLowerCase().replace(/[^a-z0-9]/g, '');
    return plain(a) === plain(b);
  };
  function mpRefresh(l) {
    l.list = mp.typed.get(l.sku) ?? l.auto;
    l.on = l.list != null && (mp.ticked.get(l.sku) ?? (mp.typed.has(l.sku) || !l.check));
  }
  function renderManaPool() {
    const pick = $('mp-box').value;
    const cards = pick === 'all' ? mp.cards : mp.cards.filter((c) => c.box === mp.boxes[pick]);
    const groups = new Map(); // rows of the same card become one listing
    for (const c of cards) {
      if (!c.sku) continue;
      if (!groups.has(c.sku)) groups.set(c.sku, { ...c, quantity: 0, prices: [], boxIds: [] });
      const l = groups.get(c.sku);
      l.quantity += c.quantity;
      if (c.price > 0) l.prices.push(c.price);
      if (c.boxId) l.boxIds.push(c.boxId);
    }
    mp.listings = [...groups.values()];
    for (const l of mp.listings) { Object.assign(l, mpPrice(l)); mpRefresh(l); }
    mp.listings.sort((a, b) => (b.list ?? 1e9) - (a.list ?? 1e9) || a.name.localeCompare(b.name));
    const rest = [];
    const none = cards.filter((c) => !c.sku);
    if (none.length) {
      rest.push(`${count(none.length, 'row')} can't be listed: ${none.slice(0, 8).map((c) => `${c.name || `row ${c.row}`} (${c.problem})`).join(', ')}${none.length > 8 ? ` and ${none.length - 8} more` : ''}.`);
    }
    if (mp.otherGames) rest.push(`${count(mp.otherGames, 'row')} of other games ${mp.otherGames === 1 ? 'is' : 'are'} left out, because Mana Pool only sells Magic.`);
    $('mp-rest').textContent = rest.join(' ');
    mpView('list');
    mpMsg('');
    $('mp-rows').innerHTML = mp.listings.map((l, i) => {
      const about = [[l.setCode, l.number && `#${l.number}`].filter(Boolean).join(' '), l.printing, l.condition,
        l.language !== 'English' && l.language, l.boxIds.slice(0, 3).join(', ') + (l.boxIds.length > 3 ? ', …' : '')].filter(Boolean).join(' · ');
      return `<tr data-i="${i}"><td><input type="checkbox" id="mp-${i}"></td>
        <td><label for="mp-${i}">${esc(l.name)}<br><span class="muted small">${esc(about)}</span>${l.notes.length ? `<br><span class="note small">${esc(l.notes.join('. '))}</span>` : ''}</label></td>
        <td class="num">${l.quantity}</td><td class="num">${money(l.mine)}</td><td class="num">${money(l.low)}</td>
        <td class="num"><input type="number" min="${MP_FLOOR}" step="0.01" aria-label="Price for ${esc(l.name)}"></td></tr>`;
    }).join('');
    updateManaPool();
  }
  function updateManaPool() {
    $('mp-rows').querySelectorAll('tr').forEach((tr) => {
      const l = mp.listings[tr.dataset.i];
      const [box, price] = tr.querySelectorAll('input');
      box.checked = l.on;
      box.disabled = l.list == null;
      tr.classList.toggle('off', !l.on);
      if (price !== document.activeElement) price.value = l.list == null ? '' : l.list.toFixed(2);
    });
    const on = mp.listings.filter((l) => l.on);
    const copies = on.reduce((s, l) => s + l.quantity, 0);
    const sum = on.reduce((s, l) => s + cents(l, l.list), 0) / 100;
    // Their fees: 5% of each card (at most $50) and 2.9% + 30¢ of each order for the card payment.
    const left = on.reduce((s, l) => s + l.quantity * (l.list - Math.min(50, l.list * 0.05) - l.list * 0.029), 0);
    $('mp-all').checked = on.length > 0 && on.length === mp.listings.length;
    $('mp-all').indeterminate = on.length > 0 && on.length < mp.listings.length;
    $('mp-sum').innerHTML = `${count(copies, 'card')} in ${count(on.length, 'listing')}, <b>${money(sum)}</b> in all`;
    $('mp-fees').textContent = `If all of them sell, about ${money(left)} is left after Mana Pool's fees (5% of the price and 2.9% for the card payment), minus 30¢ per order and your postage.`;
    $('mp-save').textContent = `Save file with ${count(copies, 'card')}`;
    $('mp-save').disabled = !on.length;
  }
  $('mp-rows').addEventListener('change', (e) => {
    const l = mp.listings[e.target.closest('tr').dataset.i];
    if (e.target.type === 'checkbox') mp.ticked.set(l.sku, e.target.checked);
    else {
      const v = Math.round(Number(e.target.value) * 100) / 100;
      if (e.target.value.trim() && v > 0) mp.typed.set(l.sku, Math.max(MP_FLOOR, v));
      else mp.typed.delete(l.sku); // emptied: back to the price by the rule
    }
    mpRefresh(l);
    updateManaPool();
    if (e.target.type === 'number') e.target.value = l.list == null ? '' : l.list.toFixed(2);
  });
  $('mp-all').addEventListener('change', (e) => {
    for (const l of mp.listings) { mp.ticked.set(l.sku, e.target.checked); mpRefresh(l); }
    updateManaPool();
  });
  for (const id of ['mp-price', 'mp-pct', 'mp-min']) {
    $(id).addEventListener('change', () => {
      const pct = Math.round(Number($('mp-pct').value));
      const min = Math.round(Number($('mp-min').value) * 100) / 100;
      mp.opts = { price: $('mp-price').value, pct: pct >= 1 && pct <= 500 ? pct : 100, min: min < 10000 ? Math.max(MP_FLOOR, min) : MP_FLOOR };
      $('mp-pct').value = mp.opts.pct;
      $('mp-min').value = mp.opts.min.toFixed(2);
      localStorage.setItem('manapool', JSON.stringify(mp.opts));
      renderManaPool();
    });
  }
  $('mp-box').addEventListener('change', renderManaPool);
  $('mp-save').addEventListener('click', () => {
    const on = mp.listings.filter((l) => l.on);
    const pick = $('mp-box').value;
    const box = pick === 'all' ? '' : `-${(mp.boxes[pick] || 'no-box').replace(/[^\p{L}\p{N}]+/gu, '-')}`;
    const now = new Date();
    const two = (n) => String(n).padStart(2, '0');
    const name = `mana-pool${box}-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}.csv`;
    const rows = on.map((l) => `${l.sku},${l.quantity},${l.list.toFixed(2)}`);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([['TCGplayer Id,Total Quantity,My Store Price', ...rows, ''].join('\n')], { type: 'text/csv' }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    mpView('saved');
    mpMsg(`Saved ${count(on.reduce((s, l) => s + l.quantity, 0), 'card')} to ${name}. Nothing is for sale yet. Next:`, 'ok');
  });
  $('mp-back').addEventListener('click', () => { mpMsg(''); mpView('list'); });
  $('open-mp').addEventListener('click', openManaPool);
  $('mp-close').addEventListener('click', () => $('mp-dialog').close());
  $('mp-dialog').addEventListener('close', () => { if (!$('mp-dialog').open) mp.turn += 1; });
  $('mp-settings').addEventListener('click', () => { $('mp-dialog').close(); $('open-settings').click(); });

  // ------------------------------------------------------------------ settings
  $('open-settings').addEventListener('click', async () => {
    try {
      const cfg = await api('/api/config');
      $('sheet-url').value = cfg.sheetUrl || '';
    } catch (e) { /* ignore */ }
    $('sheet-status').textContent = '';
    $('settings').showModal();
  });
  $('copy-script').addEventListener('click', async () => {
    try {
      const code = await (await fetch('/apps-script.gs')).text();
      await navigator.clipboard.writeText(code);
      $('copy-status').textContent = 'Copied. Paste it into Apps Script.';
    } catch (e) {
      $('copy-status').textContent = 'Copy failed. Open http://localhost:8765/apps-script.gs and copy it from there.';
    }
  });
  $('save-sheet').addEventListener('click', async () => {
    const st = $('sheet-status');
    st.className = 'small'; st.textContent = 'Saving and testing…';
    try {
      await api('/api/config', { sheetUrl: $('sheet-url').value.trim() });
      if (!$('sheet-url').value.trim()) { st.textContent = 'Disconnected. Cards will only go to collection.csv.'; pollStatusOnce(); return; }
      const r = await api('/api/test-sheet', {});
      if (r.ok && r.outdated) {
        st.className = 'small bad';
        st.textContent = `✓ ${r.message || 'Connected'}, but the connector script is an older version. Follow "Update the connector" below to get price updates and the newest columns.`;
      } else if (r.ok) { st.className = 'small ok'; st.textContent = `✓ ${r.message || 'Connected.'}`; }
      else { st.className = 'small bad'; st.textContent = `✗ ${r.error || 'Test failed.'}`; }
    } catch (e) { st.className = 'small bad'; st.textContent = `✗ ${e.message}`; }
    pollStatusOnce();
  });
  // Price-by-condition percentages (Near Mint is the 100% base).
  function renderPctGrid() {
    $('pct-grid').innerHTML = CONDITIONS.filter((c) => c !== 'Near Mint').map((c) => `
      <label>${esc(c)}
        <span class="pct-input"><input type="number" min="0" max="100" step="1" data-cond="${esc(c)}" value="${state.conditionPct[c]}"> %</span>
      </label>`).join('');
    $('pct-grid').querySelectorAll('input').forEach((inp) => inp.addEventListener('input', () => {
      const v = Number(inp.value);
      if (inp.value === '' || !Number.isFinite(v) || v < 0 || v > 100) return;
      state.conditionPct[inp.dataset.cond] = Math.round(v);
      savePct();
    }));
  }
  function savePct() {
    localStorage.setItem('conditionPct', JSON.stringify(state.conditionPct));
    renderConditionOptions();
    if (state.confirmOpen) applyPrinting();
  }
  $('pct-reset').addEventListener('click', () => {
    state.conditionPct = { ...DEFAULT_PCT };
    savePct();
    renderPctGrid();
  });
  renderPctGrid();

  async function pollStatusOnce() {
    try {
      setSheetChip(await api('/api/status'));
    } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------------------ start
  window.__scannerDebug = { GAMES, region, ocr, getWorkers, readCard, identifyCard, turnAround, cardFromSource, sharpness, SHARP_OK, SHARP_GOOD, state, rapid, review, tinyFrame, watch, zoom, light, brightness, matchVersions };
  renderConditionOptions();
  loadBoxes();
  renderGame();
  renderRecent();
  setFinish('normal');
  setMode(localStorage.getItem('mode') === 'rapid' ? 'rapid' : 'single');
  loadScans().catch(() => {});
  pollStatus();
  meterLoop();
  startCamera(localStorage.getItem('camera') || undefined).catch(() => startCamera());
  getWorkers().catch(() => {});
})();
