'use strict';

const $ = (id) => document.getElementById(id);
const v = $('movie'),
  left = $('a'),
  right = $('b'),
  floor = $('min');
const pad = (x) => String(x).padStart(2, '0');
function stamp(seconds) {
  const n = Math.round(seconds * 100);
  return pad(Math.floor(n / 6000)) + ':' + ((n % 6000) / 100).toFixed(2).padStart(5, '0');
}
const presets = {
  pick: { name: 'SO-101', duration: 63, n: 378 },
  sport: { name: 'Interval Push-ups', duration: 51.43, n: 309 },
};
const clips = new Map();
let clip,
  loading,
  searching,
  problem = '',
  tick = 0,
  seek = 0;
const errors = {
  length: [
    'Choose a 5–60 second video, or use the Mac app for longer footage.',
    '请选择 5–60 秒的视频。长视频可用 Mac 版打开。',
  ],
  media: [
    'Cannot read the video. Check file access, try an H.264 MP4 or reload the sample.',
    '无法读取视频。请检查文件权限、尝试 H.264 编码的 MP4 或重试样片。',
  ],
  NO_REPEAT: [
    'No clear repetition found. Mark one action and choose Find repeats.',
    '没有发现清晰的重复动作。请框选一次，再点「查找相似动作」。',
  ],
  SHORT: ['Select at least half a second.', '请选取至少半秒的动作。'],
  DECODE: [
    'No video frame was available. Keep this tab in front and try the search again.',
    '暂时读不到视频画面。请将此标签页放在前台，再试一次。',
  ],
  DOWNLOAD: [
    'Download interrupted. Check your connection and choose Find repeats to retry.',
    '下载中断。请检查网络，点击「查找相似动作」重试。',
  ],
  analysis: [
    'Analysis failed. Try a browser with WebAssembly or the Mac app.',
    '分析未完成，请使用支持 WebAssembly 的浏览器或 Mac 版。',
  ],
};
function warn(code = '') {
  problem = code;
  $('warning').hidden = !code;
  $('warning').textContent = code ? tr(...errors[code]) : '';
}
function release(s) {
  s.worker?.terminate();
  s.worker = null;
  s.indexed = false;
  s.reject?.(Error('cancel'));
  if (s.url?.startsWith('blob:')) URL.revokeObjectURL(s.url);
}
function send(s, type, opts = {}, transfer = []) {
  const worker = (s.worker ??= new Worker('./engine.js?v=20', { type: 'module' }));
  return new Promise((resolve, reject) => {
    s.reject = reject;
    worker.onmessage = ({ data }) => {
      if (worker !== s.worker || searching?.signal.aborted) return;
      if (data.loaded !== undefined) {
        const { loaded, total } = data;
        const size = (bytes) => bytes < 1e6
          ? Math.ceil(bytes / 1000) + ' KB'
          : (bytes / 1e6).toFixed(1) + ' MB';
        const amount = size(loaded) + ' / ' + size(total);
        const sample = type === 'demo';
        const label = sample
          ? tr('Loading sample index', '正在加载样片索引')
          : tr('Loading local analysis tools', '正在加载本机分析工具');
        status(data.retry ? tr('Reconnecting…', '正在重新连接…') : label, loaded / total);
        const note = sample
          ? tr('Search runs on this device.', '检索在本机进行。')
          : tr('Your video stays in this tab.', '视频留在当前标签页。');
        $('workInfo').textContent = amount + ' · ' + note;
      } else if (data.initializing) {
        status(tr('Starting local analysis…', '正在启动本机分析…'));
        $('workInfo').textContent = tr('Analysis tools loaded.', '模型和运行库已就绪。');
      } else if (data.error) reject(Error(data.error));
      else resolve(data.result);
    };
    worker.onerror = () => reject(Error('worker'));
    worker.postMessage({ type, ...opts }, transfer);
  }).finally(() => {
    s.reject = null;
  });
}
function mediaEvent(el, name, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(fail, 15000);
    function fail() {
      finish(false);
    }
    function ready() {
      finish(true);
    }
    function finish(ok) {
      clearTimeout(timer);
      el.removeEventListener(name, ready);
      el.removeEventListener('error', fail);
      signal?.removeEventListener('abort', fail);
      ok ? resolve() : reject(Error('media'));
    }
    el.addEventListener(name, ready);
    el.addEventListener('error', fail);
    signal?.addEventListener('abort', fail);
  });
}

// Samples open at a saved result. Running a search always invokes the matcher.
async function savedExample(key, signal) {
  const url = 'assets/' + key + '.mp4';
  const [video, session] = await Promise.all([
    fetch(url, { signal, headers: { Range: 'bytes=0-1' } }),
    fetch('./examples.json?v=20', { signal }),
  ]);
  if (!video.ok || !session.ok) throw Error('media');
  const result = (await session.json())[key];
  const source = video.status === 206 ? url : await video.blob();
  signal.throwIfAborted();
  return { result, url: typeof source === 'string' ? source : URL.createObjectURL(source) };
}

// Validate a replacement before releasing the previous video.
async function prepare(key, file, signal) {
  const s = {
    key, id: key, kept: new Selections(), skipped: new Set(), keptView: false,
    rate: 6, threshold: 55, thumbs: [], hits: null, stop: Infinity,
  };
  if (!file) {
    const sample = await savedExample(key, signal);
    const { start, end } = sample.result.example;
    s.defaults = { ...presets[key], start, end, frame: start + .4 * (end - start) };
    s.url = sample.url;
    s.saved = sample.result;
    Object.assign(s, s.defaults);
    applyResults(s, s.saved);
    return s;
  }
  s.url = URL.createObjectURL(file);
  const probe = document.createElement('video');
  try {
    const ready = mediaEvent(probe, 'loadedmetadata', signal);
    probe.muted = true;
    probe.preload = 'metadata';
    probe.src = s.url;
    await ready;
    signal.throwIfAborted();
    const duration = probe.duration;
    if (!Number.isFinite(duration) || !probe.videoWidth) throw Error('media');
    if (duration < 5 || duration > 60.05) throw Error('length');
    s.defaults = {
      duration, name: file.name, start: 0,
      end: Math.min(Math.round((duration * 20) / 3) / 20, 4), frame: 0.01,
    };
    return Object.assign(s, s.defaults);
  } catch (e) {
    release(s);
    throw e;
  } finally {
    probe.removeAttribute('src');
    probe.load();
  }
}
function controls() {
  const disabled = !!loading || !!searching || !clip;
  for (const name of ['a', 'b', 'ref', 'in', 'out', 'run', 'discover', 'reset', 'min'])
    $(name).disabled = disabled;
  for (const name of ['local', 'pick', 'sport']) {
    const active = (loading?.key || clip?.key) === name;
    $(name).classList.toggle('active', active);
    $(name).setAttribute('aria-pressed', String(active));
    $(name).disabled = !!searching;
  }
  $('remove').disabled = !!loading || !!searching;
  $('opening').hidden = !loading;
  $('movie').setAttribute('aria-busy', String(!!loading));
  if (clip) reviewControls();
  else for (const id of ['csv', 'keptCSV', 'candidatesTab', 'keptTab']) $(id).disabled = true;
  $('band').classList.toggle('disabled', disabled);
}
async function openClip(key, file) {
  if (searching) return;
  loading?.controller.abort();
  warn();
  if (clip?.key === key && !file) {
    if (v.error) {
      v.load();
      v.currentTime = clip.frame;
    }
    loading = null;
    controls();
    describe();
    return;
  }
  const controller = new AbortController();
  loading = { key, controller };
  if (!clip && !file) v.poster = 'assets/' + key + '.webp';
  controls();
  describe();
  try {
    const old = clips.get(key);
    const s = old && !file ? old : await prepare(key, file, controller.signal);
    if (controller.signal.aborted) {
      if (s !== old) release(s);
      return;
    }
    if (file && old && !mayClose(old)) {
      release(s);
      return;
    }
    cancelAnimationFrame(seek);
    v.pause();
    stopComparison();
    if (clip) clip.frame = v.currentTime;
    if (file && old) release(old);
    clips.set(key, s);
    clip = s;
    $('below').open = false;
    const url = new URL(location.href);
    if (key === 'sport') url.searchParams.set('sample', key);
    else url.searchParams.delete('sample');
    history.replaceState(history.state, '', url);
    if (key === 'local') v.removeAttribute('poster');
    else v.poster = 'assets/' + key + '.webp';
    v.src = s.url;
    v.currentTime = s.frame;
    left.max = right.max = s.duration;
    left.value = s.start;
    right.value = s.end;
    floor.value = s.threshold;
    $('band').style.backgroundImage =
      s.strip || (key === 'local' ? 'none' : 'url(assets/' + key + '-strip.jpg)');
    paintRange();
    $('list').scrollTop = 0;
  } catch (e) {
    if (!controller.signal.aborted) warn(e.message === 'length' ? 'length' : 'media');
  } finally {
    if (!controller.signal.aborted) {
      loading = null;
      controls();
      render();
    }
  }
}
function mayClose(local) {
  return (
    !local.kept.items.length ||
    confirm(
      tr(
        'Closing this video will clear its kept clips. Export first if you need them. Continue?',
        '关闭或更换视频会清空它的已选清单。如需保留，请先导出。继续吗？',
      ),
    )
  );
}
function closeLocal() {
  const local = clips.get('local');
  if (!local || searching || loading || !mayClose(local)) return;
  clips.delete('local');
  if (local === clip) {
    stopComparison();
    v.pause();
    v.removeAttribute('src');
    v.load();
    clip = null;
    $('list').replaceChildren();
    $('blocks').replaceChildren();
    $('below').hidden = true;
    $('suggestion').replaceChildren();
    $('label').textContent = '';
    $('time').textContent = '';
    $('band').style.backgroundImage = 'none';
    $('num').textContent = '—';
    $('keptCount').textContent = '0';
    $('review').hidden = true;
    openClip(clips.has('sport') && !clips.has('pick') ? 'sport' : 'pick');
  }
  release(local);
  describe();
}
const echo = $('echo');
let comparing = false, original;
const phase = new PhaseTrack($('alignment'), (fraction) => {
  const h = focused();
  if (!comparing || !h) return;
  v.pause();
  clip.stop = h.end;
  v.currentTime = Math.min(h.end - .002, h.start + fraction * (h.end - h.start));
  syncComparison(true);
}, () => syncComparison(true));

const dualPlay = document.createElement('button');
dualPlay.id = 'dualPlay';
dualPlay.type = 'button';
$('alignment').prepend(dualPlay);
function updatePairLabels() {
  dualPlay.textContent = v.paused ? '▶' : 'Ⅱ';
  const action = v.paused ? tr('Play both', '同步播放') : tr('Pause both', '同步暂停');
  dualPlay.title = action;
  dualPlay.setAttribute('aria-label', action);
  if (comparing && original) {
    $('echoLabel').textContent = tr('Reference', '参考动作') +
      (isKeptView() ? ' · ' + stamp(original.start) : '');
  }
}
dualPlay.onclick = () => {
  if (v.paused) v.play().catch(() => {});
  else v.pause();
};
function syncComparison(force) {
  const h = focused();
  if (!comparing || !h || !original || echo.readyState < 1) return;
  phase.sync(echo, (v.currentTime - h.start) / (h.end - h.start), original, h, v.playbackRate, force);
}
function stopComparison() {
  comparing = false;
  v.controls = true;
  original = null;
  echo.pause();
  if (echo.hasAttribute('src')) {
    echo.removeAttribute('src');
    echo.load();
  }
  $('screen').classList.remove('paired');
  echo.hidden = $('echoLabel').hidden = $('alignment').hidden = true;
}
function compareWith(h) {
  if (!h || h === 'ref') return stopComparison();
  comparing = true;
  original = isKeptView() ? clip.kept.find(h).reference : clip;
  v.controls = false;
  phase.bind(h.phase, original.end - original.start);
  updatePairLabels();
  $('screen').classList.add('paired');
  echo.hidden = $('echoLabel').hidden = $('alignment').hidden = false;
  if (echo.getAttribute('src') !== clip.url) echo.src = clip.url;
  syncComparison(true);
  if (!v.paused) echo.play().catch(() => {});
}
echo.onloadedmetadata = () => syncComparison(true);
$('pair').onclick = () => {
  if (loading || searching || !clip) return;
  if (comparing) stopComparison();
  else if (focused()) compareWith(focused());
  else {
    comparing = true;
    selectClip(isKeptView() ? clip.kept.items[0].range : queued()[0] || visible()[0]);
  }
  reviewControls();
  describe();
};

function preview(target) {
  if (!clip || loading || searching) return;
  cancelAnimationFrame(seek);
  clip.selected = target;
  if (comparing) compareWith(target);
  const ref = target === 'ref';
  clip.stop = ref ? clip.end : target.end;
  v.currentTime = ref ? clip.start : target.start;
  syncComparison(true);
  describe();
  v.play().catch(() => {});
  if (!ref && innerWidth <= 890) {
    const screen = v.getBoundingClientRect();
    if (screen.top < 0 || screen.bottom + 110 > innerHeight)
      v.scrollIntoView({ block: 'center', behavior: 'instant' });
  }
}
function updateHead() {
  if (!clip) return;
  $('needle').style.left = (100 * v.currentTime) / clip.duration + '%';
  if (v.currentTime >= clip.stop) {
    const end = clip.stop;
    clip.stop = Infinity;
    v.pause();
    if (comparing) v.currentTime = end - .002;
  }
  if (!v.paused) syncComparison(false);
}
v.onerror = () => {
  if (clip && !loading && v.getAttribute('src') === clip.url) warn('media');
};
v.onseeking = () => {
  if (!clip?.selected) return;
  const range = clip.selected === 'ref' ? clip : clip.selected;
  if (v.currentTime >= range.start - 0.01 && v.currentTime <= range.end + 0.01) return;
  stopComparison();
  clip.stop = Infinity;
  clip.selected = null;
  const row = document.querySelector('button.result.chosen');
  row?.classList.remove('chosen');
  row?.setAttribute('aria-current', 'false');
  describe();
  reviewControls();
};
v.onseeked = () => syncComparison(true);
v.ontimeupdate = updateHead;
v.onplaying = () => {
  if (comparing) {
    syncComparison(true);
    echo.play().catch(() => {});
  }
};
v.onwaiting = () => echo.pause();
v.onplay = () => {
  updatePairLabels();
  const h = focused();
  if (comparing && h) {
    if (v.currentTime >= h.end - .01) v.currentTime = h.start;
    clip.stop = h.end;
  }
  cancelAnimationFrame(tick);
  function next() {
    updateHead();
    if (!v.paused) tick = requestAnimationFrame(next);
  }
  next();
};
v.onpause = () => {
  updatePairLabels();
  cancelAnimationFrame(tick);
  echo.pause();
  syncComparison(true);
};
v.onended = () => {
  if (clip) clip.stop = Infinity;
};

const minSpan = () => Math.ceil((3 / clip.rate) * 20) / 20;
function paintRange() {
  $('bar').style.left = (100 * clip.start) / clip.duration + '%';
  $('bar').style.right = 100 - (100 * clip.end) / clip.duration + '%';
  $('time').textContent = stamp(clip.start) + ' – ' + stamp(clip.end);
  left.setAttribute('aria-valuetext', stamp(clip.start));
  right.setAttribute('aria-valuetext', stamp(clip.end));
}
function updateRange(side) {
  if (left.disabled || !clip) return;
  const min = minSpan();
  if (side === 'a') left.value = Math.min(+left.value, +right.value - min);
  else right.value = Math.max(+right.value, +left.value + min);
  if (clip.start === +left.value && clip.end === +right.value) return;
  stopComparison();
  clip.autoFound = false;
  clip.start = +left.value;
  clip.end = +right.value;
  v.pause();
  clip.stop = Infinity;
  paintRange();
  if (clip.hits || clip.selected || problem) {
    clip.hits = null;
    clip.selected = null;
    clip.still = false;
    warn();
    render();
  }
  cancelAnimationFrame(seek);
  seek = requestAnimationFrame(() => {
    v.currentTime = side === 'b' ? clip.end : clip.start;
  });
}
function mark(side) {
  const min = minSpan(),
    time = v.currentTime;
  if (side === 'a') {
    left.value = Math.min(time, clip.duration - min);
    if (+right.value < +left.value + min) right.value = Math.min(clip.duration, +left.value + 3);
  } else {
    right.value = Math.max(time, min);
    if (+left.value > +right.value - min) left.value = Math.max(0, +right.value - 3);
  }
  updateRange(side);
}
function reset() {
  stopComparison();
  clip.autoFound = false;
  cancelAnimationFrame(seek);
  v.pause();
  Object.assign(clip, clip.defaults, {
    threshold: 55,
    stop: Infinity,
    keptView: false,
    selected: null,
    hits: null,
    still: false,
  });
  left.value = clip.start;
  right.value = clip.end;
  floor.value = 55;
  v.currentTime = clip.frame;
  paintRange();
  warn();
  if (clip.saved) applyResults(clip, clip.saved);
  render();
  if (!clip.saved && clip.indexed) find();
}
const bar = $('bar');
bar.onpointerdown = (e) => {
  if (!clip || left.disabled || !e.isPrimary || e.button !== 0) return;
  const source = clip;
  const { start, end, duration } = source,
    origin = e.clientX,
    width = $('band').clientWidth;
  bar.setPointerCapture(e.pointerId);
  bar.onpointermove = (move) => {
    if (
      source !== clip ||
      left.disabled ||
      move.pointerId !== e.pointerId ||
      !bar.hasPointerCapture(e.pointerId)
    )
      return;
    const delta = Math.max(
      -start,
      Math.min(duration - end, ((move.clientX - origin) * duration) / width),
    );
    left.value = start + delta;
    right.value = end + delta;
    updateRange('a');
  };
};
bar.onlostpointercapture = () => {
  bar.onpointermove = null;
};

function status(message, fraction) {
  if ($('phase').textContent !== message) $('phase').textContent = message;
  if (fraction === undefined) {
    $('progress').removeAttribute('value');
    $('percent').textContent = '';
  } else {
    $('progress').value = fraction;
    $('percent').textContent = fraction > 0 && fraction < 0.01 ? '<1%' : Math.floor(100 * fraction) + '%';
  }
  if (!$('busy').open) $('busy').showModal();
}
function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c.getContext('2d', { willReadFrequently: w === 224 });
}
async function analyze(s, signal) {
  $('workInfo').textContent = tr(
    'Loading 35.7 MB of analysis tools. Your video stays in this tab.',
    '正在加载 35.7 MB 的模型和运行库。视频留在当前标签页。',
  );
  status(tr('Preparing local analysis…', '正在准备本机分析…'));
  await send(s, 'start', { duration: s.duration, rate: s.rate });
  signal.throwIfAborted();
  const decoder = document.createElement('video');
  decoder.muted = true;
  decoder.playsInline = true;
  decoder.preload = 'auto';
  const ctx = canvas(224, 224),
    sm = canvas(176, 100),
    strip = canvas(1300, 76);
  const count = Math.ceil(s.duration * s.rate);
  let reload = true;
  // Some browsers stop updating decoded pixels in hidden tabs even while seeked still fires.
  function visibilityChanged() {
    reload = true;
  }
  document.addEventListener('visibilitychange', visibilityChanged);
  try {
    async function loadVisibleVideo() {
      if (document.hidden) {
        status(tr('Analysis paused', '分析已暂停'));
        $('workInfo').textContent = tr('Return to this tab to continue.', '返回此标签页后继续。');
        await new Promise((resolve, reject) => {
          const stop = () => reject(signal.reason);
          signal.addEventListener('abort', stop, { once: true });
          document.addEventListener('visibilitychange', () => {
            signal.removeEventListener('abort', stop);
            resolve();
          }, { once: true, signal });
        });
      }
      signal.throwIfAborted();
      reload = false;
      const loaded = mediaEvent(decoder, 'loadeddata', signal);
      decoder.src = s.url;
      await loaded;
    }
    // Read pixels immediately after seeking. A paused decoder can lose its surface
    // while the previous frame is still being processed.
    async function readFrame(i) {
      // Seek just inside a frame boundary to avoid rounding down to its predecessor.
      const target = Math.min(s.duration - 0.001, i / s.rate + 0.00001);
      let retries = 0;
      while (retries < 3) {
        signal.throwIfAborted();
        try {
          if (reload || document.hidden) await loadVisibleVideo();
          if (reload) continue;
          const done = mediaEvent(decoder, 'seeked', signal);
          decoder.currentTime = target;
          await done;
        } catch (error) {
          if (reload) continue;
          throw error;
        }
        if (reload) continue;
        ctx.clearRect(0, 0, 224, 224);
        ctx.drawImage(decoder, 0, 0, 224, 224);
        const data = ctx.getImageData(0, 0, 224, 224).data;
        if (!data[3] && !data.some((value, j) => j % 4 === 3 && value)) {
          retries++;
          await new Promise((resolve) => setTimeout(resolve, 40));
          continue;
        }
        const scale = Math.max(176 / decoder.videoWidth, 100 / decoder.videoHeight);
        const w = scale * decoder.videoWidth,
          h = scale * decoder.videoHeight;
        sm.drawImage(decoder, (176 - w) / 2, (100 - h) / 2, w, h);
        s.thumbs[i] = sm.canvas.toDataURL('image/jpeg', 0.76);
        for (let j = 0; j < 10; j++) {
          if (i === Math.floor(((j + 0.5) * count) / 10))
            strip.drawImage(sm.canvas, 130 * j, 0, 130, 76);
        }
        return data;
      }
      throw Error('DECODE');
    }
    let data = await readFrame(0);
    for (let i = 0; i < count; i++) {
      signal.throwIfAborted();
      status(tr('Analyzing on this device', '正在本机分析'), i / count);
      $('workInfo').textContent = tr(
        'Frame ' + (i + 1) + ' of ' + count + ' · 6 samples per second',
        '正在分析第 ' + (i + 1) + ' / ' + count + ' 帧 · 每秒采样 6 帧',
      );
      [, data] = await Promise.all([
        send(s, 'frame', { data }, [data.buffer]),
        i + 1 < count ? readFrame(i + 1) : null,
      ]);
    }
    signal.throwIfAborted();
    status(tr('Matching phases…', '对齐动作阶段…'), 0.99);
    const index = await send(s, 'finish');
    signal.throwIfAborted();
    s.worker.terminate();
    s.worker = null;
    await send(s, 'restore', { index }, [index.packed.buffer]);
    signal.throwIfAborted();
    s.indexed = true;
    s.strip = 'url(' + strip.canvas.toDataURL('image/jpeg') + ')';
    $('band').style.backgroundImage = s.strip;
  } finally {
    document.removeEventListener('visibilitychange', visibilityChanged);
    decoder.removeAttribute('src');
    decoder.load();
  }
}
function applyResults(s, result) {
  $('below').open = false;
  s.hits = result.hits.map((h) => ({ ...h, id: s.id, skipped: s.skipped.has(rangeKey(h)) }));
  s.keptView = false;
  s.still = result.still;
  s.fromSave = result === s.saved;
  s.selected = null;
  s.stop = Infinity;
}
function clockSince(start) {
  return Math.floor((performance.now() - start) / 1000) + tr(' s elapsed', ' 秒');
}
async function find(automatic = false) {
  if (!clip || searching || loading) return;
  searching = new AbortController();
  const { signal } = searching;
  const start = performance.now();
  $('elapsed').textContent = '';
  const timer = setInterval(() => {
    $('elapsed').textContent = clockSince(start);
  }, 1000);
  controls();
  v.pause();
  warn();
  try {
    if (!clip.indexed) {
      if (clip.key === 'local') {
        await analyze(clip, signal);
      } else {
        status(tr('Loading sample index…', '正在加载样片索引…'));
        $('workInfo').textContent = tr('This search runs on your device.', '检索在当前设备上运行。');
        await send(clip, 'demo', { name: clip.key, n: clip.n, duration: clip.duration });
        signal.throwIfAborted();
        clip.indexed = true;
      }
      $('busy').close();
    }
    signal.throwIfAborted();
    const result = automatic
      ? await send(clip, 'discover')
      : await send(clip, 'search', { start: clip.start, end: clip.end });
    signal.throwIfAborted();
    stopComparison();
    clip.autoFound = !!result.example;
    if (result.example) {
      Object.assign(clip, result.example);
      left.value = clip.start;
      right.value = clip.end;
      paintRange();
      v.currentTime = clip.start + .4 * (clip.end - clip.start);
    }
    applyResults(clip, result);
    $('list').scrollTop = 0;
  } catch (e) {
    if (!signal.aborted) warn(['SHORT', 'DOWNLOAD', 'DECODE', 'NO_REPEAT'].includes(e.message) ? e.message : 'analysis');
    if (!clip.indexed) {
      searching.abort();
      clip.worker?.terminate();
      clip.worker = null;
      clip.thumbs = [];
    }
  } finally {
    clearInterval(timer);
    $('busy').close();
    searching = null;
    controls();
    render();
  }
}
function cancel() {
  if (!searching || clip.indexed) return;
  searching.abort();
  clip.reject?.(Error('cancel'));
}
function describe() {
  const local = clips.has('local');
  $('local').textContent =
    clip?.key === 'local'
      ? tr('Replace video…', '更换视频…')
      : local
        ? tr('Your video', '你的视频')
        : tr('＋ Your video', '＋ 你的视频');
  $('remove').hidden = !local;
  $('retained').hidden = !local || clip?.key === 'local';
  left.setAttribute('aria-label', tr('Reference start', '参考动作起点'));
  right.setAttribute('aria-label', tr('Reference end', '参考动作终点'));
  if (loading) {
    $('why').textContent = tr('Loading…', '载入中…');
    return;
  }
  if (!clip) {
    $('label').textContent = tr('Choose a video', '选择视频');
    $('why').textContent = '';
    return;
  }
  const current = clip.selected;
  $('label').textContent =
    current === 'ref' ? tr('Reference', '参考动作') : current ? caption(current) : clip.name;
  if (isKeptView() && comparing && original) {
    $('why').textContent = tr('Original reference', '已选片段的原始参考') +
      ' · ' + stamp(original.start) + ' – ' + stamp(original.end);
    return;
  }
  if (clip.autoFound) {
    $('why').textContent = tr(
      'Auto-find chose the green range. Compare a match or adjust the range to search again.',
      '绿色选区是自动找到的参考动作。可对比其他片段，或调整选区重新查找。',
    );
    return;
  }
  $('why').textContent = clip.still
    ? tr(
        'Very little movement. Try a more distinctive action.',
        '参考画面变化太小，请换一段更明显的动作。',
      )
    : clip.key !== 'local'
      ? clip.hits && clip.fromSave
        ? tr('Saved Auto-find example · Run again to search on this device.', '已载入自动发现的示例结果。再次运行即可在本机重新检索。')
        : tr('Sample video · Search runs on this device.', '样片检索在本机运行。')
      : clip.indexed
        ? tr('Local analysis · 6 samples per second', '已在本机分析 · 每秒采样 6 帧')
        : tr(
            'Choose Auto-find or mark one action to search on this device.',
            '点击「自动发现」或手动框选一次动作，即可在本机查找。',
          );
}
bindPanel();
$('pick').onclick = () => openClip('pick');
$('sport').onclick = () => openClip('sport');
$('local').onclick = () =>
  clips.has('local') && clip?.key !== 'local' ? openClip('local') : $('file').click();
$('remove').onclick = closeLocal;
$('file').onchange = (e) => {
  if (e.target.files[0]) openClip('local', e.target.files[0]);
  e.target.value = '';
};
left.oninput = () => updateRange('a');
right.oninput = () => updateRange('b');
floor.oninput = () => {
  if (clip && !floor.disabled && clip.threshold !== +floor.value) {
    clip.threshold = +floor.value;
    if (focused() && !visible().includes(focused()) && focused() !== alternative()) clearPreview();
    render();
  }
};
$('run').onclick = () => find();
$('discover').onclick = () => find(true);
$('in').onclick = () => mark('a');
$('out').onclick = () => mark('b');
$('ref').onclick = () => {
  selectClip('ref');
};
$('reset').onclick = reset;
$('busy').oncancel = (e) => {
  e.preventDefault();
  cancel();
};
$('cancel').onclick = cancel;

document.addEventListener('keydown', (event) => {
  if (!clip || loading || searching || event.isComposing || event.repeat || event.altKey ||
      event.ctrlKey || event.metaKey || event.target.closest('input,video,a,[contenteditable]')) return;
  if ((event.key.toLowerCase() === 'c' && !$('review').hidden && !$('pair').hidden) ||
      (comparing && event.key === 'Escape')) {
    event.preventDefault();
    $('pair').click();
  } else if (comparing && event.key === ' ' && !event.target.closest('button')) {
    event.preventDefault();
    dualPlay.click();
  }
});
document.addEventListener('motiflanguagechange', () => {
  warn(problem);
  phase.labels();
  updatePairLabels();
  render();
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  if (!searching && e.dataTransfer.files.length) openClip('local', e.dataTransfer.files[0]);
});
openClip(new URLSearchParams(location.search).get('sample') === 'sport' ? 'sport' : 'pick');
