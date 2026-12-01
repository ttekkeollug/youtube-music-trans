// 확장 프로그램 전용 숨은 페이지(ai/ai.html)에서 실행: HTDemucs(ONNX)로 보컬을 분리한다.
// 유튜브 페이지의 콘텐츠 스크립트와 window.postMessage로만 대화한다 (오디오는 Float32Array를 옮겨 보냄).
import { DemucsProcessor } from './demucs/processor.js';
import { CONSTANTS } from './demucs/constants.js';

const MODEL_URL = CONSTANTS.DEFAULT_MODEL_URL; // htdemucs (MIT), 약 180MB · 처음 한 번만 받고 브라우저 캐시에 보관
const CACHE = 'ykp-ai-models-v1';
const ort = globalThis.ort;

let processor = null, loading = null, ep = '', parentOrigin = '';
const queue = [];
let busy = false;

function post(msg, transfer) {
  if (!parentOrigin) return;
  parent.postMessage({ source: 'ykp-ai', ...msg }, parentOrigin, transfer || []);
}

async function getModel(onProgress) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(MODEL_URL);
  if (hit) return hit.arrayBuffer();
  const res = await fetch(MODEL_URL);
  if (!res.ok) throw new Error('모델을 받지 못했어요 (' + res.status + ')');
  const total = +res.headers.get('content-length') || 0;
  const reader = res.body.getReader();
  const parts = [];
  let got = 0, lastAt = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (Date.now() - lastAt > 300) { lastAt = Date.now(); onProgress(got, total); }
  }
  const buf = new Uint8Array(got);
  let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  try { await cache.put(MODEL_URL, new Response(buf, { headers: { 'content-type': 'application/octet-stream' } })); } catch (e) { /* 저장 공간 부족이면 다음에 다시 받는다 */ }
  return buf.buffer;
}

async function init(force) {
  if (processor) return { ep };
  if (loading) return loading;
  loading = (async () => {
    if (!ort) throw new Error('ONNX Runtime을 불러오지 못했어요');
    ort.env.wasm.wasmPaths = new URL('./', location.href).href;
    ort.env.wasm.numThreads = 1; // 이 페이지는 교차 출처 격리가 아니라 스레드를 쓸 수 없다 (계산은 그래픽카드가 한다)
    ort.env.wasm.proxy = false;
    const t0 = performance.now();
    const model = await getModel((got, total) => post({ type: 'progress', got, total }));
    post({ type: 'progress', got: 1, total: 1, phase: 'session' });
    const hasGpu = force !== 'wasm' && !!(navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null));
    const p = new DemucsProcessor({ ort, sessionOptions: { executionProviders: hasGpu ? ['webgpu'] : ['wasm'], graphOptimizationLevel: 'basic' } });
    await p.loadModel(model);
    ep = hasGpu ? 'webgpu' : 'wasm';
    processor = p;
    return { ep, loadMs: Math.round(performance.now() - t0) };
  })();
  try { return await loading; } catch (e) { loading = null; throw e; }
}

async function separate(left, right) {
  await init();
  const t0 = performance.now();
  const out = await processor.separate(left, right);
  return { vocals: out.vocals, ms: performance.now() - t0 };
}

async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const job = queue.shift();
    try {
      if (job.type === 'init') {
        const r = await init(job.force);
        post({ type: 'ready', id: job.id, ...r });
      } else if (job.type === 'separate') {
        const r = await separate(job.left, job.right);
        post({ type: 'result', id: job.id, ms: r.ms, ep, vl: r.vocals.left, vr: r.vocals.right }, [r.vocals.left.buffer, r.vocals.right.buffer]);
      } else if (job.type === 'bench') {
        const n = Math.round(CONSTANTS.SAMPLE_RATE * (job.seconds || 10));
        const l = new Float32Array(n), r2 = new Float32Array(n);
        for (let i = 0; i < n; i++) { const t = i / CONSTANTS.SAMPLE_RATE; l[i] = 0.3 * Math.sin(2 * Math.PI * 220 * t) + 0.05 * (Math.random() - 0.5); r2[i] = 0.3 * Math.sin(2 * Math.PI * 220 * t) + 0.1 * Math.sin(2 * Math.PI * 330 * t); }
        const r = await separate(l, r2);
        post({ type: 'bench', id: job.id, ms: r.ms, seconds: job.seconds || 10, ep });
      }
    } catch (e) {
      post({ type: 'error', id: job.id, error: String((e && e.message) || e) });
    }
  }
  busy = false;
}

window.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.source !== 'ykp-ai-req') return;
  // 유튜브 페이지(부모)에서 온 요청만 받는다
  if (e.source !== parent || !/^https:\/\/(www\.)?youtube(-nocookie)?\.com$/.test(e.origin)) return;
  parentOrigin = e.origin;
  queue.push(d);
  pump();
});
