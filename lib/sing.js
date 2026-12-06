// 노래방 기능: MR 모드(보컬 줄이기) + 마이크 점수
// 영상 소리를 Web Audio로 받아 ① 가운데 보컬을 상쇄하고 ② 원곡 음정과 내 마이크 음정을 비교한다.
(() => {
  const NOTE = ['도', '도#', '레', '레#', '미', '파', '파#', '솔', '솔#', '라', '라#', '시'];

  let ctx = null;
  const graphs = new WeakMap(); // video → graph
  let g = null;                 // 현재 영상의 graph
  let mrOn = false;

  // ── 오디오 그래프 ──
  /** 사용자가 누른 순간 호출: 오디오를 깨워 둔다 */
  function prime() {
    try {
      if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    } catch (e) { /* 무시 */ }
  }

  // MR 강도: 약하게(악기 보존) / 보통 / 강하게(보컬을 더 많이 지움, 악기도 조금 깎임)
  const MR_PRESETS = {
    soft: { strength: 1, extra: 0.6, width: 0.35, subWidth: 0.45 },
    normal: { strength: 1, extra: 0.95, width: 0.5, subWidth: 0.6 },
    strong: { strength: 1, extra: 1, width: 0.6, subWidth: 3 },
  };
  let mrLevel = 'normal';

  /** AudioWorklet(별도 오디오 스레드)로 만들고, 안 되면 같은 처리를 ScriptProcessor로 */
  async function createMRNode() {
    try {
      if (!ctx.__ykpMR) ctx.__ykpMR = ctx.audioWorklet.addModule(chrome.runtime.getURL('lib/mr-worklet.js'));
      await ctx.__ykpMR;
      const node = new AudioWorkletNode(ctx, 'ykp-mr', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
      const set = (prm) => node.port.postMessage(prm);
      set(MR_PRESETS[mrLevel]);
      return { node, set, kind: 'worklet' };
    } catch (e) {
      ctx.__ykpMR = null;
      const dsp = globalThis.YKMrDsp && globalThis.YKMrDsp.createMR(ctx.sampleRate);
      if (!dsp) throw new Error('MR 처리기를 불러오지 못했어요.');
      const node = ctx.createScriptProcessor(2048, 2, 2); // 메인 스레드라 여유 있게
      node.onaudioprocess = (ev) => {
        const i = ev.inputBuffer, o = ev.outputBuffer;
        dsp.process(i.getChannelData(0), i.numberOfChannels > 1 ? i.getChannelData(1) : i.getChannelData(0), o.getChannelData(0), o.getChannelData(1));
      };
      const set = (prm) => Object.assign(dsp.params, prm);
      set(MR_PRESETS[mrLevel]);
      return { node, set, kind: 'script' };
    }
  }

  // ── 키(음정) 조절: 출력 맨 끝에서 음정만 바꾼다 (lib/key-worklet.js) ──
  let keyRatio = 1;
  async function createKeyNode() {
    try {
      if (!ctx.__ykpKey) ctx.__ykpKey = ctx.audioWorklet.addModule(chrome.runtime.getURL('lib/key-worklet.js'));
      await ctx.__ykpKey;
      const node = new AudioWorkletNode(ctx, 'ykp-key', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
      return { node, set: (r) => node.port.postMessage({ ratio: r }), kind: 'worklet' };
    } catch (e) {
      ctx.__ykpKey = null;
      const dsp = globalThis.YKKeyDsp && globalThis.YKKeyDsp.createKey(ctx.sampleRate);
      if (!dsp) throw new Error('키 조절 처리기를 불러오지 못했어요.');
      const node = ctx.createScriptProcessor(2048, 2, 2);
      node.onaudioprocess = (ev) => {
        const i = ev.inputBuffer, o = ev.outputBuffer;
        dsp.process(i.getChannelData(0), i.numberOfChannels > 1 ? i.getChannelData(1) : i.getChannelData(0), o.getChannelData(0), o.getChannelData(1));
      };
      return { node, set: (r) => dsp.setRatio(r), kind: 'script' };
    }
  }
  /** 음정 비율 바꾸기 (1 = 원래 음정). 반환 {ok, error} */
  async function setKey(video, ratio) {
    ratio = Math.max(0.25, Math.min(4, +ratio || 1));
    keyRatio = ratio;
    try {
      if (ratio === 1 && !graphs.get(video)) return { ok: true }; // 원래 음정이면 영상 소리를 붙잡지 않는다
      const gr = await ensureGraph(video);
      gr.key.set(ratio);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  }

  function setMRLevel(level) {
    if (!MR_PRESETS[level]) return;
    mrLevel = level;
    if (g && g.mr) g.mr.set(MR_PRESETS[level]);
  }

  async function ensureGraph(video) {
    prime();
    let gr = graphs.get(video);
    if (gr) { g = gr; return gr; }
    // 오디오가 깨어 있지 않은 상태에서 영상 소리를 연결하면 소리가 끊기므로 연결하지 않는다
    if (ctx.state !== 'running') {
      await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
      if (ctx.state !== 'running') throw new Error('오디오를 시작하지 못했어요. 한 번 더 눌러 주세요.');
    }
    gr = graphs.get(video);
    if (gr) { g = gr; return gr; }
    video.addEventListener('play', () => { if (ctx.state === 'suspended') ctx.resume().catch(() => {}); });
    let src;
    try { src = ctx.createMediaElementSource(video); } // 한 영상 요소에 한 번만 가능
    catch (e) { throw new Error('다른 확장 프로그램(볼륨 증폭·이퀄라이저 등)이 영상 소리를 쓰고 있어요. 그 확장을 끄고 새로고침해 주세요.'); }
    const out = ctx.createGain();
    const key = await createKeyNode();
    key.set(keyRatio);
    out.connect(key.node).connect(ctx.destination);

    // 원음 경로
    const dry = ctx.createGain();
    src.connect(dry).connect(out);

    // MR 경로: 주파수별로 가운데(보컬) 성분을 빼고 줄이는 처리기 (lib/mr-worklet.js)
    const wet = ctx.createGain();
    wet.gain.value = 0;
    const mr = await createMRNode();
    src.connect(mr.node).connect(wet);
    wet.connect(out);

    // 모노 음원 판별용 (왼쪽 − 오른쪽이 거의 0이면 보컬을 지울 수 없다)
    const split = ctx.createChannelSplitter(2);
    src.connect(split);
    const l = ctx.createGain(), r = ctx.createGain();
    r.gain.value = -1;
    split.connect(l, 0); split.connect(r, 1);
    const side = ctx.createGain();
    l.connect(side); r.connect(side);
    const sideAn = ctx.createAnalyser(); sideAn.fftSize = 2048;
    const midAn = ctx.createAnalyser(); midAn.fftSize = 2048;
    side.connect(sideAn); src.connect(midAn);

    // 원곡 음정 분석용: 가운데 소리를 보컬 대역으로
    const refHp = ctx.createBiquadFilter(); refHp.type = 'highpass'; refHp.frequency.value = 140;
    const refLp = ctx.createBiquadFilter(); refLp.type = 'lowpass'; refLp.frequency.value = 1100;
    const refAn = ctx.createAnalyser(); refAn.fftSize = 2048;
    src.connect(refHp).connect(refLp).connect(refAn);

    // AI 반주·MR 파일 재생용 출구 (원곡 대신 들려줌)
    const ai = ctx.createGain();
    ai.gain.value = 0;
    ai.connect(out);

    gr = { video, src, dry, wet, sideAn, midAn, refAn, mr, ai, key };
    graphs.set(video, gr);
    g = gr;
    return gr;
  }

  function rms(buf) {
    let s = 0;
    for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
    return Math.sqrt(s / buf.length);
  }

  /** 모노 음원이면 (왼쪽 − 오른쪽)이 거의 0 → MR이 무음이 된다 */
  function sideRatio(gr) {
    const a = new Float32Array(gr.sideAn.fftSize), b = new Float32Array(gr.midAn.fftSize);
    gr.sideAn.getFloatTimeDomainData(a); gr.midAn.getFloatTimeDomainData(b);
    const m = rms(b);
    return m < 0.003 ? null : rms(a) / m;
  }

  /** MR 모드 켜기/끄기. 반환 {ok, error} */
  // 출력 경로: MR 꺼짐 → 원음 / MR 켜짐 + AI·MR 파일 반주가 지금 구간을 덮음 → 반주 / 그 밖 → 주파수 처리
  let aiCover = false;
  function applyRoute() {
    if (!g) return;
    const t = ctx.currentTime;
    const dry = mrOn ? 0 : 1, ai = mrOn && aiCover ? 1 : 0, wet = mrOn && !aiCover ? 1 : 0;
    g.dry.gain.setTargetAtTime(dry, t, 0.03);
    g.wet.gain.setTargetAtTime(wet, t, 0.03);
    g.ai.gain.setTargetAtTime(ai, t, 0.03);
  }
  function setAiCover(on) { if (aiCover !== on) { aiCover = on; applyRoute(); } }

  async function setMR(video, on) {
    try {
      if (!on && !graphs.get(video)) { mrOn = false; return { ok: true }; }
      await ensureGraph(video);
      mrOn = on;
      applyRoute();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  }

  // ── 음정 찾기 (정규화 자기상관, 4배 다운샘플) ──
  const DS = 4;
  function detectPitch(buf, sr, minClarity) {
    const n = Math.floor(buf.length / DS);
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < DS; k++) s += buf[i * DS + k]; x[i] = s / DS; }
    const level = rms(x);
    if (level < 0.008) return { level, freq: 0, clarity: 0 };
    const fs = sr / DS;
    const minLag = Math.floor(fs / 1000), maxLag = Math.min(n - 2, Math.ceil(fs / 75));
    const nsdf = new Float32Array(maxLag + 2);
    for (let tau = minLag; tau <= maxLag + 1; tau++) {
      let ac = 0, e = 0;
      for (let i = 0; i + tau < n; i++) { ac += x[i] * x[i + tau]; e += x[i] * x[i] + x[i + tau] * x[i + tau]; }
      nsdf[tau] = e > 0 ? (2 * ac) / e : 0;
    }
    // MPM: 양수 구간마다 최댓값 → 전체 최댓값의 0.9 이상인 첫 봉우리
    const peaks = [];
    let best = 0;
    for (let tau = minLag + 1; tau <= maxLag; tau++) {
      if (nsdf[tau] > 0 && nsdf[tau] >= nsdf[tau - 1] && nsdf[tau] > nsdf[tau + 1]) {
        peaks.push(tau);
        if (nsdf[tau] > best) best = nsdf[tau];
      }
    }
    if (!peaks.length || best < minClarity) return { level, freq: 0, clarity: best };
    const tau = peaks.find((t) => nsdf[t] >= best * 0.9);
    const a = nsdf[tau - 1], b = nsdf[tau], c = nsdf[tau + 1];
    const shift = (a - 2 * b + c) ? 0.5 * (a - c) / (a - 2 * b + c) : 0;
    return { level, freq: fs / (tau + shift), clarity: b };
  }

  function noteName(f) {
    if (!f) return '–';
    const m = Math.round(69 + 12 * Math.log2(f / 440));
    return NOTE[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
  }

  // ── 마이크 점수 ──
  let mic = null; // {stream, an, src}
  let sc = null;  // 점수 상태
  let timer = 0;

  const AUDIO_OPTS = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  let micInfo = { id: '', label: '', fallback: false };

  /** 마이크 열기. deviceId가 있으면 그 마이크, 없거나 빠져 있으면 기본 마이크 */
  async function openMic(deviceId) {
    let stream, fallback = false;
    if (deviceId) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { ...AUDIO_OPTS, deviceId: { exact: deviceId } } });
      } catch (e) {
        if (e && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError' || e.name === 'NotReadableError')) fallback = true;
        else throw e;
      }
    }
    if (!stream) stream = await navigator.mediaDevices.getUserMedia({ audio: AUDIO_OPTS });
    const src = ctx.createMediaStreamSource(stream);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 1100;
    const an = ctx.createAnalyser(); an.fftSize = 2048;
    src.connect(lp).connect(an); // 스피커로는 내보내지 않는다
    const track = stream.getAudioTracks()[0];
    const settings = track && track.getSettings ? track.getSettings() : {};
    micInfo = { id: settings.deviceId || '', label: (track && track.label) || '', fallback };
    // 마이크가 뽑히면 기본 마이크로 다시 연결
    if (track) track.addEventListener('ended', () => { if (mic && mic.stream === stream) switchMic('').catch(() => {}); });
    return { stream, src, an };
  }

  function closeMic() {
    if (!mic) return;
    try { mic.stream.getTracks().forEach((t) => t.stop()); mic.src.disconnect(); } catch (e) { /* 무시 */ }
    mic = null;
  }

  function micError(e) {
    return e && e.name === 'NotAllowedError' ? '마이크 권한이 거부되었습니다. 주소창 왼쪽 자물쇠 → 마이크 허용 후 다시 켜 주세요.'
      : e && e.name === 'NotFoundError' ? '연결된 마이크를 찾지 못했습니다.'
      : '마이크를 켜지 못했습니다: ' + (e && e.message || e);
  }

  async function startScore(video, deviceId) {
    let gr;
    try { gr = await ensureGraph(video); } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
    try {
      if (!mic) mic = await openMic(deviceId || '');
      resetScore(gr.video);
      if (!timer) timer = setInterval(step, 50);
      return { ok: true, mic: { ...micInfo } };
    } catch (e) {
      return { ok: false, error: micError(e) };
    }
  }

  /** 노래방 모드 중에 마이크 바꾸기 (점수는 이어서 센다) */
  async function switchMic(deviceId) {
    if (!sc) return { ok: true, idle: true };
    try {
      const next = await openMic(deviceId || '');
      closeMic();
      mic = next;
      return { ok: true, mic: { ...micInfo } };
    } catch (e) {
      return { ok: false, error: micError(e) };
    }
  }

  /** 연결된 마이크 목록. 권한 전에는 이름이 비어 있다(needPermission) */
  async function listMics() {
    const all = await navigator.mediaDevices.enumerateDevices();
    const mics = all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
    return { mics: mics.map((d) => ({ id: d.deviceId, label: d.label })), needPermission: mics.length > 0 && mics.every((d) => !d.label) };
  }

  /** 목록 이름을 보려고 권한만 받고 바로 닫는다 */
  async function askMicPermission() {
    try {
      const st = await navigator.mediaDevices.getUserMedia({ audio: true });
      st.getTracks().forEach((t) => t.stop());
      return { ok: true };
    } catch (e) {
      return { ok: false, error: micError(e) };
    }
  }

  function resetScore(video) {
    sc = { video, vid: '', total: 0, sung: 0, hit: 0, me: 0, ref: 0, level: 0, recent: [], startedAt: Date.now() };
  }

  function step() {
    if (!sc || !g || !mic) return;
    const v = sc.video;
    if (v.paused || v.ended || v.seeking) { sc.level = 0; return; }
    const pl = v.closest('.html5-video-player');
    if (pl && pl.classList.contains('ad-showing')) { sc.level = 0; return; } // 광고 중에는 세지 않는다
    const sr = ctx.sampleRate;
    const rb = new Float32Array(g.refAn.fftSize), mb = new Float32Array(mic.an.fftSize);
    g.refAn.getFloatTimeDomainData(rb);
    mic.an.getFloatTimeDomainData(mb);
    const ref = detectPitch(rb, sr, 0.75);
    if (ref.freq) ref.freq *= keyRatio; // 키를 바꿨으면 원곡 음정도 그만큼 옮겨서 비교
    const me = detectPitch(mb, sr, 0.8);
    sc.level = Math.min(1, me.level * 8);
    sc.me = me.freq; sc.ref = ref.freq;
    if (!ref.freq) return;
    sc.total++;
    let h = 0;
    if (me.freq && me.level > 0.012) {
      sc.sung++;
      let d = Math.abs(1200 * Math.log2(me.freq / ref.freq)) % 1200; // 옥타브는 무시
      d = Math.min(d, 1200 - d);
      h = d <= 100 ? 1 : d <= 200 ? 0.5 : 0;
      sc.hit += h;
    }
    sc.recent.push(h);
    if (sc.recent.length > 40) sc.recent.shift();
  }

  function scoreNow() {
    if (!sc || sc.total < 40) return null;
    const pitch = sc.sung ? sc.hit / sc.sung : 0;
    const presence = sc.sung / sc.total;
    // 아무 음이나 내도 우연히 맞는 비율(약 25%)을 빼고, 90% 이상 맞으면 만점 쪽으로
    const p = Math.max(0, Math.min(1, (pitch - 0.25) / 0.65));
    const v = Math.min(1, presence / 0.7);
    return Math.max(0, Math.min(100, Math.round(30 + 70 * (0.8 * p + 0.2 * v))));
  }

  function live() {
    if (!sc) return null;
    const recent = sc.recent.length ? sc.recent.reduce((a, b) => a + b, 0) / sc.recent.length : 0;
    return {
      score: scoreNow(), me: noteName(sc.me), ref: noteName(sc.ref), level: sc.level,
      good: recent > 0.55, presence: sc.total ? sc.sung / sc.total : 0, frames: sc.total,
    };
  }

  /** 지금까지 점수로 결과를 내고 점수 기록만 초기화 (마이크는 유지) */
  function takeResult() {
    if (!sc) return null;
    const res = { score: scoreNow(), presence: sc.total ? sc.sung / sc.total : 0, seconds: Math.round((Date.now() - sc.startedAt) / 1000) };
    resetScore(sc.video);
    return res;
  }

  function stopScore() {
    const res = takeResult();
    clearInterval(timer); timer = 0;
    closeMic();
    sc = null;
    return res;
  }

  function comment(score, presence, seconds) {
    if (score == null) return seconds >= 30 ? '노래 소리가 거의 들리지 않았어요. 마이크를 가까이 해 보세요.' : '노래가 너무 짧았어요. 한 소절 이상 불러 주세요!';
    if (presence < 0.1) return '노래 소리가 거의 들리지 않았어요. 마이크를 가까이 해 보세요.';
    if (score >= 95) return '🌟 별이 되었어요! 무대 위의 주인공!';
    if (score >= 88) return '✨ 반짝반짝! 커버곡 올려도 되겠는데요?';
    if (score >= 78) return '🎶 좋아요! 음정이 꽤 정확해요.';
    if (score >= 65) return '🎤 괜찮아요! 몇 번 더 부르면 완벽해질 거예요.';
    return '💫 연습하면 금방 늘어요. MR 모드로 한 번 더!';
  }

  globalThis.YKSing = {
    prime, setMR, setMRLevel, setKey, keyRatio: () => keyRatio, hasGraph: (v) => !!graphs.get(v), setAiCover, ensureGraph, _audio: () => ({ ctx, g }), mrKind: () => (g && g.mr ? g.mr.kind : ''), isMR: () => mrOn, sideRatio: () => (g ? sideRatio(g) : null),
    startScore, stopScore, takeResult, switchMic, listMics, askMicPermission, micInfo: () => ({ ...micInfo }), live, isScoring: () => !!sc, comment,
    _detectPitch: detectPitch, _noteName: noteName,
  };
})();
