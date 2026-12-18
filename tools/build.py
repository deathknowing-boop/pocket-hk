#!/usr/bin/python3
# 第二步：把 extract.py 的缓存、海岸线、高程瓦片处理成网页用的分片数据（data/ 下）：
#   meta.json            范围、分片目录
#   f/{tx}_{ty}.png|json 精细片：4096 米一片，地面 2 米/像素 + 全部建筑 + 主干道中心线
#   m/{tx}_{ty}.png|json 中片：16384 米一片，地面 8 米/像素 + 较大的建筑
#   far.png / far.json   全图 16 米/像素 + 高楼
#   dem.png              高程 32 米/像素（开方编码）
#   lines.json           电车、缆车、索道、渡轮、跑道
#   mtr.json             港铁线路和车站
#   landmarks.json       地标建筑的位置和轮廓（网页里用专属造型画）
# 用法：/usr/bin/python3 -I tools/build.py
import glob, json, math, os, pickle, random, re, sys, time
import site
site.addsitedir(site.getusersitepackages())
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

Image.MAX_IMAGE_PIXELS = None
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, 'data', 'raw')
DATA = os.path.join(ROOT, 'data')
LAT0, LON0 = 22.135, 113.822
KX = 111320 * math.cos(math.radians(22.357))
KY = 110574.0
W, H = 65536, 49152
T = 4096                       # 精细片边长（米）
NX, NY = W // T, H // T
SEA, LAND, GRASS, WOOD, ROAD1, ROAD2, WALK, PITCH, SAND, WATER, PIER, RAIL, OUT, BUILT, RUNWAY = range(15)
NCLS = 15
t0 = time.time()


def log(*a):
    print('[%4.0fs]' % (time.time() - t0), *a, flush=True)


def num(s):
    try:
        return float(str(s).replace('m', '').split(';')[0].strip())
    except Exception:
        return None


def area(p):
    x, y = p[:, 0].astype(np.float64), p[:, 1].astype(np.float64)
    return float((x[:-1] * y[1:] - x[1:] * y[:-1]).sum() / 2)


def simplify(pts, eps):
    n = len(pts)
    if n < 4:
        return pts
    keep = np.zeros(n, bool)
    keep[0] = keep[-1] = True
    st = [(0, n - 1)]
    while st:
        a, b = st.pop()
        if b - a < 2:
            continue
        seg = pts[a + 1:b]
        dx, dy = pts[b, 0] - pts[a, 0], pts[b, 1] - pts[a, 1]
        L = math.hypot(dx, dy)
        if L > 1e-6:
            d = np.abs((seg[:, 0] - pts[a, 0]) * dy - (seg[:, 1] - pts[a, 1]) * dx) / L
        else:
            d = np.hypot(seg[:, 0] - pts[a, 0], seg[:, 1] - pts[a, 1])
        i = int(d.argmax())
        if d[i] > eps:
            keep[a + 1 + i] = True
            st.append((a, a + 1 + i))
            st.append((a + 1 + i, b))
    return pts[keep]


def inside(x, y, poly):
    px, py = poly[:, 0], poly[:, 1]
    qx, qy = np.roll(px, 1), np.roll(py, 1)
    c = ((py > y) != (qy > y)) & (x < (qx - px) * (y - py) / np.where(qy == py, 1e-9, qy - py) + px)
    return bool(c.sum() & 1)


def stitch(segs, directed):
    """把线段首尾相接拼成链。segs 是 Nx2 数组列表。"""
    key = lambda p: (round(float(p[0]), 7), round(float(p[1]), 7))
    ends = {}
    for i, s in enumerate(segs):
        ends.setdefault(key(s[0]), []).append((i, 0))
        if not directed:
            ends.setdefault(key(s[-1]), []).append((i, 1))
    tails = set(key(s[-1]) for s in segs)
    used = [False] * len(segs)

    def follow(i):
        used[i] = True
        cur = [segs[i]]
        first, last = key(segs[i][0]), key(segs[i][-1])
        while last != first:
            nx = [(j, e) for j, e in ends.get(last, []) if not used[j]]
            if not nx:
                break
            j, e = nx[0]
            used[j] = True
            s = segs[j] if e == 0 else segs[j][::-1]
            cur.append(s[1:])
            last = key(s[-1])
        return np.concatenate(cur)

    out = []
    if directed:
        for i, s in enumerate(segs):
            if not used[i] and key(s[0]) not in tails:
                out.append(follow(i))
    for i in range(len(segs)):
        if not used[i]:
            out.append(follow(i))
    return out


def closed(p):
    return len(p) >= 4 and abs(p[0, 0] - p[-1, 0]) < 1e-6 and abs(p[0, 1] - p[-1, 1]) < 1e-6


def to_m(lonlat):
    a = np.empty((len(lonlat), 2), np.float32)
    a[:, 0] = (lonlat[:, 0] - LON0) * KX
    a[:, 1] = (lonlat[:, 1] - LAT0) * KY
    return a


# ---------------------------------------------------------------- 读入
d = np.load(os.path.join(RAW, 'cache', 'ways.npz'))
off, wid, okref = d['off'], d['wid'], d['ok']
PX = ((d['lon'] - LON0) * KX).astype(np.float32)
PY = ((d['lat'] - LAT0) * KY).astype(np.float32)
PX[~okref] = np.nan
PY[~okref] = np.nan
tg = pickle.load(open(os.path.join(RAW, 'cache', 'tags.pkl'), 'rb'))
wtags, rels, tnodes = tg['wtags'], tg['rels'], tg['nodes']
widx = {int(w): i for i, w in enumerate(wid)}
log('缓存读入', len(wid), '条路')


def wpts(i):
    p = np.stack([PX[off[i]:off[i + 1]], PY[off[i]:off[i + 1]]], 1)
    if np.isnan(p).any():
        p = p[~np.isnan(p[:, 0])]
    return p


def rel_rings(mem, roles=('outer', '')):
    segs = [wpts(widx[r]) for ty, r, ro in mem if ty == 1 and ro in roles and r in widx]
    segs = [s for s in segs if len(s) >= 2]
    return [c for c in stitch(segs, False) if closed(c)]


# ---------------------------------------------------------------- 海岸线和香港边界
QB = (113.78, 22.10, 114.50, 22.62)   # 取海岸线时用的范围（经度、纬度）
cj = json.load(open(os.path.join(RAW, 'coast', 'coast.json')))['elements']
csegs = [np.array([(p['lon'], p['lat']) for p in e['geometry']]) for e in cj
         if e['type'] == 'way' and e.get('tags', {}).get('natural') == 'coastline']
chains = stitch(csegs, True)
rings = [c for c in chains if closed(c)]
opens = [c for c in chains if not closed(c)]
QW, QH = QB[2] - QB[0], QB[3] - QB[1]
PER = 2 * (QW + QH)


def tpos(p):
    x = min(max(p[0], QB[0]), QB[2])
    y = min(max(p[1], QB[1]), QB[3])
    dd = [y - QB[1], QB[2] - x, QB[3] - y, x - QB[0]]   # 到下、右、上、左边的距离
    k = dd.index(min(dd))
    return [x - QB[0], QW + (y - QB[1]), QW + QH + (QB[2] - x), 2 * QW + QH + (QB[3] - y)][k]


CORN = [(QW, (QB[2], QB[1])), (QW + QH, (QB[2], QB[3])), (2 * QW + QH, (QB[0], QB[3])), (PER, (QB[0], QB[1]))]
ou = [False] * len(opens)
ts = [tpos(c[0]) for c in opens]
te = [tpos(c[-1]) for c in opens]
for i in range(len(opens)):
    if ou[i]:
        continue
    ou[i] = True
    ring = [opens[i]]
    t = te[i]
    for _ in range(len(opens) + 2):
        j = min(range(len(opens)), key=lambda k: (ts[k] - t) % PER if (k == i or not ou[k]) else 9e9)
        gap = (ts[j] - t) % PER
        cs = sorted(((ct - t) % PER, cp) for ct, cp in CORN)
        ring.append(np.array([cp for dt, cp in cs if dt < gap] or [opens[j][0]]))
        if j == i:
            break
        ou[j] = True
        ring.append(opens[j])
        t = te[j]
    r = np.concatenate(ring)
    rings.append(np.concatenate([r, r[:1]]))
land_rings = [to_m(r) for r in rings]
log('海岸线', len(csegs), '段 → 闭合环', len(rings), '（其中开口链', len(opens), '）')

hk_rings = []
for e in cj:
    if e['type'] == 'relation':
        segs = [np.array([(p['lon'], p['lat']) for p in m['geometry']]) for m in e['members']
                if m['type'] == 'way' and m.get('role') in ('outer', '') and m.get('geometry')]
        hk_rings = [to_m(c) for c in stitch(segs, False) if closed(c)]
log('香港边界环', len(hk_rings), [len(r) for r in hk_rings])


def fim(a):
    return Image.fromarray(np.ascontiguousarray(a, dtype=np.float32))


def fblur(a, sig):
    """浮点数组的高斯模糊（PIL 不支持浮点图模糊）。"""
    r = max(1, int(sig * 3))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sig) ** 2).astype(np.float32)
    k /= k.sum()
    a = np.asarray(a, np.float32)
    for ax in (0, 1):
        pad = [(0, 0), (0, 0)]
        pad[ax] = (r, r)
        b = np.pad(a, pad, mode='edge')
        o = np.zeros_like(a)
        n = a.shape[ax]
        for i, w in enumerate(k):
            o += w * (b[i:i + n] if ax == 0 else b[:, i:i + n])
        a = o
    return a


def gdraw(size, res, polys, fill=255, mode='L'):
    """把米坐标的多边形画到一张全图（北在上）。"""
    im = Image.new(mode, size, 0)
    dr = ImageDraw.Draw(im)
    for p in polys:
        q = np.empty_like(p)
        q[:, 0] = p[:, 0] / res
        q[:, 1] = (H - p[:, 1]) / res
        dr.polygon(q.ravel().tolist(), fill=fill)
    return im, dr


HK16 = np.asarray(gdraw((W // 16, H // 16), 16, hk_rings)[0]) > 0
LAND16 = np.asarray(gdraw((W // 16, H // 16), 16, land_rings)[0]) > 0


def at16(a, x, y):
    X, Y = int(x / 16), int((H - y) / 16)
    return bool(a[Y, X]) if 0 <= X < W // 16 and 0 <= Y < H // 16 else False


def ll(lat, lon):
    return ((lon - LON0) * KX, (lat - LAT0) * KY)


for nm, la, lo in [('维港', 22.29, 114.17), ('旺角', 22.32, 114.17), ('深圳', 22.55, 114.06), ('大屿山', 22.26, 113.95), ('大鹏湾', 22.50, 114.35), ('太平山', 22.275, 114.145)]:
    x, y = ll(la, lo)
    log('  检查', nm, '陆地' if at16(LAND16, x, y) else '海', '香港内' if at16(HK16, x, y) else '香港外')
log('陆地占比 %.3f' % LAND16.mean())

# ---------------------------------------------------------------- 要素分类
POLYS = []      # (cls, pts, 面积)
LINES = {k: [] for k in ('pier', 'water', WALK, ROAD2, ROAD1, RUNWAY, RAIL)}   # (pts, 宽度米, cls)
APRON, PIERP, URBAN = [], [], []
tram, peak, cable, ferry, runway = [], [], [], [], []
BLD = []        # (id, tags, ring)
PROADS = []     # 给行人走的小街
VROADS = []     # 给车辆跑的主干道中心线
ROADW = {'motorway': (14, ROAD1), 'trunk': (13, ROAD1), 'primary': (12, ROAD1), 'secondary': (10, ROAD1),
         'tertiary': (8, ROAD2), 'residential': (7, ROAD2), 'unclassified': (7, ROAD2), 'living_street': (6, ROAD2),
         'service': (4, ROAD2), 'motorway_link': (7, ROAD1), 'trunk_link': (7, ROAD1), 'primary_link': (7, ROAD1),
         'secondary_link': (6, ROAD1), 'tertiary_link': (6, ROAD2),
         'pedestrian': (5, WALK), 'footway': (2, WALK), 'path': (2, WALK), 'steps': (2, WALK), 'track': (3, WALK), 'cycleway': (3, WALK)}


def hidden(t):
    return t.get('tunnel') in ('yes', 'building_passage', 'culvert') or (num(t.get('layer')) or 0) < 0 or t.get('location') == 'underground'


def poly_class(t):
    lu, le, na = t.get('landuse'), t.get('leisure'), t.get('natural')
    if na == 'water' or lu in ('reservoir', 'basin') or t.get('waterway') == 'riverbank':
        return WATER
    if le in ('pitch', 'track'):
        return PITCH
    if na in ('beach', 'sand'):
        return SAND
    if na in ('wood', 'scrub') or lu == 'forest':
        return WOOD
    if lu in ('grass', 'meadow', 'recreation_ground', 'cemetery', 'farmland', 'village_green', 'orchard') or le in ('park', 'garden', 'golf_course', 'playground') or na in ('grassland', 'heath', 'wetland'):
        return GRASS
    return None


def add_area(t, ring, fid):
    if 'building' in t or 'building:part' in t:
        if t.get('building') != 'no' and not hidden(t):
            BLD.append((fid, t, ring))
        return
    c = poly_class(t)
    if c is not None:
        POLYS.append((c, ring, abs(area(ring))))
    if t.get('aeroway') in ('apron', 'helipad'):
        APRON.append(ring)
    if t.get('man_made') in ('pier', 'breakwater') or (t.get('highway') in ('pedestrian', 'footway') and t.get('area') == 'yes'):
        PIERP.append((ring, PIER if t.get('man_made') else WALK))
    if t.get('landuse') in ('residential', 'industrial', 'commercial', 'retail', 'railway', 'construction', 'port', 'depot', 'military', 'education', 'institutional', 'brownfield', 'landfill', 'quarry'):
        URBAN.append(ring)


for i, t in enumerate(wtags):
    if not t:
        continue
    p = wpts(i)
    if len(p) < 2:
        continue
    isring = closed(p)
    if isring:
        add_area(t, p, int(wid[i]))
    hw, rw = t.get('highway'), t.get('railway')
    if hw in ROADW and not hidden(t) and t.get('area') != 'yes':
        w, cls = ROADW[hw]
        lanes = num(t.get('lanes'))
        if lanes and cls != WALK:
            w = max(w, min(lanes, 8) * 3.3)
        LINES[cls].append((p, w, cls))
        if hw in ('motorway', 'trunk', 'primary', 'secondary', 'tertiary') and len(p) >= 2:
            VROADS.append(p)
        elif hw in ('residential', 'unclassified', 'living_street', 'pedestrian') and len(p) >= 2:
            PROADS.append(p)
    if t.get('man_made') in ('pier', 'breakwater', 'groyne') and not isring:
        LINES['pier'].append((p, 6, PIER))
    if t.get('waterway') in ('river', 'canal') and not hidden(t):
        LINES['water'].append((p, 10 if t['waterway'] == 'river' else 7, WATER))
    if rw in ('rail', 'light_rail', 'subway', 'narrow_gauge') and not hidden(t) and t.get('service') not in ('yard', 'siding'):
        LINES[RAIL].append((p, 4, RAIL))
    if rw == 'tram' and not hidden(t):
        tram.append(p)
    if rw == 'funicular':
        peak.append(p)
        LINES[RAIL].append((p, 2, RAIL))
    if t.get('aerialway') in ('cable_car', 'gondola'):
        cable.append(p)
    if t.get('route') == 'ferry':
        ferry.append((t.get('name:zh') or t.get('name') or '', p))
    aw = t.get('aeroway')
    if aw == 'runway' and not isring:
        LINES[RUNWAY].append((p, num(t.get('width')) or 60, RUNWAY))
        runway.append(p)
    elif aw == 'taxiway' and not isring:
        LINES[RUNWAY].append((p, 24, RUNWAY))
MTRREL = []
for rid, t, mem in rels:
    if t.get('type') == 'multipolygon':
        for ring in rel_rings(mem):
            add_area(t, ring, 10 ** 10 + rid)
    elif t.get('type') == 'route' and t.get('route') in ('subway', 'train', 'light_rail'):
        MTRREL.append((rid, t, mem))
log('面', len(POLYS), '建筑', len(BLD), '路', {str(k): len(v) for k, v in LINES.items()}, '电车', len(tram), '渡轮', len(ferry), '索道', len(cable), '跑道', len(runway))

# ---------------------------------------------------------------- 高程
DW, DH = W // 32, H // 32
tiles = sorted(glob.glob(os.path.join(RAW, 'dem', '*.png')))
xs = sorted({int(os.path.basename(f).split('_')[0]) for f in tiles})
ys = sorted({int(os.path.basename(f).split('_')[1].split('.')[0]) for f in tiles})
mos = np.zeros((len(ys) * 256, len(xs) * 256), np.float32)
for f in tiles:
    bx, by = os.path.basename(f)[:-4].split('_')
    a = np.asarray(Image.open(f).convert('RGB')).astype(np.float32)
    mos[(int(by) - ys[0]) * 256:(int(by) - ys[0] + 1) * 256, (int(bx) - xs[0]) * 256:(int(bx) - xs[0] + 1) * 256] = a[:, :, 0] * 256 + a[:, :, 1] + a[:, :, 2] / 256 - 32768
mos = np.clip(np.asarray(fim(mos).filter(ImageFilter.MedianFilter(3))), 0, 1000)   # 去掉个别坏点
gx = (np.arange(DW) + 0.5) * 32
gy = H - (np.arange(DH) + 0.5) * 32
lon = LON0 + gx / KX
lat = LAT0 + gy / KY
mx = (lon + 180) / 360 * 4096 * 256 - xs[0] * 256 - 0.5
my = (1 - np.arcsinh(np.tan(np.radians(lat))) / math.pi) / 2 * 4096 * 256 - ys[0] * 256 - 0.5
mx = np.clip(mx, 0, mos.shape[1] - 1.001)
my = np.clip(my, 0, mos.shape[0] - 1.001)
ix, iy = mx.astype(int), my.astype(int)
fx, fy = (mx - ix)[None, :], (my - iy)[:, None]
DEM = (mos[np.ix_(iy, ix)] * (1 - fx) * (1 - fy) + mos[np.ix_(iy, ix + 1)] * fx * (1 - fy)
       + mos[np.ix_(iy + 1, ix)] * (1 - fx) * fy + mos[np.ix_(iy + 1, ix + 1)] * fx * fy)
DEM = np.maximum(DEM, 0)
log('高程拼好', DEM.shape, '最高 %.0f 米' % DEM.max())

# ---------------------------------------------------------------- 建筑
cell = 60
items = []
for fid, t, ring in BLD:
    ring = simplify(ring, 0.7)
    if len(ring) < 4:
        continue
    a = area(ring)
    if abs(a) < 14:
        continue
    if a < 0:
        ring = ring[::-1]
    cx, cy = float(ring[:-1, 0].mean()), float(ring[:-1, 1].mean())
    if not (0 <= cx < W and 0 <= cy < H) or not at16(HK16, cx, cy):
        continue
    items.append({'r': ring, 'a': abs(a), 'c': (cx, cy), 't': t, 'part': 'building:part' in t and 'building' not in t, 'id': fid})
grid = {}
for it in items:
    if it['part']:
        grid.setdefault((int(it['c'][0] // cell), int(it['c'][1] // cell)), []).append(it)


def height_of(t):
    h = num(t.get('height'))
    if h is None:
        lv = num(t.get('building:levels'))
        if lv is not None:
            h = lv * (3.1 if t.get('building') in ('residential', 'apartments') else 3.6) + 2
    return h


# 没写高度的楼：参考周围 400 米内写了高度的楼
known = {}
for it in items:
    h = height_of(it['t'])
    it['h0'] = h
    if h and h > 2 and not it['part']:
        known.setdefault((int(it['c'][0] // 400), int(it['c'][1] // 400)), []).append((h, it['a']))


def near_known(c, a):
    gx0, gy0 = int(c[0] // 400), int(c[1] // 400)
    v = []
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            v += [h for h, a2 in known.get((gx0 + dx, gy0 + dy), ()) if 0.33 * a < a2 < 3 * a]
    if len(v) < 3:
        return None
    v.sort()
    return v[len(v) // 2]


# 地标：按名字找到原楼，交给网页里的专属造型来画
LMK = [('boc', r'^Bank of China Tower$'), ('ifc2', r'^(Two International Finance Centre|International Finance Centre Tower 2|2 International Finance Centre|Two IFC)$'),
       ('icc', r'^International Commerce Centre$'), ('hkcec', r'^Hong Kong Convention and Exhibition Centre'),
       ('cplaza', r'^Central Plaza$'), ('center', r'^The Cent(er|re)$'), ('hsbc', r'^HSBC (Main )?Building$|^HSBC Headquarters'),
       ('jardine', r'^Jardine House$'), ('peaktower', r'^(The )?Peak Tower$'), ('clock', r'Clock Tower'), ('buddha', r'Tian Tan Buddha|Big Buddha'),
       ('lippo', r'^Lippo Centre'), ('henderson', r'^The Henderson$'), ('hopewell', r'^Hopewell Centre$'), ('nina', r'^Nina Tower'),
       ('cruise', r'^Kai Tak Cruise Terminal$'), ('mplus', r'^M\+$'), ('xiqu', r'^Xiqu Centre$'), ('culture', r'^Hong Kong Cultural Centre$'),
       ('castle', r'^Castle of Magical Dreams$')]
# 没有楼轮廓的地标（桥、烟囱、山头、球场……）：只给位置，造型在网页里用程序画
PROC = {'tsingma': (25716, 23828, 206, 'Tsing Ma Bridge'), 'stonecutters': (30495, 21140, 298, 'Stonecutters Bridge'),
        'tingkau': (26570, 25243, 194, 'Ting Kau Bridge'), 'lammaps': (29468, 9287, 210, 'Lamma Power Station'),
        'lionhead': (37334, 24006, 60, 'Lion Rock'), 'oceantower': (35868, 10911, 76, 'Ocean Park Tower'),
        'guanyin': (39531, 37636, 76, 'Tsz Shan Monastery Guanyin'), 'coliseum': (37060, 18380, 28, 'Hong Kong Coliseum'),
        'ktstadium': (38641, 20703, 52, 'Kai Tak Stadium'), 'space': (36019, 17598, 21, 'Hong Kong Space Museum'),
        'radar': (31062, 30588, 27, 'Tai Mo Shan Radar'), 'windmill': (30769, 10018, 70, 'Lamma Winds')}
landmarks = {}
for it in items:
    en = it['t'].get('name:en') or it['t'].get('name') or ''
    for lid, pat in LMK:
        if (re.search(pat, en) or (lid == 'hkcec' and it['t'].get('wikidata') == 'Q597725' and it['t'].get('name:en') == 'New Wing')) and not it['part']:
            if lid == 'clock' and not (ll(22.29, 114.165)[0] < it['c'][0] < ll(22.30, 114.175)[0]):
                continue
            if lid not in landmarks or it['a'] > landmarks[lid]['a']:
                landmarks[lid] = it
log('地标找到', sorted(landmarks), '没找到', sorted(set(l for l, _ in LMK) - set(landmarks)))
for lid, it in landmarks.items():
    it['lmk'] = lid

out = []   # (cx, cy, h, mh, kind, ring, area)
stat = {'given': 0, 'near': 0, 'guess': 0, 'lmk': 0}
for it in items:
    t = it['t']
    rnd = random.Random(it['id'])
    h = it['h0']
    mh = num(t.get('min_height')) or 0
    if not mh and num(t.get('building:min_level')):
        mh = num(t['building:min_level']) * 3.4
    hide = False
    for lid, lm in landmarks.items():
        if abs(it['c'][0] - lm['c'][0]) < 150 and abs(it['c'][1] - lm['c'][1]) < 150 and (it is lm or inside(it['c'][0], it['c'][1], lm['r'][:-1])):
            hide = True
    if hide:
        stat['lmk'] += 1
        continue
    if not it['part']:
        xs_, ys_ = it['r'][:, 0], it['r'][:, 1]
        ph = []
        for gx_ in range(int(xs_.min() // cell), int(xs_.max() // cell) + 1):
            for gy_ in range(int(ys_.min() // cell), int(ys_.max() // cell) + 1):
                for p in grid.get((gx_, gy_), []):
                    if p['h0'] and inside(p['c'][0], p['c'][1], it['r'][:-1]):
                        ph.append(p['h0'])
        if ph:
            h = min(min(ph), h or 1e9, 22)
    a = it['a']
    b = t.get('building', '')
    if h is None:
        nk = near_known(it['c'], a)
        if b in ('roof', 'shed', 'hut', 'kiosk', 'garage', 'garages', 'service', 'greenhouse', 'container'):
            h = 4 + rnd.random() * 3
        elif b in ('house', 'detached', 'temple', 'church', 'chapel', 'bungalow', 'terrace', 'farm'):
            h = 7 + rnd.random() * 5
        elif nk:
            stat['near'] += 1
            h = nk * (0.7 + rnd.random() * 0.5)
        elif a < 90:
            h = 6 + rnd.random() * 5
        elif a < 400:
            h = 8 + rnd.random() * 10
        else:
            h = 9 + rnd.random() * 14
        stat['guess'] += 1
    else:
        stat['given'] += 1
    h = max(3, min(h, 500))
    if mh >= h:
        mh = 0
    if b in ('residential', 'apartments', 'dormitory'):
        kind = 1
    elif b in ('commercial', 'office', 'hotel', 'retail') or t.get('office'):
        kind = 2 if h > 55 else 0
    elif b in ('roof',) or t.get('man_made') == 'pier':
        kind = 4
    elif b in ('school', 'university', 'hospital', 'public', 'government', 'civic', 'church', 'temple', 'museum', 'stadium', 'train_station'):
        kind = 3
    elif h > 100:
        kind = 2 if (a > 700 and rnd.random() < 0.5) else 1
    elif h > 30:
        kind = 1 if rnd.random() < 0.75 else 0
    else:
        kind = 0
    out.append((it['c'][0], it['c'][1], round(h), round(mh), kind, it['r'], a))
log('建筑', len(out), stat)

LM = {}
for lid, it in landmarks.items():
    r = simplify(it['r'], 1.5)
    LM[lid] = {'x': round(it['c'][0], 1), 'y': round(it['c'][1], 1), 'h': round(it['h0'] or 0), 'r': [round(float(v), 1) for v in r[:-1].ravel()],
               'n': it['t'].get('name:en') or it['t'].get('name')}
for nid, la, lo, t in tnodes:
    if 'Tian Tan Buddha' in t.get('name:en', '') or '天壇大佛' in t.get('name', ''):
        x, y = ll(la, lo)
        LM['buddha'] = {'x': round(x, 1), 'y': round(y, 1), 'h': 34, 'r': [], 'n': 'Tian Tan Buddha'}
for lid, (x_, y_, h_, n_) in PROC.items():
    LM[lid] = {'x': x_, 'y': y_, 'h': h_, 'r': [], 'n': n_}
json.dump(LM, open(os.path.join(DATA, 'landmarks.json'), 'w'), separators=(',', ':'))

# 建成区遮罩（16 米/像素）：建筑、车行道、用地
uim, udr = gdraw((W // 16, H // 16), 16, [o[5] for o in out] + URBAN + APRON)
for cls in (ROAD1, ROAD2):
    for p, w, c in LINES[cls]:
        q = np.empty_like(p)
        q[:, 0] = p[:, 0] / 16
        q[:, 1] = (H - p[:, 1]) / 16
        udr.line(q.ravel().tolist(), fill=255, width=1)
U16 = np.asarray(uim)
U32 = Image.fromarray(U16.reshape(DH, 2, DW, 2).max((1, 3)))
URB32 = U32.filter(ImageFilter.MaxFilter(7)).filter(ImageFilter.GaussianBlur(1.2))
BM8 = np.asarray(gdraw((W // 8, H // 8), 8, [o[5] for o in out])[0]) > 0
log('建成区遮罩好了')

# 高程清理：海面归零、城区去掉楼房凸起、限制近岸坡度
L32 = LAND16.reshape(DH, 2, DW, 2).mean((1, 3)) >= 0.5


def minf(a, r):
    return np.asarray(fim(a).filter(ImageFilter.MinFilter(2 * r + 1)))


built32 = np.asarray(U32.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.GaussianBlur(2))).astype(np.float32) / 255
low = fblur(minf(DEM, 3), 3)
DEM = DEM * (1 - built32) + np.minimum(DEM, low) * built32
DEM[~L32] = 0
for _ in range(60):
    DEM = np.minimum(DEM, minf(DEM, 1) + 22)
DEM = fblur(DEM, 0.8)
DEM[~L32] = 0
HMAX = 960.0
dem8 = np.round(255 * np.sqrt(np.clip(DEM, 0, HMAX) / HMAX)).astype(np.uint8)
Image.fromarray(dem8).save(os.path.join(DATA, 'dem.png'), optimize=True)
DEMIM = fim(DEM)
log('dem.png', os.path.getsize(os.path.join(DATA, 'dem.png')) // 1024, 'KB，清理后最高 %.0f 米' % DEM.max())

# ---------------------------------------------------------------- 精细片地面
POLYS.sort(key=lambda p: -p[2])
FEATS = []     # 按绘制顺序： (kind, cls, pts, width)
for r in land_rings:
    FEATS.append(('P', LAND, r, 0))
for c, r, a in POLYS:
    if c in (GRASS, WOOD):
        FEATS.append(('P', c, r, 0))
for want in (SAND, WATER):
    for c, r, a in POLYS:
        if c == want:
            FEATS.append(('P', c, r, 0))
for p, w, c in LINES['water']:
    FEATS.append(('L', c, p, w))
for c, r, a in POLYS:
    if c == PITCH:
        FEATS.append(('P', c, r, 0))
for r in APRON:
    FEATS.append(('P', WALK, r, 0))
for p, w, c in LINES['pier']:
    FEATS.append(('L', c, p, w))
for r, c in PIERP:
    FEATS.append(('P', c, r, 0))
for k in (WALK, ROAD2, RUNWAY, ROAD1, RAIL):
    for p, w, c in LINES[k]:
        FEATS.append(('L', c, p, w))
index = {}
for fi, (k, c, p, w) in enumerate(FEATS):
    m = w + 2
    x0, x1 = int((p[:, 0].min() - m) // T), int((p[:, 0].max() + m) // T)
    y0, y1 = int((p[:, 1].min() - m) // T), int((p[:, 1].max() + m) // T)
    for tx in range(max(0, x0), min(NX - 1, x1) + 1):
        for ty in range(max(0, y0), min(NY - 1, y1) + 1):
            index.setdefault((tx, ty), []).append(fi)
log('要素', len(FEATS), '建好分片索引')

for sub in ('f', 'm'):
    os.makedirs(os.path.join(DATA, sub), exist_ok=True)
    for f in glob.glob(os.path.join(DATA, sub, '*')):
        os.remove(f)
WT = np.ones(NCLS, np.float32)
WT[ROAD1], WT[RAIL], WT[ROAD2], WT[RUNWAY], WT[PIER], WT[WALK] = 3, 2, 1.3, 2, 2, 0.8


def reduce(a, k, wt):
    h, w = a.shape
    best = np.zeros((h // k, w // k), np.float32)
    res = np.zeros((h // k, w // k), np.uint8)
    for c in range(NCLS):
        n = (a == c).reshape(h // k, k, w // k, k).sum((1, 3)).astype(np.float32) * wt[c]
        m = n > best
        res[m] = c
        best[m] = n[m]
    return res


def upcrop(im, tx, ty, res, n=2048):
    """从全图（res 米/像素，北在上）取出一片并放大到 n×n，带一圈边缘避免接缝。"""
    k = T // res
    l, tp = tx * k, (NY - 1 - ty) * k
    c = im.crop((l - 1, tp - 1, l + k + 1, tp + k + 1))
    s = n // k
    c = c.resize(((k + 2) * s, (k + 2) * s), Image.BILINEAR)
    return np.asarray(c)[s:s + n, s:s + n]


HKIM = Image.fromarray((HK16 * 255).astype(np.uint8))
LANDIM = Image.fromarray((LAND16 * 255).astype(np.uint8))
G8 = np.zeros((H // 8, W // 8), np.uint8)
fineG = [0] * (NX * NY)
tot = 0
for ty in range(NY):
    for tx in range(NX):
        im = Image.new('L', (2048, 2048), SEA)
        dr = ImageDraw.Draw(im)
        ox, oy = tx * T, (ty + 1) * T
        for fi in index.get((tx, ty), ()):
            k, c, p, w = FEATS[fi]
            q = np.empty_like(p)
            q[:, 0] = (p[:, 0] - ox) / 2
            q[:, 1] = (oy - p[:, 1]) / 2
            if k == 'P':
                dr.polygon(q.ravel().tolist(), fill=c)
            else:
                dr.line(q.ravel().tolist(), fill=c, width=max(1, round(w / 2)), joint='curve')
        g = np.asarray(im).copy()
        if (g == LAND).any():
            urb = upcrop(URB32, tx, ty, 32)
            dm = upcrop(DEMIM, tx, ty, 32)
            wild = (g == LAND) & (urb < 110)
            g[wild & ((dm < 10) | (dm > 380))] = GRASS
            g[wild & (dm >= 10) & (dm <= 380)] = WOOD
        if (g == WATER).any():
            g[(g == WATER) & (upcrop(LANDIM, tx, ty, 16) < 90)] = SEA      # 画在海面上的“水域”当海
        if (g != SEA).any():
            hk = upcrop(HKIM, tx, ty, 16)
            g[(g != SEA) & (hk < 128)] = OUT
        u = np.unique(g)
        if len(u) == 1:
            fineG[ty * NX + tx] = int(u[0])
        else:
            fineG[ty * NX + tx] = 255
            fn = os.path.join(DATA, 'f', '%d_%d.png' % (tx, ty))
            Image.fromarray(g).save(fn, optimize=True)
            tot += os.path.getsize(fn)
        r0 = (NY - 1 - ty) * 512
        G8[r0:r0 + 512, tx * 512:tx * 512 + 512] = reduce(g, 4, WT)
    log('精细片第', ty, '行，累计 %.1f MB' % (tot / 1e6))

# ---------------------------------------------------------------- 中片、远景
G8[BM8 & (G8 != SEA) & (G8 != OUT) & (G8 != ROAD1)] = BUILT
midG = []
for ty in range(NY // 4):
    for tx in range(NX // 4):
        r0 = (NY // 4 - 1 - ty) * 2048
        a = G8[r0:r0 + 2048, tx * 2048:tx * 2048 + 2048]
        u = np.unique(a)
        if len(u) == 1:
            midG.append(int(u[0]))
        else:
            midG.append(255)
            Image.fromarray(a).save(os.path.join(DATA, 'm', '%d_%d.png' % (tx, ty)), optimize=True)
WT2 = np.ones(NCLS, np.float32)
WT2[ROAD1], WT2[RUNWAY], WT2[BUILT] = 1.6, 1.5, 1.2
G16 = reduce(G8, 2, WT2)
Image.fromarray(G16).save(os.path.join(DATA, 'far.png'), optimize=True)
log('中片、远景地面好了，far.png', os.path.getsize(os.path.join(DATA, 'far.png')) // 1024, 'KB')

# ---------------------------------------------------------------- 建筑、道路分片
def pack(o, ox, oy, eps):
    r = o[5] if eps <= 0.7 else simplify(o[5], eps)
    if len(r) < 4:
        return None
    flat = []
    for p in r[:-1]:
        flat += [int(round((float(p[0]) - ox) * 2)), int(round((float(p[1]) - oy) * 2))]
    return [o[2], o[3], o[4], flat]


ft, mt, far = {}, {}, []
for o in out:
    tx, ty = int(o[0] // T), int(o[1] // T)
    ft.setdefault((tx, ty), []).append(pack(o, tx * T, ty * T, 0))
    if o[6] >= 220 or o[2] >= 45:
        mx_, my_ = int(o[0] // (4 * T)), int(o[1] // (4 * T))
        b = pack(o, mx_ * 4 * T, my_ * 4 * T, 2.5)
        if b:
            mt.setdefault((mx_, my_), []).append(b)
    if o[2] >= 70 and o[6] >= 150:
        b = pack(o, 0, 0, 5)
        if b:
            far.append(b)
vt = {}
for p in VROADS:
    L = float(np.hypot(np.diff(p[:, 0]), np.diff(p[:, 1])).sum())
    if L < 120:
        continue
    c = p[len(p) // 2]
    if not (0 <= c[0] < W and 0 <= c[1] < H) or not at16(HK16, c[0], c[1]):
        continue
    vt.setdefault((int(c[0] // T), int(c[1] // T)), []).append((L, simplify(p, 1.5)))
pt = {}
for p in PROADS:
    L = float(np.hypot(np.diff(p[:, 0]), np.diff(p[:, 1])).sum())
    if L < 45:
        continue
    c = p[0]
    if not (0 <= c[0] < W and 0 <= c[1] < H) or not at16(HK16, c[0], c[1]):
        continue
    pt.setdefault((int(c[0] // T), int(c[1] // T)), []).append((L, simplify(p, 1.5)))
fineB = [0] * (NX * NY)
tb = 0
for ty in range(NY):
    for tx in range(NX):
        bl = ft.get((tx, ty), [])
        rd = sorted(vt.get((tx, ty), []), key=lambda v: -v[0])[:110]
        pd = sorted(pt.get((tx, ty), []), key=lambda v: -v[0])[:420] if len(bl) > 120 else []
        if not bl and not rd:
            continue
        fineB[ty * NX + tx] = len(bl) or 1
        fn = os.path.join(DATA, 'f', '%d_%d.json' % (tx, ty))
        json.dump({'b': bl, 'rd': [[round(float(v), 1) for v in p.ravel()] for L, p in rd], 'pd': [[round(float(v), 1) for v in p.ravel()] for L, p in pd]}, open(fn, 'w'), separators=(',', ':'))
        tb += os.path.getsize(fn)
midB = []
for ty in range(NY // 4):
    for tx in range(NX // 4):
        bl = mt.get((tx, ty), [])
        midB.append(len(bl))
        if bl:
            fn = os.path.join(DATA, 'm', '%d_%d.json' % (tx, ty))
            json.dump({'b': bl}, open(fn, 'w'), separators=(',', ':'))
            tb += os.path.getsize(fn)
json.dump({'b': far}, open(os.path.join(DATA, 'far.json'), 'w'), separators=(',', ':'))
log('建筑分片 %.1f MB，中片建筑' % (tb / 1e6), sum(midB), '远景高楼', len(far))

# ---------------------------------------------------------------- 线路
def inmap(p):
    c = p[len(p) // 2]
    return 0 <= c[0] < W and 0 <= c[1] < H


def flat(p, eps, nd=1):
    return [round(float(v), nd) for v in simplify(p, eps).ravel()]


def plen(p):
    return float(np.hypot(np.diff(p[:, 0]), np.diff(p[:, 1])).sum())


lines = {'tram': [flat(c, 0.5) for c in stitch(tram, False) if plen(c) > 60],
         'peak': [flat(c, 0.5) for c in stitch(peak, False)],
         'cable': [flat(c, 1) for c in stitch(cable, False) if plen(c) > 300],
         'ferry': [{'n': n, 'p': flat(p, 4, 0)} for n, p in ferry if inmap(p) and plen(p) > 400],
         'runway': [flat(p, 2, 0) for p in runway if plen(p) > 1500]}
json.dump(lines, open(os.path.join(DATA, 'lines.json'), 'w'), separators=(',', ':'), ensure_ascii=False)
log('线路', {k: len(v) for k, v in lines.items()}, os.path.getsize(os.path.join(DATA, 'lines.json')) // 1024, 'KB')

# ---------------------------------------------------------------- 港铁
MTRL = {}
for rid, t, mem in MTRREL:
    net = ' '.join(t.get(k, '') for k in ('network', 'operator', 'network:en', 'operator:en', 'name'))
    if 'MTR' not in net and '港鐵' not in net:
        continue
    nm = t.get('name:en') or t.get('name') or ''
    if t.get('route') == 'light_rail' or re.search(r'Express Rail|High Speed|高速|Intercity|Through Train|Light Rail', nm + ' ' + t.get('network', '')):
        continue
    ref = t.get('ref') or ''
    if ref not in ('AEL', 'DRL', 'EAL', 'ISL', 'KTL', 'SIL', 'TCL', 'TKL', 'TML', 'TWL'):
        continue
    L = MTRL.setdefault(ref, {'zh': '', 'en': '', 'col': t.get('colour') or '#888888', 'ways': set()})
    zh = re.sub(r'[:：(（].*', '', t.get('name:zh') or t.get('name') or '').strip().replace('港鐵', '')
    en = re.sub(r'[:：(（].*', '', t.get('name:en') or '').strip().replace('MTR ', '')
    L['zh'] = L['zh'] or zh
    L['en'] = L['en'] or en
    if t.get('colour'):
        L['col'] = t['colour']
    for ty_, r, ro in mem:
        if ty_ == 1 and r in widx and ro not in ('platform', 'stop', 'platform_entry_only', 'platform_exit_only'):
            wt_ = wtags[widx[r]] or {}
            if wt_.get('railway') in ('rail', 'subway', 'light_rail', 'narrow_gauge'):
                L['ways'].add(r)
mtr = {'lines': [], 'st': []}
allseg = []
for ref, L in sorted(MTRL.items()):
    segs = [wpts(widx[r]) for r in L['ways']]
    ch = [c for c in stitch(segs, False) if plen(c) > 80]
    if not ch:
        continue
    mtr['lines'].append({'ref': ref, 'zh': L['zh'], 'en': L['en'], 'col': L['col'], 'p': [flat(c, 3, 0) for c in ch]})
    allseg.append((len(mtr['lines']) - 1, np.concatenate(ch)))
seen = {}
for nid, la, lo, t in tnodes:
    if t.get('railway') not in ('station', 'halt', 'stop') or not t.get('name'):
        continue
    if t.get('station') in ('light_rail', 'funicular') or t.get('light_rail') == 'yes' or t.get('tram') == 'yes' or t.get('usage') == 'tourism':
        continue
    x, y = ll(la, lo)
    if not (0 <= x < W and 0 <= y < H) or not at16(HK16, x, y):
        continue
    on = [li for li, pts in allseg if float(np.hypot(pts[:, 0] - x, pts[:, 1] - y).min()) < (220 if t['railway'] != 'stop' else 25)]
    if not on:
        continue
    zh = (t.get('name:zh') or t.get('name')).split(' ')[0]
    zh = re.sub(r'[（(].*|站$', '', zh)
    s = seen.setdefault(zh, {'zh': zh, 'en': '', 'px': [], 'l': set()})
    s['en'] = s['en'] or re.sub(r' *\(.*| Station$', '', t.get('name:en') or '')
    s['px'].append((x, y))
    s['l'] |= set(on)
for s in seen.values():
    a = np.array(s['px'])
    mtr['st'].append({'zh': s['zh'], 'en': s['en'], 'x': round(float(np.median(a[:, 0]))), 'y': round(float(np.median(a[:, 1]))), 'l': sorted(s['l'])})
json.dump(mtr, open(os.path.join(DATA, 'mtr.json'), 'w'), separators=(',', ':'), ensure_ascii=False)
log('港铁', [(l['ref'], l['zh'], l['col'], len(l['p'])) for l in mtr['lines']], '车站', len(mtr['st']), ' '.join(s['zh'] for s in mtr['st']))

meta = {'W': W, 'H': H, 'T': T, 'lat0': LAT0, 'lon0': LON0, 'kx': KX, 'ky': KY, 'nx': NX, 'ny': NY, 'hmax': HMAX,
        'fineG': fineG, 'fineB': fineB, 'midG': midG, 'midB': midB}
json.dump(meta, open(os.path.join(DATA, 'meta.json'), 'w'), separators=(',', ':'))
sz = sum(os.path.getsize(os.path.join(dp, f)) for dp, dn, fs in os.walk(DATA) if 'raw' not in dp for f in fs)
log('完成，data/（不含 raw）共 %.1f MB' % (sz / 1e6))
