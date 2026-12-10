// tubeplus content script: speed, cassette pitch, volume boost, screenshot, cinema.
(() => {
  'use strict';
  if (window.__tubeplus) return;
  window.__tubeplus = true;

  const api = globalThis.browser ?? globalThis.chrome;
  const D = globalThis.TP_DEFAULTS;
  const IN_FRAME = window !== window.top;
  const MIN_RATE = 0.0625, MAX_RATE = 16;
  const MIN_BOOST = 100, MAX_BOOST = 600, BOOST_STEP = 10;
  const NATIVE_TOKEN_MS = 1000;
  const log = (...a) => console.debug('[tubeplus]', ...a);

  let S = { ...D };
  let lastRate = null;            // last speed chosen by the user (storage.local)

  // ── State ──
  let player = null, video = null;
  let currentId = null;
  let desiredRate = null;         // the rate we own for the current logical video
  let nativeToken = null;         // {video, id, expires} armed by YouTube speed menu / hotkeys
  let slider = null;              // {video, id, preRate} while dragging YouTube's speed slider
  let wasAd = false, lastTitleHref = '';
  let writeLog = [];              // loop guard timestamps
  let retryTimer = 0;             // pending retry after the loop guard backs off

  let ctx = null;                 // AudioContext, created lazily inside a gesture
  const graphs = new WeakMap();   // video -> {gain}
  let requestedBoost = D.defaultBoost;
  let lastBoost = 200;            // target for the boost button toggle

  let cinemaOn = false, panels = null, raf = 0, lastGeom = '';
  let ui = null;                  // {group, speed, boost, shot, cinema}

  const clampRate = (r) => Math.round(Math.min(MAX_RATE, Math.max(MIN_RATE, r)) * 100) / 100;
  const clampBoost = (b) => Math.round(Math.min(MAX_BOOST, Math.max(MIN_BOOST, b)));
  const near = (a, b) => Math.abs(a - b) < 0.001;

  // ── Player / identity helpers ──
  function getPlayer() {
    if (location.pathname.startsWith('/shorts/')) {
      return document.querySelector('#shorts-player') || document.querySelector('#movie_player');
    }
    return document.querySelector('#movie_player') || document.querySelector('.html5-video-player');
  }

  const isAd = () => !!player && player.classList.contains('ad-showing');

  function isLive() {
    if (!video) return false;
    if (video.duration === Infinity) return true;
    return !!player && (player.classList.contains('ytp-live') ||
      !!player.querySelector('.ytp-time-display.ytp-live'));
  }

  function getId() {
    const url = new URL(location.href);
    if (url.pathname === '/watch' && url.searchParams.get('v')) return url.searchParams.get('v');
    const link = player && player.querySelector('.ytp-title-link');
    if (link && link.href) {
      try {
        const v = new URL(link.href, location.href).searchParams.get('v');
        if (v) return v;
      } catch { /* ignore */ }
    }
    const m = url.pathname.match(/^\/(?:embed|shorts|live)\/([\w-]{6,})/);
    if (m) return m[1];
    return url.pathname + url.search;
  }

  function getTitle() {
    const link = player && player.querySelector('.ytp-title-link');
    const t = (link && link.textContent.trim()) || document.title.replace(/\s*-\s*YouTube$/, '');
    return t || 'youtube';
  }

  function checkIdentity() {
    if (!player || !video || isAd()) return;
    const id = getId();
    if (id === currentId) return;
    currentId = id;
    nativeToken = null;
    slider = null;
    writeLog = [];
    desiredRate = S.rememberSpeed && lastRate ? lastRate : S.defaultSpeed;
    log('video', id, '→', desiredRate);
  }

  // ── Speed + pitch ──
  function applyPitch() {
    if (!video) return;
    const keep = !S.cassettePitch;
    if ('preservesPitch' in video) video.preservesPitch = keep;
    if ('mozPreservesPitch' in video) video.mozPreservesPitch = keep;
    if ('webkitPreservesPitch' in video) video.webkitPreservesPitch = keep;
  }

  function reconcileRate() {
    if (!video) return;
    applyPitch();
    const live = isLive();
    if (slider && !live) return;
    if (desiredRate == null) desiredRate = S.defaultSpeed;
    const target = live ? 1 : desiredRate;
    if (!near(video.playbackRate, target)) {
      const now = performance.now();
      writeLog = writeLog.filter((t) => now - t < 2000);
      if (writeLog.length > 20) {
        log('rate war detected, backing off');
        if (!retryTimer) {
          const v = video, id = currentId;
          retryTimer = setTimeout(() => {
            retryTimer = 0;
            if (v === video && id === currentId) { writeLog = []; reconcileRate(); }
          }, 2500);
        }
        updateUI();
        return;
      }
      writeLog.push(now);
      video.playbackRate = target;
    }
    updateUI();
  }

  function setDesired(r) {
    nativeToken = null;
    desiredRate = clampRate(r);
    lastRate = desiredRate;
    api.storage.local.set({ tpLastRate: lastRate }).catch?.(() => {});
    writeLog = [];
    reconcileRate();
  }

  function onRateChange() {
    if (!video) return;
    if (slider && !isLive()) { updateUI(); return; }
    const tok = nativeToken;
    if (tok && !isAd() && tok.video === video && tok.id === currentId &&
        performance.now() < tok.expires) {
      const r = video.playbackRate;
      const matches = tok.expected != null ? near(r, tok.expected)
        : tok.dir ? Math.sign(r - tok.from) === tok.dir
        : true;
      if (matches) {
        nativeToken = null;
        if (!isLive()) { setDesired(r); return; }
      }
    }
    reconcileRate();
  }

  // Detect intent coming from YouTube's own speed controls.
  function settingsRoot(el) {
    return el && el.closest && el.closest('.ytp-settings-menu, .ytp-popup');
  }

  // Returns the speed slider control under `el`, or null. Only controls inside a speed-specific
  // container count, so caption/other sliders in the settings popup are ignored.
  function speedSliderOf(el) {
    if (!settingsRoot(el)) return null;
    if (!el.closest('[class*="speed"]')) return null;
    return el.closest('input[type=range], [role=slider]');
  }

  function isSpeedOption(el) {
    if (!settingsRoot(el)) return false;
    if (el.closest('[class*="speed"]')) return !speedSliderOf(el); // speed chips/presets, not the slider
    const item = el.closest('.ytp-menuitem');
    const panel = item && item.closest('.ytp-panel');
    if (!panel) return false;
    const labels = [...panel.querySelectorAll('.ytp-menuitem .ytp-menuitem-label')];
    const numeric = labels.filter((l) => /^\d+([.,]\d+)?$/.test(l.textContent.trim())).length;
    return labels.length >= 4 && numeric >= labels.length / 2;
  }

  // expected: the rate a clicked preset will set (if its label is numeric);
  // dir: +1/-1 for the Shift+> / Shift+< hotkeys.
  function armNative(expected = null, dir = 0) {
    if (!video || isAd()) return;
    if (expected != null && near(video.playbackRate, expected)) return; // no change coming
    nativeToken = {
      video, id: currentId, expected, dir, from: video.playbackRate,
      expires: performance.now() + NATIVE_TOKEN_MS,
    };
  }

  function presetValue(el) {
    const item = el.closest('.ytp-menuitem, button, [role=menuitemradio], [role=option]');
    const text = item ? item.textContent.trim().replace(',', '.') : '';
    const m = text.match(/^(\d+(?:\.\d+)?)\s*[x×]?$/);
    return m ? parseFloat(m[1]) : null;
  }

  function readSliderValue(ctl) {
    if (!ctl || !ctl.isConnected) return null;
    const v = ctl.matches('input[type=range]')
      ? parseFloat(ctl.value)
      : parseFloat(ctl.getAttribute('aria-valuenow'));
    return v >= MIN_RATE && v <= MAX_RATE ? v : null;
  }

  function abortSlider() {
    if (!slider) return;
    slider = null;
    reconcileRate();
  }

  document.addEventListener('pointerdown', (e) => {
    if (!e.isTrusted || !video || isAd() || isLive()) return;
    const ctl = speedSliderOf(e.target);
    if (ctl) {
      slider = { video, id: currentId, preRate: desiredRate, el: ctl, pointerId: e.pointerId,
        started: performance.now() };
    }
  }, true);

  document.addEventListener('pointerup', (e) => {
    if (slider && e.pointerId === slider.pointerId && !slider.released) {
      const s = slider;
      s.released = true;
      // Let YouTube process the release before reading the committed value.
      setTimeout(() => {
        if (slider !== s) return;
        slider = null;
        const v = readSliderValue(s.el);
        if (v != null && s.video === video && s.id === currentId && !isLive()) setDesired(v);
        else { desiredRate = s.preRate; reconcileRate(); }
      }, 0);
    }
    onActivation(e);
  }, true);

  document.addEventListener('pointercancel', (e) => {
    if (slider && e.pointerId === slider.pointerId) abortSlider();
  }, true);
  document.addEventListener('lostpointercapture', (e) => {
    if (slider && !slider.released && e.pointerId === slider.pointerId) abortSlider();
  }, true);
  window.addEventListener('blur', () => { if (slider && !slider.released) abortSlider(); });
  // Safety net: a drag that never reports its release must not suspend enforcement forever.
  setInterval(() => {
    if (slider && (performance.now() - slider.started > 15000 || !slider.el.isConnected)) abortSlider();
  }, 1000);

  document.addEventListener('click', (e) => {
    if (e.isTrusted && isSpeedOption(e.target)) armNative(presetValue(e.target));
    onActivation(e);
  }, true);

  document.addEventListener('keydown', (e) => {
    if (!e.isTrusted) return;
    const t = e.target;
    const typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    if (!typing && e.shiftKey && (e.key === '>' || e.key === '<')) armNative(null, e.key === '>' ? 1 : -1);
    else if ((e.key === 'Enter' || e.key === ' ') && isSpeedOption(t)) armNative(presetValue(t));
    if (e.key === 'Escape' && cinemaOn && !document.fullscreenElement) setCinema(false);
    onActivation(e);
  }, true);

  // ── Volume boost ──
  const eligible = (v) => !!v && typeof v.currentSrc === 'string' && v.currentSrc.startsWith('blob:');

  function onActivation(e) {
    if (!e.isTrusted || !video) return;
    if (requestedBoost > 100 || graphs.has(video)) activateAndReconcile();
  }

  function activateAndReconcile() {
    try {
      if (!ctx) {
        ctx = new AudioContext();
        ctx.addEventListener('statechange', reconcileBoost);
      }
      if (ctx.state !== 'running') ctx.resume().then(reconcileBoost, () => {});
    } catch (err) {
      log('AudioContext failed', err);
    }
    reconcileBoost();
  }

  function reconcileBoost() {
    if (!video) return;
    let g = graphs.get(video);
    if (!g) {
      if (requestedBoost <= 100 || !ctx || ctx.state !== 'running' || !eligible(video)) {
        updateUI();
        return;
      }
      try {
        const src = ctx.createMediaElementSource(video);
        const gain = ctx.createGain();
        src.connect(gain).connect(ctx.destination);
        g = { gain };
        graphs.set(video, g);
      } catch (err) {
        log('boost routing failed', err);
        updateUI();
        return;
      }
    }
    g.gain.gain.value = requestedBoost / 100;
    updateUI();
  }

  function setBoost(b) {
    requestedBoost = clampBoost(b);
    if (requestedBoost > 100) lastBoost = requestedBoost;
    reconcileBoost();
  }

  // ── Screenshot ──
  function flash(btn, text) {
    if (!btn) return;
    btn.dataset.flash = text;
    clearTimeout(btn._flashT);
    btn._flashT = setTimeout(() => { delete btn.dataset.flash; }, 1200);
  }

  async function screenshot(e) {
    const v = video, btn = ui && ui.shot;
    if (!v || !v.videoWidth) { flash(btn, '✗'); return; }
    const title = getTitle(), t = v.currentTime;
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    try {
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    } catch (err) {
      log('screenshot draw failed', err);
      flash(btn, '✗');
      return;
    }
    if (e.shiftKey) {
      try {
        const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        flash(btn, '✓');
        return;
      } catch (err) {
        log('clipboard failed, downloading instead', err);
      }
    }
    try {
      const res = await api.runtime.sendMessage({
        type: 'tp-screenshot',
        dataUrl: c.toDataURL('image/png'),
        title,
        t,
      });
      flash(btn, res && res.ok ? (e.shiftKey ? '✗' : '✓') : '✗');
    } catch (err) {
      log('screenshot save failed', err);
      flash(btn, '✗');
    }
  }

  // ── Cinema mode ──
  function ensurePanels() {
    if (panels && panels[0].isConnected) return;
    panels = [0, 1, 2, 3].map(() => {
      const d = document.createElement('div');
      d.className = 'tp-cinema-panel';
      d.addEventListener('click', trusted(() => setCinema(false)));
      document.documentElement.appendChild(d);
      return d;
    });
    lastGeom = '';
  }

  function hidePanels() {
    if (panels) for (const p of panels) p.style.display = 'none';
    lastGeom = 'hidden';
  }

  function layoutCinema() {
    if (!cinemaOn) return;
    if (document.fullscreenElement || !player || !player.isConnected) { hidePanels(); return; }
    const r = player.getBoundingClientRect();
    const W = document.documentElement.clientWidth, H = window.innerHeight;
    const L = Math.max(0, r.left), T = Math.max(0, r.top);
    const R = Math.min(W, r.right), B = Math.min(H, r.bottom);
    if (R <= L || B <= T) { hidePanels(); return; }
    const geom = `${L},${T},${R},${B},${W},${H},${S.cinemaOpacity}`;
    if (geom === lastGeom) return;
    lastGeom = geom;
    const boxes = [
      [0, 0, W, T], [0, B, W, H - B], // top, bottom (full width)
      [0, T, L, B - T], [R, T, W - R, B - T], // left, right
    ];
    panels.forEach((p, i) => {
      const [x, y, w, h] = boxes[i];
      Object.assign(p.style, {
        display: w > 0 && h > 0 ? 'block' : 'none',
        left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px',
        background: `rgba(0,0,0,${S.cinemaOpacity})`,
      });
    });
  }

  function cinemaTick() {
    raf = 0;
    if (!cinemaOn || document.hidden) return;
    layoutCinema();
    raf = requestAnimationFrame(cinemaTick);
  }

  function setCinema(on) {
    on = !!on && !IN_FRAME;
    cinemaOn = on;
    if (on) {
      ensurePanels();
      lastGeom = '';
      if (!raf) cinemaTick();
    } else {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      hidePanels();
    }
    updateUI();
  }

  document.addEventListener('visibilitychange', () => { if (cinemaOn && !raf) cinemaTick(); });
  document.addEventListener('fullscreenchange', () => { lastGeom = ''; layoutCinema(); });

  // ── UI ──
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function icon(d, evenOdd = false) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'currentColor');
    if (evenOdd) path.setAttribute('fill-rule', 'evenodd');
    svg.appendChild(path);
    return svg;
  }
  const ICON_CAMERA = 'M9 4 7.5 6H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-2.5L15 4H9zm3 4.5a4 4 0 1 1 0 8 4 4 0 0 1 0-8zm0 1.8a2.2 2.2 0 1 0 0 4.4 2.2 2.2 0 0 0 0-4.4z';
  const ICON_CINEMA = 'M3 5h18v14H3V5zm2 2v10h14V7H5zm2 2h10v6H7V9z';
  // Speedometer and speaker-plus (paths adapted from Material Icons, Apache-2.0).
  const ICON_SPEED = 'M20.38 8.57l-1.23 1.85a8 8 0 0 1-.22 7.58H5.07A8 8 0 0 1 15.58 6.85l1.85-1.23A10 10 0 0 0 3.35 19a2 2 0 0 0 1.72 1h13.85a2 2 0 0 0 1.74-1 10 10 0 0 0-.27-10.44zm-9.79 6.84a2 2 0 0 0 2.83 0l5.66-8.49-8.49 5.66a2 2 0 0 0 0 2.83z';
  const ICON_BOOST = 'M2 9v6h4l5 5V4L6 9H2zm14 1h2.5V7.5h2V10H23v2h-2.5v2.5h-2V12H16z';

  // Cassette body with two reel holes (drawn with the even-odd fill rule).
  const ICON_CASSETTE = 'M2 7a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-2.2l-1.3-2.5h-9L6.2 19H4a2 2 0 0 1-2-2V7z' +
    'M8 9a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM16 9a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z' +
    'M8 10.6a.9.9 0 1 0 0 1.8.9.9 0 0 0 0-1.8zM16 10.6a.9.9 0 1 0 0 1.8.9.9 0 0 0 0-1.8z';

  // Icon followed by a text label; returns the label span.
  function iconLabel(btn, d) {
    btn.appendChild(icon(d)).classList.add('tp-icon');
    const label = btn.appendChild(document.createElement('span'));
    label.className = 'tp-label';
    return label;
  }

  // Our buttons live in the page DOM; ignore synthetic events a page script could dispatch.
  function trusted(fn) {
    return (e) => {
      if (!e.isTrusted) return;
      fn(e);
    };
  }

  // Turns wheel events into whole notches. A mouse wheel notch (line/page mode, or a large
  // pixel delta) counts once; small pixel deltas from touchpads and smooth-scrolling mice are
  // summed until they add up to one notch, so a swipe doesn't fire dozens of steps.
  const NOTCH_PX = 50;
  function wheelNotches(onNotch) {
    let acc = 0, lastT = 0;
    return (e) => {
      e.preventDefault();
      e.stopPropagation();
      const dy = e.deltaY;
      if (!dy) return;
      if (e.deltaMode !== 0 || Math.abs(dy) >= NOTCH_PX) {
        acc = 0;
        onNotch(dy < 0 ? 1 : -1);
        return;
      }
      if (e.timeStamp - lastT > 300 || Math.sign(dy) !== Math.sign(acc)) acc = 0;
      lastT = e.timeStamp;
      acc += dy;
      while (Math.abs(acc) >= NOTCH_PX) {
        const dir = acc < 0 ? 1 : -1;
        acc += dir * NOTCH_PX;
        onNotch(dir);
      }
    };
  }

  function mkBtn(cls, title) {
    const b = document.createElement('button');
    b.className = `ytp-button tp-btn ${cls}`;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('dblclick', (e) => e.stopPropagation());
    return b;
  }

  function buildUI() {
    const group = document.createElement('div');
    group.className = 'tp-group';

    const speed = mkBtn('tp-speed', 'Playback speed: scroll to change, click for 1× / default, middle-click for default');
    const speedLabel = iconLabel(speed, ICON_SPEED);
    speed.addEventListener('wheel', trusted(wheelNotches((dir) => {
      if (isLive()) return;
      const base = desiredRate ?? S.defaultSpeed;
      setDesired(base + dir * S.speedStep);
    })), { passive: false });
    speed.addEventListener('click', trusted((e) => {
      e.stopPropagation();
      if (isLive()) return;
      const cur = desiredRate ?? S.defaultSpeed;
      setDesired(near(cur, 1) ? S.defaultSpeed : 1);
    }));
    speed.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    speed.addEventListener('auxclick', trusted((e) => {
      if (e.button !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      if (!isLive()) setDesired(S.defaultSpeed);
    }));

    const boost = mkBtn('tp-boost', 'Volume boost: scroll to change (up to 600%), click to turn on/off');
    const boostLabel = iconLabel(boost, ICON_BOOST);
    boost.addEventListener('wheel', trusted(wheelNotches((dir) => {
      setBoost(requestedBoost + dir * BOOST_STEP);
    })), { passive: false });
    boost.addEventListener('click', trusted((e) => {
      e.stopPropagation();
      requestedBoost = requestedBoost > 100 ? 100 : lastBoost;
      activateAndReconcile();
    }));

    const cassette = mkBtn('tp-cassette', 'Cassette pitch: faster = higher, slower = lower (click to toggle)');
    cassette.appendChild(icon(ICON_CASSETTE, true));
    cassette.addEventListener('click', trusted((e) => {
      e.stopPropagation();
      S.cassettePitch = !S.cassettePitch;
      applyPitch();
      updateUI();
      api.storage.sync.set({ cassettePitch: S.cassettePitch }).catch?.(() => {});
    }));

    const shot = mkBtn('tp-shot', 'Screenshot (shift-click: copy to clipboard)');
    shot.appendChild(icon(ICON_CAMERA));
    shot.addEventListener('click', trusted((e) => { e.stopPropagation(); screenshot(e); }));

    const cinema = mkBtn('tp-cinema', 'Cinema mode');
    cinema.appendChild(icon(ICON_CINEMA));
    cinema.addEventListener('click', trusted((e) => { e.stopPropagation(); setCinema(!cinemaOn); }));
    if (IN_FRAME) cinema.hidden = true;

    group.append(speed, cassette, boost, shot, cinema);
    return { group, speed, cassette, boost, shot, cinema, speedLabel, boostLabel };
  }

  function ensureButtons() {
    if (!player) return;
    const controls = player.querySelector('.ytp-right-controls');
    if (!controls) return;
    if (ui && ui.group.parentNode === controls) return;
    if (!ui) ui = buildUI();
    controls.prepend(ui.group);
    updateUI();
  }

  function updateUI() {
    if (!ui) return;
    const live = isLive();
    const rate = video ? video.playbackRate : (desiredRate ?? S.defaultSpeed);
    ui.speedLabel.textContent = live ? 'LIVE' : `${rate.toFixed(2)}×`;
    ui.speed.classList.toggle('tp-disabled', live);

    let label = requestedBoost > 100 ? `${requestedBoost}%` : 'off';
    let state = '';
    if (video && graphs.has(video)) {
      if (!eligible(video) && video.currentSrc) { label = 'n/a'; state = 'tp-disabled'; }
    } else if (requestedBoost > 100) {
      if (video && video.currentSrc && !eligible(video)) { label = 'n/a'; state = 'tp-disabled'; }
      else { label = `${requestedBoost}%…`; state = 'tp-pending'; }
    }
    ui.boostLabel.textContent = label;
    ui.boost.classList.toggle('tp-disabled', state === 'tp-disabled');
    ui.boost.classList.toggle('tp-pending', state === 'tp-pending');
    ui.boost.classList.toggle('tp-active', requestedBoost > 100 && !state);
    ui.cinema.classList.toggle('tp-active', cinemaOn);
    ui.cassette.classList.toggle('tp-active', !!S.cassettePitch);
    ui.cassette.setAttribute('aria-pressed', String(!!S.cassettePitch));
  }

  // ── Binding to player / video ──
  const videoEvents = {
    ratechange: onRateChange,
    loadedmetadata() { checkIdentity(); reconcileRate(); },
    playing() { checkIdentity(); reconcileRate(); },
    play() { if (S.autoCinema) setCinema(true); },
    durationchange: reconcileRate,
    loadstart() {
      nativeToken = null;
      abortSlider();
      if (graphs.has(video) && video.currentSrc && !eligible(video)) {
        log('routed element loaded a non-blob source; boost may be silent');
      }
      updateUI();
    },
    emptied() { nativeToken = null; abortSlider(); },
    canplay: reconcileBoost,
    pause() { if (S.autoCinema) setCinema(false); },
    ended() { if (S.autoCinema) setCinema(false); },
  };

  const playerObserver = new MutationObserver(() => schedulePlayerCheck());
  let playerCheckQueued = false;
  function schedulePlayerCheck() {
    if (playerCheckQueued) return;
    playerCheckQueued = true;
    requestAnimationFrame(() => {
      playerCheckQueued = false;
      onPlayerMutation();
    });
  }

  function onPlayerMutation() {
    if (!player) return;
    const ad = isAd();
    if (ad !== wasAd) { nativeToken = null; abortSlider(); }
    const link = player.querySelector('.ytp-title-link');
    const href = (link && link.getAttribute('href')) || '';
    const idMaybeChanged = (wasAd && !ad) || href !== lastTitleHref;
    wasAd = ad;
    lastTitleHref = href;
    if (idMaybeChanged) checkIdentity();
    reconcileRate(); // also handles entering/leaving live
  }

  function bind() {
    const p = getPlayer();
    if (p !== player) {
      playerObserver.disconnect();
      player = p;
      if (player) {
        playerObserver.observe(player, {
          attributes: true, attributeFilter: ['class', 'href'], subtree: true,
        });
        wasAd = isAd();
      }
      if (cinemaOn) { lastGeom = ''; layoutCinema(); }
    }
    const v = player && (player.querySelector('video.html5-main-video') || player.querySelector('video'));
    if (v !== video) {
      if (video) for (const [k, fn] of Object.entries(videoEvents)) video.removeEventListener(k, fn);
      video = v || null;
      nativeToken = null;
      slider = null;
      if (video) {
        for (const [k, fn] of Object.entries(videoEvents)) video.addEventListener(k, fn);
        checkIdentity();
        reconcileRate();
        reconcileBoost();
        if (S.autoCinema && !video.paused && !video.ended) setCinema(true);
      }
    }
    ensureButtons();
  }

  let bindQueued = false;
  const domObserver = new MutationObserver(() => {
    if (bindQueued) return;
    bindQueued = true;
    requestAnimationFrame(() => { bindQueued = false; bind(); });
  });

  document.addEventListener('yt-navigate-finish', () => {
    bind();
    checkIdentity();
    reconcileRate();
  });

  // ── Settings ──
  function applySettings(prev) {
    nativeToken = null;
    if (prev && prev.defaultSpeed !== S.defaultSpeed && !isLive()) {
      desiredRate = S.defaultSpeed;
      writeLog = [];
    }
    if (prev && prev.defaultBoost !== S.defaultBoost) setBoost(S.defaultBoost);
    lastGeom = '';
    reconcileRate();
    layoutCinema();
    if (!S.autoCinema && prev && prev.autoCinema) setCinema(false);
    if (S.autoCinema && prev && !prev.autoCinema && video && !video.paused && !video.ended) setCinema(true);
    updateUI();
  }

  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.tpLastRate) {
      lastRate = changes.tpLastRate.newValue ?? null;
      return;
    }
    if (area !== 'sync') return;
    const prev = { ...S };
    for (const [k, { newValue }] of Object.entries(changes)) {
      if (k in D) S[k] = newValue === undefined ? D[k] : newValue;
    }
    applySettings(prev);
  });

  Promise.all([api.storage.sync.get(D), api.storage.local.get({ tpLastRate: null })])
    .then(([sync, local]) => {
      S = { ...D, ...sync };
      lastRate = local.tpLastRate;
      requestedBoost = clampBoost(S.defaultBoost);
      if (requestedBoost > 100) lastBoost = requestedBoost;
    })
    .catch((err) => log('settings load failed, using defaults', err))
    .finally(() => {
      bind();
      domObserver.observe(document.documentElement, { childList: true, subtree: true });
    });
})();
