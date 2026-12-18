#!/usr/bin/python3
# 第一步：把 OSM 的 .osm.pbf 提取包解析成本地缓存（data/raw/cache/），给 build.py 用。
# 自带最小的 PBF 解析，不依赖 osmium。
# 用法：/usr/bin/python3 -I tools/extract.py
import os, pickle, struct, sys, time, zlib
import site
site.addsitedir(site.getusersitepackages())
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, 'data', 'raw')
SRC = os.path.join(RAW, 'pbf', 'hk.osm.pbf')
OUT = os.path.join(RAW, 'cache')


def fields(buf):
    """逐个给出 protobuf 消息里的 (字段号, 值)；长度型的值是 bytes。"""
    i, n = 0, len(buf)
    while i < n:
        key = 0
        s = 0
        while True:
            b = buf[i]
            i += 1
            key |= (b & 127) << s
            if b < 128:
                break
            s += 7
        f, wt = key >> 3, key & 7
        if wt == 0:
            v = 0
            s = 0
            while True:
                b = buf[i]
                i += 1
                v |= (b & 127) << s
                if b < 128:
                    break
                s += 7
            yield f, v
        elif wt == 2:
            L = 0
            s = 0
            while True:
                b = buf[i]
                i += 1
                L |= (b & 127) << s
                if b < 128:
                    break
                s += 7
            yield f, buf[i:i + L]
            i += L
        elif wt == 5:
            i += 4
        elif wt == 1:
            i += 8
        else:
            raise ValueError('wiretype %d' % wt)


def packed(buf):
    out = []
    x = 0
    s = 0
    for b in buf:
        if b < 128:
            out.append(x | (b << s))
            x = 0
            s = 0
        else:
            x |= (b & 127) << s
            s += 7
    return out


def zz(v):
    return (v >> 1) ^ -(v & 1)


def deltas(buf):
    a = np.array(packed(buf), dtype=np.uint64)
    a = (a >> np.uint64(1)).astype(np.int64) ^ -(a & np.uint64(1)).astype(np.int64)
    return np.cumsum(a)


def blobs(path):
    with open(path, 'rb') as f:
        while True:
            h = f.read(4)
            if len(h) < 4:
                return
            head = f.read(struct.unpack('>I', h)[0])
            typ, size = None, 0
            for fn, v in fields(head):
                if fn == 1:
                    typ = bytes(v).decode()
                elif fn == 3:
                    size = v
            body = f.read(size)
            data = None
            for fn, v in fields(body):
                if fn == 1:
                    data = bytes(v)
                elif fn == 3:
                    data = zlib.decompress(v)
            yield typ, data


def main():
    t0 = time.time()
    os.makedirs(OUT, exist_ok=True)
    nid, nlat, nlon = [], [], []
    tnodes = []            # (id, lat, lon, tags)
    wid, wtags, wrefs, woff = [], [], [], [0]
    rels = []              # (id, tags, [(type, ref, role)])
    nref = 0
    for typ, data in blobs(SRC):
        if typ != 'OSMData':
            continue
        strs, groups = [], []
        gran, lat0, lon0 = 100, 0, 0
        for fn, v in fields(data):
            if fn == 1:
                strs = [bytes(s).decode('utf-8', 'replace') for f2, s in fields(v) if f2 == 1]
            elif fn == 2:
                groups.append(v)
            elif fn == 17:
                gran = v
            elif fn == 19:
                lat0 = v
            elif fn == 20:
                lon0 = v
        for g in groups:
            for fn, v in fields(g):
                if fn == 2:      # DenseNodes
                    ids = lats = lons = None
                    kv = []
                    for f2, x in fields(v):
                        if f2 == 1:
                            ids = deltas(x)
                        elif f2 == 8:
                            lats = deltas(x)
                        elif f2 == 9:
                            lons = deltas(x)
                        elif f2 == 10:
                            kv = packed(x)
                    la = (lat0 + gran * lats) * 1e-9
                    lo = (lon0 + gran * lons) * 1e-9
                    nid.append(ids)
                    nlat.append(la)
                    nlon.append(lo)
                    if kv:
                        j = 0
                        k = 0
                        m = len(kv)
                        while k < m:
                            if kv[k] == 0:
                                j += 1
                                k += 1
                                continue
                            t = {}
                            while k < m and kv[k] != 0:
                                t[strs[kv[k]]] = strs[kv[k + 1]]
                                k += 2
                            k += 1
                            if 'name' in t or 'railway' in t or 'natural' in t or 'aeroway' in t or 'tourism' in t or 'station' in t:
                                tnodes.append((int(ids[j]), float(la[j]), float(lo[j]), t))
                            j += 1
                elif fn == 1:    # 单个 Node（少见）
                    i0 = la = lo = 0
                    for f2, x in fields(v):
                        if f2 == 1:
                            i0 = zz(x)
                        elif f2 == 8:
                            la = zz(x)
                        elif f2 == 9:
                            lo = zz(x)
                    nid.append(np.array([i0], dtype=np.int64))
                    nlat.append(np.array([(lat0 + gran * la) * 1e-9]))
                    nlon.append(np.array([(lon0 + gran * lo) * 1e-9]))
                elif fn == 3:    # Way
                    i0 = 0
                    ks = vs = ()
                    refs = None
                    for f2, x in fields(v):
                        if f2 == 1:
                            i0 = x
                        elif f2 == 2:
                            ks = packed(x)
                        elif f2 == 3:
                            vs = packed(x)
                        elif f2 == 8:
                            refs = deltas(x)
                    if refs is None or len(refs) < 2:
                        continue
                    wid.append(i0)
                    wtags.append({strs[a]: strs[b] for a, b in zip(ks, vs)} if ks else None)
                    wrefs.append(refs)
                    nref += len(refs)
                    woff.append(nref)
                elif fn == 4:    # Relation
                    i0 = 0
                    ks = vs = roles = types = ()
                    mem = None
                    for f2, x in fields(v):
                        if f2 == 1:
                            i0 = x
                        elif f2 == 2:
                            ks = packed(x)
                        elif f2 == 3:
                            vs = packed(x)
                        elif f2 == 8:
                            roles = packed(x)
                        elif f2 == 9:
                            mem = deltas(x)
                        elif f2 == 10:
                            types = packed(x)
                    t = {strs[a]: strs[b] for a, b in zip(ks, vs)}
                    if t.get('type') in ('multipolygon', 'route', 'boundary', 'site', 'building'):
                        rels.append((i0, t, [(ty, int(m), strs[r]) for ty, m, r in zip(types, mem, roles)]))
    nid = np.concatenate(nid)
    nlat = np.concatenate(nlat)
    nlon = np.concatenate(nlon)
    o = np.argsort(nid)
    nid, nlat, nlon = nid[o], nlat[o], nlon[o]
    refs = np.concatenate(wrefs)
    pos = np.searchsorted(nid, refs)
    pos[pos >= len(nid)] = 0
    ok = nid[pos] == refs
    print('节点', len(nid), '路', len(wid), '关系', len(rels), '有名节点', len(tnodes), '找不到的引用', int((~ok).sum()), '%.0fs' % (time.time() - t0))
    np.savez(os.path.join(OUT, 'ways.npz'), lat=nlat[pos].astype(np.float64), lon=nlon[pos].astype(np.float64),
             ok=ok, off=np.array(woff, dtype=np.int64), wid=np.array(wid, dtype=np.int64),
             first=refs[np.array(woff[:-1])], last=refs[np.array(woff[1:]) - 1])
    pickle.dump({'wtags': wtags, 'rels': rels, 'nodes': tnodes}, open(os.path.join(OUT, 'tags.pkl'), 'wb'), protocol=4)
    print('写好了 %.0fs' % (time.time() - t0))


if __name__ == '__main__':
    main()
