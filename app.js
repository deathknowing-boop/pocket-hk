// 口袋香港 Pocket HK —— 主线程：视图、块调度、会动的东西、地铁图层、声音、界面
(function () {
  'use strict';
  const Q = new URLSearchParams(location.search);
  const ROT = Q.has('rot') ? +Q.get('rot') : 35;
  const MUTE = Q.get('mute') === '1' || Q.get('vol') === '0', AUDIOTEST = Q.get('audiotest') === '1';
  const core = PHKCore({ rot: ROT });
  const { KV, KH, CH, LV, hash } = core, BASE = LV.length - 1, FZ = 0.45, ZMAX = 4;
  const $ = id => document.getElementById(id);
  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
  const cv = $('map'), ctx = cv.getContext('2d');
  const ov = document.createElement('canvas'), oc = ov.getContext('2d');
  let cw = 0, ch = 0, dpr = 1, T = 0, manual = false;
  const view = { u: 0, v: 0, z: 1 };
  const stat = { fps: 60, objs: 0, worker: 'starting', fine: 0, trams: 0, ferries: 0, planes: 0, cars: 0, peds: 0 };
  let UMIN = 0, UMAX = 1, VMIN = 0, VMAX = 1, ZMIN = 0.012, ZFIT = 0.02;
  let night = false, dusk = false, rain = false, skyMode = 'auto', rainMode = 'auto', liveRain = false, wxText = '';
  let lang = 'zh', mtrOn = false, sel = null, tour = null, fly = null, cat = 'all';
  let fav = new Set();
  try { fav = new Set(JSON.parse(localStorage.getItem('phk_fav') || '[]')); } catch (e) { }
  const PL = window.PLACES, CATS = window.CATS, TOUR = window.TOUR;
  let LMS = [], LINES = null, MTR = null, ferries = [], trams = [], peaks = [], cables = [], runways = [];

  // ---------- 视图 ----------
  const scr = (xr, yr, h) => [(xr - view.u) * view.z + cw / 2, (-yr * KV - h * KH - view.v) * view.z + ch / 2];
  const sideOff = () => cw >= 760 ? 170 : 0;
  function clampView() {
    view.z = clamp(view.z, ZMIN, ZMAX); view.u = clamp(view.u, UMIN, UMAX); view.v = clamp(view.v, VMIN, VMAX);
  }
  function zoomAt(sx, sy, f) {
    const z0 = view.z, z1 = clamp(z0 * f, ZMIN, ZMAX);
    view.u += (sx - cw / 2) * (1 / z0 - 1 / z1); view.v += (sy - ch / 2) * (1 / z0 - 1 / z1); view.z = z1; fly = null; clampView();
  }
  function flyTo(p, z, ms) {
    const tz = z || Math.max(view.z, p.h > 150 ? 1 : 1.5);
    const u1 = p.xr - sideOff() / tz, v1 = -p.yr * KV - (p.gz + p.h * 0.5) * KH;
    const dist = Math.hypot(u1 - view.u, v1 - view.v);
    fly = { t0: T, ms: (ms || 1400 + Math.min(2200, dist / 12)) / 1000, u0: view.u, v0: view.v, z0: view.z, u1, v1, z1: tz, dist };
  }
  function fitAll(ms) {
    const u1 = (UMIN + UMAX) / 2 - sideOff() / ZFIT, v1 = (VMIN + VMAX) / 2;
    fly = { t0: T, ms: (ms || 1600) / 1000, u0: view.u, v0: view.v, z0: view.z, u1, v1, z1: ZFIT, dist: 0 };
  }
  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1); cw = window.innerWidth; ch = window.innerHeight;
    cv.width = ov.width = Math.round(cw * dpr); cv.height = ov.height = Math.round(ch * dpr);
    ZFIT = Math.min((cw - sideOff() * 2) / (UMAX - UMIN), ch / (VMAX - VMIN)) * 0.95; ZMIN = Math.max(0.008, ZFIT * 0.7);
  }

  // ---------- 地图块：worker 画，主线程只贴 ----------
  const cache = new Map(), pend = new Map(), bad = new Map();
  let worker = null, wReady = false, local = false, localBusy = false;
  function putBlock(key, bm, l) {
    cache.set(key, { bm, l, t: T });
    let n = 0; for (const e of cache.values()) if (e.l !== BASE) n++;
    while (n > 90) {
      let ok = null, ot = Infinity;
      for (const [k, e] of cache) if (e.l !== BASE && e.t < ot) { ot = e.t; ok = k; }
      if (!ok) break; const e = cache.get(ok); if (e.bm.close) e.bm.close(); cache.delete(ok); n--;
    }
  }
  function goLocal() { local = true; wReady = false; if (worker) { try { worker.terminate(); } catch (e) { } } worker = null; pend.clear(); stat.worker = 'local'; }
  function startWorker() {
    if (Q.get('worker') === '0' || typeof Worker === 'undefined') { goLocal(); return; }
    try { worker = new Worker('render.js'); } catch (e) { goLocal(); return; }
    worker.onmessage = e => {
      const m = e.data;
      if (m.t === 'ready') { wReady = true; stat.worker = 'worker'; }
      else if (m.t === 'fallback') { if (m.msg) console.warn('worker', m.msg); goLocal(); }
      else if (m.t === 'done') { pend.delete(m.key); putBlock(m.key, m.bm, m.l); }
      else if (m.t === 'err') { pend.delete(m.key); bad.set(m.key, T); console.warn('block', m.key, m.msg); }
    };
    worker.onerror = e => { console.warn('worker error', e.message); goLocal(); };
    worker.postMessage({ t: 'init', rot: ROT });
  }
  function request(w) {
    const key = w[1], l = w[2], cx = w[3], cy = w[4], nt = w[5];
    if (worker && wReady) { pend.set(key, 1); worker.postMessage({ t: 'job', key, l, cx, cy, nt }); return true; }
    if (local && !localBusy) {
      localBusy = true; pend.set(key, 1);
      core.prepare(l, cx, cy).then(job => createImageBitmap(core.render(job, nt))).then(bm => putBlock(key, bm, l))
        .catch(err => { bad.set(key, T); console.warn('block', key, err); }).then(() => { localBusy = false; pend.delete(key); });
      return true;
    }
    return false;
  }
  const pickLevel = z => { for (let l = 0; l < LV.length; l++) if (LV[l] <= z * 1.001) return l; return BASE; };
  let wantN = 0;
  function drawBlocks() {
    const z = view.z, tl = pickLevel(z), nt = night ? 1 : 0;
    const U0 = Math.max(view.u - cw / 2 / z, UMIN), U1 = Math.min(view.u + cw / 2 / z, UMAX);
    const V0 = Math.max(view.v - ch / 2 / z, VMIN), V1 = Math.min(view.v + ch / 2 / z, VMAX);
    const want = [];
    const scan = (l, draw, ntx, pri) => {
      const w = CH / LV[l], k = z / LV[l]; let all = true;
      for (let cy = Math.floor(V0 / w); cy <= Math.floor(V1 / w); cy++) for (let cx = Math.floor(U0 / w); cx <= Math.floor(U1 / w); cx++) {
        const key = ntx + '_' + l + '_' + cx + '_' + cy, e = cache.get(key);
        if (!e) {
          all = false;
          if (pri != null && !pend.has(key) && !(bad.has(key) && T - bad.get(key) < 5))
            want.push([pri + Math.hypot((cx + 0.5) * w - view.u, (cy + 0.5) * w - view.v), key, l, cx, cy, ntx]);
          continue;
        }
        e.t = T; if (!draw) continue;
        const x0 = Math.round(((cx * w - view.u) * z + cw / 2) * dpr), y0 = Math.round(((cy * w - view.v) * z + ch / 2) * dpr);
        const x1 = Math.round((((cx + 1) * w - view.u) * z + cw / 2) * dpr), y1 = Math.round((((cy + 1) * w - view.v) * z + ch / 2) * dpr);
        ctx.drawImage(e.bm, x0, y0, x1 - x0, y1 - y0);
      }
      return all;
    };
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    if (U1 > U0 && V1 > V0) {
      const all = scan(tl, false, nt, 0);
      if (all) scan(tl, true, nt, null);
      else for (let l = BASE; l >= tl; l--) scan(l, true, nt, l === BASE ? 1e9 : null);
      if (!want.length && !pend.size) {                       // 闲的时候把另一种天色的底图也备好
        const w = CH / LV[BASE], o = 1 - nt;
        for (let cy = Math.floor(VMIN / w); cy <= Math.floor(VMAX / w); cy++) for (let cx = Math.floor(UMIN / w); cx <= Math.floor(UMAX / w); cx++) {
          const key = o + '_' + BASE + '_' + cx + '_' + cy; if (!cache.has(key) && !bad.has(key)) { want.push([0, key, BASE, cx, cy, o]); break; }
        }
      }
    }
    wantN = want.length;
    if (want.length) { want.sort((a, b) => a[0] - b[0]); for (let i = 0; i < want.length && pend.size < 3; i++) if (!request(want[i])) break; }
  }

  // ---------- 路径 ----------
  function mkPath(flat) {
    const P = []; let len = 0;
    for (let i = 0; i < flat.length; i += 2) {
      const x = flat[i], y = flat[i + 1];
      if (P.length) { const a = P[P.length - 1], d = Math.hypot(x - a[0], y - a[1]); if (d < 0.5) continue; len += d; }
      P.push([x, y, len]);
    }
    return { P, len };
  }
  const AL = [0, 0, 0, 0, 0, 0];
  function along(path, d) {
    const L = path.len; d = ((d % (2 * L)) + 2 * L) % (2 * L); const back = d > L; if (back) d = 2 * L - d;
    const P = path.P; let lo = 0, hi = P.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (P[m][2] <= d) lo = m; else hi = m; }
    const a = P[lo], b = P[hi], t = (d - a[2]) / Math.max(1e-6, b[2] - a[2]);
    let dx = b[0] - a[0], dy = b[1] - a[1]; const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l; if (back) { dx = -dx; dy = -dy; }
    AL[0] = a[0] + (b[0] - a[0]) * t; AL[1] = a[1] + (b[1] - a[1]) * t; AL[2] = dx; AL[3] = dy; AL[4] = lo; AL[5] = t;
    return AL;
  }

  // ---------- 精细分片：建筑外形（用来挡住车和船）和路上的车 ----------
  const G = 96, gk = (gx, gy) => (gx + 2048) * 8192 + gy + 4096;
  let viewT = [], lastFine = -1, finePend = 0, stamp = 0;
  const TAXI = { r: [[206, 44, 40], [226, 226, 220]], g: [[72, 160, 96], [240, 240, 235]], b: [[74, 150, 208], [240, 240, 235]] };
  const PEDC = ['#d8483e', '#2f6fb0', '#f0c23a', '#f4f1e8', '#3f8f5a', '#7a4fa0', '#2b3040', '#e98a3c', '#e879a8'];
  function prepTile(t) {
    if (t._g) return;
    const grid = t._g = new Map(), m = core.meta;
    for (const b of t.b) {
      const v = core.vis(b); if (v < 0) continue;
      const e = { b: v > 0 ? b.cl : b, k: b.k, u0: b.u0, u1: b.u1, v0: b.v0, v1: b.v1, s: 0 };
      for (let gy = Math.floor(b.v0 / G); gy <= Math.floor(b.v1 / G); gy++) for (let gx = Math.floor(b.u0 / G); gx <= Math.floor(b.u1 / G); gx++) {
        const k = gk(gx, gy); let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(e);
      }
    }
    const veh = t._v = [], rd = t.rd || [];
    for (let i = 0; i < rd.length; i++) {
      const f = rd[i]; if (Math.floor(f[0] / m.T) !== t.tx || Math.floor(f[1] / m.T) !== t.ty) continue;
      const p = mkPath(f); if (p.len < 150) continue;
      const id = t.tx * 977 + t.ty * 131 + i, n = Math.max(1, Math.round(p.len / 400));
      for (let k = 0; k < n; k++) {
        const r = hash(id, k + 11), x = f[0], y = f[1];
        const tx = x < 22000 && y < 22000 ? TAXI.b : y > 24500 ? TAXI.g : TAXI.r;
        veh.push({ p, off: hash(id, k) * p.len * 2, sp: 10 + hash(id, k + 5) * 5, kind: r < 0.42 ? 0 : r < 0.6 ? 1 : r < 0.76 ? 2 : r < 0.89 ? 3 : 4, tx });
      }
    }
    // 行人：只在楼密的片区，沿路两侧走
    const ped = t._p = [];
    const pr = t.b.length > 120 ? rd.concat(t.pd || []) : [];
    for (let i = 0; i < pr.length; i++) {
      const f = pr[i], small = i >= rd.length; if (!small && (Math.floor(f[0] / m.T) !== t.tx || Math.floor(f[1] / m.T) !== t.ty)) continue;
      const p = mkPath(f); if (p.len < 40) continue;
      const id = t.tx * 613 + t.ty * 271 + i, n = Math.min(12, Math.round(p.len / (small ? 30 : 38)));
      for (let k = 0; k < n; k++) {
        const a = hash(id, k + 31), b = hash(id, k + 47);
        ped.push({ p, off: hash(id, k + 3) * p.len * 2, sp: 0.9 + a * 0.8, side: (b < 0.5 ? -1 : 1) * (small ? 2.2 + a * 1.6 : 5.5 + a * 2.5), c: PEDC[b * 97 % PEDC.length | 0], ph: a * 6 });
      }
    }
  }
  function fineTick() {
    lastFine = T;
    if (view.z < FZ || !core.meta) { viewT = []; return; }
    const m = core.meta, z = view.z, hw = cw / 2 / z + 100, c = [1e9, -1e9, 1e9, -1e9];
    for (const [du, dv] of [[-hw, -ch / 2 / z], [hw, -ch / 2 / z], [-hw, ch / 2 / z + 260], [hw, ch / 2 / z + 260]]) {
      const p = core.unrot(view.u + du, -(view.v + dv) / KV);
      c[0] = Math.min(c[0], p[0]); c[1] = Math.max(c[1], p[0]); c[2] = Math.min(c[2], p[1]); c[3] = Math.max(c[3], p[1]);
    }
    const ctr = core.unrot(view.u, -view.v / KV), list = [];
    for (let ty = Math.max(0, Math.floor(c[2] / m.T)); ty <= Math.min(m.ny - 1, Math.floor(c[3] / m.T)); ty++)
      for (let tx = Math.max(0, Math.floor(c[0] / m.T)); tx <= Math.min(m.nx - 1, Math.floor(c[1] / m.T)); tx++)
        if (m.fineB[ty * m.nx + tx]) list.push([Math.hypot((tx + 0.5) * m.T - ctr[0], (ty + 0.5) * m.T - ctr[1]), tx, ty]);
    list.sort((a, b) => a[0] - b[0]); list.length = Math.min(list.length, 12);
    const out = []; let left = list.length; finePend++;
    if (!left) { finePend--; viewT = []; return; }
    for (const [, tx, ty] of list) core.fineB(tx, ty).then(t => { if (t) { prepTile(t); out.push(t); } }).catch(() => { }).then(() => { if (--left === 0) { finePend--; viewT = out; } });
  }

  // ---------- 会动的东西：先攒成清单，按远近画，再用近处的楼把它们擦掉 ----------
  const objs = [];
  let VU0, VU1, VV0, VV1;
  function put(xr, yr, h, r, top, fn) {
    const U = xr, V = -yr * KV - h * KH;
    if (U < VU0 - r || U > VU1 + r || V < VV0 - r || V > VV1 + r + top * KH) return false;
    objs.push({ yr, u0: U - r, u1: U + r, v0: V - top * KH - r * KV, v1: V + r * KV, fn }); return true;
  }
  function erase(o) {
    const z = view.z; let on = false; stamp++;
    const begin = () => { if (!on) { on = true; oc.globalCompositeOperation = 'destination-out'; oc.fillStyle = '#000'; } };
    const g0 = Math.floor(o.u0 / G), g1 = Math.floor(o.u1 / G), h0 = Math.floor(o.v0 / G), h1 = Math.floor(o.v1 / G);
    for (const t of viewT) {
      const grid = t._g;
      for (let gy = h0; gy <= h1; gy++) for (let gx = g0; gx <= g1; gx++) {
        const a = grid.get(gk(gx, gy)); if (!a) continue;
        for (const e of a) {
          if (e.s === stamp) continue; e.s = stamp;
          if (e.k >= o.yr || e.u1 < o.u0 || e.u0 > o.u1 || e.v1 < o.v0 || e.v0 > o.v1) continue;
          begin(); core.sil(oc, z, e.b);
        }
      }
    }
    for (const g of LMS) {
      if (g.k >= o.yr || g.u1 < o.u0 || g.u0 > o.u1 || g.v1 < o.v0 || g.v0 > o.v1) continue;
      begin(); for (const p of g.parts) core.sil(oc, z, p);
    }
    if (on) oc.globalCompositeOperation = 'source-over';
  }
  const DARK = [52, 60, 78], CREAM = [238, 232, 214];
  function carFn(v, xr, yr, dx, dy, h) {
    return (c, z, nt) => {
      if (v.kind === 0) { core.box(c, xr, yr, dx, dy, 4.8, 2, h, h + 1.0, v.tx[0], v.tx[0], z, nt); core.box(c, xr - dx * 0.3, yr - dy * 0.3, dx, dy, 2.6, 1.9, h + 1.0, h + 1.6, DARK, v.tx[1], z, nt); }
      else if (v.kind >= 3) { core.box(c, xr, yr, dx, dy, 7, 2.3, h, h + 1.3, [240, 232, 200], [240, 232, 200], z, nt); core.box(c, xr, yr, dx, dy, 7, 2.3, h + 1.3, h + 2.0, DARK, DARK, z, nt); core.box(c, xr, yr, dx, dy, 7, 2.3, h + 2.0, h + 2.7, [240, 232, 200], v.kind === 3 ? [60, 142, 84] : [204, 52, 44], z, nt); }
      else {
        const col = v.kind === 1 ? [216, 54, 47] : [242, 194, 48];
        core.box(c, xr, yr, dx, dy, 11, 2.6, h, h + 1.9, col, col, z, nt);
        core.box(c, xr, yr, dx, dy, 11, 2.6, h + 1.9, h + 2.6, DARK, DARK, z, nt);
        core.box(c, xr, yr, dx, dy, 11, 2.6, h + 2.6, h + 4.4, col, CREAM, z, nt);
      }
      if (nt) { c.fillStyle = '#fff3b0'; const s = Math.max(1.5, z * 0.9); c.fillRect((xr + dx * 3) * z - s / 2, (-(yr + dy * 3) * KV - (h + 1) * KH) * z - s / 2, s, s); }
    };
  }
  function railFn(col, L, Wd, H, xr, yr, dx, dy, h) {
    return (c, z, nt) => {
      core.box(c, xr, yr, dx, dy, L, Wd, h, h + H * 0.45, col, col, z, nt);
      core.box(c, xr, yr, dx, dy, L, Wd, h + H * 0.45, h + H * 0.6, DARK, DARK, z, nt);
      core.box(c, xr, yr, dx, dy, L, Wd, h + H * 0.6, h + H, col, CREAM, z, nt);
      if (nt) { c.fillStyle = '#ffe9a8'; c.fillRect(xr * z - 1, (-yr * KV - (h + H * 0.5) * KH) * z - 1, 2.5, 2.5); }
    };
  }
  function pedFn(v, xr, yr, h) {
    return (c, z, nt) => {
      const w = Math.max(1.5, 0.62 * z), H = 1.75 * KH * z, X = Math.round(xr * z - w / 2), Y = (-yr * KV - h * KH) * z;
      const bob = Math.sin(T * 7 + v.ph) > 0 ? 0 : 0.5;
      c.fillStyle = nt ? '#1d2233' : '#39404f'; c.fillRect(X, Math.round(Y - H * 0.42), w, Math.ceil(H * 0.42));
      c.fillStyle = v.c; c.fillRect(X, Math.round(Y - H * 0.8 - bob), w, Math.ceil(H * 0.4));
      c.fillStyle = nt ? '#c9a88c' : '#f0cfae'; c.fillRect(X, Math.round(Y - H - bob), w, Math.ceil(H * 0.22));
    };
  }
  const tstops = [];
  function stopFn(st) {
    return (c, z, nt) => {
      const { xr, yr, dx, dy, h } = st;
      core.box(c, xr, yr, dx, dy, 14, 2.2, h, h + 0.35, [196, 190, 176], [214, 208, 194], z, nt);
      for (const k of [-5.5, 0, 5.5]) core.box(c, xr + dx * k, yr + dy * k, dx, dy, 0.5, 0.5, h + 0.35, h + 2.9, [70, 84, 80], [70, 84, 80], z, nt);
      core.box(c, xr, yr, dx, dy, 13, 2.4, h + 2.9, h + 3.3, [38, 96, 70], [52, 124, 88], z, nt);
      if (nt) { c.fillStyle = '#ffe9a8'; c.fillRect(xr * z - 1, (-yr * KV - (h + 2.6) * KH) * z - 1, 2.5, 2); }
    };
  }
  function ferryFn(f, xr, yr, dx, dy) {
    const star = f.star, L = star ? 34 : 28;
    return (c, z, nt) => {
      c.fillStyle = nt ? 'rgba(170,200,255,.25)' : 'rgba(255,255,255,.55)';
      for (let k = 0; k < 5; k++) {
        const q = L / 2 + 4 + k * 9, sw = Math.sin(T * 3 + k) * 2, w = Math.max(1.5, (7 - k) * z);
        c.fillRect((xr - dx * q - dy * sw) * z - w / 2, -(yr - dy * q + dx * sw) * KV * z - w * 0.3, w, w * 0.6);
      }
      core.box(c, xr, yr, dx, dy, L, 9, 0, 2.5, star ? [47, 107, 79] : [235, 235, 230], star ? [240, 238, 225] : [228, 110, 60], z, nt);
      core.box(c, xr - dx * 2, yr - dy * 2, dx, dy, L * 0.62, 6.5, 2.5, 6, [245, 243, 232], star ? [47, 107, 79] : [80, 110, 150], z, nt);
      if (nt) { c.fillStyle = '#ffe9a8'; c.fillRect(xr * z - 1, (-yr * KV - 6 * KH) * z - 1, 2.5, 2.5); }
    };
  }
  function wheelFn(p) {
    return (c, z, nt) => {
      const X = p.xr * z, Y = (-p.yr * KV - (p.gz + 32) * KH) * z, YG = (-p.yr * KV - p.gz * KH) * z, R = 27 * KH * z;
      c.strokeStyle = nt ? '#9fb4d8' : '#f4f1e8'; c.lineWidth = Math.max(1.5, 1.4 * z);
      c.beginPath(); c.moveTo(X, Y); c.lineTo(X - 9 * z, YG); c.moveTo(X, Y); c.lineTo(X + 9 * z, YG); c.stroke();
      c.beginPath(); c.arc(X, Y, R, 0, 6.2832); c.stroke();
      c.lineWidth = Math.max(1, 0.6 * z); c.beginPath();
      for (let i = 0; i < 12; i++) { const a = T * 0.08 + i * Math.PI / 6; c.moveTo(X, Y); c.lineTo(X + Math.cos(a) * R, Y + Math.sin(a) * R); }
      c.stroke();
      const s = Math.max(2, 2.2 * z);
      for (let i = 0; i < 12; i++) {
        const a = T * 0.08 + i * Math.PI / 6;
        c.fillStyle = nt ? (i % 2 ? '#ffe9a8' : '#ff9fb0') : (i % 3 ? '#e9684b' : '#3b7bbd');
        c.fillRect(X + Math.cos(a) * R - s / 2, Y + Math.sin(a) * R - s / 2, s, s);
      }
    };
  }
  const TC = [[47, 107, 79], [168, 50, 45], [44, 92, 143], [217, 160, 43], [91, 63, 122], [47, 107, 79]];
  function collect() {
    const z = view.z, nt = night;
    objs.length = 0; stat.trams = stat.ferries = stat.cars = 0;
    VU0 = view.u - cw / 2 / z; VU1 = view.u + cw / 2 / z; VV0 = view.v - ch / 2 / z; VV1 = view.v + ch / 2 / z;
    // 渡轮
    if (z >= 0.3) for (const f of ferries) {
      const a = along(f.p, f.off + T * f.sp), x = a[0], y = a[1]; if (core.clsFar(x, y) !== core.SEA) continue;
      const r = core.rot(x, y), d = core.rot(a[2], a[3]);
      if (put(r[0], r[1], 0, 30, 8, ferryFn(f, r[0], r[1], d[0], d[1]))) stat.ferries++;
    }
    if (z >= FZ) {
      const rail = (list, L, Wd, H) => {
        for (const v of list) {
          const a = along(v.p, v.off + T * v.sp), x = a[0], y = a[1], h = core.hAt(x, y), r = core.rot(x, y), d = core.rot(a[2], a[3]);
          if (!core.visible(r[0], r[1], h + 2)) continue;
          if (put(r[0], r[1], h, 10, H, railFn(v.c, L, Wd, H, r[0], r[1], d[0], d[1], h)) && L < 10) stat.trams++;
        }
      };
      rail(trams, 9, 2.6, 4.6); rail(peaks, 12, 3, 3.5);
      for (const v of cables) {                              // 昂坪的吊厢，挂在缆上
        const a = along(v.p, v.off + T * v.sp), P = v.p.P, lo = a[4], h = P[lo][3] + (P[lo + 1][3] - P[lo][3]) * a[5] - 4;
        const r = core.rot(a[0], a[1]), d = core.rot(a[2], a[3]);
        put(r[0], r[1], h, 6, 6, (c, zz, n2) => core.box(c, r[0], r[1], d[0], d[1], 3.2, 2.6, h, h + 3, [226, 230, 232], [200, 60, 60], zz, n2));
      }
      for (const t of viewT) for (const v of t._v) {
        const a = along(v.p, v.off + T * v.sp), x = a[0] - a[3] * 3, y = a[1] + a[2] * 3;
        const r = core.rot(x, y), U = r[0], V = -r[1] * KV;
        if (U < VU0 - 12 || U > VU1 + 12 || V < VV0 - 12 || V > VV1 + 800) continue;
        const cl = core.clsFar(x, y); if (cl === core.SEA || cl === core.WATER || cl === core.FOG) continue;
        const h = core.hAt(x, y); if (h > 25 && !core.visible(r[0], r[1], h + 2)) continue;
        const d = core.rot(a[2], a[3]);
        if (put(r[0], r[1], h, 8, 5, carFn(v, r[0], r[1], d[0], d[1], h))) stat.cars++;
      }
    }
    if (z >= FZ) for (const st of tstops) {                  // 电车站：绿顶候车亭
      if (st.xr < VU0 - 12 || st.xr > VU1 + 12) continue;
      put(st.xr, st.yr, st.h, 8, 4, stopFn(st));
    }
    if (z >= 1.4) {                                          // 行人：放得够近才出现
      let n = 0;
      for (const t of viewT) for (const v of t._p) {
        const a = along(v.p, v.off + T * v.sp), x = a[0] - a[3] * v.side, y = a[1] + a[2] * v.side;
        const r = core.rot(x, y), U = r[0], V = -r[1] * KV;
        if (U < VU0 - 4 || U > VU1 + 4 || V < VV0 - 4 || V > VV1 + 60) continue;
        const cl = core.clsFar(x, y); if (cl === core.SEA || cl === core.WATER || cl === core.FOG) continue;
        const h = core.hAt(x, y); if (h > 60) continue;
        if (put(r[0], r[1], h, 2, 2, pedFn(v, r[0], r[1], h))) n++;
        if (n > 700) break;
      }
      stat.peds = n;
    } else stat.peds = 0;
    if (z >= 0.35 && WHEEL) put(WHEEL.xr, WHEEL.yr, WHEEL.gz, 30, 62, wheelFn(WHEEL));
    objs.sort((a, b) => b.yr - a.yr);
    stat.objs = objs.length;
  }
  function drawObjs() {
    const z = view.z;
    if (z < 0.3) {                                           // 远看：渡轮只剩一个白点
      if (z < 0.05) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.fillStyle = night ? '#cfe0ff' : '#fff';
      for (const f of ferries) {
        const a = along(f.p, f.off + T * f.sp); if (core.clsFar(a[0], a[1]) !== core.SEA) continue;
        const r = core.rot(a[0], a[1]), s = scr(r[0], r[1], 0); if (s[0] > 0 && s[0] < cw && s[1] > 0 && s[1] < ch) ctx.fillRect(s[0] - 1, s[1] - 1, 2, 2);
      }
      return;
    }
    collect(); if (!objs.length) return;
    oc.setTransform(1, 0, 0, 1, 0, 0); oc.clearRect(0, 0, ov.width, ov.height);
    oc.setTransform(dpr, 0, 0, dpr, (cw / 2 - view.u * z) * dpr, (ch / 2 - view.v * z) * dpr);
    const occ = z >= FZ && viewT.length > 0;
    for (const o of objs) { o.fn(oc, z, night); if (occ) erase(o); }
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(ov, 0, 0);
  }

  // ---------- 飞机：赤鱲角三条跑道轮流起降 ----------
  let WHEEL = null, planeNear = 0;
  function drawPlanes() {
    const z = view.z; stat.planes = 0; planeNear = 0;
    if (!runways.length || z < 0.03) return;
    ctx.setTransform(dpr, 0, 0, dpr, (cw / 2 - view.u * z) * dpr, (ch / 2 - view.v * z) * dpr);
    const k0 = Math.floor(T / 40);
    for (let j = k0 - 2; j <= k0; j++) {
      const tau = T - j * 40; if (tau < 0 || tau >= 95 || j < 0) continue;
      const rw = runways[j % runways.length], land = hash(j, 7) < 0.5, flip = hash(j, 3) < 0.5;
      let x1 = rw[0], y1 = rw[1], x2 = rw[2], y2 = rw[3]; if (flip) { x1 = rw[2]; y1 = rw[3]; x2 = rw[0]; y2 = rw[1]; }
      const L = Math.hypot(x2 - x1, y2 - y1), ux = (x2 - x1) / L, uy = (y2 - y1) / L;
      const tt = land ? 95 - tau : tau, d = tt < 32 ? 2 * tt * tt : 2048 + 128 * (tt - 32), alt = Math.max(0, Math.min(600, (d - 2048) * 0.12));
      const x = x1 + ux * d, y = y1 + uy * d, r = core.rot(x, y), dd = core.rot(land ? -ux : ux, land ? -uy : uy);
      const xr = r[0], yr = r[1], dx = dd[0], dy = dd[1], gh = core.hAt(x, y) + 6, s = scr(xr, yr, gh + alt);
      if (s[0] < -80 || s[0] > cw + 80 || s[1] < -80 || s[1] > ch + 80) continue;
      stat.planes++; planeNear = Math.max(planeNear, clamp(1.3 - alt / 500, 0.3, 1) * clamp(z * 2, 0.15, 1));
      if (alt > 3) { ctx.fillStyle = 'rgba(0,0,0,.16)'; ctx.beginPath(); ctx.ellipse(xr * z, (-yr * KV - gh * KH) * z, Math.max(2, 26 * z), Math.max(1, 9 * z), 0, 0, 6.2832); ctx.fill(); }
      if (60 * z < 6) { ctx.fillStyle = night ? '#ffe9a8' : '#fff'; ctx.fillRect(xr * z - 1.5, (-yr * KV - (gh + alt) * KH) * z - 1.5, 3, 3); continue; }
      const h = gh + alt;
      core.box(ctx, xr - dx * 2, yr - dy * 2, dx, dy, 9, 55, h + 3, h + 4.5, [205, 210, 218], [228, 231, 236], z, night);
      core.box(ctx, xr, yr, dx, dy, 60, 6, h + 2, h + 8, [236, 238, 242], [250, 250, 250], z, night);
      core.box(ctx, xr - dx * 26, yr - dy * 26, dx, dy, 3, 18, h + 6, h + 7, [205, 210, 218], [228, 231, 236], z, night);
      core.box(ctx, xr - dx * 25, yr - dy * 25, dx, dy, 9, 1.6, h + 8, h + 17, [0, 122, 128], [0, 140, 146], z, night);
      if (night && (T * 1.6 % 1) < 0.4) { ctx.fillStyle = '#ff5a4a'; ctx.fillRect(xr * z - 1.5, (-yr * KV - (h + 9) * KH) * z - 1.5, 3, 3); }
    }
  }

  // ---------- 夜里的灯光秀 ----------
  const SHOW = ['ifc2', 'boc', 'cplaza', 'center', 'icc', 'hsbc'], BEAM = ['90,255,150', '235,245,255', '110,170,255'];
  function drawShow() {
    const z = view.z; if (!night || z < 0.1) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < SHOW.length; i++) {
      const g = LMS.find(o => o.id === SHOW[i]); if (!g) continue;
      const s = scr(g.xr, g.yr, g.top); if (s[0] < -300 || s[0] > cw + 300 || s[1] < -50 || s[1] > ch + 700) continue;
      const len = 620 * KH * z;
      for (let j = 0; j < 2; j++) {
        const a = -Math.PI / 2 + Math.sin(T * 0.55 + i * 1.3 + j * 2.4) * 0.85, ex = s[0] + Math.cos(a) * len, ey = s[1] + Math.sin(a) * len, w = len * 0.05;
        const gr = ctx.createLinearGradient(s[0], s[1], ex, ey), col = BEAM[(i + j) % 3];
        gr.addColorStop(0, 'rgba(' + col + ',.55)'); gr.addColorStop(1, 'rgba(' + col + ',0)');
        ctx.fillStyle = gr; ctx.beginPath(); ctx.moveTo(s[0], s[1]); ctx.lineTo(ex - Math.sin(a) * w, ey + Math.cos(a) * w); ctx.lineTo(ex + Math.sin(a) * w, ey - Math.cos(a) * w); ctx.closePath(); ctx.fill();
      }
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  // ---------- 地铁图层 ----------
  function drawMtr() {
    if (!mtrOn || !MTR) return;
    const z = view.z;
    ctx.setTransform(dpr * z, 0, 0, dpr * z, (cw / 2 - view.u * z) * dpr, (ch / 2 - view.v * z) * dpr);
    ctx.lineJoin = ctx.lineCap = 'round';
    for (let pass = 0; pass < 2; pass++) for (const l of MTR.lines) {
      ctx.strokeStyle = pass ? l.col : (night ? '#0b0f1c' : '#222030'); ctx.lineWidth = (pass ? 4.5 : 8) / z; ctx.beginPath();
      for (const s of l.segs) for (let i = 0; i < s.length; i += 2) i ? ctx.lineTo(s[i], s[i + 1]) : ctx.moveTo(s[i], s[i + 1]);
      ctx.stroke();
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (z < 0.03) return;
    ctx.lineWidth = 2.5; ctx.strokeStyle = '#222030';
    for (const p of MTR.st) {
      const s = scr(p.xr, p.yr, p.gz); if (s[0] < -12 || s[0] > cw + 12 || s[1] < -12 || s[1] > ch + 12) continue;
      const r = clamp(2.5 + z * 5, 3.5, 9) + (p.x2 ? 1.5 : 0);
      ctx.fillStyle = p === sel ? '#ffd84a' : '#fff'; ctx.beginPath(); ctx.arc(s[0], s[1], r, 0, 6.2832); ctx.fill(); ctx.stroke();
    }
  }

  // ---------- 标签 ----------
  const FONT = '600 16px "PingFang HK","PingFang SC","Microsoft JhengHei",system-ui,sans-serif';
  const hitBoxes = [], MINZ = [0, 0, 0.42, 0.85];
  function drawLabels() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.font = FONT; ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
    const z = view.z, list = []; hitBoxes.length = 0;
    for (const p of PL) {
      if (p !== sel) {
        if (p.cat === 'mtr') { if (!mtrOn || z < 0.35) continue; }
        else if (z < MINZ[p.p] || (p.p === 1 && p.far && z < 0.05)) continue;
      }
      const s = scr(p.xr, p.yr, p.gz + p.h); if (s[0] < -80 || s[0] > cw + 80 || s[1] < -10 || s[1] > ch + 60) continue;
      list.push([p, s]);
    }
    list.sort((a, b) => (b[0] === sel) - (a[0] === sel) || (a[0].cat === 'mtr') - (b[0].cat === 'mtr') || a[0].p - b[0].p);
    for (const [p, s] of list) {
      const name = lang === 'en' ? p.en : p.zh, w = Math.ceil(ctx.measureText(name).width) + 20, x = Math.round(s[0] - w / 2), y = Math.round(s[1] - 16 - 28);
      if (p !== sel) { let hit = false; for (const b of hitBoxes) if (x < b[0] + b[2] + 4 && x + w + 4 > b[0] && y < b[1] + 32 && y + 32 > b[1]) { hit = true; break; } if (hit) continue; }
      const gy = scr(p.xr, p.yr, p.gz)[1];
      ctx.strokeStyle = '#222030'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(s[0], y + 28); ctx.lineTo(s[0], Math.max(s[1], Math.min(gy, s[1] + 26))); ctx.stroke();
      ctx.fillStyle = '#222030'; ctx.fillRect(x + 3, y + 3, w, 28);
      ctx.fillStyle = p === sel ? '#ffd84a' : fav.has(p.id) ? '#ffe4ea' : '#fffaf0'; ctx.fillRect(x, y, w, 28); ctx.strokeRect(x, y, w, 28);
      if (p.cat === 'mtr') { ctx.fillStyle = p.col; ctx.fillRect(x + 1, y + 1, 5, 26); }
      ctx.fillStyle = '#222030'; ctx.fillText(name, x + w / 2 + (p.cat === 'mtr' ? 2 : 0), y + 15);
      hitBoxes.push([x, y, w, p]);
    }
  }

  // ---------- 天色滤镜 ----------
  function drawSky() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (dusk && !night) { ctx.fillStyle = 'rgba(255,140,70,.13)'; ctx.fillRect(0, 0, cw, ch); }
    if (rain) {
      ctx.fillStyle = night ? 'rgba(10,16,30,.22)' : 'rgba(70,90,120,.2)'; ctx.fillRect(0, 0, cw, ch);
      ctx.strokeStyle = 'rgba(225,238,255,.5)'; ctx.lineWidth = 1.5; ctx.beginPath();
      for (let i = 0; i < 170; i++) {
        const sp = 900 + hash(i, 1) * 500, x = ((hash(i, 2) * (cw + 200) - T * 120) % (cw + 200) + cw + 200) % (cw + 200) - 40, y = (hash(i, 3) * ch + T * sp) % (ch + 40) - 20;
        ctx.moveTo(x, y); ctx.lineTo(x - 5, y + 20);
      }
      ctx.stroke();
    }
  }

  // ---------- 每一帧 ----------
  const keys = {}; let last = 0, fpsT = 0, fpsN = 0;
  function step(now) {
    const dt = clamp(now - last, 0, 0.1); last = now; T = now;
    if (fly) {
      const k = clamp((T - fly.t0) / fly.ms, 0, 1), e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      const zl = Math.exp(Math.log(fly.z0) + (Math.log(fly.z1) - Math.log(fly.z0)) * e), zm = Math.min(zl, 1300 / Math.max(1, fly.dist));
      view.u = fly.u0 + (fly.u1 - fly.u0) * e; view.v = fly.v0 + (fly.v1 - fly.v0) * e; view.z = zl + (zm - zl) * Math.sin(Math.PI * e);
      if (k >= 1) fly = null;
    }
    const mv = 520 * dt / view.z;
    if (keys.ArrowLeft || keys.a) view.u -= mv; if (keys.ArrowRight || keys.d) view.u += mv;
    if (keys.ArrowUp || keys.w) view.v -= mv; if (keys.ArrowDown || keys.s) view.v += mv;
    if (keys['+'] || keys['=']) zoomAt(cw / 2, ch / 2, 1 + dt * 1.6); if (keys['-']) zoomAt(cw / 2, ch / 2, 1 - dt * 1.6);
    clampView();
    if (tour && T >= tour.next) { tour.i = (tour.i + 1) % TOUR.length; tour.next = T + 9; select(TOUR[tour.i]); }
    if (T - lastFine > 0.3 || T < lastFine) fineTick();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const fc = night ? core.FOGN : core.FOGC; ctx.fillStyle = 'rgb(' + fc[0] + ',' + fc[1] + ',' + fc[2] + ')'; ctx.fillRect(0, 0, cv.width, cv.height);
    drawBlocks(); drawObjs(); drawPlanes(); drawShow(); drawMtr(); drawSky(); drawLabels();
    fpsN++; if (now - fpsT >= 1) { stat.fps = Math.round(fpsN / (now - fpsT)); fpsN = 0; fpsT = now; }
  }
  function loop(ts) { requestAnimationFrame(loop); if (!manual && ready) step(ts / 1000); }

  // ---------- 天气和时间 ----------
  const WX = { 50: '天晴', 51: '间有阳光', 52: '短暂阳光', 53: '间有阳光几阵骤雨', 54: '短暂阳光有骤雨', 60: '多云', 61: '密云', 62: '微雨', 63: '雨', 64: '大雨', 65: '雷暴', 70: '天色良好', 71: '天色良好', 72: '天色良好', 73: '天色良好', 74: '天色良好', 75: '天色良好', 76: '大致多云', 77: '天色大致良好', 80: '大风', 81: '干燥', 82: '潮湿', 83: '雾', 84: '薄雾', 85: '烟霞', 90: '热', 91: '暖', 92: '凉', 93: '冷' };
  function hkNow() { const d = new Date(Date.now() + 8 * 3600e3); return [d.getUTCHours(), d.getUTCMinutes()]; }
  function updateSky() {
    const [hh, mm] = hkNow(), h = hh + mm / 60, autoN = h < 6 || h >= 18.75;
    night = skyMode === 'auto' ? autoN : skyMode === 'night';
    dusk = skyMode === 'auto' && ((h >= 17.25 && h < 18.75) || (h >= 6 && h < 6.75));
    rain = rainMode === 'on' || (rainMode === 'auto' && liveRain);
    document.body.classList.toggle('night', night);
    $('clock').textContent = '香港 ' + String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0') + (wxText ? ' · ' + wxText : '');
    $('bSky').textContent = '天色：' + (skyMode === 'auto' ? '跟随香港' : skyMode === 'day' ? '白天' : '夜晚');
    $('bRain').textContent = '下雨：' + (rainMode === 'on' ? '开' : rainMode === 'off' ? '关' : liveRain ? '实况有雨' : '跟随实况');
    $('bRain').classList.toggle('on', rain); $('bSky').classList.toggle('on', skyMode !== 'auto');
  }
  function weather() {
    if (Q.get('wx') === '0') return;
    fetch('https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=rhrread&lang=tc').then(r => r.json()).then(j => {
      const t = (j.temperature && j.temperature.data || []).find(d => d.place === '香港天文台'), ic = j.icon || [];
      liveRain = ic.some(i => [53, 54, 62, 63, 64, 65].includes(i));
      wxText = (t ? t.value + '°C ' : '') + (WX[ic[0]] || ''); updateSky();
    }).catch(() => { });
  }

  // ---------- 声音：全部现场合成，默认关 ----------
  const AU = { on: false, ctx: null, g: {}, next: { ding: 0, horn: 0, bird: 0, bug: 0 }, mix: {}, fired: { ding: 0, horn: 0, bird: 0, bug: 0 } };
  function auStart() {
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return false;
    const a = AU.ctx = new AC(), m = AU.master = a.createGain(); m.gain.value = 0;
    if (AUDIOTEST) { AU.an = a.createAnalyser(); AU.an.fftSize = 2048; m.connect(AU.an); AU.dest = a.createMediaStreamDestination(); AU.an.connect(AU.dest); }
    else m.connect(a.destination);
    const n = a.sampleRate * 2, buf = a.createBuffer(1, n, a.sampleRate), d = buf.getChannelData(0); for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    const src = AU.src = a.createBufferSource(); src.buffer = buf; src.loop = true; src.start();
    const lay = (name, type, f, q, out) => { const fl = a.createBiquadFilter(); fl.type = type; fl.frequency.value = f; fl.Q.value = q; const g = a.createGain(); g.gain.value = 0; src.connect(fl); fl.connect(g); g.connect(out || m); AU.g[name] = g; };
    const swell = a.createGain(); swell.gain.value = 0.6; swell.connect(m);
    const lfo = a.createOscillator(), lg = a.createGain(); lfo.frequency.value = 0.12; lg.gain.value = 0.4; lfo.connect(lg); lg.connect(swell.gain); lfo.start();
    lay('sea', 'lowpass', 500, 0.5, swell); lay('city', 'bandpass', 180, 0.7); lay('rain', 'highpass', 2500, 0.5); lay('plane', 'bandpass', 520, 0.8);
    AU.next.ding = a.currentTime + 2; AU.next.horn = a.currentTime + 6; AU.next.bird = a.currentTime + 1.5; AU.next.bug = a.currentTime + 1;
    return true;
  }
  function tone(type, f0, f1, t0, dur, vol, lp) {
    const a = AU.ctx, o = a.createOscillator(), g = a.createGain(); o.type = type; o.frequency.setValueAtTime(f0, t0); if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(vol, t0 + Math.min(0.02, dur * 0.2)); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    if (lp) { const f = a.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = lp; o.connect(f); f.connect(g); } else o.connect(g);
    g.connect(AU.master); o.start(t0); o.stop(t0 + dur + 0.05);
  }
  function auTick() {
    if (!AU.on || !AU.ctx || !ready) return;
    const a = AU.ctx, now = a.currentTime, z = view.z; let sea = 0, green = 0, city = 0, n = 0;
    for (let j = 0; j < 5; j++) for (let i = 0; i < 5; i++) {
      const U = view.u + ((i + 0.5) / 5 - 0.5) * cw / z, V = view.v + ((j + 0.5) / 5 - 0.5) * ch / z, p = core.unrot(U, -V / KV), c = core.clsFar(p[0], p[1]);
      if (c === core.FOG) continue; n++;
      if (c === core.SEA || c === core.WATER) sea++; else if (c === core.GRASS || c === core.WOOD || c === core.PITCH) green++; else city++;
    }
    n = n || 1; sea /= n; green /= n; city /= n;
    const zf = clamp(z / 0.8, 0.25, 1), mix = AU.mix = { sea: sea * 0.55 * zf, city: city * 0.3 * clamp(z, 0.2, 1), rain: rain ? 0.22 : 0, plane: planeNear * 0.3, green };
    for (const k of ['sea', 'city', 'rain', 'plane']) AU.g[k].gain.setTargetAtTime(mix[k], now, 0.8);
    if (stat.trams > 0 && z >= FZ && now > AU.next.ding) {
      for (const t0 of [now + 0.02, now + 0.3]) { tone('sine', 1900, 1900, t0, 0.5, 0.16); tone('sine', 2800, 2800, t0, 0.35, 0.07); }
      AU.next.ding = now + 6 + Math.random() * 8; AU.fired.ding++;
    }
    if (stat.ferries > 0 && sea > 0.2 && now > AU.next.horn) {
      tone('sawtooth', 150, 150, now + 0.02, 1.7, 0.1, 520); tone('sawtooth', 185, 185, now + 0.02, 1.7, 0.07, 520);
      AU.next.horn = now + 20 + Math.random() * 20; AU.fired.horn++;
    }
    if (!night && !rain && green > 0.12 && z >= 0.25 && now > AU.next.bird) {
      const f = 2400 + Math.random() * 1400, k = 2 + (Math.random() * 3 | 0);
      for (let i = 0; i < k; i++) tone('sine', f, f * (1.15 + Math.random() * 0.3), now + 0.02 + i * 0.13, 0.09, 0.05 * Math.min(1, green * 2.5));
      AU.next.bird = now + 1.5 + Math.random() * 4; AU.fired.bird++;
    }
    if (night && green > 0.1 && z >= 0.25 && now > AU.next.bug) {
      for (let i = 0; i < 7; i++) tone('sine', 4200, 4200, now + 0.02 + i * 0.045, 0.03, 0.03 * Math.min(1, green * 2.5));
      AU.next.bug = now + 0.7 + Math.random() * 1.2; AU.fired.bug++;
    }
  }
  function setSound(on) {
    const b = $('bSound');
    if (MUTE) { b.textContent = '声音：已静音'; b.disabled = true; return; }
    if (on && !AU.ctx && !auStart()) { b.textContent = '声音：不支持'; return; }
    AU.on = on; b.textContent = '声音：' + (on ? '开' : '关'); b.classList.toggle('on', on);
    if (!AU.ctx) return;
    const a = AU.ctx;
    if (on) { a.resume(); AU.master.gain.setTargetAtTime(0.85, a.currentTime, 0.3); auTick(); }
    else { AU.master.gain.setTargetAtTime(0, a.currentTime, 0.15); setTimeout(() => { if (!AU.on) a.suspend(); }, 700); }
  }
  function auLevel() {
    if (!AU.an) return null;
    const d = new Float32Array(AU.an.fftSize); AU.an.getFloatTimeDomainData(d); let s = 0; for (let i = 0; i < d.length; i++) s += d[i] * d[i];
    return Math.sqrt(s / d.length);
  }

  // ---------- 界面 ----------
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function renderList() {
    const q = $('q').value.trim().toLowerCase(), rows = [];
    for (const p of PL) {
      if (cat === 'fav') { if (!fav.has(p.id)) continue; }
      else if (cat === 'all') { if (p.cat === 'mtr' && !q) continue; }
      else if (p.cat !== cat) continue;
      if (q && !(p.zh + ' ' + p.en + ' ' + (p.note || '')).toLowerCase().includes(q)) continue;
      rows.push('<button class="row' + (p === sel ? ' on' : '') + '" data-id="' + p.id + '"><b>' + (fav.has(p.id) ? '♥ ' : '') + esc(lang === 'en' ? p.en : p.zh) + '</b><span>' + esc(lang === 'en' ? p.zh : p.en) + ' · ' + CATS[p.cat] + '</span></button>');
    }
    $('list').innerHTML = rows.join('') || '<div class="empty">没找到。换个词试试，比如「码头」「公园」「旺角」。</div>';
  }
  function setMtr(on) { mtrOn = on; $('bMtr').textContent = '地铁：' + (on ? '开' : '关'); $('bMtr').classList.toggle('on', on); }
  function select(id, noFly) {
    const p = typeof id === 'string' ? PL.find(o => o.id === id) : id;
    sel = p || null;
    if (!p) { $('card').hidden = true; renderList(); return; }
    if (p.cat === 'mtr') setMtr(true);
    $('cName').textContent = lang === 'en' ? p.en : p.zh; $('cSub').textContent = (lang === 'en' ? p.zh : p.en) + ' · ' + CATS[p.cat]; $('cNote').textContent = p.note || '';
    $('cFav').textContent = fav.has(p.id) ? '♥ 已收藏' : '♡ 收藏'; $('card').hidden = false;
    renderList(); const row = $('list').querySelector('.row.on'); if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
    if (!noFly) flyTo(p);
    if (cw < 760) document.body.classList.remove('open');
  }
  function stopTour() { tour = null; $('bTour').textContent = '▶ 带我走走'; $('bTour').classList.remove('on'); }
  function initUI() {
    $('chips').innerHTML = [['all', '全部']].concat(Object.keys(CATS).filter(k => k !== 'all').map(k => [k, CATS[k]]), [['fav', '♥ 收藏']])
      .map(c => '<button class="chip' + (c[0] === cat ? ' on' : '') + '" data-c="' + c[0] + '">' + c[1] + '</button>').join('');
    $('chips').onclick = e => { const b = e.target.closest('.chip'); if (!b) return; cat = b.dataset.c; for (const c of $('chips').children) c.classList.toggle('on', c === b); if (cat === 'mtr') setMtr(true); renderList(); };
    $('q').oninput = renderList;
    $('list').onclick = e => { const b = e.target.closest('.row'); if (b) { stopTour(); select(b.dataset.id); } };
    $('cClose').onclick = () => select(null);
    $('cFav').onclick = () => { if (!sel) return; fav.has(sel.id) ? fav.delete(sel.id) : fav.add(sel.id); try { localStorage.setItem('phk_fav', JSON.stringify([...fav])); } catch (e) { } select(sel, true); };
    $('bIn').onclick = () => zoomAt(cw / 2, ch / 2, 1.5); $('bOut').onclick = () => zoomAt(cw / 2, ch / 2, 1 / 1.5);
    $('bAll').onclick = () => { stopTour(); fitAll(); };
    $('bTour').onclick = () => { if (tour) { stopTour(); return; } tour = { i: -1, next: T }; $('bTour').textContent = '■ 停下'; $('bTour').classList.add('on'); };
    $('bSky').onclick = () => { skyMode = skyMode === 'auto' ? 'day' : skyMode === 'day' ? 'night' : 'auto'; updateSky(); };
    $('bRain').onclick = () => { rainMode = rainMode === 'auto' ? 'on' : rainMode === 'on' ? 'off' : 'auto'; updateSky(); };
    $('bLang').onclick = () => { lang = lang === 'zh' ? 'en' : 'zh'; $('bLang').textContent = '标签：' + (lang === 'zh' ? '中文' : 'EN'); renderList(); if (sel) select(sel, true); };
    $('bMtr').onclick = () => setMtr(!mtrOn);
    $('bSound').onclick = () => setSound(!AU.on);
    $('bPanel').onclick = () => document.body.classList.toggle('open');
    // 拖动、双指缩放、滚轮
    const pts = new Map(); let moved = 0, pinch = 0;
    cv.addEventListener('pointerdown', e => { cv.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]); if (pts.size === 1) moved = 0; pinch = 0; });
    cv.addEventListener('pointermove', e => {
      const p = pts.get(e.pointerId); if (!p) return;
      const dx = e.clientX - p[0], dy = e.clientY - p[1]; p[0] = e.clientX; p[1] = e.clientY; moved += Math.abs(dx) + Math.abs(dy);
      if (pts.size === 1) { if (moved > 6) { view.u -= dx / view.z; view.v -= dy / view.z; fly = null; if (tour) stopTour(); clampView(); } }
      else if (pts.size === 2) {
        const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (pinch) zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, d / pinch); pinch = d; moved = 99;
      }
    });
    const up = e => {
      if (!pts.has(e.pointerId)) return; pts.delete(e.pointerId); pinch = 0;
      if (moved > 6 || e.type === 'pointercancel') return;
      const x = e.clientX, y = e.clientY;
      for (let i = hitBoxes.length - 1; i >= 0; i--) { const b = hitBoxes[i]; if (x >= b[0] && x <= b[0] + b[2] && y >= b[1] && y <= b[1] + 28) { stopTour(); select(b[3]); return; } }
      if (mtrOn && MTR) { let best = null, bd = 16; for (const p of MTR.st) { const s = scr(p.xr, p.yr, p.gz), d = Math.hypot(s[0] - x, s[1] - y); if (d < bd) { bd = d; best = p; } } if (best) { stopTour(); select(best); } }
    };
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    cv.addEventListener('wheel', e => { e.preventDefault(); zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.0016))); }, { passive: false });
    window.addEventListener('keydown', e => { if (e.target === $('q')) return; if (e.key === 'Escape') { select(null); stopTour(); } keys[e.key.length === 1 ? e.key.toLowerCase() : e.key] = true; });
    window.addEventListener('keyup', e => { keys[e.key.length === 1 ? e.key.toLowerCase() : e.key] = false; });
    window.addEventListener('blur', () => { for (const k in keys) keys[k] = false; });
    window.addEventListener('resize', resize);
  }

  // ---------- 启动 ----------
  let ready = false;
  async function boot() {
    initUI(); setSound(false); startWorker();
    const [, lines, mtr] = await Promise.all([core.init(), fetch('data/lines.json').then(r => r.json()), fetch('data/mtr.json').then(r => r.json())]);
    const m = core.meta; LMS = core.LM; LINES = lines;
    const cs = [[0, 0], [m.W, 0], [0, m.H], [m.W, m.H]].map(c => core.rot(c[0], c[1]));
    UMIN = Math.min(...cs.map(c => c[0])); UMAX = Math.max(...cs.map(c => c[0]));
    VMIN = Math.min(...cs.map(c => -c[1] * KV)) - m.hmax * KH; VMAX = Math.max(...cs.map(c => -c[1] * KV));
    resize();
    // 地点：经纬度 → 地图坐标，带上地面高度
    for (const p of PL) { p.x = (p.lon - m.lon0) * m.kx; p.y = (p.lat - m.lat0) * m.ky; }
    MTR = { lines: [], st: [] };
    mtr.lines.forEach(l => MTR.lines.push({
      col: l.col, zh: l.zh, en: l.en, segs: l.p.map(f => {
        const out = []; let lx = 0, ly = 0;
        for (let i = 0; i < f.length; i += 2) {
          const x = f[i], y = f[i + 1]; if (i && i < f.length - 2 && Math.hypot(x - lx, y - ly) < 30) continue; lx = x; ly = y;
          const r = core.rot(x, y); out.push(r[0], -r[1] * KV - core.hAt(x, y) * KH);
        }
        return out;
      })
    }));
    mtr.st.forEach((s, i) => {
      if (!s.zh || !s.en || !/[\u4e00-\u9fff]/.test(s.zh) || s.zh === '荃湾') return;
      const ls = s.l.map(k => mtr.lines[k]);
      const p = { id: 'mtr_' + i, zh: s.zh + '站', en: s.en + ' Station', cat: 'mtr', x: s.x, y: s.y, h: 0, p: 3, col: ls[0] ? ls[0].col : '#888', x2: s.l.length > 1, note: '港铁 ' + ls.map(l => l.zh).join('、') + (s.l.length > 1 ? '（转车站）' : '') };
      PL.push(p); MTR.st.push(p);
    });
    for (const p of PL) { const r = core.rot(p.x, p.y); p.xr = r[0]; p.yr = r[1]; p.gz = core.hAt(p.x, p.y); p.far = p.x < 26000 || p.x > 44000 || p.y < 9000 || p.y > 24000; }
    WHEEL = PL.find(p => p.id === 'wheel') || null;
    // 渡轮、电车、山顶缆车、昂坪缆车、跑道
    lines.ferry.forEach((f, i) => { const p = mkPath(f.p); if (p.len < 300) return; const star = /尖沙咀/.test(f.n); ferries.push({ p, star, sp: star ? 14 : 22, off: hash(i, 5) * p.len * 2 }); });
    lines.tram.forEach((f, i) => { const p = mkPath(f); if (p.len < 140) return; for (let k = 0; k < Math.max(1, Math.round(p.len / 650)); k++) trams.push({ p, off: hash(i, k) * p.len * 2, sp: 9 + hash(i, k + 9) * 3, c: TC[hash(i, k + 3) * 6 | 0] }); });
    lines.tram.forEach((f, i) => {
      const p = mkPath(f); if (p.len < 300) return;
      for (let d = 140 + hash(i, 77) * 120; d < p.len - 60; d += 330) {
        const a = along(p, d), x = a[0] + a[3] * 3.4, y = a[1] - a[2] * 3.4;
        if (tstops.some(q => Math.hypot(q.x - x, q.y - y) < 170)) continue;
        const r = core.rot(x, y), dd = core.rot(a[2], a[3]);
        tstops.push({ x, y, xr: r[0], yr: r[1], dx: dd[0], dy: dd[1], h: core.hAt(x, y) });
      }
    });
    lines.peak.forEach((f, i) => { const p = mkPath(f); if (p.len > 120) peaks.push({ p, off: i * 50, sp: 6, c: [138, 42, 42] }); });
    (lines.cable || []).forEach((f, i) => {
      const p = mkPath(f); if (p.len < 300) return; for (const q of p.P) q[3] = core.hAt(q[0], q[1]) + 38;
      for (let k = 0; k < Math.max(2, Math.round(p.len / 350)); k++) cables.push({ p, off: k * 2 * p.len / Math.max(2, Math.round(p.len / 350)) + i * 40, sp: 6 });
    });
    runways = (lines.runway || []).filter(r => r[0] < 20000);
    // 起始位置
    if (Q.get('night') === '1') skyMode = 'night'; else if (Q.get('night') === '0') skyMode = 'day';
    if (Q.get('rain') === '1') rainMode = 'on'; else if (Q.get('rain') === '0') rainMode = 'off';
    if (Q.get('mtr') === '1') setMtr(true);
    if (Q.get('lang') === 'en') { lang = 'en'; $('bLang').textContent = '标签：EN'; }
    const at = PL.find(p => p.id === (Q.get('at') || 'pier7')) || PL[0];
    view.z = +Q.get('z') || (cw < 760 ? 0.9 : 1.25); view.u = at.xr - sideOff() / view.z; view.v = -at.yr * KV - (at.gz + at.h * 0.5) * KH;
    if (Q.get('at') === 'all') { view.z = ZFIT; view.u = (UMIN + UMAX) / 2 - sideOff() / ZFIT; view.v = (VMIN + VMAX) / 2; }
    clampView(); updateSky(); renderList(); weather();
    setInterval(updateSky, 20000); setInterval(weather, 900000); setInterval(auTick, 500);
    ready = true; $('loading').hidden = true;
  }
  window.PHK = {
    view, stat, cache, core,
    flyTo: (id, z, ms) => { const p = PL.find(o => o.id === id); if (p) flyTo(p, z, ms); return !!p; },
    select: id => select(id), fitAll, places: () => PL,
    sky: m => { skyMode = m; updateSky(); }, rain: v => { rainMode = v === true ? 'on' : v === false ? 'off' : v; updateSky(); },
    mtr: setMtr, sound: setSound, tour: on => { if (!!tour !== !!on) $('bTour').onclick(); },
    manual: on => { manual = on; }, tick: t => step(t),
    idle: () => ready && !pend.size && !wantN && !finePend && !fly,
    audio: { level: auLevel, state: () => ({ on: AU.on, ctx: AU.ctx ? AU.ctx.state : 'none', mix: AU.mix, fired: AU.fired, test: AUDIOTEST, mute: MUTE }) },
    info: () => ({ z: +view.z.toFixed(3), u: Math.round(view.u), v: Math.round(view.v), night, rain, cached: cache.size, pend: pend.size, want: wantN, fineLoad: finePend, flying: !!fly, tiles: viewT.length, ...stat })
  };
  boot().catch(err => { console.error(err); $('loading').textContent = '地图数据没载入成功：' + err.message + '（要用本地服务器打开，不能直接双击文件）'; });
  requestAnimationFrame(loop);
})();
