# 核对 places.js 里的坐标：到 OSM 缓存里按名字找同名要素，报告偏差（米）。
# 用法：/usr/bin/python3 -I tools/places_check.py [额外要查的名字 …]
# 只读 data/raw/cache（由 extract.py 生成），不联网。
import json, math, os, pickle, re, sys
import site
site.addsitedir(site.getusersitepackages())
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, 'data', 'raw', 'cache')
KX, KY = 102952.27, 110574.0

# 名字对不上时用的别名（OSM 里的写法）
ALIAS = {
    'ifc': ['國際金融中心二期'], 'hkcec': ['香港會議展覽中心'], 'wheel': ['香港摩天輪'],
    'pier7': ['中環天星碼頭', '中環7號碼頭', '中環七號碼頭'], 'tstpier': ['尖沙咀天星碼頭'],
    'clock': ['前九廣鐵路鐘樓', '尖沙咀鐘樓'], 'wk': ['西九文化區', 'M+'], 'temple': ['廟街'],
    'fruit': ['油麻地果欄', '水果批發市場'], 'ladies': ['通菜街'], 'polyu': ['香港理工大學'],
    'whampoa': ['黃埔號'], 'pottinger': ['砵典乍街'], 'escalator': ['中環至半山自動扶梯', '中環至半山自動扶手電梯系統'],
    'macau': ['港澳碼頭', '香港港澳碼頭'], 'peaktram': ['花園道', '中環(山頂纜車)', '山頂纜車中環總站'],
    'peak': ['凌霄閣'], 'lugard': ['盧吉道觀景台', '盧吉道'], 'zoo': ['香港動植物公園'], 'sogo': ['崇光百貨', '崇光'],
    'racecourse': ['跑馬地馬場', '快活谷馬場'], 'chunyeung': ['春秧街'], 'nppier': ['北角碼頭', '北角渡輪碼頭'],
    'wcpier': ['灣仔碼頭', '灣仔渡輪碼頭'], 'hunghom': ['紅磡'], 'culture': ['香港文化中心'],
    'buddha': ['天壇大佛'], 'airport': ['香港國際機場'], 'disney': ['香港迪士尼樂園'], 'ocean': ['香港海洋公園', '海洋公園'],
    'stanley': ['赤柱市集', '赤柱大街', '美利樓'], 'saikung': ['西貢公眾碼頭', '西貢碼頭'], 'taio': ['大澳'],
    'cheungchau': ['長洲渡輪碼頭', '長洲碼頭', '長洲'], 'tsingma': ['青馬大橋'], 'lionrock': ['獅子山'],
    'taimo': ['大帽山'], 'wongtaisin': ['嗇色園黃大仙祠', '黃大仙祠'], 'chilin': ['志蓮淨苑'], 'kaitak': ['啟德郵輪碼頭'],
    'shatin': ['沙田馬場'], 'tenk': ['萬佛寺'], 'cuhk': ['香港中文大學'], 'wetland': ['香港濕地公園'],
    'goldcoast': ['黃金海岸'], 'repulse': ['淺水灣泳灘', '淺水灣'], 'aberdeen': ['香港仔避風塘', '珍寶海鮮舫'],
    'shek_o': ['石澳泳灘', '石澳'], 'dragon': ['龍脊', '打爛埕頂山'], 'highisland': ['萬宜水庫東壩', '東壩'],
    'lamma': ['榕樹灣', '榕樹灣碼頭'], 'mui_wo': ['梅窩碼頭', '梅窩'], 'np360': ['昂坪市集', '昂坪'],
    'tungchung': ['東涌'], 'hzmb': ['港珠澳大橋香港口岸'], 'tuenmun': ['屯門公園'], 'yuenlong': ['元朗公園'],
    'taipo': ['大埔海濱公園'], 'plover': ['船灣淡水湖主壩', '大尾篤'], 'lantau': ['鳳凰山'], 'sunset': ['大東山'],
    'science': ['香港科學園'], 'kwuntong': ['觀塘海濱花園'], 'sharp': ['蚺蛇尖'], 'pengchau': ['坪洲'],
    'lmc': ['落馬洲'], 'kamtin': ['吉慶圍'], 'pingshan': ['聚星樓'], 'westk': ['香港西九龍站', '香港西九龍'],
    'cyberport': ['數碼港'], 'kowloonwall': ['九龍寨城公園'], 'nanlian': ['南蓮園池'], 'tsingyi': ['青衣公園'],
    'mapo': ['馬屎洲'], 'lei': ['鯉魚門'], 'tko': ['將軍澳海濱公園', '將軍澳'], 'clearwater': ['清水灣第二灣泳灘', '大廟灣'],
}

d = np.load(os.path.join(RAW, 'ways.npz'))
off, LAT, LON, OK = d['off'], d['lat'], d['lon'], d['ok']
tg = pickle.load(open(os.path.join(RAW, 'tags.pkl'), 'rb'))
feats = []   # (名字集合, lat, lon, 类型)
for i, t in enumerate(tg['wtags']):
    if not t or not ('name' in t or 'name:zh' in t):
        continue
    a, b = off[i], off[i + 1]
    ok = OK[a:b]
    if not ok.any():
        continue
    feats.append((t, float(LAT[a:b][ok].mean()), float(LON[a:b][ok].mean()), 'w'))
for nid, la, lo, t in tg['nodes']:
    if 'name' in t or 'name:zh' in t:
        feats.append((t, la, lo, 'n'))


def names(t):
    return [t.get(k, '') for k in ('name:zh', 'name', 'name:en', 'alt_name', 'official_name:zh') if t.get(k)]


NM = [names(f[0]) for f in feats]
BLOB = ['\n'.join(n) for n in NM]
EX = {}
for i, n in enumerate(NM):
    EX.setdefault(n[0], []).append(i)


def find(keys, lat=None, lon=None, n=3):
    out = []
    for k in keys:
        idx = EX.get(k) or [i for i, b in enumerate(BLOB) if k in b]
        for t, la, lo, ty in (feats[i] for i in idx):
            dist = math.hypot((lo - lon) * KX, (la - lat) * KY) if lat is not None else 0
            # 整栋建筑、站点优先于马路
            w = 0 if (t.get('building') or t.get('tourism') or t.get('amenity') or t.get('leisure') or t.get('natural') or t.get('place') or t.get('man_made')) else 1
            out.append((w if lat is None else 0, dist, la, lo, names(t)[0], ty, k))
        if out:
            break
    out.sort()
    return out[:n]


src = open(os.path.join(ROOT, 'places.js'), encoding='utf-8').read()
rows = re.findall(r"\{ id: '(\w+)', zh: '([^']+)', en: (?:'[^']*'|\"[^\"]*\"), cat: '\w+', lat: ([\d.]+), lon: ([\d.]+)", src)
have = {r[0] for r in rows}
print('== 已有地点（偏差 > 150 米的打 !）')
for pid, zh, la, lo in rows:
    la, lo = float(la), float(lo)
    r = find(ALIAS.get(pid, []) + [zh], la, lo, 1)
    if not r:
        print('  ? %-12s %s  没找到同名要素' % (pid, zh))
        continue
    _, dist, la2, lo2, nm, ty, k = r[0]
    print('  %s %-12s %-14s %5.0f 米 → %.4f, %.4f  [%s %s]' % ('!' if dist > 150 else ' ', pid, zh, dist, la2, lo2, ty, nm[:24]))

print('== 候选新地点')
for pid, keys in ALIAS.items():
    if pid in have:
        continue
    for _, _, la, lo, nm, ty, k in find(keys, None, None, 2):
        print('  %-12s %.4f, %.4f  [%s %s]' % (pid, la, lo, ty, nm[:30]))
for k in sys.argv[1:]:
    for _, _, la, lo, nm, ty, _k in find([k], None, None, 5):
        print('  %-12s %.4f, %.4f  [%s %s]' % (k, la, lo, ty, nm[:30]))
