'use strict';
// Reference editing and time-to-screen mapping.
function updateRange() {
  if (!src) return;
  const clip = focus || ref;
  const region = $('region'),
    a = pos(clip.start),
    b = pos(clip.end);
  region.hidden = src.id !== clip.id || b < 0 || a > 100;
  region.closest('.editor').classList.toggle('inspecting', !!focus);
  region.style.left = a + '%';
  region.style.width = b - a + '%';
  $('markIn').querySelector('span').textContent = time(clip.start);
  $('markOut').querySelector('span').textContent = time(clip.end);
  $('length').textContent = (clip.end - clip.start).toFixed(2) + ' s';
  $('markIn').title = focus
    ? tr('查看片段开头 I', 'Go to clip start I')
    : tr('用播放头位置设置起点', 'Set start at playhead');
  $('markOut').title = focus
    ? tr('查看片段结尾 O', 'Go to clip end O')
    : tr('用播放头位置设置终点', 'Set end at playhead');
  $('ref').title = tr('参考动作 · ', 'Reference · ') + sourceOf(ref.id).name + ' · R';
  $('search').disabled = ref.end - ref.start + 0.001 < step * 3;
  $('tip').textContent = $('search').disabled
    ? tr(
        '请选择至少 ' + (3 * step).toFixed(2) + ' 秒的参考动作',
        'Select at least ' + (3 * step).toFixed(2) + ' seconds.',
      )
    : src.id !== ref.id
      ? tr('参考来自「' + sourceOf(ref.id).name + '」', 'Reference from ' + sourceOf(ref.id).name)
      : zoom > 1
        ? tr('左右滚动平移时间轴，点击倍数显示全片', 'Scroll sideways to pan. Click the zoom level to reset.')
        : tr(
            '拖动时间轴框选动作，或按 I / O 标记起止点',
            'Drag to select an action, or press I and O to mark its range.',
          );
  if (focus) {
    const label = showPicks ? tr('已选 ', 'Kept ') : tr('匹配 ', 'Match ');
    $('tip').textContent =
      label + pad(clip.num) + tr(' · I / O 查看首尾 · R 返回参考', ' · I / O jump to edges · R to reference');
  }
  paintMarks();
}
function paintMarks() {
  const layer = $('marks');
  layer.replaceChildren();
  for (const h of [ref, ...visible()]) {
    if (h.id !== src.id || pos(h.end) <= 0 || pos(h.start) >= 100) continue;
    const b = document.createElement('button'),
      x = clamp(pos(h.start), 0, 100),
      w = clamp(pos(h.end), 0, 100) - x;
    b.style.left = x + '%';
    b.style.width = w + '%';
    const title = h === ref ? tr('参考', 'Ref') : pad(h.num);
    b.textContent = (track.clientWidth * w) / 100 > 32 ? title : '';
    b.title = title + ' · ' + time(h.start) + ' – ' + time(h.end);
    b.className = h === ref ? 'original' : h === focus ? 'focus' : '';
    b.onclick = () => (h === ref ? $('ref').click() : preview(h, pairing));
    layer.append(b);
  }
}
function paintTrack() {
  if (!src) return;
  const n = Math.min(45, Math.max(6, Math.ceil(track.clientWidth / 87)));
  const id = ++request,
    times = Array.from({ length: n }, (_, i) => origin + ((i + 0.5) * span()) / n);
  const gap = span() / (track.clientWidth / 83);
  const inc =
    [
      0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 3, 5, 10, 15, 20, 30, 60, 120, 180, 300, 600, 1200, 1800, 3600, 7200,
    ].find((t) => t >= gap) || 10800;
  let ticks = '';
  for (let p = Math.ceil(origin / inc) * inc; p <= origin + span(); p += inc) {
    if (pos(p) > 94) continue;
    ticks += `<b style="left:${pos(p)}%">${time(p, inc < 1 ? 1 : 0)}</b>`;
  }
  $('ticks').innerHTML = ticks;
  $('zoom').textContent = zoom + '×';
  $('less').disabled = zoom <= 1;
  $('more').disabled = zoom * 2 > maxZoom();
  updateRange();
  updateHead(latest);
  clearTimeout(watcher);
  watcher = setTimeout(async () => {
    try {
      const paths = await rpc('photos', { id: src.id, times });
      if (id === request)
        $('strip').innerHTML = paths
          .map((url) => (url ? `<img src="${url}" alt="">` : '<img alt="">'))
          .join('');
    } catch (e) {
      if (id === request) error(e);
    }
  }, 80);
}
const maxZoom = () => Math.max(1, src.duration / 2);
function scale(mult, anchor = latest) {
  const ratio = clamp(pos(anchor) / 100, 0, 1),
    z = zoom * mult;
  if (z < 1 || z > maxZoom()) return;
  zoom = z;
  origin = clamp(anchor - ratio * span(), 0, src.duration - span());
  paintTrack();
}
$('less').onclick = () => scale(0.5);
$('more').onclick = () => scale(2);
$('zoom').onclick = () => {
  zoom = 1;
  origin = 0;
  paintTrack();
};
const at = (e) =>
  origin + clamp((e.clientX - track.getBoundingClientRect().left) / track.clientWidth, 0, 1) * span();
let wheelTime = 0;
track.onwheel = (e) => {
  e.preventDefault();
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    origin = clamp(origin + (span() * e.deltaX) / track.clientWidth, 0, src.duration - span());
    paintTrack();
  } else if (performance.now() - wheelTime > 150 && Math.abs(e.deltaY) > 1) {
    scale(e.deltaY < 0 ? 2 : 0.5, at(e));
    wheelTime = performance.now();
  }
};
function setRef(a, b) {
  const len = minimum();
  a = clamp(a, 0, src.duration - len);
  b = clamp(b, a + len, src.duration);
  const next = { id: src.id, start: a, end: b, score: 100 };
  if (sameRange(ref, next)) return;
  ref = next;
  if (!drag) dirty();
  if (results !== null || focus) {
    focus = null;
    results = otherOrder = null;
    colorFirst = false;
    checking = false;
    lowMotion = incomplete = false;
    setPair(false);
    render();
  }
  updateRange();
}
function marker(start) {
  pause();
  if (focus) {
    seek(start ? focus.start : lastTime(focus, src));
    return;
  }
  const t = mediaReady ? v.currentTime : latest,
    match = src.id === ref.id,
    len = minimum();
  if (start) {
    let end = match && ref.end >= t + len ? ref.end : Math.min(t + Math.max(len, 4), src.duration);
    setRef(t, end);
  } else {
    let begin = match && ref.start <= t - len ? ref.start : Math.max(t - Math.max(len, 4), 0);
    setRef(begin, Math.max(len, t));
  }
  seek(start ? ref.start : ref.end);
  updateControls();
}
$('markIn').onclick = () => marker(true);
$('markOut').onclick = () => marker(false);
track.onpointerdown = (e) => {
  if (e.button !== 0 || e.target.closest('button') || !src) return;
  e.preventDefault();
  track.setPointerCapture(e.pointerId);
  pause();
  const inClip = focus && at(e) >= focus.start && at(e) < focus.end;
  if (!inClip) unfocus();
  repeat = false;
  drag = { type: inClip ? 'scrub' : e.target.id, x: e.clientX, t: at(e), ref, changed: false };
  if (!['region', 'in', 'out'].includes(drag.type)) seek(at(e));
  updateControls();
};
track.onpointermove = (e) => {
  if (!src) return;
  const t = at(e);
  const hover = $('hover');
  hover.hidden = false;
  hover.textContent = time(t);
  hover.style.left =
    clamp((pos(t) / 100) * track.clientWidth - 32, 0, track.clientWidth - hover.clientWidth) + 'px';
  if (!drag) return;
  if (!drag.changed && Math.abs(e.clientX - drag.x) < 3) return;
  drag.changed = true;
  const { type, ref: r } = drag,
    len = minimum();
  if (type === 'scrub' && focus) {
    seek(clamp(t, focus.start, lastTime(focus, src)));
  } else if (type === 'in') {
    setRef(Math.min(t, r.end - len), r.end);
    seek(ref.start);
  } else if (type === 'out') {
    setRef(r.start, Math.max(t, r.start + len));
    seek(ref.end);
  } else if (type === 'region') {
    const offset = clamp(t - drag.t, -r.start, src.duration - r.end);
    setRef(r.start + offset, r.end + offset);
    seek(ref.start);
  } else if (type === 'ticks' || type === 'marks' || e.altKey) {
    seek(t);
  } else {
    if (t < drag.t) setRef(Math.min(t, drag.t - len), Math.max(len, drag.t));
    else setRef(drag.t, t);
    seek(t);
  }
};
track.onpointerup = (e) => {
  if (!drag) return;
  if (!drag.changed) seek(at(e));
  else if (!sameRange(ref, drag.ref)) dirty();
  drag = null;
  $('hover').hidden = true;
  updateControls();
  updateStills();
};
track.onpointercancel = () => {
  drag = null;
  $('hover').hidden = true;
};
track.onpointerleave = () => {
  if (!drag) $('hover').hidden = true;
};
new ResizeObserver(() => {
  if (src) paintTrack();
}).observe(track);
