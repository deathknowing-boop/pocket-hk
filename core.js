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
    const fineB = (tx, ty) => bF.get(ty * NX + tx, () => json(base + 'f/' + tx + '_' + ty + '.json').then(j => ({ tx, ty, b: parseB(j.b || [], tx * T, ty * T, (ty * NX + tx) * 8192), rd: j.rd || [] })));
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
      const wl = WALLS[kind] || WALLS[0], rl = ROOFS[kind] || ROOFS[0];
      return { id, n, X, Y, hh: h, z0, mh: z0 + mh, h: z0 + h, kind, area: Math.abs(a) / 2, cx, cy, x0, x1, y0, y1, k: (y0 + cy) / 2, sl: L,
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
        buddha: { kind: 3, w: '#cfc8b8', r: '#bdb6a6', oct: 1 }
      };
      let pid = 9e6;
      for (const id in lmj) {
        const d = lmj[id], sp = SPEC[id]; if (!sp) continue;
        const z0 = hAt(d.x, d.y), c0 = rot(d.x, d.y), parts = [];
        const add = (flat, f, a, b, wc, rc, fx, nc) => {
          let [X, Y] = P(flat);
          if (f !== 1) { let mx = 0, my = 0; for (let i = 0; i < X.length; i++) { mx += X[i]; my += Y[i]; } mx /= X.length; my /= X.length; for (let i = 0; i < X.length; i++) { X[i] = mx + (X[i] - mx) * f; Y[i] = my + (Y[i] - my) * f; } }
          const o = mkB(pid++, b - a, a, sp.kind, X, Y, z0);
          o.wc = hex(wc || sp.w); o.rc = hex(rc || sp.r); o.top = 1; o.sl = 0; o.u1 = o.x1; if (fx) o.fx = fx; if (nc) o.nc = nc;
          parts.push(o); return o;
        };
        const mast = (x, y, a, b) => add([x - 1.6, y - 1.6, x + 1.6, y - 1.6, x + 1.6, y + 1.6, x - 1.6, y + 1.6], 1, a, b, '#e9e9e4', '#e9e9e4', 0, '#ffffff');
        if (sp.oct) {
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
        const g = { id, parts, xr: c0[0], yr: c0[1], z0, k: parts[0].k, top: 0, u0: 1e9, u1: -1e9, v0: 1e9, v1: -1e9 };
        parts[0].sl = Math.min(parts[0].hh, 150) * 0.6;
        for (const p of parts) { p.k = g.k; g.top = Math.max(g.top, p.h); g.u0 = Math.min(g.u0, p.u0); g.u1 = Math.max(g.u1, p.u1 + 60); g.v0 = Math.min(g.v0, p.v0); g.v1 = Math.max(g.v1, p.v1); }
        LM.push(g);
      }
    }

    // ---------- 画一栋楼（块渲染和动态层共用）：坐标 = (xr*s, -yr*KV*s - 海拔*KH*s) ----------
    function block(c, s, b, nt, plain) {
      const n = b.n, X = b.X, Y = b.Y, hb = b.mh * KH * s, ht = b.h * KH * s, H = ht - hb, kv = KV * s;
      const col = nt ? rgbN : rgb, neon = nt && b.nc;
      if (H > 0.6) {
        const fh = Math.max(3.3 * KH * s, 2.4), glass = b.kind === 2;
        for (let i = 0; i < n; i++) {
          const j = i + 1 === n ? 0 : i + 1, dx = X[j] - X[i];
          if (dx <= 0.01) continue;
          const dy = Y[j] - Y[i], len = Math.hypot(dx, dy), nx = dy / len;
          const x1 = X[i] * s, y1 = -Y[i] * kv, x2 = X[j] * s, y2 = -Y[j] * kv;
          c.fillStyle = neon ? b.nc : col(b.wc, 0.84 - 0.16 * nx);
          c.beginPath(); c.moveTo(x1, y1 - hb); c.lineTo(x2, y2 - hb); c.lineTo(x2, y2 - ht); c.lineTo(x1, y1 - ht); c.closePath(); c.fill();
          if (plain || H < 5 || neon) continue;
          const wpx = x2 - x1, cols = Math.max(1, Math.floor(len / 4.2)), cw = wpx / cols;
          if (b.fx === 3) {                        // 横向结构带
            c.fillStyle = nt ? 'rgba(0,0,0,.45)' : 'rgba(30,34,44,.5)';
            const st = 36 * KH * s, th = Math.max(1.5, 5 * KH * s);
            for (let k = st; k < H - th; k += st) { c.beginPath(); c.moveTo(x1, y1 - hb - k); c.lineTo(x2, y2 - hb - k); c.lineTo(x2, y2 - hb - k - th); c.lineTo(x1, y1 - hb - k - th); c.closePath(); c.fill(); }
          }
          if (!nt) {
            if (b.fx === 2) {                      // 圆窗
              c.fillStyle = '#566070'; const ws = Math.max(1.5, Math.min(3, fh * 0.6)), st = Math.max(fh * 1.5, 4), cc = Math.max(1, Math.floor(wpx / (ws * 2.2)));
              for (let k = st * 0.6; k < H - 1; k += st) for (let q = 0; q < cc; q++) { const t = (q + 0.5) / cc; c.fillRect(x1 + wpx * t - ws / 2, y1 + (y2 - y1) * t - hb - k - ws, ws, ws); }
            } else {
              c.beginPath();
              for (let k = fh; k < H - 1; k += fh) { c.moveTo(x1, y1 - hb - k); c.lineTo(x2, y2 - hb - k); }
              c.strokeStyle = glass ? 'rgba(255,255,255,.3)' : 'rgba(60,50,60,.2)'; c.lineWidth = glass ? Math.max(1, fh * 0.35) : 1; c.stroke();
              if (s >= 1 && cw >= 3) {
                c.beginPath();
                for (let q = 1; q < cols; q++) { const t = q / cols, x = x1 + wpx * t, y = y1 + (y2 - y1) * t; c.moveTo(x, y - hb); c.lineTo(x, y - ht); }
                c.strokeStyle = 'rgba(40,40,60,.13)'; c.lineWidth = 1; c.stroke();
              }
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
    // 楼的外形（实心），给动态层做遮挡用
    function sil(c, s, b) {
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
