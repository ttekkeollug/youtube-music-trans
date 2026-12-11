// AI MR · MR 파일: 원곡 대신 '반주'를 영상 시간에 정확히 맞춰 들려준다.
//  · AI: 유튜브가 미리 받아 둔 오디오를 앞당겨 디코딩 → HTDemucs로 보컬 분리 → 원곡 − 보컬(위상 반전 상쇄) = 반주
//  · MR 파일: 사용자가 가진 MR(반주) 파일을 원곡과 샘플 단위로 맞춘 뒤 원곡 대신 재생.
//    맞춘 뒤 '원곡 − MR'(위상 반전)이 얼마나 상쇄되는지 재서 같은 MR인지 확인한다.
//  · 둘 다 준비되지 않은 구간은 주파수 처리(lib/mr-worklet.js)가 대신한다.
(() => {
  const Sing = globalThis.YKSing;
  const SR = 44100;
  const CH = 20, PRE = 2, POST = 1; // AI 한 번에 20초(앞 2초·뒤 1초 여유 포함해 분리)
  const AHEAD = 40;                 // 재생 위치보다 이만큼 앞까지 미리 분리

  // ── 페이지(page.js)에 오디오 구간 요청 ──
  let seq = 0;
  const pend = new Map();
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.source !== 'ykp-main' || e.data.type !== 'reply') return;
    const f = pend.get(e.data.id);
    if (f) { pend.delete(e.data.id); f(e.data.data); }
  });
  function askPage(type, extra, timeout = 5000) {
    return new Promise((res) => {
      const id = 'a' + (++seq);
      const t = setTimeout(() => { pend.delete(id); res(null); }, timeout);
      pend.set(id, (d) => { clearTimeout(t); res(d); });
      window.postMessage({ source: 'ykp-iso', id, type, ...extra }, location.origin);
    });
  }
  async function decode(bytes) {
    const oac = new OfflineAudioContext(2, 1, SR);
    return oac.decodeAudioData(bytes);
  }
  async function originalRange(vid, from, to) {
    const r = await askPage('audioRange', { videoId: vid, from, to });
    if (!r || !r.bytes) return null;
    const buf = await decode(r.bytes);
    return { buf, start: r.start };
  }

  // ── AI 분리 페이지(확장 프로그램 전용 숨은 iframe) ──
  const extOrigin = new URL(chrome.runtime.getURL('')).origin;
  let frame = null, frameLoaded = null, reqSeq = 0;
  const reqs = new Map();
  const listeners = new Set();
  const S = {
    ai: 'off',       // off / loading / ready / error
    progress: null,  // {got,total}
    ep: '',          // webgpu / wasm
    speed: null,     // 실시간 대비 배속 (2.0 = 노래보다 2배 빠름)
    error: '',
    file: null,      // {name, offset, gain, matchDb, medianDb, ok, buf}
    fileBusy: false,
    cover: '',       // 지금 들리는 것: ai / file / dsp
    aheadSec: 0,
  };
  const notify = () => { for (const f of listeners) try { f(S); } catch (e) { /* 무시 */ } };

  function ensureFrame() {
    if (frame && frame.isConnected) return frameLoaded;
    frame = document.createElement('iframe');
    frame.src = chrome.runtime.getURL('ai/ai.html');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText = 'position:fixed;left:-20px;top:-20px;width:1px;height:1px;border:0;opacity:0;pointer-events:none;';
    frameLoaded = new Promise((res) => frame.addEventListener('load', () => res(), { once: true }));
    (document.body || document.documentElement).appendChild(frame);
    return frameLoaded;
  }
  window.addEventListener('message', (e) => {
    if (!frame || e.source !== frame.contentWindow || e.origin !== extOrigin) return;
    const d = e.data;
    if (!d || d.source !== 'ykp-ai') return;
    if (d.type === 'progress') { S.progress = { got: d.got, total: d.total, phase: d.phase || 'download' }; notify(); return; }
    const r = reqs.get(d.id);
    if (!r) return;
    reqs.delete(d.id);
    if (d.type === 'error') r.reject(new Error(d.error)); else r.resolve(d);
  });
  async function call(msg, transfer) {
    await ensureFrame();
    const id = 'j' + (++reqSeq);
    return new Promise((resolve, reject) => {
      reqs.set(id, { resolve, reject });
      frame.contentWindow.postMessage({ source: 'ykp-ai-req', id, ...msg }, extOrigin, transfer || []);
    });
  }

  async function initAI(force) {
    if (S.ai === 'ready' || S.ai === 'loading') return S.ai === 'ready';
    S.ai = 'loading'; S.error = ''; notify();
    try {
      const r = await call({ type: 'init', force });
      S.ai = 'ready'; S.ep = r.ep; S.progress = null; notify();
      return true;
    } catch (e) {
      S.ai = 'error'; S.error = String(e.message || e); notify();
      return false;
    }
  }

  /** 속도 테스트: 10초짜리 소리를 분리하는 데 걸린 시간 */
  async function bench() {
    if (!(await initAI())) return null;
    const r = await call({ type: 'bench', seconds: 10 });
    S.speed = 10 / (r.ms / 1000); S.ep = r.ep; notify();
    return { speed: S.speed, ep: r.ep, ms: r.ms };
  }

  // ── 반주 조각 (영상 시간 기준) ──
  const E = { vid: '', chunks: [], inflight: false, waitUntil: 0, anchor: null, sources: [], scheduledTo: null, lastPlan: 0 };
  function resetVideo(vid) {
    stopAll();
    E.vid = vid; E.chunks = []; E.inflight = false; E.waitUntil = 0;
  }
  function chunkAt(t) { return E.chunks.find((c) => c.start <= t + 0.02 && t < c.end - 0.1); }
  function chainEnd(c) {
    let end = c.end, guard = 0;
    for (;;) {
      const n = E.chunks.find((x) => Math.abs(x.start - end) < 0.002);
      if (!n || ++guard > 200) return end;
      end = n.end;
    }
  }

  async function planAI(video) {
    if (E.inflight || Date.now() < E.waitUntil || S.ai !== 'ready') return;
    const t = video.currentTime;
    const c = chunkAt(t);
    const start = c ? chainEnd(c) : Math.max(0, Math.floor(t * 10) / 10);
    S.aheadSec = c ? Math.max(0, chainEnd(c) - t) : 0;
    if (start - t > AHEAD) return;
    E.inflight = true;
    const vid = E.vid;
    try {
      // 처음(또는 건너뛴 직후)에는 짧게 잘라 AI 반주를 빨리 시작하고, 이어지는 조각은 길게
      const len = c ? CH : 8;
      const o = await originalRange(vid, start - PRE, start + len + POST);
      if (!o || vid !== E.vid) { E.waitUntil = Date.now() + 1500; return; }
      const availEnd = o.start + o.buf.duration;
      const segEnd = Math.min(start + len, availEnd - POST);
      if (segEnd - start < 3 || o.start > start + 0.05) { E.waitUntil = Date.now() + 1500; return; } // 아직 덜 받아짐
      const inFrom = Math.max(o.start, start - PRE), inTo = Math.min(availEnd, segEnd + POST);
      const i0 = Math.round((inFrom - o.start) * SR), i1 = Math.round((inTo - o.start) * SR);
      const s0 = Math.round((start - o.start) * SR), s1 = Math.round((segEnd - o.start) * SR);
      const ch0 = o.buf.getChannelData(0), ch1 = o.buf.numberOfChannels > 1 ? o.buf.getChannelData(1) : ch0;
      const origL = ch0.slice(s0, s1), origR = ch1.slice(s0, s1);
      const L = ch0.slice(i0, i1), R = ch1.slice(i0, i1);
      const res = await call({ type: 'separate', left: L, right: R }, [L.buffer, R.buffer]);
      if (vid !== E.vid) return;
      S.speed = ((i1 - i0) / SR) / (res.ms / 1000); S.ep = res.ep;
      // 위상 반전 상쇄: 반주 = 원곡 − 보컬
      const off = s0 - i0, n = s1 - s0;
      const ac = Sing._audio().ctx;
      const buf = ac.createBuffer(2, n, SR);
      const iL = new Float32Array(n), iR = new Float32Array(n);
      for (let i = 0; i < n; i++) { iL[i] = origL[i] - res.vl[i + off]; iR[i] = origR[i] - res.vr[i + off]; }
      storeVocal(vid, start, res.vl, res.vr, off, n);
      buf.copyToChannel(iL, 0); buf.copyToChannel(iR, 1);
      E.chunks.push({ id: Math.random(), start, end: start + n / SR, buf, kind: 'ai' });
      E.chunks.sort((a, b) => a.start - b.start);
      // 멀리 지난 조각은 버린다 (메모리)
      E.chunks = E.chunks.filter((x) => x.end > t - 60 && x.start < t + 180);
      notify();
    } catch (e) {
      S.error = String(e.message || e); E.waitUntil = Date.now() + 4000; notify();
    } finally {
      E.inflight = false;
    }
  }

  // ── 박자 색칠용 보컬 조각: AI가 분리한 보컬(모노)을 영상 시간 기준으로 보관 ──
  const VC = { vid: '', chunks: [], inflight: false, waitUntil: 0, want: false };
  function storeVocal(vid, start, vl, vr, off, n) {
    if (VC.vid !== vid) { VC.vid = vid; VC.chunks = []; }
    const d = new Float32Array(n);
    for (let i = 0; i < n; i++) d[i] = (vl[i + off] + vr[i + off]) / 2;
    VC.chunks = VC.chunks.filter((c) => c.end <= start + 0.001 || c.start >= start + n / SR - 0.001);
    VC.chunks.push({ start, end: start + n / SR, data: d });
    VC.chunks.sort((a, b) => a.start - b.start);
  }
  function vcChainEnd(t) {
    let c = VC.chunks.find((x) => x.start <= t + 0.02 && t < x.end - 0.1);
    if (!c) return null;
    let end = c.end, guard = 0;
    for (;;) { const nx = VC.chunks.find((x) => Math.abs(x.start - end) < 0.002); if (!nx || ++guard > 200) return end; end = nx.end; }
  }
  /** from~to를 빈틈 없이 덮는 보컬이 있으면 {buf, start} */
  function vocalRange(vid, from, to) {
    if (VC.vid !== vid) return null;
    const end = vcChainEnd(from);
    if (end == null || end < to) return null;
    const first = VC.chunks.find((x) => x.start <= from + 0.02 && from < x.end - 0.1);
    const parts = [];
    let t = first.start;
    for (let guard = 0; guard < 200 && t < to; guard++) { const c = VC.chunks.find((x) => Math.abs(x.start - t) < 0.002); if (!c) break; parts.push(c.data); t = c.end; }
    let len = 0; for (const x of parts) len += x.length;
    const data = new Float32Array(len); let o = 0;
    for (const x of parts) { data.set(x, o); o += x.length; }
    return { buf: { sampleRate: SR, numberOfChannels: 1, duration: len / SR, getChannelData: () => data }, start: first.start };
  }
  async function planVocal(video, vid) {
    if (!VC.want || VC.inflight || Date.now() < VC.waitUntil || S.ai !== 'ready') return;
    if (VC.vid !== vid) { VC.vid = vid; VC.chunks = []; }
    const t = video.currentTime;
    VC.chunks = VC.chunks.filter((x) => x.end > t - 30 && x.start < t + 120);
    const ce = vcChainEnd(t);
    const start = ce != null ? ce : Math.max(0, Math.floor(t * 10) / 10);
    if (start - t > 30) return;
    VC.inflight = true;
    try {
      const len = ce != null ? 15 : 8;
      const o = await originalRange(vid, start - PRE, start + len + POST);
      if (!o || vid !== VC.vid) { VC.waitUntil = Date.now() + 1500; return; }
      const availEnd = o.start + o.buf.duration;
      const segEnd = Math.min(start + len, availEnd - POST);
      if (segEnd - start < 3 || o.start > start + 0.05) { VC.waitUntil = Date.now() + 1500; return; }
      const inFrom = Math.max(o.start, start - PRE), inTo = Math.min(availEnd, segEnd + POST);
      const i0 = Math.round((inFrom - o.start) * SR), i1 = Math.round((inTo - o.start) * SR);
      const s0 = Math.round((start - o.start) * SR), s1 = Math.round((segEnd - o.start) * SR);
      const ch0 = o.buf.getChannelData(0), ch1 = o.buf.numberOfChannels > 1 ? o.buf.getChannelData(1) : ch0;
      const L = ch0.slice(i0, i1), R = ch1.slice(i0, i1);
      const res = await call({ type: 'separate', left: L, right: R }, [L.buffer, R.buffer]);
      if (vid !== VC.vid) return;
      S.speed = ((i1 - i0) / SR) / (res.ms / 1000); S.ep = res.ep;
      storeVocal(vid, start, res.vl, res.vr, s0 - i0, s1 - s0);
    } catch (e) {
      VC.waitUntil = Date.now() + 4000;
    } finally {
      VC.inflight = false;
    }
  }

  // ── 재생 (AudioBufferSourceNode를 영상 시간에 맞춰 예약) ──
  function stopAll() {
    for (const s of E.sources) { try { s.node.stop(); s.node.disconnect(); } catch (e) { /* 무시 */ } }
    E.sources = []; E.anchor = null;
  }
  function schedule(list, video) {
    const { ctx, g } = Sing._audio();
    const rate = video.playbackRate || 1;
    const when = ctx.currentTime + 0.06;
    const media = video.currentTime + 0.06 * rate;
    stopAll();
    E.anchor = { ctxTime: when, media, rate, list };
    extend(list);
  }
  function extend(list) {
    const { ctx, g } = Sing._audio();
    const a = E.anchor;
    if (!a) return;
    const nowMedia = a.media + (ctx.currentTime - a.ctxTime) * a.rate;
    for (const c of list) {
      if (c.end <= nowMedia || E.sources.some((s) => s.c === c)) continue;
      if (c.start > nowMedia + 30) continue; // 너무 먼 것은 나중에
      // 이미 예약된 조각과 이어지는지(또는 지금 위치를 덮는지)
      const covers = c.start <= nowMedia + 0.05;
      const follows = E.sources.some((s) => Math.abs(s.c.end - c.start) < 0.002);
      if (!covers && !follows) continue;
      const node = ctx.createBufferSource();
      node.buffer = c.buf;
      node.playbackRate.value = a.rate;
      let gainNode = null;
      if (c.gain && c.gain !== 1) { gainNode = ctx.createGain(); gainNode.gain.value = c.gain; node.connect(gainNode).connect(g.ai); } else node.connect(g.ai);
      let startCtx = a.ctxTime + (c.start - a.media) / a.rate, offset = 0;
      if (startCtx < a.ctxTime) { offset = a.media - c.start; startCtx = a.ctxTime; }
      if (offset < 0) { startCtx -= offset / a.rate; offset = 0; }
      try { node.start(startCtx, Math.max(0, offset)); } catch (e) { continue; }
      E.sources.push({ c, node });
    }
    E.sources = E.sources.filter((s) => s.c.end > nowMedia - 1);
  }

  let mode = 'auto', mrOn = false, driftHits = 0;
  // 지금 시각을 덮는 반주 고르기: AI 조각 → (AI가 못 따라오면) MR 파일 → 없으면 주파수 처리
  function pick(t) {
    const fileOk = S.file && S.file.ok !== false;
    const at = (list) => list.find((x) => x.start <= t + 0.02 && t < x.end - 0.1);
    if (mode === 'file') return fileOk && at(S.file.chunks) ? { kind: 'file', list: S.file.chunks } : null;
    if (mode === 'ai' || mode === 'auto') {
      if (S.ai === 'ready' && at(E.chunks)) return { kind: 'ai', list: E.chunks };
      if (mode === 'auto' && fileOk && at(S.file.chunks)) return { kind: 'file', list: S.file.chunks };
    }
    return null;
  }

  function tick() {
    try { tickInner(); } catch (e) { S.error = 'tick: ' + (e && e.message || e); notify(); }
  }
  function tickInner() {
    const p = document.querySelector('.html5-video-player');
    const video = p && p.querySelector('video');
    // 박자 색칠: MR AI가 돌고 있지 않으면 보컬만 따로 미리 분리해 둔다
    if (VC.want && video && !video.paused && p && !p.classList.contains('ad-showing')) {
      const v0 = new URL(location.href).searchParams.get('v') || '';
      const mrAi = mrOn && (mode === 'ai' || mode === 'auto') && Sing._audio().g;
      if (!mrAi && Math.abs((video.playbackRate || 1) - 1) < 0.001) planVocal(video, v0);
    }
    if (!mrOn || !video || !Sing._audio().g) { if (E.sources.length) stopAll(); Sing.setAiCover(false); setCover(''); return; }
    const vid = new URL(location.href).searchParams.get('v') || '';
    if (vid !== E.vid) { resetVideo(vid); if (S.file && S.file.vid !== vid) clearFile(true); }
    const ad = p.classList.contains('ad-showing');
    // 그래픽카드가 노래 속도를 못 따라가고(1배 미만) MR 파일이 있으면 AI는 쉬게 한다
    const aiSlow = S.speed && S.speed < 1 && mode === 'auto' && S.file && S.file.ok !== false;
    if ((mode === 'ai' || mode === 'auto') && S.ai === 'ready' && !ad && !aiSlow) planAI(video);
    const t = video.currentTime;
    // 재생 속도를 바꿨으면 미리 만든 반주는 음정까지 바뀌므로 쓰지 않고 주파수 처리로 (영상 소리는 음정 유지)
    const rateOff = Math.abs((video.playbackRate || 1) - 1) > 0.001;
    const sel = ad || rateOff ? null : pick(t);
    if (!sel || video.paused || video.seeking) {
      if (E.sources.length) stopAll();
      Sing.setAiCover(false);
      setCover(mrOn ? 'dsp' : '');
      return;
    }
    const { kind, list } = sel;
    const rate = video.playbackRate || 1;
    const a = E.anchor;
    let resync = !a || a.list !== list || a.rate !== rate;
    if (!resync) {
      const { ctx } = Sing._audio();
      const expected = a.media + (ctx.currentTime - a.ctxTime) * a.rate;
      if (Math.abs(expected - t) > 0.06) driftHits++; else driftHits = 0;
      if (driftHits >= 2) resync = true;
    }
    if (resync) { driftHits = 0; schedule(list, video); } else extend(list);
    Sing.setAiCover(true);
    setCover(kind);
  }
  function setCover(k) { if (S.cover !== k) { S.cover = k; notify(); } }
  setInterval(tick, 100);
  for (const ev of ['seeking', 'pause', 'ratechange']) document.addEventListener(ev, () => { E.anchor && stopAll(); }, true);

  // ── MR 파일: 원곡과 맞추기 + 위상 반전으로 같은 MR인지 확인 ──
  function fft(re, im, inv) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (inv ? 2 : -2) * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let j = 0; j < len / 2; j++) {
          const a = i + j, b = a + len / 2;
          const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
          const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
        }
      }
    }
  }
  function mono(buf) {
    const a = buf.getChannelData(0), b = buf.numberOfChannels > 1 ? buf.getChannelData(1) : a;
    const m = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) m[i] = (a[i] + b[i]) / 2;
    return m;
  }
  function decimate(x, f) { // 상자 필터로 평균 후 f배 줄이기
    const n = Math.floor(x.length / f), y = new Float64Array(n);
    for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < f; k++) s += x[i * f + k]; y[i] = s / f; }
    return y;
  }
  /** a(원곡 일부)가 b(MR 전체)의 어디에 있는지: 반환 lag → a[i] ≈ b[i + lag] */
  function xcorrLag(a, b, prefer) {
    let n = 1; while (n < a.length + b.length) n <<= 1;
    const ar = new Float64Array(n), ai = new Float64Array(n), br = new Float64Array(n), bi = new Float64Array(n);
    ar.set(a); br.set(b);
    fft(ar, ai, false); fft(br, bi, false);
    for (let i = 0; i < n; i++) { // conj(A)·B
      const r = ar[i] * br[i] + ai[i] * bi[i], im = ar[i] * bi[i] - ai[i] * br[i];
      ar[i] = r; ai[i] = im;
    }
    fft(ar, ai, true);
    let best = -Infinity, lag = 0;
    for (let i = 0; i < n; i++) {
      const L = i < n / 2 ? i : i - n;
      if (L < -a.length || L > b.length) continue;
      if (ar[i] > best) { best = ar[i]; lag = L; }
    }
    // 반복되는 곡(같은 반주가 여러 번)은 봉우리가 여럿 → 거의 같은 높이(97% 이상)면 prefer(예상 위치)에 가까운 쪽
    if (typeof prefer === 'function') {
      let pick = lag, pd = prefer(lag);
      for (let i = 1; i < n - 1; i++) {
        if (ar[i] < best * 0.97 || ar[i] < ar[i - 1] || ar[i] < ar[i + 1]) continue;
        const L = i < n / 2 ? i : i - n;
        if (L < -a.length || L > b.length) continue;
        const d = prefer(L);
        if (d < pd) { pd = d; pick = L; }
      }
      return pick;
    }
    return lag;
  }

  function refineLag(om, mm, lagC) {
    const w0 = Math.min(Math.round(1 * SR), Math.max(0, om.length - Math.round(5 * SR)));
    const wn = Math.min(om.length - w0, Math.round(4 * SR));
    const M = Math.round(0.05 * SR);
    const a = new Float64Array(wn), b = new Float64Array(wn + 2 * M);
    for (let i = 0; i < wn; i++) a[i] = om[w0 + i];
    for (let i = 0; i < b.length; i++) { const j = w0 + lagC - M + i; b[i] = j >= 0 && j < mm.length ? mm[j] : 0; }
    const d = xcorrLag(a, b); // a[i] ≈ b[i + d]
    return lagC - M + Math.max(0, Math.min(2 * M, d));
  }

  async function loadFile(file, video) {
    if (S.fileBusy) return S.file;
    S.fileBusy = true; S.error = ''; notify();
    try {
      await Sing.ensureGraph(video);
      const mr = await decode(await file.arrayBuffer());
      const vid = E.vid || new URL(location.href).searchParams.get('v') || '';
      // 원곡: 지금 위치부터 받아 둔 만큼(최대 25초)
      const t0 = Math.max(0, video.currentTime - 1);
      const o = await originalRange(vid, t0, t0 + 25);
      if (!o || o.buf.duration < 6) throw new Error('원곡 소리를 아직 충분히 받지 못했어요. 몇 초 재생한 뒤 다시 시도해 주세요.');
      const om = mono(o.buf), mm = mono(mr);
      // 1) 대략 맞추기 (약 4kHz)
      const D = 11, fs = SR / D;
      // MR이 영상과 거의 같이 시작한다고 보고(보통 그렇다), 반복 구간이면 그쪽 후보를 고른다
      const lagC = xcorrLag(decimate(om, D), decimate(mm, D), (L) => Math.abs(o.start - (L * D) / SR)) * D;
      // 2) 샘플 단위로 다듬기: 원래 해상도로 ±50ms 안에서 다시 상호상관 (저음 주기에 속지 않게 고음까지 본다)
      const lag = refineLag(om, mm, lagC);
      // MR의 0초가 영상 몇 초에 오는지
      const offset = o.start - lag / SR;
      // 3) 크기 맞추기 + 위상 반전 상쇄로 일치 확인 (0.5초 단위)
      const oL = o.buf.getChannelData(0), oR = o.buf.numberOfChannels > 1 ? o.buf.getChannelData(1) : oL;
      const mL = mr.getChannelData(0), mR = mr.numberOfChannels > 1 ? mr.getChannelData(1) : mL;
      let num = 0, den = 0;
      for (let i = 0; i < oL.length; i++) { const j = i + lag; if (j < 0 || j >= mL.length) continue; num += oL[i] * mL[j] + oR[i] * mR[j]; den += mL[j] * mL[j] + mR[j] * mR[j]; }
      const gain = den > 0 ? num / den : 1;
      const win = Math.round(SR / 2), ratios = [];
      for (let s = 0; s + win <= oL.length; s += win) {
        let eo = 0, er = 0;
        for (let i = s; i < s + win; i++) {
          const j = i + lag; if (j < 0 || j >= mL.length) continue;
          const rl = oL[i] - gain * mL[j], rr = oR[i] - gain * mR[j];
          eo += oL[i] * oL[i] + oR[i] * oR[i]; er += rl * rl + rr * rr;
        }
        if (eo > 1e-4) ratios.push(10 * Math.log10((er + 1e-12) / eo));
      }
      ratios.sort((x, y) => x - y);
      const matchDb = ratios.length ? ratios[Math.floor(ratios.length * 0.1)] : 0; // 보컬이 쉬는 부분: 거의 다 상쇄돼야 같은 MR
      const medianDb = ratios.length ? ratios[Math.floor(ratios.length / 2)] : 0;
      const ok = matchDb < -15;
      // 재생용 AudioBuffer (영상 시간 offset부터)
      const ac = Sing._audio().ctx;
      const pb = ac.createBuffer(2, mr.length, SR);
      pb.copyToChannel(mL, 0); pb.copyToChannel(mR, 1);
      S.file = { name: file.name, vid, offset, gain, matchDb, medianDb, ok, lagSamples: lag, coarseFs: fs, chunks: [{ id: Math.random(), start: offset, end: offset + mr.duration, buf: pb, gain, kind: 'file' }] };
      stopAll();
      notify();
      return S.file;
    } catch (e) {
      S.error = String(e.message || e); notify();
      return null;
    } finally {
      S.fileBusy = false; notify();
    }
  }
  function clearFile(silent) { S.file = null; stopAll(); if (!silent) notify(); }

  globalThis.YKAiMR = {
    state: () => S,
    onChange: (f) => { listeners.add(f); return () => listeners.delete(f); },
    setMode: (m) => { mode = m; stopAll(); notify(); },
    setOn: (on) => { mrOn = on; if (!on) { stopAll(); Sing.setAiCover(false); } notify(); },
    initAI, bench, loadFile, clearFile,
    setVocalWant: (on) => { VC.want = !!on; },
    vocalRange,
    _debug: () => ({ inflight: E.inflight, chunks: E.chunks.map((c) => [+c.start.toFixed(2), +c.end.toFixed(2)]), waitUntil: E.waitUntil - Date.now(), vid: E.vid, mode, mrOn }),
    _askPage: askPage, range: originalRange, _chunks: () => E.chunks, _anchor: () => E.anchor,
    _xcorrLag: xcorrLag, _decimate: decimate, _refineLag: refineLag,
  };
})();
