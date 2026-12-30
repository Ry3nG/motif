'use strict';

// The right clip is the clock. The curve gives the corresponding fraction
// of the left clip for each equally spaced instant on the right.
class PhaseTrack {
  constructor(panel, scrub, changed) {
    this.panel = panel;
    this.auto = true;
    this.position = 0;
    panel.classList.add('phaseTrack');
    panel.innerHTML = '<button class="phaseMode" type="button"></button>' +
      '<div class="phaseChart"><canvas width="900" height="78"></canvas><i></i>' +
      '<input type="range" min="0" max="1000" value="0"></div>' +
      '<button class="phasePeak" type="button"></button>';
    const [mode, peak] = panel.querySelectorAll('button');
    this.mode = mode;
    this.peak = peak;
    this.slider = panel.querySelector('input');
    this.cursor = panel.querySelector('i');
    this.graph = panel.querySelector('canvas').getContext('2d');
    this.slider.oninput = () => scrub(Number(this.slider.value) / 1000);
    mode.onclick = () => {
      this.auto = !this.auto;
      this.labels();
      changed();
    };
    peak.onclick = () => scrub(this.peakTime);
  }
  bind(map, referenceSeconds) {
    this.map = map?.length > 1 ? map : null;
    this.seconds = referenceSeconds;
    this.peakTime = 0;
    this.shift = 0;
    if (this.map) this.map.forEach((y, i) => {
      const x = i / (this.map.length - 1);
      if (Math.abs(y - x) > Math.abs(this.shift)) {
        this.shift = y - x;
        this.peakTime = x;
      }
    });
    this.labels();
  }
  labels() {
    const tr = (cn, en) => document.documentElement.lang.startsWith('zh') ? cn : en;
    const on = Boolean(this.map && this.auto);
    this.panel.classList.toggle('elastic', on);
    this.mode.disabled = !this.map;
    this.mode.setAttribute('aria-pressed', String(on));
    this.mode.textContent = on ? tr('动作同步', 'Action sync') : tr('等比例', 'Linear');
    this.mode.title = this.map
      ? tr('在动作阶段与等比例播放之间切换', 'Switch between phase and linear timing')
      : tr('没有可靠的变速对应，按片段长度同步', 'No reliable timing shift. Playing by clip length.');
    this.slider.setAttribute('aria-label', tr('同时浏览两个片段', 'Scrub both clips'));
    this.peak.disabled = !this.map;
    this.peak.textContent = this.map
      ? tr('最大偏移 ', 'Peak shift ') + Math.abs(this.shift * this.seconds).toFixed(2) + ' s'
      : tr('同步浏览', 'Scrub together');
    this.peak.title = this.map
      ? tr('跳到参考画面相对等比例播放偏移最大的时刻', 'Jump to the largest timing shift from linear playback')
      : this.mode.title;
    this.draw();
  }
  draw() {
    const c = this.graph, w = c.canvas.width, h = c.canvas.height;
    c.clearRect(0, 0, w, h);
    c.strokeStyle = '#727780';
    c.lineWidth = 2;
    c.setLineDash([5, 7]);
    c.beginPath(); c.moveTo(0, h / 2); c.lineTo(w, h / 2); c.stroke();
    c.setLineDash([]);
    if (!this.map) return;
    const y = (d) => h / 2 - h * .39 * d / Math.max(.06, Math.abs(this.shift));
    c.beginPath();
    this.map.forEach((p, i) => {
      const t = i / (this.map.length - 1);
      c.lineTo(w * t, y(p - t));
    });
    c.strokeStyle = this.auto ? '#cefa72' : '#979aa4';
    c.lineWidth = 4;
    c.stroke();
    c.lineTo(w, h / 2); c.lineTo(0, h / 2);
    c.fillStyle = this.auto ? '#cefa722a' : '#aaaaaa22';
    c.fill();
    c.beginPath(); c.arc(w * this.peakTime, y(this.shift), 7, 0, 2 * Math.PI);
    c.fillStyle = '#babfff'; c.fill();
  }
  at(t) {
    const x = Math.min(1, Math.max(0, t));
    if (!this.map || !this.auto) return x;
    const point = x * (this.map.length - 1);
    const i = Math.min(this.map.length - 2, Math.floor(point));
    return this.map[i] + (point - i) * (this.map[i + 1] - this.map[i]);
  }
  sync(other, t, left, right, speed, force) {
    const x = Math.min(1, Math.max(0, t));
    this.slider.value = Math.round(1000 * x);
    this.cursor.style.left = 100 * x + '%';
    const end = Math.max(left.start, left.end - .002);
    const length = left.end - left.start;
    const target = Math.min(end, left.start + this.at(x) * length);
    const drift = target - other.currentTime;
    const low = Math.max(0, x - .025), high = Math.min(1, x + .025);
    const pace = (this.at(high) - this.at(low)) / (high - low);
    const rate = speed * length / (right.end - right.start) * pace;
    const correction = force ? 0 : Math.max(-.18, Math.min(.18, 2 * drift));
    const next = Math.max(.15, Math.min(4, rate + correction));
    if (Math.abs(other.playbackRate - next) > .025) other.playbackRate = next;
    if (force || (!other.seeking && Math.abs(drift) > .09)) other.currentTime = target;
  }
}
