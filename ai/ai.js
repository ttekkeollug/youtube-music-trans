(() => {
  // ai-src/demucs/constants.js
  var CONSTANTS = {
    SAMPLE_RATE: 44100,
    FFT_SIZE: 4096,
    HOP_SIZE: 1024,
    TRAINING_SAMPLES: 343980,
    MODEL_SPEC_BINS: 2048,
    MODEL_SPEC_FRAMES: 336,
    SEGMENT_OVERLAP: 0.25,
    TRACKS: ["drums", "bass", "other", "vocals"],
    // Default model URL (Hugging Face Hub)
    DEFAULT_MODEL_URL: "https://huggingface.co/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx"
  };

  // ai-src/demucs/fft.js
  var fftTwiddles = /* @__PURE__ */ new Map();
  var ifftTwiddles = /* @__PURE__ */ new Map();
  var hannWindows = /* @__PURE__ */ new Map();
  function getFFTTwiddles(n) {
    if (fftTwiddles.has(n)) return fftTwiddles.get(n);
    const real = new Float32Array(n / 2);
    const imag = new Float32Array(n / 2);
    for (let k = 0; k < n / 2; k++) {
      const angle = -2 * Math.PI * k / n;
      real[k] = Math.cos(angle);
      imag[k] = Math.sin(angle);
    }
    const twiddles = { real, imag };
    fftTwiddles.set(n, twiddles);
    return twiddles;
  }
  function getIFFTTwiddles(n) {
    if (ifftTwiddles.has(n)) return ifftTwiddles.get(n);
    const real = new Float32Array(n / 2);
    const imag = new Float32Array(n / 2);
    for (let k = 0; k < n / 2; k++) {
      const angle = 2 * Math.PI * k / n;
      real[k] = Math.cos(angle);
      imag[k] = Math.sin(angle);
    }
    const twiddles = { real, imag };
    ifftTwiddles.set(n, twiddles);
    return twiddles;
  }
  function getHannWindow(size) {
    if (hannWindows.has(size)) return hannWindows.get(size);
    const window2 = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      window2[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / size));
    }
    hannWindows.set(size, window2);
    return window2;
  }
  function bitReverse(n, bits) {
    let result = 0;
    for (let i = 0; i < bits; i++) {
      result = result << 1 | n & 1;
      n >>= 1;
    }
    return result;
  }
  function fft(realOut, imagOut, realIn, n) {
    const bits = Math.log2(n) | 0;
    const twiddles = getFFTTwiddles(n);
    for (let i = 0; i < n; i++) {
      const j = bitReverse(i, bits);
      realOut[i] = realIn[j];
      imagOut[i] = 0;
    }
    for (let size = 2; size <= n; size *= 2) {
      const halfSize = size / 2;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0; j < halfSize; j++) {
          const k = j * step;
          const tReal = twiddles.real[k];
          const tImag = twiddles.imag[k];
          const idx1 = i + j;
          const idx2 = i + j + halfSize;
          const eReal = realOut[idx1];
          const eImag = imagOut[idx1];
          const oReal = realOut[idx2] * tReal - imagOut[idx2] * tImag;
          const oImag = realOut[idx2] * tImag + imagOut[idx2] * tReal;
          realOut[idx1] = eReal + oReal;
          imagOut[idx1] = eImag + oImag;
          realOut[idx2] = eReal - oReal;
          imagOut[idx2] = eImag - oImag;
        }
      }
    }
  }
  function ifft(realOut, imagOut, realIn, imagIn, n) {
    const bits = Math.log2(n) | 0;
    const twiddles = getIFFTTwiddles(n);
    for (let i = 0; i < n; i++) {
      const j = bitReverse(i, bits);
      realOut[i] = realIn[j];
      imagOut[i] = imagIn[j];
    }
    for (let size = 2; size <= n; size *= 2) {
      const halfSize = size / 2;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0; j < halfSize; j++) {
          const k = j * step;
          const tReal = twiddles.real[k];
          const tImag = twiddles.imag[k];
          const idx1 = i + j;
          const idx2 = i + j + halfSize;
          const eReal = realOut[idx1];
          const eImag = imagOut[idx1];
          const oReal = realOut[idx2] * tReal - imagOut[idx2] * tImag;
          const oImag = realOut[idx2] * tImag + imagOut[idx2] * tReal;
          realOut[idx1] = eReal + oReal;
          imagOut[idx1] = eImag + oImag;
          realOut[idx2] = eReal - oReal;
          imagOut[idx2] = eImag - oImag;
        }
      }
    }
    for (let i = 0; i < n; i++) {
      realOut[i] /= n;
      imagOut[i] /= n;
    }
  }
  function stft(signal, fftSize, hopSize) {
    const numFrames = Math.floor((signal.length - fftSize) / hopSize) + 1;
    const numBins = fftSize / 2 + 1;
    const window2 = getHannWindow(fftSize);
    const scale = 1 / Math.sqrt(fftSize);
    const specReal = new Float32Array(numFrames * numBins);
    const specImag = new Float32Array(numFrames * numBins);
    const frameReal = new Float32Array(fftSize);
    const frameImag = new Float32Array(fftSize);
    const windowedFrame = new Float32Array(fftSize);
    for (let frame = 0; frame < numFrames; frame++) {
      const start = frame * hopSize;
      for (let i = 0; i < fftSize; i++) {
        windowedFrame[i] = signal[start + i] * window2[i];
      }
      fft(frameReal, frameImag, windowedFrame, fftSize);
      const outOffset = frame * numBins;
      for (let k = 0; k < numBins; k++) {
        specReal[outOffset + k] = frameReal[k] * scale;
        specImag[outOffset + k] = frameImag[k] * scale;
      }
    }
    return { real: specReal, imag: specImag, numFrames, numBins };
  }
  function istft(specReal, specImag, numFrames, numBins, fftSize, hopSize, length) {
    const outputLength = length || (numFrames - 1) * hopSize + fftSize;
    const output = new Float32Array(outputLength);
    const windowSum = new Float32Array(outputLength);
    const window2 = getHannWindow(fftSize);
    const scale = Math.sqrt(fftSize);
    const fullReal = new Float32Array(fftSize);
    const fullImag = new Float32Array(fftSize);
    const outReal = new Float32Array(fftSize);
    const outImag = new Float32Array(fftSize);
    for (let frame = 0; frame < numFrames; frame++) {
      fullReal.fill(0);
      fullImag.fill(0);
      for (let k = 0; k < numBins; k++) {
        fullReal[k] = specReal[frame * numBins + k];
        fullImag[k] = specImag[frame * numBins + k];
      }
      for (let k = 1; k < numBins - 1; k++) {
        fullReal[fftSize - k] = fullReal[k];
        fullImag[fftSize - k] = -fullImag[k];
      }
      ifft(outReal, outImag, fullReal, fullImag, fftSize);
      const start = frame * hopSize;
      for (let i = 0; i < fftSize && start + i < outputLength; i++) {
        output[start + i] += outReal[i] * window2[i] * scale;
        windowSum[start + i] += window2[i] * window2[i];
      }
    }
    for (let i = 0; i < outputLength; i++) {
      if (windowSum[i] > 1e-8) {
        output[i] /= windowSum[i];
      }
    }
    return output;
  }
  function reflectPad(signal, padLeft, padRight) {
    const length = signal.length;
    const output = new Float32Array(padLeft + length + padRight);
    for (let i = 0; i < padLeft; i++) {
      const srcIdx = Math.min(padLeft - i, length - 1);
      output[i] = signal[srcIdx];
    }
    output.set(signal, padLeft);
    for (let i = 0; i < padRight; i++) {
      const srcIdx = Math.max(0, length - 2 - i);
      output[padLeft + length + i] = signal[srcIdx];
    }
    return output;
  }

  // ai-src/demucs/processor.js
  var { SAMPLE_RATE, FFT_SIZE, HOP_SIZE, TRAINING_SAMPLES, MODEL_SPEC_BINS, MODEL_SPEC_FRAMES, SEGMENT_OVERLAP, TRACKS } = CONSTANTS;
  function standaloneMask(freqOutput) {
    const numTracks = 4;
    const numChannels = 4;
    const numBins = MODEL_SPEC_BINS;
    const numFrames = MODEL_SPEC_FRAMES;
    const result = [];
    for (let t = 0; t < numTracks; t++) {
      const trackSpec = {
        leftReal: new Float32Array(numBins * numFrames),
        leftImag: new Float32Array(numBins * numFrames),
        rightReal: new Float32Array(numBins * numFrames),
        rightImag: new Float32Array(numBins * numFrames)
      };
      for (let f = 0; f < numFrames; f++) {
        for (let b = 0; b < numBins; b++) {
          const baseIdx = t * numChannels * numBins * numFrames;
          const outIdx = b * numFrames + f;
          trackSpec.leftReal[outIdx] = freqOutput[baseIdx + 0 * numBins * numFrames + b * numFrames + f];
          trackSpec.leftImag[outIdx] = freqOutput[baseIdx + 1 * numBins * numFrames + b * numFrames + f];
          trackSpec.rightReal[outIdx] = freqOutput[baseIdx + 2 * numBins * numFrames + b * numFrames + f];
          trackSpec.rightImag[outIdx] = freqOutput[baseIdx + 3 * numBins * numFrames + b * numFrames + f];
        }
      }
      result.push(trackSpec);
    }
    return result;
  }
  function standaloneIspec(trackSpec, targetLength) {
    const numBins = MODEL_SPEC_BINS;
    const numFrames = MODEL_SPEC_FRAMES;
    const hopLength = HOP_SIZE;
    const paddedBins = numBins + 1;
    const paddedFrames = numFrames + 4;
    const padChannel = (real, imag) => {
      const paddedReal = new Float32Array(paddedFrames * paddedBins);
      const paddedImag = new Float32Array(paddedFrames * paddedBins);
      for (let f = 0; f < numFrames; f++) {
        for (let b = 0; b < numBins; b++) {
          const srcIdx = b * numFrames + f;
          const dstFrame = f + 2;
          const dstIdx = dstFrame * paddedBins + b;
          paddedReal[dstIdx] = real[srcIdx];
          paddedImag[dstIdx] = imag[srcIdx];
        }
      }
      return { real: paddedReal, imag: paddedImag };
    };
    const leftPadded = padChannel(trackSpec.leftReal, trackSpec.leftImag);
    const rightPadded = padChannel(trackSpec.rightReal, trackSpec.rightImag);
    const centerPad = FFT_SIZE / 2;
    const pad = Math.floor(hopLength / 2) * 3;
    const istftLength = (paddedFrames - 1) * hopLength + FFT_SIZE;
    const leftOut = istft(leftPadded.real, leftPadded.imag, paddedFrames, paddedBins, FFT_SIZE, hopLength, istftLength);
    const rightOut = istft(rightPadded.real, rightPadded.imag, paddedFrames, paddedBins, FFT_SIZE, hopLength, istftLength);
    const totalOffset = centerPad + pad;
    const left = leftOut.subarray(totalOffset, totalOffset + targetLength);
    const right = rightOut.subarray(totalOffset, totalOffset + targetLength);
    return { left: new Float32Array(left), right: new Float32Array(right) };
  }
  function prepareModelInput(leftChannel, rightChannel) {
    const inputLength = TRAINING_SAMPLES;
    const paddedLeft = new Float32Array(inputLength);
    const paddedRight = new Float32Array(inputLength);
    const copyLen = Math.min(leftChannel.length, inputLength);
    paddedLeft.set(leftChannel.subarray(0, copyLen));
    paddedRight.set(rightChannel.subarray(0, copyLen));
    const le = Math.ceil(inputLength / HOP_SIZE);
    const pad = Math.floor(HOP_SIZE / 2) * 3;
    const padRight = pad + le * HOP_SIZE - inputLength;
    const stftInputLeft = reflectPad(paddedLeft, pad, padRight);
    const stftInputRight = reflectPad(paddedRight, pad, padRight);
    const centerPad = FFT_SIZE / 2;
    const centeredLeft = reflectPad(stftInputLeft, centerPad, centerPad);
    const centeredRight = reflectPad(stftInputRight, centerPad, centerPad);
    const stftLeft = stft(centeredLeft, FFT_SIZE, HOP_SIZE);
    const stftRight = stft(centeredRight, FFT_SIZE, HOP_SIZE);
    const numBins = MODEL_SPEC_BINS;
    const numFrames = MODEL_SPEC_FRAMES;
    const frameOffset = 2;
    const magSpec = new Float32Array(4 * numBins * numFrames);
    for (let f = 0; f < numFrames; f++) {
      const srcFrame = f + frameOffset;
      for (let b = 0; b < numBins; b++) {
        const srcIdx = srcFrame * stftLeft.numBins + b;
        magSpec[0 * numBins * numFrames + b * numFrames + f] = stftLeft.real[srcIdx];
        magSpec[1 * numBins * numFrames + b * numFrames + f] = stftLeft.imag[srcIdx];
        magSpec[2 * numBins * numFrames + b * numFrames + f] = stftRight.real[srcIdx];
        magSpec[3 * numBins * numFrames + b * numFrames + f] = stftRight.imag[srcIdx];
      }
    }
    const waveform = new Float32Array(2 * inputLength);
    waveform.set(paddedLeft, 0);
    waveform.set(paddedRight, inputLength);
    return { waveform, magSpec, numBins, numFrames, originalLength: leftChannel.length };
  }
  var DemucsProcessor = class {
    constructor(options = {}) {
      this.ort = options.ort || null;
      this.session = null;
      this.modelPath = options.modelPath || "./htdemucs_embedded.onnx";
      this.sessionOptions = options.sessionOptions || {};
      this.onProgress = options.onProgress || (() => {
      });
      this.onLog = options.onLog || (() => {
      });
      this.onDownloadProgress = options.onDownloadProgress || (() => {
      });
    }
    async loadModel(modelPathOrBuffer) {
      if (!this.ort) {
        throw new Error("ONNX Runtime not provided. Pass ort in constructor options.");
      }
      this.onLog("model", "Loading model...");
      let modelBuffer;
      if (modelPathOrBuffer instanceof ArrayBuffer) {
        modelBuffer = modelPathOrBuffer;
      } else {
        const response = await fetch(modelPathOrBuffer || this.modelPath);
        const contentLength = response.headers.get("Content-Length");
        if (contentLength && response.body) {
          const totalSize = parseInt(contentLength, 10);
          const reader = response.body.getReader();
          const chunks = [];
          let loadedSize = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            loadedSize += value.length;
            this.onDownloadProgress(loadedSize, totalSize);
          }
          const combined = new Uint8Array(loadedSize);
          let offset = 0;
          for (const chunk of chunks) {
            combined.set(chunk, offset);
            offset += chunk.length;
          }
          modelBuffer = combined.buffer;
        } else {
          modelBuffer = await response.arrayBuffer();
        }
      }
      const defaultSessionOptions = {
        executionProviders: ["webgpu", "wasm"],
        graphOptimizationLevel: "basic"
      };
      this.session = await this.ort.InferenceSession.create(modelBuffer, {
        ...defaultSessionOptions,
        ...this.sessionOptions
      });
      this.onLog("model", "Model loaded successfully");
      return this.session;
    }
    async separate(leftChannel, rightChannel) {
      if (!this.session) {
        throw new Error("Model not loaded. Call loadModel() first.");
      }
      const totalSamples = leftChannel.length;
      const stride = Math.floor(TRAINING_SAMPLES * (1 - SEGMENT_OVERLAP));
      const numSegments = Math.ceil((totalSamples - TRAINING_SAMPLES) / stride) + 1;
      const outputs = TRACKS.map(() => ({
        left: new Float32Array(totalSamples),
        right: new Float32Array(totalSamples)
      }));
      const weights = new Float32Array(totalSamples);
      let segmentIdx = 0;
      for (let start = 0; start < totalSamples; start += stride) {
        const end = Math.min(start + TRAINING_SAMPLES, totalSamples);
        const segmentLength = end - start;
        const segLeft = new Float32Array(TRAINING_SAMPLES);
        const segRight = new Float32Array(TRAINING_SAMPLES);
        for (let i = 0; i < segmentLength; i++) {
          segLeft[i] = leftChannel[start + i];
          segRight[i] = rightChannel[start + i];
        }
        const input = prepareModelInput(segLeft, segRight);
        const waveformTensor = new this.ort.Tensor("float32", input.waveform, [1, 2, TRAINING_SAMPLES]);
        const magSpecTensor = new this.ort.Tensor("float32", input.magSpec, [1, 4, MODEL_SPEC_BINS, MODEL_SPEC_FRAMES]);
        const feeds = {};
        feeds[this.session.inputNames[0]] = waveformTensor;
        if (this.session.inputNames.length > 1) {
          feeds[this.session.inputNames[1]] = magSpecTensor;
        }
        const inferResults = await this.session.run(feeds);
        let timeData = null, timeShape = null;
        let freqData = null;
        for (const name of this.session.outputNames) {
          const tensor = inferResults[name];
          if (tensor.dims.length === 4 && tensor.dims[2] === 2) {
            timeData = tensor.data;
            timeShape = tensor.dims;
          } else if (tensor.dims.length === 5 && tensor.dims[2] === 4) {
            freqData = tensor.data;
          }
        }
        if (!timeData) {
          throw new Error("Could not find time-domain output tensor");
        }
        let combinedOutputs = null;
        if (freqData) {
          const trackSpecs = standaloneMask(freqData);
          combinedOutputs = [];
          for (let t = 0; t < 4; t++) {
            const freqOutput = standaloneIspec(trackSpecs[t], TRAINING_SAMPLES);
            const numChannels2 = timeShape[2];
            const samples2 = timeShape[3];
            const timeLeft = new Float32Array(samples2);
            const timeRight = new Float32Array(samples2);
            for (let i = 0; i < samples2; i++) {
              timeLeft[i] = timeData[t * numChannels2 * samples2 + 0 * samples2 + i];
              timeRight[i] = timeData[t * numChannels2 * samples2 + 1 * samples2 + i];
            }
            const combined = {
              left: new Float32Array(samples2),
              right: new Float32Array(samples2)
            };
            for (let i = 0; i < samples2; i++) {
              combined.left[i] = timeLeft[i] + (freqOutput.left[i] || 0);
              combined.right[i] = timeRight[i] + (freqOutput.right[i] || 0);
            }
            combinedOutputs.push(combined);
          }
        }
        const numTracks = timeShape[1];
        const numChannels = timeShape[2];
        const samples = timeShape[3];
        const overlapWindow = new Float32Array(segmentLength);
        for (let i = 0; i < segmentLength; i++) {
          const fadeIn = Math.min(i / (stride * 0.5), 1);
          const fadeOut = Math.min((segmentLength - i) / (stride * 0.5), 1);
          overlapWindow[i] = Math.min(fadeIn, fadeOut);
        }
        for (let t = 0; t < numTracks; t++) {
          for (let i = 0; i < segmentLength && start + i < totalSamples; i++) {
            let leftVal, rightVal;
            if (combinedOutputs) {
              leftVal = combinedOutputs[t].left[i];
              rightVal = combinedOutputs[t].right[i];
            } else {
              const leftIdx = t * numChannels * samples + 0 * samples + i;
              const rightIdx = t * numChannels * samples + 1 * samples + i;
              leftVal = timeData[leftIdx];
              rightVal = timeData[rightIdx];
            }
            outputs[t].left[start + i] += leftVal * overlapWindow[i];
            outputs[t].right[start + i] += rightVal * overlapWindow[i];
          }
        }
        for (let i = 0; i < segmentLength && start + i < totalSamples; i++) {
          weights[start + i] += overlapWindow[i];
        }
        segmentIdx++;
        this.onProgress({
          progress: segmentIdx / numSegments,
          currentSegment: segmentIdx,
          totalSegments: numSegments
        });
      }
      for (let t = 0; t < TRACKS.length; t++) {
        for (let i = 0; i < totalSamples; i++) {
          if (weights[i] > 0) {
            outputs[t].left[i] /= weights[i];
            outputs[t].right[i] /= weights[i];
          }
        }
      }
      return {
        drums: outputs[0],
        bass: outputs[1],
        other: outputs[2],
        vocals: outputs[3]
      };
    }
  };

  // ai-src/ai-main.js
  var MODEL_URL = CONSTANTS.DEFAULT_MODEL_URL;
  var CACHE = "ykp-ai-models-v1";
  var ort = globalThis.ort;
  var processor = null;
  var loading = null;
  var ep = "";
  var parentOrigin = "";
  var queue = [];
  var busy = false;
  function post(msg, transfer) {
    if (!parentOrigin) return;
    parent.postMessage({ source: "ykp-ai", ...msg }, parentOrigin, transfer || []);
  }
  async function getModel(onProgress) {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(MODEL_URL);
    if (hit) return hit.arrayBuffer();
    const res = await fetch(MODEL_URL);
    if (!res.ok) throw new Error("\uBAA8\uB378\uC744 \uBC1B\uC9C0 \uBABB\uD588\uC5B4\uC694 (" + res.status + ")");
    const total = +res.headers.get("content-length") || 0;
    const reader = res.body.getReader();
    const parts = [];
    let got = 0, lastAt = 0;
    for (; ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      if (Date.now() - lastAt > 300) {
        lastAt = Date.now();
        onProgress(got, total);
      }
    }
    const buf = new Uint8Array(got);
    let o = 0;
    for (const p of parts) {
      buf.set(p, o);
      o += p.length;
    }
    try {
      await cache.put(MODEL_URL, new Response(buf, { headers: { "content-type": "application/octet-stream" } }));
    } catch (e) {
    }
    return buf.buffer;
  }
  async function init(force) {
    if (processor) return { ep };
    if (loading) return loading;
    loading = (async () => {
      if (!ort) throw new Error("ONNX Runtime\uC744 \uBD88\uB7EC\uC624\uC9C0 \uBABB\uD588\uC5B4\uC694");
      ort.env.wasm.wasmPaths = new URL("./", location.href).href;
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
      const t0 = performance.now();
      const model = await getModel((got, total) => post({ type: "progress", got, total }));
      post({ type: "progress", got: 1, total: 1, phase: "session" });
      const hasGpu = force !== "wasm" && !!(navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null));
      const p = new DemucsProcessor({ ort, sessionOptions: { executionProviders: hasGpu ? ["webgpu"] : ["wasm"], graphOptimizationLevel: "basic" } });
      await p.loadModel(model);
      ep = hasGpu ? "webgpu" : "wasm";
      processor = p;
      return { ep, loadMs: Math.round(performance.now() - t0) };
    })();
    try {
      return await loading;
    } catch (e) {
      loading = null;
      throw e;
    }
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
        if (job.type === "init") {
          const r = await init(job.force);
          post({ type: "ready", id: job.id, ...r });
        } else if (job.type === "separate") {
          const r = await separate(job.left, job.right);
          post({ type: "result", id: job.id, ms: r.ms, ep, vl: r.vocals.left, vr: r.vocals.right }, [r.vocals.left.buffer, r.vocals.right.buffer]);
        } else if (job.type === "bench") {
          const n = Math.round(CONSTANTS.SAMPLE_RATE * (job.seconds || 10));
          const l = new Float32Array(n), r2 = new Float32Array(n);
          for (let i = 0; i < n; i++) {
            const t = i / CONSTANTS.SAMPLE_RATE;
            l[i] = 0.3 * Math.sin(2 * Math.PI * 220 * t) + 0.05 * (Math.random() - 0.5);
            r2[i] = 0.3 * Math.sin(2 * Math.PI * 220 * t) + 0.1 * Math.sin(2 * Math.PI * 330 * t);
          }
          const r = await separate(l, r2);
          post({ type: "bench", id: job.id, ms: r.ms, seconds: job.seconds || 10, ep });
        }
      } catch (e) {
        post({ type: "error", id: job.id, error: String(e && e.message || e) });
      }
    }
    busy = false;
  }
  window.addEventListener("message", (e) => {
    const d = e.data;
    if (!d || d.source !== "ykp-ai-req") return;
    if (e.source !== parent || !/^https:\/\/(www\.)?youtube(-nocookie)?\.com$/.test(e.origin)) return;
    parentOrigin = e.origin;
    queue.push(d);
    pump();
  });
})();
