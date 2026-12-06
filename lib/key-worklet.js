// 키(음정) 조절: 속도는 그대로 두고 음정만 올리거나 내린다.
// ① 위상 보코더로 길이를 ratio배 늘리고(시간 늘이기) ② 그만큼 빠르게 다시 읽어(리샘플) 원래 길이로 되돌린다.
//   - 봉우리 위상 고정(identity phase locking): 배음 주변 주파수의 위상 관계를 지켜 '울리는' 소리를 줄인다
//   - 좌우 채널에 같은 위상 회전을 적용해 스테레오 위치(보컬 가운데 등)를 그대로 지킨다
// 같은 파일을 AudioWorklet(registerProcessor)으로도, 콘텐츠 스크립트(ScriptProcessor 대체용)로도 쓴다.
(() => {
  const N = 2048;      // 프레임 길이 (48kHz에서 약 43ms)
  const H = N / 4;     // 합성 간격 (75% 겹침)
  const RING = 1 << 15;
  const TWO_PI = Math.PI * 2;

  function makeFFT(n) {
    const levels = Math.log2(n);
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < levels; b++) r |= ((i >>> b) & 1) << (levels - 1 - b);
      rev[i] = r;
    }
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(TWO_PI * i / n); sin[i] = Math.sin(TWO_PI * i / n); }
    return function fft(re, im, inverse) {
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
      }
      const sgn = inverse ? 1 : -1;
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >>> 1, step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = 0, k = 0; j < half; j++, k += step) {
            const wr = cos[k], wi = sgn * sin[k];
            const a = i + j, b = a + half;
            const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
            re[b] = re[a] - xr; im[b] = im[a] - xi;
            re[a] += xr; im[a] += xi;
          }
        }
      }
    };
  }

  const wrap = (x) => x - TWO_PI * Math.round(x / TWO_PI);

  function createKey(sampleRate) {
    const fft = makeFFT(N);
    const half = N / 2;
    const win = new Float64Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(TWO_PI * i / N);
    const norm = 1 / 1.5 / N; // Hann² 75% 겹침 합 1.5, 역 FFT 스케일

    // 입력 고리 버퍼 (절대 위치로 관리)
    const inL = new Float64Array(RING), inR = new Float64Array(RING);
    let written = 0;       // 지금까지 들어온 샘플 수
    let readPos = 0;       // 다음 분석 프레임 시작 (소수)
    let lastStart = -1;    // 직전 분석 프레임 시작 (정수)

    // 시간 늘인 신호 (겹쳐 더하기 → 완성된 H 샘플씩 FIFO로)
    const olaL = new Float64Array(N), olaR = new Float64Array(N);
    const fifoL = new Float64Array(RING), fifoR = new Float64Array(RING);
    let fifoW = 0;         // FIFO에 쓴 샘플 수 (절대)
    let q = 0;             // 리샘플 읽기 위치 (절대, 소수)

    const re = new Float64Array(N), im = new Float64Array(N);
    const Lr = new Float64Array(half + 1), Li = new Float64Array(half + 1);
    const Rr = new Float64Array(half + 1), Ri = new Float64Array(half + 1);
    const mag = new Float64Array(half + 1), ph = new Float64Array(half + 1);
    const prevPh = new Float64Array(half + 1), prevOut = new Float64Array(half + 1);
    const rot = new Float64Array(half + 1);
    const peaks = new Int32Array(half + 1);
    let first = true;

    // 음정을 올릴 때(빠르게 다시 읽음) 접힘 소음을 막는 저역 통과 (2차 × 2단)
    const lp = [{ z1: [0, 0], z2: [0, 0] }, { z1: [0, 0], z2: [0, 0] }];
    let lpOn = false, b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0;

    let ratio = 1;
    let active = false;
    let primed = false;

    function setRatio(r) {
      r = Math.max(0.25, Math.min(4, +r || 1));
      const was = active;
      ratio = r;
      active = Math.abs(r - 1) > 1e-4;
      if (active && !was) reset();
      if (r > 1.0001) {
        const fc = Math.min(0.45 * sampleRate / r, 0.45 * sampleRate);
        const w0 = TWO_PI * fc / sampleRate, cw = Math.cos(w0), al = Math.sin(w0) / (2 * Math.SQRT1_2);
        const a0 = 1 + al;
        b0 = (1 - cw) / 2 / a0; b1 = (1 - cw) / a0; b2 = b0; a1 = -2 * cw / a0; a2 = (1 - al) / a0;
        lpOn = true;
      } else lpOn = false;
    }

    function reset() {
      inL.fill(0); inR.fill(0); olaL.fill(0); olaR.fill(0); fifoL.fill(0); fifoR.fill(0);
      written = 0; readPos = 0; lastStart = -1; fifoW = 0; q = 0; first = true; primed = false;
      prevPh.fill(0); prevOut.fill(0);
      for (const s of lp) { s.z1[0] = s.z1[1] = s.z2[0] = s.z2[1] = 0; }
    }

    function filt(x, ch) {
      let y = x;
      for (const s of lp) {
        const o = b0 * y + s.z1[ch];
        s.z1[ch] = b1 * y - a1 * o + s.z2[ch];
        s.z2[ch] = b2 * y - a2 * o;
        y = o;
      }
      return y;
    }

    function frame() {
      const start = Math.round(readPos);
      const ha = lastStart < 0 ? Math.round(H / ratio) : start - lastStart; // 실제 분석 간격
      lastStart = start;
      readPos += H / ratio;
      for (let i = 0; i < N; i++) {
        const j = (start + i) & (RING - 1);
        re[i] = inL[j] * win[i]; im[i] = inR[j] * win[i];
      }
      fft(re, im, false);
      for (let k = 0; k <= half; k++) {
        const nk = (N - k) % N;
        const lr = (re[k] + re[nk]) / 2, li = (im[k] - im[nk]) / 2;
        const rr = (im[k] + im[nk]) / 2, ri = (re[nk] - re[k]) / 2;
        Lr[k] = lr; Li[k] = li; Rr[k] = rr; Ri[k] = ri;
        const mr = lr + rr, mi = li + ri; // 가운데(L+R)로 위상을 계산
        mag[k] = mr * mr + mi * mi;
        ph[k] = Math.atan2(mi, mr);
      }
      // 봉우리 찾기 (양옆 2칸보다 큰 주파수)
      let np = 0;
      for (let k = 2; k <= half - 2; k++) {
        const m = mag[k];
        if (m > mag[k - 1] && m >= mag[k + 1] && m > mag[k - 2] && m >= mag[k + 2]) peaks[np++] = k;
      }
      if (!np) peaks[np++] = 1;
      // 봉우리마다 실제 주파수를 구해 출력 위상을 이어 간다
      for (let n = 0; n < np; n++) {
        const k = peaks[n];
        let out;
        if (first) out = ph[k] * ratio;
        else {
          const omega = TWO_PI * k / N;
          const dev = wrap(ph[k] - prevPh[k] - omega * ha);
          const trueW = omega + dev / ha;
          out = prevOut[k] + trueW * H;
        }
        rot[k] = out - ph[k];
      }
      // 봉우리 사이 주파수는 가까운(더 작은 쪽 골까지) 봉우리의 회전을 그대로 (위상 고정)
      let lo = 0;
      for (let n = 0; n < np; n++) {
        const k = peaks[n];
        let hi = half;
        if (n + 1 < np) {
          const k2 = peaks[n + 1];
          let mn = k, mv = Infinity;
          for (let j = k; j <= k2; j++) if (mag[j] < mv) { mv = mag[j]; mn = j; }
          hi = mn;
        }
        const r = rot[k];
        for (let j = lo; j <= hi; j++) rot[j] = r;
        lo = hi + 1;
      }
      for (let k = 0; k <= half; k++) {
        prevPh[k] = ph[k];
        prevOut[k] = wrap(ph[k] + rot[k]);
      }
      first = false;
      // 좌우에 같은 회전을 적용하고 다시 합친다
      for (let k = 0; k <= half; k++) {
        const c = Math.cos(rot[k]), s = Math.sin(rot[k]);
        const lr = Lr[k] * c - Li[k] * s, li = Lr[k] * s + Li[k] * c;
        const rr = Rr[k] * c - Ri[k] * s, ri = Rr[k] * s + Ri[k] * c;
        const nk = (N - k) % N;
        re[k] = lr - ri; im[k] = li + rr;
        if (k > 0 && k < half) { re[nk] = lr + ri; im[nk] = -li + rr; }
      }
      fft(re, im, true);
      for (let i = 0; i < N; i++) {
        const w = win[i] * norm;
        olaL[i] += re[i] * w;
        olaR[i] += im[i] * w;
      }
      for (let i = 0; i < H; i++) {
        const j = (fifoW + i) & (RING - 1);
        fifoL[j] = lpOn ? filt(olaL[i], 0) : olaL[i];
        fifoR[j] = lpOn ? filt(olaR[i], 1) : olaR[i];
      }
      fifoW += H;
      olaL.copyWithin(0, H); olaR.copyWithin(0, H);
      olaL.fill(0, N - H); olaR.fill(0, N - H);
    }

    // 4점 Hermite 보간
    function interp(buf, pos) {
      const i = Math.floor(pos), t = pos - i;
      const m = RING - 1;
      const y0 = buf[(i - 1) & m], y1 = buf[i & m], y2 = buf[(i + 1) & m], y3 = buf[(i + 2) & m];
      const c1 = 0.5 * (y2 - y0), c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3, c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
      return ((c3 * t + c2) * t + c1) * t + y1;
    }

    /** 임의 길이 블록 처리 */
    function process(xL, xR, yL, yR) {
      const len = xL.length;
      if (!active) {
        for (let i = 0; i < len; i++) { yL[i] = xL[i]; if (yR) yR[i] = xR ? xR[i] : xL[i]; }
        return;
      }
      for (let i = 0; i < len; i++) {
        const j = (written + i) & (RING - 1);
        inL[j] = xL[i]; inR[j] = xR ? xR[i] : xL[i];
      }
      written += len;
      // 출력에 필요한 만큼 (여유 H) 시간 늘인 신호를 만든다
      const need = q + len * ratio + 3 + H;
      while (fifoW < need && Math.round(readPos) + N <= written) frame();
      if (!primed) { // 처음엔 FIFO가 넉넉히 찰 때까지 조용히 (이후 지연이 일정)
        if (fifoW < q + len * ratio + 3 + H) { yL.fill(0); if (yR) yR.fill(0); return; }
        primed = true;
        q = Math.max(q, 1);
      }
      for (let i = 0; i < len; i++) {
        if (q + 2 >= fifoW) { yL[i] = 0; if (yR) yR[i] = 0; continue; } // 모자라면 무음 (거의 없음)
        yL[i] = interp(fifoL, q);
        if (yR) yR[i] = interp(fifoR, q);
        q += ratio;
      }
    }

    return {
      process,
      setRatio,
      get ratio() { return ratio; },
      get active() { return active; },
      reset,
      latency: N + H,
      _internal: () => ({ written, readPos, fifoW, q }),
    };
  }

  if (typeof registerProcessor === 'function') {
    class KeyProcessor extends AudioWorkletProcessor {
      constructor() {
        super();
        this.k = createKey(sampleRate);
        this.port.onmessage = (e) => {
          const d = e.data || {};
          if (typeof d.ratio === 'number') this.k.setRatio(d.ratio);
        };
      }
      process(inputs, outputs) {
        const inp = inputs[0], out = outputs[0];
        if (!out || !out.length) return true;
        if (!inp || !inp.length) { for (const ch of out) ch.fill(0); return true; }
        this.k.process(inp[0], inp[1] || inp[0], out[0], out[1] || null);
        return true;
      }
    }
    registerProcessor('ykp-key', KeyProcessor);
  } else {
    globalThis.YKKeyDsp = { createKey, N, H };
  }
})();
