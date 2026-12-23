import * as THREE from 'three';
import { OrbitControls } from 'orbit';
import { SparkRenderer, SplatMesh } from 'spark';
import { COG } from './cog.js';

const $ = id => document.getElementById(id), BLUE = '#1238ff', params = new URLSearchParams(location.search);
const sites = await fetch('scenes/index.json', { cache: 'no-cache' }).then(r => r.json());
// the open site: scene description, camera, photos, surface grid, plot size in metres, camera centres. open() swaps them all at once
let site, base, S, K, P, N, G, Z, WX, WY, mid, centre, thumb, pics, packs, cog = null, mapErr = '';
let point = null, sel = -1, seen = [], measuring = false, meas = [], looking = false;

// binary files, or the same bytes as base64 text parts on hosts that only serve text and pictures to a page
const unb64 = t => Uint8Array.from(atob(t), c => c.charCodeAt(0));
async function bytes(base, f, tick = () => { }, signal) {
  const parts = []; let got = 0; const get = async u => { const r = await fetch(base + u, { signal }); if (!r.ok) throw new Error(`${u}: ${r.status}`); return r; };
  if (f.parts) for (const u of f.parts) { const b = unb64((await (await get(u)).json())[0]); parts.push(b); tick(got += b.length); }
  else { const rd = (await get(f.file)).body.getReader(); for (; ;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); tick(got += value.length); } }
  return new Blob(parts);
}

/* ---------- surface: a height grid used for picking and for hidden-point tests ---------- */
function height(x, y) {
  const u = (x - G.x0) / G.step - .5, v = (y - G.y0) / G.step - .5, i = Math.floor(u), j = Math.floor(v);
  if (i < 0 || j < 0 || i + 1 >= G.w || j + 1 >= G.h) return NaN;
  const k = j * G.w + i, a = Z[k], b = Z[k + 1], c = Z[k + G.w], d = Z[k + G.w + 1];
  if (a === -32768 || b === -32768 || c === -32768 || d === -32768) return NaN;
  const p = u - i, q = v - j; return ((a * (1 - p) + b * p) * (1 - q) + (c * (1 - p) + d * p) * q) / 1000;
}
function hit(o, d, far = 1e3) { // first crossing of the ray with the surface
  let t0 = 0, t1 = far;
  for (const [a, lo, hi] of [[0, 0, WX], [1, 0, WY], [2, G.zmin - .02, G.zmax + .02]]) {
    if (Math.abs(d[a]) < 1e-9) { if (o[a] < lo || o[a] > hi) return null; continue; }
    const p = (lo - o[a]) / d[a], q = (hi - o[a]) / d[a]; t0 = Math.max(t0, Math.min(p, q)); t1 = Math.min(t1, Math.max(p, q));
  }
  const f = t => o[2] + d[2] * t - height(o[0] + d[0] * t, o[1] + d[1] * t);
  let last = null, dt = .006;
  for (let t = t0; t <= t1; t += dt) {
    const e = f(t);
    if (e <= 0) {
      if (last === null) { last = null; continue; } // entered from below or from a hole
      let a = t - dt, b = t; for (let i = 0; i < 12; i++) { const m = (a + b) / 2; f(m) > 0 ? a = m : b = m; }
      return { t: b, p: [0, 1, 2].map(i => o[i] + d[i] * b) };
    }
    last = Number.isNaN(e) ? last : e;
  }
  return null;
}

/* ---------- photo geometry: COLMAP's OPENCV camera, world -> camera is R x + t ---------- */
const centreOf = p => [0, 1, 2].map(j => -(p.R[j] * p.t[0] + p.R[3 + j] * p.t[1] + p.R[6 + j] * p.t[2]));
function distort(x, y) {
  const r = x * x + y * y, g = 1 + K.k1 * r + K.k2 * r * r;
  return [x * g + 2 * K.p1 * x * y + K.p2 * (r + 2 * x * x), y * g + K.p1 * (r + 2 * y * y) + 2 * K.p2 * x * y];
}
function project(i, X) { // -> u, v in 0..1 of the photo, depth
  const { R, t } = P[i], c = [0, 3, 6].map((k, j) => R[k] * X[0] + R[k + 1] * X[1] + R[k + 2] * X[2] + t[j]);
  if (c[2] < .05) return null; const x = c[0] / c[2], y = c[1] / c[2];
  if (Math.abs(x) > .9 * K.w / K.fx || Math.abs(y) > .9 * K.h / K.fy) return null;
  const d = distort(x, y); return [(K.fx * d[0] + K.cx) / K.w, (K.fy * d[1] + K.cy) / K.h, c[2]];
}
function ray(i, u, v) {
  const X = (u * K.w - K.cx) / K.fx, Y = (v * K.h - K.cy) / K.fy; let x = X, y = Y;
  for (let n = 0; n < 12; n++) { const d = distort(x, y); x += X - d[0]; y += Y - d[1]; }
  const R = P[i].R, d = [0, 1, 2].map(j => R[j] * x + R[3 + j] * y + R[6 + j]), l = Math.hypot(...d); return d.map(a => a / l);
}
function whoSaw(X) {
  const out = [];
  for (let i = 0; i < N; i++) {
    const q = project(i, X); if (!q || q[0] < .01 || q[0] > .99 || q[1] < .01 || q[1] > .99) continue;
    const c = centre[i], v = X.map((a, k) => a - c[k]), l = Math.hypot(...v), h = hit(c, v.map(a => a / l), l - .03);
    if (h) continue; // something stands in front
    const off = Math.hypot((q[0] - .5) * 1.5, q[1] - .5);
    out.push({ i, u: q[0], v: q[1], dist: l, score: (1 - .9 * off) * Math.min(2, 1 / l) });
  }
  return out.sort((a, b) => b.score - a.score);
}

/* ---------- pan and zoom canvas shared by the map and the photo ---------- */
class Sheet {
  constructor(canvas, paint, tap, over) {
    Object.assign(this, { c: canvas, g: canvas.getContext('2d'), paint, tap, x: 0, y: 0, s: 1, w: 1, h: 1, min: .01, max: 100 });
    const ptr = new Map(); let moved = 0, d0 = 0;
    canvas.addEventListener('pointerdown', e => { canvas.setPointerCapture(e.pointerId); ptr.set(e.pointerId, [e.offsetX, e.offsetY]); if (ptr.size === 1) moved = 0; d0 = 0; });
    canvas.addEventListener('pointermove', e => {
      const p = ptr.get(e.pointerId); if (!p) return e.pointerType === 'mouse' && over((e.offsetX - this.x) / this.s, (e.offsetY - this.y) / this.s); const q = [e.offsetX, e.offsetY];
      moved += Math.hypot(q[0] - p[0], q[1] - p[1]); ptr.set(e.pointerId, q);
      if (ptr.size === 1) { if (moved > 5) { this.x += q[0] - p[0]; this.y += q[1] - p[1]; } }
      else { const [a, b] = [...ptr.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]); if (d0) this.zoom(d / d0, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2); d0 = d; moved = 99; }
      this.draw();
    });
    const up = e => { if (ptr.delete(e.pointerId) && e.type === 'pointerup' && moved <= 5 && !ptr.size) this.tap((e.offsetX - this.x) / this.s, (e.offsetY - this.y) / this.s); d0 = 0; };
    canvas.addEventListener('pointerleave', () => hover(null)); canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('wheel', e => { e.preventDefault(); this.zoom(Math.exp(-e.deltaY * (e.deltaMode ? .05 : .0016)), e.offsetX, e.offsetY); }, { passive: false });
    canvas.addEventListener('keydown', e => {
      const k = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }[e.key];
      if (k) { this.x += k[0]; this.y += k[1]; this.draw(); } else if ('+=-'.includes(e.key)) this.zoom(e.key === '-' ? .8 : 1.25, this.vw / 2, this.vh / 2); else return; e.preventDefault();
    });
    this.ro = new ResizeObserver(() => { const a = this.vw, b = this.vh; this.size(); if (a > 1) { this.x += (this.vw - a) / 2; this.y += (this.vh - b) / 2; } else this.fit(); this.draw(); }); this.ro.observe(canvas);
    this.size();
  }
  size() { const r = this.c.getBoundingClientRect(), d = Math.min(2, devicePixelRatio); this.vw = r.width; this.vh = r.height; this.c.width = r.width * d; this.c.height = r.height * d; this.d = d; }
  zoom(f, x, y) { const s = Math.min(this.max, Math.max(this.min, this.s * f)); this.x = x - (x - this.x) * s / this.s; this.y = y - (y - this.y) * s / this.s; this.s = s; this.draw(); }
  fit() { this.s = Math.min(this.vw / this.w, this.vh / this.h) * .97; this.x = (this.vw - this.w * this.s) / 2; this.y = (this.vh - this.h * this.s) / 2; this.draw(); }
  centre(x, y, s = this.s) { this.s = s; this.x = this.vw / 2 - x * s; this.y = this.vh / 2 - y * s; this.draw(); }
  inside(x, y, m = 40) { const a = x * this.s + this.x, b = y * this.s + this.y; return a > m && b > m && a < this.vw - m && b < this.vh - m; }
  draw() { if (this.q) return; this.q = requestAnimationFrame(() => { this.q = 0; const g = this.g; g.setTransform(this.d, 0, 0, this.d, 0, 0); g.clearRect(0, 0, this.vw, this.vh); this.paint(g, this); }); }
}
function mark(g, x, y) {
  g.lineCap = 'round';
  for (const [w, c] of [[5, '#fff'], [2.5, BLUE]]) {
    g.lineWidth = w; g.strokeStyle = c; g.beginPath(); g.arc(x, y, 10, 0, 7);
    for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { g.moveTo(x + a * 10, y + b * 10); g.lineTo(x + a * 19, y + b * 19); } g.stroke();
  }
  g.fillStyle = BLUE; g.beginPath(); g.arc(x, y, 2.2, 0, 7); g.fill();
}
function ring(g, x, y) { for (const [w, c] of [[4.5, '#fff'], [2, BLUE]]) { g.lineWidth = w; g.strokeStyle = c; g.beginPath(); g.arc(x, y, 7, 0, 7); g.stroke(); } }
function path(g, pts, dash = []) { for (const [w, c] of [[4.5, '#fff'], [2, BLUE]]) { g.lineWidth = w; g.strokeStyle = c; g.setLineDash(dash); g.beginPath(); pts.forEach((p, i) => i ? g.lineTo(...p) : g.moveTo(...p)); g.stroke(); } g.setLineDash([]); }

/* ---------- map: the COG, streamed tile by tile ---------- */
const toMap = X => [X[0] * 1000, (WY - X[1]) * 1000]; // one unit is one millimetre
const map = new Sheet($('map'), (g, m) => {
  if (!S) return;
  if (thumb.naturalWidth) g.drawImage(thumb, m.x, m.y, m.w * m.s, m.h * m.s); // the plot from above, until the real map covers it
  if (cog) tiles(g, m);
  const at = X => { const q = toMap(X); return [q[0] * m.s + m.x, q[1] * m.s + m.y]; };
  if (sel >= 0 && P[sel].foot) path(g, P[sel].foot.map(at));
  if (meas.length === 2) path(g, meas.map(at));
  for (const X of measuring ? meas : point ? [point] : []) mark(g, ...at(X));
  if (ghost && ghost.from !== 'map') ring(g, ...at(ghost.X));
  { // scale bar
    const mm = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000].findLast(a => a * m.s < 120) || 1, w = mm * m.s, x = m.vw - 14 - w, y = m.vh - (m.vw < 480 ? 74 : 18), t = mm < 10 ? mm + ' mm' : mm < 1000 ? mm / 10 + ' cm' : mm / 1000 + ' m';
    g.fillStyle = '#fffd'; g.fillRect(x - 8, y - 20, w + 16, 32); g.fillStyle = '#0c1a1d'; g.fillRect(x, y + 3, w, 2); g.fillRect(x, y - 2, 2, 7); g.fillRect(x + w - 2, y - 2, 2, 7);
    g.font = '500 12px "Instrument Sans",sans-serif'; g.textAlign = 'center'; g.fillText(t, x + w / 2, y - 5);
  }
  if (mapErr) { g.fillStyle = '#fffd'; g.fillRect(0, m.vh / 2 - 18, m.vw, 36); g.fillStyle = '#0c1a1d'; g.font = '15px "Instrument Sans",sans-serif'; g.textAlign = 'center'; g.fillText(mapErr, m.vw / 2, m.vh / 2 + 5); }
}, (x, y) => {
  const X = onMap(x, y); X ? choose(X, 'map') : say('There is no model surface at that spot.');
}, (x, y) => hover(onMap(x, y), 'map'));
function onMap(x, y) { const X = [x / 1000, WY - y / 1000], z = S ? height(...X) : NaN; return Number.isNaN(z) ? null : [...X, z]; }
function tiles(g, m) {
  const px = m.w / cog.w * m.s; g.imageSmoothingEnabled = px < 3; // screen pixels per orthomosaic pixel
  const want = cog.level(px * m.d);
  for (let k = cog.levels.length - 1; k >= want; k--) { // coarse first, sharp on top
    const L = cog.levels[k], f = m.w / L.w * m.s, across = Math.ceil(L.w / L.tw);
    if (k !== want && k !== cog.levels.length - 1 && k > want + 2) continue;
    const x0 = Math.max(0, Math.floor(-m.x / f / L.tw)), x1 = Math.min(across - 1, Math.floor((m.vw - m.x) / f / L.tw));
    const y0 = Math.max(0, Math.floor(-m.y / f / L.th)), y1 = Math.min(Math.ceil(L.h / L.th) - 1, Math.floor((m.vh - m.y) / f / L.th));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const im = k === want || k === cog.levels.length - 1 ? cog.tile(k, y * across + x, () => map.draw()) : cog.cache.get(k + ':' + (y * across + x))?.img;
      if (!im) continue; const w = Math.min(L.tw, L.w - x * L.tw), h = Math.min(L.th, L.h - y * L.th);
      g.drawImage(im, 0, 0, w, h, m.x + x * L.tw * f, m.y + y * L.th * f, w * f + .5, h * f + .5);
    }
  }
}

/* ---------- photo pane ---------- */
const origURL = n => S.photoBase + encodeURIComponent(P[n].file);
// previews are single files, or packed in runs of neighbouring photos where a host prefers fewer files
async function photoURL(i) {
  if (!S.packed) return `${base}photos/${P[i].id}.avif`;
  const k = Math.floor(i / S.packed); if (!packs.has(k)) packs.set(k, fetch(`${base}photos/${k}.json`).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); }));
  return 'data:image/avif;base64,' + (await packs.get(k))[i % S.packed];
}
function pic(i, then) {
  let e = pics.get(i);
  if (!e) { e = { im: new Image(), ok: false, wait: [] }; pics.set(i, e); e.im.onload = () => { e.ok = true; e.wait.splice(0).forEach(f => f(e)); }; e.im.onerror = () => { e.bad = true; e.wait.splice(0).forEach(f => f(e)); }; photoURL(i).then(u => { e.im.src = u; }, () => e.im.onerror()); }
  if (then) e.ok ? then(e) : e.wait.push(then);
  if (pics.size > 160) { const k = pics.keys().next().value; if (k !== sel) pics.delete(k); }
  return e;
}
const photo = new Sheet($('ph'), (g, m) => {
  if (sel < 0) return; const e = pics.get(sel), im = e?.full || (e?.ok && e.im);
  g.imageSmoothingQuality = 'high';
  if (im) g.drawImage(im, m.x, m.y, m.w * m.s, m.h * m.s);
  else { g.fillStyle = '#e8edee'; g.fillRect(m.x, m.y, m.w * m.s, m.h * m.s); g.fillStyle = '#53656a'; g.textAlign = 'center'; g.fillText(e?.bad ? 'This photo could not be loaded' : 'Loading photo', m.vw / 2, m.vh / 2); }
  for (const X of measuring ? meas : point ? [point] : []) { const q = project(sel, X); if (q && q[0] > 0 && q[0] < 1 && q[1] > 0 && q[1] < 1) mark(g, m.x + q[0] * m.w * m.s, m.y + q[1] * m.h * m.s); }
  if (ghost && ghost.from !== 'photo') { const q = project(sel, ghost.X); if (q && q[0] > 0 && q[0] < 1 && q[1] > 0 && q[1] < 1) ring(g, m.x + q[0] * m.w * m.s, m.y + q[1] * m.h * m.s); }
}, (x, y) => {
  const X = onPhoto(x, y); if (X) choose(X, 'photo'); else if (X === null) say('That part of the photo falls outside the model.');
}, (x, y) => hover(onPhoto(x, y), 'photo'));
function onPhoto(x, y) { const u = x / photo.w, v = y / photo.h; return sel < 0 || u < 0 || v < 0 || u > 1 || v > 1 ? undefined : hit(centre[sel], ray(sel, u, v))?.p || null; }
photo.w = 1000; photo.min = .1; photo.max = 14;
function pick(i, keepView) {
  sel = i; const p = P[i], s = seen.find(q => q.i === i);
  P[i].foot ||= (() => { const c = centre[i], m = hit(c, ray(i, .5, .5)), z = m ? m.p[2] : G.zmid; return [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]].map(([u, v]) => { const d = ray(i, u, v), t = (z - c[2]) / d[2]; return c.map((a, k) => a + d[k] * t); }); })();
  document.body.classList.remove('nophoto'); $('ph-t').textContent = p.file.replace(/\.jpe?g$/i, '') + (p.time ? ', ' + p.time : '') + (s ? `, ${s.dist.toFixed(2)} m away` : '');
  $('orig-a').href = origURL(i); $('orig').textContent = 'Load original'; $('orig').disabled = false;
  pic(i, () => { if (sel === i) { photo.draw(); if (looking) through(i); } });
  if (!keepView) { if (s && photo.s > photo.vw / photo.w * 1.3) photo.centre(s.u * photo.w, s.v * photo.h); else photo.fit(); }
  for (const b of $('strip').children) b.setAttribute?.('aria-selected', b.dataset.i == i);
  photo.draw(); map.draw(); rays(); if (looking) through(i);
}
function strip() {
  const el = $('strip'); el.textContent = ''; if (sel < 0) { $('ph-t').textContent = 'Source photos'; photo.draw(); }
  if (!seen.length) { const p = document.createElement('p'); p.textContent = 'No photo has a clear view of this spot.'; el.append(p); return; }
  for (const s of seen.slice(0, 40)) {
    const b = document.createElement('button'), c = document.createElement('canvas'); b.dataset.i = s.i; b.setAttribute('role', 'option'); b.title = b.ariaLabel = `${P[s.i].file}, ${s.dist.toFixed(2)} m away`; c.width = 200; c.height = 148;
    b.append(c); b.onclick = () => pick(s.i); el.append(b);
    b.load = () => pic(s.i, e => { if (!e.ok) return; const w = 330, h = w * .74, W = e.im.width, H = e.im.height, x = Math.max(0, Math.min(W - w, s.u * W - w / 2)), y = Math.max(0, Math.min(H - h, s.v * H - h / 2)), g = c.getContext('2d'); g.drawImage(e.im, x, y, w, h, 0, 0, 200, 148); const mx = (s.u * W - x) / w * 200, my = (s.v * H - y) / h * 148; g.lineWidth = 6; g.strokeStyle = '#fff'; g.beginPath(); g.arc(mx, my, 11, 0, 7); g.stroke(); g.lineWidth = 3; g.strokeStyle = BLUE; g.stroke(); });
    stripIO.observe(b);
  }
  el.scrollLeft = 0;
}
const stripIO = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { stripIO.unobserve(e.target); e.target.load(); } }), { root: $('strip'), rootMargin: '0px 200px' });

/* ---------- 3D ---------- */
const gl = $('gl'), renderer = (() => {
  try { return new THREE.WebGLRenderer({ canvas: gl, antialias: false, preserveDrawingBuffer: params.has('shot') }); }
  catch (e) { $('load-t').textContent = 'This browser cannot show 3D. Turn on graphics acceleration and reload.'; $('load-p').hidden = true; throw e; }
})(), scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(42, 1, .02, 200);
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5)); scene.background = new THREE.Color('#fff'); camera.up.set(0, 0, 1);
let dirty = true; const wake = () => { dirty = true; };
const spark = new SparkRenderer({ renderer, onDirty: wake }); scene.add(spark);
const orbit = new OrbitControls(camera, gl); orbit.enableDamping = true; orbit.dampingFactor = .12; orbit.maxPolarAngle = 1.5; orbit.minDistance = .12; orbit.maxDistance = 40; orbit.zoomToCursor = true; orbit.addEventListener('change', wake);
const over = new THREE.Group(); scene.add(over);
const lineMat = (c, o) => new THREE.LineBasicMaterial({ color: c, transparent: true, opacity: o, depthTest: false });
const allCams = new THREE.LineSegments(new THREE.BufferGeometry(), lineMat('#0c1a1d', .4)), rayL = new THREE.LineSegments(new THREE.BufferGeometry(), lineMat(BLUE, .3)), selL = new THREE.LineSegments(new THREE.BufferGeometry(), lineMat(BLUE, 1)), measL = new THREE.LineSegments(new THREE.BufferGeometry(), lineMat(BLUE, 1));
for (const l of [allCams, rayL, selL, measL]) { l.frustumCulled = false; l.renderOrder = 10; over.add(l); } allCams.visible = false;
const dot = document.createElement('canvas'); dot.width = dot.height = 96; { const g = dot.getContext('2d'); g.scale(2, 2); mark(g, 24, 24); }
const dotT = new THREE.CanvasTexture(dot); dotT.colorSpace = THREE.SRGBColorSpace;
const pins = [0, 1].map(() => { const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotT, depthTest: false, sizeAttenuation: false })); s.renderOrder = 20; s.visible = false; over.add(s); return s; });
const ringC = document.createElement('canvas'); ringC.width = ringC.height = 48; { const g = ringC.getContext('2d'); g.scale(2, 2); ring(g, 12, 12); }
const ghostS = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(ringC), depthTest: false, sizeAttenuation: false })); ghostS.material.map.colorSpace = THREE.SRGBColorSpace; ghostS.renderOrder = 19; ghostS.visible = false; over.add(ghostS);
/* the mouse is linked too: a ring in the other two views follows it */
let ghost = null;
function hover(X, from) {
  if (!X && !ghost) return; ghost = X ? { X, from } : null;
  ghostS.visible = !!X && from !== 'model'; if (X) ghostS.position.set(...X); wake(); map.draw(); photo.draw();
}
/* while the splat downloads: the plot from above, draped over the height grid */
function relief() {
  const nx = Math.ceil(WX / .06), ny = Math.ceil(WY / .06), g = new THREE.PlaneGeometry(WX, WY, nx, ny), q = g.attributes.position;
  for (let k = 0; k < q.count; k++) { const x = q.getX(k) + WX / 2, y = q.getY(k) + WY / 2; q.setXYZ(k, x, y, height(x, y)); }
  const ix = [...g.index.array], tri = []; for (let k = 0; k < ix.length; k += 3) if (!ix.slice(k, k + 3).some(i => Number.isNaN(q.getZ(i)))) tri.push(ix[k], ix[k + 1], ix[k + 2]); g.setIndex(tri); // no reef, no surface
  for (let k = 0; k < q.count; k++) if (Number.isNaN(q.getZ(k))) q.setZ(k, G.zmid);
  const t = new THREE.Texture(thumb); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; t.needsUpdate = true; return new THREE.Mesh(g, new THREE.MeshBasicMaterial({ map: t, side: THREE.DoubleSide }));
}
function pyramid(i, r = .06) {
  const c = centre[i], q = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => { const d = ray(i, u, v); return c.map((a, k) => a + d[k] * r); });
  return [0, 1, 2, 3].flatMap(k => [...c, ...q[k], ...q[k], ...q[(k + 1) % 4]]);
}
const setL = (l, a) => { l.geometry.dispose(); l.geometry = new THREE.BufferGeometry(); l.geometry.setAttribute('position', new THREE.Float32BufferAttribute(a, 3)); wake(); };
function rays() {
  const a = []; if (point && !looking) for (const s of seen.slice(0, 40)) a.push(...centre[s.i], ...point, ...pyramid(s.i, .04)); setL(rayL, a);
  setL(selL, sel >= 0 && !looking ? [...pyramid(sel, .1), ...(point && seen.some(s => s.i === sel) ? [...centre[sel], ...point] : [])] : []);
}
function pinsAt() { const L = measuring ? meas : point ? [point] : []; pins.forEach((s, k) => { s.visible = !!L[k]; if (L[k]) s.position.set(...L[k]); }); setL(measL, meas.length === 2 && measuring ? meas.flat() : []); }
let fly = null;
function goTo(pos, tgt, ms = 700) { if (matchMedia('(prefers-reduced-motion:reduce)').matches || params.has('shot')) ms = 1; fly = { t: performance.now(), ms, p0: camera.position.clone(), q0: orbit.target.clone(), p1: new THREE.Vector3(...pos), q1: new THREE.Vector3(...tgt) }; wake(); }
function frameAll(dir) { // back off along dir until the whole plot is in view, centred
  const l = Math.hypot(...dir), v = dir.map(a => a / l), c = camera.clone(), q = new THREE.Vector3(); let t = [...mid], r = WX + WY;
  c.fov = 42; c.updateProjectionMatrix();
  for (let n = 0; n < 40; n++) {
    c.position.set(...t.map((a, k) => a + v[k] * r)); c.lookAt(...t); c.updateMatrixWorld();
    let x0 = 9, x1 = -9, y0 = 9, y1 = -9, bad = false;
    for (const [x, y] of [[0, 0], [WX, 0], [WX, WY], [0, WY]]) { q.set(x, y, G.zmid).applyMatrix4(c.matrixWorldInverse); if (q.z > -.1) { bad = true; break; } q.applyMatrix4(c.projectionMatrix); x0 = Math.min(x0, q.x); x1 = Math.max(x1, q.x); y0 = Math.min(y0, q.y); y1 = Math.max(y1, q.y); }
    if (bad) { r *= 1.5; continue; }
    q.set((x0 + x1) * .3, (y0 + y1) * .3, .5).unproject(c).sub(c.position); const k = (G.zmid - c.position.z) / q.z; // slide the target under the plot's screen centre
    t = [c.position.x + q.x * k, c.position.y + q.y * k, G.zmid]; r *= Math.max((x1 - x0) / 1.86, (y1 - y0) / 1.6) ** .7; // damped, so slide and zoom settle together
  }
  goTo(t.map((a, k) => a + v[k] * r), t);
}
const viewTop = () => frameAll([0, -.001, 1]), viewSide = () => frameAll(camera.aspect < 1.5 ? [-.62, -.62, .62] : [-.12, -.72, .55]);
function toPoint() { if (!point) return; const d = camera.position.clone().sub(orbit.target).normalize(); d.z = Math.max(d.z, 1); d.normalize().multiplyScalar(1.25); goTo([point[0] + d.x, point[1] + d.y, point[2] + d.z], point); }

// a click is a press without a drag
const under = e => { const r = gl.getBoundingClientRect(), c = new THREE.Raycaster(); c.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, 1 - (e.clientY - r.top) / r.height * 2), camera); return hit(c.ray.origin.toArray(), c.ray.direction.toArray())?.p; };
let hov = 0; gl.addEventListener('pointermove', e => { if (e.buttons || e.pointerType !== 'mouse' || !S || hov) return; hov = requestAnimationFrame(() => { hov = 0; hover(under(e), 'model'); }); }); gl.addEventListener('pointerleave', () => hover(null));
let down = null; gl.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY, e.pointerId]; fly = null; });
gl.addEventListener('pointerup', e => {
  if (!S || !down || down[2] !== e.pointerId || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5) return;
  const r = gl.getBoundingClientRect(), n = new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, 1 - (e.clientY - r.top) / r.height * 2);
  if (!looking) { // camera glyphs first
    let best = 12, bi = -1; const v = new THREE.Vector3(); for (const i of allCams.visible ? P.keys() : seen.slice(0, 40).map(s => s.i)) { v.set(...centre[i]).project(camera); if (v.z > 1) continue; const d = Math.hypot((v.x - n.x) * r.width / 2, (v.y - n.y) * r.height / 2); if (d < best) { best = d; bi = i; } }
    if (bi >= 0) return pick(bi);
  }
  const X = under(e);
  X ? choose(X, 'model') : say('There is no reef under that click.');
});

/* look through a photo: the 3D camera takes the photo's exact pose, and the photo can be faded in on top */
let plane = null, before = null; const tex = new THREE.TextureLoader();
function through(i) {
  if (!looking) { before = [camera.position.clone(), orbit.target.clone()]; looking = true; orbit.enabled = false; $('look').hidden = false; fly = null; rays(); }
  const { R } = P[i], m = new THREE.Matrix4().set(R[0], -R[3], -R[6], 0, R[1], -R[4], -R[7], 0, R[2], -R[5], -R[8], 0, 0, 0, 0, 1);
  camera.quaternion.setFromRotationMatrix(m); camera.position.set(...centre[i]);
  const a = camera.aspect, need = Math.max(K.h / K.fy, K.w / K.fx / a) / 2 * 1.04; camera.fov = 2 * Math.atan(need) * 180 / Math.PI; camera.updateProjectionMatrix();
  if (plane) { scene.remove(plane); plane.geometry.dispose(); plane.material.map?.dispose(); plane.material.dispose(); }
  const nx = 24, ny = 16, g = new THREE.PlaneGeometry(1, 1, nx, ny), q = g.attributes.position; // bent to undo lens distortion
  for (let k = 0; k < q.count; k++) { const u = (k % (nx + 1)) / nx, v = Math.floor(k / (nx + 1)) / ny, d = ray(i, u, v); q.setXYZ(k, ...centre[i].map((c, j) => c + d[j] * .1)); }
  plane = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ transparent: true, opacity: $('mix').value / 100, depthTest: false, side: THREE.DoubleSide })); plane.renderOrder = 15; plane.frustumCulled = false; plane.visible = false; scene.add(plane);
  const mine = plane; photoURL(i).then(u => tex.load(u, t => { t.colorSpace = THREE.SRGBColorSpace; mine.material.map = t; mine.material.needsUpdate = true; mine.visible = $('mix').value > 0; wake(); })); wake();
}
function unlook() { if (!looking) return; looking = false; orbit.enabled = true; $('look').hidden = true; if (plane) { scene.remove(plane); plane = null; } camera.fov = 42; camera.updateProjectionMatrix(); camera.position.copy(before[0]); orbit.target.copy(before[1]); orbit.update(); rays(); }

/* ---------- the link: one point, three views ---------- */
let sayT; const say = t => { clearTimeout(sayT); $('read').textContent = t; sayT = setTimeout(readout, 3500); };
const cm = v => Math.abs(v) < 1 ? (v * 100).toFixed(1) + ' cm' : v.toFixed(2) + ' m';
function readout() {
  clearTimeout(sayT); if (!S) return; let t = 'Click the reef, the map or a photo. The other two follow.';
  if (measuring) t = meas.length < 2 ? `Measure: click the ${meas.length ? 'second' : 'first'} point in any view` : `${cm(Math.hypot(meas[0][0] - meas[1][0], meas[0][1] - meas[1][1]))} on the map, ${cm(Math.hypot(...meas[0].map((a, k) => a - meas[1][k])))} in 3D, ${cm(Math.abs(meas[0][2] - meas[1][2]))} height difference`;
  else if (point) t = `${point[0].toFixed(2)} m east, ${point[1].toFixed(2)} m north, elevation ${(point[2] + S.z0).toFixed(2)} m. Seen in ${seen.length} photos`;
  $('read').textContent = t;
}
function choose(X, from) {
  if (measuring && from !== 'start') { if (meas.length === 2) meas = []; meas.push(X); pinsAt(); readout(); map.draw(); photo.draw(); return; }
  point = X; seen = whoSaw(X); strip(); pinsAt();
  if (from !== 'photo' && seen.length) pick(seen[0].i); else if (sel >= 0) pick(sel, true);
  if (from !== 'map' && from !== 'start') { const q = toMap(X); if (!map.inside(...q)) map.centre(...q); }
  if (from !== 'model' && from !== 'start' && !looking) { camera.updateMatrixWorld(); const v = new THREE.Vector3(...X).project(camera); if (Math.abs(v.x) > .85 || Math.abs(v.y) > .85) goTo(camera.position.clone().sub(orbit.target).add(new THREE.Vector3(...X)).toArray(), X); }
  readout(); rays(); map.draw(); try { history.replaceState(null, '', '#p-' + X.slice(0, 2).map(a => Math.round(a * 1000)).join('-')); } catch { }
}

/* ---------- controls ---------- */
const press = (b, on) => b.setAttribute('aria-pressed', on);
$('v-top').onclick = () => { unlook(); viewTop(); }; $('v-side').onclick = () => { unlook(); viewSide(); }; $('v-point').onclick = () => { unlook(); toPoint(); };
$('cams').onclick = e => { allCams.visible = !allCams.visible; press(e.target, allCams.visible); drawCams(); };
function drawCams() { if (allCams.visible) setL(allCams, P.flatMap((_, i) => pyramid(i, .035))); wake(); }
$('m-fit').onclick = () => map.fit(); $('m-point').onclick = () => point && map.centre(...toMap(point), 1.6);
$('measure').onclick = e => { measuring = !measuring; meas = []; press(e.target, measuring); pinsAt(); readout(); map.draw(); photo.draw(); };
$('look-b').onclick = () => { if (sel >= 0) { $('mix').value = 0; through(sel); } }; $('unlook').onclick = unlook;
$('mix').oninput = e => { if (plane) { plane.material.opacity = e.target.value / 100; plane.visible = e.target.value > 0 && !!plane.material.map; wake(); } };
$('orig').onclick = e => { const i = sel, p = pics.get(i), b = e.target; if (i < 0) return; b.textContent = 'Loading original'; b.disabled = true; const im = new Image(); im.onload = () => { p.full = im; if (sel === i) { b.textContent = 'Original shown'; photo.draw(); } }; im.onerror = () => { if (sel === i) { b.textContent = 'Original unavailable'; } }; im.src = origURL(i); };
for (const b of document.querySelectorAll('[data-expand]')) b.onclick = () => { for (const p of document.querySelectorAll('.pane')) p.classList.toggle('main', p.dataset.pane === b.dataset.expand); };
addEventListener('keydown', e => { if (e.key === 'Escape') { unlook(); if (measuring) $('measure').click(); } const t = e.target; if ((e.key === '[' || e.key === ']') && seen.length && t.tagName !== 'INPUT') { const k = seen.findIndex(s => s.i === sel); pick(seen[(k + (e.key === ']' ? 1 : seen.length - 1)) % seen.length].i); } });

/* ---------- sites: everything about one site is loaded by get(), shown by open() and kept for a quick return ---------- */
const store = new Map(); let turn = 0, stop = null, prev = null, fade = null;
const img = u => new Promise(ok => { const i = new Image(); i.onload = i.onerror = () => ok(i); i.src = u; });
function get(e) {
  if (!store.has(e.id)) store.set(e.id, (async () => {
    const base = new URL(e.base || `scenes/${encodeURIComponent(e.id)}/`, document.baseURI).href, pic = img(base + 'thumb.jpg'), r = await fetch(base + 'scene.json', { cache: 'no-cache' }); if (!r.ok) throw new Error(r.status);
    const S = await r.json(), Z = new Int16Array(await new Response((await bytes(base, S.surf)).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    return { e, base, S, Z, thumb: await pic, centre: S.photos.map(centreOf), pics: new Map(), packs: new Map(), cog: null, mesh: null, view: null };
  })().catch(x => { store.delete(e.id); throw x; }));
  return store.get(e.id);
}
const busy = t => { $('load').hidden = !t; if (t) $('load-t').textContent = t; };
async function open(e, how = '') { // how: 'push' adds a step to the browser's back button
  if (site?.e === e) return;
  const mine = ++turn; stop?.abort(); stop = new AbortController(); const signal = stop.signal;
  if (how === 'push') try { history.pushState(null, '', '?' + new URLSearchParams({ site: e.id })); } catch { } // some hosts do not allow it
  head(e); document.body.classList.add('swap'); $('load-p').removeAttribute('value'); busy('Opening ' + e.id);
  let d; try { d = await get(e); } catch (x) { console.error(x); if (mine === turn) { document.body.classList.remove('swap'); if (site) head(site.e); busy(''); say(`${e.id} could not be opened. Check the connection and try again.`); } return; }
  if (mine !== turn) return;
  if (site) { unlook(); site.view = { p: camera.position.clone(), t: orbit.target.clone(), point }; if (site.mesh) scene.remove(site.mesh); }
  if (prev) { scene.remove(prev); prev.geometry.dispose(); prev.material.map.dispose(); prev.material.dispose(); prev = null; } fade = null; hover(null);
  site = d; ({ base, S, Z, thumb, centre, pics, packs, cog } = d); K = S.cam; P = S.photos; G = S.surf; N = P.length; [WX, WY] = S.size; mid = [WX / 2, WY / 2, G.zmid];
  point = null; sel = -1; document.body.classList.add('nophoto'); seen = []; meas = []; mapErr = ''; pinsAt(); rays(); strip(); drawCams();
  document.title = S.title; $('cog-a').href = S.cog.url; $('model-t').textContent = S.note || '3D model'; $('orig').hidden = !!S.hosted;
  photo.h = 1000 * K.h / K.w; map.w = WX * 1000; map.h = WY * 1000; map.min = .01; map.max = 12; map.fit();
  if (!d.mesh) scene.add(prev = relief());
  if (d.view) { camera.position.copy(d.view.p); orbit.target.copy(d.view.t); } else { viewSide(); camera.position.copy(fly.p1); orbit.target.copy(fly.q1); } fly = null; orbit.update();
  const m = location.hash.match(/^#p-(\d+)-(\d+)$/), X = d.view?.point || (m ? [m[1] / 1000, m[2] / 1000] : S.start), z = height(X[0], X[1]); if (!Number.isNaN(z)) choose([X[0], X[1], z], 'start');
  document.body.classList.remove('swap'); wake();
  if (!cog) (S.hosted ? Promise.resolve(COG.tiles(base + 'ortho/', S.cog.levels)) : COG.open(S.cog.stream)).then(c => { c.onerror = () => { }; d.cog = c; if (site === d) { cog = c; map.draw(); } }, x => { console.error(x); if (site === d) { mapErr = 'The orthomosaic could not be opened'; map.draw(); } });
  if (!d.mesh) try {
    const mb = S.splat.bytes / 1e6, blob = await bytes(base, S.splat, got => { if (mine === turn) { $('load-p').value = got / S.splat.bytes; busy(`Loading the reef, ${(got / 1e6).toFixed(0)} of ${mb.toFixed(0)} MB`); } }, signal);
    if (mine !== turn) return; $('load-p').removeAttribute('value'); busy('Sharpening');
    // extSplats: 32-bit positions. The default 16-bit ones round to 8 mm beyond 8 m, which shows as stripes up close
    const mesh = new SplatMesh({ fileBytes: new Uint8Array(await blob.arrayBuffer()), fileName: S.splat.file, extSplats: true, lod: S.splat.count > 8e5 && !params.has('nolod') }); await mesh.initialized; d.mesh = mesh;
    if (mine === turn) { mesh.opacity = 0; fade = performance.now(); }
  } catch (x) { if (signal.aborted) return; console.error(x); if (mine === turn) { busy(''); say('The 3D model could not be loaded. The map and photos still work.'); } return; }
  if (mine !== turn) return;
  scene.add(d.mesh); busy(''); wake();
  // keep recent models in memory, up to 6 million splats
  store.delete(e.id); store.set(e.id, Promise.resolve(d)); let sum = 0;
  for (const p of [...store.values()].reverse()) { const o = await p.catch(() => null); if (!o?.mesh) continue; sum += o.S.splat.count; if (sum > 6e6 && o !== site) { o.mesh.dispose(); o.mesh = null; } }
}
function head(e) {
  $('title').textContent = e.title; $('facts').textContent = facts(e); $('site-i').src = thumbOf(e);
  for (const b of $('cards').children) b.toggleAttribute('aria-current', b.dataset.id === e.id);
}
const thumbOf = e => new URL('thumb.jpg', new URL(e.base || `scenes/${encodeURIComponent(e.id)}/`, document.baseURI)).href;
const facts = e => [e.date && new Date(e.date + 'T12:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }), `${e.size[0].toFixed(1)} × ${e.size[1].toFixed(1)} m`, `${e.photos.toLocaleString()} photos`].filter(Boolean).join(', ');
for (const e of sites) {
  const b = document.createElement('button'), i = new Image(), t = document.createElement('b'), f = document.createElement('span'); b.dataset.id = e.id; b.dataset.find = `${e.id} ${e.title} ${e.date}`.toLowerCase();
  i.loading = 'lazy'; i.alt = ''; i.src = thumbOf(e); t.textContent = e.title; f.textContent = facts(e); b.append(i, t, f);
  b.onclick = () => { $('pick').hidePopover(); open(e, 'push'); }; b.onpointerenter = b.onfocus = () => get(e).catch(() => { }); $('cards').append(b);
}
$('pick').style.setProperty('--n', Math.min(3, sites.length));
const many = sites.length > 1, step = k => { const i = sites.findIndex(e => e.title === $('title').textContent); open(sites[(i + k + sites.length) % sites.length], 'push'); };
$('prev').hidden = $('next').hidden = !many; $('site').disabled = !many; $('prev').onclick = () => step(-1); $('next').onclick = () => step(1);
$('find').parentElement.hidden = sites.length < 7; $('find').placeholder = `Find one of ${sites.length} sites`;
$('find').oninput = e => { const q = e.target.value.toLowerCase().split(/\s+/); let n = 0; for (const b of $('cards').children) n += !(b.hidden = !q.every(w => b.dataset.find.includes(w))); $('none').hidden = n > 0; };
$('find').onkeydown = e => { if (e.key === 'Enter') e.preventDefault(), $('cards').querySelector('button:not([hidden])')?.click(); };
$('pick').addEventListener('toggle', e => { const on = e.newState === 'open'; $('site').setAttribute('aria-expanded', on); if (on) { const c = $('cards').querySelector('[aria-current]'); c?.scrollIntoView({ block: 'nearest' }); (sites.length < 7 ? c : $('find'))?.focus({ preventScroll: true }); } });
$('cards').onkeydown = e => { // arrow keys walk the grid
  const c = [...$('cards').children].filter(b => !b.hidden), i = c.indexOf(document.activeElement), w = c.filter(b => b.offsetTop === c[0].offsetTop).length, k = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: w, ArrowUp: -w }[e.key]; if (k && c[i + k]) { c[i + k].focus(); e.preventDefault(); }
};
const wanted = () => sites.find(s => s.id === new URLSearchParams(location.search).get('site')) || sites[0]; addEventListener('popstate', () => open(wanted()));

/* ---------- start ---------- */
const ro = new ResizeObserver(() => { const r = gl.getBoundingClientRect(); renderer.setSize(r.width, r.height, false); camera.aspect = r.width / r.height; camera.updateProjectionMatrix(); if (looking) through(sel); wake(); }); ro.observe(gl);
{ const r = gl.getBoundingClientRect(); camera.aspect = r.width / r.height; renderer.setSize(r.width, r.height, false); camera.updateProjectionMatrix(); }
function frame() {
  if (fly) { const k = Math.min(1, (performance.now() - fly.t) / fly.ms), e = k < .5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2; camera.position.lerpVectors(fly.p0, fly.p1, e); orbit.target.lerpVectors(fly.q0, fly.q1, e); if (k === 1) fly = null; dirty = true; }
  if (fade && site.mesh) { const k = Math.min(1, (performance.now() - fade) / 600); site.mesh.opacity = k; if (k === 1) { fade = null; if (prev) { scene.remove(prev); prev = null; } } dirty = true; }
  if (!looking) orbit.update();
  if (dirty) { dirty = false; const h = gl.clientHeight || 1, s = 48 / h * 2 * Math.tan(camera.fov * Math.PI / 360); pins.forEach(p => p.scale.set(s, s, 1)); ghostS.scale.set(s / 2, s / 2, 1); renderer.render(scene, camera); }
}
renderer.setAnimationLoop(frame);
globalThis.viewer = { open, sites, store, choose, pick, hit, height, project, ray, whoSaw, camera, orbit, map, photo, wake, through, unlook, goTo, frame, renderer, spark, hover, get site() { return site; }, get S() { return S; }, get mesh() { return site?.mesh; }, get centre() { return centre; }, get seen() { return seen; }, get sel() { return sel; }, get point() { return point; }, get cog() { return cog; }, get ghost() { return ghost; } };
await open(wanted());
