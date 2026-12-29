// Only the two demos have precomputed frame features. Local uploads are
// embedded inside this worker, with no transmission of the user's content.
const B = 384,
  D = B * 17;
let session,
  frames = [],
  packed,
  length,
  rate,
  duration;
function unit(x, base) {
  let norm = 0;
  for (let i = base; i < base + B; i++) norm += x[i] * x[i];
  const scale = 1 / Math.sqrt(norm + 1e-15);
  for (let i = base; i < base + B; i++) x[i] *= scale;
}
async function start() {
  if (session) return;
  const ort = await import('./ort.wasm.min.mjs');
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = new URL('./', self.location.href).href;
  session = await ort.InferenceSession.create('./dino.onnx', {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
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
  const desc = Object.values(res).find((t) => t.size === 257 * B);
  if (!desc) throw Error('Model shape mismatch');
  const f = new Float32Array(D),
    x = desc.data;
  f.set(x.subarray(0, B));
  for (let i = 0; i < 256; i++) {
    const block = 1 + 4 * (i >> 6) + (i % 16 >> 2),
      a = (i + 1) * B;
    unit(x, a);
    for (let j = 0; j < B; j++) f[block * B + j] += x[a + j];
  }
  for (let k = 0; k < 17; k++) unit(f, k * B);
  Object.values(res).forEach((t) => t.dispose?.());
  frames.push(f);
}
function pairIndex(i, j) {
  return ((i * (i - 1)) / 2 + j) * 17;
}
function makePairs() {
  length = frames.length;
  packed = new Uint16Array(((length * (length - 1)) / 2) * 17);
  for (let i = 1; i < length; i++) {
    const x = frames[i];
    for (let j = 0; j < i; j++) {
      const y = frames[j],
        a = pairIndex(i, j);
      for (let k = 0; k < 17; k++) {
        let dot = 0;
        for (let p = k * B; p < (k + 1) * B; p++) dot += x[p] * y[p];
        packed[a + k] = Math.max(0, Math.min(65535, Math.round((1 - dot) * 32767)));
      }
    }
  }
  frames = [];
}
function search(start, end) {
  const first = Math.round(start * rate),
    after = Math.min(length, Math.round(end * rate));
  const m = Math.min(28, after - first),
    base = (end - start) * rate;
  if (m < 4) throw Error('SHORT');
  const index = Array.from({ length: m }, (_, i) => first + Math.round(((after - first - 1) * i) / (m - 1)));
  const w = new Float64Array(17);
  for (let i = 1; i < m; i++)
    for (let j = 0; j < i; j++) {
      const a = pairIndex(index[i], index[j]);
      for (let k = 1; k < 17; k++) w[k] += (2 * packed[a + k]) / (32767 * m * m);
    }
  for (let k = 1; k < 17; k++) w[k] = Math.max(0.001, w[k]) ** 0.8;
  const scale = w.reduce((a, b) => a + b, 0);
  w[0] = 0.2;
  for (let k = 1; k < 17; k++) w[k] = 0.8 * (0.01 + (0.84 * w[k]) / scale);
  const dist = new Float64Array(length * length);
  for (let i = 1; i < length; i++)
    for (let j = 0; j < i; j++) {
      let a = pairIndex(i, j),
        d = 0;
      for (let k = 0; k < 17; k++) d += packed[a + k] * w[k];
      dist[i * length + j] = dist[j * length + i] = d / 32767;
    }
  const at = (i, j) => dist[i * length + j];
  let variance = 0,
    queryEnergy = 0,
    links = [];
  for (const i of index) for (const j of index) variance += at(i, j) / (m * m);
  for (const gap of [Math.floor(m / 4), Math.floor(m / 2)]) {
    for (let i = 0; i < m - gap; i++) {
      links.push([i, i + gap]);
      queryEnergy += at(index[i], index[i + gap]);
    }
  }
  const peaks = [];
  for (const size of new Set(
    [0.62, 0.7, 0.78, 0.86, 0.93, 1, 1.08, 1.17, 1.28, 1.4, 1.55, 1.7].map((s) =>
      Math.max(4, Math.round(s * base)),
    ),
  )) {
    const d = index.map((_, i) => Math.round((i * (size - 1)) / (m - 1))),
      penalty = 4 * Math.abs(Math.log(size / base));
    let prev = -1,
      last = -1;
    for (let t = 0; t <= length - size + 1; t++) {
      let value = -1;
      if (t <= length - size) {
        let sum = 0,
          energy = 0,
          cross = 0;
        for (let i = 0; i < m; i++) sum += at(index[i], t + d[i]);
        for (const [i, j] of links) {
          const u = t + d[i],
            v = t + d[j];
          cross += at(index[i], v) + at(index[j], u) - at(index[i], u) - at(index[j], v);
          energy += at(u, v);
        }
        const motion = Math.max(-1, Math.min(1, cross / Math.max(0.0001, queryEnergy + energy)));
        value = Math.max(0, 50 * (Math.exp(-sum / m / (0.16 + 1.6 * variance)) + motion) - penalty);
      }
      if (last >= prev && last > value && t > 0)
        peaks.push({ start: (t - 1) / rate, end: Math.min(duration, (t - 1 + size) / rate), score: last });
      prev = last;
      last = value;
    }
  }
  const overlap = (a, b) =>
    Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start)) /
    Math.min(a.end - a.start, b.end - b.start);
  const hits = [];
  for (const h of peaks.sort((a, b) => b.score - a.score)) {
    if (overlap(h, { start, end }) < 0.16 && hits.every((other) => overlap(h, other) < 0.22))
      hits.push({ ...h, score: Math.round(h.score) });
  }
  return { hits, still: variance < 0.0015 };
}
self.onmessage = async ({ data: q }) => {
  try {
    let result = true;
    if (q.type === 'demo') {
      const res = await fetch('./' + q.name + '.idx');
      if (!res.ok) throw Error('SAMPLE');
      rate = 6;
      duration = q.duration;
      length = q.n;
      packed = new Uint16Array(await res.arrayBuffer());
      if (packed.length !== ((length * (length - 1)) / 2) * 17) throw Error('SAMPLE');
    }
    if (q.type === 'start') {
      duration = q.duration;
      rate = q.rate;
      frames = [];
      packed = null;
      await start();
    }
    if (q.type === 'frame') await infer(q.data);
    // Matching needs only the distance table. Its owner can now retire the
    // inference worker and release the WebAssembly heap before review.
    if (q.type === 'finish') {
      makePairs();
      self.postMessage({ result: { length, rate, duration, packed } }, [packed.buffer]);
      return;
    }
    if (q.type === 'restore') {
      ({ length, rate, duration, packed } = q.index);
    }
    if (q.type === 'search') result = search(q.start, q.end);
    self.postMessage({ result });
  } catch (e) {
    self.postMessage({ error: String(e.message ?? e) });
  }
};
