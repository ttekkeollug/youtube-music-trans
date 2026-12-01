// 유튜브가 재생 위치보다 앞서 받아 둔 오디오(MSE에 넣는 조각)를 기록해 두었다가, 원하는 구간을
// 디코딩 가능한 파일 형태(초기화 정보 + 해당 구간 조각)로 돌려준다. page.js(MAIN world)에서 쓴다.
// WebM(Opus)과 조각난 MP4(AAC) 둘 다 지원한다.
(() => {
  const U8 = (d) => (d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength));

  // ── EBML(WebM) ──
  function vint(b, p) { // 길이 표시 포함 정수 → {len, value, unknown}
    const first = b[p];
    if (first === undefined) return null;
    let len = 1, mask = 0x80;
    while (len <= 8 && !(first & mask)) { len++; mask >>= 1; }
    if (len > 8 || p + len > b.length) return null;
    let value = first & (mask - 1), allOnes = value === mask - 1;
    for (let i = 1; i < len; i++) { value = value * 256 + b[p + i]; if (b[p + i] !== 0xff) allOnes = false; }
    return { len, value, unknown: allOnes };
  }
  function elId(b, p) { // 요소 ID (길이 표시를 지우지 않은 원래 값)
    const first = b[p];
    if (first === undefined) return null;
    let len = 1, mask = 0x80;
    while (len <= 4 && !(first & mask)) { len++; mask >>= 1; }
    if (len > 4 || p + len > b.length) return null;
    let id = 0;
    for (let i = 0; i < len; i++) id = id * 256 + b[p + i];
    return { len, id };
  }
  const ID = { EBML: 0x1a45dfa3, SEGMENT: 0x18538067, INFO: 0x1549a966, TRACKS: 0x1654ae6b, CLUSTER: 0x1f43b675, TIMECODE: 0xe7, SCALE: 0x2ad7b1 };
  function readUint(b, p, n) { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + b[p + i]; return v; }
  function concat(parts) {
    let n = 0; for (const x of parts) n += x.length;
    const out = new Uint8Array(n); let o = 0;
    for (const x of parts) { out.set(x, o); o += x.length; }
    return out;
  }

  function makeWebm() {
    let initParts = null; // [EBML 헤더, Info, Tracks]
    let scale = 1e6;      // TimecodeScale (ns)
    let pending = null;   // 잘려 들어온 클러스터 앞부분
    const clusters = [];  // {t, bytes}

    function parse(b, offsetSec) {
      let p = 0;
      while (p < b.length) {
        const id = elId(b, p); if (!id) return b.subarray(p);
        const sz = vint(b, p + id.len); if (!sz) return b.subarray(p);
        const head = id.len + sz.len, start = p + head;
        if (id.id === ID.EBML) {
          if (start + sz.value > b.length) return b.subarray(p);
          initParts = [b.slice(p, start + sz.value)];
          p = start + sz.value;
        } else if (id.id === ID.SEGMENT) {
          p = start; // 안쪽 요소로 들어간다 (크기는 무시)
        } else if (id.id === ID.INFO || id.id === ID.TRACKS) {
          if (start + sz.value > b.length) return b.subarray(p);
          const el = b.slice(p, start + sz.value);
          if (initParts) initParts.push(el);
          if (id.id === ID.INFO) { // TimecodeScale
            let q = start;
            while (q < start + sz.value) {
              const cid = elId(b, q), cs = vint(b, q + (cid ? cid.len : 0)); if (!cid || !cs) break;
              if (cid.id === ID.SCALE) scale = readUint(b, q + cid.len + cs.len, cs.value);
              q += cid.len + cs.len + cs.value;
            }
          }
          p = start + sz.value;
        } else if (id.id === ID.CLUSTER) {
          if (sz.unknown || start + sz.value > b.length) return b.subarray(p);
          // 클러스터 안 첫 Timecode
          let t = null, q = start;
          while (q < start + sz.value && t === null) {
            const cid = elId(b, q), cs = vint(b, q + (cid ? cid.len : 0)); if (!cid || !cs) break;
            if (cid.id === ID.TIMECODE) t = readUint(b, q + cid.len + cs.len, cs.value);
            q += cid.len + cs.len + cs.value;
          }
          if (t !== null) add({ t: t * scale / 1e9 + (offsetSec || 0), bytes: b.slice(p, start + sz.value) });
          p = start + sz.value;
        } else {
          // SeekHead·Cues·Void 등은 건너뛴다
          if (sz.unknown) return null;
          if (start + sz.value > b.length) return b.subarray(p);
          p = start + sz.value;
        }
      }
      return null;
    }

    return {
      push(data, offsetSec) {
        let b = U8(data);
        // 새 조각이 클러스터·헤더로 시작하면 이전에 남은 앞부분은 버린다 (탐색 등으로 이어지지 않음)
        const id = elId(b, 0);
        const fresh = id && (id.id === ID.CLUSTER || id.id === ID.EBML || id.id === ID.SEGMENT);
        if (pending && !fresh) b = concat([pending, b]);
        pending = null;
        const rest = parse(b, offsetSec);
        pending = rest && rest.length ? rest.slice() : null;
      },
      init() {
        if (!initParts || initParts.length < 2) return null;
        // Segment 크기를 '알 수 없음'으로 다시 써서, 뒤에 붙인 클러스터를 디코더가 끝까지 읽게 한다
        const seg = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
        return concat([initParts[0], seg, ...initParts.slice(1)]);
      },
      clusters,
    };
    function add(c) {
      // 같은 시각 조각이 다시 들어오면(화질 변경·탐색) 바꿔 넣는다
      const i = clusters.findIndex((x) => Math.abs(x.t - c.t) < 0.001);
      if (i >= 0) clusters[i] = c; else clusters.push(c);
      clusters.sort((a, b2) => a.t - b2.t);
    }
  }

  // ── 조각난 MP4 ──
  function boxes(b, from, to, cb) {
    let p = from;
    while (p + 8 <= to) {
      let size = readUint(b, p, 4); const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
      let head = 8;
      if (size === 1) { size = readUint(b, p + 8, 8); head = 16; } else if (size === 0) size = to - p;
      if (size < head || p + size > to) return p;
      if (cb(type, p, p + head, p + size) === false) return p + size;
      p += size;
    }
    return p;
  }
  function makeMp4() {
    let init = null, timescale = 0, pending = null, moof = null;
    const clusters = [];
    return {
      push(data, offsetSec) {
        let b = U8(data);
        if (pending) b = concat([pending, b]);
        pending = null;
        const end = boxes(b, 0, b.length, (type, s, body, e) => {
          if (type === 'ftyp') init = [b.slice(s, e)];
          else if (type === 'moov') {
            if (init) init.push(b.slice(s, e));
            // mdhd timescale
            const find = (from, to, path) => {
              let found = null;
              boxes(b, from, to, (t2, s2, b2, e2) => {
                if (t2 === path[0]) { found = path.length === 1 ? [b2, e2] : find(b2, e2, path.slice(1)); return false; }
                return true;
              });
              return found;
            };
            const md = find(body, e, ['trak', 'mdia', 'mdhd']);
            if (md) timescale = b[md[0]] === 1 ? readUint(b, md[0] + 20, 4) : readUint(b, md[0] + 12, 4);
          } else if (type === 'moof') {
            moof = { bytes: b.slice(s, e), t: null };
            boxes(b, body, e, (t2, s2, b2, e2) => {
              if (t2 !== 'traf') return true;
              boxes(b, b2, e2, (t3, s3, b3) => {
                if (t3 === 'tfdt') moof.t = b[b3] === 1 ? readUint(b, b3 + 4, 8) : readUint(b, b3 + 4, 4);
                return true;
              });
              return true;
            });
          } else if (type === 'mdat' && moof) {
            if (moof.t !== null && timescale) {
              const c = { t: moof.t / timescale + (offsetSec || 0), bytes: concat([moof.bytes, b.slice(s, e)]) };
              const i = clusters.findIndex((x) => Math.abs(x.t - c.t) < 0.001);
              if (i >= 0) clusters[i] = c; else clusters.push(c);
              clusters.sort((x, y) => x.t - y.t);
            }
            moof = null;
          }
          return true;
        });
        if (end < b.length) pending = b.slice(end);
      },
      init() { return init && init.length >= 2 ? concat(init) : null; },
      clusters,
    };
  }

  /** 지금 영상의 오디오 기록 */
  const caps = []; // {mime, kind, store, videoId, createdAt}
  function makeCapture(mime) {
    const kind = /webm/i.test(mime) ? 'webm' : /mp4/i.test(mime) ? 'mp4' : '';
    if (!kind) return null;
    const cap = { mime, kind, store: kind === 'webm' ? makeWebm() : makeMp4(), videoId: '', createdAt: Date.now(), bytes: 0 };
    caps.push(cap);
    while (caps.length > 3) caps.shift();
    return cap;
  }

  function install(getVideoId) {
    const sbMap = new WeakMap();
    const origAdd = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function (mime) {
      const sb = origAdd.apply(this, arguments);
      try { if (/^audio\//i.test(String(mime))) { const cap = makeCapture(String(mime)); if (cap) sbMap.set(sb, cap); } } catch (e) { /* 무시 */ }
      return sb;
    };
    const origAppend = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (data) {
      const cap = sbMap.get(this);
      if (cap) {
        try {
          if (!cap.videoId) cap.videoId = getVideoId() || '';
          if (cap.bytes < 80e6) { cap.store.push(data, this.timestampOffset || 0); cap.bytes += data.byteLength; }
        } catch (e) { /* 기록 실패해도 재생에는 영향 없음 */ }
      }
      return origAppend.apply(this, arguments);
    };
  }

  /** [from, to] 구간을 덮는 연속 조각 → {bytes, start, end, kind} */
  function range(videoId, from, to) {
    const cap = [...caps].reverse().find((c) => (!videoId || c.videoId === videoId) && c.store.clusters.length);
    if (!cap) return null;
    const init = cap.store.init();
    if (!init) return null;
    const cl = cap.store.clusters;
    let i = cl.findIndex((c, k) => c.t <= from && (k + 1 >= cl.length || cl[k + 1].t > from));
    if (i < 0) i = cl.findIndex((c) => c.t >= from && c.t <= Math.max(from + 2, to - 1)); // 요청 앞부분이 기록보다 이르면(영상 시작 등) 첫 조각부터
    if (i < 0) return null;
    const parts = [init];
    let k = i;
    for (; k < cl.length; k++) {
      if (k > i && cl[k].t - cl[k - 1].t > 12) break; // 끊긴 곳
      parts.push(cl[k].bytes);
      if (cl[k].t > to) break;
    }
    const last = cl[Math.min(k, cl.length - 1)];
    return { bytes: concat(parts), start: cl[i].t, endHint: last.t, kind: cap.kind, mime: cap.mime };
  }

  /** 기록된 구간 요약 (가장 앞선 시각) */
  function status(videoId) {
    const cap = [...caps].reverse().find((c) => (!videoId || c.videoId === videoId) && c.store.clusters.length);
    if (!cap) return null;
    const cl = cap.store.clusters;
    return { kind: cap.kind, first: cl[0].t, last: cl[cl.length - 1].t, count: cl.length };
  }

  globalThis.YKCapture = { install, range, status, _makeWebm: makeWebm, _makeMp4: makeMp4 };
})();
