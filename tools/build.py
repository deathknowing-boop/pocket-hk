#!/usr/bin/python3
# 把 data/raw/ 里的 OpenStreetMap 数据处理成网页用的两份文件：
#   data/ground.png  地面分类图（调色板 PNG，2 米一个像素）
#   data/city.json   建筑、电车线、渡轮线
# 用法：/usr/bin/python3 tools/build.py   （需要 numpy 不需要，只要 PIL）
import json, math, os, random, sys, time
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, 'data', 'raw')
LAT0, LON0, LAT1, LON1 = 22.262, 114.130, 22.325, 114.210
KX = 111320 * math.cos(math.radians((LAT0 + LAT1) / 2))
KY = 110574
W = (LON1 - LON0) * KX
H = (LAT1 - LAT0) * KY
R = 2.0  # 米 / 像素
PW, PH = int(W / R) + 1, int(H / R) + 1

SEA, LAND, GRASS, WOOD, ROAD1, ROAD2, WALK, PITCH, SAND, WATER, PIER, RAIL = range(12)


def xy(p):
    return ((p['lon'] - LON0) * KX, (p['lat'] - LAT0) * KY)


def px(pt):
    return (pt[0] / R, (H - pt[1]) / R)


def load(name):
    return json.load(open(os.path.join(RAW, name)))['elements']


def rings_of(e):
    """返回这个要素的外环列表（每个环是米坐标点列）。"""
    if e['type'] == 'way':
        g = e.get('geometry')
        if not g:
            return []
        pts = [xy(p) for p in g]
        return [pts]
    segs = []
    for m in e.get('members', []):
        if m.get('type') == 'way' and m.get('role') in ('outer', '') and m.get('geometry'):
            segs.append([xy(p) for p in m['geometry']])
    rings = []
    key = lambda p: (round(p[0], 1), round(p[1], 1))
    while segs:
        cur = segs.pop()
        changed = True
        while key(cur[0]) != key(cur[-1]) and changed:
            changed = False
            for i, s in enumerate(segs):
                if key(s[0]) == key(cur[-1]):
                    cur = cur + s[1:]
                elif key(s[-1]) == key(cur[-1]):
                    cur = cur + s[::-1][1:]
                elif key(s[-1]) == key(cur[0]):
                    cur = s + cur[1:]
                elif key(s[0]) == key(cur[0]):
                    cur = s[::-1] + cur[1:]
                else:
                    continue
                segs.pop(i)
                changed = True
                break
        if len(cur) >= 4:
            rings.append(cur)
    return rings


def area(pts):
    a = 0
    for i in range(len(pts) - 1):
        a += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1]
    return a / 2


def simplify(pts, eps):
    if len(pts) < 4:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    st = [(0, len(pts) - 1)]
    while st:
        a, b = st.pop()
        ax, ay = pts[a]
        bx, by = pts[b]
        dx, dy = bx - ax, by - ay
        L = math.hypot(dx, dy)
        md, mi = 0, -1
        for i in range(a + 1, b):
            d = abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / L if L > 1e-6 else math.hypot(pts[i][0] - ax, pts[i][1] - ay)
            if d > md:
                md, mi = d, i
        if md > eps:
            keep[mi] = True
            st.append((a, mi))
            st.append((mi, b))
    return [p for p, k in zip(pts, keep) if k]


def inside(pt, poly):
    x, y = pt
    c = False
    j = len(poly) - 1
    for i in range(len(poly)):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            c = not c
        j = i
    return c


def num(s):
    try:
        return float(str(s).replace('m', '').split(';')[0].strip())
    except Exception:
        return None


# ---------------------------------------------------------------- 地面
t0 = time.time()
land = load('land.json')
ways = load('ways.json')

mask = Image.new('I', (PW, PH), 0)
md = ImageDraw.Draw(mask)
COAST = 1
seeds = []  # (px, py, 是否海)
for e in land:
    if e.get('tags', {}).get('natural') != 'coastline' or e['type'] != 'way':
        continue
    pts = [xy(p) for p in e['geometry']]
    md.line([px(p) for p in pts], fill=COAST, width=2)
    for a, b in zip(pts, pts[1:]):
        dx, dy = b[0] - a[0], b[1] - a[1]
        L = math.hypot(dx, dy)
        if L < 6:
            continue
        mx, my = (a[0] + b[0]) / 2, (a[1] + b[1]) / 2
        nx, ny = dy / L, -dx / L  # 行进方向右手边是海
        seeds.append((mx + nx * 7, my + ny * 7, True))
        seeds.append((mx - nx * 7, my - ny * 7, False))
votes = {}
nid = 2
for sx, sy, is_sea in seeds:
    X, Y = int(sx / R), int((H - sy) / R)
    if not (0 <= X < PW and 0 <= Y < PH):
        continue
    v = mask.getpixel((X, Y))
    if v == COAST:
        continue
    if v == 0:
        ImageDraw.floodfill(mask, (X, Y), nid)
        v = nid
        nid += 1
    s = votes.setdefault(v, [0, 0])
    s[0 if is_sea else 1] += 1
sea_ids = {k for k, (a, b) in votes.items() if a > b}
print('区域', len(votes), '海', len(sea_ids), '%.0fs' % (time.time() - t0))
g = mask.point(lambda v: SEA if v in sea_ids else LAND, 'L') if False else None
# Image.point 对 I 模式不支持 lambda，用查表的办法逐像素转换
data = mask.tobytes()
import array
arr = array.array('i')
arr.frombytes(data)
lut = {k: (SEA if k in sea_ids else LAND) for k in range(nid)}
ground = Image.frombytes('L', (PW, PH), bytes(lut[v] for v in arr))
gd = ImageDraw.Draw(ground)

POLY = [
    (lambda t: t.get('landuse') in ('grass', 'meadow', 'recreation_ground', 'cemetery') or t.get('leisure') in ('park', 'garden', 'golf_course', 'playground') or t.get('natural') == 'grassland', GRASS),
    (lambda t: t.get('natural') in ('wood', 'scrub') or t.get('landuse') == 'forest', WOOD),
    (lambda t: t.get('natural') == 'beach', SAND),
    (lambda t: t.get('natural') == 'water', WATER),
    (lambda t: t.get('leisure') in ('pitch', 'track'), PITCH),
]
for test, cls in POLY:
    for e in land:
        t = e.get('tags', {})
        if not test(t):
            continue
        for ring in rings_of(e):
            if len(ring) >= 4 and math.hypot(ring[0][0] - ring[-1][0], ring[0][1] - ring[-1][1]) < 1:
                gd.polygon([px(p) for p in ring], fill=cls)

ROADW = {'motorway': (14, ROAD1), 'trunk': (13, ROAD1), 'primary': (12, ROAD1), 'secondary': (10, ROAD1),
         'tertiary': (8, ROAD2), 'residential': (7, ROAD2), 'unclassified': (7, ROAD2), 'living_street': (6, ROAD2),
         'service': (4, ROAD2), 'motorway_link': (7, ROAD1), 'trunk_link': (7, ROAD1), 'primary_link': (7, ROAD1),
         'pedestrian': (5, WALK), 'footway': (2, WALK), 'path': (2, WALK), 'steps': (2, WALK)}
tram, ferry, peak = [], [], []


def hidden(t):
    return t.get('tunnel') in ('yes', 'building_passage') or (num(t.get('layer')) or 0) < 0


# 码头先画，路盖在上面
for e in ways:
    t = e.get('tags', {})
    if t.get('man_made') in ('pier', 'breakwater') and e.get('geometry'):
        pts = [xy(p) for p in e['geometry']]
        if len(pts) >= 4 and pts[0] == pts[-1]:
            gd.polygon([px(p) for p in pts], fill=PIER)
        else:
            gd.line([px(p) for p in pts], fill=PIER, width=3)
for order in (WALK, ROAD2, ROAD1):
    for e in ways:
        t = e.get('tags', {})
        hw = t.get('highway')
        if hw not in ROADW or hidden(t) or not e.get('geometry'):
            continue
        w, cls = ROADW[hw]
        if cls != order:
            continue
        if cls == WALK and t.get('area') == 'yes':
            gd.polygon([px(xy(p)) for p in e['geometry']], fill=WALK)
            continue
        lanes = num(t.get('lanes'))
        if lanes and cls != WALK:
            w = max(w, lanes * 3.3)
        gd.line([px(xy(p)) for p in e['geometry']], fill=cls, width=max(1, round(w / R)), joint='curve')
for e in ways:
    t = e.get('tags', {})
    rw = t.get('railway')
    if not e.get('geometry'):
        continue
    pts = [xy(p) for p in e['geometry']]
    if rw in ('rail', 'light_rail') and not hidden(t):
        gd.line([px(p) for p in pts], fill=RAIL, width=2)
    if rw == 'tram' and not hidden(t):
        tram.append(pts)
    if rw == 'funicular':
        peak.append(pts)
        gd.line([px(p) for p in pts], fill=RAIL, width=1)
    if t.get('route') == 'ferry':
        ferry.append({'n': t.get('name:zh') or t.get('name') or '', 'p': pts})

pal = [0] * 768
for i in range(12):
    pal[i * 3:i * 3 + 3] = [i * 20, i * 20, i * 20]
ground.putpalette(pal)
ground.save(os.path.join(ROOT, 'data', 'ground.png'), optimize=True)
print('地面图', PW, PH, '%.0fs' % (time.time() - t0))

# ---------------------------------------------------------------- 建筑
bld = load('bld.json')
items = []
for e in bld:
    t = e.get('tags', {})
    if t.get('building') in ('no',) or t.get('location') == 'underground':
        continue
    for ring in rings_of(e):
        if len(ring) < 4 or math.hypot(ring[0][0] - ring[-1][0], ring[0][1] - ring[-1][1]) > 1:
            continue
        ring = simplify(ring, 0.7)
        a = area(ring)
        if abs(a) < 14 or len(ring) < 4:
            continue
        if a < 0:
            ring = ring[::-1]
        cx = sum(p[0] for p in ring[:-1]) / (len(ring) - 1)
        cy = sum(p[1] for p in ring[:-1]) / (len(ring) - 1)
        if not (0 <= cx <= W and 0 <= cy <= H):
            continue
        items.append({'r': ring, 'a': abs(a), 'c': (cx, cy), 't': t, 'part': 'building:part' in t and 'building' not in t, 'id': e['id']})

# 有分体（building:part）的建筑：轮廓只留作裙楼
cell = 60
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


out = []
named = []
stat = {'given': 0, 'guess': 0}
for it in items:
    t = it['t']
    rnd = random.Random(it['id'])
    h = height_of(t)
    mh = num(t.get('min_height')) or 0
    if not mh and num(t.get('building:min_level')):
        mh = num(t['building:min_level']) * 3.4
    if not it['part']:
        xs = [p[0] for p in it['r']]
        ys = [p[1] for p in it['r']]
        ph = []
        for gx in range(int(min(xs) // cell), int(max(xs) // cell) + 1):
            for gy in range(int(min(ys) // cell), int(max(ys) // cell) + 1):
                for p in grid.get((gx, gy), []):
                    if inside(p['c'], it['r']):
                        hh = height_of(p['t'])
                        if hh:
                            ph.append(hh)
        if ph:
            h = min(min(ph), h or 1e9, 22)
    a = it['a']
    b = t.get('building', '')
    if h is None:
        stat['guess'] += 1
        if b in ('roof', 'shed', 'hut', 'kiosk', 'garage', 'garages', 'service'):
            h = 4 + rnd.random() * 3
        elif b in ('house', 'detached', 'temple', 'church', 'chapel'):
            h = 8 + rnd.random() * 8
        elif a < 70:
            h = 8 + rnd.random() * 14
        elif a < 260:
            h = rnd.choice([18, 22, 26, 30, 45, 60, 75, 90]) + rnd.random() * 8
        elif a < 1000:
            h = rnd.choice([40, 60, 80, 95, 110, 125, 140]) + rnd.random() * 10
        elif a < 3200:
            h = rnd.choice([20, 30, 45, 70, 95, 120]) + rnd.random() * 10
        else:
            h = 12 + rnd.random() * 22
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
    flat = []
    for p in it['r'][:-1]:
        flat += [round(p[0] * 2), round(p[1] * 2)]
    out.append([round(h), round(mh), kind, flat])
    nm = t.get('name:zh') or t.get('name')
    if nm and (h > 150 or t.get('tourism') or t.get('amenity') in ('ferry_terminal', 'place_of_worship') or a > 4000):
        named.append([nm, t.get('name:en') or t.get('name', ''), round(it['c'][0]), round(it['c'][1]), round(h)])

city = {'W': round(W), 'H': round(H), 'R': R, 'bbox': [LAT0, LON0, LAT1, LON1], 'kx': KX, 'ky': KY,
        'b': out,
        'tram': [[round(v, 1) for p in simplify(l, 0.5) for v in p] for l in tram],
        'peak': [[round(v, 1) for p in simplify(l, 0.5) for v in p] for l in peak],
        'ferry': [{'n': f['n'], 'p': [round(v) for p in simplify(f['p'], 3) for v in p]} for f in ferry]}
json.dump(city, open(os.path.join(ROOT, 'data', 'city.json'), 'w'), separators=(',', ':'), ensure_ascii=False)
json.dump(named, open(os.path.join(RAW, 'named.json'), 'w'), ensure_ascii=False, indent=0)
print('建筑', len(out), stat, '电车线', len(tram), '渡轮线', len(ferry), '有名字的', len(named))
print('city.json %.1f MB' % (os.path.getsize(os.path.join(ROOT, 'data', 'city.json')) / 1e6),
      'ground.png %.0f KB' % (os.path.getsize(os.path.join(ROOT, 'data', 'ground.png')) / 1e3), '%.0fs' % (time.time() - t0))
