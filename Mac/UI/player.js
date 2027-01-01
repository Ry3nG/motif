'use strict';
// Transport, synchronized preview and paused stills.
function setVideo(f, t, force = false) {
  pause();
  setPair(false);
  if (src !== f || force) {
    src = f;
    zoom = 1;
    origin = 0;
    $('filename').textContent = numberedName(f);
    $('demo').hidden = !f.demo && !f.colorExample;
    mediaReady = false;
    queuedPlay = false;
    v.src = f.src;
    v.muted = true;
    v.load();
    $('duration').textContent = time(f.duration);
    renderLibrary();
    paintTrack();
  }
  seek(t);
  updateControls();
}
// Freeze at the requested timestamp, including when the WebKit
// compositor suspends an occluded or paused video layer.
let stillID = 0,
  stillTimer;
function updateStills() {
  const id = ++stillID;
  clearTimeout(stillTimer);
  $('still').hidden = $('stillTwin').hidden = true;
  if (!src || !v.paused || queuedPlay || drag) return;
  const moment = latest,
    source = src;
  async function show(el, f, t) {
    try {
      const [img] = await rpc('photos', { id: f.id, times: [t], exact: true });
      if (img && id === stillID && v.paused && source === src) {
        el.src = img;
        el.hidden = false;
      }
    } catch {}
  }
  stillTimer = setTimeout(() => {
    show($('still'), source, moment);
    if (pairing && focus) {
      const fraction = phases.at((moment - focus.start) / (focus.end - focus.start));
      const anchor = compareRef();
      const other = sourceOf(anchor.id);
      show(
        $('stillTwin'),
        other,
        Math.min(lastTime(anchor, other), anchor.start + fraction * (anchor.end - anchor.start)),
      );
    }
  }, 85);
}
function seek(t) {
  if (!src) return;
  t = clamp(t, 0, src.duration);
  latest = t;
  if (mediaReady) v.currentTime = t;
  if (pos(t) < 0 || pos(t) > 100) {
    origin = clamp(t - span() * 0.35, 0, src.duration - span());
    paintTrack();
  }
  if (pairing) syncTwin(true);
  updateHead(t);
  updateStills();
}
function pause() {
  queuedPlay = false;
  v.pause();
  twin.pause();
  cancelAnimationFrame(frameID);
  if (mediaReady && !v.seeking) latest = v.currentTime;
  updateStills();
}
// The end time is exclusive. A paused preview must not display the following action.
const lastTime = (range, file) => Math.max(range.start, range.end - Math.min(0.002, 0.25 / file.fps));
function activeRange() {
  return focus || (src.id === ref.id ? ref : { id: src.id, start: 0, end: src.duration });
}
function play() {
  if (!src) return;
  if (!mediaReady) {
    queuedPlay = true;
    updateStills();
    return;
  }
  const r = activeRange();
  if ((repeat || pairing || focus) && (v.currentTime < r.start - 0.02 || v.currentTime >= r.end - 0.02))
    seek(r.start);
  if (v.ended) seek(focus || repeat ? r.start : 0);
  v.playbackRate = speed;
  v.play().catch((e) => {
    if (e.name !== 'AbortError')
      error(tr('此格式暂时无法播放，请试用 H.264 MP4。', 'Cannot play this format. Try H.264 MP4.'));
  });
  if (pairing) {
    syncTwin(true);
    twin.play().catch(() => {});
  }
}
const phases = new PhaseTrack($('alignment'), (fraction) => {
  if (!pairing || !focus) return;
  pause();
  seek(Math.min(lastTime(focus, src), focus.start + fraction * (focus.end - focus.start)));
}, () => {
  syncTwin(true);
  updateStills();
  dirty();
});
function syncTwin(force) {
  if (!pairing || !focus) return;
  const fraction = ((mediaReady ? v.currentTime : latest) - focus.start) / (focus.end - focus.start);
  phases.sync(twin, fraction, compareRef(), focus, speed, force);
}
function setPair(value) {
  pairing = Boolean(value && focus);
  $('leftPane').hidden = $('exitPair').hidden = $('alignment').hidden = !pairing;
  $('stage').classList.toggle('paired', pairing);
  if (pairing) {
    const anchor = compareRef();
    phases.bind(focus.phase, anchor.end - anchor.start);
    const url = sourceOf(compareRef().id).src;
    if (twin.getAttribute('src') !== url) {
      twin.src = url;
      twin.onloadeddata = () => {
        syncTwin(true);
        if (pairing && !v.paused) twin.play().catch(() => {});
      };
    }
    syncTwin(true);
    if (!v.paused) twin.play().catch(() => {});
  } else twin.pause();
  updateStills();
}
function togglePair() {
  if (!focus) {
    const h = visible()[0];
    if (h) preview(h, true);
    else toast(tr('请先查找并选择一个相似片段', 'Find and select a match first.'));
    return;
  }
  setPair(!pairing);
  updateControls();
}
function updateHead(t) {
  $('now').textContent = time(t);
  $('head').style.left = 'calc(' + pos(t) + '% - 1px)';
  $('head').hidden = pos(t) < -0.1 || pos(t) > 100.1;
}
function tick() {
  if (!src || !mediaReady) return;
  const r = activeRange();
  let t = v.currentTime;
  if ((focus || repeat || pairing) && t >= r.end - 0.01) {
    if (repeat) {
      seek(r.start);
      t = r.start;
    } else {
      pause();
      seek(lastTime(r, src));
      return;
    }
  }
  if (pos(t) > 100) {
    origin = clamp(t - span() * 0.05, 0, src.duration - span());
    paintTrack();
  }
  updateHead(t);
  syncTwin(false);
  latest = t;
  if (!v.paused) {
    cancelAnimationFrame(frameID);
    frameID = requestAnimationFrame(tick);
  }
}
function updateControls() {
  $('play').innerHTML = icon(v.paused ? 'play' : 'pause');
  $('play').firstChild.classList.toggle('start', v.paused);
  $('mute').innerHTML = icon(v.muted ? 'mute' : 'sound');
  $('loop').classList.toggle('on', repeat);
  $('pair').classList.toggle('on', pairing);
  $('pair').disabled = !focus && !visible().length;
  if (!src) return;
  const badge = $('badge');
  badge.textContent = focus
    ? (showPicks ? tr('已选 ', 'Kept ') : tr('匹配片段 ', 'Match ')) + pad(focus.num)
    : src.id === ref.id &&
        (mediaReady ? v.currentTime : latest) >= ref.start - 0.04 &&
        (mediaReady ? v.currentTime : latest) <= ref.end + 0.04
      ? tr('参考动作', 'Reference')
      : '';
  badge.classList.toggle('hit', !!focus);
}
v.onseeked = () => {
  if (v.paused && mediaReady && !drag) {
    updateHead(v.currentTime);
    updateControls();
  }
};
v.onplaying = () => {
  if (pairing && twin.paused) {
    syncTwin(true);
    twin.play().catch(() => {});
  }
};
v.onplay = () => {
  updateStills();
  updateControls();
  cancelAnimationFrame(frameID);
  frameID = requestAnimationFrame(tick);
};
v.onpause = () => {
  if (v.paused) {
    twin.pause();
    updateStills();
  }
  updateControls();
};
v.onended = () => {
  if (repeat) {
    seek(activeRange().start);
    play();
  }
};
v.onloadeddata = () => {
  const target = src;
  // WebKit can reset seeks issued during the metadata callback.
  setTimeout(() => {
    if (src !== target || v.readyState < 1) return;
    mediaReady = true;
    v.playbackRate = speed;
    seek(latest);
    updateControls();
    if (queuedPlay) {
      queuedPlay = false;
      play();
    }
  }, 45);
};
v.ontimeupdate = () => {
  if (!src || drag || !mediaReady || v.seeking) return;
  if (!v.paused && Math.abs(latest - v.currentTime) > 0.07) tick();
  if (v.paused) {
    latest = v.currentTime;
    updateHead(latest);
  }
  updateControls();
};
v.onerror = () => {
  if (src && v.error?.code !== 1)
    toast(
      tr(
        '播放器无法解码该视频，建议使用 H.264 格式的 MP4 或 MOV。',
        'Cannot decode this video. Try H.264 MP4 or MOV.',
      ),
    );
};
$('play').onclick = () => (v.paused ? play() : pause());
$('stage').onclick = (e) => {
  if (!e.target.closest('button')) $('play').click();
};
$('speed').onclick = () => {
  const rates = [0.25, 0.5, 0.75, 1, 1.5, 2];
  speed = rates[(rates.indexOf(speed) + 1) % rates.length];
  $('speed').textContent = speed + '×';
  v.playbackRate = speed;
  syncTwin(false);
};
$('mute').onclick = () => {
  v.muted = !v.muted;
  updateControls();
};
$('loop').onclick = () => {
  repeat = !repeat;
  if (repeat && src) {
    const r = activeRange();
    if (v.currentTime < r.start || v.currentTime >= r.end) seek(r.start);
  }
  updateControls();
};
$('pair').onclick = $('exitPair').onclick = togglePair;
$('prev').onclick = () => moveFrame(-1);
$('next').onclick = () => moveFrame(1);
function moveFrame(by) {
  if (!src) return;
  pause();
  const t = v.currentTime + by / src.fps;
  seek(focus ? clamp(t, focus.start, lastTime(focus, src)) : t);
  updateControls();
}
$('ref').onclick = () => {
  focus = null;
  setVideo(sourceOf(ref.id), ref.start);
  render();
};
function unfocus() {
  if (focus) {
    focus = null;
    setPair(false);
    render();
  }
}
function preview(h, pair = false, autoplay = true) {
  focus = h;
  setVideo(sourceOf(h.id), h.start);
  setPair(pair);
  render();
  const row = $('results').querySelector('.item.active');
  row?.scrollIntoView({ block: 'nearest' });
  row?.focus({ preventScroll: true });
  if (autoplay) play();
}
