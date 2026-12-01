// MR 모드 보컬 줄이기: 주파수 단위(STFT)로 왼쪽·오른쪽이 같은(가운데에 놓인) 성분만 골라 줄인다.
// 보컬 대역(기본 120Hz~8kHz) 밖의 저음·고음과 좌우로 퍼진 악기는 그대로 둔다.
// 같은 파일을 AudioWorklet(registerProcessor)으로도, 콘텐츠 스크립트(ScriptProcessor 대체용)로도 쓴다.
(() => {
  const N = 2048;          // 프레임 길이 (48kHz에서 약 43ms)
  const H = N / 4;         // 프레임 간격 (75% 겹침)

  function makeFFT(n) {
    const levels = Math.log2(n);
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < levels; b++) r |= ((i >>> b) & 1) << (levels - 1 - b);
      rev[i] = r;
    }
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
    // 제자리 복소 FFT (inverse면 켤레 방향, 스케일은 호출 쪽에서)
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

  function createMR(sampleRate) {
    const fft = makeFFT(N);
    const win = new Float64Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N); // 주기형 Hann
    const norm = 1 / 1.5; // Hann² 를 75% 겹치면 합이 1.5
    const inL = new Float64Array(N), inR = new Float64Array(N);   // 최근 N 샘플
    const olaL = new Float64Array(N), olaR = new Float64Array(N); // 겹쳐 더하기
    const outQL = new Float64Array(H), outQR = new Float64Array(H);
    const re = new Float64Array(N), im = new Float64Array(N);
    const half = N / 2;
    const maskPrev = new Float64Array(half + 1), mask = new Float64Array(half + 1);
    const simPrev = new Float64Array(half + 1), sims = new Float64Array(half + 1);
    let fill = 0, outPos = H; // 처음 H 샘플은 무음(지연)
    // width: 좌우 음량 차이가 이 비율 안이면 '가운데'로 본다 / power: 경계를 얼마나 날카롭게 / strength: 줄이는 정도
    // strength: 가운데 성분을 빼는 정도 / extra: 가운데 쪽 주파수에 남은 소리를 더 줄이는 정도 / width·power: '가운데 쪽' 판정 범위
    const p = { strength: 1, extra: 0.85, lo: 120, hi: 8000, width: 0.4, power: 1, subWidth: 0.55 };

    function frame() {
      // 왼쪽 = 실수부, 오른쪽 = 허수부로 넣어 FFT 한 번에 두 채널을 변환
      for (let i = 0; i < N; i++) { re[i] = inL[i] * win[i]; im[i] = inR[i] * win[i]; }
      fft(re, im, false);
      const kLo = Math.max(1, Math.floor(p.lo * N / sampleRate)), kHi = Math.min(half, Math.ceil(p.hi * N / sampleRate));
      // 1단계(빼기): 좌우에 같은 크기·같은 위상으로 들어간 성분 = 가운데 성분 C 를 주파수별로 추정해 양쪽에서 뺀다
      //   C = (L+R)/2 × sim  (sim: 위상까지 같을수록 1) → 기존 L−R 처럼 정확히 지우되, 가운데가 아닌 주파수는 건드리지 않는다
      // 2단계(줄이기): 좌우 음량이 비슷한(가운데 쪽) 주파수는 남은 소리(보컬 리버브 등)까지 통째로 줄인다
      for (let k = 0; k <= half; k++) {
        if (k < kLo || k > kHi) { mask[k] = 0; sims[k] = 0; continue; }
        const nk = (N - k) % N;
        // 두 채널 분리: L = (Z[k] + conj Z[N-k]) / 2, R = (Z[k] - conj Z[N-k]) / 2i
        const lr = (re[k] + re[nk]) / 2, li = (im[k] - im[nk]) / 2;
        const rr = (im[k] + im[nk]) / 2, ri = (re[nk] - re[k]) / 2;
        const pl = lr * lr + li * li, pr = rr * rr + ri * ri;
        const sim = (2 * (lr * rr + li * ri)) / (pl + pr + 1e-12);
        const ml = Math.sqrt(pl), mr = Math.sqrt(pr);
        const pan = Math.abs(ml - mr) / (ml + mr + 1e-12);
        // 빼기는 '위상이 같고(sim) 좌우 음량도 비슷한' 주파수에만: 한쪽으로 치우친 악기는 보호
        const centered = Math.max(0, 1 - pan / p.subWidth);
        sims[k] = sim > 0 ? sim * centered : 0;
        const c = 1 - pan / p.width;
        mask[k] = c > 0 ? Math.pow(c, p.power) : 0;
      }
      for (let k = 0; k <= half; k++) {
        const a2 = mask[Math.max(0, k - 1)], b2 = mask[k], c2 = mask[Math.min(half, k + 1)];
        maskPrev[k] = 0.5 * maskPrev[k] + 0.5 * (0.25 * a2 + 0.5 * b2 + 0.25 * c2);
        const s1 = sims[Math.max(0, k - 1)] * 0.25 + sims[k] * 0.5 + sims[Math.min(half, k + 1)] * 0.25;
        simPrev[k] = 0.5 * simPrev[k] + 0.5 * s1;
      }
      for (let k = 0; k <= half; k++) {
        const nk = (N - k) % N;
        let lr = (re[k] + re[nk]) / 2, li = (im[k] - im[nk]) / 2;
        let rr = (im[k] + im[nk]) / 2, ri = (re[nk] - re[k]) / 2;
        const cs = p.strength * simPrev[k];
        if (cs > 0) {
          const cr = (lr + rr) / 2 * cs, ci = (li + ri) / 2 * cs;
          lr -= cr; li -= ci; rr -= cr; ri -= ci;
        }
        const g = Math.max(0, 1 - p.strength * p.extra * maskPrev[k]);
        lr *= g; li *= g; rr *= g; ri *= g;
        // 다시 합치기: Z[k] = L[k] + i R[k],  Z[N-k] = conj(L[k]) + i conj(R[k])
        re[k] = lr - ri; im[k] = li + rr;
        if (k > 0 && k < half) { re[nk] = lr + ri; im[nk] = -li + rr; }
      }
      fft(re, im, true);
      for (let i = 0; i < N; i++) {
        const w = win[i] * norm / N;
        olaL[i] += re[i] * w;
        olaR[i] += im[i] * w;
      }
      for (let i = 0; i < H; i++) { outQL[i] = olaL[i]; outQR[i] = olaR[i]; }
      olaL.copyWithin(0, H); olaR.copyWithin(0, H);
      olaL.fill(0, N - H); olaR.fill(0, N - H);
      outPos = 0;
    }

    /** 임의 길이 블록 처리 (inL/inR → outL/outR). 지연은 N 샘플 */
    function process(xL, xR, yL, yR) {
      const len = xL.length;
      for (let i = 0; i < len; i++) {
        inL[N - H + fill] = xL[i];
        inR[N - H + fill] = xR ? xR[i] : xL[i];
        yL[i] = outPos < H ? outQL[outPos] : 0;
        if (yR) yR[i] = outPos < H ? outQR[outPos] : 0;
        outPos++;
        if (++fill === H) {
          frame();
          inL.copyWithin(0, H); inR.copyWithin(0, H);
          fill = 0;
        }
      }
    }
    return { process, params: p, latency: N };
  }

  if (typeof registerProcessor === 'function') {
    class MRProcessor extends AudioWorkletProcessor {
      constructor() {
        super();
        this.mr = createMR(sampleRate);
        this.port.onmessage = (e) => { if (e.data && typeof e.data === 'object') Object.assign(this.mr.params, e.data); };
      }
      process(inputs, outputs) {
        const inp = inputs[0], out = outputs[0];
        if (!out || !out.length) return true;
        if (!inp || !inp.length) { for (const ch of out) ch.fill(0); return true; }
        this.mr.process(inp[0], inp[1] || inp[0], out[0], out[1] || null);
        return true;
      }
    }
    registerProcessor('ykp-mr', MRProcessor);
  } else {
    globalThis.YKMrDsp = { createMR, N, H };
  }
})();
