// 口袋香港 Pocket HK —— 主线程和渲染 worker 共用的核心
// 世界坐标：米，x 向东、y 向北，原点在全图西南角。先绕 TH 旋转得到 (xr, yr)，再压扁成屏幕：
//   U = xr,  V = -yr*KV - 海拔*KH      （U、V 是「1 像素 = 1 米」时的屏幕坐标）
// 地面按列从近到远扫，山会隆起并挡住后面；楼、树按远近排序后画在上面。
(function (root) {
  'use strict';
  root.PHKCore = function (opt) {
    opt = opt || {};
    const TH = (opt.rot == null ? 35 : +opt.rot) * Math.PI / 180, CT = Math.cos(TH), ST = Math.sin(TH);
    const base = opt.base || 'data/';
    const KV = 0.55, KH = 0.8, CH = 512, LV = [1, 0.5, 0.25, 0.125, 0.0625, 0.03125];
    const SEA = 0, LAND = 1, GRASS = 2, WOOD = 3, ROAD1 = 4, ROAD2 = 5, WALK = 6, PITCH = 7, SAND = 8, WATER = 9, PIER = 10, RAIL = 11, OUT = 12, BUILT = 13, RUNWAY = 14, FOG = 255;

    const hash = (a, b) => {
      let n = Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263) | 0;
      n = Math.imul(n ^ (n >>> 13), 1274126177);
      return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
    };
    const hex = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
    const rot = (x, y) => [x * CT - y * ST, x * ST + y * CT];
    const unrot = (xr, yr) => [xr * CT + yr * ST, -xr * ST + yr * CT];
    const mk = (w, h) => {
      if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
      const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
    };

    // ---------- 调色板 ----------
    const GROUND = ['#4a93b4', '#d8d0bd', '#a3cf72', '#5d9c50', '#9a9891', '#bdb8ab', '#cdc3a8', '#7fc67c', '#ecdba2', '#72b9d8', '#b89a78', '#7b736c', '#cfcdc6', '#cfc8ba', '#8d8d92'].map(hex);
    const GAMP = [10, 8, 12, 22, 6, 6, 8, 6, 10, 8, 10, 8, 6, 10, 5];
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
    const TONG = ['#d9cba9', '#c6d6c1', '#e2bcab', '#dbd29c', '#bccbd8', '#cfc7bd', '#aebaa4', '#d8b98f'].map(hex);   // 唐楼的粉彩外墙
    const ESTATE = ['#d9785c', '#e0a84a', '#6fa8c9', '#7fb58a', '#c98aa8', '#e2c46a', '#8f9fd0', '#e08f6a'];           // 屋邨的强调色，同一片共用
    const AWN = ['#b8433a', '#2f7d5b', '#d9a93a', '#3c6ea8', '#e8e2d0', '#7a4a3a'];
    const SIGN = ['#d8362e', '#f2c230', '#2f8f5a', '#f4f1e6', '#2c6fb5', '#d8362e'];
    const SIGNN = ['#ff4b6e', '#ffd34a', '#4dffb0', '#ffffff', '#5ad1ff', '#ff7ae0'];
    const TANK = ['#c9ccc8', '#e3e5e0'].map(hex);
    const TIN = ['#5f8f6a', '#9a6a4c', '#8a97a0', '#4f7f8a'].map(hex);
    const rgb = (c, f) => 'rgb(' + (c[0] * f | 0) + ',' + (c[1] * f | 0) + ',' + (c[2] * f | 0) + ')';
    const rgbN = (c, f) => 'rgb(' + (c[0] * f * 0.27 | 0) + ',' + (c[1] * f * 0.31 | 0) + ',' + (c[2] * f * 0.5 | 0) + ')';

    // ---------- 数据 ----------
    let meta = null, W = 0, H = 0, T = 0, NX = 0, NY = 0;
    let DW = 0, DH = 0, DEM = null, DS = 0, HL = new Float32Array(256), SH = null, hTop = 0;
    let MXW = 0, MXH = 0, MX = null;            // 512 米一格的最高海拔
    let FAR = null, FS = 0, farBP = null;
    const LM = [];                              // 地标

    async function gray(url) {
      const r = await fetch(url); if (!r.ok) throw new Error(url + ' ' + r.status);
      const bmp = await createImageBitmap(await r.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      const w = bmp.width, h = bmp.height, c = mk(w, h), x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(bmp, 0, 0); if (bmp.close) bmp.close();
      const out = new Uint8Array(w * h);
      for (let y0 = 0; y0 < h; y0 += 512) {       // 分条读，省内存
        const hh = Math.min(512, h - y0), d = x.getImageData(0, y0, w, hh).data;
        for (let i = 0, o = y0 * w, n = w * hh; i < n; i++) out[o + i] = d[i * 4];
      }
      c.width = c.height = 1;
      return { w, h, d: out };
    }
    const json = url => fetch(url).then(r => { if (!r.ok) throw new Error(url + ' ' + r.status); return r.json(); });

    function lru(cap) {
      const m = new Map(); let t = 0;
      return {
        m, get(k, make) {
          let e = m.get(k);
          if (!e) {
            e = { p: make().catch(() => { m.delete(k); return null; }), t: 0 }; m.set(k, e);
            if (m.size > cap) { let ok = null, ot = Infinity; for (const [kk, v] of m) if (v.t < ot && kk !== k) { ot = v.t; ok = kk; } m.delete(ok); }
          }
          e.t = ++t; return e.p;
        }
      };
    }
    const gF = lru(opt.gCap || 16), gM = lru(8), bF = lru(opt.bCap || 24), bM = lru(8);
    const fineG = (tx, ty) => gF.get(ty * NX + tx, () => gray(base + 'f/' + tx + '_' + ty + '.png').then(g => g.d));
    const midG = (tx, ty) => gM.get(ty * 4 + tx, () => gray(base + 'm/' + tx + '_' + ty + '.png').then(g => g.d));
    const fineB = (tx, ty) => bF.get(ty * NX + tx, () => json(base + 'f/' + tx + '_' + ty + '.json').then(j => ({ tx, ty, b: parseB(j.b || [], tx * T, ty * T, (ty * NX + tx) * 8192), rd: j.rd || [], pd: j.pd || [] })));
    const midB = (tx, ty) => bM.get(ty * 4 + tx, () => json(base + 'm/' + tx + '_' + ty + '.json').then(j => ({ b: parseB(j.b || [], tx * T * 4, ty * T * 4, 3e6 + (ty * 4 + tx) * 65536) })));
    const farB = () => farBP || (farBP = json(base + 'far.json').then(j => ({ b: parseB(j.b || [], 0, 0, 5e6) })).catch(() => { farBP = null; return null; }));

    async function init() {
      meta = await json(base + 'meta.json');
      W = meta.W; H = meta.H; T = meta.T; NX = meta.nx; NY = meta.ny;
      const [dem, lmj, far] = await Promise.all([gray(base + 'dem.png'), json(base + 'landmarks.json'), gray(base + 'far.png')]);
      DW = dem.w; DH = dem.h; DEM = dem.d; DS = DW / W; FAR = far; FS = far.w / W;
      for (let i = 0; i < 256; i++) HL[i] = meta.hmax * (i / 255) * (i / 255);
      const cell = 16; MXW = Math.ceil(DW / cell); MXH = Math.ceil(DH / cell); MX = new Float32Array(MXW * MXH);
      let top = 0;
      for (let y = 0; y < DH; y++) for (let x = 0, o = y * DW; x < DW; x++) {
        const v = DEM[o + x]; if (v > top) top = v;
        const i = (y >> 4) * MXW + (x >> 4); if (HL[v] > MX[i]) MX[i] = HL[v];
      }
      hTop = HL[top] + 1;
      buildLandmarks(lmj);
      C.meta = meta; C.W = W; C.H = H; C.hTop = hTop;
      return meta;
    }

    function hAt(x, y) {
      if (x < 0 || y < 0 || x >= W || y >= H) return 0;
      let fx = x * DS - 0.5, fy = (H - y) * DS - 0.5;
      if (fx < 0) fx = 0; else if (fx > DW - 1.001) fx = DW - 1.001;
      if (fy < 0) fy = 0; else if (fy > DH - 1.001) fy = DH - 1.001;
      const ix = fx | 0, iy = fy | 0, tx = fx - ix, ty = fy - iy, o = iy * DW + ix;
      const a = HL[DEM[o]], b = HL[DEM[o + 1]], c = HL[DEM[o + DW]], d = HL[DEM[o + DW + 1]];
      return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
    }
    function clsFar(x, y) {
      if (x < 0 || y < 0 || x >= W || y >= H) return FOG;
      let r = (H - y) * FS | 0; if (r >= FAR.h) r = FAR.h - 1;
      return FAR.d[r * FAR.w + (x * FS | 0)];
    }
    function localMax(x0, y0, x1, y1) {       // 世界范围内的最高海拔（粗）
      const k = DS / 16;
      let a = Math.max(0, Math.floor(x0 * k)), b = Math.min(MXW - 1, Math.floor(x1 * k));
      let c = Math.max(0, Math.floor((H - y1) * k)), d = Math.min(MXH - 1, Math.floor((H - y0) * k)), m = 0;
      for (let j = c; j <= d; j++) for (let i = a; i <= b; i++) { const v = MX[j * MXW + i]; if (v > m) m = v; }
      return m;
    }
    function ensureShade() {                  // 山体明暗：光从屏幕左近侧来
      if (SH) return; SH = new Uint8Array(DW * DH);
      for (let y = 0; y < DH; y++) {
        const yu = y ? y - 1 : 0, yd = y < DH - 1 ? y + 1 : y;
        for (let x = 0; x < DW; x++) {
          const xl = x ? x - 1 : 0, xr = x < DW - 1 ? x + 1 : x;
          const gx = (HL[DEM[y * DW + xr]] - HL[DEM[y * DW + xl]]) * DS / (xr - xl);
          const gy = (HL[DEM[yu * DW + x]] - HL[DEM[yd * DW + x]]) * DS / (yd - yu);
          let f = 1 + 1.1 * (0.6 * (gx * CT - gy * ST) + 0.35 * (gx * ST + gy * CT));
          SH[y * DW + x] = (f < 0.6 ? 0.6 : f > 1.25 ? 1.25 : f) * 100;
        }
      }
    }
    // 从 (xr,yr) 海拔 z 的一点朝观察者看过去，有没有被山挡住
    function visible(xr, yr, z) {
      for (let d = 28, zz = z + 19.25; zz < hTop; d += 28, zz += 19.25) {
        const y2 = yr - d;
        if (hAt(xr * CT + y2 * ST, -xr * ST + y2 * CT) > zz) return false;
      }
      return true;
    }

    // ---------- 建筑 ----------
    function mkB(id, h, mh, kind, X, Y, z0) {
      const n = X.length;
      let a = 0, cx = 0, cy = 0, x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n; a += X[i] * Y[j] - X[j] * Y[i]; cx += X[i]; cy += Y[i];
        if (X[i] < x0) x0 = X[i]; if (X[i] > x1) x1 = X[i]; if (Y[i] < y0) y0 = Y[i]; if (Y[i] > y1) y1 = Y[i];
      }
      if (a < 0) { X.reverse(); Y.reverse(); }
      cx /= n; cy /= n;
      if (z0 == null) {
        z0 = 1e9;
        for (let i = 0; i < n; i++) { const w = unrot(X[i], Y[i]), z = hAt(w[0], w[1]); if (z < z0) z0 = z; }
      }
      const L = mh ? 0 : Math.min(h, 150) * 0.6;
      const A = Math.abs(a) / 2;
      // 立面风格：1 玻璃幕墙 2 唐楼 3 屋邨高楼
      const st = kind === 2 ? 1 : (!mh && kind < 2 && h >= 9 && h <= 34 && A < 520) ? 2 : (kind === 1 && h >= 38) ? 3 : 0;
      const wl = st === 2 ? TONG : WALLS[kind] || WALLS[0], rl = ROOFS[kind] || ROOFS[0];
      return { id, n, X, Y, hh: h, z0, mh: z0 + mh, h: z0 + h, kind, st, area: A, cx, cy, x0, x1, y0, y1, k: (y0 + cy) / 2, sl: L,
        ac: st === 3 ? ESTATE[hash(Math.floor(cx / 260), Math.floor(cy / 260)) * ESTATE.length | 0] : null,
        wc: wl[hash(id, 77) * wl.length | 0], rc: rl[hash(id, 91) * rl.length | 0],
        u0: x0, u1: x1 + L * 0.6, v0: -y1 * KV - (z0 + h) * KH - 10, v1: -y0 * KV - z0 * KH };
    }
    function parseB(list, ox, oy, idBase) {
      const out = [];
      for (let q = 0; q < list.length; q++) {
        const [h, mh, kind, pts] = list[q], n = pts.length >> 1; if (n < 3) continue;
        const X = new Float32Array(n), Y = new Float32Array(n);
        for (let i = 0; i < n; i++) { const x = ox + pts[i * 2] * 0.5, y = oy + pts[i * 2 + 1] * 0.5; X[i] = x * CT - y * ST; Y[i] = x * ST + y * CT; }
        out.push(mkB(idBase + q, h, mh, kind, X, Y, null));
      }
      return out;
    }
    // 被山挡住多少：0 全部看得见，-1 完全看不见，否则是能看见的最低海拔（b.cl 是切过的副本）
    function vis(b) {
      if (b.vz !== undefined) return b.vz;
      if (visible(b.cx, b.cy, b.z0 + 2)) return b.vz = 0;
      if (!visible(b.cx, b.cy, b.h)) return b.vz = -1;
      let lo = b.z0, hi = b.h;
      for (let i = 0; i < 6; i++) { const m = (lo + hi) / 2; if (visible(b.cx, b.cy, m)) hi = m; else lo = m; }
      b.cl = Object.assign({}, b, { mh: Math.max(b.mh, hi), sl: 0, pent: undefined, cl: undefined });
      return b.vz = hi;
    }

    // ---------- 地标专属造型：一组叠起来的棱柱 ----------
    function buildLandmarks(lmj) {
      const P = (flat) => { const n = flat.length >> 1, X = new Float32Array(n), Y = new Float32Array(n); for (let i = 0; i < n; i++) { const r = rot(flat[i * 2], flat[i * 2 + 1]); X[i] = r[0]; Y[i] = r[1]; } return [X, Y]; };
      const ngon = (x, y, r, n) => { const f = []; for (let i = 0; i < n; i++) { const a = i / n * 6.2832 + 0.39; f.push(x + Math.cos(a) * r, y + Math.sin(a) * r); } return f; };
      const bx = (x1, y1, x2, y2, w) => { const l = Math.hypot(x2 - x1, y2 - y1) || 1, nx = -(y2 - y1) / l * w, ny = (x2 - x1) / l * w; return [x1 - nx, y1 - ny, x2 - nx, y2 - ny, x2 + nx, y2 + ny, x1 + nx, y1 + ny]; };
      const ell = (x, y, rx, ry, n) => { const f = []; for (let i = 0; i < n; i++) { const a = i / n * 6.2832; f.push(x + Math.cos(a) * rx, y + Math.sin(a) * ry); } return f; };
      const STEEL = '#d2d5d8', DECK = '#7f868e', DECKR = '#a9aeb5', CAB = '#5f676f';
      // 悬索桥：a、b 两端，t1、t2 两座塔，H 塔高，dk 桥面高
      const susp = (A, Ln, a, b, t1, t2, H, dk) => {
        const L = Math.hypot(b[0] - a[0], b[1] - a[1]), nx = -(b[1] - a[1]) / L * 15, ny = (b[0] - a[0]) / L * 15;
        [[a, t1], [t1, t2], [t2, b]].forEach(s => A(bx(s[0][0], s[0][1], s[1][0], s[1][1], 14), dk - 6, dk, DECK, DECKR));
        for (const t of [t1, t2]) {
          for (const k of [-1, 1]) A(ngon(t[0] + nx * k, t[1] + ny * k, 8, 4), 0, H, STEEL, STEEL);
          A(bx(t[0] - nx, t[1] - ny, t[0] + nx, t[1] + ny, 3), H - 9, H, STEEL, STEEL); A(bx(t[0] - nx, t[1] - ny, t[0] + nx, t[1] + ny, 3), dk + 60, dk + 67, STEEL, STEEL);
        }
        for (const k of [-1, 1]) {
          const ox = nx * k, oy = ny * k, N = 14, hc = t => dk + 5 + (H - dk - 5) * (2 * t - 1) * (2 * t - 1);
          Ln(a[0] + ox, a[1] + oy, dk, t1[0] + ox, t1[1] + oy, H, 2.6, CAB, '#ffe2a0'); Ln(t2[0] + ox, t2[1] + oy, H, b[0] + ox, b[1] + oy, dk, 2.6, CAB, '#ffe2a0');
          for (let i = 0; i < N; i++) {
            const u = i / N, v = (i + 1) / N, px = t1[0] + (t2[0] - t1[0]) * u + ox, py = t1[1] + (t2[1] - t1[1]) * u + oy;
            Ln(px, py, hc(u), t1[0] + (t2[0] - t1[0]) * v + ox, t1[1] + (t2[1] - t1[1]) * v + oy, hc(v), 4, CAB, '#ffe2a0');
            if (i) Ln(px, py, dk, px, py, hc(u), 1, CAB);
          }
        }
      };
      // 斜拉桥：tw 是 [x, y, 塔高] 列表
      const cstay = (A, Ln, a, b, tw, dk) => {
        const L = Math.hypot(b[0] - a[0], b[1] - a[1]), ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L;
        const S = tw.map(t => (t[0] - a[0]) * ux + (t[1] - a[1]) * uy), cut = [0].concat(S, [L]);
        for (let i = 0; i + 1 < cut.length; i++) A(bx(a[0] + ux * cut[i], a[1] + uy * cut[i], a[0] + ux * cut[i + 1], a[1] + uy * cut[i + 1], 13), dk - 5, dk, DECK, DECKR);
        tw.forEach((t, i) => {
          const x = a[0] + ux * S[i], y = a[1] + uy * S[i];
          A(ngon(x, y, 7.5, 6), 0, t[2] * 0.6, '#d5d8da', '#d5d8da'); A(ngon(x, y, 5, 6), t[2] * 0.6, t[2], '#e4e6e7', '#e4e6e7', '#eaf4ff');
          for (const dir of [-1, 1]) {
            const nb = dir < 0 ? (i ? (S[i] - S[i - 1]) / 2 : S[i]) : (i + 1 < S.length ? (S[i + 1] - S[i]) / 2 : L - S[i]), R = Math.min(480, nb) * 0.96;
            for (let k = 1; k <= 6; k++) Ln(x, y, dk + (t[2] - dk) * (0.42 + 0.09 * k), x + ux * dir * R * k / 6, y + uy * dir * R * k / 6, dk, 2, '#8d959d', '#cfe8ff');
          }
        });
      };
      const cone = (A, x, y, r, a, hgt, c) => { A(ngon(x, y, r * 1.15, 8), a, a + hgt * 0.34, c, c); A(ngon(x, y, r * 0.75, 8), a + hgt * 0.34, a + hgt * 0.67, c, c); A(ngon(x, y, r * 0.36, 8), a + hgt * 0.67, a + hgt, c, c); };
      const GEN = {
        tsingma: (d, A, Ln) => susp(A, Ln, [26632, 24109], [24800, 23546], [26344, 24024], [25024, 23632], 206, 62),
        stonecutters: (d, A, Ln) => cstay(A, Ln, [29928, 21617], [31063, 20670], [[30150, 21432, 298], [30932, 20779, 298]], 73),
        tingkau: (d, A, Ln) => cstay(A, Ln, [26751, 24880], [26389, 25607], [[26729, 24924, 170], [26570, 25243, 194], [26411, 25563, 158]], 62),
        lammaps: (d, A) => {
          for (const x of [29276, 29468, 29718]) {
            A(ngon(x, 9288, 9, 8), 0, 150, '#dcd9d2', '#dcd9d2');
            for (let i = 0; i < 4; i++) { const c = i % 2 ? '#ecebe6' : '#cf4a3c'; A(ngon(x, 9288, 9, 8), 150 + i * 15, 165 + i * 15, c, i === 3 ? '#55504c' : c, i === 3 ? '#ff5a4a' : null); }
          }
        },
        lionhead: (d, A) => { const L = [[10, 0, 42, -40, 10], [6, 1, 36, 10, 20], [0, 2, 29, 20, 30], [-7, 3, 22, 30, 39], [-13, 4, 15, 39, 47], [-17, 4, 9, 47, 53]]; L.forEach((l, i) => A(ngon(d.x + l[0], d.y + l[1], l[2], 8), l[3], l[4], i % 2 ? '#b3a892' : '#aba08c', '#c2b8a2')); },
        oceantower: (d, A) => { A(ngon(d.x, d.y, 4.5, 8), 0, 72, '#eeeeea', '#eeeeea'); A(ngon(d.x, d.y, 11, 10), 46, 54, '#d9483b', '#e9e6df', '#ffd27a'); A(ngon(d.x, d.y, 2, 6), 72, 78, '#d9483b', '#d9483b', '#ff5a4a'); },
        guanyin: (d, A) => { A(ngon(d.x, d.y, 17, 12), 0, 8, '#b9a98a', '#c9b99a'); A(ngon(d.x, d.y, 7, 10), 8, 40, '#f1efe8', '#f1efe8'); A(ngon(d.x, d.y, 5.2, 10), 40, 58, '#f1efe8', '#f1efe8'); A(ngon(d.x, d.y, 3.6, 8), 58, 68, '#f6f4ee', '#f6f4ee'); A(ngon(d.x, d.y, 1.6, 6), 68, 76, '#e9dfc0', '#e9dfc0'); },
        coliseum: (d, A) => { [34, 43, 52, 61].forEach((r, i) => A(ngon(d.x, d.y, r * 1.414, 4), i * 10, i * 10 + 10, i % 2 ? '#a8a092' : '#bdb5a6', i === 3 ? '#e6e1d6' : '#8f887b', i === 3 ? '#ffb3d6' : null)); },
        ktstadium: (d, A) => { A(ell(d.x, d.y, 105, 132, 22), 0, 34, '#d0d4d8', '#dcdfe2'); A(ell(d.x, d.y, 92, 116, 22), 34, 46, '#dcd6ea', '#e6e0f0', '#b9a6ff'); A(ell(d.x, d.y, 62, 80, 22), 46, 52, '#e6e0f0', '#efeaf6'); },
        space: (d, A) => { [[22, 0, 7], [19, 7, 13], [14, 13, 18], [8, 18, 21]].forEach(s => A(ngon(d.x, d.y, s[0], 12), s[1], s[2], '#eeeae2', '#f6f3ec')); },
        radar: (d, A) => { A(ngon(d.x, d.y, 7, 8), -6, 14, '#d8d8d4', '#d8d8d4'); A(ngon(d.x, d.y, 9, 10), 14, 22, '#f4f4f0', '#f4f4f0'); A(ngon(d.x, d.y, 6, 10), 22, 27, '#f4f4f0', '#fafaf6'); },
        windmill: (d, A, Ln) => {
          A(ngon(d.x, d.y, 1.8, 6), 0, 46, '#f0f0ec', '#f0f0ec');
          const o = unrot(0, 0), e = unrot(1, 0), ux = e[0] - o[0], uy = e[1] - o[1];
          for (const th of [1.57, 3.67, 5.76]) Ln(d.x, d.y, 46, d.x + ux * Math.cos(th) * 25, d.y + uy * Math.cos(th) * 25, 46 + Math.sin(th) * 25 / KH * KV, 2.4, '#fafaf6');
        },
        castle: (d, A) => {                          // 通用的童话城堡：城墙、四角塔、中央尖塔
          const W = '#ece2d0', R = '#5574b4', x = d.x, y = d.y, K = 1.7, Z = 1.35, P = (i, j, r, n) => ngon(x + i * K, y + j * K, r * K, n);
          A(bx(x - 22 * K, y, x + 22 * K, y, 16 * K), 0, 14 * Z, W, '#d9cfbd'); A(bx(x - 12 * K, y, x + 12 * K, y, 11 * K), 14 * Z, 28 * Z, W, '#d9cfbd');
          for (const c of [[-22, -16], [22, -16], [22, 16], [-22, 16]]) { A(P(c[0], c[1], 4.2, 8), 0, 24 * Z, '#f2e9d8', W); cone(A, x + c[0] * K, y + c[1] * K, 4.2 * K, 24 * Z, 13 * Z, R); }
          for (const c of [[-10, 0], [10, 0]]) { A(P(c[0], c[1], 3.4, 8), 28 * Z, 40 * Z, '#f2e9d8', W); cone(A, x + c[0] * K, y + c[1] * K, 3.4 * K, 40 * Z, 11 * Z, '#c66a86'); }
          A(P(0, 0, 6, 8), 28 * Z, 50 * Z, '#f2e9d8', W); cone(A, x, y, 6 * K, 50 * Z, 20 * Z, R); A(P(0, 0, 0.8, 4), 70 * Z, 78 * Z, '#e8c860', '#e8c860', '#ffe98a');
        },
        hopewell: (d, A) => { A(d.r, 0, 16, '#cfc9bb', '#bdb7a9'); A(ngon(35990, 15443, 23, 16), 16, 200, '#d6d0c2', '#c2bcae', null, 1, 3); A(ngon(35990, 15443, 16, 16), 200, 210, '#d6d0c2', '#c2bcae'); A(ngon(35990, 15443, 10, 12), 210, 216, '#b9523f', '#a8483a', '#ff8a6a'); },
        mplus: (d, A) => { A(d.r, 0, 20, '#55595d', '#6c7074'); A(bx(d.x - 52, d.y + 6, d.x + 52, d.y + 6, 5), 20, 88, '#3f4347', '#55595d', '#ff9a6a'); }
      };
      // 段：[起, 止, 缩放, 墙色, 顶色, 花样, 夜间颜色]；花样 1 斜线 2 圆窗 3 横带
      const SPEC = {
        ifc2: { kind: 2, w: '#8fb3c6', r: '#b5c6cf', seg: [[0, 330, 1], [330, 380, 0.92], [380, 400, 0.82], [400, 416, 0.7, '#ece8dc', '#f6f3ea', 0, '#fff2c0']] },
        icc: { kind: 2, w: '#56799a', r: '#8fa6b8', seg: [[0, 400, 1], [400, 460, 0.93], [460, 484, 0.85, null, null, 0, '#bfe6ff']] },
        boc: { kind: 2, w: '#7fa9c9', r: '#a8c4d6', tri: [180, 230, 280, 315], mast: 367 },
        hkcec: { kind: 3, w: '#d9d4c8', r: '#c9c4b8', seg: [[0, 18, 1], [18, 24, 0.96, '#dfe3e3', '#eef0ee'], [24, 30, 0.8, '#dfe3e3', '#f4f6f4'], [30, 34, 0.55, '#dfe3e3', '#fafbfa']] },
        cplaza: { kind: 2, w: '#c7b27c', r: '#d9c896', H: 309, seg: [[0, 292, 1], [292, 298, 0.8, null, null, 0, '#ffcf5a'], [298, 304, 0.6, null, null, 0, '#ff9f4a'], [304, 309, 0.4, null, null, 0, '#ffe98a']], mast: 374 },
        clock: { kind: 3, w: '#b5553f', r: '#8e4a3a', seg: [[0, 33, 1], [33, 38, 0.8, '#d9cdb8', '#c9bda8'], [38, 44, 0.5, '#d9cdb8', '#6f7f78']] },
        jardine: { kind: 0, w: '#c9ccd0', r: '#b5b8bc', seg: [[0, 179, 1, null, null, 2]] },
        lippo: { kind: 2, w: '#5f86a8', r: '#8fa9bf', H: 186, alt: 23 },
        peaktower: { kind: 3, w: '#d8d4cc', r: '#c4c0b8', H: 28, seg: [[0, 18, 0.6], [18, 28, 1.15, '#e6e2da', '#d2cec6']] },
        center: { kind: 2, w: '#6f95b3', r: '#9fb6c6', seg: [[0, 292, 1], [292, 306, 0.7, null, null, 0, '#7de0ff'], [306, 320, 0.4, null, null, 0, '#ff8ad0']], mast: 346 },
        hsbc: { kind: 2, w: '#8f9aa3', r: '#a9b2b8', seg: [[0, 110, 1, null, null, 3], [110, 150, 0.8, null, null, 3], [150, 179, 0.6, null, null, 3]] },
        buddha: { kind: 3, w: '#cfc8b8', r: '#bdb6a6', oct: 1 },
        henderson: { kind: 2, w: '#9fc4d8', r: '#c5dbe6', seg: [[0, 172, 1], [172, 190, 0.84, null, null, 0, '#d6f0ff']] },
        nina: { kind: 2, w: '#7fa3bd', r: '#a5bccb', seg: [[0, 270, 1], [270, 300, 0.85], [300, 318, 0.6, null, null, 0, '#bfe6ff']] },
        cruise: { kind: 3, w: '#e4e2dc', r: '#9bbf8a', seg: [[0, 22, 1], [22, 30, 0.9, '#eceae4', '#a8c896']] },
        xiqu: { kind: 3, w: '#c2b6a2', r: '#aea28e', seg: [[0, 42, 1]] },
        culture: { kind: 3, w: '#dcc3b4', r: '#cdb3a4', seg: [[0, 18, 1], [18, 30, 0.7]] }
      };
      let pid = 9e6;
      for (const id in GEN) SPEC[id] = { kind: 3, w: '#d8d4cc', r: '#c4c0b8', gen: GEN[id] };
      for (const id in lmj) {
        const d = lmj[id], sp = SPEC[id]; if (!sp) continue;
        const z0 = hAt(d.x, d.y), c0 = rot(d.x, d.y), parts = [];
        const add = (flat, f, a, b, wc, rc, fx, nc) => {
          let [X, Y] = P(flat);
          if (f !== 1) { let mx = 0, my = 0; for (let i = 0; i < X.length; i++) { mx += X[i]; my += Y[i]; } mx /= X.length; my /= X.length; for (let i = 0; i < X.length; i++) { X[i] = mx + (X[i] - mx) * f; Y[i] = my + (Y[i] - my) * f; } }
          const o = mkB(pid++, b - a, a, sp.kind, X, Y, z0);
          o.h = z0 + b; o.v0 -= a * KH; o.wc = hex(wc || sp.w); o.rc = hex(rc || sp.r); o.top = 1; o.sl = 0; o.u1 = o.x1; if (fx) o.fx = fx; if (nc) o.nc = nc;
          parts.push(o); return o;
        };
        const mast = (x, y, a, b) => add([x - 1.6, y - 1.6, x + 1.6, y - 1.6, x + 1.6, y + 1.6, x - 1.6, y + 1.6], 1, a, b, '#e9e9e4', '#e9e9e4', 0, '#ffffff');
        if (sp.gen) {
          if ((id === 'mplus' || id === 'hopewell') && !(d.r && d.r.length >= 6)) continue;
          const A = (flat, a, b, wc, rc, nc, f, fx) => { const o = add(flat, f || 1, a, b, wc, rc, fx || 0, nc); if (fx) o.keep = 1; return o; };
          const Ln = (x1, y1, h1, x2, y2, h2, w, c, nc) => { const o = add(bx(x1, y1, x2, y2, 0.5), 1, Math.min(h1, h2), Math.max(h1, h2) + 0.5, c, c, 0, nc), p = rot(x1, y1), q = rot(x2, y2); o.ln = [p[0], p[1], z0 + h1, q[0], q[1], z0 + h2, w]; };
          sp.gen(d, A, Ln);
          for (const p of parts) { p.pl = p.keep ? 0 : 1; p.sl = 0; p.st = 0; }
          parts.sort((p, q) => q.cy - p.cy || p.mh - q.mh);
        } else if (sp.oct) {
          add(ngon(d.x, d.y, 18, 8), 1, 0, 10); add(ngon(d.x, d.y, 9, 8), 1, 10, 26, '#8c7a55', '#7d6c4a'); add(ngon(d.x, d.y, 4.5, 8), 1, 26, 34, '#8c7a55', '#96845c');
        } else if (sp.tri && d.r && d.r.length === 8) {
          const r = d.r, cx = (r[0] + r[2] + r[4] + r[6]) / 4, cy = (r[1] + r[3] + r[5] + r[7]) / 4, tr = [];
          for (let i = 0; i < 4; i++) { const j = (i + 1) % 4; tr.push({ f: [cx, cy, r[i * 2], r[i * 2 + 1], r[j * 2], r[j * 2 + 1]], yr: rot((cx + r[i * 2] + r[j * 2]) / 3, (cy + r[i * 2 + 1] + r[j * 2 + 1]) / 3)[1] }); }
          tr.sort((a, b) => b.yr - a.yr);            // 远的先画；越靠近观察者的越矮
          const hs = sp.tri.slice().sort((a, b) => b - a);
          tr.forEach((t, i) => add(t.f, 1, 0, hs[i], null, null, 1));
          const f0 = tr[0].f, mx = (f0[0] + f0[2] + f0[4]) / 3, my = (f0[1] + f0[3] + f0[5]) / 3;
          mast(mx - 4, my, hs[0], sp.mast); mast(mx + 4, my, hs[0], sp.mast);
        } else if (d.r && d.r.length >= 6) {
          if (sp.alt) { const Hh = sp.H; for (let a = 0, i = 0; a < Hh; a += sp.alt, i++) add(d.r, i % 2 ? 0.86 : 1, a, Math.min(Hh, a + sp.alt)); }
          else for (const s of sp.seg) add(d.r, s[2], s[0], s[1], s[3], s[4], s[5], s[6]);
          if (sp.mast) mast(d.x, d.y, sp.seg[sp.seg.length - 1][1], sp.mast);
        } else continue;
        const g = { id, parts, xr: c0[0], yr: c0[1], z0, k: parts[sp.gen ? parts.length >> 1 : 0].k, top: 0, u0: 1e9, u1: -1e9, v0: 1e9, v1: -1e9 };
        if (!sp.gen) parts[0].sl = Math.min(parts[0].hh, 150) * 0.6;
        else if (!parts.some(p => p.ln)) { let m = 1e9; for (const p of parts) m = Math.min(m, p.y0); g.k = m - 15; parts.sort((p, q) => p.mh - q.mh || q.cy - p.cy); }   // 紧凑造型：排在同位置的普通楼之后画，自下而上
        for (const p of parts) { p.k = g.k; g.top = Math.max(g.top, p.h); g.u0 = Math.min(g.u0, p.u0); g.u1 = Math.max(g.u1, p.u1 + 60); g.v0 = Math.min(g.v0, p.v0); g.v1 = Math.max(g.v1, p.v1); }
        LM.push(g);
      }
    }

    // ---------- 画一栋楼（块渲染和动态层共用）：坐标 = (xr*s, -yr*KV*s - 海拔*KH*s) ----------
    function block(c, s, b, nt, plain) {
      const n = b.n, X = b.X, Y = b.Y, hb = b.mh * KH * s, ht = b.h * KH * s, H = ht - hb, kv = KV * s;
      const col = nt ? rgbN : rgb, neon = nt && b.nc;
      if (b.ln) {                                  // 缆索：一条斜线
        const l = b.ln; c.strokeStyle = neon ? b.nc : col(b.wc, nt ? 0.75 : 0.92); c.lineWidth = Math.max(1, l[6] * s);
        c.beginPath(); c.moveTo(l[0] * s, -l[1] * kv - l[2] * KH * s); c.lineTo(l[3] * s, -l[4] * kv - l[5] * KH * s); c.stroke(); return;
      }
      if (H > 0.6) {
        const fh = Math.max(3.3 * KH * s, 2.4), glass = b.kind === 2;
        for (let i = 0; i < n; i++) {
          const j = i + 1 === n ? 0 : i + 1, dx = X[j] - X[i];
          if (dx <= 0.01) continue;
          const dy = Y[j] - Y[i], len = Math.hypot(dx, dy), nx = dy / len;
          const x1 = X[i] * s, y1 = -Y[i] * kv, x2 = X[j] * s, y2 = -Y[j] * kv;
          c.fillStyle = neon ? b.nc : col(b.wc, 0.84 - 0.16 * nx);
          c.beginPath(); c.moveTo(x1, y1 - hb); c.lineTo(x2, y2 - hb); c.lineTo(x2, y2 - ht); c.lineTo(x1, y1 - ht); c.closePath(); c.fill();
          if (plain || H < 5 || neon || b.pl) continue;
          const wpx = x2 - x1, cols = Math.max(1, Math.floor(len / 4.2)), cw = wpx / cols;
          if (b.fx === 3) {                        // 横向结构带
            c.fillStyle = nt ? 'rgba(0,0,0,.45)' : 'rgba(30,34,44,.5)';
            const st = 36 * KH * s, th = Math.max(1.5, 5 * KH * s);
            for (let k = st; k < H - th; k += st) { c.beginPath(); c.moveTo(x1, y1 - hb - k); c.lineTo(x2, y2 - hb - k); c.lineTo(x2, y2 - hb - k - th); c.lineTo(x1, y1 - hb - k - th); c.closePath(); c.fill(); }
          }
          const yb = y1 - hb, sy = y2 - y1, st = b.st | 0, hi = s >= 1 && cw >= 3;
          const F = hi ? Math.max(3, Math.round(fh)) : fh, shop = st === 2 || (b.kind === 0 && !b.top && b.hh < 70 && b.area < 1500 && b.mh - b.z0 < 1);
          if (!nt) {
            if (b.fx === 2) {                      // 圆窗
              c.fillStyle = '#566070'; const ws = Math.max(1.5, Math.min(3, fh * 0.6)), st = Math.max(fh * 1.5, 4), cc = Math.max(1, Math.floor(wpx / (ws * 2.2)));
              for (let k = st * 0.6; k < H - 1; k += st) for (let q = 0; q < cc; q++) { const t = (q + 0.5) / cc; c.fillRect(x1 + wpx * t - ws / 2, y1 + (y2 - y1) * t - hb - k - ws, ws, ws); }
            } else if (st === 1 || !hi) {          // 玻璃幕墙，或者远景：楼层横线
              c.beginPath();
              for (let k = fh; k < H - 1; k += fh) { c.moveTo(x1, y1 - hb - k); c.lineTo(x2, y2 - hb - k); }
              c.strokeStyle = glass ? 'rgba(255,255,255,.3)' : 'rgba(60,50,60,.2)'; c.lineWidth = glass ? Math.max(1, fh * 0.35) : 1; c.stroke();
              if (hi) {
                const v = hash(b.id, 5), m = v < 0.5 ? 2 : 1;
                c.beginPath();
                for (let q = m; q < cols; q += m) { const t = q / cols, x = x1 + wpx * t, y = y1 + sy * t; c.moveTo(x, y - hb); c.lineTo(x, y - ht); }
                c.strokeStyle = 'rgba(20,40,70,.2)'; c.lineWidth = 1; c.stroke();
                if (st === 1 && !b.fx) {
                  if (v > 0.6) { c.fillStyle = 'rgba(20,30,50,.2)'; for (let k = F * 4; k < H - F; k += F * 5) face(c, x1, yb, wpx, sy, 0, 1, k, k + F); }   // 深色层间带
                  c.fillStyle = 'rgba(255,255,255,.14)'; const t0 = 0.12 + hash(b.id, i) * 0.3; face(c, x1, yb, wpx, sy, t0, Math.min(1, t0 + 0.22), 0, H);       // 反光
                  if (!b.top && H > F * 8) { c.fillStyle = 'rgba(255,255,255,.3)'; face(c, x1, yb, wpx, sy, 0, 1, H - F * 2, H); }                              // 顶冠
                }
              }
              if (st === 3 && b.ac && H > 8) { c.fillStyle = b.ac; c.globalAlpha = 0.6; face(c, x1, yb, wpx, sy, 0, 1, H - Math.max(2, F * 1.5), H); c.globalAlpha = 1; }
            } else {                               // 近景：逐层窗格
              if (st === 3 && b.ac) {              // 屋邨：彩色竖条和顶带
                c.fillStyle = b.ac; c.globalAlpha = 0.6;
                if (cols >= 3) for (let q = 1; q < cols; q += 4) face(c, x1, yb, wpx, sy, q / cols, (q + 1) / cols, 0, H);
                face(c, x1, yb, wpx, sy, 0, 1, H - F * 1.5, H); c.globalAlpha = 1;
              }
              const r0 = shop ? 1 : 0, ww = Math.max(1, Math.round(cw * 0.5)), wh = Math.max(1, Math.round(F * 0.45));
              if (st === 2) {                      // 唐楼：每层一道阳台线
                c.strokeStyle = 'rgba(255,255,255,.3)'; c.lineWidth = 1; c.beginPath();
                for (let k = F; k < H - 1; k += F) { c.moveTo(x1, yb - k); c.lineTo(x2, yb + sy - k); }
                c.stroke();
              }
              c.fillStyle = st === 2 ? 'rgba(46,44,60,.5)' : 'rgba(38,46,70,.4)'; c.beginPath();
              for (let r = r0, k = r0 * F; k + F <= H; r++, k += F) for (let q = 0; q < cols; q++) {
                const t = (q + 0.5) / cols;
                c.rect(Math.round(x1 + wpx * t - ww / 2), Math.round(yb + sy * t - k - F * 0.3 - wh), ww, wh);
              }
              c.fill();
              if (b.kind === 3 && H > F * 2) { c.fillStyle = 'rgba(255,255,255,.22)'; face(c, x1, yb, wpx, sy, 0, 1, H - Math.max(1.5, F * 0.5), H); }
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
          // 街铺和招牌：底层铺面、遮阳篷，墙上挂竖招牌，夜里发光
          if (shop && s >= 0.5 && H > F * 1.5) {
            if (hi) {
              for (let q = 0; q < cols; q++) {
                const hv = hash(b.id * 13 + i * 5, q + 40), t0 = q / cols, t1 = (q + 1) / cols;
                if (nt) {
                  if (hv < 0.72) { c.fillStyle = hv < 0.12 ? '#bfe9ff' : '#ffc46a'; face(c, x1, yb, wpx, sy, t0 + 0.08 / cols, t1 - 0.08 / cols, 0, F * 0.6); }
                  if (hv < 0.5) { c.fillStyle = SIGNN[hv * 97 % 6 | 0]; face(c, x1, yb, wpx, sy, t0, t1, F * 0.6, F); }
                } else {
                  c.fillStyle = 'rgba(30,26,34,.6)'; face(c, x1, yb, wpx, sy, t0 + 0.08 / cols, t1 - 0.08 / cols, 0, F * 0.6);
                  c.fillStyle = AWN[hv * 97 % 6 | 0]; face(c, x1, yb, wpx, sy, t0, t1, F * 0.6, F + 0.5);
                }
              }
              const ns = Math.min(3, Math.floor(len / 8));
              for (let q = 0; q < ns; q++) {
                const hv = hash(b.id * 7 + i * 3, q + 11); if (hv > (st === 2 ? 0.62 : 0.4)) continue;
                const t = (q + 0.15 + hash(b.id, q + i + 60) * 0.7) / ns, fl = 2 + (hv * 50 % 3 | 0), ci = hv * 131 % 6 | 0;
                const sx = Math.round(x1 + wpx * t), top = Math.round(yb + sy * t - F * (1.2 + fl)), sh = Math.min(F * fl, H - F * 1.6); if (sh < 3) continue;
                if (nt) { c.fillStyle = SIGNN[ci]; c.globalAlpha = 0.28; c.fillRect(sx - 2, top - 1, 6, sh + 2); c.globalAlpha = 1; c.fillRect(sx, top, 2, sh); }
                else { c.fillStyle = SIGN[ci]; c.fillRect(sx, top, 2, sh); c.fillStyle = 'rgba(255,255,255,.55)'; for (let k = 1; k < sh - 1; k += 3) c.fillRect(sx, top + k, 2, 1); }
              }
            } else if (nt) { c.fillStyle = 'rgba(255,190,100,.75)'; face(c, x1, yb, wpx, sy, 0, 1, 0, Math.max(1.3, F * 0.5)); }
            else { c.fillStyle = 'rgba(40,34,40,.35)'; face(c, x1, yb, wpx, sy, 0, 1, 0, Math.max(1.2, F * 0.5)); }
          }
          if (b.fx === 1) {                        // 折面上的白色斜线
            c.strokeStyle = nt ? 'rgba(190,220,255,.55)' : 'rgba(255,255,255,.85)'; c.lineWidth = Math.max(1, s * 1.3); c.beginPath();
            const st = 52 * KH * s;
            for (let k = 0, fl = 0; k < H; k += st, fl ^= 1) { const k2 = Math.min(H, k + st); c.moveTo(x1, y1 - hb - (fl ? k : k2)); c.lineTo(x2, y2 - hb - (fl ? k2 : k)); }
            c.stroke();
          }
        }
      }
      c.beginPath();
      for (let i = 0; i < n; i++) { const x = X[i] * s, y = -Y[i] * kv - ht; i ? c.lineTo(x, y) : c.moveTo(x, y); }
      c.closePath(); c.fillStyle = neon ? b.nc : col(b.rc, 1); c.fill();
      if (s >= 0.5 && !plain) { c.strokeStyle = neon ? b.nc : col(b.rc, 0.78); c.lineWidth = 1; c.stroke(); }
      // 矮楼天台：铁皮屋或者水箱
      if (!plain && s >= 1 && !b.top && !neon && b.hh >= 9 && b.hh <= 45 && b.area > 60 && b.area < 700 && b.kind < 4) {
        const hv = hash(b.id, 41);
        if (hv < 0.34) {
          if (!b.pent) {
            const k = 0.5 + hash(b.id, 43) * 0.2, PX = new Float32Array(n), PY = new Float32Array(n), tc = TIN[hv * 31 % TIN.length | 0];
            for (let i = 0; i < n; i++) { PX[i] = b.cx + (X[i] - b.cx) * k; PY[i] = b.cy + (Y[i] - b.cy) * k; }
            b.pent = { id: b.id + 9, n, X: PX, Y: PY, mh: b.h, h: b.h + 2.8, hh: 0, kind: 0, wc: b.wc, rc: tc, top: 1, area: 0, cx: b.cx, cy: b.cy };
          }
          block(c, s, b.pent, nt, true);
        } else if (hv < 0.82) box(c, b.cx, b.cy, 1, 0, 3.4, 2.8, b.h, b.h + 2.4 + hv * 2, TANK[0], TANK[1], s, nt);
      }
      // 高楼顶上的机房
      if (!plain && s >= 0.5 && b.hh > 45 && b.area > 260 && !b.top) {
        if (!b.pent) {
          const k = 0.42, PX = new Float32Array(n), PY = new Float32Array(n);
          for (let i = 0; i < n; i++) { PX[i] = b.cx + (X[i] - b.cx) * k; PY[i] = b.cy + (Y[i] - b.cy) * k; }
          b.pent = { id: b.id + 9, n, X: PX, Y: PY, mh: b.h, h: b.h + Math.min(10, 3 + b.hh * 0.04), hh: 0, kind: b.kind, wc: b.wc, rc: b.rc, top: 1, area: 0, cx: b.cx, cy: b.cy };
        }
        block(c, s, b.pent, nt, true);
      }
    }
    // 立面上的一块：横向 t0..t1，高度 a..bb（像素）
    function face(c, x1, yb, wpx, sy, t0, t1, a, bb) {
      const xa = x1 + wpx * t0, xb = x1 + wpx * t1, ya = yb + sy * t0, yc = yb + sy * t1;
      c.beginPath(); c.moveTo(xa, ya - a); c.lineTo(xb, yc - a); c.lineTo(xb, yc - bb); c.lineTo(xa, ya - bb); c.closePath(); c.fill();
    }
    // 楼的外形（实心），给动态层做遮挡用
    function sil(c, s, b) {
      if (b.ln) return;
      const n = b.n, X = b.X, Y = b.Y, hb = b.mh * KH * s, ht = b.h * KH * s, kv = KV * s;
      c.beginPath();
      for (let i = 0; i < n; i++) {
        const j = i + 1 === n ? 0 : i + 1; if (X[j] - X[i] <= 0.01) continue;
        const x1 = X[i] * s, y1 = -Y[i] * kv, x2 = X[j] * s, y2 = -Y[j] * kv;
        c.moveTo(x1, y1 - hb); c.lineTo(x2, y2 - hb); c.lineTo(x2, y2 - ht); c.lineTo(x1, y1 - ht); c.closePath();
      }
      c.fill();
      c.beginPath();
      for (let i = 0; i < n; i++) { const x = X[i] * s, y = -Y[i] * kv - ht; i ? c.lineTo(x, y) : c.moveTo(x, y); }
      c.closePath(); c.fill();
    }
    // 以 (cxr,cyr) 为中心、朝向 (dx,dy)（旋转坐标）的小方盒，海拔 h0 到 h1
    const bx = { id: 1, n: 4, X: new Float32Array(4), Y: new Float32Array(4), mh: 0, h: 0, hh: 0, kind: 0, wc: null, rc: null, top: 1, area: 0 };
    function box(c, cxr, cyr, dx, dy, L, Wd, h0, h1, wc, rc, s, nt) {
      const px = -dy, py = dx, a = L / 2, w = Wd / 2, X = bx.X, Y = bx.Y;
      X[0] = cxr + dx * a + px * w; Y[0] = cyr + dy * a + py * w; X[1] = cxr - dx * a + px * w; Y[1] = cyr - dy * a + py * w;
      X[2] = cxr - dx * a - px * w; Y[2] = cyr - dy * a - py * w; X[3] = cxr + dx * a - px * w; Y[3] = cyr + dy * a - py * w;
      bx.mh = h0; bx.h = h1; bx.wc = wc; bx.rc = rc;
      block(c, s, bx, nt, true);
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

    // ---------- 一个块需要哪些分片 ----------
    async function prepare(l, cx, cy) {
      const s = LV[l], U0 = cx * CH / s, U1 = U0 + CH / s, V0 = cy * CH / s, V1 = V0 + CH / s;
      const aabb = (down) => {
        const ya = -(V1 + down) / KV, yb = -(V0 - 4 / s) / KV, xa = U0 - 70, xb = U1 + 4;
        let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
        for (const [a, b] of [[xa, ya], [xb, ya], [xa, yb], [xb, yb]]) { const w = unrot(a, b); if (w[0] < x0) x0 = w[0]; if (w[0] > x1) x1 = w[0]; if (w[1] < y0) y0 = w[1]; if (w[1] > y1) y1 = w[1]; }
        return [x0, y0, x1, y1];
      };
      const a0 = aabb(hTop * KH), hm = localMax(a0[0], a0[1], a0[2], a0[3]);
      const kind = s >= 0.5 ? 'f' : s >= 0.125 ? 'm' : 'far';
      const job = { l, cx, cy, s, kind, hm, G: new Map(), BL: [] }, wait = [];
      if (kind === 'far') wait.push(farB().then(t => { if (t) job.BL.push(t.b); }));
      else {
        const TT = kind === 'f' ? T : T * 4, nx = kind === 'f' ? NX : NX / 4, ny = kind === 'f' ? NY : NY / 4;
        const ug = kind === 'f' ? meta.fineG : meta.midG, ub = kind === 'f' ? meta.fineB : meta.midB;
        const tiles = (bb, fn) => {
          for (let ty = Math.max(0, Math.floor(bb[1] / TT)); ty <= Math.min(ny - 1, Math.floor(bb[3] / TT)); ty++)
            for (let tx = Math.max(0, Math.floor(bb[0] / TT)); tx <= Math.min(nx - 1, Math.floor(bb[2] / TT)); tx++) fn(tx, ty, ty * nx + tx);
        };
        tiles(aabb(hm * KH), (tx, ty, i) => { if (ug[i] === 255) wait.push((kind === 'f' ? fineG : midG)(tx, ty).then(d => { if (d) job.G.set(i, d); })); });
        tiles(aabb((hm + 345) * KH), (tx, ty, i) => { if (ub[i]) wait.push((kind === 'f' ? fineB : midB)(tx, ty).then(t => { if (t) job.BL.push(t.b); })); });
      }
      await Promise.all(wait);
      return job;
    }
    function clsOf(job) {
      if (job.kind === 'far') return clsFar;
      const fine = job.kind === 'f', TT = fine ? T : T * 4, nx = fine ? NX : NX / 4, uni = fine ? meta.fineG : meta.midG, res = 2048 / TT, iT = 1 / TT, G = job.G;
      let lt = -1, arr = null, u = 0, ox = 0, oyT = 0;
      return (x, y) => {
        const tx = x * iT | 0, ty = y * iT | 0, idx = ty * nx + tx;
        if (idx !== lt) { lt = idx; u = uni[idx]; arr = u === 255 ? (G.get(idx) || null) : null; ox = tx * TT; oyT = (ty + 1) * TT; }
        if (arr) { let r = (oyT - y) * res | 0; if (r > 2047) r = 2047; return arr[r * 2048 + ((x - ox) * res | 0)]; }
        return u === 255 ? clsFar(x, y) : u;
      };
    }

    // ---------- 渲染一个块 ----------
    function render(job, nt) {
      ensureShade();
      const { l, cx, cy, s } = job, cls = clsOf(job);
      const c = mk(CH, CH), x = c.getContext('2d');
      const BH = CH + 2, K = new Uint8Array(BH * CH), S = new Uint8Array(BH * CH);
      const iu = 1 / s, iv = 1 / (s * KV), khs = KH * s, band = Math.max(140, 6 / s), ib = 1 / band;
      const rTop = cy * CH - 2, rStart = (cy + 1) * CH - 1 + Math.ceil(job.hm * khs) + 1, DWm = DW - 1.001, DHm = DH - 1.001;
      // 第一遍：每列从近到远走，山高的地方往上顶
      for (let px = 0; px < CH; px++) {
        const Xp = cx * CH + px, xr = Xp * iu, ax = xr * CT, bxx = -xr * ST;
        let ytop = BH;
        for (let r = rStart; r >= rTop; r--) {
          const yr = -r * iv, wx = ax + yr * ST, wy = bxx + yr * CT;
          let k = FOG, h = 0, sh = 100;
          if (wx >= 0 && wy >= 0 && wx < W && wy < H) {
            let fx = wx * DS - 0.5, fy = (H - wy) * DS - 0.5;
            if (fx < 0) fx = 0; else if (fx > DWm) fx = DWm; if (fy < 0) fy = 0; else if (fy > DHm) fy = DHm;
            const ix = fx | 0, iy = fy | 0, o = iy * DW + ix, v0 = DEM[o], v1 = DEM[o + 1], v2 = DEM[o + DW], v3 = DEM[o + DW + 1];
            if (v0 | v1 | v2 | v3) {
              const tx = fx - ix, ty = fy - iy, a = HL[v0], b = HL[v1], cc = HL[v2], d = HL[v3];
              h = (a + (b - a) * tx) * (1 - ty) + (cc + (d - cc) * tx) * ty;
              const e = SH[o], f = SH[o + 1], g = SH[o + DW], q = SH[o + DW + 1];
              sh = (e + (f - e) * tx) * (1 - ty) + (g + (q - g) * tx) * ty;
            }
            k = cls(wx, wy);
            let e = wx < W - wx ? wx : W - wx; const e2 = wy < H - wy ? wy : H - wy; if (e2 < e) e = e2;
            if (e < band && hash(Xp, r + l * 7919) > e * ib) { k = FOG; h = 0; }
          }
          const yb = r - (h * khs + 0.5 | 0) - rTop;
          if (yb < ytop) {
            const a = yb < 0 ? 0 : yb;
            for (let q = a, o = a * CH + px; q < ytop; q++, o += CH) { K[o] = k; S[o] = sh; }
            ytop = a; if (!a) break;
          }
        }
      }
      // 第二遍：上色
      const im = x.createImageData(CH, CH), D = im.data, pal = nt ? NIGHTG : GROUND, fog = nt ? FOGN : FOGC;
      for (let py = 0; py < CH; py++) {
        const Yp = cy * CH + py;
        for (let px = 0; px < CH; px++) {
          const Xp = cx * CH + px, i = (py + 2) * CH + px, k = K[i], o = (py * CH + px) * 4;
          let r, gg, b;
          if (k === FOG) { r = fog[0]; gg = fog[1]; b = fog[2]; }
          else {
            const up1 = K[i - CH], up2 = K[i - 2 * CH], nz = hash(Xp, Yp + l * 7919);
            const c0 = pal[k] || pal[LAND], a = (nz - 0.5) * GAMP[k] * (nt ? 0.5 : 1);
            if (k === SEA || k === WATER) {
              r = c0[0] + a; gg = c0[1] + a; b = c0[2] + a;
              if (up1 !== k && up1 !== FOG && up1 !== SEA && up1 !== WATER) { r = nt ? 30 : 104; gg = nt ? 32 : 100; b = nt ? 44 : 96; }       // 堤岸立面
              else if (up2 !== k && up2 !== FOG && up2 !== SEA && up2 !== WATER) { r += nt ? 14 : 70; gg += nt ? 18 : 60; b += nt ? 26 : 45; } // 岸边浪花
              else if (((Yp * 5 + (Xp >> 2) * 3) % 19 < 2) && hash(Xp >> 3, Yp) < 0.3) { r += nt ? 10 : 34; gg += nt ? 14 : 30; b += nt ? 22 : 24; } // 波纹
              else if (hash(Xp >> 5, Yp >> 4) < 0.5) { r -= 5; gg -= 4; b -= 2; }
            } else {
              const f = nt ? 1 + (S[i] - 100) * 0.006 : S[i] * 0.01;
              r = c0[0] * f + a; gg = c0[1] * f + a; b = c0[2] * f + a;
              if (k === WOOD) { if (hash(Xp >> 1, Yp >> 1) < 0.4) { r -= nt ? 5 : 20; gg -= nt ? 6 : 18; b -= nt ? 4 : 12; } }
              else if (k === PITCH) { if (((Xp + Yp * 2) >> 3) & 1) { r += 8; gg += 10; b += 6; } }
              else if (k === ROAD1 && nt) { if (hash(Xp >> 1, Yp >> 1) < 0.18) { r += 80; gg += 60; b += 20; } }   // 路灯
              else if (k === BUILT) {
                const hv = hash(Xp >> 1, Yp >> 1);
                if (nt) { if (hv < 0.1) { r += 120; gg += 95; b += 30; } }
                else if (hv < 0.4) { r -= 16; gg -= 16; b -= 14; } else if (hv > 0.9) { r += 10; gg += 10; b += 10; }
              }
            }
          }
          D[o] = r; D[o + 1] = gg; D[o + 2] = b; D[o + 3] = 255;
        }
      }
      x.putImageData(im, 0, 0);
      // 收集建筑、地标、树
      const U0 = cx * CH / s, U1 = (cx + 1) * CH / s, V0 = cy * CH / s, V1 = (cy + 1) * CH / s, list = [], kv = KV * s;
      for (const a of job.BL) for (const b of a) {
        if (b.u1 < U0 || b.u0 > U1 || b.v1 < V0 || b.v0 > V1) continue;
        const v = vis(b); if (v < 0) continue;
        list.push(v ? b.cl : b);
      }
      for (const g of LM) if (!(g.u1 < U0 || g.u0 > U1 || g.v1 < V0 || g.v0 > V1)) list.push(g);
      x.setTransform(1, 0, 0, 1, -cx * CH, -cy * CH);
      // 影子：一次填充求并集（所有子路径同向）
      if (s >= 0.125) {
        x.beginPath();
        for (const o of list) {
          const b = o.parts ? o.parts[0] : o, L = b.sl; if (!(L >= 3)) continue;
          const ox = L * 0.6 * s, oy = -L * 0.35 * kv, n = b.n, X = b.X, Y = b.Y, up = b.z0 * khs;
          for (let i = 0; i < n; i++) {
            const j = i + 1 === n ? 0 : i + 1;
            const x1 = X[i] * s, y1 = -Y[i] * kv - up, x2 = X[j] * s, y2 = -Y[j] * kv - up;
            if ((x2 - x1) * oy - (y2 - y1) * ox > 0) { x.moveTo(x1, y1); x.lineTo(x2, y2); x.lineTo(x2 + ox, y2 + oy); x.lineTo(x1 + ox, y1 + oy); }
            else { x.moveTo(x1, y1); x.lineTo(x1 + ox, y1 + oy); x.lineTo(x2 + ox, y2 + oy); x.lineTo(x2, y2); }
            x.closePath();
          }
        }
        x.fillStyle = nt ? 'rgba(0,0,10,.3)' : 'rgba(30,40,80,.2)'; x.fill();
      }
      if (s >= 0.5) {
        const TT = s >= 1 ? 8 : 11, yr0 = -(V1 + job.hm * KH) / KV - 12, yr1 = -V0 / KV + 4;
        for (let gi = Math.floor(U0 / TT) - 1; gi <= Math.ceil(U1 / TT); gi++)
          for (let gj = Math.floor(yr0 / TT); gj <= Math.ceil(yr1 / TT); gj++) {
            const r = hash(gi, gj); if (r >= 0.8) continue;
            const xr = (gi + hash(gi + 99, gj)) * TT, yr = (gj + hash(gi, gj + 99)) * TT;
            const wx = xr * CT + yr * ST, wy = -xr * ST + yr * CT;
            if (wx < 0 || wy < 0 || wx >= W || wy >= H) continue;
            const k = cls(wx, wy);
            if (k === WOOD || (k === GRASS && r < 0.09)) {
              const e = Math.min(wx, W - wx, wy, H - wy); if (e < band && hash(gi + 5, gj + 5) > e / band) continue;
              const z = hAt(wx, wy), V = -yr * KV - z * KH;
              if (V < V0 - 2 || V > V1 + 14 / s) continue;
              if (z > 30 && !visible(xr, yr, z + 4)) continue;
              list.push({ k: yr, tr: 1, xr, V, r: hash(gi + 3, gj + 7) });
            }
          }
      }
      list.sort((a, b) => b.k - a.k);
      const plain = s < 0.25;
      for (const o of list) {
        if (o.tr) tree(x, o.xr * s, o.V * s, s, o.r, nt);
        else if (o.parts) for (const p of o.parts) block(x, s, p, nt, plain);
        else block(x, s, o, nt, plain);
      }
      return c;
    }

    const C = { TH, CT, ST, KV, KH, CH, LV, SEA, WATER, GRASS, WOOD, PITCH, FOG, FOGC, FOGN, LM, hash, hex, rot, unrot, rgb, rgbN,
      init, hAt, clsFar, visible, vis, fineB, prepare, render, block, sil, box, tree };
    return C;
  };
})(self);
