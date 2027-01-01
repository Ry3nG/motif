'use strict';

function numberPicks() {
  picks.items.forEach((p, i) => (p.range.num = i + 1));
}
function tickBox(button, on, partial = false) {
  const box = button.querySelector('.box');
  box.classList.toggle('yes', on || partial);
  box.innerHTML = on ? svg('check') : partial ? svg('less') : '';
  button.setAttribute('aria-pressed', partial ? 'mixed' : String(on));
}
function panel(kept) {
  if (showPicks === kept && !checking) return;
  checking = false;
  pause();
  focus = null;
  setPair(false);
  showPicks = kept;
  $('results').scrollTop = 0;
  render();
}
function reviewContext(target = focus) {
  return { target, showPicks, pairing, ref, batch: checking ? auditBatch : null };
}
const undecided = (h) => !h.skipped && !picks.find(h);
function withinLimit(list) {
  if (picks.items.length + list.filter((h) => !picks.find(h)).length <= 2000) return true;
  toast(
    tr('已选清单上限 2,000 段，请先导出。', 'Export your selection before keeping more than 2,000 clips.'),
  );
  return false;
}
function changeSelection(list, keep, anchor = ref) {
  if (keep && !withinLimit(list)) return false;
  if (picks.change(list, keep, anchor, reviewContext())) {
    if (list.length > 1) clearPreview();
    afterChange();
  }
  return true;
}
function clearPreview() {
  pause();
  focus = null;
  setPair(false);
}
function afterChange() {
  numberPicks();
  dirty();
  if (focus && !visible().includes(focus)) clearPreview();
  render();
}
function undoPick() {
  picks.undo((context, flags) => {
    numberPicks();
    dirty();
    const current = context && sameRange(ref, context.ref);
    const match = (clips, h) => h && clips.find((v) => sameRange(h, v));
    if (current) {
      // A fresh search returns new objects for the same candidate ranges.
      for (const { hit, skipped } of flags) {
        const active = match(results || [], hit);
        if (active) active.skipped = skipped;
      }
    }
    const pool = context?.showPicks ? selected() : current ? results || [] : [];
    const target = match(pool, context?.target);
    if (target) {
      showPicks = context.showPicks;
      checking = !showPicks && !!context.batch && target.score < Number($('floor').value);
      if (checking) auditBatch = context.batch.map((h) => match(pool, h)).filter(Boolean);
      if (visible().includes(target)) {
        preview(target, context.pairing, false);
        return;
      }
    }
    if (focus && !visible().includes(focus)) clearPreview();
    render();
  });
}

// A review step is one transaction, whether it came from a key or a row.
function decide(keep, h = focus) {
  if (showPicks) return;
  const list = visible();
  if (!h) {
    const first = list.find(undecided);
    if (first) preview(first, pairing);
    return;
  }
  if (!list.includes(h) || (keep && !withinLimit([h]))) return;
  const pair = pairing;
  if (picks.decide(h, keep ? 'keep' : 'skip', ref, reviewContext(h))) {
    numberPicks();
    dirty();
  }
  const i = list.indexOf(h);
  let next = [...list.slice(i + 1), ...list.slice(0, i)].find(undecided);
  if (!next && checking) {
    const more = extras();
    if (more.length) {
      auditBatch = more.slice(0, auditSize());
      next = auditBatch[0];
    }
  }
  if (next) preview(next, pair);
  else {
    clearPreview();
    render();
    $('moreHits').focus({ preventScroll: true });
  }
}
function clearDecision(h) {
  if (!picks.decide(h, 'clear', ref, reviewContext(h))) return;
  if (showPicks) {
    afterChange();
    return;
  }
  numberPicks();
  dirty();
  preview(h, pairing, false);
}
function render() {
  if (!src) return;
  updateRange();
  updateControls();

  const list = visible(),
    container = $('results'),
    previous = container.scrollTop;
  const kept = picks.items.length;
  const found = candidates();
  $('matchesTab').firstChild.nodeValue = checking ? tr('查漏 ', 'Below cutoff ') : tr('候选 ', 'Candidates ');
  $('count').textContent = checking ? list.length : found.length;
  $('keptCount').textContent = kept;
  $('matchesTab').setAttribute('aria-pressed', String(!showPicks));
  $('picksTab').setAttribute('aria-pressed', String(showPicks));
  $('matchesTab').classList.toggle('current', !showPicks);
  $('picksTab').classList.toggle('current', showPicks);
  $('filter').hidden = $('sort').hidden = $('all').hidden = showPicks || checking;
  $('objectMode').hidden = showPicks || checking || !otherOrder;
  $('preferColor').checked = colorFirst;
  $('limit').textContent = $('floor').value;
  $('floor').style.setProperty('--pct', $('floor').value + '%');
  $('sort').querySelector('span').textContent = sortByTime ? tr('时间', 'Time') : tr('相关度', 'Relevance');
  const extra = showPicks ? [] : extras();
  const pendingCount = checking ? extra.length : list.filter(undecided).length;
  let summary = '';
  if (showPicks) {
    summary = tr(
      '按保留顺序排列。修剪只影响导出范围。',
      'In selection order. Trim edits the exported range.',
    );
  } else if (incomplete) {
    summary = tr('新增视频尚未检索。点击查找更新候选。', 'New files are unsearched. Find matches again.');
  } else if (lowMotion && !checking) {
    summary = tr('参考动作变化很小，请换一段更明显的动作。', 'Little motion detected. Try a clearer action.');
  } else if (list.length) {
    const review = checking && pendingCount ? tr('共计 · ', 'Total · ') : '';
    summary =
      review +
      (pendingCount
        ? tr('待看 ' + pendingCount, pendingCount + ' pending')
        : tr('已完成复核', 'Review complete'));
    if (pendingCount && (!focus || undecided(focus)))
      summary += tr('　·　K 保留　X 跳过', '   ·   K keep   /   X skip');
  }
  const queue = $('queueInfo');
  queue.hidden = !summary;
  queue.textContent = summary;
  const firstPending = list.find(undecided);
  if (!showPicks && firstPending && (!focus || !undecided(focus))) {
    const review = document.createElement('button');
    review.textContent = tr('开始复核 ▶', 'Review ▶');
    review.onclick = () => preview(firstPending, pairing);
    queue.append(review);
  }
  $('checkBelow').hidden = showPicks || incomplete || (!checking && !extra.length);
  $('moreHits').title =
    files.length > 1
      ? tr(
          '每个未达标视频取最高分，每批最多 4 条。未审片段保留在队列中。',
          'Best per unmatched file, up to 4 per batch. Unreviewed clips stay in the queue.',
        )
      : tr('检查门槛以下的片段', 'Review clips below the cutoff');
  $('moreHits').textContent = checking
    ? tr('← 返回达标候选', '← Back to candidates')
    : files.length > 1
      ? tr('查漏 · ' + extra.length + ' 个视频未达标  ↗', 'Check ' + extra.length + ' unmatched files  ↗')
      : tr('查漏 · 门槛下还有 ' + extra.length + ' 条  ↗', 'Check ' + extra.length + ' below cutoff  ↗');
  const nextBatch = $('nextBatch');
  const remaining = checking && files.length > 1 ? extra.filter((h) => !auditBatch.includes(h)) : [];
  nextBatch.hidden = !remaining.length;
  if (remaining.length) {
    nextBatch.textContent = tr('下一批', 'Next batch') + ' →';
    nextBatch.onclick = () => {
      const edge = results.indexOf(auditBatch.at(-1));
      const index = remaining.findIndex((h) => results.indexOf(h) > edge);
      const offset = Math.max(0, index);
      auditBatch = [...remaining.slice(offset), ...remaining.slice(0, offset)].slice(0, auditSize());
      container.scrollTop = 0;
      preview(auditBatch[0], pairing);
    };
  }
  $('moreHits').onclick = () => {
    pause();
    const pair = pairing;
    focus = null;
    setPair(false);
    checking = !checking;
    auditBatch = checking ? extra.slice(0, auditSize()) : [];
    container.scrollTop = 0;
    if (checking && visible().length) preview(visible()[0], pair);
    else render();
  };
  observer.disconnect();
  container.replaceChildren();
  if (!list.length) {
    const [title, desc] = showPicks
      ? [
          tr('还没有选中的片段', 'No clips kept'),
          tr(
            '在候选中打勾，或保留时间轴上框选的范围。',
            'Tick a candidate or use Keep range for a manual clip.',
          ),
        ]
      : results === null
        ? [
            tr('查找重复动作', 'Find a repeated action'),
            tr(
              '点「自动发现」，或在时间轴框选一次动作，按 ⌘ ↵ 查找。',
              'Choose Auto-find or drag across one action and press ⌘ Return.',
            ),
          ]
        : results.length
          ? [
              tr('门槛以上暂无候选', 'Nothing above the cutoff'),
              tr('降低门槛检查其他片段，或先换一段参考。', 'Lower the score or choose a different example.'),
            ]
          : [
              tr('未找到独立的候选', 'No separate candidates'),
              tr(
                '缩短参考动作、追加视频，或保留手动选区。',
                'Try a shorter action, add footage or keep a manual range.',
              ),
            ];
    container.innerHTML =
      '<div class="empty">' + icon('scan') + '<b>' + title + '</b><p>' + desc + '</p></div>';
  }
  for (const h of list) container.append(resultRow(h));
  if (!showPicks && results?.length >= 500) {
    const note = document.createElement('p');
    note.className = 'footnote';
    note.textContent = tr(
      '本批次最多显示 500 段。建议分批检索。',
      '500 candidate limit reached. Search smaller batches.',
    );
    container.append(note);
  }
  container.scrollTop = previous;
  const available = found.filter((h) => !h.skipped);
  const chosen = available.filter((h) => picks.find(h)).length;
  tickBox($('all'), !!chosen && chosen === available.length, !!chosen && chosen < available.length);
  const current = !showPicks && focus;
  tickBox($('include'), !!picks.find(current || ref));
  $('includeText').textContent = current ? tr('保留当前', 'Keep current') : tr('保留选区', 'Keep range');
  $('all').disabled = !available.length;
  $('undo').disabled = !picks.history.length;
  $('save').disabled = !kept;
  $('save').querySelector('span').textContent = tr('导出已选', 'Export kept') + ' (' + kept + ')';
}
function resultRow(h) {
  const pick = picks.find(h);
  const row = document.createElement('div');
  row.className = 'item' + (focus === h ? ' active' : '') + (pick ? ' picked' : h.skipped ? ' skipped' : '');
  row.dataset.num = h.num;
  row.tabIndex = 0;
  const title = tr('片段 ', 'Clip ') + pad(h.num);
  const name = numberedName(sourceOf(h.id));
  const decimals = h.end >= 3600 ? 0 : 2;
  row.title = name + '　' + time(h.start) + ' – ' + time(h.end);
  const label =
    showPicks && !pick.reference
      ? tr('手动选区', 'Manual range')
      : h.skipped && !pick
        ? tr('已跳过', 'Skipped')
        : (h.crossScene ? tr('跨场景 ', 'Across scenes ') : tr('相似度 ', 'Score ')) + h.score;
  const checkTitle = pick
    ? tr('移出已选', 'Remove from Kept')
    : tr('保留并查看下一条 K', 'Keep and advance K');
  const tail = showPicks
    ? '<button class="edit">' + tr('修剪', 'Trim') + '</button>'
    : '<button class="skip" title="' +
      (h.skipped ? tr('恢复待看', 'Restore to pending') : tr('跳过并查看下一条 X', 'Skip and advance X')) +
      '">' +
      icon('x') +
      '</button>';
  row.innerHTML =
    '<div class="thumb"><img alt=""><em>' +
    (h.end - h.start).toFixed(1) +
    's</em></div>' +
    '<div class="info"><b>' +
    (files.length > 1 ? safe(name) : title) +
    '</b><small>' +
    time(h.start, decimals) +
    ' – ' +
    time(h.end, decimals) +
    '</small><div class="score">' +
    label +
    '</div></div>' +
    '<div class="actions"><button title="' +
    checkTitle +
    '"><i class="box"></i></button>' +
    '<button class="icon" title="' +
    tr('对比参考', 'Compare') +
    '">' +
    icon('pair') +
    '</button>' +
    tail +
    '</div>';
  const im = row.querySelector('img');
  im.hit = h;
  if (thumbCache.has(h)) im.src = thumbCache.get(h);
  else observer.observe(im);
  const [check, compare, action] = row.querySelectorAll('button');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-current', String(focus === h));
  row.setAttribute('aria-label', row.title + ' · ' + label);
  for (const button of [check, compare, action])
    button.setAttribute('aria-label', (button.title || button.textContent) + ' · ' + title);
  tickBox(check, !!pick);
  check.onclick = () => (pick ? clearDecision(h) : decide(true, h));
  compare.onclick = () => preview(h, true);
  if (showPicks) action.onclick = () => editPick(pick);
  else {
    action.setAttribute('aria-pressed', String(!!h.skipped));
    action.onclick = () => (h.skipped ? clearDecision(h) : decide(false, h));
  }
  row.onclick = (e) => {
    if (!e.target.closest('button')) preview(h, pairing);
  };
  row.onkeydown = (e) => {
    if (e.key === 'Enter' && e.target === row) row.click();
  };
  return row;
}
function editPick(item) {
  pause();
  const h = item.range,
    source = sourceOf(h.id),
    duration = source.duration;
  const dialog = $('trim'),
    start = $('cutIn'),
    end = $('cutOut'),
    note = $('cutNote');
  const video = $('cutVideo'),
    playRange = $('cutPreview'),
    apply = $('applyCut');
  const first = $('cutFirst'),
    last = $('cutLast');
  let timer,
    frame,
    suggested,
    revision = 0,
    verified = false,
    requested = false;
  const precise = (value, side) => {
    // An unedited field can represent a time like 101/6. Restore its exact tick.
    for (const range of [suggested, h, item.original])
      if (Math.abs(value - range[side]) < 1e-6) return range[side];
    return value;
  };
  const bounds = () => [
    precise(start.valueAsNumber, 'start'),
    Math.min(duration, precise(end.valueAsNumber, 'end')),
  ];
  function stop() {
    cancelAnimationFrame(frame);
    video.pause();
    video.hidden = true;
    playRange.innerHTML = icon('play');
    playRange.title = tr('预览片段 · 空格', 'Play range · Space');
    playRange.setAttribute('aria-label', playRange.title);
  }
  function playCut() {
    if (!verified) return;
    if (!video.hidden) return stop();
    const [a, b] = bounds(),
      key = revision;
    video.hidden = false;
    playRange.innerHTML = icon('pause');
    playRange.title = tr('停止预览 · 空格', 'Stop preview · Space');
    playRange.setAttribute('aria-label', playRange.title);

    const run = () => {
      if (!dialog.open || key !== revision || video.hidden) return;
      video.currentTime = a;
      video.play().catch((e) => {
        if (key !== revision || e.name === 'AbortError') return;
        stop();
        note.textContent = tr(
          '无法播放，仍可核对首末帧。',
          'Playback failed. Check the first and last frames.',
        );
      });
      function tickCut() {
        if (!dialog.open || key !== revision || video.hidden) return;
        if (video.ended || (!video.seeking && video.currentTime >= b - 0.004)) return stop();
        frame = requestAnimationFrame(tickCut);
      }
      tickCut();
    };
    if (video.getAttribute('src') === source.src && video.readyState >= 2) run();
    else {
      video.onloadeddata = () => {
        video.onloadeddata = null;
        setTimeout(run, 45);
      };
      video.onerror = () => {
        if (revision === key && dialog.open) {
          stop();
          note.textContent = tr(
            '无法播放，仍可核对首末帧。',
            'Playback failed. Check the first and last frames.',
          );
        }
      };
      video.src = source.src;
      video.load();
    }
  }
  function submit() {
    if (apply.disabled) return;
    if (!verified) {
      requested = true;
      apply.disabled = true;
      return;
    }
    const [a, b] = bounds();
    if (!picks.trim(item, a, b, duration, reviewContext(h))) {
      note.textContent = tr('范围无效或与其他已选片段重复。', 'Invalid range or duplicate selection.');
      return;
    }
    dialog.close();
    if (!sameRange(h, { id: h.id, start: a, end: b })) dirty();
    numberPicks();
    const current = picks.items.find((p) => p.original === item.original);
    if (current) preview(current.range, pairing, false);
  }
  function inspect() {
    const key = ++revision;
    clearTimeout(timer);
    stop();
    verified = requested = false;
    first.hidden = last.hidden = playRange.disabled = true;
    first.removeAttribute('src');
    last.removeAttribute('src');
    const [a, b] = bounds();
    const valid = a >= 0 && b - a >= 0.04 && end.valueAsNumber <= duration + 1e-6;
    apply.disabled = !valid;
    if (!valid) {
      note.textContent = tr('请选择原视频内至少 0.04 秒的片段。', 'Choose at least 0.04 s within the video.');
      return;
    }
    note.textContent = tr('正在核对首末帧…', 'Checking first and last frames…');
    timer = setTimeout(async () => {
      try {
        const images = await rpc('photos', { id: h.id, range: { start: a, end: b } });
        if (revision !== key || !dialog.open) return;
        if (!images[0] || !images[1]) {
          apply.disabled = true;
          note.textContent = tr(
            '选区内没有可用画面，请延长范围。',
            'No frames in the selection. Extend the range.',
          );
          return;
        }
        first.src = images[0];
        last.src = images[1];
        first.hidden = last.hidden = playRange.disabled = false;
        verified = true;
        apply.disabled = false;
        note.textContent = time(a) + ' – ' + time(b) + '　·　' + (b - a).toFixed(2) + ' s';
        if (requested) submit();
      } catch (e) {
        if (revision === key && dialog.open) {
          apply.disabled = true;
          note.textContent = String(e.message || e);
        }
      }
    }, 180);
  }
  function set(a, b) {
    suggested = { start: a, end: b };
    start.value = Number(a.toFixed(6));
    end.value = Number(b.toFixed(6));
    inspect();
  }
  $('cutSource').textContent = numberedName(source) + '　·　' + time(duration);
  $('cancelTrim').onclick = () => dialog.close();
  dialog.onclose = () => {
    revision++;
    clearTimeout(timer);
    stop();
    video.onloadeddata = video.onerror = null;
    video.removeAttribute('src');
    video.load();
  };
  dialog.onkeydown = (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
      e.preventDefault();
      submit();
    }
    if (e.key === ' ' && !e.repeat && !e.target.closest('button')) {
      e.preventDefault();
      playCut();
    }
  };
  video.onclick = stop;
  playRange.onclick = playCut;
  start.oninput = end.oninput = inspect;
  $('restoreCut').onclick = () => set(item.original.start, item.original.end);
  $('padCut').onclick = () => {
    const [a, b] = bounds();
    set(
      Math.max(0, (Number.isFinite(a) ? a : h.start) - 0.5),
      Math.min(duration, (Number.isFinite(b) ? b : h.end) + 0.5),
    );
  };
  apply.onclick = submit;
  set(h.start, h.end);
  dialog.showModal();
}
$('matchesTab').onclick = () => panel(false);
$('picksTab').onclick = () => panel(true);
$('undo').onclick = undoPick;
$('floor').oninput = () => {
  if (focus && !visible().includes(focus)) {
    pause();
    focus = null;
    setPair(false);
  }
  render();
};
$('preferColor').onchange = () => {
  if (!otherOrder || pending) return;
  swapRanking();
  afterChange();
  $('results').scrollTop = 0;
};
$('sort').onclick = () => {
  sortByTime = !sortByTime;
  render();
  $('results').scrollTop = 0;
};
$('all').onclick = () => {
  const list = candidates(),
    add = list.some((h) => !picks.find(h) && !h.skipped);
  changeSelection(
    list.filter((h) => !h.skipped),
    add,
  );
};
$('include').onclick = () => {
  if (!showPicks && focus) return picks.find(focus) ? clearDecision(focus) : decide(true);
  changeSelection([ref], !picks.find(ref), null);
};
localize()
  .then(() => openBatch('demo'))
  .then(() => rpc('ready'))
  .catch(error);
