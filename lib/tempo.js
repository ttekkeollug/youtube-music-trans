// 템포(BPM) 추정: 소리가 세지는 순간(온셋)의 규칙성을 자기상관으로 찾는다.
(() => {
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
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

  /**
   * mono: Float32Array, sr: 샘플레이트 → { bpm, confidence } (못 찾으면 null)
   */
  function estimate(mono, sr) {
    const N = 1024, FPS = 100, hop = Math.round(sr / FPS);
    const frames = Math.floor((mono.length - N) / hop);
    if (frames < FPS * 8) return null; // 8초 이상 필요
    const win = new Float64Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
    const half = N / 2, kMax = Math.min(half, Math.round(8000 * N / sr));
    const prev = new Float64Array(half + 1);
    const env = new Float64Array(frames);
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let f = 0; f < frames; f++) {
      const o = f * hop;
      for (let i = 0; i < N; i++) { re[i] = mono[o + i] * win[i]; im[i] = 0; }
      fft(re, im);
      let flux = 0;
      for (let k = 1; k <= kMax; k++) {
        const m = Math.log1p(1000 * Math.sqrt(re[k] * re[k] + im[k] * im[k]));
        const d = m - prev[k];
        if (d > 0) flux += d;
        prev[k] = m;
      }
      env[f] = f ? flux : 0;
    }
    // 느린 변화(0.5초 평균)를 빼고 양수만
    const W = FPS / 2, on = new Float64Array(frames);
    let acc = 0;
    for (let f = 0; f < frames; f++) {
      acc += env[f];
      if (f >= W) acc -= env[f - W];
      const mean = acc / Math.min(f + 1, W);
      on[f] = Math.max(0, env[f] - mean);
    }
    // 자기상관 (30~300 BPM 범위)
    const minLag = Math.floor(FPS * 60 / 300), maxLag = Math.ceil(FPS * 60 / 30);
    const ac = new Float64Array(maxLag * 2 + 2);
    let e0 = 0;
    for (let f = 0; f < frames; f++) e0 += on[f] * on[f];
    if (e0 <= 0) return null;
    for (let l = minLag; l < ac.length; l++) {
      let s = 0;
      for (let f = 0; f + l < frames; f++) s += on[f] * on[f + l];
      ac[l] = s / (frames - l) * frames / e0;
    }
    // 사람이 느끼는 박자(60~200)에 가중치 + 2배·4배 박자도 함께 맞으면 가산
    let best = -1, bestL = 0;
    const score = new Float64Array(ac.length);
    for (let l = Math.floor(FPS * 60 / 200); l <= Math.ceil(FPS * 60 / 60); l++) {
      const bpm = FPS * 60 / l;
      const w = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
      const s = (ac[l] + 0.5 * (ac[2 * l] || 0) + 0.25 * (l * 4 < ac.length ? ac[4 * l] : 0)) * w;
      score[l] = s;
      if (s > best) { best = s; bestL = l; }
    }
    if (best <= 0) return null;
    const a = score[bestL - 1] || 0, b = score[bestL], c = score[bestL + 1] || 0;
    const sh = (a - 2 * b + c) ? 0.5 * (a - c) / (a - 2 * b + c) : 0;
    const lag = bestL + Math.max(-0.5, Math.min(0.5, sh));
    // 확신도: 고른 박자의 자기상관이 주변 평균보다 얼마나 두드러지는지
    let mean = 0, cnt = 0;
    for (let l = minLag; l <= maxLag; l++) { mean += ac[l]; cnt++; }
    mean /= cnt;
    const confidence = Math.max(0, Math.min(1, (ac[bestL] - mean) / (Math.abs(mean) + 1e-9) / 3));
    return { bpm: Math.round(FPS * 60 / lag * 10) / 10, confidence };
  }

  globalThis.YKTempo = { estimate };
})();
