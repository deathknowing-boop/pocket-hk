// 口袋香港 Pocket HK —— 斜视角像素地图渲染器
// 世界坐标：米，x 向东、y 向北。先绕 TH 旋转得到 (xr, yr)，再压扁成屏幕：
//   U = xr,  V = -yr*KV - 高度*KH      （U、V 是「1 像素 = 1 米」时的屏幕坐标）
// 画面按 512px 分块、分 4 级精度懒渲染并缓存；放大时用最近邻插值出像素感。
(() => {
  'use strict';
  const Q = new URLSearchParams(location.search);
  const TH = (+(Q.get('rot') ?? 35)) * Math.PI / 180, CT = Math.cos(TH), ST = Math.sin(TH);
  const KV = 0.55, KH = 0.8, CH = 512, LV = [1, 0.5, 0.25, 0.125], BASE = 3;
  const SEA = 0, LAND = 1, GRASS = 2, WOOD = 3, ROAD1 = 4, ROAD2 = 5, WALK = 6, PITCH = 7, SAND = 8, WATER = 9, PIER = 10, RAIL = 11, FOG = 255;

  const $ = id => document.getElementById(id);
  const cv = $('map'), g = cv.getContext('2d');
  let WM = 0, HM = 0, GW = 0, GH = 0, G = null;      // 世界尺寸（米）、地面分类图
  let B = [], grid = new Map(), UMIN = 0, UMAX = 0, VMIN = 0, VMAX = 0;
  const GC = 256;
  let trams = [], ferries = [], wheel = null;
  const view = { u: 0, v: 0, z: 1.5 };
  let night = false, dusk = false, rain = false, modeSel = Q.get('night') === '1' ? 'night' : Q.get('night') === '0' ? 'day' : 'auto';
  let rainSel = Q.get('rain') === '1';
  let lang = 'zh', sel = null, cat = 'all', kw = '', tour = null, fly = null;
  let favs = new Set(JSON.parse(localStorage.getItem('phk_fav') || '[]'));
  const stat = { rendered: 0, lastMs: 0, queue: 0 };

  const hash = (a, b) => {
    let n = Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  };
  const hex = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  const rot = (x, y) => [x * CT - y * ST, x * ST + y * CT];
  const unrot = (xr, yr) => [xr * CT + yr * ST, -xr * ST + yr * CT];
  const cls = (x, y) => {
    const gx = x * 0.5 | 0, gy = (HM - y) * 0.5 | 0;
    return (x < 0 || y < 0 || gx >= GW || gy >= GH || y > HM) ? FOG : G[gy * GW + gx];
  };

  // ---------- 调色板 ----------
  const GROUND = ['#4a93b4', '#d8d0bd', '#a3cf72', '#5d9c50', '#9a9891', '#bdb8ab', '#cdc3a8', '#7fc67c', '#ecdba2', '#72b9d8', '#b89a78', '#7b736c'].map(hex);
  const GAMP = [10, 8, 12, 22, 6, 6, 8, 6, 10, 8, 10, 8];
  const NIGHTG = GROUND.map((c, i) => i === ROAD1 ? [112, 92, 60] : i === ROAD2 ? [66, 62, 66] : [c[0] * 0.26 | 0, c[1] * 0.31 | 0, c[2] * 0.48 | 0]);
  const FOGC = [233, 238, 240], FOGN = [14, 20, 36];
  const WALLS = [
    ['#ead9b6', '#e6c4a8', '#cfd9c3', '#dcc8d8', '#c8d7e0', '#efe6cf', '#e0b9a0'],
    ['#ece4d1', '#f1dbc6', '#d9e4e7', '#e8d5da', '#e3e6c9', '#f3ead8', '#d6dcea'],
    ['#7db1c9', '#689fbb', '#8ec3bf', '#5f8fb4', '#98a8ca', '#6fb0a8', '#86a0b0'],
    ['#d3b68e', '#c9906c', '#d9c9a8', '#b9c4b0'],
    ['#bba78d', '#a9b6b0', '#c4b59a']
  ].map(a => a.map(hex));
  const ROOFS = [
    ['#b8b2a6', '#c2b7a2', '#a9aeb0', '#b4877a', '#8fae9a', '#c8c1b4'],
    ['#cbc4b6', '#c0bcb2', '#d2cbbb', '#bdb4a8'],
    ['#b9c8d0', '#a8bcc8', '#c4d2d4', '#9fb3c2'],
    ['#a9b2a0', '#b58d74', '#c4b79c', '#93a8a4'],
    ['#7fae9a', '#8aa4b4', '#b9a184']
  ].map(a => a.map(hex));
  const rgb = (c, f) => 'rgb(' + (c[0] * f | 0) + ',' + (c[1] * f | 0) + ',' + (c[2] * f | 0) + ')';
  const rgbN = (c, f) => 'rgb(' + (c[0] * f * 0.27 | 0) + ',' + (c[1] * f * 0.31 | 0) + ',' + (c[2] * f * 0.5 | 0) + ')';

  // ---------- 载入 ----------
  async function load() {
    const img = new Image(); img.src = 'data/ground.png';
    const [city] = await Promise.all([fetch('data/city.json').then(r => r.json()), img.decode()]);
    GW = img.width; GH = img.height; WM = city.W; HM = city.H;
    const c = document.createElement('canvas'); c.width = GW; c.height = GH;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
    G = new Uint8Array(GW * GH);
    for (let y0 = 0; y0 < GH; y0 += 512) {           // 分条读，省内存
      const hh = Math.min(512, GH - y0), d = x.getImageData(0, y0, GW, hh).data;
      for (let i = 0, o = y0 * GW, n = GW * hh; i < n; i++) G[o + i] = Math.round(d[i * 4] / 20);
    }
    c.width = c.height = 1;
    const kx = city.kx, ky = city.ky, [lat0, lon0] = city.bbox;
    for (const p of PLACES) { p.x = (p.lon - lon0) * kx; p.y = (p.lat - lat0) * ky; [p.xr, p.yr] = rot(p.x, p.y); }

    // 建筑：转到旋转坐标，统一成逆时针
    for (let id = 0; id < city.b.length; id++) {
      const [h, mh, kind, pts] = city.b[id], n = pts.length >> 1;
      const X = new Float32Array(n), Y = new Float32Array(n);
      let a = 0, cx = 0, cy = 0, x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
      for (let i = 0; i < n; i++) {
        const r = rot(pts[i * 2] * 0.5, pts[i * 2 + 1] * 0.5); X[i] = r[0]; Y[i] = r[1];
        cx += r[0]; cy += r[1];
        if (r[0] < x0) x0 = r[0]; if (r[0] > x1) x1 = r[0]; if (r[1] < y0) y0 = r[1]; if (r[1] > y1) y1 = r[1];
      }
      for (let i = 0; i < n; i++) { const j = (i + 1) % n; a += X[i] * Y[j] - X[j] * Y[i]; }
      if (a < 0) { X.reverse(); Y.reverse(); }
      const hs = hash(id, 77);
      B.push({ id, n, X, Y, h, mh, kind, area: Math.abs(a) / 2, cx: cx / n, cy: cy / n, x0, x1, y0, y1, k: (y0 + cy / n) / 2,
        wc: WALLS[kind][hs * WALLS[kind].length | 0], rc: ROOFS[kind][hash(id, 91) * ROOFS[kind].length | 0] });
    }
    // 地标高度兜底：数据里没标高度的著名高楼，按地点清单补
    for (const p of PLACES) {
      let best = null, top = 0;
      for (const b of B) {
        const d = Math.hypot(b.cx - p.xr, b.cy - p.yr);
        if (d < 55) { if (b.mh === 0 && (!best || b.area > best.area)) best = b; if (b.h > top) top = b.h; }
      }
      if (p.cat === 'lm' && p.h > 150 && best && top < p.h * 0.6) { best.h = p.h; best.kind = 2; best.wc = WALLS[2][p.id.length % 7]; best.rc = ROOFS[2][0]; top = p.h; }
      p.lh = Math.min(p.h, top || 8);
    }
    UMIN = 1e9; UMAX = -1e9; VMIN = 1e9; VMAX = -1e9;
    for (const [x, y] of [[0, 0], [WM, 0], [0, HM], [WM, HM]]) {
      const r = rot(x, y); UMIN = Math.min(UMIN, r[0]); UMAX = Math.max(UMAX, r[0]);
      VMIN = Math.min(VMIN, -r[1] * KV - 500 * KH); VMAX = Math.max(VMAX, -r[1] * KV);
    }
    for (const b of B) {
      const L = b.mh ? 0 : Math.min(b.h, 150) * 0.6; b.sl = L;
      b.u0 = b.x0; b.u1 = b.x1 + L * 0.6; b.v0 = -b.y1 * KV - b.h * KH - 8; b.v1 = -b.y0 * KV;
      for (let gu = Math.floor((b.u0 - UMIN) / GC); gu <= Math.floor((b.u1 - UMIN) / GC); gu++)
        for (let gv = Math.floor((b.v0 - VMIN) / GC); gv <= Math.floor((b.v1 - VMIN) / GC); gv++) {
          const key = gu * 4096 + gv; let a = grid.get(key); if (!a) grid.set(key, a = []); a.push(b);
        }
    }
    // 会动的东西
    const mkPath = flat => {
      const P = []; let len = 0;
      for (let i = 0; i < flat.length; i += 2) {
        const x = flat[i], y = flat[i + 1];
        if (x < 20 || y < 20 || x > WM - 20 || y > HM - 20) { if (P.length > 1) break; P.length = 0; len = 0; continue; }
        if (P.length) len += Math.hypot(x - P[P.length - 1][0], y - P[P.length - 1][1]);
        P.push([x, y, len]);
      }
      return { P, len };
    };
    const TC = ['#2f6b4f', '#a8322d', '#2c5c8f', '#d9a02b', '#5b3f7a', '#2f6b4f'].map(hex);
    city.tram.forEach((f, i) => {
      const p = mkPath(f); if (p.len < 140) return;
      for (let k = 0, n = Math.ceil(p.len / 650); k < n; k++) trams.push({ path: p, off: hash(i, k) * p.len * 2, sp: 9 + hash(i, k + 9) * 3, c: TC[hash(i, k + 3) * TC.length | 0], L: 9, Wd: 2.6, H: 4.6 });
    });
    city.peak.forEach((f, i) => { const p = mkPath(f); if (p.len > 120) trams.push({ path: p, off: i * 50, sp: 6, c: hex('#8a2a2a'), L: 12, Wd: 3, H: 3.5 }); });
    city.ferry.forEach((f, i) => {
      const p = mkPath(f.p); if (p.len < 300) return;
      const star = /尖沙咀/.test(f.n);
      ferries.push({ path: p, off: hash(i, 5) * p.len * 2, sp: star ? 14 : 22, star, n: f.n });
    });
    wheel = PLACES.find(p => p.id === 'wheel');
  }

  // 路径上取点：d 来回走
  function along(path, d) {
    const L = path.len; d = ((d % (2 * L)) + 2 * L) % (2 * L); const back = d > L; if (back) d = 2 * L - d;
    const P = path.P; let lo = 0, hi = P.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (P[m][2] <= d) lo = m; else hi = m; }
    const a = P[lo], b = P[hi], t = (d - a[2]) / Math.max(1e-6, b[2] - a[2]);
    let dx = b[0] - a[0], dy = b[1] - a[1]; const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l; if (back) { dx = -dx; dy = -dy; }
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, dx, dy];
  }

  // ---------- 画一栋楼（块渲染和动态层共用）：坐标 = (xr*s, -yr*KV*s - h*KH*s) ----------
  function block(c, s, b, nt, plain) {
    const n = b.n, X = b.X, Y = b.Y, hb = b.mh * KH * s, ht = b.h * KH * s, H = ht - hb, kv = KV * s;
    const col = nt ? rgbN : rgb;
    if (H > 0.6) {
      const fh = Math.max(3.3 * KH * s, 2.4), glass = b.kind === 2;
      for (let i = 0; i < n; i++) {
        const j = i + 1 === n ? 0 : i + 1, dx = X[j] - X[i];
        if (dx <= 0.01) continue;
        const dy = Y[j] - Y[i], len = Math.hypot(dx, dy), nx = dy / len;
        const x1 = X[i] * s, y1 = -Y[i] * kv, x2 = X[j] * s, y2 = -Y[j] * kv;
        c.fillStyle = col(b.wc, 0.84 - 0.16 * nx);
        c.beginPath(); c.moveTo(x1, y1 - hb); c.lineTo(x2, y2 - hb); c.lineTo(x2, y2 - ht); c.lineTo(x1, y1 - ht); c.closePath(); c.fill();
        if (plain || H < 5) continue;
        const wpx = x2 - x1, cols = Math.max(1, Math.floor(len / 4.2)), cw = wpx / cols;
        if (!nt) {
          c.beginPath();
          for (let k = fh; k < H - 1; k += fh) { c.moveTo(x1, y1 - hb - k); c.lineTo(x2, y2 - hb - k); }
          c.strokeStyle = glass ? 'rgba(255,255,255,.3)' : 'rgba(60,50,60,.2)'; c.lineWidth = glass ? Math.max(1, fh * 0.35) : 1; c.stroke();
          if (s >= 1 && cw >= 3) {
            c.beginPath();
            for (let q = 1; q < cols; q++) { const t = q / cols, x = x1 + wpx * t, y = y1 + (y2 - y1) * t; c.moveTo(x, y - hb); c.lineTo(x, y - ht); }
            c.strokeStyle = 'rgba(40,40,60,.13)'; c.lineWidth = 1; c.stroke();
          }
        } else if (cw >= 1.6) {
          const lit = b.kind === 1 ? 0.24 : b.kind === 2 ? 0.13 : 0.17, ws = Math.max(1, Math.min(2, fh * 0.5));
          for (let k = fh * 0.4, r = 0; k < H - 1; k += fh, r++) for (let q = 0; q < cols; q++) {
            const hv = hash(b.id * 31 + i * 7 + q, r);
            if (hv > lit) continue;
            const t = (q + 0.5) / cols;
            c.fillStyle = hv < lit * 0.12 ? '#a8e4ff' : hv < lit * 0.5 ? '#ffe9a8' : '#ffc76a';
            c.fillRect(x1 + wpx * t - ws / 2, y1 + (y2 - y1) * t - hb - k - ws, ws, ws);
          }
        }
      }
    }
    c.beginPath();
    for (let i = 0; i < n; i++) { const x = X[i] * s, y = -Y[i] * kv - ht; i ? c.lineTo(x, y) : c.moveTo(x, y); }
    c.closePath(); c.fillStyle = col(b.rc, 1); c.fill();
    if (s >= 0.5 && !plain) { c.strokeStyle = col(b.rc, 0.78); c.lineWidth = 1; c.stroke(); }
    // 高楼顶上的机房
    if (!plain && s >= 0.5 && b.h > 45 && b.area > 260 && !b.top) {
      if (!b.pent) {
        const k = 0.42, PX = new Float32Array(n), PY = new Float32Array(n);
        for (let i = 0; i < n; i++) { PX[i] = b.cx + (X[i] - b.cx) * k; PY[i] = b.cy + (Y[i] - b.cy) * k; }
        b.pent = { id: b.id + 9, n, X: PX, Y: PY, mh: b.h, h: b.h + Math.min(10, 3 + b.h * 0.04), kind: b.kind, wc: b.wc, rc: b.rc, top: 1, area: 0, cx: b.cx, cy: b.cy };
      }
      block(c, s, b.pent, nt, true);
    }
  }

  function tree(c, x, y, s, r, nt) {
    x = Math.round(x); y = Math.round(y);
    const d = nt ? '#12301f' : r < 0.5 ? '#3f7d3c' : '#4a8a40', m = nt ? '#1a4029' : r < 0.3 ? '#6bb05a' : '#7cbf5f';
    if (s >= 1) {
      const w = 5 + (r * 3 | 0);
      c.fillStyle = nt ? '#1c1a22' : '#6b5138'; c.fillRect(x, y - 3, 1, 3);
      c.fillStyle = d; c.fillRect(x - (w >> 1), y - 3 - w + 1, w, w - 1); c.fillRect(x - (w >> 1) + 1, y - 3 - w, w - 2, w + 1);
      c.fillStyle = m; c.fillRect(x - (w >> 1) + 1, y - 3 - w + 1, w - 3, w - 4);
    } else {
      c.fillStyle = d; c.fillRect(x - 1, y - 4, 3, 3);
      c.fillStyle = m; c.fillRect(x - 1, y - 4, 2, 1);
    }
  }

  // ---------- 渲染一个块 ----------
  let stamp = 1;
  function renderChunk(l, cx, cy, nt) {
    const t0 = performance.now(), s = LV[l];
    const c = document.createElement('canvas'); c.width = c.height = CH;
    const x = c.getContext('2d');
    // 地面：逐像素反投影查分类
    const im = x.createImageData(CH, CH), D = im.data, pal = nt ? NIGHTG : GROUND, fog = nt ? FOGN : FOGC;
    const iu = 1 / s, iv = 1 / (s * KV);
    const p1 = new Uint8Array(CH), p2 = new Uint8Array(CH);
    for (let py = -2; py < CH; py++) {
      const Yp = cy * CH + py, yr = -Yp * iv;
      for (let px = 0; px < CH; px++) {
        const Xp = cx * CH + px, xr = Xp * iu;
        const wx = xr * CT + yr * ST, wy = -xr * ST + yr * CT;
        let k = cls(wx, wy);
        const e = Math.min(wx, WM - wx, wy, HM - wy);
        const nz = hash(Xp, Yp + l * 7919);
        if (k !== FOG && e < 140 && nz > e / 140) k = FOG;
        const up1 = p1[px], up2 = p2[px]; p2[px] = up1; p1[px] = k;
        if (py < 0) continue;
        const o = (py * CH + px) * 4;
        let r, gg, b;
        if (k === FOG) { r = fog[0]; gg = fog[1]; b = fog[2]; }
        else {
          const c0 = pal[k], a = (nz - 0.5) * GAMP[k] * (nt ? 0.5 : 1);
          r = c0[0] + a; gg = c0[1] + a; b = c0[2] + a;
          if (k === SEA || k === WATER) {
            if (up1 !== k && up1 !== FOG && up1 !== SEA && up1 !== WATER) { r = nt ? 30 : 104; gg = nt ? 32 : 100; b = nt ? 44 : 96; }       // 堤岸立面
            else if (up2 !== k && up2 !== FOG && up2 !== SEA && up2 !== WATER) { r += nt ? 14 : 70; gg += nt ? 18 : 60; b += nt ? 26 : 45; } // 岸边浪花
            else if (((Yp * 5 + (Xp >> 2) * 3) % 19 < 2) && hash(Xp >> 3, Yp) < 0.3) { r += nt ? 10 : 34; gg += nt ? 14 : 30; b += nt ? 22 : 24; } // 波纹
            else if (hash(Xp >> 5, Yp >> 4) < 0.5) { r -= 5; gg -= 4; b -= 2; }
          } else if (k === WOOD) { if (hash(Xp >> 1, Yp >> 1) < 0.4) { r -= nt ? 5 : 20; gg -= nt ? 6 : 18; b -= nt ? 4 : 12; } }
          else if (k === PITCH) { if (((Xp + Yp * 2) >> 3) & 1) { r += 8; gg += 10; b += 6; } }
          else if (k === ROAD1 && nt) { if (hash(Xp >> 1, Yp >> 1) < 0.18) { r += 80; gg += 60; b += 20; } }   // 路灯
        }
        D[o] = r; D[o + 1] = gg; D[o + 2] = b; D[o + 3] = 255;
      }
    }
    x.putImageData(im, 0, 0);
    // 收集建筑
    const U0 = cx * CH / s, U1 = (cx + 1) * CH / s, V0 = cy * CH / s, V1 = (cy + 1) * CH / s;
    const list = []; const st = ++stamp;
    for (let gu = Math.floor((U0 - UMIN) / GC); gu <= Math.floor((U1 - UMIN) / GC); gu++)
      for (let gv = Math.floor((V0 - VMIN) / GC); gv <= Math.floor((V1 - VMIN) / GC); gv++) {
        const a = grid.get(gu * 4096 + gv); if (!a) continue;
        for (const b of a) { if (b.st === st) continue; b.st = st; if (b.u1 < U0 || b.u0 > U1 || b.v1 < V0 || b.v0 > V1) continue; list.push(b); }
      }
    x.setTransform(1, 0, 0, 1, -cx * CH, -cy * CH);
    // 影子：一次填充求并集（所有子路径同向）
    if (s >= 0.25) {
      x.beginPath();
      const kv = KV * s;
      for (const b of list) {
        const L = b.sl; if (L < 3) continue;
        const ox = L * 0.6 * s, oy = -L * 0.35 * kv, n = b.n, X = b.X, Y = b.Y;
        for (let i = 0; i < n; i++) {
          const j = i + 1 === n ? 0 : i + 1;
          const x1 = X[i] * s, y1 = -Y[i] * kv, x2 = X[j] * s, y2 = -Y[j] * kv;
          if ((x2 - x1) * oy - (y2 - y1) * ox > 0) { x.moveTo(x1, y1); x.lineTo(x2, y2); x.lineTo(x2 + ox, y2 + oy); x.lineTo(x1 + ox, y1 + oy); }
          else { x.moveTo(x1, y1); x.lineTo(x1 + ox, y1 + oy); x.lineTo(x2 + ox, y2 + oy); x.lineTo(x2, y2); }
          x.closePath();
        }
      }
      x.fillStyle = nt ? 'rgba(0,0,10,.3)' : 'rgba(30,40,80,.2)'; x.fill();
    }
    // 树
    if (s >= 0.5) {
      const T = s >= 1 ? 8 : 11, yr0 = -V1 / KV - 12, yr1 = -V0 / KV + 4;
      for (let gi = Math.floor(U0 / T) - 1; gi <= Math.ceil(U1 / T); gi++)
        for (let gj = Math.floor(yr0 / T); gj <= Math.ceil(yr1 / T); gj++) {
          const r = hash(gi, gj), xr = (gi + hash(gi + 99, gj)) * T, yr = (gj + hash(gi, gj + 99)) * T;
          const w = unrot(xr, yr), k = cls(w[0], w[1]);
          if ((k === WOOD && r < 0.8) || (k === GRASS && r < 0.09)) {
            const e = Math.min(w[0], WM - w[0], w[1], HM - w[1]); if (e < 140 && hash(gi + 5, gj + 5) > e / 140) continue;
            list.push({ k: yr, tr: 1, xr, yr, r: hash(gi + 3, gj + 7) });
          }
        }
    }
    list.sort((a, b) => b.k - a.k);
    for (const o of list) o.tr ? tree(x, o.xr * s, -o.yr * KV * s, s, o.r, nt) : block(x, s, o, nt, s < 0.25);
    stat.rendered++; stat.lastMs = performance.now() - t0;
    return c;
  }

  // ---------- 块缓存 ----------
  const cache = new Map(); let tick = 0;
  const ckey = (nt, l, cx, cy) => (nt ? 'n' : 'd') + l + '_' + cx + '_' + cy;
  function drawLevel(l, queue) {
    const s = LV[l], dpr = cv.width / cv.clientWidth, w = cv.width, h = cv.height, zz = view.z * dpr;
    const u0 = Math.max(UMIN, view.u - w / 2 / zz), u1 = Math.min(UMAX, view.u + w / 2 / zz);
    const v0 = Math.max(VMIN, view.v - h / 2 / zz), v1 = Math.min(VMAX, view.v + h / 2 / zz);
    const k = CH / s;
    for (let cy = Math.floor(v0 / k); cy <= Math.floor(v1 / k); cy++) for (let cx = Math.floor(u0 / k); cx <= Math.floor(u1 / k); cx++) {
      const key = ckey(night, l, cx, cy), e = cache.get(key);
      if (!e) { queue.push([l, cx, cy, Math.hypot((cx + 0.5) * k - view.u, (cy + 0.5) * k - view.v)]); continue; }
      e.t = tick;
      const x0 = Math.round((cx * k - view.u) * zz + w / 2), y0 = Math.round((cy * k - view.v) * zz + h / 2);
      const x1 = Math.round(((cx + 1) * k - view.u) * zz + w / 2), y1 = Math.round(((cy + 1) * k - view.v) * zz + h / 2);
      g.drawImage(e.c, x0, y0, x1 - x0, y1 - y0);
    }
  }
  function pump(queue, budget) {
    queue.sort((a, b) => a[3] - b[3]); stat.queue = queue.length;
    const t0 = performance.now();
    for (const [l, cx, cy] of queue) {
      cache.set(ckey(night, l, cx, cy), { c: renderChunk(l, cx, cy, night), t: tick, l });
      if (performance.now() - t0 > budget) break;
    }
    if (cache.size > 110) {
      const a = [...cache].filter(e => e[1].l !== BASE).sort((p, q) => p[1].t - q[1].t);
      for (let i = 0; i < a.length - 80; i++) cache.delete(a[i][0]);
    }
  }
  const pickLevel = () => { for (let l = 0; l < LV.length; l++) if (LV[l] <= view.z * 1.001) return l; return BASE; };

  // ---------- 视图 ----------
  const ZMIN = 0.12, ZMAX = 4;
  function clampView() {
    view.z = Math.min(ZMAX, Math.max(ZMIN, view.z));
    view.u = Math.min(UMAX, Math.max(UMIN, view.u)); view.v = Math.min(VMAX, Math.max(VMIN + 300, view.v));
  }
  function zoomAt(x, y, f) {
    const w = cv.clientWidth, h = cv.clientHeight, uu = view.u + (x - w / 2) / view.z, vv = view.v + (y - h / 2) / view.z;
    view.z = Math.min(ZMAX, Math.max(ZMIN, view.z * f));
    view.u = uu - (x - w / 2) / view.z; view.v = vv - (y - h / 2) / view.z; clampView();
  }
  const scr = (xr, yr, h) => [(xr - view.u) * view.z + cv.clientWidth / 2, (-yr * KV - h * KH - view.v) * view.z + cv.clientHeight / 2];
  function sideOff() { return innerWidth >= 760 ? 170 : 0; }
  function flyTo(p, z, ms) {
    const tz = z || Math.max(view.z, p.h > 150 ? 1 : 1.5);
    fly = { u0: view.u, v0: view.v, z0: view.z, u1: p.xr - sideOff() / tz, v1: -p.yr * KV - p.lh * KH * 0.5, z1: tz, t0: performance.now(), ms: ms || 1400 };
  }

  // ---------- 动态层 ----------
  const hitBoxes = [];
  function box(c, cxr, cyr, dx, dy, L, Wd, h0, h1, wc, rc, s, nt) {
    // 以 (cxr,cyr) 为中心、朝向 (dx,dy)（旋转坐标）的小方盒
    const X = new Float32Array(4), Y = new Float32Array(4), px = -dy, py = dx, a = L / 2, w = Wd / 2;
    [[a, w], [-a, w], [-a, -w], [a, -w]].forEach(([p, q], i) => { X[i] = cxr + dx * p + px * q; Y[i] = cyr + dy * p + py * q; });
    block(c, s, { id: 1, n: 4, X, Y, mh: h0, h: h1, kind: 0, wc, rc, top: 1, area: 0 }, nt, true);
  }
  function drawDynamic(now) {
    const z = view.z, w = cv.clientWidth, h = cv.clientHeight, t = now / 1000;
    g.save(); g.translate(w / 2 - view.u * z, h / 2 - view.v * z);
    const vis = (xr, yr) => { const a = (xr - view.u) * z, b = (-yr * KV - view.v) * z; return Math.abs(a) < w / 2 + 60 && Math.abs(b) < h / 2 + 60; };
    // 渡轮
    for (const f of ferries) {
      const p = along(f.path, f.off + t * f.sp), r = rot(p[0], p[1]), d = rot(p[2], p[3]);
      if (!vis(r[0], r[1]) || cls(p[0], p[1]) !== SEA) continue;
      if (z < 0.3) { g.fillStyle = '#fff'; g.fillRect(r[0] * z - 1, -r[1] * KV * z - 1, 2, 2); continue; }
      g.fillStyle = night ? 'rgba(170,200,255,.25)' : 'rgba(255,255,255,.55)';
      for (let k = 1; k <= 5; k++) { const q = 14 + k * 9, sw = Math.sin(t * 3 + k) * 2; g.fillRect((r[0] - d[0] * q - d[1] * sw) * z, -(r[1] - d[1] * q + d[0] * sw) * KV * z, Math.max(1.5, (6 - k) * 0.5 * z), Math.max(1, z)); }
      const L = f.star ? 34 : 28;
      box(g, r[0], r[1], d[0], d[1], L, 9, 0, 2.5, f.star ? [47, 107, 79] : [235, 235, 230], f.star ? [240, 238, 225] : [228, 110, 60], z, false);
      box(g, r[0] - d[0] * 2, r[1] - d[1] * 2, d[0], d[1], L * 0.62, 6.5, 2.5, 6, [245, 243, 232], f.star ? [47, 107, 79] : [80, 110, 150], z, false);
      if (night) { g.fillStyle = '#ffe9a8'; g.fillRect(r[0] * z - 1, (-r[1] * KV - 4 * KH) * z - 1, 2, 2); }
    }
    // 电车、山顶缆车
    if (z >= 0.45) for (const m of trams) {
      const p = along(m.path, m.off + t * m.sp), r = rot(p[0], p[1]), d = rot(p[2], p[3]);
      if (!vis(r[0], r[1])) continue;
      box(g, r[0], r[1], d[0], d[1], m.L, m.Wd, 0, m.H, m.c, [238, 232, 214], z, false);
      if (night) { g.fillStyle = '#ffe9a8'; g.fillRect(r[0] * z - 1, (-r[1] * KV - 2.5 * KH) * z - 1, 2, 2); }
    }
    // 摩天轮
    if (wheel && z >= 0.35 && vis(wheel.xr, wheel.yr)) {
      const R = 27 * KH * z, x = wheel.xr * z, y = (-wheel.yr * KV - 32 * KH) * z, base = -wheel.yr * KV * z;
      g.strokeStyle = night ? '#9fb4d8' : '#f4f1e8'; g.lineWidth = Math.max(1, z * 0.9);
      g.beginPath(); g.moveTo(x - R * 0.45, base); g.lineTo(x, y); g.lineTo(x + R * 0.45, base); g.stroke();
      g.beginPath(); g.arc(x, y, R, 0, 7);
      for (let i = 0; i < 12; i++) { const a = t * 0.08 + i * Math.PI / 6; g.moveTo(x, y); g.lineTo(x + Math.cos(a) * R, y + Math.sin(a) * R); }
      g.stroke();
      for (let i = 0; i < 12; i++) {
        const a = t * 0.08 + i * Math.PI / 6, q = Math.max(2, 2.2 * z);
        g.fillStyle = night ? (i % 2 ? '#ffe9a8' : '#ff9fb0') : (i % 3 ? '#e9684b' : '#3b7bbd'); g.fillRect(x + Math.cos(a) * R - q / 2, y + Math.sin(a) * R - q / 2, q, q);
      }
    }
    g.restore();
    // 天色
    if (dusk) { g.fillStyle = 'rgba(255,140,70,.13)'; g.fillRect(0, 0, w, h); }
    if (rain) {
      g.fillStyle = night ? 'rgba(10,16,30,.22)' : 'rgba(70,90,120,.2)'; g.fillRect(0, 0, w, h);
      g.strokeStyle = 'rgba(225,238,255,.5)'; g.lineWidth = 1.5; g.beginPath();
      for (let i = 0; i < 170; i++) {
        const sp = 900 + hash(i, 1) * 500, x = (hash(i, 2) * (w + 200) + t * -120) % (w + 200), y = (hash(i, 3) * h + t * sp) % (h + 40) - 20;
        const xx = x < 0 ? x + w + 200 : x; g.moveTo(xx, y); g.lineTo(xx - 5, y + 20);
      }
      g.stroke();
    }
    // 地点标签
    hitBoxes.length = 0;
    const fs = 16; g.font = '600 ' + fs + 'px "PingFang HK","PingFang SC","Microsoft JhengHei",system-ui,sans-serif'; g.textBaseline = 'middle';
    const show = PLACES.filter(p => p === sel || (z >= [0, 0, 0.42, 0.85][p.p] && (cat === 'all' || cat === 'fav' ? (cat === 'all' || favs.has(p.id)) : p.cat === cat)))
      .sort((a, b) => (b === sel) - (a === sel) || a.p - b.p);
    for (const p of show) {
      const [x, y] = scr(p.xr, p.yr, p.lh), [, gy] = scr(p.xr, p.yr, 0);
      if (x < -80 || x > w + 80 || y < -20 || y > h + 60) continue;
      const tx = lang === 'en' ? p.en : p.zh, tw = g.measureText(tx).width + 20, bh = 28, bx = x - tw / 2, by = y - 16 - bh;
      const isSel = p === sel;
      if (!isSel && hitBoxes.some(q => bx < q.x + q.w + 4 && bx + tw + 4 > q.x && by < q.y + q.h + 4 && by + bh + 4 > q.y)) continue;
      g.strokeStyle = night ? 'rgba(255,255,255,.75)' : 'rgba(34,32,48,.75)'; g.lineWidth = 2;
      g.beginPath(); g.moveTo(x, by + bh); g.lineTo(x, Math.max(y, Math.min(gy, y + 26))); g.stroke();
      g.fillStyle = '#222030'; g.fillRect(bx + 3, by + 3, tw, bh);
      g.fillStyle = isSel ? '#ffd84a' : favs.has(p.id) ? '#ffe4ea' : '#fffaf0'; g.fillRect(bx, by, tw, bh);
      g.strokeStyle = '#222030'; g.lineWidth = 2; g.strokeRect(bx, by, tw, bh);
      g.fillStyle = '#222030'; g.fillText(tx, bx + 10, by + bh / 2 + 1);
      hitBoxes.push({ x: bx, y: by, w: tw, h: bh, p });
    }
  }

  // ---------- 主循环 ----------
  const keys = new Set(); let lastT = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - lastT) / 1000); lastT = now; tick++;
    const dpr = Math.min(2, window.devicePixelRatio || 1), cw = cv.clientWidth, ch = cv.clientHeight;
    if (cv.width !== Math.round(cw * dpr) || cv.height !== Math.round(ch * dpr)) { cv.width = Math.round(cw * dpr); cv.height = Math.round(ch * dpr); }
    if (fly) {
      let k = Math.min(1, (now - fly.t0) / fly.ms); const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      const dip = Math.sin(Math.PI * e) * Math.min(0.5, Math.hypot(fly.u1 - fly.u0, fly.v1 - fly.v0) / 6000);
      view.u = fly.u0 + (fly.u1 - fly.u0) * e; view.v = fly.v0 + (fly.v1 - fly.v0) * e;
      view.z = Math.exp(Math.log(fly.z0) + (Math.log(fly.z1) - Math.log(fly.z0)) * e) * (1 - dip);
      if (k >= 1) fly = null;
    }
    if (keys.size) {
      const sp = 520 * dt / view.z;
      if (keys.has('ArrowLeft') || keys.has('a')) view.u -= sp; if (keys.has('ArrowRight') || keys.has('d')) view.u += sp;
      if (keys.has('ArrowUp') || keys.has('w')) view.v -= sp; if (keys.has('ArrowDown') || keys.has('s')) view.v += sp;
      if (keys.has('=') || keys.has('+')) zoomAt(cw / 2, ch / 2, 1 + dt * 1.6); if (keys.has('-')) zoomAt(cw / 2, ch / 2, 1 - dt * 1.6);
    }
    clampView();
    if (tour && now > tour.next) { tour.i = (tour.i + 1) % TOUR.length; select(PLACES.find(p => p.id === TOUR[tour.i]), true); tour.next = now + 9000; }
    g.setTransform(1, 0, 0, 1, 0, 0);
    const fog = night ? FOGN : FOGC; g.fillStyle = rgb(fog, 1); g.fillRect(0, 0, cv.width, cv.height);
    g.imageSmoothingEnabled = false;
    const q = [], l = pickLevel();
    drawLevel(BASE, q);
    if (l < BASE) { if (l + 1 < BASE) drawLevel(l + 1, []); drawLevel(l, q); }
    if (q.length) pump(q, fly ? 6 : 12); else stat.queue = 0;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawDynamic(now);
  }

  // ---------- 天气与时间 ----------
  const WX = { 50: '天晴', 51: '间有阳光', 52: '短暂阳光', 53: '有几阵骤雨', 54: '有骤雨', 60: '多云', 61: '密云', 62: '微雨', 63: '下雨', 64: '大雨', 65: '雷暴', 70: '天色良好', 71: '天色良好', 72: '天色良好', 73: '天色良好', 74: '天色良好', 75: '天色良好', 76: '大致多云', 77: '大致良好', 80: '大风', 83: '有雾', 84: '薄雾', 85: '烟霞', 90: '酷热', 91: '回暖', 92: '转凉', 93: '寒冷' };
  let wxText = '', wxRain = false;
  function hkHour() { const d = new Date(Date.now() + 8 * 3600e3); return d.getUTCHours() + d.getUTCMinutes() / 60; }
  function updateSky() {
    const h = hkHour(), autoNight = h < 6 || h >= 18.75;
    const n = modeSel === 'auto' ? autoNight : modeSel === 'night';
    dusk = modeSel === 'auto' && ((h >= 17.25 && h < 18.75) || (h >= 6 && h < 6.75));
    rain = rainSel || (modeSel === 'auto' && wxRain);
    night = n;
    document.body.classList.toggle('night', night);
    const d = new Date(Date.now() + 8 * 3600e3), pad = v => String(v).padStart(2, '0');
    $('clock').textContent = '香港 ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + (wxText ? ' · ' + wxText : '');
    $('bSky').textContent = { auto: '天色：跟随香港', day: '天色：白天', night: '天色：夜晚' }[modeSel];
    $('bRain').textContent = rainSel ? '下雨：开' : '下雨：' + (wxRain && modeSel === 'auto' ? '实况有雨' : '关');
  }
  async function weather() {
    try {
      const r = await fetch('https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=rhrread&lang=tc').then(r => r.json());
      const t = (r.temperature.data.find(d => d.place === '香港天文台') || r.temperature.data[0]).value, ic = (r.icon || [])[0];
      wxRain = [53, 54, 62, 63, 64, 65].includes(ic); wxText = t + '°C' + (WX[ic] ? ' ' + WX[ic] : '');
    } catch (e) { wxText = ''; }
    updateSky();
  }

  // ---------- 界面 ----------
  const nm = p => lang === 'en' ? p.en : p.zh, nm2 = p => lang === 'en' ? p.zh : p.en;
  function renderList() {
    const k = kw.trim().toLowerCase();
    const a = PLACES.filter(p => (cat === 'all' || (cat === 'fav' ? favs.has(p.id) : p.cat === cat)) && (!k || p.zh.toLowerCase().includes(k) || p.en.toLowerCase().includes(k) || p.note.includes(k)));
    $('list').innerHTML = a.length ? a.map(p => `<button class="row${p === sel ? ' on' : ''}" data-id="${p.id}"><b>${favs.has(p.id) ? '♥ ' : ''}${nm(p)}</b><span>${nm2(p)} · ${CATS[p.cat]}</span></button>`).join('')
      : `<p class="empty">${cat === 'fav' ? '还没有收藏。点开一个地点，按「收藏」。' : '没找到，换个词试试。'}</p>`;
    $('chips').innerHTML = [['all', '全部'], ...Object.entries(CATS).slice(1), ['fav', '♥ 收藏']].map(([id, t]) => `<button class="chip${cat === id ? ' on' : ''}" data-c="${id}">${t}</button>`).join('');
  }
  function select(p, keepTour) {
    if (!keepTour) stopTour();
    sel = p;
    const c = $('card');
    if (!p) { c.hidden = true; renderList(); return; }
    c.hidden = false;
    $('cName').textContent = nm(p); $('cSub').textContent = nm2(p) + ' · ' + CATS[p.cat]; $('cNote').textContent = p.note;
    $('cFav').textContent = favs.has(p.id) ? '♥ 已收藏' : '♡ 收藏';
    flyTo(p); renderList();
    if (innerWidth < 760) document.body.classList.remove('open');
  }
  function stopTour() { if (tour) { tour = null; $('bTour').textContent = '▶ 带我走走'; $('bTour').classList.remove('on'); } }
  function initUI() {
    renderList();
    $('list').onclick = e => { const b = e.target.closest('.row'); if (b) select(PLACES.find(p => p.id === b.dataset.id)); };
    $('chips').onclick = e => { const b = e.target.closest('.chip'); if (b) { cat = b.dataset.c; renderList(); } };
    $('q').oninput = e => { kw = e.target.value; renderList(); };
    $('cClose').onclick = () => select(null);
    $('cFav').onclick = () => { if (!sel) return; favs.has(sel.id) ? favs.delete(sel.id) : favs.add(sel.id); localStorage.setItem('phk_fav', JSON.stringify([...favs])); $('cFav').textContent = favs.has(sel.id) ? '♥ 已收藏' : '♡ 收藏'; renderList(); };
    $('bIn').onclick = () => zoomAt(cv.clientWidth / 2, cv.clientHeight / 2, 1.5);
    $('bOut').onclick = () => zoomAt(cv.clientWidth / 2, cv.clientHeight / 2, 1 / 1.5);
    $('bAll').onclick = () => { stopTour(); const so = sideOff() * 2, z1 = Math.max(ZMIN, Math.min((cv.clientWidth - so) / (UMAX - UMIN), cv.clientHeight / (VMAX - VMIN - 300)) * 1.2); fly = { u0: view.u, v0: view.v, z0: view.z, u1: (UMIN + UMAX) / 2 - so / 2 / z1, v1: (VMIN + 300 + VMAX) / 2, z1, t0: performance.now(), ms: 1200 }; };
    $('bTour').onclick = () => {
      if (tour) return stopTour();
      tour = { i: -1, next: 0 }; $('bTour').textContent = '■ 停下'; $('bTour').classList.add('on');
    };
    $('bSky').onclick = () => { modeSel = { auto: 'day', day: 'night', night: 'auto' }[modeSel]; updateSky(); };
    $('bRain').onclick = () => { rainSel = !rainSel; updateSky(); };
    $('bLang').onclick = () => { lang = lang === 'zh' ? 'en' : 'zh'; $('bLang').textContent = lang === 'zh' ? '标签：中文' : '标签：EN'; renderList(); if (sel) { $('cName').textContent = nm(sel); $('cSub').textContent = nm2(sel) + ' · ' + CATS[sel.cat]; } };
    $('bPanel').onclick = () => document.body.classList.toggle('open');
    // 拖拽、缩放
    const ptrs = new Map(); let moved = 0, pinch = 0;
    cv.addEventListener('pointerdown', e => { cv.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, [e.clientX, e.clientY]); if (ptrs.size === 1) moved = 0; pinch = 0; fly = null; });
    cv.addEventListener('pointermove', e => {
      const p = ptrs.get(e.pointerId); if (!p) return;
      const dx = e.clientX - p[0], dy = e.clientY - p[1]; p[0] = e.clientX; p[1] = e.clientY;
      if (ptrs.size === 1) { moved += Math.abs(dx) + Math.abs(dy); if (moved > 6) { view.u -= dx / view.z; view.v -= dy / view.z; stopTour(); } }
      else if (ptrs.size === 2) {
        const [a, b] = [...ptrs.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (pinch) zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, d / pinch);
        pinch = d; moved = 99; stopTour();
      }
    });
    const up = e => {
      if (ptrs.size === 1 && moved <= 6 && e.type === 'pointerup') {
        const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
        const hit = [...hitBoxes].reverse().find(q => x >= q.x - 4 && x <= q.x + q.w + 4 && y >= q.y - 4 && y <= q.y + q.h + 8);
        if (hit) select(hit.p);
      }
      ptrs.delete(e.pointerId); pinch = 0;
    };
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    cv.addEventListener('wheel', e => { e.preventDefault(); fly = null; const r = cv.getBoundingClientRect(); zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.0016))); }, { passive: false });
    addEventListener('keydown', e => { if (e.target.tagName === 'INPUT') return; if (e.key === 'Escape') select(null); keys.add(e.key); if (e.key.startsWith('Arrow')) { e.preventDefault(); stopTour(); } });
    addEventListener('keyup', e => keys.delete(e.key));
    addEventListener('blur', () => keys.clear());
  }

  // ---------- 启动 ----------
  (async () => {
    try { await load(); } catch (e) { $('loading').textContent = '地图数据没载入成功：' + e.message + '（要用本地服务器打开，不能直接双击文件）'; return; }
    const start = PLACES.find(p => p.id === (Q.get('at') || 'pier7')) || PLACES[0];
    view.z = +(Q.get('z') || (innerWidth < 760 ? 0.9 : 1.25)); view.u = start.xr - sideOff() / view.z; view.v = -start.yr * KV - (Q.get('at') ? (start.lh || 0) * KH * 0.5 : 60);
    initUI(); updateSky(); setInterval(updateSky, 20000); weather(); setInterval(weather, 15 * 60e3);
    $('loading').hidden = true;
    requestAnimationFrame(frame);
  })();

  // 调试接口
  window.PHK = { view, stat, cache, flyTo: id => select(PLACES.find(p => p.id === id)), places: () => PLACES,
    sky: m => { modeSel = m; updateSky(); }, rain: v => { rainSel = !!v; updateSky(); },
    info: () => ({ z: view.z, level: pickLevel(), chunks: cache.size, queue: stat.queue, lastMs: Math.round(stat.lastMs), rendered: stat.rendered, night, rain, trams: trams.length, ferries: ferries.length, buildings: B.length }) };
})();
