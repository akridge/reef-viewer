// Minimal Cloud Optimized GeoTIFF reader: range-reads the header and only the JPEG tiles on screen, decoded by the browser.
export class COG {
  static async open(url) {
    const c = new COG(); c.url = url;
    let b = await c.range(0, 65536), v = new DataView(b);
    const le = v.getUint16(0) === 0x4949, big = v.getUint16(2, le) === 43;
    const need = async (o, n) => { if (o + n > v.byteLength && !c.whole) { b = await c.range(0, Math.max(o + n, v.byteLength * 4)); v = new DataView(b); } };
    const u64 = o => Number(v.getBigUint64(o, le)), size = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 12: 8, 13: 4, 16: 8 };
    let off = big ? u64(8) : v.getUint32(4, le); c.levels = [];
    while (off) {
      await need(off, 1024);
      const n = big ? u64(off) : v.getUint16(off, le), e0 = off + (big ? 8 : 2), es = big ? 20 : 12, t = {};
      await need(off, n * es + 32);
      for (let i = 0; i < n; i++) {
        const e = e0 + i * es, tag = v.getUint16(e, le), ty = v.getUint16(e + 2, le), cnt = big ? u64(e + 4) : v.getUint32(e + 4, le);
        const len = cnt * (size[ty] || 1), inl = len <= (big ? 8 : 4), vo = e + (big ? 12 : 8), p = inl ? vo : big ? u64(vo) : v.getUint32(vo, le);
        if (![256, 257, 259, 322, 323, 324, 325, 347, 33550, 33922, 254].includes(tag)) continue;
        await need(p, len);
        const rd = { 1: o => v.getUint8(o), 7: o => v.getUint8(o), 3: o => v.getUint16(o, le), 4: o => v.getUint32(o, le), 12: o => v.getFloat64(o, le), 13: o => v.getUint32(o, le), 16: u64 }[ty];
        t[tag] = Array.from({ length: cnt }, (_, k) => rd(p + k * size[ty]));
      }
      if (!((t[254]?.[0] || 0) & 4)) c.levels.push({ w: t[256][0], h: t[257][0], tw: t[322][0], th: t[323][0], off: t[324], len: t[325], tab: t[347] && new Uint8Array(t[347]), comp: t[259][0] });
      if (!c.res && t[33550]) { c.res = t[33550]; c.tie = t[33922]; }
      off = big ? u64(e0 + n * es) : v.getUint32(e0 + n * es, le);
    }
    c.levels.sort((a, b) => b.w - a.w); c.w = c.levels[0].w; c.h = c.levels[0].h; c.cache = new Map(); c.busy = 0; c.queue = [];
    if (c.levels[0].comp !== 7) throw new Error('This COG is not JPEG compressed');
    return c;
  }
  // the same picture as plain image files, for hosts that cannot reach the bucket: dir/<level>-<tile>.jpg
  static tiles(dir, levels) { const c = new COG(); Object.assign(c, { dir, levels, w: levels[0].w, h: levels[0].h, cache: new Map(), busy: 0, queue: [] }); return c; }
  async range(o, n) {
    if (this.whole) return this.whole.slice(o, o + n);
    const r = await fetch(this.url, { headers: { Range: `bytes=${o}-${o + n - 1}` } });
    if (!r.ok) throw new Error(`Orthomosaic request failed (${r.status})`);
    const b = await r.arrayBuffer();
    if (r.status === 200) { this.whole = b; return b.slice(o, o + n); } // server without range support
    return b;
  }
  level(scale) { // scale = screen pixels per full-resolution pixel
    let k = 0; while (k + 1 < this.levels.length && this.levels[k + 1].w / this.w >= scale * .9) k++; return k;
  }
  // returns a decoded tile, or undefined and calls done() when it arrives
  tile(k, i, done) {
    const key = k + ':' + i, c = this.cache.get(key);
    if (c) { this.cache.delete(key); this.cache.set(key, c); return c.img; }
    const e = { img: null }; this.cache.set(key, e);
    this.queue.push({ key, run: async () => {
      try {
        if (this.dir) { const r = await fetch(`${this.dir}${k}-${i}.jpg`); if (r.ok) { e.img = await createImageBitmap(await r.blob()); done(); } return; }
        const L = this.levels[k], n = L.len[i]; if (!n) return;
        let d = new Uint8Array(await this.range(L.off[i], n));
        if (L.tab) { const j = new Uint8Array(L.tab.length - 2 + d.length - 2); j.set(L.tab.subarray(0, L.tab.length - 2)); j.set(d.subarray(2), L.tab.length - 2); d = j; }
        e.img = await createImageBitmap(new Blob([d], { type: 'image/jpeg' })); done();
      } catch (x) { this.cache.delete(key); this.onerror?.(x); }
    } });
    this.pump();
    while (this.cache.size > Math.max(24, 260 * 512 * 512 / (this.levels[0].tw * this.levels[0].th))) { const [k0, v0] = this.cache.entries().next().value; v0.img?.close(); this.cache.delete(k0); }
  }
  pump() {
    while (this.busy < 8 && this.queue.length) { this.busy++; this.queue.pop().run().finally(() => { this.busy--; this.pump(); }); }
    if (this.queue.length > 60) for (const q of this.queue.splice(0, this.queue.length - 60)) this.cache.delete(q.key); // drop stale requests
  }
}
