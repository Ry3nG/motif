'use strict';

// A search proposes candidates. Only an explicit user action can change the
// export list. Each chosen range retains its original query after a new search.
const markOf = ({ id, start, end, score = 100, phase, crossScene, kind }) => ({
  id, start, end, score,
  ...(phase ? { phase } : {}),
  ...(crossScene ? { crossScene } : {}),
  ...(kind ? { kind } : {}),
});
const sameRange = (a, b) =>
  a.id === b.id && Math.abs(a.start - b.start) < 0.0005 && Math.abs(a.end - b.end) < 0.0005;

class Selections {
  constructor(items = []) {
    this.items = items;
    this.history = [];
  }
  find(h) {
    return this.items.find((p) => p.range === h || sameRange(p.original, h) || sameRange(p.range, h));
  }
  remember(context, hits = []) {
    // Keep the decision and the affected skip flags together. A skip can also
    // remove a kept clip, including any previously edited export boundaries.
    const flags = hits.map((hit) => ({ hit, skipped: !!hit.skipped }));
    this.history.push({ items: this.items, flags, context });
    if (this.history.length > 30) this.history.shift();
  }
  undo(restore) {
    const previous = this.history.pop();
    if (!previous) return false;
    this.items = previous.items;
    for (const { hit, skipped } of previous.flags) hit.skipped = skipped;
    restore?.(previous.context, previous.flags);
    return true;
  }
  decide(hit, action, reference, context) {
    return this.change([hit], action === 'keep', reference, context, action === 'skip');
  }
  change(hits, keep, reference, context, skip = false) {
    const matching = new Set(hits.map((h) => this.find(h)).filter(Boolean));
    const additions = keep
      ? hits.filter((h) => !this.find(h)).map((h) => ({
          range: markOf(h),
          original: markOf(h),
          reference: reference ? markOf(reference) : null,
        }))
      : [];
    const changed = hits.filter((h) => !!h.skipped !== skip);
    if (!changed.length && (keep ? !additions.length : !matching.size)) return false;
    this.remember(context, changed);
    this.items = keep ? [...this.items, ...additions] : this.items.filter((p) => !matching.has(p));
    for (const h of changed) h.skipped = skip;
    return true;
  }
  trim(item, start, end, duration, context) {
    if (
      !this.items.includes(item) ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end > duration ||
      end - start < 0.04
    )
      return false;
    const range = { ...item.range, start, end };
    if (
      this.items.some(
        (other) => other !== item && (sameRange(other.range, range) || sameRange(other.original, range)),
      )
    )
      return false;
    if (sameRange(item.range, range)) return true;
    // An adjusted cut no longer spans the original phase curve.
    if (item.original.phase && sameRange(item.original, range)) range.phase = item.original.phase;
    else delete range.phase;
    this.remember(context);
    this.items = this.items.map((p) => (p === item ? { ...p, range } : p));
    return true;
  }
}
// Best alternative per video with no above-cutoff result. For a single
// long recording, allow the reviewer to step through the next lower scores.
function belowCutoff(results, floor, multiple, kept, referenceID) {
  const covered = new Set(results.filter((h) => h.score >= floor).map((h) => h.id));
  return results.filter((h) => {
    if (h.score >= floor || (multiple && (h.id === referenceID || covered.has(h.id)))) return false;
    if (multiple) covered.add(h.id);
    return !h.skipped && !kept.find(h);
  });
}
if (typeof module !== 'undefined') module.exports = { Selections, markOf, sameRange, belowCutoff };
