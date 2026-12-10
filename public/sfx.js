/* Stockjack sound: tiny WebAudio synth, no audio files. Shared by tv.html and phone.html.
   SFX.init('tv'|'phone') then SFX.play('unwrap'|'steal'|'lock'|'golden'|'finale'|'turn'|'reveal'|'swap'|'tick'), SFX.lobby(on).
   Audio starts on the first tap or key press (browser autoplay rules). Mute is remembered per device in localStorage. */
(function () {
  'use strict';
  let key = 'sj_mute', ctx = null, out = null, muted = false, lobbyOn = false, lobbyTimer = 0, lobbyNext = 0, lobbyStep = 0;
  const subs = [];
  const LS = { get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} } };
  function ac() {
    if (ctx) return ctx;
    const C = window.AudioContext || window.webkitAudioContext; if (!C) return null;
    ctx = new C();
    out = ctx.createGain(); out.gain.value = muted ? 0 : 0.75;
    const comp = ctx.createDynamicsCompressor(); comp.threshold.value = -14; comp.ratio.value = 4;
    out.connect(comp); comp.connect(ctx.destination);
    return ctx;
  }
  function unlock() { const c = ac(); if (c && c.state === 'suspended') c.resume().then(() => { if (lobbyOn) lobbyKick(); }).catch(() => {}); else if (lobbyOn) lobbyKick(); }
  ['pointerdown', 'touchend', 'keydown'].forEach(e => addEventListener(e, unlock, { passive: true }));
  const live = () => ctx && ctx.state === 'running' && !muted;

  /* ---------- building blocks ---------- */
  function env(g, t, a, peak, d) { g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(peak, t + a); g.gain.exponentialRampToValueAtTime(0.0001, t + a + d); }
  function tone(f, t, d, o = {}) {
    const osc = ctx.createOscillator(), g = ctx.createGain(); osc.type = o.type || 'sine';
    osc.frequency.setValueAtTime(f, t); if (o.to) osc.frequency.exponentialRampToValueAtTime(o.to, t + (o.slide || d));
    if (o.detune) osc.detune.value = o.detune;
    let node = osc;
    if (o.lp) { const fl = ctx.createBiquadFilter(); fl.type = 'lowpass'; fl.frequency.setValueAtTime(o.lp, t); if (o.lpTo) fl.frequency.exponentialRampToValueAtTime(o.lpTo, t + d); fl.Q.value = o.q || 0.8; osc.connect(fl); node = fl; }
    node.connect(g); g.connect(out); env(g, t, o.a || 0.005, o.v || 0.3, d); osc.start(t); osc.stop(t + (o.a || 0.005) + d + 0.05);
  }
  let nbuf = null;
  function noise(t, d, o = {}) {
    if (!nbuf) { nbuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate); const a = nbuf.getChannelData(0); for (let i = 0; i < a.length; i++) a[i] = Math.random() * 2 - 1; }
    const src = ctx.createBufferSource(), fl = ctx.createBiquadFilter(), g = ctx.createGain(); src.buffer = nbuf; src.loop = true;
    fl.type = o.type || 'bandpass'; fl.frequency.setValueAtTime(o.f || 3000, t); if (o.to) fl.frequency.exponentialRampToValueAtTime(o.to, t + d); fl.Q.value = o.q || 1;
    src.connect(fl); fl.connect(g); g.connect(out); env(g, t, o.a || 0.004, o.v || 0.2, d); src.start(t, Math.random() * 0.5); src.stop(t + d + 0.1);
  }
  // a felt-soft bell: inharmonic partials with long decays
  function bell(f, t, v = 0.22, d = 1.3) { tone(f, t, d, { v }); tone(f * 2.76, t, d * 0.5, { v: v * 0.35 }); tone(f * 5.4, t, d * 0.25, { v: v * 0.15 }); tone(f * 2, t, d * 0.7, { v: v * 0.25 }); }
  const N = n => 440 * Math.pow(2, (n - 69) / 12); // midi note to Hz

  /* ---------- the stings ---------- */
  const S = {
    unwrap(t) { // paper rip + sparkle
      noise(t, 0.18, { type: 'highpass', f: 1800, v: 0.16 });
      [76, 79, 83, 88, 91].forEach((n, i) => tone(N(n + 12), t + 0.08 + i * 0.065, 0.35, { type: 'triangle', v: 0.13 }));
      noise(t + 0.1, 0.5, { type: 'highpass', f: 7000, v: 0.05 });
    },
    reveal(t) { [84, 88, 91, 96].forEach((n, i) => tone(N(n), t + i * 0.06, 0.3, { type: 'triangle', v: 0.12 })); },
    steal(t) { // YOINK: a rubbery zip down and up plus a whoosh
      noise(t, 0.32, { f: 500, to: 4200, q: 2.2, v: 0.3 });
      tone(720, t + 0.02, 0.16, { type: 'sawtooth', to: 160, slide: 0.16, lp: 2400, v: 0.2 });
      tone(240, t + 0.18, 0.22, { type: 'square', to: 980, slide: 0.12, lp: 1800, v: 0.16 });
      tone(980, t + 0.32, 0.18, { type: 'triangle', to: 700, v: 0.12 });
    },
    swap(t) { S.steal(t); bell(N(81), t + 0.4, 0.14, 0.8); },
    lock(t) { // clunk, then a bell
      tone(140, t, 0.18, { to: 50, v: 0.6 }); noise(t, 0.07, { type: 'lowpass', f: 700, v: 0.35 }); tone(420, t + 0.01, 0.05, { type: 'square', lp: 900, v: 0.1 });
      bell(N(84), t + 0.16, 0.2, 1.4); bell(N(91), t + 0.3, 0.14, 1.2);
    },
    golden(t) { // brassy fanfare, chord swell, bells and sparkle
      const brass = (n, s, d, v = 0.12) => { tone(N(n), t + s, d, { type: 'sawtooth', lp: 900, lpTo: 3200, v, a: 0.03 }); tone(N(n), t + s, d, { type: 'sawtooth', detune: 9, lp: 900, lpTo: 3000, v: v * 0.7, a: 0.03 }); };
      brass(67, 0, 0.14); brass(67, 0.15, 0.14); brass(67, 0.3, 0.14); brass(72, 0.45, 0.9, 0.15);
      [60, 64, 67, 72].forEach(n => brass(n, 0.45, 1.1, 0.07));
      [88, 91, 96, 100, 103].forEach((n, i) => tone(N(n), t + 0.5 + i * 0.07, 0.4, { type: 'triangle', v: 0.09 }));
      bell(N(84), t + 0.5, 0.16, 1.8); noise(t + 0.45, 1.1, { type: 'highpass', f: 6500, v: 0.06 });
    },
    finale(t) { // Jingle Bells, one phrase, on felt bells
      const q = 0.17, mel = [[64, 1], [64, 1], [64, 2], [64, 1], [64, 1], [64, 2], [64, 1], [67, 1], [60, 1.5], [62, 0.5], [64, 4]];
      let s = 0; mel.forEach(([n, l]) => { bell(N(n + 12), t + s, 0.15, 0.4 + l * q); tone(N(n), t + s, l * q * 0.9, { type: 'triangle', v: 0.07 }); s += l * q; });
      [[48, 0], [55, 4], [48, 8], [55, 12]].forEach(([n, b]) => tone(N(n), t + b * q, 0.5, { type: 'triangle', v: 0.12 }));
      for (let i = 0; i < 16; i++) noise(t + i * q, 0.06, { type: 'highpass', f: 7500, v: i % 2 ? 0.03 : 0.05 });
      [72, 76, 79, 84].forEach(n => bell(N(n), t + s, 0.1, 2));
    },
    turn(t) { bell(N(81), t, 0.2, 0.7); bell(N(88), t + 0.13, 0.2, 0.9); },
    tick(t) { tone(1600, t, 0.03, { type: 'square', lp: 2500, v: 0.05 }); },
  };

  /* ---------- soft lobby loop: sleigh bells and a quiet music box ---------- */
  const LOBBY = [64, 64, 64, 0, 64, 64, 64, 0, 64, 67, 60, 62, 64, 0, 0, 0, 65, 65, 65, 65, 65, 64, 64, 64, 64, 62, 62, 64, 62, 0, 67, 0];
  function lobbyKick() { if (!lobbyTimer && lobbyOn) { lobbyNext = 0; lobbyTimer = setInterval(lobbyPump, 120); } }
  function lobbyPump() {
    if (!lobbyOn) { clearInterval(lobbyTimer); lobbyTimer = 0; return; }
    if (!live()) return;
    const step = 0.24;
    if (lobbyNext < ctx.currentTime) lobbyNext = ctx.currentTime + 0.05;
    while (lobbyNext < ctx.currentTime + 0.5) {
      const i = lobbyStep++ % 64, t = lobbyNext;
      noise(t, 0.05, { type: 'highpass', f: 8000, v: i % 2 ? 0.012 : 0.024 });
      if (i % 4 === 0) noise(t + step / 2, 0.04, { type: 'highpass', f: 9000, v: 0.01 });
      const n = LOBBY[i % 32]; if (n && i >= 32) bell(N(n + 12), t, 0.035, 0.6); // melody every other round
      if (i % 8 === 0) tone(N(i % 16 ? 43 : 48), t, 0.6, { type: 'triangle', v: 0.03 });
      lobbyNext += step;
    }
  }

  const SFX = {
    init(name, defMuted = false) { key = 'sj_mute_' + name; const v = LS.get(key); muted = v == null ? defMuted : v === '1'; if (out) out.gain.value = muted ? 0 : 0.75; return SFX; },
    get muted() { return muted; },
    get ready() { return !!(ctx && ctx.state === 'running'); },
    setMuted(m) { muted = !!m; LS.set(key, muted ? '1' : '0'); unlock(); if (out) out.gain.setTargetAtTime(muted ? 0 : 0.75, ctx.currentTime, 0.02); subs.forEach(f => f(muted)); },
    toggle() { SFX.setMuted(!muted); return muted; },
    onChange(f) { subs.push(f); },
    play(name, delay = 0) { if (!live() || !S[name]) return false; try { S[name](ctx.currentTime + 0.02 + delay); } catch (e) { return false; } return true; },
    lobby(on) { lobbyOn = !!on; if (on) lobbyKick(); },
    unlock,
  };
  window.SFX = SFX;
})();
