'use strict';
// RGB decoding and visual inference run in the browser. Search uses the shared Motion.c kernel.
const TOKEN = 384, TILE = 96, WIDTH = 64 * TILE, LIMIT = 250;
let session, video, rate, duration, length, cursor;
let kernel, input, output;

function unit(x, base, size) {
  let norm = 0;
  for (let k = base; k < base + size; k++) norm += x[k] * x[k];
  if (!(norm > 1e-9) || !Number.isFinite(norm)) throw Error('Invalid features');
  const scale = 1 / Math.sqrt(norm);
  for (let k = base; k < base + size; k++) x[k] *= scale;
}

// Progress and range offsets refer to decoded bytes, even on compressed connections.
const analysisFiles = [
  ['./dino.onnx', 24_451_943],
  ['./ort-wasm-simd-threaded.wasm', 11_210_254],
];
async function download([path, size], progress) {
  const buffer = new Uint8Array(size);
  let offset = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      const headers = offset ? { Range: 'bytes=' + offset + '-' } : {};
      const response = await fetch(path, { headers });
      if (response.status === 200) offset = 0;
      else if (response.status !== 206 ||
               response.headers.get('content-range') !== 'bytes ' + offset + '-' + (size - 1) + '/' + size) {
        await response.body?.cancel();
        throw Error();
      }
      const reader = response.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer.set(value, offset);
        offset += value.length;
        progress(offset);
      }
      if (offset === size) return buffer.buffer;
      throw Error();
    } catch {
      if (attempt >= 3) throw Error('DOWNLOAD');
      if (offset === size) offset = 0;
      progress(offset, true);
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}
function assets(files) {
  const total = files.reduce((n, [, size]) => n + size, 0);
  const counts = files.map(() => 0);
  let next = 0;
  return Promise.all(files.map((file, i) => download(file, (n, retry) => {
    if (retry || n < counts[i]) next = 0;
    counts[i] = n;
    const loaded = counts.reduce((a, b) => a + b);
    if (loaded >= next || loaded === total) {
      self.postMessage({ loaded, total, retry });
      next = retry ? 0 : loaded + 65536;
    }
  })));
}

async function start() {
  if (session) return;
  const [ort, [model, runtime]] = await Promise.all([
    import('./ort.wasm.min.mjs'),
    assets(analysisFiles),
  ]);
  self.postMessage({ initializing: true });
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = new URL('./', self.location.href).href;
  ort.env.wasm.wasmBinary = new Uint8Array(runtime);
  session = await ort.InferenceSession.create(new Uint8Array(model), {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  delete ort.env.wasm.wasmBinary;
  self.Tensor = ort.Tensor;
}
async function infer(data) {
  const n = 224 * 224,
    px = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    px[i] = (data[4 * i] / 255 - 0.485) / 0.229;
    px[i + n] = (data[4 * i + 1] / 255 - 0.456) / 0.224;
    px[i + n * 2] = (data[4 * i + 2] / 255 - 0.406) / 0.225;
  }
  const res = await session.run({
    [session.inputNames[0]]: new self.Tensor('float32', px, [1, 3, 224, 224]),
  });
  const desc = Object.values(res).find((t) => t.size === 257 * TOKEN);
  if (!desc) throw Error('Model shape mismatch');
  const f = new Float32Array(WIDTH),
    x = desc.data;
  for (let i = 0; i < 256; i++) {
    const offset = (i + 1) * TOKEN,
      base = (8 * (i >> 5) + ((i % 16) >> 1)) * TILE;
    unit(x, offset, TOKEN);
    for (let j = 0; j < TILE; j++) f[base + j] += x[offset + j];
  }
  for (let i = 0; i < WIDTH; i += TILE) unit(f, i, TILE);
  Object.values(res).forEach((t) => t.dispose?.());
  video.set(f, cursor++ * WIDTH);
}

async function install(index) {
  if (!kernel) {
    const response = await fetch('./motion.wasm?v=20');
    if (!response.ok) throw Error('Search unavailable');
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
    kernel = instance.exports;
    kernel._initialize();
    output = kernel.malloc(LIMIT * 3 * 4);
  }
  ({ length, rate, duration } = index);
  const data = index.packed;
  if (length !== Math.ceil(duration * rate) || data.length !== length * WIDTH) throw Error('Invalid index');
  if (input) kernel.free(input);
  input = kernel.malloc(length * WIDTH * 4);
  if (!input || !output) throw Error('Allocation failed');
  const target = new Float32Array(kernel.memory.buffer, input, length * WIDTH);
  target.set(data);
  if (data.BYTES_PER_ELEMENT === 1)
    for (let i = 0; i < target.length; i += TILE) unit(target, i, TILE);
}

function search(start, end) {
  const a = start * rate, b = end * rate;
  if (b - a < 3 - 0.0001) throw Error('SHORT');
  const still = kernel.motif_variation(input, length, a, b) < 0.0015;
  const n = kernel.motif_find(input, length, a, b, input, length, duration * rate, 1, output, LIMIT, 0, 0);
  if (n < 0) throw Error('Search failed');
  // Each alignment reuses the output buffer. Keep the ranked rows independent.
  const rows = new Float32Array(kernel.memory.buffer, output, n * 3).slice();
  const hits = [];
  for (let i = 0; i < rows.length; i += 3) {
    const hit = {
      start: rows[i] / rate,
      end: Math.min(duration, rows[i + 1] / rate),
      score: Math.round(rows[i + 2]),
    };
    if (kernel.motif_align(input, length, rows[i], rows[i + 1], input, length, a, b, output)) {
      const curve = new Float32Array(kernel.memory.buffer, output, 33);
      hit.phase = Array.from(curve, (x) => Math.round(x * 10000) / 10000);
    }
    hits.push(hit);
  }
  return { hits, still };
}

self.onmessage = async ({ data: q }) => {
  try {
    let result = true;
    switch (q.type) {
      case 'demo': {
        const [index] = await assets([['./' + q.name + '.idx?v=131', q.n * WIDTH]]);
        const packed = new Int8Array(index);
        await install({ packed, length: q.n, rate: 6, duration: q.duration });
        break;
      }
      case 'start':
        rate = q.rate;
        duration = q.duration;
        length = Math.ceil(rate * duration);
        cursor = 0;
        video = new Float32Array(length * WIDTH);
        await start();
        break;
      case 'frame':
        await infer(q.data);
        break;
      case 'finish':
        if (cursor !== length) throw Error('Incomplete index');
        // The caller transfers the index to a fresh worker so inference memory can be released.
        self.postMessage({ result: { length, rate, duration, packed: video } }, [video.buffer]);
        video = null;
        return;
      case 'restore':
        await install(q.index);
        break;
      case 'discover': {
        const found = kernel.motif_discover(input, length, duration * rate, output, 0, 0);
        if (found < 0) throw Error('Discovery failed');
        if (!found) throw Error('NO_REPEAT');
        const [a, b] = new Float32Array(kernel.memory.buffer, output, 2);
        const example = { start: a / rate, end: Math.min(duration, b / rate) };
        result = { ...search(example.start, example.end), example };
        break;
      }
      case 'search':
        result = search(q.start, q.end);
        break;
      default:
        throw Error('Unknown operation');
    }
    self.postMessage({ result });
  } catch (e) {
    self.postMessage({ error: String(e.message ?? e) });
  }
};
