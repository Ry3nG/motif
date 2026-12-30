'use strict';

// The candidate list belongs to a search. Kept ranges belong to the video.
function visible() {
  return (clip?.hits || []).filter((h) => h.score >= clip.threshold);
}
function queued() {
  return visible().filter((h) => !h.skipped && !clip.kept.find(h));
}
function alternative() {
  return belowCutoff(clip.hits || [], clip.threshold, false, clip.kept, clip.id)[0];
}
function stateOf(h) {
  return clip.kept.find(h) ? 'keep' : h.skipped ? 'skip' : '';
}
function isKeptView() {
  return !!clip?.keptView;
}
function caption(h) {
  if (isKeptView()) {
    const n = clip.kept.items.findIndex((p) => p.range === h);
    return tr('Kept ', '已选 ') + pad(n + 1);
  }
  if (h.score < clip.threshold) return tr('Below cutoff', '门槛下待核查');
  return tr('Match ', '片段 ') + pad(clip.hits.indexOf(h) + 1);
}
function focused() {
  if (!clip?.selected || clip.selected === 'ref') return null;
  return clip.selected;
}
function reviewControls() {
  const s = clip,
    h = focused(),
    picks = isKeptView();
  const pending = queued();
  $('review').hidden = !s || (!s.hits && !s.kept.items.length && !s.kept.history.length);
  $('reviewStatus').textContent = h
    ? caption(h) + ' · ' + stamp(h.start) + ' – ' + stamp(h.end)
    : picks
      ? tr('Kept for this video', '当前视频的已选片段')
      : pending.length
        ? tr(pending.length + ' to review', pending.length + ' 条待复核')
        : s?.hits
          ? tr('No pending candidates', '没有待复核的候选')
          : tr('Reference changed', '参考选区已更改');
  $('pair').hidden = !(h || (picks ? s.kept.items.length : visible().length));
  $('pair').disabled = !!loading || !!searching;
  $('pair').textContent = comparing ? tr('Exit', '退出对比') : tr('Compare', '对比');
  $('pair').setAttribute('aria-pressed', String(comparing));
  $('keep').hidden = !h;
  $('skip').hidden = !h || picks;
  $('next').hidden = !!h || (!picks && !pending.length && !s?.kept.items.length && !alternative());
  $('next').textContent = picks
    ? tr('View candidates', '查看候选')
    : pending.length
      ? tr('Start review', '开始复核')
      : s?.kept.items.length
        ? tr('View kept', '查看已选')
        : tr('Check below cutoff', '核查门槛下片段');
  if (h) {
    $('keep').textContent = s.kept.find(h) ? tr('Remove', '取消保留') : tr('Keep', '保留');
    $('skip').textContent = h.skipped ? tr('Restore', '恢复') : tr('Skip', '跳过');
  }
  for (const [id, key] of [
    ['keep', 'K'],
    ['skip', 'X'],
  ]) {
    if (!picks && h && !stateOf(h)) {
      $(id).dataset.shortcut = key;
      $(id).setAttribute('aria-keyshortcuts', key);
    } else {
      delete $(id).dataset.shortcut;
      $(id).removeAttribute('aria-keyshortcuts');
    }
  }
  const blocked = !!loading || !!searching || !s;
  for (const id of ['keep', 'skip', 'next', 'candidatesTab', 'keptTab']) $(id).disabled = blocked;
  $('undo').disabled = blocked || !s?.kept.history.length;
  $('keptCSV').disabled = blocked || !s?.kept.items.length;
  $('csv').disabled = blocked || !visible().length;
}
function clearPreview() {
  stopComparison();
  clip.selected = null;
  clip.stop = Infinity;
  v.pause();
}
function panel(kept) {
  if (!clip || loading || searching || isKeptView() === kept) return;
  clearPreview();
  clip.keptView = kept;
  $('list').scrollTop = 0;
  render();
}
function selectClip(h) {
  if (!h || loading || searching) return;
  if (h !== 'ref' && !isKeptView() && h.score < clip.threshold) $('below').open = true;
  for (const row of document.querySelectorAll('button.result')) {
    const focus = row.hit === h;
    row.classList.toggle('chosen', focus);
    row.setAttribute('aria-current', String(focus));
    if (focus && innerWidth > 890 && $('list').contains(row)) {
      const scroll = $('list'),
        dy = row.getBoundingClientRect().y - scroll.getBoundingClientRect().y;
      if (dy < 0 || dy + row.offsetHeight > scroll.clientHeight) scroll.scrollTop += dy;
    }
  }
  preview(h);
  reviewControls();
  if (h !== 'ref' && document.activeElement === document.body)
    $('keep').focus({ preventScroll: true });
}
function nextReview() {
  if (isKeptView()) return panel(false);
  const next = queued()[0];
  if (next) selectClip(next);
  else if (clip.kept.items.length) panel(true);
  else selectClip(alternative());
}
function rangeKey(h) {
  return h.start + '/' + h.end;
}
function rememberSkip(h) {
  if (h.skipped) clip.skipped.add(rangeKey(h));
  else clip.skipped.delete(rangeKey(h));
  const current = clip.hits?.find((x) => sameRange(h, x));
  if (current) current.skipped = !!h.skipped;
}
function decide(action) {
  const h = focused();
  if (!h || searching || loading) return;
  const low = !isKeptView() && h.score < clip.threshold;
  const original = clip.hits?.indexOf(h) ?? -1;
  if (!clip.kept.decide(h, action, clip, h)) return;
  rememberSkip(h);
  const paired = comparing;
  clearPreview();
  render();
  if (isKeptView() || action === 'clear') return;
  const todo = queued();
  const next = low
    ? alternative()
    : todo.find((row) => clip.hits.indexOf(row) > original) || todo[0];
  if (next) {
    comparing = paired;
    selectClip(next);
  }
}
function undoReview() {
  if (!clip || loading || searching) return;
  let previous;
  const ok = clip.kept.undo((h, flags) => {
    previous = h;
    for (const record of flags) rememberSkip(record.hit);
  });
  if (!ok) return;
  clearPreview();
  render();
  const rows = isKeptView()
    ? clip.kept.items.map((p) => p.range)
    : [...visible(), alternative()].filter(Boolean);
  const match = rows.find((h) => sameRange(h, previous));
  if (match) selectClip(match);
}
function card(h, below = false) {
  const b = document.createElement('button'),
    im = document.createElement('div'),
    info = document.createElement('span');
  const center = (h.start + h.end) * 0.5;
  im.className = 'still';
  if (clip.key === 'local')
    im.style.backgroundImage = 'url(' + clip.thumbs[Math.round(center * clip.rate)] + ')';
  else {
    const n = Math.floor(center * 2);
    im.style.backgroundImage = 'url(assets/' + clip.key + '-frames.jpg)';
    im.style.backgroundSize = '1200% 1100%';
    im.style.backgroundPosition =
      ((n % 12) / 11) * 100 + '% ' + (Math.floor(n / 12) / 10) * 100 + '%';
  }
  const state = stateOf(h);
  info.textContent = below ? tr('▶ Preview', '▶ 预览') : caption(h);
  const ts = document.createElement('small'),
    score = document.createElement('em');
  ts.textContent = stamp(h.start) + ' – ' + stamp(h.end);
  score.textContent = tr('Score ', '相似度 ') + h.score;
  if (!isKeptView() && state)
    score.textContent +=
      state === 'keep' ? tr(' · Kept', ' · 已选') : tr(' · Skipped', ' · 已跳过');
  info.append(ts, score);
  b.append(im, info);
  b.className = 'result';
  b.hit = h;
  b.dataset.state = state;
  b.classList.toggle('chosen', h === clip.selected);
  b.setAttribute('aria-current', String(h === clip.selected));
  b.onclick = () => selectClip(h);
  if (!below) {
    const block = document.createElement('button');
    block.style.left = (h.start / clip.duration) * 100 + '%';
    block.style.width = ((h.end - h.start) / clip.duration) * 100 + '%';
    block.title = caption(h) + ' · ' + ts.textContent;
    block.setAttribute('aria-label', block.title);
    block.dataset.state = state;
    block.onclick = () => selectClip(h);
    $('blocks').append(block);
  }
  return b;
}
function render() {
  describe();
  if (!clip) {
    $('review').hidden = true;
    return;
  }
  const candidates = visible(),
    list = $('list'),
    kept = isKeptView();
  const rows = kept ? clip.kept.items.map((p) => p.range) : candidates;
  $('num').textContent = candidates.length;
  $('keptCount').textContent = clip.kept.items.length;
  $('candidatesTab').setAttribute('aria-pressed', String(!kept));
  $('keptTab').setAttribute('aria-pressed', String(kept));
  $('filter').hidden = $('csv').hidden = kept;
  $('keptCSV').hidden = !kept;
  $('note').textContent = kept
    ? tr('Only clips you kept.', '仅导出手动保留的片段。')
    : tr('Visible candidates, unverified.', '当前可见候选，未经核验。');
  $('score').textContent = clip.threshold;
  list.replaceChildren();
  $('blocks').replaceChildren();
  $('suggestion').replaceChildren();
  if (!rows.length) {
    const p = document.createElement('p');
    p.textContent = kept
      ? tr(
          'Preview a candidate and choose Keep to add it here.',
          '预览候选后点击「保留」，片段将列在这里。',
        )
      : clip.hits === null
        ? tr('Choose Auto-find or mark one action and search.', '点「自动发现」，或框选一次动作再查找。')
        : tr(
            'No candidates at this score. Lower the minimum or adjust the reference.',
            '门槛内没有候选。可调低门槛或更换参考动作。',
          );
    list.append(p);
  }
  for (const h of rows) list.append(card(h));
  const next = !kept && alternative();
  $('below').hidden = !next;
  if (next) $('suggestion').append(card(next, true));
  else $('below').open = false;
  reviewControls();
}
function saveCSV(name, header, rows) {
  if (!rows.length || searching || loading) return;
  const data = [header, ...rows].map((row) => row.join(',')).join('\r\n') + '\r\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type: 'text/csv;charset=utf-8' }));
  a.download = 'Motif-' + name + '.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function exportCandidates() {
  saveCSV(
    'candidates',
    [
      'start_seconds',
      'end_seconds',
      'score',
      'reference_start',
      'reference_end',
      'min_score',
      'status',
    ],
    visible().map((h) => [
      h.start.toFixed(4),
      h.end.toFixed(4),
      h.score,
      clip.start,
      clip.end,
      clip.threshold,
      'unverified_candidate',
    ]),
  );
}
function exportKept() {
  // Quote source names and prevent spreadsheet formulas in local filenames.
  const safeName = clip.name.replace(/^\s*(?=[+\-=@])/, "'$&").replaceAll('"', '""');
  const source = '"' + safeName + '"';
  saveCSV(
    'kept',
    [
      'source',
      'status',
      'start_seconds',
      'end_seconds',
      'score',
      'reference_start',
      'reference_end',
      'original_start_seconds',
      'original_end_seconds',
    ],
    clip.kept.items.map(({ range, original, reference }) => [
      source,
      'kept',
      range.start.toFixed(4),
      range.end.toFixed(4),
      original.score,
      reference.start.toFixed(4),
      reference.end.toFixed(4),
      original.start.toFixed(4),
      original.end.toFixed(4),
    ]),
  );
}
function bindPanel() {
  $('csv').onclick = exportCandidates;
  $('keptCSV').onclick = exportKept;
  $('next').onclick = nextReview;
  $('skip').onclick = () => decide(focused()?.skipped ? 'clear' : 'skip');
  $('keep').onclick = () => decide(focused() && clip.kept.find(focused()) ? 'clear' : 'keep');
  $('undo').onclick = undoReview;
  document.addEventListener('keydown', (e) => {
    if (
      !clip ||
      loading ||
      searching ||
      e.repeat ||
      e.isComposing ||
      e.altKey ||
      e.shiftKey ||
      e.target.closest('input,video,a,[contenteditable]')
    )
      return;
    const key = e.key.toLowerCase();
    if (e.ctrlKey || e.metaKey ? key === 'z' : key === 'u') {
      if (clip.kept.history.length) {
        e.preventDefault();
        undoReview();
      }
      return;
    }
    if (e.ctrlKey || e.metaKey || isKeptView() || !['k', 'x'].includes(key)) return;
    const h = focused();
    e.preventDefault();
    if (!h) {
      selectClip(e.target.hit || queued()[0] || alternative());
      return;
    }
    decide(key === 'k' ? 'keep' : 'skip');
  });
  $('candidatesTab').onclick = () => panel(false);
  $('keptTab').onclick = () => panel(true);
}
