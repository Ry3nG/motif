'use strict';
const $ = (id) => document.getElementById(id);
const paths = {
  settings:
    'M3 6h3m4 0h11M3 12h12m4 0h2M3 18h5m4 0h9M10 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0M19 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0M12 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  folder: 'M3 7V5a1 1 0 0 1 1-1h6l3 3h7a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 3h18',
  disk: 'M4 3h13l4 4v13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm3 0v6h9V3M7 21v-8h10v8',
  movie: 'M3 5h18v14H3z M7 5v14M17 5v14M3 10h4M3 14h4M17 10h4M17 14h4',
  plus: 'M5 12h14M12 5v14',
  less: 'M5 12h14',
  down: 'm6 9 6 6 6-6',
  x: 'M6 6l12 12M6 18 18 6',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M9 9a3 3 0 1 1 4 2.83q-1 .45-1 1.7M12 17v.1',
  local: 'M12 2 4 5v6q0 7 8 11 8-4 8-11V5zM8.5 11.7l2.4 2.3 4.8-5',
  prev: 'M5 5v14M19 5 9 12l10 7z',
  next: 'M19 5v14M5 5l10 7-10 7z',
  play: 'M6 3 21 12 6 21Z',
  pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
  pair: 'M2 5h20v14H2zM12 5v14',
  loop: 'M4 10V8a2 2 0 0 1 2-2h13M16 3l3 3-3 3M20 14v2a2 2 0 0 1-2 2H5M8 21l-3-3 3-3',
  mute: 'M3 9h4l5-4v14l-5-4H3zM16 10l5 5M21 10l-5 5',
  sound: 'M3 9h4l5-4v14l-5-4H3zM16 9q3 3 0 6M19 6q5 6 0 12',
  scan: 'M9 3H5a2 2 0 0 0-2 2v4m12-6h4a2 2 0 0 1 2 2v4M3 15v4a2 2 0 0 0 2 2h4m6 0h4a2 2 0 0 0 2-2v-4M8 11v2m4-6v10m4-7v4',
  sort: 'M3 6h12M3 11h9M3 16h6M18 8v12m-3-3 3 3 3-3',
  export: 'M12 3v12M7 10l5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
  list: 'M8 5h13M8 12h13M8 19h13M3 5h.5M3 12h.5M3 19h.5',
  check: 'M5 12l5 5 9-10',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 6v6l4 2',
};
const svg = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
const icon = (name) => `<i>${svg(name)}</i>`;
document.querySelectorAll('[data-icon]').forEach((el) => (el.innerHTML = svg(el.dataset.icon)));
const rpc = (op, data = {}) => window.webkit.messageHandlers.bridge.postMessage({ op, ...data });
let locale = 'zh';
const tr = (zh, en) => (locale === 'en' ? en : zh);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const pad = (n) => String(n).padStart(2, '0');
function time(seconds, decimals = 2) {
  let scale = 10 ** decimals,
    n = Math.round(Math.max(0, seconds) * scale),
    secs = Math.floor(n / scale);
  return (
    (secs >= 3600 ? pad(Math.floor(secs / 3600)) + ':' : '') +
    pad(Math.floor(secs / 60) % 60) +
    ':' +
    pad(secs % 60) +
    (decimals ? '.' + String(n % scale).padStart(decimals, '0') : '')
  );
}
const safe = (str) =>
  str.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const v = $('film'),
  twin = $('twin'),
  track = $('track');
let files = [],
  src,
  step = 1 / 6,
  ref,
  results = null,
  focus = null,
  pairing = false,
  repeat = false,
  sortByTime = false,
  colorFirst = false,
  otherOrder = null,
  speed = 1,
  showPicks = false;
let zoom = 1,
  origin = 0,
  drag = null,
  request = 0,
  informTimer,
  pending = false,
  frameID,
  watcher,
  latest = 0;
let thumbCache = new WeakMap(),
  incomplete = false,
  lowMotion = false;
let mediaReady = false,
  queuedPlay = false;
const sourceOf = (id) => files.find((f) => f.id === id);
const minimum = () => Math.min(src.duration, Math.ceil(step * 300) / 100);
let picks = new Selections(),
  checking = false,
  auditBatch = [];
const extras = () => belowCutoff(results || [], Number($('floor').value), files.length > 1, picks, ref.id);
const auditSize = () => (files.length > 1 ? 4 : 5);
const candidates = () =>
  (results || [])
    .filter((h) => h.score >= Number($('floor').value))
    .sort((a, b) =>
      sortByTime
        ? files.indexOf(sourceOf(a.id)) - files.indexOf(sourceOf(b.id)) || a.start - b.start
        : a.num - b.num,
    );
const selected = () => picks.items.map((p) => p.range);
const visible = () => (showPicks ? selected() : checking ? auditBatch : candidates());
const compareRef = () => (showPicks && focus ? (picks.find(focus)?.reference ?? ref) : ref);
const dirty = (value = true) => rpc('edits', { value }).catch(error);
const numberedName = (f) =>
  files.some((other) => other !== f && other.name === f.name)
    ? '#' + pad(files.indexOf(f) + 1) + ' · ' + f.name
    : f.name;
const span = () => src.duration / zoom;
const pos = (sec) => ((sec - origin) / span()) * 100;
function toast(text, folder = false) {
  const el = $('toast');
  el.hidden = false;
  el.firstElementChild.textContent = text;
  $('reveal').hidden = !folder;
  clearTimeout(informTimer);
  informTimer = setTimeout(() => (el.hidden = true), folder ? 7500 : 4000);
}
function error(err) {
  toast(String(err.message || err).replace(/^Error: /, ''));
}
const closeMenus = () => {
  $('library').hidden = $('exports').hidden = $('projects').hidden = true;
  $('workspace').setAttribute('aria-expanded', 'false');
};
function toggleMenu(id) {
  const open = $(id).hidden;
  closeMenus();
  $(id).hidden = !open;
  if (id === 'projects') $('workspace').setAttribute('aria-expanded', String(open));
}
$('reveal').onclick = () => {
  rpc('show');
  $('toast').hidden = true;
};
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('.popHost')) closeMenus();
});
$('file').onclick = () => toggleMenu('library');
$('save').onclick = () => toggleMenu('exports');
$('workspace').onclick = () => toggleMenu('projects');
for (const id of ['append', 'saveProject', 'saveProjectAs', 'openProject']) $(id).onclick = () => receive(id);
document.querySelector('header').onmousedown = (e) => {
  if (!e.target.closest('button,.popover')) rpc('drag');
};
function receive(event, data) {
  if (event === 'progress') {
    $('doing').textContent = data.title;
    $('percent').textContent = Math.floor(data.amount * 100) + '%';
    $('wait').querySelector('progress').value = data.amount;
    return;
  }
  if (event === 'error') {
    toast(data);
    return;
  }
  if ($('trim').open) {
    if (event === 'prepareVideos' || event === 'prepareProject') $('trim').close();
    else return;
  }
  if (event === 'project' || event === 'files') {
    pending = false;
    $('wait').close();
    if (data.items && event === 'files') load(data);
    else if (data.items) {
      restoreProject(data);
      toast(tr('已打开工作区 · ', 'Opened workspace · ') + data.name);
    } else if (data.problem) error(data.problem);
    return;
  }
  if (pending) return;
  closeMenus();
  if (event !== 'help') $('guide').close();
  if (event !== 'settings') $('preferences').close();
  if (event === 'settings' && !$('preferences').open) $('settings').click();
  if (event === 'prepareProject' || event === 'prepareVideos') {
    pause();
    pending = true;
    $('cancel').disabled = false;
    const title = event === 'prepareProject'
      ? tr('打开工作区', 'Opening workspace') : tr('准备视频', 'Opening videos');
    receive('progress', { amount: 0, title });
    if (!$('wait').open) $('wait').showModal();
  }
  if (['demo', 'colorDemo', 'open', 'append'].includes(event)) openBatch(event);
  if (['saveProject', 'saveProjectAs', 'openProject'].includes(event)) projectAction(event);
  if (event === 'help' && !$('guide').open) $('help').click();
  if (event === 'export') $('save').click();
}
window.receive = receive;
$('help').onclick = () => {
  pause();
  $('guide').showModal();
};
$('close').onclick = () => $('guide').close();
$('guide').onclick = (e) => {
  const r = $('guide').getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
    $('guide').close();
};
$('open').onclick = () => openBatch('open');
async function openBatch(op) {
  if (pending) return;
  pause();
  closeMenus();
  try {
    const batch = await run(op, {}, tr('准备视频', 'Opening videos'));
    if (batch) op === 'append' && src ? appendBatch(batch) : await load(batch);
  } catch (e) {
    error(e);
  }
}
function appendBatch(data) {
  const added = data.items.slice(files.length);
  files.push(...added);
  if (checking) clearPreview();
  checking = false;
  dirty();
  step = data.step;
  incomplete = results !== null;
  renderLibrary();
  render();
  toast(
    tr(
      '已追加 ' + added.length + ' 个视频。查找相似动作即可搜索全部素材。',
      added.length + ' added. Find matches again to include the new videos.',
    ),
  );
}
function projectState() {
  const mark = (h) => ({ ...markOf(h), skipped: !!h.skipped });
  return {
    ref: mark(ref),
    results: results?.map(mark) ?? null,
    ...(otherOrder ? { otherOrder, colorFirst } : {}),
    floor: Number($('floor').value),
    sortByTime,
    showPicks,
    picks: picks.items,
    active: src.id,
    time: latest,
    zoom,
    origin,
    speed,
    loop: repeat,
    pairing,
    phaseSync: phases.auto,
    focus: focus ? (showPicks ? selected() : results).indexOf(focus) : null,
    incomplete,
    lowMotion,
  };
}
async function projectAction(op) {
  if (pending || !src) return;
  pause();
  const save = op !== 'openProject';
  const data = await run(
    op,
    save ? { state: projectState() } : {},
    save ? tr('保存工作区', 'Saving workspace') : tr('打开工作区', 'Opening workspace'),
  );
  if (!data) return;
  if (!save) restoreProject(data);
  else dirty(false);
  toast(
    (save ? tr('已保存工作区 · ', 'Saved workspace · ') : tr('已打开工作区 · ', 'Opened workspace · ')) +
      data.name,
  );
}
function restoreProject(data) {
  pause();
  closeMenus();
  thumbCache = new WeakMap();
  drag = null;
  files = data.items;
  step = data.step;
  const s = data.state;
  ref = s.ref;
  results = s.results ?? null;
  otherOrder = s.otherOrder ?? null;
  colorFirst = s.colorFirst ?? false;
  checking = false;
  picks = new Selections(s.picks);
  showPicks = s.showPicks;
  sortByTime = s.sortByTime;
  results?.forEach((h, i) => (h.num = i + 1));
  numberPicks();
  lowMotion = s.lowMotion;
  incomplete = s.incomplete;
  $('floor').value = s.floor;
  focus = (showPicks ? selected() : results)?.[s.focus] ?? null;
  if (focus && !showPicks && focus.score < s.floor && !incomplete) {
    checking = true;
    auditBatch = [focus, ...extras().filter((h) => h !== focus)].slice(0, auditSize());
  }
  if (focus && !visible().includes(focus)) focus = null;
  repeat = s.loop;
  speed = s.speed;
  $('speed').textContent = speed + '×';
  twin.removeAttribute('src');
  twin.load();
  setVideo(sourceOf(s.active), s.time, true);
  zoom = clamp(s.zoom, 1, maxZoom());
  origin = clamp(s.origin, 0, src.duration - span());
  phases.auto = s.phaseSync ?? true;
  setPair(s.pairing);
  paintTrack();
  seek(s.time);
  render();
  $('results').scrollTop = 0;
  document.querySelector('#results .item.active')?.scrollIntoView({ block: 'nearest' });
}
function load(data) {
  files = data.items;
  step = data.step;
  results = otherOrder = null;
  colorFirst = false;
  picks = new Selections();
  showPicks = false;
  checking = false;
  focus = null;
  repeat = false;
  phases.auto = true;
  incomplete = lowMotion = false;
  sortByTime = false;
  $('floor').value = 55;
  $('toast').hidden = true;
  twin.removeAttribute('src');
  twin.load();
  thumbCache = new WeakMap();
  speed = 1;
  $('speed').textContent = '1×';
  const f = files[0];
  ref = {
    id: f.id,
    start: 0,
    end: Math.min(f.duration, Math.max(4, step * 6)),
    score: 100,
  };
  setVideo(f, 0, true);
  render();
  if (f.demo || f.colorExample) return search(true, true);
  else if (step > 0.168)
    toast(
      tr(
        '长视频已自适应采样，每 ' + step.toFixed(2) + ' 秒取一帧',
        'Long video. Sampling every ' + step.toFixed(2) + ' seconds.',
      ),
    );
}
function renderLibrary() {
  $('filename').textContent = numberedName(src);
  const menu = $('library');
  menu.innerHTML = `<small>${tr('当前批次 · ' + files.length + ' 个视频', 'Videos · ' + files.length)}</small>`;
  files.forEach((f, i) => {
    const btn = document.createElement('button');
    btn.innerHTML =
      icon(f === src ? 'check' : 'movie') +
      `<span>${safe(numberedName(f))}<small>${f.width} × ${f.height}　·　${time(f.duration, 0)}</small></span>`;
    btn.classList.toggle('on', f === src);
    btn.onclick = () => {
      closeMenus();
      focus = null;
      setVideo(f, f.id === ref.id ? ref.start : 0);
      render();
    };
    menu.append(btn);
  });
  if (!files.some((f) => f.demo)) {
    const demo = document.createElement('button');
    demo.innerHTML = icon('play') + tr('打开机械臂示例', 'Open robot example');
    demo.onclick = () => openBatch('demo');
    menu.append(demo);
  }
  if (!files.some((f) => f.colorExample)) {
    const colors = document.createElement('button');
    colors.innerHTML = icon('play') + tr('打开同色物体示例', 'Open color example');
    colors.onclick = () => openBatch('colorDemo');
    menu.append(colors);
  }
}
let observer = new IntersectionObserver(
  (entries) => {
    const tasks = new Map();
    for (const e of entries) {
      if (!e.isIntersecting || !e.target.isConnected) continue;
      const im = e.target,
        h = im.hit;
      observer.unobserve(im);
      if (thumbCache.has(h)) {
        im.src = thumbCache.get(h);
        continue;
      }
      if (!tasks.has(h.id)) tasks.set(h.id, []);
      tasks.get(h.id).push(im);
    }
    for (const [id, images] of tasks) {
      const times = images.map(({ hit }) => (hit.start + hit.end) / 2);
      rpc('photos', { id, times })
        .then((list) =>
          images.forEach((im, i) => {
            if (list[i]) {
              im.src = list[i];
              thumbCache.set(im.hit, list[i]);
            }
          }),
        )
        .catch(() => {});
    }
  },
  { root: $('results'), rootMargin: '100px' },
);
async function run(op, args, caption) {
  if (pending) return;
  pause();
  pending = true;
  closeMenus();
  $('toast').hidden = true;
  receive('progress', { amount: 0, title: caption });
  $('cancel').disabled = false;
  const timer = setTimeout(() => {
    if (!$('wait').open) $('wait').showModal();
  }, 270);
  try {
    return await rpc(op, args);
  } catch (e) {
    error(e);
  } finally {
    clearTimeout(timer);
    $('wait').close();
    pending = false;
  }
}
$('wait').oncancel = (e) => {
  e.preventDefault();
  $('cancel').click();
};
$('cancel').onclick = () => {
  rpc('cancel');
  $('cancel').disabled = true;
};
// Keep the existing hit objects. The current preview and undo history refer to them.
function swapRanking() {
  const reverse = [];
  results = otherOrder.map(({ index, score }, order) => {
    const hit = results[index];
    reverse[index] = { index: order, score: hit.score };
    hit.score = score;
    hit.num = order + 1;
    return hit;
  });
  otherOrder = reverse;
  colorFirst = !colorFirst;
}
async function search(automatic = false, opening = false) {
  if (!ref || pending || (!automatic && $('search').disabled)) return;
  const result = await run('search', automatic ? { ref, discoverIn: src.id } : { ref },
    automatic ? tr('发现重复动作', 'Finding repeated movements') : tr('分析视频', 'Analyzing videos'));
  if (!result) return;
  const keepColor = colorFirst && sameRange(ref, result.example);
  focus = null;
  setPair(false);
  if (automatic) {
    ref = result.example;
    setVideo(sourceOf(ref.id), ref.start + 0.4 * (ref.end - ref.start));
    if (pos(ref.start) < 0 || pos(ref.end) > 100) {
      zoom = 1;
      origin = 0;
      paintTrack();
    }
    if (!opening) dirty();
  }
  const previous = results ?? [];
  showPicks = false;
  checking = false;
  results = result.hits;
  otherOrder = result.otherOrder ?? null;
  colorFirst = false;
  if (keepColor && otherOrder) swapRanking();
  results.forEach((h, i) => {
    h.skipped = previous.some((p) => p.skipped && sameRange(p, h));
    h.num = i + 1;
  });
  incomplete = false;
  lowMotion = result.static;
  thumbCache = new WeakMap();
  render();
  $('results').scrollTop = 0;
  if (result.sceneIncomplete)
    toast(tr('部分视频未能完成跨场景匹配，已显示可用结果。', 'Some scene comparisons failed. Available results are shown.'));
  else if (result.cacheFailures)
    toast(tr('部分索引未写入磁盘，搜索已完成。', 'Some indexes could not be saved. Search completed.'));
  else if (opening && src.colorExample)
    toast(otherOrder
      ? tr('试试右侧的「同色物体优先」', 'Try Prefer matching colors in the sidebar.')
      : tr('请在偏好设置中开启「跨场景匹配」，再点「自动发现」。', 'Enable Match across scenes in Settings, then try Auto-find.'));
  else if (automatic && !opening)
    toast(tr('已选取参考动作 · ', 'Auto-selected reference · ') + time(ref.start) + ' – ' + time(ref.end));
  else if (result.cacheHits)
    toast(
      tr(
        '已复用 ' + result.cacheHits + ' 个本机索引。',
        'Reused local indexes for ' + result.cacheHits + ' videos.',
      ),
    );
}
$('search').onclick = () => search();
$('discover').onclick = () => search(true);
async function save(clips) {
  const rows = picks.items;
  if (!rows.length) return;
  const output = await run('export', { rows, clips }, tr('等待选择文件夹', 'Choose a folder'));
  if (output)
    toast(
      tr(
        '已导出 ' + rows.length + ' 个片段的' + (clips ? '视频、对照页和' : '') + '时间表',
        clips
          ? 'Exported ' + rows.length + ' clips, CSV and index.html.'
          : 'Exported CSV for ' + rows.length + ' clips.',
      ),
      true,
    );
}
$('videos').onclick = () => save(true);
$('csv').onclick = () => save(false);
document.addEventListener('keydown', (e) => {
  if (pending || document.querySelector('dialog[open]') || !src) return;
  if (e.metaKey && e.key === 'Enter') {
    e.preventDefault();
    search();
    return;
  }
  if (e.metaKey && e.key.toLowerCase() === 'z' && !e.shiftKey) {
    e.preventDefault();
    if (!e.repeat) undoPick();
    return;
  }
  if (e.metaKey || e.altKey || e.ctrlKey) return;
  if (e.key === 'Escape') {
    if (!$('exports').hidden || !$('library').hidden || !$('projects').hidden) closeMenus();
    else if (pairing) togglePair();
    else if (focus) unfocus();
    return;
  }
  if (e.target.tagName === 'INPUT' && (e.key.startsWith('Arrow') || e.key === ' ')) return;
  const key = e.key.toLowerCase();
  if (e.repeat && ['k', 'x', 'u'].includes(key)) return;
  if (key === 'u') {
    e.preventDefault();
    undoPick();
    return;
  }
  if ((key === 'k' || key === 'x') && !showPicks) {
    e.preventDefault();
    const row = e.target.closest?.('.item');
    decide(key === 'k', row ? visible().find((h) => h.num === Number(row.dataset.num)) : focus);
    return;
  }
  if (e.key === ' ' && e.target.closest?.('button') && e.target.matches(':focus-visible')) return;
  const target = {
    ' ': 'play',
    arrowleft: 'prev',
    arrowright: 'next',
    i: 'markIn',
    o: 'markOut',
    r: 'ref',
    m: 'mute',
    l: 'loop',
    c: 'pair',
    '?': 'help',
  }[e.key.toLowerCase()];
  if (target) {
    e.preventDefault();
    $(target).click();
  }
});
async function localize(language) {
  const result = await rpc('language', language ? { language } : {});
  locale = result.language;
  applyLanguage(locale);
  if (pairing) phases.labels();
  $('language').value = locale;
  $('toast').hidden = true;
  if (src) {
    for (const f of files) if (f.demo) f.name = tr('SO-101 · 机械臂抓取', 'SO-101 · Robot pick and place');
    $('filename').textContent = numberedName(src);
    renderLibrary();
    paintTrack();
    render();
  }
}
function preferenceStatus(text = '') {
  $('settingMessage').hidden = !text;
  $('settingMessage').textContent = text;
}
async function syncPreferences(change = {}) {
  $('sceneEnabled').disabled = $('cacheEnabled').disabled = $('clearCache').disabled = true;
  preferenceStatus();
  try {
    const state = await rpc('preferences', change);
    $('cacheEnabled').checked = state.enabled;
    $('sceneSettings').hidden = !state.actionModel;
    $('sceneEnabled').checked = state.scenes;
    if ('scenes' in change) preferenceStatus(tr('下次查找时生效。', 'Applies to the next search.'));
    $('clearCache').disabled = state.size === 0;
    $('cacheNote').hidden = state.enabled || !state.size;
    const size = state.size === 0 ? '0 B' : (state.size / 1048576).toFixed(1) + ' MiB';
    $('storage').textContent = size + ' / ' + state.limit / 1073741824 + ' GiB';
    if (change.clear) preferenceStatus(tr('已清空磁盘上的索引。', 'Cleared indexes from disk.'));
  } catch (e) {
    if ('scenes' in change) $('sceneEnabled').checked = !change.scenes;
    if ('enabled' in change) $('cacheEnabled').checked = !change.enabled;
    preferenceStatus(String(e.message || e));
  } finally {
    $('sceneEnabled').disabled = $('cacheEnabled').disabled = false;
  }
}
$('settings').onclick = () => {
  if (pending) return;
  pause();
  closeMenus();
  $('guide').close();
  $('preferences').showModal();
  syncPreferences();
};
$('done').onclick = () => $('preferences').close();
$('language').onchange = async (e) => {
  $('language').disabled = true;
  try {
    await localize(e.target.value);
    preferenceStatus();
  } catch (e) {
    $('language').value = locale;
    preferenceStatus(String(e.message || e));
  } finally {
    $('language').disabled = false;
  }
};
$('sceneEnabled').onchange = (e) => syncPreferences({ scenes: e.target.checked });
$('cacheEnabled').onchange = (e) => syncPreferences({ enabled: e.target.checked });
$('clearCache').onclick = () => syncPreferences({ clear: true });
document.querySelectorAll('[data-link]').forEach(
  (button) =>
    (button.onclick = () => {
      rpc('external', { link: button.dataset.link }).catch((e) => {
        if ($('preferences').open) preferenceStatus(String(e.message || e));
        else {
          $('guide').close();
          error(e);
        }
      });
    }),
);
