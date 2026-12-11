// 박자 색칠용 보컬 타이밍: 한 줄 구간의 원곡 소리에서 '노래하는 순간'과 '음절이 시작되는 순간'을 찾는다.
//  · 가운데(보컬) 성분: 주파수마다 |L+R|/2 − |L−R|/2 (좌우로 퍼진 악기는 줄고, 가운데 보컬은 남음)
//  · 보컬 대역(180~4000Hz)의 세기로 노래하는 구간, 세기 변화(스펙트럼 플럭스)로 음절 시작을 찾는다
(() => {
  const N = 1024;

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
   * buf: AudioBuffer(또는 {sampleRate, numberOfChannels, getChannelData}), bufStart: buf 첫 샘플의 영상 시각(초)
   * from~to: 분석할 줄 구간(영상 시각), n: 음절 수
   * → { starts: [n개 음절 시작 시각], end: 마지막 음절이 끝나는 시각 } 또는 null(보컬을 못 찾음)
   */
  function syllables(buf, bufStart, from, to, n, open) {
    const sr = buf.sampleRate;
    const L = buf.getChannelData(0), R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
    const hop = Math.round(sr / 100); // 10ms
    const i0 = Math.max(0, Math.round((from - bufStart) * sr)), i1 = Math.min(L.length - N, Math.round((to - bufStart) * sr));
    const frames = Math.floor((i1 - i0) / hop);
    if (frames < 20 || n < 1) return null;
    const win = new Float64Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
    const k0 = Math.max(1, Math.round(180 * N / sr)), k1 = Math.min(N / 2, Math.round(4000 * N / sr));
    const re = new Float64Array(N), im = new Float64Array(N);
    const prev = new Float64Array(k1 + 1);
    const V = new Float64Array(frames), F = new Float64Array(frames), T = new Float64Array(frames);
    const kT = Math.min(k1, Math.round(1500 * N / sr));
    const kP = Math.min(N / 2 - 2, Math.round(3000 * N / sr));
    const mag = new Float64Array(N / 2 + 2);
    const P0 = []; for (let c = 0; c <= 36 * 3; c++) P0.push(100 * Math.pow(2, c / 36) * N / sr); // 100~800Hz, 1/3 반음
    const PS = new Float64Array(frames), PC = new Float64Array(frames);
    for (let f = 0; f < frames; f++) {
      const o = i0 + f * hop;
      for (let i = 0; i < N; i++) { re[i] = L[o + i] * win[i]; im[i] = R[o + i] * win[i]; }
      fft(re, im);
      let v = 0, fl = 0, gl = 0, ga = 0, gn = 0;
      for (let k = k0; k <= k1; k++) {
        const nk = N - k;
        const lr = (re[k] + re[nk]) / 2, li = (im[k] - im[nk]) / 2;
        const rr = (im[k] + im[nk]) / 2, ri = (re[nk] - re[k]) / 2;
        const m = Math.hypot(lr + rr, li + ri) / 2, s = Math.hypot(lr - rr, li - ri) / 2;
        mag[k] = Math.max(0, m - 0.7 * s);
        const lin = Math.max(0, m - s);
        const c = Math.log1p(200 * lin);
        if (k <= kT) { const pw = m * m + 1e-10; gl += Math.log(pw); ga += pw; gn++; }
        v += c;
        const d = c - prev[k];
        if (d > 0) fl += d;
        prev[k] = c;
      }
      V[f] = v; F[f] = f ? fl : 0;
      // 음높이 찾기: 배음(f0, 2f0 … 6f0) 자리 세기의 합이 가장 큰 f0 → 배음이 또렷한 노래 소리일수록 점수가 높다
      let best = 0, bestC = 0, tot = 0;
      for (let k = k0; k <= kP; k++) tot += mag[k];
      for (let ci = 0; ci < P0.length; ci++) {
        const b = P0[ci];
        let sum = 0;
        for (let h = 1; h <= 6; h++) {
          const x = b * h;
          if (x >= kP) break;
          const xi = Math.floor(x), fr = x - xi;
          sum += (mag[xi] * (1 - fr) + mag[xi + 1] * fr) * (1 - 0.08 * (h - 1));
        }
        if (sum > best) { best = sum; bestC = ci; }
      }
      PS[f] = tot > 0 ? best / (tot / ((kP - k0 + 1) / 6)) : 0; // 평균 대비
      PC[f] = 1200 * Math.log2(P0[bestC] * sr / N / 55);
      // 음색의 뾰족함(배음이 또렷하면 1에 가까움, 잡음·드럼은 0에 가까움)
      T[f] = gn ? 1 - Math.exp(gl / gn) / (ga / gn) : 0;
    }
    // 노래하는 프레임: 구간 안 세기 분포의 위쪽 대비 일정 이상
    const sorted = Array.from(V).sort((a, b) => a - b);
    const hi = sorted[Math.floor(sorted.length * 0.9)], lo = sorted[Math.floor(sorted.length * 0.1)];
    if (!(hi > 0) || hi - lo < 1e-6) return null;
    const thr = lo + (hi - lo) * 0.35;
    const voiced = new Uint8Array(frames);
    for (let f = 0; f < frames; f++) voiced[f] = V[f] > thr ? 1 : 0;
    // 아주 짧은 끊김(80ms 이하)은 메우고, 아주 짧은 소리(60ms 이하)는 지운다
    for (let f = 0; f < frames;) {
      let g = f; while (g < frames && voiced[g] === voiced[f]) g++;
      const len = g - f;
      if (voiced[f] === 0 && f > 0 && g < frames && len <= 8) voiced.fill(1, f, g);
      else if (voiced[f] === 1 && len <= 6) voiced.fill(0, f, g);
      f = g;
    }
    let total = 0, first = -1, last = -1;
    for (let f = 0; f < frames; f++) if (voiced[f]) { total++; if (first < 0) first = f; last = f; }
    if (total < 25) return null; // 0.25초도 안 되면 보컬을 못 찾은 것으로
    // 1) 음절 시작 후보: 세기 변화(플럭스) 봉우리 (주변 평균보다 두드러지고, 노래하는 구간 안)
    const t0f = (f) => bufStart + (i0 + f * hop + N / 2) / sr;
    const cand = [];
    // 음높이 또렷함 기준: 구간 안 분포의 중간~위쪽
    const psV = []; for (let f = 0; f < frames; f++) if (voiced[f]) psV.push(PS[f]);
    psV.sort((x, y) => x - y);
    const psThr = 0.6 * (psV[Math.floor(psV.length * 0.7)] || 0);
    const pitched = (f) => f >= 0 && f < frames && PS[f] > psThr && voiced[f];
    const stable = (f) => { let ok = 0; for (let d = 1; d <= 4; d++) if (f + d < frames && pitched(f + d) && Math.abs(PC[f + d] - PC[f + 1]) < 60) ok++; return ok >= 3; };
    for (let f = Math.max(1, first - 3); f <= last; f++) {
      if (!stable(f)) continue;
      const a1 = f + 2 < frames ? PC[f + 2] : PC[f];
      // ① 소리가 없다가 음이 시작  ② 음높이가 반음 이상 바뀜  ③ 같은 음을 다시 세게 냄(플럭스 봉우리)
      let kind = 0;
      let lastP = -1;
      for (let d = 1; d <= 8; d++) if (pitched(f - d)) { lastP = f - d; break; }
      if (lastP < 0 || (!pitched(f - 1) && !pitched(f - 2) && lastP < f - 3)) kind = 3;
      else if (Math.abs(a1 - PC[lastP]) > 90 && (lastP < 2 || Math.abs(a1 - PC[lastP - 2]) > 90)) kind = 2;
      else {
        let isPk = F[f] > 0;
        for (let d = 1; d <= 5 && isPk; d++) if ((f - d >= 0 && F[f - d] > F[f]) || (f + d < frames && F[f + d] >= F[f])) isPk = false;
        let mm = 0, c = 0;
        for (let d = -25; d <= 25; d++) if (f + d >= 0 && f + d < frames) { mm += F[f + d]; c++; }
        let pre = 0, post = 0;
        for (let d = 2; d <= 6; d++) { pre += f - d >= 0 ? V[f - d] : 0; post += f + d < frames ? V[f + d] : 0; }
        if (isPk && F[f] > (mm / c) * 2.2 && post > pre * 1.15) kind = 1;
      }
      if (!kind) continue;
      const prevC = cand[cand.length - 1];
      const sc0 = kind === 3 ? 3 : kind === 2 ? 2.4 : 1.2 + Math.min(1, F[f] / (V[f] + 1e-9));
      if (prevC && f - prevC.f < 6) { if (sc0 > prevC.s) { prevC.f = f; prevC.s = sc0; } continue; }
      cand.push({ f, s: sc0 });
    }
    // 노래가 시작되는 첫 프레임은 늘 후보로
    if (!cand.length || cand[0].f > first + 4) cand.unshift({ f: first, s: 2 });
    // 2) 기대 위치: 노래하는 시간을 음절 수로 고르게 나눈 자리 (쉬는 구간은 건너뜀)
    const expect = [];
    { let acc = 0, want = 0;
      for (let f = first; f <= last && expect.length < n; f++) {
        if (!voiced[f]) continue;
        while (expect.length < n && acc >= want) { expect.push(f); want = expect.length * total / n; }
        acc++;
      }
      while (expect.length < n) expect.push(last); }
    // 3) 후보 중 n개를 순서대로 골라 음절에 붙인다 (뚜렷한 봉우리 우선, 기대 위치에서 너무 멀면 감점)
    //    후보가 모자라면 남는 음절은 앞뒤 사이를 나눠 채운다
    const m = cand.length;
    const span = Math.max(1, last - first) / n;
    let starts;
    if (open && m >= n) {
      // 줄 끝을 모를 때(화면 자막): 다음 줄 소리까지 섞여 있을 수 있으니 앞에서부터 차례로 n개
      const strong = cand.filter((c) => c.s >= 1.8);
      const pickFrom = strong.length >= n ? strong : cand;
      starts = pickFrom.slice(0, n).map((c) => c.f);
    } else if (m >= n) {
      const NEG = -1e18;
      const dp = Array.from({ length: n }, () => new Float64Array(m).fill(NEG));
      const bk = Array.from({ length: n }, () => new Int32Array(m).fill(-1));
      const sc = (i, j) => Math.log(1 + cand[j].s) - 0.25 * Math.pow((cand[j].f - expect[i]) / (span * 3), 2);
      // 뚜렷한 봉우리를 건너뛰면 감점 (음절 시작을 놓치지 않게)
      const P = new Float64Array(m + 1);
      for (let j = 0; j < m; j++) P[j + 1] = P[j] + Math.max(0, Math.log(1 + cand[j].s) - Math.log(2.6));
      const skip = (a2, b2) => P[b2] - P[a2 + 1]; // a2와 b2 사이 후보들
      for (let j = 0; j < m; j++) dp[0][j] = sc(0, j) - P[j];
      for (let i = 1; i < n; i++) {
        for (let j = i; j < m; j++) {
          let bv2 = NEG, bj2 = -1;
          for (let q = i - 1; q < j; q++) {
            if (dp[i - 1][q] === NEG || cand[j].f - cand[q].f < 3) continue;
            const v = dp[i - 1][q] - skip(q, j);
            if (v > bv2) { bv2 = v; bj2 = q; }
          }
          if (bj2 >= 0) { dp[i][j] = bv2 + sc(i, j); bk[i][j] = bj2; }
        }
      }
      for (let j = 0; j < m; j++) if (dp[n - 1][j] !== NEG) dp[n - 1][j] -= (P[m] - P[j + 1]);
      let bj = -1, bv = NEG;
      for (let j = n - 1; j < m; j++) if (dp[n - 1][j] > bv) { bv = dp[n - 1][j]; bj = j; }
      if (bj < 0) return null;
      starts = new Array(n);
      for (let i = n - 1; i >= 0; i--) { starts[i] = cand[bj].f; bj = bk[i][bj]; }
    } else {
      // 후보 m개(< n) 사이 구간에 남는 음절을 노래하는 길이에 비례해 나눠 넣는다
      const segs = cand.map((c, j) => ({ a: c.f, b: j + 1 < m ? cand[j + 1].f : last + 1 }));
      const len = segs.map((s) => { let v = 0; for (let f = s.a; f < s.b; f++) v += voiced[f]; return Math.max(1, v); });
      const tot = len.reduce((x, y) => x + y, 0);
      const cnt = segs.map(() => 1);
      let left = n - m;
      while (left > 0) { let bi = 0, bv = -1; for (let j = 0; j < m; j++) { const v = len[j] / cnt[j]; if (v > bv) { bv = v; bi = j; } } cnt[bi]++; left--; }
      starts = [];
      segs.forEach((s, j) => { for (let q = 0; q < cnt[j]; q++) starts.push(Math.round(s.a + (s.b - s.a) * q / cnt[j])); });
      void tot;
    }
    const t = (f) => bufStart + (i0 + f * hop + N / 2) / sr;
    return { starts: starts.map(t), end: t(last), voicedSec: total / 100, cands: cand.map((c) => ({ t: t(c.f), s: c.s })) };
  }

  globalThis.YKVocalSync = { syllables };
})();
