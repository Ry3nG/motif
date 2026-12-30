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

// Count decoded bytes. Compressed responses may only advertise their wire length.
async function assets(...paths) {
  try {
    const responses = await Promise.all(paths.map((url) => fetch(url)));
    if (responses.some((r) => !r.ok)) throw Error();
    const sizes = responses.map((r) =>
      r.headers?.get('content-encoding') ? 0 : Number(r.headers?.get('content-length')) || 0,
    );
    const total = sizes.every(Boolean) ? sizes.reduce((a, b) => a + b) : 0;
    let loaded = 0, next = 0;
    function count(chunk, controller) {
      loaded += chunk.byteLength;
      if (loaded >= next || loaded === total) {
        self.postMessage({ loaded, total });
        next = loaded + 65536;
      }
      controller.enqueue(chunk);
    }
    return await Promise.all(responses.map((r) => {
      if (!r.body || typeof TransformStream === 'undefined') return r.arrayBuffer();
      const stream = r.body.pipeThrough(new TransformStream({ transform: count }));
      return new Response(stream).arrayBuffer();
    }));
  } catch {
    throw Error('DOWNLOAD');
  }
}

async function start() {
  if (session) return;
  const [ort, [model, runtime]] = await Promise.all([
    import('./ort.wasm.min.mjs'),
    assets('./dino.onnx', './ort-wasm-simd-threaded.wasm'),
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
    const response = await fetch('./motion.wasm?v=131');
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
  const rows = new Float32Array(kernel.memory.buffer, output, n * 3);
  const hits = [];
  for (let i = 0; i < rows.length; i += 3) {
    hits.push({ start: rows[i] / rate, end: Math.min(duration, rows[i + 1] / rate), score: Math.round(rows[i + 2]) });
  }
  return { hits, still };
}

self.onmessage = async ({ data: q }) => {
  try {
    let result = true;
    switch (q.type) {
      case 'demo': {
        const [index] = await assets('./' + q.name + '.idx?v=131');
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
