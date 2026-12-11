// Stockjack TV: live host screen. Drives the felt diorama from server state (see CONTRACT.md).
// Loaded by tv.html when not in ?mock=1. Everything 3D here reuses the room's felt helpers.
export function init(C) {
const {THREE, scene, felt, basic, ctex, M, dot, gy, beanTex, hat, coinTex, BUMPK, COING, zig, mergeGeometries, RoundedBoxGeometry, WHITE, HAND, BODY, stageL, ringT, yoink, proj, mulberry, X, getT, getWH, setMode, Q} = C;
const $ = id => document.getElementById(id);
const esc = t => String(t).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
const body = document.body;
let T = 0; // local animation clock (advanced by update, so __x.sim drives it too)

/* ---------------- look tables ---------------- */
const HATS = ['santa', 'elf', 'beanie', 'bun', 'party', 'antlers', 'crown', 'burglar'];
const FACES = ['happy', 'wait', 'happy', 'granny', 'meh', 'happy', 'dad', 'wait'];
const SW = ['#ff3d57', '#12b47e', '#6b3fe0', '#ffd23f', '#ff7a3d', '#3b6cf0', '#ff5d8f', 'stripes'];
const HC = [0x59c8ff, 0xff5d8f, 0x59c8ff, 0xffd23f, 0x12b47e, 0x59c8ff, 0xff5d8f, 0x59c8ff];
const POSE = {idle: [.53, .5, .12], hold: [.4, 1.42, .08], shock: [.66, .95, .3], grab: [.46, 1.5, .1]};
const HANDG = {};
for (const k in POSE) { const x = POSE[k][0]; HANDG[k] = mergeGeometries([HAND.clone().translate(-x, 0, 0), HAND.clone().translate(x, 0, 0)]); }
const STAGE_A = {x: -1.6, z: 2.15, s: 1.18, ry: .5};   // the chooser, under the spotlight
const STAGE_B = {x: 1.6, z: 2.0, s: 1.25, ry: -.12};   // the last thief / unwrapper shows off the coin
const HERO_S = 2.6, SHOCK_S = 2.8;

/* ---------------- seats on the rug arc ---------------- */
function seats(N) {
  const out = [], nL = Math.ceil(N / 2), nR = N - nL, s = N <= 8 ? .95 : N <= 10 ? .88 : .82;
  const wing = (n, sg) => {
    const span = Math.min(.9, Math.max(0, (n - 1) * .34)), mid = .64;
    for (let k = 0; k < n; k++) {
      let u = n <= 1 ? .5 : k / (n - 1); if (sg > 0) u = 1 - u; // left: front -> back, right: back -> front
      const a = mid - span / 2 + u * span, x = sg * 7.2 * Math.cos(a), z = 1.2 - 2.8 * Math.sin(a);
      out.push({x, z, s, ry: Math.atan2(-x, 16)});
    }
  };
  wing(nL, -1); wing(nR, 1);
  return out;
}

// finale: everyone lines up along the front of the rug for a family photo, coins up
function photoSeats(N) {
  const out = [], s = N <= 8 ? .95 : N <= 10 ? .88 : .82, R = Math.min(6.4, (N - 1) * .62);
  for (let i = 0; i < N; i++) { const u = N <= 1 ? 0 : i / (N - 1) * 2 - 1, x = u * R, z = 1.75 + .55 * (1 - u * u); out.push({x, z, s, ry: Math.atan2(-x, 16)}); }
  return out;
}

/* ---------------- beans ---------------- */
const beans = new Map(); // pid -> bean
const blobs = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), basic(0x14041e, {map: dot, transparent: true, opacity: .62, depthWrite: false}), 24);
blobs.count = 0; blobs.frustumCulled = false; scene.add(blobs);
const dm = new THREE.Object3D();
function hatMesh(spec) {
  const grp = new THREE.Group(); hat(spec, grp); const geos = [];
  grp.children.forEach(m => {
    m.updateMatrix(); const g = m.geometry.clone().applyMatrix4(m.matrix), n = g.attributes.position.count, c = m.material.color, col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) col.set([c.r, c.g, c.b], i * 3);
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'uv', 'color'].includes(k)) g.deleteAttribute(k);
    geos.push(g); m.geometry.dispose(); m.material.dispose();
  });
  if (!geos.length) return null;
  const merged = mergeGeometries(geos); geos.forEach(g => g.dispose());
  const mesh = M(merged, felt(0xffffff, {vertexColors: true, side: THREE.DoubleSide}));
  mesh.receiveShadow = true; return mesh;
}
function makeBean(p) {
  const h = (p.hat | 0) % 8;
  const spec = {c: p.color || '#7fd3ff', sw: SW[h], hat: HATS[h], hc: HC[h], f: FACES[h]};
  const g = new THREE.Group(); g.scale.setScalar(.001); scene.add(g);
  const texs = {}; texs[spec.f] = beanTex(spec);
  const bm = felt(0xffffff, {map: texs[spec.f], rep: [5, 3], ns: 1.15});
  const bd = M(BODY, bm); bd.scale.set(1, 1.3, .92); bd.position.y = .64; bd.castShadow = bd.receiveShadow = true; g.add(bd);
  const hm = felt(spec.c); const hd = M(HANDG.idle, hm); hd.position.set(0, POSE.idle[1], POSE.idle[2]); hd.receiveShadow = true; g.add(hd);
  const ht = hatMesh(spec); if (ht) g.add(ht);
  const plate = mkTag('below', '', 4), say = mkTag('', '', -8);
  const b = {id: p.id, p, spec, g, body: bd, hands: hd, hat: ht, texs, face: spec.f, pose: 'idle', pos: null, tgt: null, s: .001, sT: .95, ry: 0, ryT: 0,
    born: T, dying: 0, ph: Math.random() * 6, shockUntil: 0, smugUntil: 0, plate, say, sayUntil: 0, sayKey: ''};
  beans.set(p.id, b); return b;
}
function setFace(b, f) {
  if (b.face === f) return; b.face = f;
  if (!b.texs[f]) b.texs[f] = beanTex({...b.spec, f});
  b.body.material.map = b.texs[f];
}
function setPose(b, k) { if (b.pose === k) return; b.pose = k; b.hands.geometry = HANDG[k]; b.hands.position.set(0, POSE[k][1], POSE[k][2]); }
function disposeBean(b) {
  scene.remove(b.g); for (const k in b.texs) b.texs[k].dispose();
  b.body.material.dispose(); b.hands.material.dispose();
  if (b.hat) { b.hat.geometry.dispose(); b.hat.material.dispose(); }
  rmTag(b.plate); rmTag(b.say); beans.delete(b.id);
}
const headOf = (b, out) => out.set(b.pos.x, b.pos.y + 1.98 * b.s, b.pos.z + .1);

/* ---------------- wrapped pile (instanced felt presents) ---------------- */
const SLOTS = [[0, -2.25, .95, .85], [-1.1, -2.4, .9, 1.05], [1.1, -2.35, .95, .8], [.5, -1.45, .8, .7], [-.6, -1.5, .85, .9], [-2.15, -2.55, .8, .75],
  [2.15, -2.5, .85, 1.0], [1.6, -1.55, .75, .85], [-1.7, -1.6, .8, .7], [0, -3.15, .8, 1.1], [-.05, -.7, .7, .6], [1.0, -3.1, .7, .7]];
const NP = 12;
const patT = ctex(128, 128, (g, w, h) => { g.fillStyle = '#c4c4c4'; g.fillRect(0, 0, w, h); g.fillStyle = '#ffffff'; for (let i = -w; i < w * 2; i += 32) { g.save(); g.translate(i, 0); g.rotate(.5); g.fillRect(0, -20, 12, h * 2); g.restore(); } C.fz(g, w, h, 600, .09); });
const pBox = new THREE.InstancedMesh(new RoundedBoxGeometry(1, 1, 1, 3, .11), felt(0xffffff, {map: patT}), NP);
const pLid = new THREE.InstancedMesh(new RoundedBoxGeometry(1, .2, 1, 3, .08), felt(0xffffff, {map: patT}), NP);
const pRib = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), felt(0xffffff), NP * 2);
const pBow = new THREE.InstancedMesh(new THREE.TorusGeometry(.19, .075, 8, 14), felt(0xffffff), NP * 2);
[pBox, pLid, pRib, pBow].forEach(m => { m.frustumCulled = false; m.receiveShadow = true; scene.add(m); m.count = 0; });
pBox.castShadow = true;
let pileGifts = []; // [{id, slot, wrap, open, popT}]
const tc = new THREE.Color();
function syncPile(gifts) {
  const N = gifts.length, sc = N > 8 ? .86 : 1;
  if (pileGifts.length !== N || pileGifts.some((p, i) => p.id !== gifts[i].id)) pileGifts = gifts.map((g, i) => ({id: g.id, slot: SLOTS[i % 12], sc, wrap: g.wrap, open: g.open, popT: g.open ? -9 : 0, ph: i * 1.7}));
  gifts.forEach((g, i) => { const pg = pileGifts[i]; if (g.open && !pg.open) { pg.open = true; } pg.wrap = g.wrap; });
  [pBox, pLid, pRib, pBow].forEach(m => m.count = N ? (m === pRib || m === pBow ? N * 2 : N) : 0);
  pileGifts.forEach((pg, i) => {
    pBox.setColorAt(i, tc.set(pg.wrap[0])); pLid.setColorAt(i, tc.set(pg.wrap[0]));
    pRib.setColorAt(i * 2, tc.set(pg.wrap[1])); pRib.setColorAt(i * 2 + 1, tc); pBow.setColorAt(i * 2, tc); pBow.setColorAt(i * 2 + 1, tc);
  });
  [pBox, pLid, pRib, pBow].forEach(m => { if (m.instanceColor) m.instanceColor.needsUpdate = true; });
}
const slotPos = (pg, out) => { const [x, z, s, h] = pg.slot; return out.set(x, gy(x, z) + h * pg.sc * .6, z); };
function updatePile() {
  pileGifts.forEach((pg, i) => {
    const [x, z, s0, h0] = pg.slot; const y0 = gy(x, z);
    let k = 1; if (pg.open) { const t = T - pg.popT; k = t < .25 ? 1 + t / .25 * .45 : 0; }
    const sq = Math.max(0, Math.sin(T * 1.6 + pg.ph)) ** 6 * .08, s = s0 * pg.sc * k, h = h0 * pg.sc * k, ry = (i * 1.37) % .7 - .35;
    const put = (m, j, px, py, pz, sx, sy, sz, rz = 0) => { dm.position.set(px, py, pz); dm.rotation.set(0, ry, rz); dm.scale.set(sx, sy, sz); dm.updateMatrix(); m.setMatrixAt(j, dm.matrix); };
    const hs = h * (1 + sq), ss = s * (1 - sq * .5);
    put(pBox, i, x, y0 + hs / 2, z, ss, hs, ss);
    put(pLid, i, x, y0 + hs + .07 * k, z, ss * 1.1, k || .0001, ss * 1.1);
    const c = Math.cos(ry), sn = Math.sin(ry);
    put(pRib, i * 2, x, y0 + hs / 2 + .08 * k, z, ss * 1.1, hs + .2 * k, .16 * k || .0001);
    put(pRib, i * 2 + 1, x, y0 + hs / 2 + .08 * k, z, .16 * k || .0001, hs + .2 * k, ss * 1.1);
    [-1, 1].forEach((sg, j) => put(pBow, i * 2 + j, x + c * sg * .18 * k, y0 + hs + .36 * k, z - sn * sg * .18 * k, k || .0001, k || .0001, k || .0001, sg * .6));
  });
  [pBox, pLid, pRib, pBow].forEach(m => m.instanceMatrix.needsUpdate = true);
  dm.rotation.set(0, 0, 0); dm.scale.setScalar(1);
}

/* ---------------- felt confetti bursts ---------------- */
const NCF = 120, cf = new THREE.InstancedMesh(new THREE.PlaneGeometry(.17, .11), basic(0xffffff, {side: THREE.DoubleSide}), NCF);
cf.frustumCulled = false; scene.add(cf); const parts = []; let cfi = 0;
for (let i = 0; i < NCF; i++) { dm.scale.setScalar(0); dm.updateMatrix(); cf.setMatrixAt(i, dm.matrix); cf.setColorAt(i, tc.set(0xffffff)); }
dm.scale.setScalar(1);
function burst(pos, cols, n = 44) {
  for (let k = 0; k < n; k++) {
    const i = cfi++ % NCF, a = Math.random() * 6.28, sp = 1.5 + Math.random() * 3;
    parts[i] = {p: pos.clone(), v: new THREE.Vector3(Math.cos(a) * sp * .6, 3 + Math.random() * 3.5, Math.sin(a) * sp * .45), r: new THREE.Euler(Math.random() * 6, Math.random() * 6, 0), rv: (Math.random() - .5) * 14, t0: T};
    cf.setColorAt(i, tc.set(cols[k % cols.length]).multiplyScalar(.85 + Math.random() * .3));
  }
  cf.instanceColor.needsUpdate = true;
}
function updateConf(dt) {
  for (let i = 0; i < NCF; i++) {
    const q = parts[i]; if (!q) continue; const age = T - q.t0;
    if (age > 3.4) { dm.scale.setScalar(0); parts[i] = null; }
    else {
      const fl = gy(q.p.x, q.p.z) + .03;
      if (q.p.y > fl) { q.v.y -= 9 * dt; q.v.multiplyScalar(1 - dt * .8); q.p.addScaledVector(q.v, dt); q.r.x += q.rv * dt; q.r.z += q.rv * .7 * dt; if (q.p.y <= fl) { q.p.y = fl; q.r.set(-Math.PI / 2, 0, q.r.z); } }
      dm.scale.setScalar(age > 2.8 ? (3.4 - age) / .6 : 1);
      dm.rotation.copy(q.r); dm.position.copy(q.p);
    }
    dm.updateMatrix(); cf.setMatrixAt(i, dm.matrix);
  }
  cf.instanceMatrix.needsUpdate = true; dm.rotation.set(0, 0, 0); dm.scale.setScalar(1);
}

/* ---------------- coins (embroidered felt patches) ---------------- */
const coins = new Map(); // gift id -> coin
const ctexC = {};
const cTex = (t, col, hot) => { const k = t + (hot ? '|h' : ''); if (!ctexC[k]) ctexC[k] = [coinTex(t, {col, hot}), coinTex(t, {col, hot}, 1)]; return ctexC[k]; };
const F1G = zig(13, .75, .6), F2G = zig(13, .62, .55), F1M = felt(0xe23a48, {emissive: 0x6a0c16}), F2M = felt(0xf6a030, {emissive: 0x5a2c06});
const HALOM = new THREE.SpriteMaterial({map: dot, color: 0xffb060, transparent: true, opacity: .3, depthWrite: false, blending: THREE.AdditiveBlending});
const GOLDM = new THREE.SpriteMaterial({map: dot, color: 0xffd65a, transparent: true, opacity: .55, depthWrite: false, blending: THREE.AdditiveBlending});
function makeCoin(g) {
  const [ct, bt] = cTex(g.ticker, g.col, false);
  const mat = new THREE.MeshPhysicalMaterial({map: ct, bumpMap: bt, bumpScale: BUMPK, roughness: .96, metalness: 0, sheen: 1, sheenRoughness: .55, sheenColor: new THREE.Color(g.col).lerp(WHITE, .35).multiplyScalar(.6), emissive: 0xffffff, emissiveMap: ct, emissiveIntensity: .34});
  const coin = M(COING, mat); const piv = new THREE.Group(); piv.add(coin); piv.scale.setScalar(.001); scene.add(piv);
  const f1 = M(F1G, F1M); f1.position.z = -.075; const f2 = M(F2G, F2M); f2.position.z = -.045; f2.rotation.z = Math.PI / 13;
  const halo = new THREE.Sprite(HALOM); halo.scale.setScalar(2.9); halo.position.z = -.3;
  const c = {gid: g.id, g, piv, coin, mat, f1, f2, halo, hot: false, sc: .001, fly: null, revealUntil: 0, ph: Math.random() * 6, owner: g.owner, tag: mkTag('', '', 0), tagKey: ''};
  if (g.golden) { const gh = new THREE.Sprite(GOLDM); gh.scale.setScalar(2.4); gh.position.z = -.25; piv.add(gh); c.gold = gh; }
  coins.set(g.id, c); setHot(c, false); return c;
}
function setHot(c, hot) {
  if (c.hot === hot && c.tex) return; c.hot = hot;
  const [ct, bt] = cTex(c.g.ticker, c.g.col, hot); c.tex = ct; c.mat.map = c.mat.emissiveMap = ct; c.mat.bumpMap = bt;
  if (hot) { c.coin.add(c.f1, c.f2); c.piv.add(c.halo); } else { c.coin.remove(c.f1, c.f2); c.piv.remove(c.halo); }
}
function disposeCoin(c) { scene.remove(c.piv); c.mat.dispose(); rmTag(c.tag); coins.delete(c.gid); }

/* ---------------- spotlight, stage rings, thread trail ---------------- */
const cone = M(new THREE.CylinderGeometry(.25, 1.7, 7.5, 28, 1, true), basic(0xffe9a0, {transparent: true, opacity: .04, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide}));
cone.position.set(STAGE_A.x, 3.75, STAGE_A.z); scene.add(cone);
const ringA = M(new THREE.CircleGeometry(1.05, 40), basic(0xffffff, {map: ringT('#ffd23f', 'rgba(255,210,63,.25)', 1), transparent: true, depthWrite: false}));
ringA.rotation.x = -Math.PI / 2; ringA.position.set(STAGE_A.x, .23, STAGE_A.z); scene.add(ringA);
const ringB = M(new THREE.CircleGeometry(1.25, 40), basic(0xffffff, {map: ringT('#ff3d57', 'rgba(255,233,160,.3)'), transparent: true, depthWrite: false}));
ringB.rotation.x = -Math.PI / 2; ringB.position.set(STAGE_B.x, .225, STAGE_B.z); scene.add(ringB);
stageL.target.position.set(0, 0, 1.4);
const ND = 22, trail = new THREE.InstancedMesh(new THREE.BoxGeometry(.05, .05, .15), basic(0xf3dfa0), ND); trail.frustumCulled = false; scene.add(trail);
let arc = null; // {a:Vector3, c:coin, t0, until}
const tv = new THREE.Vector3(), tv2 = new THREE.Vector3(), tv3 = new THREE.Vector3();
const arcAt = (u, out) => { const a = arc.a; return out.lerpVectors(a, arc.end, u).setY(THREE.MathUtils.lerp(a.y, arc.end.y, u) + Math.sin(Math.PI * u) * ARCH); };
const ARCH = .9;
function updateTrail() {
  const on = arc && T < arc.until, k = on ? Math.min(1, (T - arc.t0) / 1.0) : 0, fade = on ? Math.min(1, (arc.until - T) / .4) : 0;
  for (let i = 0; i < ND; i++) {
    const u = .06 + i * .04;
    if (on && u <= k && u < .84) { arcAt(u, tv); arcAt(u + .012, tv2); dm.position.copy(tv); dm.lookAt(tv2); dm.scale.setScalar(fade); } else dm.scale.setScalar(.0001);
    dm.updateMatrix(); trail.setMatrixAt(i, dm.matrix);
  }
  trail.instanceMatrix.needsUpdate = true; dm.rotation.set(0, 0, 0); dm.scale.setScalar(1);
}

/* ---------------- HTML tags anchored to the room ---------------- */
const tags = new Set();
function mkTag(cls, html, dy) { const el = document.createElement('div'); el.className = 'tag ' + cls; el.innerHTML = html; el.style.display = 'none'; document.body.appendChild(el); const t = {el, dy, pos: new THREE.Vector3(), on: false, html: ''}; tags.add(t); return t; }
function rmTag(t) { t.el.remove(); tags.delete(t); }
function setTag(t, html, pos, cls) {
  if (!html) { if (t.on) { t.el.style.display = 'none'; t.on = false; } return; }
  if (t.html !== html) { t.el.innerHTML = html; t.html = html; }
  if (cls !== undefined && t.cls !== cls) { t.el.className = 'tag ' + cls; t.cls = cls; }
  if (!t.on) { t.el.style.display = ''; t.on = true; }
  t.pos.copy(pos);
}
const pipsH = n => `<span class="pips">${[0, 1, 2].map(k => `<u class="${k < n ? 'on' : ''}"></u>`).join('')}</span>`;
const LOCK = '<svg width="12" height="13" viewBox="0 0 12 13"><rect x="1.5" y="5.5" width="9" height="7" rx="1.6" fill="#f6cf6a"/><path d="M3.6 5.6V4a2.4 2.4 0 0 1 4.8 0v1.6" fill="none" stroke="#f6cf6a" stroke-width="1.7"/></svg>';
const mv = ret => `<span class="${ret >= 0 ? 'up' : 'dn'}"><i class="tri ${ret >= 0 ? 'up' : 'dn'}"></i> ${Math.abs(ret)}%</span>`;

/* ---------------- HUD ---------------- */
const toast = $('toast'); let toastUntil = 0;
const HAND_SVG = toast.querySelector('.ic').innerHTML;
const GIFT_SVG = '<svg width="44" height="44" viewBox="0 0 24 24"><rect x="3.5" y="9.5" width="17" height="11" rx="2" fill="#c8323e"/><rect x="2.5" y="6.3" width="19" height="4.4" rx="1.6" fill="#e0525c"/><path d="M12 6.5v14" stroke="#f6cf6a" stroke-width="2.8"/><path d="M12 6.5C10 3 6.5 3.5 7.5 5.6 8.3 7 12 6.5 12 6.5Zm0 0c2-3.5 5.5-3 4.5-.9C15.7 7 12 6.5 12 6.5Z" fill="#f6cf6a"/></svg>';
const STAR_SVG = '<svg width="46" height="46" viewBox="0 0 24 24"><path d="m12 2.6 2.7 5.9 6.4.7-4.8 4.3 1.4 6.3L12 16.6l-5.7 3.2 1.4-6.3-4.8-4.3 6.4-.7z" fill="#ffe38a" stroke="#7c1420" stroke-width="1.4" stroke-linejoin="round"/></svg>';
function showToast(kind, big, small, dur = 3.2) {
  toast.className = 'hud d show' + ({steal: '', swap: '', gold: ' gld', final: ' fnl'}[kind] ?? ' unw');
  toast.querySelector('.ic').innerHTML = kind === 'steal' || kind === 'swap' || kind === 'final' ? HAND_SVG : kind === 'gold' ? STAR_SVG : GIFT_SVG;
  const box = toast.querySelector('div:not(.ic)');
  box.innerHTML = `<b>${big}</b><small style="font-family:Nunito">${small}</small>`;
  // fit between the turn card (left) and the corner pills (right)
  const W = getWH()[0], tr = turnEl.offsetParent ? turnEl.getBoundingClientRect().right + 34 : 60, rr = W - 175;
  const b = box.querySelector('b'), maxW = Math.max(300, rr - tr - 190); let fs = 41; b.style.fontSize = fs + 'px';
  while (b.scrollWidth > maxW && fs > 22) { fs -= 1; b.style.fontSize = fs + 'px'; }
  const tw = toast.offsetWidth; toast.style.left = Math.round(Math.max(tr + tw / 2, Math.min(rr - tw / 2, W / 2 + 100))) + 'px';
  toastUntil = T + dur;
}
const turnEl = $('turn'), timerEl = turnEl.querySelector('.timer');
let timerSecs = -1;
function drawTimer(secs) {
  if (secs === timerSecs) return; timerSecs = secs; let d = '';
  for (let i = 0; i < 30; i++) { const a0 = (i + .1) / 30 * 6.2832 - 1.5708, a1 = (i + .9) / 30 * 6.2832 - 1.5708, on = i < secs;
    d += `<path d="M${(50 + Math.cos(a0) * 38).toFixed(1)} ${(50 + Math.sin(a0) * 38).toFixed(1)}L${(50 + Math.cos(a1) * 38).toFixed(1)} ${(50 + Math.sin(a1) * 38).toFixed(1)}" stroke="${on ? '#c8323e' : 'rgba(120,60,10,.22)'}" stroke-width="4" stroke-linecap="round"/>`; }
  timerEl.innerHTML = `<svg viewBox="0 0 100 100">${d}</svg><span>${secs}</span>`;
}
const conn = $('conn'); let connUntil = 0;
function connMsg(t, dur = 0) { conn.textContent = t || ''; conn.classList.toggle('on', !!t); connUntil = dur ? T + dur : 0; }

/* QR: real code for origin/j/CODE, drawn crisp on a canvas */
function drawQR(cv, text) {
  const g = cv.getContext('2d');
  if (typeof window.qrcode !== 'function') { cv.width = cv.height = 29; g.fillStyle = '#fbf6ea'; g.fillRect(0, 0, 29, 29); g.fillStyle = C.INK; g.font = '7px sans-serif'; g.fillText('QR', 8, 17); return; }
  const q = window.qrcode(0, 'M'); q.addData(text); q.make(); const n = q.getModuleCount(), S = 8;
  cv.width = cv.height = n * S; g.fillStyle = '#ffffff'; g.fillRect(0, 0, n * S, n * S); g.fillStyle = '#2a1233';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) g.fillRect(c * S, r * S, S, S);
}
let qrFor = '';

/* ---------------- state ---------------- */
let S = null, lastEv = 0, fresh = true, msAt = 0, msLeft0 = 0, lastSteal = null, hero = null, emoTags = new Map(), finKey = '';
const nameOf = pid => (S && S.players.find(p => p.id === pid) || {name: 'Someone'}).name;
const SAYS = ['Hey! That was mine!', 'Rude!', 'I trusted you!', 'Give it back!', 'Not my stock!', 'Seriously?!'];
const EMO = {lol: 'Ha ha ha!', boo: 'Boooo!', gasp: 'Gasp!', love: 'Love it!'};

function onState(s) {
  const prev = S; S = s; X.state = s;
  if (SFX) SFX.lobby(s.phase === 'lobby');
  body.classList.remove('ph-lobby', 'ph-play', 'ph-end'); body.classList.add('ph-' + s.phase);
  msAt = T; msLeft0 = s.msLeft || 0;
  // beans: add new, drop gone
  const ids = new Set(s.players.map(p => p.id));
  s.players.forEach(p => {
    const b = beans.get(p.id);
    if (!b) makeBean(p);
    else if (!b.dying && (((b.p.hat | 0) % 8) !== ((p.hat | 0) % 8) || b.p.color !== p.color)) { // new outfit: rebuild in place with a pop
      const keep = {pos: b.pos, tgt: b.tgt, s: b.s, sT: b.sT, ry: b.ry, ryT: b.ryT}; disposeBean(b); Object.assign(makeBean(p), keep, {sayUntil: T + 1.6, sayKey: 'New look!', jumpT: T + .9});
    } else b.p = p;
  });
  beans.forEach(b => { if (!ids.has(b.id) && !b.dying) b.dying = T; });
  // gifts
  if (s.phase === 'lobby') { coins.forEach(disposeCoin); syncPile([]); arc = null; hero = null; lastSteal = null; }
  else {
    syncPile(s.gifts);
    const open = new Set();
    s.gifts.forEach(g => { if (!g.open) return; open.add(g.id); let c = coins.get(g.id); if (!c) c = makeCoin(g); c.g = g; c.owner = g.owner; });
    coins.forEach(c => { if (!open.has(c.gid)) disposeCoin(c); });
  }
  // events
  hud(s);
  const evs = s.events || [], maxId = evs.reduce((m, e) => Math.max(m, e.id), 0);
  if (fresh || maxId < lastEv) { lastEv = maxId; fresh = false; pileGifts.forEach(pg => { if (pg.open) pg.popT = -9; }); coins.forEach(c => c.sc = c.sc < .01 ? .01 : c.sc); }
  else evs.filter(e => e.id > lastEv).forEach(e => { lastEv = Math.max(lastEv, e.id); play(e, s); });
  hud(s);
  if (!body.classList.contains('live')) requestAnimationFrame(() => body.classList.add('live'));
}

let pend = [];
function onStateQ(s) { if (X.freeze) pend.push(s); else onState(s); }
X.flush = () => { const p = pend; pend = []; p.forEach(onState); return p.length; };
X.stepOne = () => { const s = pend.shift(); if (!s) return null; const ev = s.events.filter(e => e.id > lastEv).map(e => e.type); onState(s); return ev.join(',') || 'state'; };
X.stepUntil = type => { while (pend.length) { const s = pend.shift(), hit = s.events.some(e => e.id > lastEv && e.type === type); onState(s); if (hit) return true; } return false; };
function play(e, s) {
  const P = e.pid && beans.get(e.pid);
  if (e.type === 'unwrap') {
    const c = coins.get(e.gift), pg = pileGifts.find(x => x.id === e.gift), g = s.gifts.find(x => x.id === e.gift);
    if (pg) { pg.open = true; pg.popT = T; slotPos(pg, tv3); burst(tv3, g && g.wrap ? [g.wrap[0], g.wrap[1], '#fff3dc'] : ['#c8323e', '#f2b632']); }
    if (c) { c.fly = {from: (pg ? slotPos(pg, new THREE.Vector3()) : new THREE.Vector3(0, 1, -2)), t0: T + .15, dur: 1.35, rise: .5}; c.piv.position.copy(c.fly.from); c.revealUntil = T + 3.2; c.sc = .3; }
    hero = {pid: e.pid, until: T + HERO_S};
    if (g && g.golden) {
      if (pg) { slotPos(pg, tv3); burst(tv3, ['#ffd23f', '#f6cf6a', '#fff3cf', '#eaa944', '#ffe38a'], 110); }
      if (c) c.revealUntil = T + 5;
      hero.until = T + HERO_S + 1.5; sfx('golden');
      showToast('gold', `GOLDEN GIFT! ${esc(nameOf(e.pid).toUpperCase())} GOT <em>${esc(e.ticker)}</em>`, `The biggest gift in the room. ${usd(gv(s, g))} of ${esc(g.name)}. Steal it if you dare.`, 4.2);
    } else {
      sfx('unwrap');
      const st = g && g.ret != null ? `${usd(gv(s, g))} of ${esc(g.name)}, ${g.ret >= 0 ? 'up' : 'down'} ${Math.abs(g.ret)}% in 12 months. Demo data.` : '';
      showToast('unwrap', `${esc(nameOf(e.pid).toUpperCase())} UNWRAPPED <em>${esc(e.ticker)}</em>`, st, 2.8);
    }
  } else if (e.type === 'steal') {
    const c = coins.get(e.gift), V = beans.get(e.from), g = s.gifts.find(x => x.id === e.gift);
    if (c) { c.fly = {from: c.piv.position.clone(), t0: T, dur: 1.05, rise: 0}; arc = {a: c.fly.from.clone(), end: new THREE.Vector3(), c, t0: T, until: T + 2.6}; }
    if (V) { V.shockUntil = T + SHOCK_S; V.sayUntil = T + SHOCK_S; V.sayKey = SAYS[e.id % SAYS.length]; V.jumpT = T + .9; }
    if (P) P.smugUntil = T + SHOCK_S;
    hero = {pid: e.pid, until: T + HERO_S};
    yoinkT = T + .85;
    const th = nameOf(e.pid), steals = g ? g.steals : 0;
    const sub = e.locked ? `Locked! ${esc(th)} keeps it for good.` : steals === 2 ? '1 steal left. Next thief keeps it for good.' : `${3 - steals} steals left.`;
    showToast('steal', `${esc(th.toUpperCase())} STOLE <em>${esc(e.ticker)}</em> FROM ${esc(nameOf(e.from).toUpperCase())}!`, sub, 3.4);
    sfx('steal'); if (e.locked) sfx('lock', .9);
    lastSteal = e;
  } else if (e.type === 'final') {
    sfx('turn');
    showToast('final', 'FINAL SWAP!', `${esc(nameOf(e.pid))} went first, so ${esc(nameOf(e.pid))} gets the last word. Keep or swap?`, 3.6);
  } else if (e.type === 'swap') {
    const c = coins.get(e.gift), m = e.mine != null && coins.get(e.mine), V = beans.get(e.from);
    if (c) { c.fly = {from: c.piv.position.clone(), t0: T, dur: 1.05, rise: 0}; arc = {a: c.fly.from.clone(), end: new THREE.Vector3(), c, t0: T, until: T + 2.6}; }
    if (m) m.fly = {from: m.piv.position.clone(), t0: T + .25, dur: 1.1, rise: .2};
    if (V) { V.shockUntil = T + SHOCK_S; V.sayUntil = T + SHOCK_S; V.sayKey = 'A swap?! Now?!'; V.jumpT = T + .9; }
    if (P) P.smugUntil = T + SHOCK_S;
    yoinkT = T + .85; sfx('swap');
    showToast('swap', `${esc(nameOf(e.pid).toUpperCase())} SWAPPED FOR <em>${esc(e.ticker)}</em>!`, `${esc(nameOf(e.from))} gets ${esc(e.myTicker || 'theirs')} instead. Game over, no take-backs.`, 3.6);
  } else if (e.type === 'keep') {
    sfx('reveal');
    const g = s.gifts.find(x => x.owner === e.pid);
    showToast('unwrap', `${esc(nameOf(e.pid).toUpperCase())} KEEPS <em>${esc(g ? g.ticker : 'IT')}</em>`, e.auto ? 'Time ran out. Everyone keeps what they hold.' : 'No final swap. Everyone exhales.', 2.6);
  } else if (e.type === 'emote') {
    if (P) { P.emo = {txt: Object.hasOwn(EMO, e.e) ? EMO[e.e] : 'Woo!', cls: Object.hasOwn(EMO, e.e) ? e.e : '', until: T + 2.2}; }
  } else if (e.type === 'start') {
    sfx('reveal');
    const first = s.order && s.order[0];
    showToast('unwrap', 'LET THE SWAP BEGIN!', `${esc(nameOf(first))} picks first.`, 2.6);
  } else if (e.type === 'end') {
    sfx('finale', .4);
    showToast('unwrap', "THAT'S A WRAP!", 'Everyone is holding a stock.', 2.4);
  }
}
let yoinkT = -9;

/* ---------------- sound (sfx.js): stings on events, soft jingle loop in the lobby, felt mute button ---------------- */
const SFX = window.SFX && window.SFX.init('tv');
const sfx = (n, d = 0) => { if (SFX && !X.hold) SFX.play(n, d); };
const muteEl = $('mute');
const SPK = on => `<svg width="20" height="20" viewBox="0 0 24 24"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="#fbf1d8" stroke="#3a1a45" stroke-width="1.6" stroke-linejoin="round"/>${on ? '<path d="M15.5 9a4 4 0 0 1 0 6M17.8 6.6a7.2 7.2 0 0 1 0 10.8" fill="none" stroke="#3a1a45" stroke-width="2" stroke-linecap="round"/>' : '<path d="m15.5 9.5 5 5M20.5 9.5l-5 5" stroke="#c8323e" stroke-width="2.2" stroke-linecap="round"/>'}</svg>`;
function paintMute() {
  if (!muteEl || !SFX) return;
  const ok = SFX.ready && !SFX.muted;
  muteEl.classList.toggle('off', SFX.muted); muteEl.classList.toggle('ok', ok);
  muteEl.querySelector('.ic').innerHTML = SPK(!SFX.muted);
  muteEl.querySelector('.t').textContent = SFX.muted ? 'Sound off' : 'Tap for sound';
  muteEl.setAttribute('aria-label', SFX.muted ? 'Turn sound on' : 'Turn sound off');
}
if (muteEl && SFX) {
  muteEl.onclick = e => { e.stopPropagation(); if (!SFX.ready && !SFX.muted) { SFX.unlock(); setTimeout(() => { SFX.play('reveal'); paintMute(); }, 80); return; } SFX.toggle(); if (!SFX.muted) SFX.play('reveal'); paintMute(); };
  SFX.onChange(paintMute); addEventListener('pointerdown', () => setTimeout(paintMute, 120)); addEventListener('keydown', () => setTimeout(paintMute, 120));
  paintMute();
}

/* ---------------- host settings: gifts, budget, stocks ---------------- */
const CAT = [['NVDA', '#76b900'], ['AAPL', '#e3e6ee'], ['TSLA', '#ff4a5c'], ['GOOGL', '#4f8dff'], ['AMZN', '#ff9f1c'], ['META', '#2f7bff'], ['MSFT', '#00a4ef'], ['NFLX', '#e50914'], ['DIS', '#113ccf'], ['NKE', '#f5f5f5'], ['COIN', '#1652f0'], ['AMD', '#ed1c24']];
const usd = v => '$' + (Number.isInteger(+v) ? String(+v) : (+v).toFixed(2));
const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const hasB = s => !!(s && s.host && s.host.mode);
const potOf = s => hasB(s) ? s.host.total : (s.host ? s.host.perGift : 10) * (s.phase === 'lobby' ? s.players.length : s.gifts.length);
const giftsOf = s => hasB(s) ? s.host.giftCount : (s.phase === 'lobby' ? s.players.length : s.gifts.length);
const gv = (s, g) => g && g.value != null ? g.value : (s.host ? s.host.perGift : 10);
const range = s => !hasB(s) || s.host.min === s.host.max ? usd(hasB(s) ? s.host.min : s.host.perGift) : `${usd(s.host.min)} to ${usd(s.host.max)}`;
const netCat = s => s && s.net && s.net.mainnet && Array.isArray(s.net.tickers) && s.net.tickers.length ? CAT.filter(([t]) => s.net.tickers.includes(t)) : CAT;
const netCaps = s => s && s.net && s.net.mainnet ? { pot: s.net.caps ? s.net.caps.maxPot : 50, gift: s.net.caps ? s.net.caps.maxGift : 20 } : null;
function budgetErr(s) { const N = s.players.length, G = giftsOf(s); if (G < N) return `Add ${pl(N - G, 'more gift')} or remove players`; if (hasB(s) && s.host.min < 1) return 'Each gift needs at least $1. Raise the pot.'; if (hasB(s) && s.host.max > 500) return 'Each gift can be $500 max.'; const c = netCaps(s); if (c && hasB(s) && s.host.total > c.pot) return `Beta cap: $${c.pot} per pot. Lower the pot.`; if (c && !hasB(s) && s.host.perGift * N > c.pot) return `Beta cap: $${c.pot} per pot. Lower the pot.`; if (c && hasB(s) && s.host.max > c.gift) return `Beta cap: $${c.gift} per gift. Lower the pot or add gifts.`; return null; }
const MIN_SVG = '<svg width="20" height="20" viewBox="0 0 24 24"><path d="M5 12h14" stroke="#fff6e4" stroke-width="4" stroke-linecap="round"/></svg>';
const PLUS_SVG = '<svg width="20" height="20" viewBox="0 0 24 24"><path d="M5 12h14M12 5v14" stroke="#fff6e4" stroke-width="4" stroke-linecap="round"/></svg>';
const fmtIn = v => Number.isInteger(+v) ? String(+v) : (+v).toFixed(2);
const drafts = {};
function budgetHtml(s) {
  const h = s.host, N = s.players.length, G = h.giftCount, auto = h.gifts == null, custom = h.mode === 'custom', golden = h.mode === 'golden', pick = Array.isArray(h.stocks), extra = G - N;
  const iv = (id, v) => drafts[id] != null ? drafts[id] : fmtIn(v);
  const note = G < N ? `<div class="note warn">Add ${pl(N - G, 'more gift')} or remove players</div>` : auto ? '<div class="note">One gift per player. It follows the guest list.</div>' : extra > 0 ? `<div class="note">${pl(extra, 'extra gift')} ${extra === 1 ? 'goes' : 'go'} back to the host if nobody opens ${extra === 1 ? 'it' : 'them'}.</div>` : '';
  const even = `<div class="pre">${(netCaps(s) ? [10, 25, 50] : [30, 60, 100]).map(v => `<button class="ch${h.setTotal === v ? ' on' : ''}" data-b="total" data-v="${v}">$${v}</button>`).join('')}<label class="money">$<input id="btot" type="text" inputmode="decimal" autocomplete="off" value="${esc(iv('btot', h.total))}"></label></div>
    ${golden && h.golden != null ? `<div class="each"><span>1 golden gift</span><b>${usd(h.golden)}</b></div><div class="each" style="border-top:0;margin-top:2px;padding-top:0"><span>The other ${G - 1}</span><b>${h.restMin === h.restMax ? usd(h.restMin) : usd(h.restMin) + ' to ' + usd(h.restMax)}</b></div><div class="note">One box is worth way more. Nobody knows which.</div>`
    : `<div class="each"><span>${h.min === h.max ? 'Each gift' : 'About'}</span><b>${G ? (h.min === h.max ? usd(h.min) : usd(h.each) + ' each') : '$0'}</b></div>`}`;
  const cust = `<div class="pre"><span class="pk">FILL ALL</span>${(netCaps(s) ? [1, 5, 10, 20] : [5, 10, 25, 50]).map(v => `<button class="ch" data-b="fillall" data-v="${v}">$${v}</button>`).join('')}</div>
    <div class="gl">${(h.amounts || []).slice(0, G).map((v, i) => `<div class="gr"><i>${i + 1}</i><label class="money">$<input id="bamt${i}" data-i="${i}" type="text" inputmode="decimal" autocomplete="off" value="${esc(iv('bamt' + i, v))}"></label></div>`).join('')}</div>
    <div class="each"><span>Total pot</span><b>${usd(h.total)}</b></div>`;
  const picked = pick ? h.stocks : [];
  const grid = pick ? `<div class="sg">${netCat(s).map(([t, c]) => `<button class="sc${picked.includes(t) ? ' on' : ''}" data-b="stock" data-t="${t}"><div class="mc" style="--c:${c}"><b>${t}</b></div>${t}</button>`).join('')}</div>
    <div class="note">${pl(picked.length, 'stock')} picked${h.repeats ? '. Some gifts will repeat.' : ''}</div>` : `<div class="note">Gifts are drawn from all ${netCat(s).length} stocks.</div>`;
  return `<h3>Gifts and budget</h3><div class="bl">NUMBER OF GIFTS</div>
    <div class="stepr"><button class="stp" data-b="gstep" data-d="-1"${G <= 3 ? ' disabled' : ''} aria-label="One gift less">${MIN_SVG}</button><div class="sv"><b>${G}</b><small>gifts</small></div><button class="stp" data-b="gstep" data-d="1"${G >= 12 ? ' disabled' : ''} aria-label="One gift more">${PLUS_SVG}</button><button class="ch${auto ? ' on' : ''}" data-b="gauto">Match players</button></div>${note}
    <div class="bl">BUDGET</div><div class="seg" style="grid-template-columns:1fr 1fr 1fr"><button class="${golden ? 'on' : ''}" data-b="mode" data-m="golden">Golden gift</button><button class="${!custom && !golden ? 'on' : ''}" data-b="mode" data-m="even">Split evenly</button><button class="${custom ? 'on' : ''}" data-b="mode" data-m="custom">Set each gift</button></div>${custom ? cust : even}
    <div class="bl">STOCKS</div><div class="seg"><button class="${pick ? '' : 'on'}" data-b="stocks" data-m="all">All stocks</button><button class="${pick ? 'on' : ''}" data-b="stocks" data-m="pick">Pick stocks</button></div>${grid}`;
}
let budgetKey = '';
function renderBudget(s) {
  const el = $('budget'); if (!el) return;
  if (!hasB(s) || s.phase !== 'lobby') { el.style.visibility = hasB(s) ? '' : 'hidden'; return; }
  el.style.visibility = '';
  const html = budgetHtml(s); if (html === budgetKey) return;
  const ae = document.activeElement, fid = ae && ae.tagName === 'INPUT' && el.contains(ae) ? ae.id : null, sel = fid ? [ae.selectionStart, ae.selectionEnd] : null;
  el.innerHTML = html; budgetKey = html;
  if (fid) { const i = document.getElementById(fid); if (i) { i.focus(); try { i.setSelectionRange(sel[0], sel[1]); } catch {} } }
}
$('budget').addEventListener('click', e => {
  const b = e.target.closest('[data-b]'); if (!b || b.disabled || !S || !hasB(S)) return;
  const h = S.host, a = b.dataset.b; let m = null;
  if (a === 'gstep') m = {gifts: Math.max(3, Math.min(12, h.giftCount + (+b.dataset.d)))};
  else if (a === 'gauto') m = {gifts: null};
  else if (a === 'mode') { if (h.mode !== b.dataset.m) m = {mode: b.dataset.m}; }
  else if (a === 'total') { m = {mode: h.mode === 'golden' ? 'golden' : 'even', total: +b.dataset.v}; delete drafts.btot; }
  else if (a === 'fillall') { m = {amounts: Array(Math.max(h.giftCount, 3)).fill(+b.dataset.v)}; for (const k in drafts) if (k.startsWith('bamt')) delete drafts[k]; }
  else if (a === 'stocks') { if (b.dataset.m === 'all') { if (Array.isArray(h.stocks)) m = {stocks: 'all'}; } else if (!Array.isArray(h.stocks)) m = {stocks: CAT.map(c => c[0])}; }
  else if (a === 'stock') { const cur = Array.isArray(h.stocks) ? h.stocks.slice() : CAT.map(c => c[0]), t = b.dataset.t, nx = cur.includes(t) ? cur.filter(x => x !== t) : cur.concat(t); if (!nx.length) { connMsg('Pick at least 1 stock', 2); return; } m = {stocks: nx}; }
  if (m) send({t: 'host', ...m});
});
$('budget').addEventListener('input', e => { if (e.target.id) drafts[e.target.id] = e.target.value; });
$('budget').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); e.stopPropagation(); e.target.blur(); } });
$('budget').addEventListener('change', e => {
  const id = e.target.id; if (!S || !hasB(S) || !id) return;
  const v = parseFloat(String(e.target.value).replace(/[^0-9.]/g, '')); delete drafts[id];
  if (!(v > 0)) { budgetKey = ''; renderBudget(S); return; }
  if (id === 'btot') send({t: 'host', mode: S.host.mode === 'golden' ? 'golden' : 'even', total: v});
  else { const a = S.host.amounts.slice(0, S.host.giftCount); a[+e.target.dataset.i] = v; send({t: 'host', amounts: a}); }
});

function hud(s) {
  const N = s.players.length, per = s.host ? s.host.perGift : 10, code = s.code || '', G = giftsOf(s), pot = potOf(s);
  const url = `${location.origin}/j/${code}`;
  if (qrFor !== url) { qrFor = url; drawQR($('qrbig'), url); drawQR($('qr'), url); }
  $('lcode').textContent = code; $('lurl').textContent = `${location.host}/j/${code}`;
  document.querySelector('#join .code').textContent = code; document.querySelector('#join .u').textContent = `${location.host}/j/${code}`;
  document.querySelector('#join .k').textContent = s.phase === 'end' ? 'CLAIM ON YOUR PHONE' : 'PHONE DROPPED? REJOIN';
  if (s.phase === 'lobby') {
    $('lcnt').textContent = N === 0 ? 'Scan the QR to join. Grab the whole family.' : N < 3 ? `${N} in the room. Need ${3 - N} more to start.` : `${N} in the room. Ready when you are.`;
    const be = N >= 3 ? budgetErr(s) : null;
    $('lpot').innerHTML = hasB(s) ? `<b>${pl(G, 'gift')}</b> for ${pl(N, 'player')}, <b>${usd(pot)}</b> pot, ${s.net && s.net.mainnet ? (s.net.tokens ? 'real USDC or your own stock' : 'real USDC') : 'testnet demo'}` : `<b>$${per}</b> per gift x ${N} player${N === 1 ? '' : 's'} = <b>$${per * N}</b> pot, ${s.net && s.net.mainnet ? (s.net.tokens ? 'real USDC or your own stock' : 'real USDC') : 'testnet demo'}`;
    $('bStart').disabled = N < 3 || !!be; $('bFill').disabled = N >= 8; $('bAdd').disabled = N >= 12;
    $('lhint').textContent = N < 3 ? 'Need at least 3 players to start' : be || 'Press Enter or tap Start when everyone is in';
  }
  renderBudget(s);
  if (s.phase !== 'lobby') {
    document.querySelector('#pot .big').textContent = usd(pot);
    document.querySelector('#pot .l').innerHTML = `${pl(G, 'gift')}, ${range(s)} in stock tokens${s.host && s.host.golden ? `, 1 golden` : ''}<span>${s.net && s.net.mainnet ? 'Real Coinbase tokenized stocks on Base. Not for US persons' : 'Testnet: mock stock tokens on Base Sepolia'}</span>`;
  }
  if (s.phase === 'play') {
    const ch = s.chooser;
    turnEl.classList.toggle('fs', !!s.finalSwap);
    turnEl.querySelector('.k').textContent = s.finalSwap ? 'FINAL SWAP' : `TURN ${s.round} OF ${s.total}`;
    turnEl.querySelector('.t').textContent = s.finalSwap ? `${nameOf(ch)}'s last word` : `${nameOf(ch)}'s pick`;
    const robbed = lastSteal && lastSteal.from === ch && s.events.some(e => e.id === lastSteal.id) && s.events.filter(e => e.type === 'steal' || e.type === 'unwrap').slice(-1)[0]?.id === lastSteal.id;
    const canSteal = s.gifts.some(g => g.open && g.owner !== ch && !g.locked && g.id !== s.noStealBack);
    turnEl.querySelector('.s').textContent = s.finalSwap ? 'Keep it or swap with anyone.' : robbed ? 'Got robbed. Unwrap or steal?' : canSteal ? 'Unwrap a gift or steal one.' : 'Unwrap a gift from the pile.';
  }
  if (s.phase === 'end') {
    const ch = s.host && s.host.chain, fp = $('fpot');
    if (fp) { const on = ch && typeof ch === 'object' && ch.escrow && s.host.fundTx && ch.status !== 'error'; const by = ch.fundedBy === 'host' && ch.hostAddr ? ch.hostAddr.slice(0, 6) + '...' + ch.hostAddr.slice(-4) : ch.fundedBy === 'sponsor' ? 'Stockjack (testnet sponsor)' : ''; const t = on ? (s.host.funded ? 'Pot funded ' : 'Pot funding ') + (by ? 'by ' + by + ' ' : '') + 'on ' + ch.name + ', tx ' + s.host.fundTx.slice(0, 6) + '...' + s.host.fundTx.slice(-4) : ''; if (fp.dataset.t !== t) { fp.dataset.t = t; fp.innerHTML = on && /^https:\/\/[^\s"'<>]+$/i.test(ch.fundUrl || '') ? `<a href="${esc(ch.fundUrl)}" target="_blank" rel="noopener" style="color:inherit">${esc(t)}</a>` : esc(t); fp.style.display = on ? '' : 'none'; } }
    const fl = $('fleft'), nl = s.leftover || 0, rt = s.host && s.host.returned;
    if (fl) { const t = nl ? `${nl === 1 ? '1 unopened gift goes' : nl + ' unopened gifts go'} back to the host${rt && rt.status === 'done' ? '. Returned on chain' : ''}` : ''; if (fl.dataset.t !== t) { fl.dataset.t = t; fl.textContent = t; fl.style.display = t ? '' : 'none'; } }
    const key = JSON.stringify(s.gifts.map(g => [g.owner, g.ticker]));
    if (key !== finKey) {
      finKey = key;
      const rows = (s.order && s.order.length ? s.order : s.players.map(p => p.id)).map(pid => {
        const p = s.players.find(x => x.id === pid); if (!p) return '';
        const g = s.gifts.find(x => x.owner === pid);
        return `<div class="it"><div class="mc" style="--c:${g ? esc(g.col) : '#999'}"><b>${g ? esc(g.ticker) : '?'}</b></div><span class="nm">${esc(p.name)}</span>${g ? `<span class="vl${g.golden ? ' gold' : ''}">${g.golden ? '★ ' : ''}${usd(gv(s, g))}</span>` : ''}<span class="tk">${g ? esc(g.ticker) : ''}</span><span class="mv">${g ? mv(g.ret) : ''}</span></div>`;
      }).join('');
      $('fawd').innerHTML = awardsHtml(s); $('fawd').style.display = s.awards ? '' : 'none';
      $('flst').innerHTML = rows; $('flst').style.gridTemplateColumns = N <= 4 ? '1fr' : N <= 8 ? '1fr 1fr' : '1fr 1fr 1fr'; $('fin').classList.toggle('wide', N > 8);
    }
  }
}

/* end-of-game awards: golden gift, best gift, most stolen, biggest thief */
const TROPHY = '<svg width="34" height="34" viewBox="0 0 24 24"><path d="M7 4h10v4a5 5 0 0 1-10 0z" fill="#fbf1d8" stroke="#3a1a45" stroke-width="1.6" stroke-linejoin="round"/><path d="M7 6H4.5a2.5 2.5 0 0 0 3 3M17 6h2.5a2.5 2.5 0 0 1-3 3M12 13v3.5M8.5 20h7l-1-3.5h-5z" fill="none" stroke="#fbf1d8" stroke-width="1.6" stroke-linejoin="round"/></svg>';
const FLAME = '<svg width="32" height="32" viewBox="0 0 24 24"><path d="M12 2.5c1 3.6 5.5 5.6 5.5 10.5a5.5 5.5 0 0 1-11 0c0-2.4 1.3-3.9 2.5-5 .1 1.8.8 3 2 3.6C11 8.6 11 5.4 12 2.5Z" fill="#ffd27a" stroke="#3a1a45" stroke-width="1.6" stroke-linejoin="round"/></svg>';
function awardsHtml(s) {
  const a = s.awards; if (!a) return '';
  const G = id => s.gifts.find(g => g.id === id), mc = g => g ? `<div class="mc" style="--c:${esc(g.col)}"><b>${esc(g.ticker)}</b></div>` : '';
  const out = [];
  if (a.golden) out.push(`<div class="aw g stk">${STAR_SVG.replace(/46/g, '34')}<div class="at"><small>GOLDEN GIFT WENT TO</small><b>${esc(nameOf(a.golden.pid))}</b><i>${esc(a.golden.ticker)} ${usd(a.golden.value)}</i></div>${mc(G(a.golden.gift))}</div>`);
  if (a.best) out.push(`<div class="aw stk">${TROPHY}<div class="at"><small>BEST GIFT</small><b>${esc(nameOf(a.best.pid))}</b><i>${esc(a.best.ticker)} ${usd(a.best.value)}</i></div>${mc(G(a.best.gift))}</div>`);
  if (a.mostStolen) out.push(`<div class="aw r stk">${FLAME}<div class="at"><small>MOST STOLEN</small><b>${esc(a.mostStolen.ticker)}</b><i>stolen ${a.mostStolen.steals === 1 ? 'once' : a.mostStolen.steals + ' times'}</i></div>${mc(G(a.mostStolen.gift))}</div>`);
  if (a.thief) out.push(`<div class="aw r stk">${HAND_SVG.replace(/46/g, '32')}<div class="at"><small>BIGGEST THIEF</small><b>${esc(nameOf(a.thief.pid))}</b><i>${pl(a.thief.steals, 'steal')}</i></div></div>`);
  return out.join('');
}

/* ---------------- per-frame ---------------- */
const vT = new THREE.Vector3();
function targetFor(b, idx, seatsArr) {
  if (S && S.phase === 'play' && b.id === S.chooser) return STAGE_A;
  if (S && S.phase === 'play' && hero && hero.pid === b.id && T < hero.until) return STAGE_B;
  if (S && S.phase === 'lobby' && idx >= 0) { // joiners alternate wings, inner seats first, so nobody crosses the rug when someone new arrives
    const N = seatsArr.length, nL = Math.ceil(N / 2), k = idx >> 1;
    return (idx % 2 ? seatsArr[nL + k] : seatsArr[nL - 1 - k]) || seatsArr[0];
  }
  return seatsArr[idx] || seatsArr[0] || {x: 0, z: 1, s: .95, ry: 0};
}
function update(dt) {
  T = getT();
  const live = [...beans.values()].filter(b => !b.dying);
  let orderIds = S ? (S.phase === 'lobby' ? S.players.map(p => p.id) : (S.order && S.order.length ? S.order : S.players.map(p => p.id))) : [];
  orderIds = orderIds.filter(id => beans.has(id) && !beans.get(id).dying);
  live.forEach(b => { if (!orderIds.includes(b.id)) orderIds.push(b.id); });
  const st = (S && S.phase === 'end' ? photoSeats : seats)(orderIds.length);
  const coinS = orderIds.length <= 8 ? .95 : orderIds.length <= 10 ? .85 : .78;
  // chooser spotlight + rings
  const hasCh = S && S.phase === 'play' && S.chooser && beans.has(S.chooser);
  cone.visible = ringA.visible = !!hasCh; cone.material.opacity = .045 + Math.sin(T * 2) * .008; ringA.rotation.z = T * .5;
  ringB.visible = !!(S && S.phase === 'play' && hero && T < hero.until);
  let bi = 0;
  beans.forEach(b => {
    const idx = orderIds.indexOf(b.id), t = targetFor(b, idx, st);
    if (!b.pos) { b.pos = new THREE.Vector3(t.x, 0, t.z); b.ry = t.ry; }
    const k = Math.min(1, dt * 3.2), dx = t.x - b.pos.x, dz = t.z - b.pos.z, dist = Math.hypot(dx, dz);
    b.pos.x += dx * k; b.pos.z += dz * k; b.ry += (t.ry - b.ry) * k;
    const age = T - b.born, pop = age < .5 ? 1 + Math.sin(age / .5 * Math.PI) * .25 - (1 - age / .5) : 1;
    const die = b.dying ? Math.max(0, 1 - (T - b.dying) / .35) : 1;
    b.sT = t.s; b.s += (b.sT - b.s) * k; const sc = Math.max(.001, b.s * Math.max(0, pop) * die);
    const shock = T < b.shockUntil, smug = T < b.smugUntil, isCh = S && S.phase === 'play' && b.id === S.chooser;
    let y = gy(b.pos.x, b.pos.z) + Math.abs(Math.sin(T * 9 + b.ph)) * .14 * Math.min(1, dist * 1.5);
    if (isCh && !shock) y += Math.abs(Math.sin(T * 3.2)) * .1;
    if (b.jumpT && T > b.jumpT - .9 && T < b.jumpT - .3) y += Math.sin((T - (b.jumpT - .9)) / .6 * Math.PI) * .55;
    b.pos.y = y; b.g.position.copy(b.pos); b.g.scale.setScalar(sc); b.g.rotation.set(0, b.ry, shock ? Math.sin(T * 9) * .06 : isCh ? Math.sin(T * 3.2) * .05 : Math.sin(T * 1.3 + b.ph) * .015);
    const sq = Math.sin(T * 2.4 + b.ph) * .025; b.body.scale.set(1 - sq * .6, 1.3 * (1 + sq), .92);
    const holds = [...coins.values()].some(c => c.owner === b.id);
    setFace(b, shock ? 'shock' : smug ? 'smug' : b.spec.f);
    setPose(b, shock ? 'shock' : holds ? (smug ? 'grab' : 'hold') : 'idle');
    b.hands.position.y = POSE[b.pose][1] + Math.sin(T * 2.4 + b.ph) * .03;
    if (b.dying && die <= 0) { disposeBean(b); return; }
    // contact shadow
    if (bi < 24) { dm.position.set(b.pos.x, gy(b.pos.x, b.pos.z) + .014, b.pos.z); dm.rotation.set(-Math.PI / 2, 0, 0); dm.scale.set(.8 * sc * 2.7, .8 * sc * 2.2, 1); dm.updateMatrix(); blobs.setMatrixAt(bi++, dm.matrix); }
  });
  blobs.count = bi; blobs.instanceMatrix.needsUpdate = true; dm.rotation.set(0, 0, 0); dm.scale.setScalar(1);
  // coins follow their owners
  coins.forEach(c => {
    const b = beans.get(c.owner); if (!b || !b.pos) return;
    headOf(b, vT); const g = c.g, hot = g.steals === 2 && !g.locked && S && S.phase === 'play'; setHot(c, hot);
    const atB = hero && hero.pid === b.id && T < hero.until;
    const want = coinS * (hot ? 1.3 : 1) * (atB ? 1.2 : 1);
    vT.y += (hot ? .35 : 0) + (atB ? .25 : 0);
    if (c.gold) c.gold.material.opacity = .45 + Math.sin(T * 3 + c.ph) * .15;
    if (c.fly) {
      const u0 = (T - c.fly.t0) / c.fly.dur;
      if (u0 < 0) { c.piv.position.copy(c.fly.from); c.piv.position.y += (T - (c.fly.t0 - .15)) / .15 * .2; }
      else if (u0 >= 1) c.fly = null;
      else {
        const u = u0 < .5 ? 2 * u0 * u0 : 1 - Math.pow(-2 * u0 + 2, 2) / 2, f = c.fly.from;
        c.piv.position.lerpVectors(f, vT, u); c.piv.position.y = THREE.MathUtils.lerp(f.y, vT.y, u) + Math.sin(Math.PI * u) * (ARCH + c.fly.rise);
        c.coin.rotation.y = (1 - u) * (1 - u) * 6.2832;
      }
      if (arc && arc.c === c) arc.end.copy(vT);
    }
    if (!c.fly) {
      c.piv.position.lerp(vT, Math.min(1, dt * 10)); c.piv.position.y = THREE.MathUtils.lerp(c.piv.position.y, vT.y + Math.sin(T * 1.8 + c.ph) * .05, Math.min(1, dt * 10));
      c.coin.rotation.y = Math.sin(T * 1.1 + c.ph) * .22;
      if (arc && arc.c === c) arc.end.copy(vT);
    }
    c.sc += (want - c.sc) * Math.min(1, dt * 6); c.piv.scale.setScalar(Math.max(.001, c.sc));
  });
  updatePile(); updateConf(dt); updateTrail();
  if (toastUntil && T > toastUntil) { toast.classList.remove('show'); toastUntil = 0; }
  if (connUntil && T > connUntil) connMsg('');
  if (S && S.phase === 'play') drawTimer(Math.max(0, Math.ceil((msLeft0 - (T - msAt) * 1000) / 1000)));
  if (demo) demo.tick(dt);
}

function render() {
  const [W, H] = getWH(), z = W <= 1200 ? .74 : 1;
  // name plates, coin tags, bubbles
  beans.forEach(b => {
    if (!b.pos) return; const p = b.p, isCh = S && S.phase === 'play' && b.id === S.chooser;
    const c = [...coins.values()].find(c => c.owner === b.id), g = c && c.g, atB = hero && hero.pid === b.id && T < hero.until && S && S.phase === 'play';
    let html, cls;
    if (isCh) { html = `<div class="np pick d">${esc(p.name.toUpperCase())} IS PICKING</div>`; }
    else if (atB && g && T < b.smugUntil) html = `<div class="np thief d">${esc(p.name.toUpperCase())} ${pipsH(g.steals)}</div>`;
    else if (g) html = `<div class="np${p.connected === false ? ' away' : ''}">${esc(p.name)}${S && S.phase === 'end' ? '' : ' ' + pipsH(g.steals)}</div>`;
    else html = `<div class="np${S && S.phase === 'play' ? ' dim' : ''}${p.connected === false ? ' away' : ''}">${esc(p.name)}${p.bot && S && S.phase === 'lobby' ? ' <span class="bt">BOT</span>' : ''}</div>`;
    b.plate.dy = 4 + (S && S.phase === 'end' && beans.size > 6 && (orderIdx(b.id) % 2) ? 30 : 0);
    setTag(b.plate, b.dying ? '' : html, tv.set(b.pos.x, 0, b.pos.z + .45 * b.s), 'below' + (T - b.born < .5 ? ' pop' : ''));
    // speech / emote bubble above head or coin
    let say = '';
    if (T < b.sayUntil) say = `<div class="bubble">${esc(b.sayKey)}</div>`;
    else if (b.emo && T < b.emo.until) say = `<div class="bubble emo ${esc(b.emo.cls)}">${esc(b.emo.txt)}</div>`;
    const top = c ? c.piv.position.y + .62 * c.sc + (c.revealUntil > T || c.hot ? .55 : .3) : b.pos.y + 1.9 * b.s;
    setTag(b.say, say, tv.set(b.pos.x - .05, top, b.pos.z), say.includes('emo') ? 'pop' : '');
  });
  coins.forEach(c => {
    const g = c.g; let html;
    if (c.revealUntil > T || c.hot) html = `<div class="col"><div class="hot d">${esc(g.ticker)}<span class="vl${g.golden ? ' gold' : ''}">${g.golden ? '★ ' : ''}${usd(gv(S, g))}</span>${mv(g.ret)}</div>${c.hot ? '<span class="left1">1 STEAL LEFT</span>' : g.locked ? `<span class="lk">${LOCK}LOCKED</span>` : ''}</div>`;
    else html = `<div class="col"><div class="pct ${g.ret >= 0 ? 'up' : 'dn'}"><i class="tri ${g.ret >= 0 ? 'up' : 'dn'}"></i>${Math.abs(g.ret)}%</div>${g.locked && S && S.phase === 'play' ? `<span class="lk">${LOCK}LOCKED</span>` : ''}</div>`;
    setTag(c.tag, c.sc > .2 ? html : '', tv.copy(c.piv.position).setY(c.piv.position.y + .52 * c.sc + .08));
  });
  // wrapped count
  const left = S && S.phase === 'play' ? S.gifts.filter(g => !g.open).length : 0;
  setTag(pileTag, left ? `<div class="pile d">${left} STILL WRAPPED</div>` : '', tv.set(0, 0, -.15));
  tags.forEach(t => {
    if (!t.on) return; const [x, y] = proj(tv2.copy(t.pos)); const hw = t.el.offsetWidth / 2 * z + 6;
    t.el.style.left = Math.max(hw, Math.min(W - hw, x)) + 'px'; t.el.style.top = (y + t.dy) + 'px';
  });
  // YOINK burst sits on the thread arc
  const yo = arc && T > arc.t0 && T < arc.until;
  yoink.classList.toggle('on', !!yo);
  if (yo) { tv3.set(-.15, 3.0, 2.1); // between the two stage spots, like the approved mock
    const [yx, yy] = proj(tv3); const c = T - arc.t0, ys = .86 * Math.min(1, W / 1440 + .12) * (c < .85 ? Math.min(1, c / .2) * .6 : c < 1.25 ? 1 + Math.sin((c - .85) / .4 * Math.PI) * .35 : 1 + Math.sin(T * 5) * .03); yoink.style.left = yx + 'px'; yoink.style.top = yy + 'px'; yoink.style.transform = `rotate(-10deg) scale(${ys})`; }
}
const pileTag = mkTag('below', '', 2);
const orderIdx = id => S ? (S.order && S.order.length ? S.order : S.players.map(p => p.id)).indexOf(id) : 0;
setMode(update, render);

/* ---------------- networking ---------------- */
let ws = null, retry = 0, demo = null;
function connect() {
  if (demo) return;
  const code = (new URLSearchParams(location.search).get('code') || sessionStorage.getItem('sj_code') || '').toUpperCase();
  const key = code ? tvKey(code) : '';
  const u = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?role=tv${code ? '&code=' + encodeURIComponent(code) : ''}${key ? '&key=' + encodeURIComponent(key) : ''}`;
  connMsg(retry ? 'Reconnecting to the room' : 'Connecting');
  try { ws = new WebSocket(u); } catch (e) { return later(); }
  ws.onopen = () => { retry = 0; fresh = true; connMsg(''); };
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.t === 'hello') { sessionStorage.setItem('sj_code', m.code); onHello(m); }
    else if (m.t === 'state') { onStateQ(m.s); if (window.SJFund) window.SJFund.onState(m.s); }
    else if (window.SJFund && window.SJFund.onMsg(m)) {}
    else if (m.t === 'error') connMsg(m.err, 2.5);
  };
  ws.onclose = () => { if (demo) return; later(); };
}
/* host secret per room code: without it this screen is a read-only viewer */
function tvKey(code) { try { return localStorage.getItem('sj_tvkey_' + code) || sessionStorage.getItem('sj_tvkey_' + code) || ''; } catch { return ''; } }
let isHostTv = false;
function onHello(m) {
  isHostTv = !!m.host;
  if (m.key) { try { localStorage.setItem('sj_tvkey_' + m.code, m.key); sessionStorage.setItem('sj_tvkey_' + m.code, m.key); } catch {} }
  body.classList.toggle('viewer', !m.host);
  if (!m.host && !$('vhint')) { const d = document.createElement('div'); d.id = 'vhint'; d.className = 'hint'; d.textContent = 'Watching. The host runs the game.'; $('hostc').appendChild(d); }
}
if (window.SJFund) window.SJFund.init({send: m => send(m), toast: t => connMsg(t, 3), isHost: () => isHostTv && !demo, kind: 'tv'});
function later() { connMsg('Reconnecting to the room'); setTimeout(connect, Math.min(8000, 500 * 2 ** retry++)); }
function send(m) { if (demo) return demo.handle(m); if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); }

/* ---------------- controls ---------------- */
$('bAdd').onclick = () => send({t: 'addBot'});
$('bFill').onclick = () => send({t: 'fillBots', n: 8});
$('bStart').onclick = () => send({t: 'start'});
$('bAgain').onclick = () => send({t: 'again'});
let fast = false; const spd = $('spd');
spd.onclick = () => { fast = !fast; spd.classList.toggle('fast', fast); spd.textContent = fast ? 'Bots: fast (demo)' : 'Bots: normal speed'; send({t: 'speed', ms: fast ? 700 : 2600}); };
addEventListener('keydown', e => {
  if (e.key !== 'Enter' || !S) return;
  if (S.phase === 'lobby' && S.players.length >= 3 && !budgetErr(S) && !(e.target && e.target.tagName === 'INPUT')) { e.preventDefault(); send({t: 'start'}); }
});

/* ---------------- local demo (no server): same rules, played by bots ---------------- */
const STOCKS = {NVDA: ['Nvidia', '#76b900', 38], AAPL: ['Apple', '#e3e6ee', 12], TSLA: ['Tesla', '#ff4a5c', -9], GOOGL: ['Alphabet', '#4f8dff', 31], AMZN: ['Amazon', '#ff9f1c', 7], META: ['Meta', '#2f7bff', 24],
  MSFT: ['Microsoft', '#00a4ef', 15], NFLX: ['Netflix', '#e50914', 41], COIN: ['Coinbase', '#1652f0', 52], AMD: ['AMD', '#ed1c24', -4], DIS: ['Disney', '#113ccf', 5], NKE: ['Nike', '#f5f5f5', -14]};
const FAMILY = ['NVDA', 'AAPL', 'TSLA', 'GOOGL', 'AMZN', 'META', 'MSFT', 'NFLX', 'DIS', 'NKE', 'COIN', 'AMD'];
const COLS = ['#7fd3ff', '#f59ac0', '#ffd166', '#a3e07a', '#c9a7ff', '#ffb37a', '#9ef0de', '#ff9aa2', '#b8c4ff', '#ffe08a', '#f7a8ff', '#8fe3a8'];
const WR = [['#c8323e', '#f2b632'], ['#2f8a4c', '#f0d9a8'], ['#6a3a9a', '#f2b632'], ['#e98aa6', '#f0d9a8'], ['#2c4fa8', '#e98aa6'], ['#f2b632', '#c8323e']];
const NAMES = ['Grandma Rosa', 'Uncle Ben', 'Kai', 'Priya', 'Dad', 'Zoe', 'Sam', 'Auntie Mei', 'Leo', 'Maya', 'Cousin Jo', 'Pops'];
function Demo(opts = {}) {
  const r = mulberry(opts.seed || 2); let clock = 0, next = .6, turnS = 2.5;
  const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  let R;
  const fresh = (players = []) => { R = {code: 'DEMO', phase: 'lobby', round: 0, players: [], gifts: [], order: [], chooser: null, noStealBack: null, deadline: 0, events: [], evId: 0, host: {name: 'Host', perGift: 10, funded: false, chain: 'base-sepolia'}, target: opts.n || 8}; players.forEach(p => add(p.name)); };
  const ev = e => { e.id = ++R.evId; R.events.push(e); if (R.events.length > 30) R.events.shift(); };
  const add = name => { if (R.players.length >= 12) return; const i = R.players.length, id = 'd' + (++R.evId); R.players.push({id, name, color: COLS[i % 12], bot: false, connected: true, hat: i % 8, us: false}); ev({type: 'join', pid: id}); };
  const view = () => ({code: R.code, phase: R.phase, round: R.round, total: R.players.length, chooser: R.chooser, msLeft: R.deadline ? Math.max(0, R.deadline - clock * 1000) : 0, turnMs: 30000, noStealBack: R.noStealBack, maxSteals: 3, host: R.host,
    players: R.players.map(p => ({...p})), order: R.order.slice(),
    gifts: R.gifts.map(g => g.open ? {id: g.id, open: true, ticker: g.ticker, name: STOCKS[g.ticker][0], col: STOCKS[g.ticker][1], ret: STOCKS[g.ticker][2], owner: g.owner, steals: g.steals, locked: g.locked, wrap: g.wrap} : {id: g.id, open: false, wrap: g.wrap}),
    events: R.events.slice(-8).map(e => ({...e}))});
  const emit = () => onStateQ(view());
  const setCh = pid => { R.chooser = pid; R.deadline = clock * 1000 + 30000; };
  const start = () => { if (R.players.length < 3 || R.phase !== 'lobby') return; const n = R.players.length; R.gifts = shuffle(FAMILY).slice(0, n).map((t, i) => ({id: i, ticker: t, wrap: WR[i % 6], owner: null, open: false, steals: 0, locked: false})); R.order = shuffle(R.players.map(p => p.id)); R.turnIdx = 0; R.round = 1; R.phase = 'play'; setCh(R.order[0]); ev({type: 'start'}); };
  const holding = pid => R.gifts.find(g => g.owner === pid);
  const stealable = pid => R.gifts.filter(g => g.open && g.owner && g.owner !== pid && !g.locked && g.id !== R.noStealBack);
  const advance = () => { R.noStealBack = null; for (let i = R.turnIdx + 1; i < R.order.length; i++) if (!holding(R.order[i])) { R.turnIdx = i; R.round = i + 1; setCh(R.order[i]); return; } R.phase = 'end'; R.chooser = null; R.deadline = 0; ev({type: 'end'}); };
  const botMove = () => {
    const pid = R.chooser, opts = stealable(pid).sort((a, b) => STOCKS[b.ticker][2] - STOCKS[a.ticker][2]), wrapped = R.gifts.filter(g => !g.open);
    // bots chase the most stolen gift so a demo shows steals and a lock (seed 2: 13 turns, 5 steals, 1 lock with 8 players)
    const hot = opts.slice().sort((a, b) => b.steals - a.steals)[0];
    let pick = null;
    if (opts.length && (wrapped.length === 0 || (hot && hot.steals > 0 && r() < .5) || r() < .3)) pick = hot && hot.steals > 0 && r() < .85 ? hot : opts[0];
    if (pick) { const victim = pick.owner; pick.owner = pid; pick.steals++; if (pick.steals >= 3) pick.locked = true; ev({type: 'steal', pid, from: victim, gift: pick.id, ticker: pick.ticker, locked: pick.locked}); R.noStealBack = pick.id; setCh(victim); }
    else { const g = wrapped[Math.floor(r() * wrapped.length)]; g.open = true; g.owner = pid; ev({type: 'unwrap', pid, gift: g.id, ticker: g.ticker}); advance(); }
    // the room reacts
    R.players.forEach(p => { if (p.id !== pid && r() < .12) ev({type: 'emote', pid: p.id, e: ['lol', 'boo', 'gasp', 'love'][Math.floor(r() * 4)]}); });
  };
  fresh(); emit();
  return {
    tick(dt) {
      clock += dt; if (clock < next) return;
      if (R.phase === 'lobby') { if (R.players.length < R.target) { add(NAMES[R.players.length]); next = clock + .5; } else { start(); next = clock + turnS + .6; } emit(); }
      else if (R.phase === 'play') { botMove(); next = clock + turnS; emit(); }
      else if (opts.loop && clock > next + 6) { fresh(R.players); next = clock + 1.5; emit(); }
    },
    handle(m) {
      if (m.t === 'addBot') add(NAMES[R.players.length] || 'Bot');
      else if (m.t === 'fillBots') while (R.players.length < (m.n || 8)) add(NAMES[R.players.length]);
      else if (m.t === 'start') { start(); next = clock + turnS; }
      else if (m.t === 'kick' && R.phase === 'lobby') R.players = R.players.filter(p => p.id !== m.pid);
      else if (m.t === 'speed') turnS = (+m.ms || 2600) <= 1000 ? 1.2 : 2.5;
      else if (m.t === 'again') { fresh(R.players); next = clock + 1; }
      emit();
    },
    get room() { return R; }
  };
}
function startDemo(opts) {
  if (ws) { const w = ws; ws = null; w.onclose = null; try { w.close(); } catch {} }
  connMsg('');
  // clear the stage so the demo starts from an empty room
  beans.forEach(b => disposeBean(b)); coins.forEach(disposeCoin); syncPile([]); hero = null; arc = null; lastSteal = null; finKey = '';
  fresh = false; lastEv = 0; S = null;
  demo = Demo(opts || {}); X.demoRoom = () => demo && demo.room; return true;
}

X.send = send; X.demo = startDemo; X.onState = onState;
X.P = (x, y, z) => proj(new THREE.Vector3(x, y, z)).map(Math.round);
X.live = {beans, coins, seats, get T() { return T; }};
X.stop = () => { if (ws) { ws.onclose = null; ws.close(); } };
if (Q.has('demo')) startDemo({n: +Q.get('n') || 8, loop: Q.has('loop')}); else connect();
}
