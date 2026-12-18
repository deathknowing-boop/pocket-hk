// 口袋香港 Pocket HK —— 渲染 worker：只负责把地图块画成位图，传回主线程
importScripts('core.js');
let core = null;
self.onmessage = async e => {
  const m = e.data;
  if (m.t === 'init') {
    try {
      if (typeof OffscreenCanvas === 'undefined' || !new OffscreenCanvas(1, 1).getContext('2d')) { postMessage({ t: 'fallback' }); return; }
      core = PHKCore({ rot: m.rot });
      await core.init();
      postMessage({ t: 'ready' });
    } catch (err) { postMessage({ t: 'fallback', msg: String(err && err.stack || err) }); }
  } else if (m.t === 'job') {
    try {
      const job = await core.prepare(m.l, m.cx, m.cy);
      const bm = core.render(job, m.nt).transferToImageBitmap();
      postMessage({ t: 'done', key: m.key, l: m.l, bm }, [bm]);
    } catch (err) { postMessage({ t: 'err', key: m.key, msg: String(err && err.stack || err) }); }
  }
};
