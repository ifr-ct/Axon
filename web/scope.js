/* Axon Multi-Page Oscilloscope Engine
   - Synex-style Multi-Page Tabs (independent per-page ring buffers & recording)
   - Fixed right-side purple "Now" baseline (waveform scrolls smoothly left)
   - Manual N-lane sub-plots (1..8 lanes, per-lane channel assignment)
   - Wheel zoom + Left-click drag pan + Y-axis cursor pill
   - Cascading right-click context menu (icon + label + submenu)
   - Collapsible right-side read-only Legend & Live Value sidebar
*/
(() => {
  const SCOPE_MAGIC = 0x43535841; // 'AXSC'
  const FLAG_SNAPSHOT = 1;
  const STORAGE_KEY = 'axon-scope-pages-v2';
  const EXT_STORAGE_KEY = 'axon-scope-extensions-v1';
  const DEFAULT_EXTENSIONS = { xy: false, fft: false, math: false, stats: false, trigger: false };

  const TRACE_COLORS_DARK = [
    '#AF50FF', '#22D3EE', '#2DD4BF', '#F59E0B',
    '#60A5FA', '#F472B6', '#A3E635', '#FB7185',
    '#C084FC', '#38BDF8', '#34D399', '#FBBF24',
  ];
  const TRACE_COLORS_LIGHT = [
    '#8936EB', '#0891B2', '#0D9488', '#D97706',
    '#2563EB', '#DB2777', '#65A30D', '#E11D48',
    '#7C3AED', '#0284C7', '#059669', '#B45309',
  ];

  const MENU_ICONS = {
    channels: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    yaxis: '<path d="M3 3v18h18"/><path d="m7 14 4-4 3 3 5-6"/>',
    xaxis: '<rect x="3" y="8" width="18" height="8" rx="1.5"/><path d="M7 8v3m4-3v5m4-5v3"/>',
    lanes: '<rect x="3" y="3" width="18" height="7" rx="1.5"/><rect x="3" y="14" width="18" height="7" rx="1.5"/>',
    scroll: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    cursor: '<circle cx="12" cy="12" r="7"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/>',
    trigger: '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z"/>',
    fft: '<path d="M3 19h18M6 19v-5m4 5V7m4 12v-9m4 9v-3"/>',
    xy: '<path d="M4 20V4m0 16h16"/><circle cx="12" cy="11" r="5"/>',
    math: '<path d="M4 7h6M7 4v6M14 7h6M4 17h6M14 15l6 4M20 15l-6 4"/>',
    plotmode: '<path d="M3 17l5-6 4 3 6-8"/><circle cx="8" cy="11" r="1.5"/><circle cx="12" cy="14" r="1.5"/><circle cx="18" cy="6" r="1.5"/>',
    stats: '<path d="M4 20V10m5 10V4m5 16v-8m5 8v-5"/>',
    save: '<path d="M5 4h11l3 3v13H5z"/><path d="M8 4v5h7V4M8 20v-6h8v6"/>',
    camera: '<path d="M4 8h3l1.5-2h7L17 8h3v11H4z"/><circle cx="12" cy="13.5" r="3"/>',
    eye: '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="2.5"/>',
    wave: '<path d="M2 12h4l2.5-6 4 12 3-8 2 2h4.5"/>',
    reset: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  };

  function menuSvg(name) {
    return `<svg class="cm-ico" viewBox="0 0 24 24" aria-hidden="true">${MENU_ICONS[name] || ''}</svg>`;
  }

  function escHtml(v) {
    return String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtVal(v) {
    if (v == null || !Number.isFinite(v)) return '—';
    const abs = Math.abs(v);
    if (abs === 0) return '0.0000';
    if (abs >= 10000 || abs < 0.0005) return v.toExponential(2);
    if (abs >= 100) return v.toFixed(2);
    return v.toFixed(4);
  }

  function fmtPtsCount(n) {
    if (n >= 10000) return `${(n / 10000).toFixed(1)}w`;
    return String(n);
  }

  function defaultTriggerConfig() {
    return {
      enabled: false,
      mode: 'single',      // 'single' | 'normal' | 'auto'
      channel: null,       // symbol path
      edge: 'rising',      // 'rising' | 'falling' | 'both'
      level: 0,
      hysteresis: 0,
      preRatio: 0.2,       // 0.1 | 0.2 | 0.3 | 0.5
      holdoffMs: 100,
    };
  }

  function evaluateTriggerTransition(cfg, rt, tSec, val) {
    if (!Number.isFinite(val)) {
      rt.lastVal = NaN;
      rt.lastTime = NaN;
      return null;
    }
    const level = Number(cfg.level) || 0;
    const hyst = Math.max(0, Number(cfg.hysteresis) || 0);
    const holdoffSec = Math.max(0, Number(cfg.holdoffMs) || 0) / 1000;
    const prev = rt.lastVal;
    const prevT = rt.lastTime;

    if (hyst > 0) {
      if (val <= level - hyst) rt.riseReady = true;
      if (val >= level + hyst) rt.fallReady = true;
    }

    let hit = false;
    if (Number.isFinite(prev)) {
      const wantRise = cfg.edge === 'rising' || cfg.edge === 'both';
      const wantFall = cfg.edge === 'falling' || cfg.edge === 'both';
      if (wantRise && (hyst === 0 || rt.riseReady) && prev < level && val >= level) hit = true;
      if (wantFall && (hyst === 0 || rt.fallReady) && prev > level && val <= level) hit = true;
    }

    let trigTime = null;
    if (hit && (!Number.isFinite(rt.lastTriggerTime) || (tSec - rt.lastTriggerTime) >= holdoffSec)) {
      const dv = val - prev;
      const alpha = Math.abs(dv) > 1e-12 ? Math.min(1, Math.max(0, (level - prev) / dv)) : 1;
      trigTime = Number.isFinite(prevT) ? prevT + alpha * (tSec - prevT) : tSec;
      rt.lastTriggerTime = trigTime;
      rt.riseReady = false;
      rt.fallReady = false;
    }

    rt.lastVal = val;
    rt.lastTime = tSec;
    return trigTime;
  }

  function defaultFftConfig() {
    return {
      enabled: false,
      size: 1024,          // 256 | 512 | 1024 | 2048 | 4096
      window: 'hann',      // 'hann' | 'hamming' | 'blackman' | 'rect' | 'kaiser_auto' | 'kaiser'
      kaiserBeta: 5.0,     // Manual Kaiser beta (0..14)
      scale: 'linear',     // 'linear' | 'db'
      removeDc: true,
    };
  }

  function besselI0(x) {
    let sum = 1;
    let term = 1;
    const halfX = x * 0.5;
    for (let k = 1; k <= 24; k += 1) {
      const r = halfX / k;
      term *= r * r;
      sum += term;
      if (term < sum * 1e-12) break;
    }
    return sum;
  }

  function kaiserBetaFromAtten(aDb) {
    if (aDb > 50) return 0.1102 * (aDb - 8.7);
    if (aDb >= 21) return 0.5842 * Math.pow(aDb - 21, 0.4) + 0.07886 * (aDb - 21);
    return 0;
  }

  function fftRadix2(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i += 1) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        const tr = re[i]; re[i] = re[j]; re[j] = tr;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (-2 * Math.PI) / len;
      const wLenRe = Math.cos(ang);
      const wLenIm = Math.sin(ang);
      const half = len >> 1;
      for (let i = 0; i < n; i += len) {
        let wRe = 1;
        let wIm = 0;
        for (let k = 0; k < half; k += 1) {
          const uRe = re[i + k];
          const uIm = im[i + k];
          const vRe = re[i + k + half] * wRe - im[i + k + half] * wIm;
          const vIm = re[i + k + half] * wIm + im[i + k + half] * wRe;
          re[i + k] = uRe + vRe;
          im[i + k] = uIm + vIm;
          re[i + k + half] = uRe - vRe;
          im[i + k + half] = uIm - vIm;
          const nextRe = wRe * wLenRe - wIm * wLenIm;
          wIm = wRe * wLenIm + wIm * wLenRe;
          wRe = nextRe;
        }
      }
    }
  }

  function computeFFT(times, values, opts = {}) {
    const reqSize = Math.max(64, Math.min(8192, Number(opts.size) || 1024));
    const winKind = opts.window || 'hann';
    const scale = opts.scale === 'db' ? 'db' : 'linear';
    const removeDc = opts.removeDc !== false;

    const total = Math.min(times?.length || 0, values?.length || 0);
    if (total < 64) return null;

    // Extract contiguous finite tail segment (stop at NaN pause gaps)
    let end = total - 1;
    while (end >= 0 && (!Number.isFinite(values[end]) || !Number.isFinite(times[end]))) end -= 1;
    if (end < 63) return null;
    let start = end;
    const minStart = Math.max(0, end - reqSize + 1);
    while (start > minStart && Number.isFinite(values[start - 1]) && Number.isFinite(times[start - 1])) {
      start -= 1;
    }
    const avail = end - start + 1;
    let n = 1;
    while ((n << 1) <= avail && (n << 1) <= reqSize) n <<= 1;
    if (n < 64) return null;
    const off = end - n + 1;

    // Robust sampling rate via median positive dt
    const dts = [];
    for (let i = 1; i < n; i += 1) {
      const dt = times[off + i] - times[off + i - 1];
      if (dt > 1e-9 && Number.isFinite(dt)) dts.push(dt);
    }
    if (!dts.length) return null;
    dts.sort((a, b) => a - b);
    const medDt = dts[dts.length >> 1];
    if (!(medDt > 0)) return null;
    const fs = 1 / medDt;

    // Optional DC removal
    let mean = 0;
    if (removeDc) {
      for (let i = 0; i < n; i += 1) mean += values[off + i];
      mean /= n;
    }

    const denom = n > 1 ? n - 1 : 1;
    const bins = (n >> 1) + 1;

    // Adaptive Kaiser beta estimation via pilot Hann spectrum + EMA smoothing
    let beta = null;
    if (winKind === 'kaiser') {
      beta = Math.min(14, Math.max(0, Number.isFinite(Number(opts.kaiserBeta)) ? Number(opts.kaiserBeta) : 5));
    } else if (winKind === 'kaiser_auto') {
      const pRe = new Float64Array(n);
      const pIm = new Float64Array(n);
      for (let i = 0; i < n; i += 1) {
        pRe[i] = (values[off + i] - mean) * 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
      }
      fftRadix2(pRe, pIm);
      const acMags = new Float64Array(bins - 1);
      let maxM = 0;
      for (let k = 1; k < bins; k += 1) {
        const m = Math.hypot(pRe[k], pIm[k]);
        acMags[k - 1] = m;
        if (m > maxM) maxM = m;
      }
      acMags.sort();
      const medFloor = acMags[acMags.length >> 1];
      const aDb = maxM > 0 ? 20 * Math.log10(maxM / Math.max(medFloor, 1e-12)) + 10 : 30;
      const rawBeta = Math.min(10, Math.max(2, kaiserBetaFromAtten(aDb)));
      beta = Number.isFinite(opts.prevBeta) ? opts.prevBeta * 0.8 + rawBeta * 0.2 : rawBeta;
    }

    // Windowing + coherent gain
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    let winSum = 0;
    const invI0 = beta != null ? 1 / besselI0(beta) : 1;
    for (let i = 0; i < n; i += 1) {
      let w = 1;
      if (beta != null) {
        const u = (2 * i) / denom - 1;
        w = besselI0(beta * Math.sqrt(Math.max(0, 1 - u * u))) * invI0;
      } else if (winKind === 'hann') {
        w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
      } else if (winKind === 'hamming') {
        w = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / denom);
      } else if (winKind === 'blackman') {
        const a = (2 * Math.PI * i) / denom;
        w = 0.42 - 0.5 * Math.cos(a) + 0.08 * Math.cos(2 * a);
      }
      winSum += w;
      re[i] = (values[off + i] - mean) * w;
    }
    if (!(winSum > 0)) winSum = n;

    fftRadix2(re, im);

    const freqs = new Array(bins);
    const mags = new Array(bins);
    let peakFreq = 0;
    let peakMag = -Infinity;
    for (let k = 0; k < bins; k += 1) {
      freqs[k] = (k * fs) / n;
      const raw = Math.hypot(re[k], im[k]);
      const amp = (k === 0 || k === bins - 1) ? raw / winSum : (2 * raw) / winSum;
      const val = scale === 'db' ? 20 * Math.log10(Math.max(amp, 1e-12)) : amp;
      mags[k] = val;
      if (k > 0 && val > peakMag) {
        peakMag = val;
        peakFreq = freqs[k];
      }
    }
    return { freqs, mags, fs, n, peakFreq, peakMag: Number.isFinite(peakMag) ? peakMag : 0, beta };
  }

  function compileMathExpr(rawExpr) {
    const src = String(rawExpr || '').trim();
    if (!src) throw new Error('表达式不能为空');
    const tokens = [];
    let i = 0;
    while (i < src.length) {
      const ch = src[i];
      if (/\s/.test(ch)) { i += 1; continue; }
      if (/[0-9.]/.test(ch)) {
        let j = i;
        while (j < src.length && /[0-9.]/.test(src[j])) j += 1;
        if (j < src.length && (src[j] === 'e' || src[j] === 'E')) {
          j += 1;
          if (src[j] === '+' || src[j] === '-') j += 1;
          while (j < src.length && /[0-9]/.test(src[j])) j += 1;
        }
        const num = Number(src.slice(i, j));
        if (!Number.isFinite(num)) throw new Error(`无效数字: ${src.slice(i, j)}`);
        tokens.push({ t: 'num', v: num });
        i = j;
        continue;
      }
      if (/[a-zA-Z_]/.test(ch)) {
        let j = i;
        while (j < src.length && /[a-zA-Z0-9_]/.test(src[j])) j += 1;
        tokens.push({ t: 'id', v: src.slice(i, j) });
        i = j;
        continue;
      }
      if ('+-*/^(),'.includes(ch)) {
        tokens.push({ t: 'op', v: ch });
        i += 1;
        continue;
      }
      throw new Error(`不支持的字符: ${ch}`);
    }

    let pos = 0;
    let stateSlotCount = 0;
    const peek = () => tokens[pos] || null;
    const take = () => tokens[pos++] || null;

    function parseExpr() {
      let left = parseTerm();
      while (peek()?.t === 'op' && (peek().v === '+' || peek().v === '-')) {
        const op = take().v;
        const right = parseTerm();
        const l = left;
        left = op === '+' ? (c, dt, s) => l(c, dt, s) + right(c, dt, s) : (c, dt, s) => l(c, dt, s) - right(c, dt, s);
      }
      return left;
    }

    function parseTerm() {
      let left = parsePow();
      while (peek()?.t === 'op' && (peek().v === '*' || peek().v === '/')) {
        const op = take().v;
        const right = parsePow();
        const l = left;
        left = op === '*' ? (c, dt, s) => l(c, dt, s) * right(c, dt, s) : (c, dt, s) => l(c, dt, s) / right(c, dt, s);
      }
      return left;
    }

    function parsePow() {
      let base = parseUnary();
      if (peek()?.t === 'op' && peek().v === '^') {
        take();
        const exp = parsePow();
        const b = base;
        base = (c, dt, s) => Math.pow(b(c, dt, s), exp(c, dt, s));
      }
      return base;
    }

    function parseUnary() {
      if (peek()?.t === 'op' && (peek().v === '+' || peek().v === '-')) {
        const op = take().v;
        const inner = parseUnary();
        return op === '-' ? (c, dt, s) => -inner(c, dt, s) : inner;
      }
      return parsePrimary();
    }

    function parsePrimary() {
      const tok = take();
      if (!tok) throw new Error('表达式不完整');
      if (tok.t === 'num') return () => tok.v;
      if (tok.t === 'op' && tok.v === '(') {
        const inner = parseExpr();
        if (take()?.v !== ')') throw new Error('缺少右括号 )');
        return inner;
      }
      if (tok.t === 'id') {
        const lower = tok.v.toLowerCase();
        if (lower === 'pi') return () => Math.PI;
        const chMatch = /^ch(\d+)$/i.exec(tok.v);
        if (chMatch) {
          const idx = Number(chMatch[1]);
          return (c) => (idx < c.length ? c[idx] : NaN);
        }
        if (peek()?.t === 'op' && peek().v === '(') {
          take();
          const args = [];
          if (!(peek()?.t === 'op' && peek().v === ')')) {
            args.push(parseExpr());
            while (peek()?.t === 'op' && peek().v === ',') {
              take();
              args.push(parseExpr());
            }
          }
          if (take()?.v !== ')') throw new Error(`函数 ${tok.v} 缺少右括号`);
          if (lower === 'abs' && args.length === 1) return (c, dt, s) => Math.abs(args[0](c, dt, s));
          if (lower === 'sqrt' && args.length === 1) return (c, dt, s) => Math.sqrt(args[0](c, dt, s));
          if (lower === 'sin' && args.length === 1) return (c, dt, s) => Math.sin(args[0](c, dt, s));
          if (lower === 'cos' && args.length === 1) return (c, dt, s) => Math.cos(args[0](c, dt, s));
          if (lower === 'tan' && args.length === 1) return (c, dt, s) => Math.tan(args[0](c, dt, s));
          if (lower === 'atan2' && args.length === 2) return (c, dt, s) => Math.atan2(args[0](c, dt, s), args[1](c, dt, s));
          if (lower === 'min' && args.length >= 2) return (c, dt, s) => Math.min(...args.map((a) => a(c, dt, s)));
          if (lower === 'max' && args.length >= 2) return (c, dt, s) => Math.max(...args.map((a) => a(c, dt, s)));
          if (lower === 'clamp' && args.length === 3) return (c, dt, s) => Math.min(args[2](c, dt, s), Math.max(args[1](c, dt, s), args[0](c, dt, s)));
          if (lower === 'diff' && args.length === 1) {
            const slot = stateSlotCount++;
            return (c, dt, s) => {
              const v = args[0](c, dt, s);
              const prev = s[slot];
              s[slot] = v;
              if (!Number.isFinite(prev) || !Number.isFinite(v) || !(dt > 1e-9)) return 0;
              return (v - prev) / dt;
            };
          }
          if (lower === 'lpf' && args.length === 2) {
            const slot = stateSlotCount++;
            return (c, dt, s) => {
              const v = args[0](c, dt, s);
              const a = Math.min(1, Math.max(0.001, args[1](c, dt, s)));
              const prev = s[slot];
              const next = Number.isFinite(prev) && Number.isFinite(v) ? prev + a * (v - prev) : v;
              s[slot] = next;
              return next;
            };
          }
          throw new Error(`未知函数或参数个数错误: ${tok.v}`);
        }
        throw new Error(`未知标识符: ${tok.v}（通道请用 CH0, CH1...）`);
      }
      throw new Error(`意外的符号: ${tok.v}`);
    }

    const fn = parseExpr();
    if (pos < tokens.length) throw new Error(`多余的符号: ${tokens[pos].v}`);
    return { fn, stateSize: stateSlotCount };
  }

  function defaultPageConfig(index, slots = [], autoPopulate = false) {
    return {
      id: `page-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: `Page ${index}`,
      laneCount: 1,
      activeLane: 0,
      lanes: [autoPopulate ? [...slots] : []], // lanes[i] = array of symbol paths
      recording: true,
      autoScroll: true,
      dynamicY: true,
      windowSec: 10,
      maxPoints: 60000,
      baselineRatio: 0.88,   // Fixed purple dashed "Now" baseline at 88% X; waveform moves left
      wheelMode: 'xy',       // 'xy' | 'x' | 'y'
      plotMode: 'line',      // 'line' | 'points' | 'line_points'
      coordMode: 'yt',       // 'yt' | 'xy'
      xyXChannel: null,      // X source channel in XY mode
      xyEqualAspect: false,  // 1:1 equal aspect ratio lock in XY mode
      statsEnabled: false,
      statsLive: false,
      statsChannel: null,
      statsRange: null,      // [t0, t1] in seconds
      trigger: defaultTriggerConfig(),
      fft: defaultFftConfig(),
      mathChannels: [],      // [{ id, name, expr }]
      showSidebar: true,     // Right-side collapsible read-only legend & live value panel
    };
  }

  class ScopePageBuffer {
    constructor(capacity) {
      this.resize(capacity);
    }

    resize(capacity) {
      this.capacity = Math.max(2000, Number(capacity) || 60000);
      this.times = new Float64Array(this.capacity);
      this.cols = new Map();
      this.head = 0;
      this.count = 0;
      this.needsGap = false;
    }

    ensureChannels(paths) {
      for (const p of paths) {
        if (!this.cols.has(p)) {
          const arr = new Float32Array(this.capacity);
          arr.fill(NaN);
          this.cols.set(p, arr);
        }
      }
      for (const existing of [...this.cols.keys()]) {
        if (!paths.includes(existing)) this.cols.delete(existing);
      }
    }

    clear() {
      this.head = 0;
      this.count = 0;
      this.needsGap = false;
      for (const arr of this.cols.values()) arr.fill(NaN);
    }

    appendGap(tSec) {
      const pos = this.head;
      this.times[pos] = tSec;
      for (const arr of this.cols.values()) arr[pos] = NaN;
      this.head = (pos + 1) % this.capacity;
      if (this.count < this.capacity) this.count += 1;
    }

    appendRow(tSec, slotPaths, rowValues) {
      if (this.needsGap) {
        if (this.count > 0) {
          const lastT = this.times[this.linearIndex(this.count - 1)];
          if (tSec > lastT) {
            this.appendGap(lastT + Math.min(0.001, (tSec - lastT) * 0.5));
          }
        }
        this.needsGap = false;
      }
      const pos = this.head;
      this.times[pos] = tSec;
      for (let i = 0; i < slotPaths.length; i += 1) {
        const arr = this.cols.get(slotPaths[i]);
        if (arr) arr[pos] = rowValues[i];
      }
      this.head = (pos + 1) % this.capacity;
      if (this.count < this.capacity) this.count += 1;
    }

    linearIndex(logicalIdx) {
      const start = this.count < this.capacity ? 0 : this.head;
      return (start + logicalIdx) % this.capacity;
    }

    findIndexByTime(targetSec) {
      let lo = 0;
      let hi = this.count - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.times[this.linearIndex(mid)] < targetSec) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    }
  }

  class AxonScopeManager {
    constructor(opts) {
      this.host = opts.host;
      this.tabsHost = opts.tabsHost;
      this.sidebarEl = opts.sidebarEl;
      this.sidebarListEl = opts.sidebarListEl;
      this.sidebarToggleBtn = opts.sidebarToggleBtn;
      this.recToggleBtn = opts.recToggleBtn;
      this.trigBadgeBtn = opts.trigBadgeBtn;
      this.emptyEl = opts.emptyEl;
      this.menuEl = opts.menuEl;
      this.token = opts.token;
      this.isStandalone = !!opts.isStandalone;
      this.onPagesChange = opts.onPagesChange || (() => {});
      this.onAction = opts.onAction || (() => {});

      this.slots = [];
      this.symbolMeta = new Map();
      this.blackboxState = null;
      this.latestValues = new Map();
      this._mathRuntime = new Map();
      this.pages = [];
      this.extensions = this._loadExtensions();
      this.buffers = new Map();
      this.activePageId = null;

      this.viewX = null;
      this.laneY = new Map();
      this.xCursors = [];          // [t1, t2] in seconds (shared across lanes)
      this.yCursors = new Map();   // laneIdx -> [y1, y2]
      this.triggerRuntime = new Map(); // pageId -> runtime state
      this.plots = [];
      this.laneEls = []; // { cell, yBadge, xBadge, cursorLayer, nowLine, nowPill, hudFps, hudPts }

      this.generation = 0;
      this.streaming = false;
      this.renderEnabled = true;
      this.stageFocused = true;
      this.abortCtrl = null;
      this.dirty = false;
      this.rafId = 0;
      this.framesRendered = 0;
      this.lastFpsTs = performance.now();
      this.fpsValue = 0;
      this.lastSidebarEmitTs = 0;
      this.lastStatsEmitTs = 0;
      this._statsCache = null;
      this.fftPlot = null;
      this.fftEl = null;
      this.fftViewX = null;
      this.fftViewY = null;
      this.lastFftEmitTs = 0;
      this._fftAutoBeta = null;
      this.xyEl = null;
      this.xyBounds = null;
      this.xyHover = null;

      this.bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('axon-scope-sync') : null;
      if (this.bc) {
        this.bc.onmessage = (ev) => this._handleBroadcast(ev.data);
      }

      this._loadPersistedPages();
      this._initResizeObserver();
      this._initContextMenuEvents();
      this.sidebarToggleBtn?.addEventListener('click', () => {
        const p = this.activePage();
        if (p) this.updatePageSetting({ showSidebar: !p.showSidebar });
      });
      this.recToggleBtn?.addEventListener('click', () => {
        this.toggleRecording();
      });
      this.trigBadgeBtn?.addEventListener('click', () => {
        this.armTrigger();
      });

      this._tick = this._tick.bind(this);
      this.rafId = requestAnimationFrame(this._tick);
    }

    palette() {
      return document.documentElement.dataset.theme === 'light' ? TRACE_COLORS_LIGHT : TRACE_COLORS_DARK;
    }

    colorForSlot(path) {
      const pal = this.palette();
      const idx = this.slots.indexOf(path);
      if (idx >= 0) return pal[idx % pal.length];
      if (String(path).startsWith('math:')) {
        const p = this.activePage();
        const mIdx = (p?.mathChannels || []).findIndex((m) => `math:${m.id}` === path);
        return pal[(this.slots.length + Math.max(0, mIdx)) % pal.length];
      }
      return pal[0];
    }

    setSymbolMeta(symbols) {
      this.symbolMeta.clear();
      if (Array.isArray(symbols)) {
        for (const s of symbols) {
          if (s?.path) this.symbolMeta.set(s.path, { type: s.type, enum_map: s.enum_map || null });
        }
      }
      this._renderRightSidebar();
    }

    setBlackboxState(bb) {
      this.blackboxState = bb || null;
    }

    formatChannelValue(path, v) {
      if (v == null || !Number.isFinite(v)) return '—';
      const meta = this.symbolMeta.get(path);
      if (meta?.enum_map) {
        const key = String(Math.round(v));
        if (Object.prototype.hasOwnProperty.call(meta.enum_map, key)) {
          return `${meta.enum_map[key]} (${key})`;
        }
      }
      return fmtVal(v);
    }

    formatChannelTooltip(path, v) {
      if (String(path).startsWith('math:')) {
        const p = this.activePage();
        const mc = (p?.mathChannels || []).find((m) => `math:${m.id}` === path);
        return mc ? `${mc.name} = ${mc.expr}` : path;
      }
      const meta = this.symbolMeta.get(path);
      if (meta && Number.isFinite(v) && ['int8', 'uint8', 'int16', 'uint16', 'int32', 'uint32'].includes(meta.type)) {
        const iv = Math.round(v) >>> 0;
        const bits = [];
        for (let b = 0; b < 32; b += 1) {
          if ((iv >>> b) & 1) bits.push(b);
        }
        const bitTxt = bits.length ? `bits[${bits.slice(0, 8).join(',')}${bits.length > 8 ? ',…' : ''}]` : 'bits[]';
        return `${path} · 0x${iv.toString(16).toUpperCase()} · ${bitTxt}`;
      }
      return path;
    }

    allChannelPaths(page = this.activePage()) {
      const maths = (page?.mathChannels || []).map((m) => `math:${m.id}`);
      return [...this.slots, ...maths];
    }

    channelShortLabel(page, path) {
      if (String(path).startsWith('math:')) {
        const list = page?.mathChannels || [];
        const idx = list.findIndex((m) => `math:${m.id}` === path);
        return idx >= 0 ? `M${idx} ${list[idx].name}` : path;
      }
      const idx = this.slots.indexOf(path);
      return `CH${idx >= 0 ? idx : ''} ${String(path).split('.').pop()}`;
    }

    _themeColors() {
      const light = document.documentElement.dataset.theme === 'light';
      return light
        ? { axis: '#646B7D', grid: 'rgba(15, 23, 42, 0.075)' }
        : { axis: '#8A90A2', grid: 'rgba(255, 255, 255, 0.065)' };
    }

    /* ==================== Multi-Page & N-Lane Normalization ==================== */
    _normalizePage(raw, idx) {
      const base = defaultPageConfig(idx + 1);
      const p = { ...base, ...raw };
      const laneCount = Math.min(8, Math.max(1, Number(p.laneCount) || 1));
      p.laneCount = laneCount;
      let lanes = Array.isArray(p.lanes) ? p.lanes.map((arr) => (Array.isArray(arr) ? [...arr] : [])) : [];
      if (!lanes.length && Array.isArray(p.channels)) lanes = [[...p.channels]];
      while (lanes.length < laneCount) lanes.push([]);
      p.lanes = lanes.slice(0, laneCount);
      p.activeLane = Math.min(laneCount - 1, Math.max(0, Number(p.activeLane) || 0));
      p.baselineRatio = Math.min(1.0, Math.max(0.5, Number(p.baselineRatio) || 0.88));
      if (!['line', 'points', 'line_points'].includes(p.plotMode)) p.plotMode = 'line';
      p.statsEnabled = !!p.statsEnabled;
      p.statsLive = !!p.statsLive;
      if (!Array.isArray(p.statsRange) || p.statsRange.length !== 2 || !Number.isFinite(p.statsRange[0]) || !Number.isFinite(p.statsRange[1])) {
        p.statsRange = null;
      }
      const tr = { ...defaultTriggerConfig(), ...(p.trigger && typeof p.trigger === 'object' ? p.trigger : {}) };
      tr.enabled = !!tr.enabled;
      if (!['single', 'normal', 'auto'].includes(tr.mode)) tr.mode = 'single';
      if (!['rising', 'falling', 'both'].includes(tr.edge)) tr.edge = 'rising';
      tr.level = Number.isFinite(Number(tr.level)) ? Number(tr.level) : 0;
      tr.hysteresis = Math.max(0, Number.isFinite(Number(tr.hysteresis)) ? Number(tr.hysteresis) : 0);
      tr.preRatio = Math.min(0.85, Math.max(0.05, Number(tr.preRatio) || 0.2));
      tr.holdoffMs = Math.max(0, Number.isFinite(Number(tr.holdoffMs)) ? Number(tr.holdoffMs) : 100);
      p.trigger = tr;
      p.coordMode = p.coordMode === 'xy' ? 'xy' : 'yt';
      p.xyXChannel = typeof p.xyXChannel === 'string' && p.xyXChannel ? p.xyXChannel : null;
      p.xyEqualAspect = !!p.xyEqualAspect;
      const ft = { ...defaultFftConfig(), ...(p.fft && typeof p.fft === 'object' ? p.fft : {}) };
      ft.enabled = !!ft.enabled;
      if (![256, 512, 1024, 2048, 4096].includes(Number(ft.size))) ft.size = 1024;
      else ft.size = Number(ft.size);
      if (!['hann', 'hamming', 'blackman', 'rect', 'kaiser_auto', 'kaiser'].includes(ft.window)) ft.window = 'hann';
      ft.kaiserBeta = Math.min(14, Math.max(0, Number.isFinite(Number(ft.kaiserBeta)) ? Number(ft.kaiserBeta) : 5.0));
      ft.scale = ft.scale === 'db' ? 'db' : 'linear';
      ft.removeDc = ft.removeDc !== false;
      p.fft = ft;
      p.mathChannels = Array.isArray(p.mathChannels)
        ? p.mathChannels.filter((m) => m && typeof m.id === 'string' && typeof m.name === 'string' && typeof m.expr === 'string')
        : [];
      return p;
    }

    _loadPersistedPages() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed.pages) && parsed.pages.length) {
            this.pages = parsed.pages.map((p, idx) => this._normalizePage(p, idx));
            this.activePageId = this.pages.some((p) => p.id === parsed.activePageId)
              ? parsed.activePageId
              : this.pages[0].id;
          }
        }
      } catch {}
      if (!this.pages.length) {
        const p1 = defaultPageConfig(1, [], true);
        p1._autoSeed = true;
        this.pages = [p1];
        this.activePageId = p1.id;
      }
      for (const p of this.pages) {
        this.buffers.set(p.id, new ScopePageBuffer(p.maxPoints));
      }
    }

    _savePages(broadcast = true) {
      const payload = {
        activePageId: this.activePageId,
        pages: this.pages.map(({ _autoSeed, ...rest }) => rest),
      };
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(payload)); } catch {}
      if (broadcast && this.bc) {
        this.bc.postMessage({ type: 'pages-sync', payload });
      }
    }

    _loadExtensions() {
      try {
        const raw = localStorage.getItem(EXT_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') {
            return {
              xy: !!parsed.xy,
              fft: !!parsed.fft,
              math: !!parsed.math,
              stats: !!parsed.stats,
              trigger: !!parsed.trigger,
            };
          }
        }
      } catch {}
      return { ...DEFAULT_EXTENSIONS };
    }

    getExtensions() {
      return { ...this.extensions };
    }

    setExtensions(patch, broadcast = true) {
      this.extensions = {
        xy: patch.xy !== undefined ? !!patch.xy : this.extensions.xy,
        fft: patch.fft !== undefined ? !!patch.fft : this.extensions.fft,
        math: patch.math !== undefined ? !!patch.math : this.extensions.math,
        stats: patch.stats !== undefined ? !!patch.stats : this.extensions.stats,
        trigger: patch.trigger !== undefined ? !!patch.trigger : this.extensions.trigger,
      };
      try { localStorage.setItem(EXT_STORAGE_KEY, JSON.stringify(this.extensions)); } catch {}
      if (broadcast && this.bc) {
        this.bc.postMessage({ type: 'extensions-sync', payload: this.extensions });
      }
      return this.getExtensions();
    }

    _handleBroadcast(msg) {
      if (msg?.type === 'extensions-sync' && msg.payload) {
        this.setExtensions(msg.payload, false);
        return;
      }
      if (!msg || msg.type !== 'pages-sync' || !msg.payload) return;
      const incoming = msg.payload;
      if (!Array.isArray(incoming.pages) || !incoming.pages.length) return;
      const prevRec = new Map(this.pages.map((p) => [p.id, !!p.recording]));
      const nextPages = incoming.pages.map((p, i) => this._normalizePage(p, i));
      const nextIds = new Set(nextPages.map((p) => p.id));
      for (const id of [...this.buffers.keys()]) {
        if (!nextIds.has(id)) this.buffers.delete(id);
      }
      for (const p of nextPages) {
        let buf = this.buffers.get(p.id);
        if (!buf) {
          buf = new ScopePageBuffer(p.maxPoints);
          this.buffers.set(p.id, buf);
        } else if (buf.capacity !== p.maxPoints) {
          buf.resize(p.maxPoints);
        } else if (prevRec.get(p.id) && !p.recording && buf.count > 0) {
          buf.needsGap = true;
        }
        buf.ensureChannels(this.slots);
      }
      this.pages = nextPages;
      if (!this.pages.some((p) => p.id === this.activePageId)) {
        this.activePageId = incoming.activePageId || this.pages[0].id;
      }
      this._rebuildPlots();
      this.renderPageTabs();
      this._renderRightSidebar();
      this.onPagesChange();
      this.dirty = true;
    }

    activePage() {
      return this.pages.find((p) => p.id === this.activePageId) || this.pages[0];
    }

    activeBuffer() {
      const p = this.activePage();
      return p ? this.buffers.get(p.id) : null;
    }

    activeLaneIndex() {
      const p = this.activePage();
      return p ? Math.min(p.laneCount - 1, Math.max(0, p.activeLane || 0)) : 0;
    }

    selectLane(laneIdx) {
      const p = this.activePage();
      if (!p) return;
      const clamped = Math.min(p.laneCount - 1, Math.max(0, Number(laneIdx) || 0));
      if (p.activeLane === clamped) return;
      p.activeLane = clamped;
      this.laneEls.forEach((item, idx) => {
        item.cell.classList.toggle('is-active-lane', p.laneCount > 1 && idx === clamped);
      });
      this._savePages(false);
      this.onPagesChange();
    }

    setLaneCount(n) {
      const p = this.activePage();
      if (!p) return;
      const count = Math.min(8, Math.max(1, Math.floor(Number(n) || 1)));
      if (count === p.laneCount) return;
      const seedChannels = p.lanes[0]?.length ? [...p.lanes[0]] : [...this.slots];
      while (p.lanes.length < count) {
        p.lanes.push([...seedChannels]);
      }
      p.lanes = p.lanes.slice(0, count);
      p.laneCount = count;
      p.activeLane = Math.min(p.activeLane, count - 1);
      this.laneY.clear();
      for (const k of [...this.yCursors.keys()]) {
        if (k >= count) this.yCursors.delete(k);
      }
      this._savePages(true);
      this._rebuildPlots();
      this._renderRightSidebar();
      this.onPagesChange();
      this.dirty = true;
    }

    addPage() {
      const idx = this.pages.length + 1;
      const page = defaultPageConfig(idx, this.slots, true);
      const buf = new ScopePageBuffer(page.maxPoints);
      buf.ensureChannels(this.slots);
      this.pages.push(page);
      this.buffers.set(page.id, buf);
      this.selectPage(page.id);
      this._savePages(true);
      return page;
    }

    removePage(pageId) {
      if (this.pages.length <= 1) return;
      const idx = this.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return;
      this.pages.splice(idx, 1);
      this.buffers.delete(pageId);
      if (this.activePageId === pageId) {
        this.activePageId = this.pages[Math.max(0, idx - 1)].id;
        this.viewX = null;
        this.laneY.clear();
        this.xCursors = [];
        this.yCursors.clear();
      }
      this._savePages(true);
      this._rebuildPlots();
      this.renderPageTabs();
      this._renderRightSidebar();
      this.onPagesChange();
      this.dirty = true;
    }

    renamePage(pageId, newName) {
      const p = this.pages.find((item) => item.id === pageId);
      const clean = String(newName || '').trim().slice(0, 24);
      if (!p || !clean) return;
      p.name = clean;
      this._savePages(true);
      this.renderPageTabs();
      this.onPagesChange();
    }

    selectPage(pageId) {
      if (!this.pages.some((p) => p.id === pageId)) return;
      this.activePageId = pageId;
      this.viewX = null;
      this.laneY.clear();
      this.xCursors = [];
      this.yCursors.clear();
      this._savePages(false);
      this._rebuildPlots();
      this.renderPageTabs();
      this._renderRightSidebar();
      this.onPagesChange();
      this.dirty = true;
    }

    /* ==================== Channel Assignment (Per Lane on Active Page) ==================== */
    setSlots(slotPaths, generation) {
      this.expectedGeneration = generation;
      const next = Array.isArray(slotPaths) ? [...slotPaths] : [];
      const prevSet = new Set(this.slots);
      const changed = next.length !== this.slots.length || next.some((s, i) => s !== this.slots[i]);
      if (!changed) return;

      const added = next.filter((p) => !prevSet.has(p));
      this.slots = next;

      for (const page of this.pages) {
        const allowed = new Set(this.allChannelPaths(page));
        for (let i = 0; i < page.lanes.length; i += 1) {
          page.lanes[i] = page.lanes[i].filter((c) => allowed.has(c));
        }
        if (page._autoSeed && next.length && !page.lanes[0].length) {
          page.lanes[0] = [...next];
          delete page._autoSeed;
        } else if (page.id === this.activePageId && added.length) {
          const lane = page.lanes[page.activeLane] || page.lanes[0];
          for (const a of added) {
            if (!lane.includes(a)) lane.push(a);
          }
        }
        const buf = this.buffers.get(page.id);
        if (buf) buf.ensureChannels(this.allChannelPaths(page));
      }

      this._savePages(true);
      this._rebuildPlots();
      this._renderRightSidebar();
      this.onPagesChange();
      this.dirty = true;
    }

    laneChannels(page, laneIdx) {
      const list = page?.lanes?.[laneIdx] || [];
      return this.allChannelPaths(page).filter((s) => list.includes(s));
    }

    pageAllSelectedChannels(page = this.activePage()) {
      if (!page) return [];
      const union = new Set();
      for (const lane of page.lanes) {
        for (const ch of lane) union.add(ch);
      }
      return this.allChannelPaths(page).filter((s) => union.has(s));
    }

    isChannelOnActivePage(path) {
      const p = this.activePage();
      if (!p) return false;
      const lane = p.lanes[this.activeLaneIndex()] || [];
      return lane.includes(path);
    }

    activePageSelectedChannels() {
      const p = this.activePage();
      return p ? this.laneChannels(p, this.activeLaneIndex()) : [];
    }

    toggleChannelOnLane(path, laneIdx = this.activeLaneIndex()) {
      const p = this.activePage();
      if (!p || !this.allChannelPaths(p).includes(path)) return;
      const lane = p.lanes[laneIdx];
      if (!lane) return;
      const idx = lane.indexOf(path);
      if (idx >= 0) lane.splice(idx, 1);
      else lane.push(path);
      this._savePages(true);
      this._rebuildPlots();
      this._renderRightSidebar();
      this.onPagesChange();
      this.dirty = true;
    }

    toggleChannelOnActivePage(path) {
      this.toggleChannelOnLane(path, this.activeLaneIndex());
    }

    toggleAllOnLane(laneIdx = this.activeLaneIndex()) {
      const p = this.activePage();
      const all = this.allChannelPaths(p);
      if (!p || !all.length) return;
      if (this.laneChannels(p, laneIdx).length === all.length) {
        p.lanes[laneIdx] = [];
      } else {
        p.lanes[laneIdx] = [...all];
      }
      this._savePages(true);
      this._rebuildPlots();
      this._renderRightSidebar();
      this.onPagesChange();
      this.dirty = true;
    }

    _getMathRuntime(mc) {
      let rt = this._mathRuntime.get(mc.id);
      if (!rt || rt.expr !== mc.expr) {
        try {
          const compiled = compileMathExpr(mc.expr);
          rt = { expr: mc.expr, fn: compiled.fn, state: new Array(compiled.stateSize).fill(NaN), lastTime: NaN };
        } catch {
          rt = { expr: mc.expr, fn: null, state: [], lastTime: NaN };
        }
        this._mathRuntime.set(mc.id, rt);
      }
      return rt;
    }

    _recomputeMathForBuffer(page, buf) {
      if (!page || !buf || !page.mathChannels?.length) return;
      buf.ensureChannels(this.allChannelPaths(page));
      const slotCols = this.slots.map((s) => buf.cols.get(s));
      const scratch = new Float32Array(this.slots.length);
      for (const mc of page.mathChannels) {
        const mPath = `math:${mc.id}`;
        const out = buf.cols.get(mPath);
        if (!out) continue;
        this._mathRuntime.delete(mc.id);
        const rt = this._getMathRuntime(mc);
        if (!rt.fn) { out.fill(NaN); continue; }
        let lastVal = NaN;
        for (let i = 0; i < buf.count; i += 1) {
          const pos = buf.linearIndex(i);
          const tSec = buf.times[pos];
          const dt = Number.isFinite(rt.lastTime) ? (tSec - rt.lastTime) : 0;
          rt.lastTime = tSec;
          for (let c = 0; c < slotCols.length; c += 1) scratch[c] = slotCols[c] ? slotCols[c][pos] : NaN;
          const v = rt.fn(scratch, dt, rt.state);
          out[pos] = Number.isFinite(v) ? v : NaN;
          if (Number.isFinite(v)) lastVal = v;
        }
        if (Number.isFinite(lastVal)) this.latestValues.set(mPath, lastVal);
      }
    }

    addMathChannel(name, expr, laneIdx = this.activeLaneIndex()) {
      const p = this.activePage();
      if (!p) return;
      compileMathExpr(expr);
      const id = `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
      const mc = { id, name: String(name || 'Math').trim().slice(0, 20), expr: String(expr).trim() };
      p.mathChannels.push(mc);
      const mPath = `math:${id}`;
      const lane = p.lanes[laneIdx] || p.lanes[0];
      if (lane && !lane.includes(mPath)) lane.push(mPath);
      const buf = this.buffers.get(p.id);
      if (buf) this._recomputeMathForBuffer(p, buf);
      this._savePages(true);
      this._rebuildPlots();
      this._renderRightSidebar();
      this.onPagesChange();
      this.dirty = true;
      this.onAction('toast', `已添加虚拟通道 ${mc.name} = ${mc.expr}`);
    }

    removeMathChannel(id) {
      const p = this.activePage();
      if (!p) return;
      p.mathChannels = (p.mathChannels || []).filter((m) => m.id !== id);
      const mPath = `math:${id}`;
      for (const lane of p.lanes) {
        const idx = lane.indexOf(mPath);
        if (idx >= 0) lane.splice(idx, 1);
      }
      this._mathRuntime.delete(id);
      this.latestValues.delete(mPath);
      const buf = this.buffers.get(p.id);
      if (buf) buf.ensureChannels(this.allChannelPaths(p));
      this._savePages(true);
      this._rebuildPlots();
      this._renderRightSidebar();
      this.onPagesChange();
      this.dirty = true;
    }

    _promptAddMathChannel(laneIdx) {
      const ans = window.prompt('输入虚拟通道（格式：名称 = 表达式，支持 CH0..CHn, +-*/^, abs, sqrt, sin, cos, diff, lpf）：', 'err = CH0 - CH1');
      if (!ans || !ans.trim()) return;
      let name = 'math';
      let expr = ans.trim();
      const eq = expr.indexOf('=');
      if (eq > 0) {
        name = expr.slice(0, eq).trim() || 'math';
        expr = expr.slice(eq + 1).trim();
      }
      try {
        this.addMathChannel(name, expr, laneIdx);
      } catch (err) {
        this.onAction('toast', `表达式错误：${err.message}`);
      }
    }

    toggleAllOnActivePage() {
      this.toggleAllOnLane(this.activeLaneIndex());
    }

    /* ==================== Controls ==================== */
    toggleRecording(pageId = this.activePageId) {
      const p = this.pages.find((item) => item.id === pageId);
      if (!p) return;
      p.recording = !p.recording;
      if (!p.recording) {
        const b = this.buffers.get(p.id);
        if (b && b.count > 0) b.needsGap = true;
      }
      this._savePages(true);
      this.renderPageTabs();
      this.onPagesChange();
    }

    toggleFreeze() {
      const p = this.activePage();
      if (!p) return;
      p.autoScroll = !p.autoScroll;
      if (p.autoScroll) this.viewX = null;
      else this.viewX = this._currentXBounds();
      this._savePages(false);
      this.dirty = true;
      this.renderPageTabs();
    }

    resetActiveView() {
      const p = this.activePage();
      if (!p) return;
      p.autoScroll = true;
      p.dynamicY = true;
      this.viewX = null;
      this.laneY.clear();
      this.xyBounds = null;
      this.fftViewX = null;
      this.fftViewY = null;
      this._savePages(false);
      this.dirty = true;
      this.renderPageTabs();
    }

    autoFitYOnce(targetLane = null) {
      const p = this.activePage();
      if (!p) return;
      p.dynamicY = false;
      this.plots.forEach((u, idx) => {
        if (targetLane != null && idx !== targetLane) return;
        const yScale = u.scales.y;
        if (yScale && Number.isFinite(yScale.min) && Number.isFinite(yScale.max)) {
          this.laneY.set(idx, [yScale.min, yScale.max]);
        }
      });
      this._savePages(false);
      this.dirty = true;
    }

    clearActivePage() {
      const buf = this.activeBuffer();
      if (buf) buf.clear();
      this.viewX = null;
      this.laneY.clear();
      this.xCursors = [];
      this.yCursors.clear();
      const p = this.activePage();
      if (p) this.triggerRuntime.delete(p.id);
      this.dirty = true;
      this._syncTrigBadge();
    }

    _getTriggerState(page) {
      if (!page) return null;
      let rt = this.triggerRuntime.get(page.id);
      if (!rt) {
        rt = {
          state: page.trigger?.enabled ? 'armed' : 'off',
          lastVal: NaN,
          lastTime: NaN,
          riseReady: false,
          fallReady: false,
          trigTime: null,
          captureEndTime: null,
          lastTriggerTime: NaN,
        };
        this.triggerRuntime.set(page.id, rt);
      }
      return rt;
    }

    _resolveTriggerChannel(page) {
      if (!page) return null;
      const selected = this.pageAllSelectedChannels(page);
      if (page.trigger?.channel && selected.includes(page.trigger.channel)) return page.trigger.channel;
      return selected[0] || this.slots[0] || null;
    }

    armTrigger(pageId = this.activePageId, silent = false) {
      const p = this.pages.find((item) => item.id === pageId);
      if (!p) return false;
      if (!p.trigger.enabled) p.trigger.enabled = true;
      const rt = this._getTriggerState(p);
      rt.state = 'armed';
      rt.lastVal = NaN;
      rt.lastTime = NaN;
      rt.riseReady = false;
      rt.fallReady = false;
      rt.trigTime = null;
      rt.captureEndTime = null;
      rt.lastTriggerTime = NaN;
      p.recording = true;
      p.autoScroll = true;
      this.viewX = null;
      this._savePages(true);
      this.renderPageTabs();
      this._syncTrigBadge();
      this.dirty = true;
      if (!silent) this.onAction('toast', `触发已就绪 (${p.trigger.mode.toUpperCase()} · 待机中)`);
      return true;
    }

    updateTrigger(patch) {
      const p = this.activePage();
      if (!p) return;
      const prevEnabled = !!p.trigger.enabled;
      Object.assign(p.trigger, patch);
      const rt = this._getTriggerState(p);
      if (!p.trigger.enabled) {
        rt.state = 'off';
        rt.trigTime = null;
        rt.captureEndTime = null;
      } else if (!prevEnabled || patch.mode !== undefined || patch.edge !== undefined || patch.channel !== undefined) {
        rt.state = 'armed';
        rt.lastVal = NaN;
        rt.lastTime = NaN;
        rt.riseReady = false;
        rt.fallReady = false;
        rt.trigTime = null;
        rt.captureEndTime = null;
        rt.lastTriggerTime = NaN;
        if (!p.recording) p.recording = true;
        p.autoScroll = true;
        this.viewX = null;
      }
      this._savePages(true);
      this.renderPageTabs();
      this._syncTrigBadge();
      this.dirty = true;
    }

    _syncTrigBadge() {
      if (!this.trigBadgeBtn) return;
      const p = this.activePage();
      const cfg = p?.trigger;
      if (!cfg?.enabled) {
        this.trigBadgeBtn.classList.add('hidden');
        return;
      }
      const rt = this._getTriggerState(p);
      const st = rt?.state || 'armed';
      this.trigBadgeBtn.classList.remove('hidden', 'is-armed', 'is-capturing', 'is-triggered');
      const edgeGlyph = cfg.edge === 'rising' ? '↑' : cfg.edge === 'falling' ? '↓' : '↕';
      if (st === 'triggered') {
        this.trigBadgeBtn.classList.add('is-triggered');
        this.trigBadgeBtn.textContent = `⚡ TRIG DONE (${edgeGlyph}) · Re-Arm`;
        this.trigBadgeBtn.title = '已触发锁定，点击或按 T 重新待机触发';
      } else if (st === 'capturing') {
        this.trigBadgeBtn.classList.add('is-capturing');
        this.trigBadgeBtn.textContent = `⚡ TRIG CAPT (${edgeGlyph})`;
        this.trigBadgeBtn.title = '已命中边沿，正在采满触发后窗口…';
      } else {
        this.trigBadgeBtn.classList.add('is-armed');
        this.trigBadgeBtn.textContent = `⚡ TRIG WAIT (${edgeGlyph})`;
        this.trigBadgeBtn.title = '等待满足边沿条件（点击或按 T 重置待机）';
      }
    }

    clearXCursors() {
      this.xCursors = [];
      this.dirty = true;
    }

    clearYCursors(laneIdx = null) {
      if (laneIdx == null) this.yCursors.clear();
      else this.yCursors.delete(laneIdx);
      this.dirty = true;
    }

    updatePageSetting(patch) {
      const p = this.activePage();
      if (!p) return;
      const prevMax = p.maxPoints;
      Object.assign(p, patch);
      if (patch.maxPoints && patch.maxPoints !== prevMax) {
        const buf = this.buffers.get(p.id);
        if (buf) {
          buf.resize(p.maxPoints);
          buf.ensureChannels(this.slots);
        }
      }
      if (patch.autoScroll) this.viewX = null;
      if (patch.dynamicY) this.laneY.clear();
      if (patch.statsEnabled === true && !p.statsRange) {
        const [x0, x1] = this._currentXBounds();
        const span = Math.max(0.01, x1 - x0);
        p.statsRange = [x0 + span * 0.25, x0 + span * 0.75];
      }
      if (patch.statsEnabled === false) this._statsCache = null;
      if (patch.statsEnabled || patch.statsChannel !== undefined || patch.statsRange !== undefined) {
        this._statsCache = this._computeStats(p, this.activeLaneIndex());
      }
      this._savePages(true);
      if (patch.plotMode !== undefined || patch.coordMode !== undefined) {
        this.xyBounds = null;
        this.fftViewX = null;
        this.fftViewY = null;
        this._rebuildPlots();
      }
      this.renderPageTabs();
      this._renderRightSidebar();
      this._resizePlotsToHost();
      this.dirty = true;
    }

    updateFft(patch) {
      const p = this.activePage();
      if (!p) return;
      const prevEnabled = !!p.fft.enabled;
      Object.assign(p.fft, patch);
      this.fftViewX = null;
      this.fftViewY = null;
      this.lastFftEmitTs = 0;
      this._fftAutoBeta = null;
      this._savePages(true);
      if (prevEnabled !== !!p.fft.enabled || patch.scale !== undefined) {
        this._rebuildPlots();
      }
      this.dirty = true;
    }

    _resolveXyXChannel(page) {
      if (!page) return null;
      const sel = this.pageAllSelectedChannels(page);
      if (page.xyXChannel && sel.includes(page.xyXChannel)) return page.xyXChannel;
      return sel[0] || this.slots[0] || null;
    }

    refreshTheme() {
      this._rebuildPlots();
      this._renderRightSidebar();
      this.dirty = true;
    }

    /* ==================== Right-Side Collapsible Read-Only Legend & Live Values ==================== */
    _renderRightSidebar() {
      if (!this.sidebarEl || !this.sidebarListEl) return;
      const p = this.activePage();
      const show = !!p?.showSidebar;
      this.sidebarEl.classList.toggle('collapsed', !show);
      if (this.sidebarToggleBtn) {
        this.sidebarToggleBtn.classList.toggle('is-active', show);
        this.sidebarToggleBtn.title = show ? '折叠右侧实时数值栏' : '展开右侧实时数值栏';
      }
      if (!show) return;

      const list = this.allChannelPaths(p);
      const activeSet = new Set(this.pageAllSelectedChannels(p));
      if (!list.length) {
        this.sidebarListEl.innerHTML = '<div class="sv-empty">暂无通道</div>';
        return;
      }
      this.sidebarListEl.innerHTML = list.map((path) => {
        const color = this.colorForSlot(path);
        const onPage = activeSet.has(path);
        const label = this.channelShortLabel(p, path);
        const val = this.latestValues.get(path);
        return `<div class="sv-row ${onPage ? '' : 'is-dim'}" title="${escHtml(this.formatChannelTooltip(path, val))}" data-sv-row="${escHtml(path)}">
          <span class="sv-name" style="color:${color}"><i class="sv-wave" style="background:${color}"></i><span>${escHtml(label)}</span></span>
          <span class="sv-val" style="color:${color}" data-sv-path="${escHtml(path)}">${escHtml(this.formatChannelValue(path, val))}</span>
        </div>`;
      }).join('');
    }

    _updateSidebarValues() {
      if (!this.sidebarListEl || this.sidebarEl?.classList.contains('collapsed')) return;
      this.sidebarListEl.querySelectorAll('[data-sv-path]').forEach((el) => {
        const path = el.dataset.svPath;
        const v = this.latestValues.get(path);
        if (v !== undefined) {
          el.textContent = this.formatChannelValue(path, v);
          const row = el.closest('[data-sv-row]');
          if (row) row.title = this.formatChannelTooltip(path, v);
        }
      });
    }

    /* ==================== Page Tabs Rendering ==================== */
    renderPageTabs() {
      if (!this.tabsHost) return;
      const html = this.pages.map((p) => {
        const active = this.stageFocused && p.id === this.activePageId;
        const paused = !p.recording || !p.autoScroll;
        return `<div class="scope-page-tab ${active ? 'active' : ''}" data-page-id="${escHtml(p.id)}" title="单击切换 · 双击重命名 · 圆点控制本页记录">
          <span class="page-rec-dot ${!p.recording ? 'is-stopped' : paused ? 'is-paused' : ''}" data-page-rec="${escHtml(p.id)}" title="${p.recording ? '本页正在记录（点击暂停）' : '本页已停止记录（点击恢复）'}"></span>
          <span class="page-title">${escHtml(p.name)}</span>
          ${this.pages.length > 1 ? `<button type="button" class="page-close" data-page-close="${escHtml(p.id)}" aria-label="关闭 ${escHtml(p.name)}">×</button>` : ''}
        </div>`;
      }).join('') + `<button type="button" class="scope-page-add" data-page-add="1" title="新建示波标签页 (Page)">＋</button>`;

      this.tabsHost.innerHTML = html;

      this.tabsHost.querySelectorAll('[data-page-id]').forEach((el) => {
        const pid = el.dataset.pageId;
        el.onclick = (e) => {
          if (e.target.closest('[data-page-close]') || e.target.closest('[data-page-rec]')) return;
          this.selectPage(pid);
          this.onAction('focus-scope-tab');
        };
        el.ondblclick = (e) => {
          if (e.target.closest('button')) return;
          this._startInlineTabRename(el, pid);
        };
      });

      this.tabsHost.querySelectorAll('[data-page-rec]').forEach((dot) => {
        dot.onclick = (e) => {
          e.stopPropagation();
          this.toggleRecording(dot.dataset.pageRec);
        };
      });

      this.tabsHost.querySelectorAll('[data-page-close]').forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          this.removePage(btn.dataset.pageClose);
        };
      });

      this.tabsHost.querySelector('[data-page-add]')?.addEventListener('click', () => {
        this.addPage();
        this.onAction('focus-scope-tab');
      });

      this._syncRecToggleBtn();
      this._syncTrigBadge();
    }

    _syncRecToggleBtn() {
      if (!this.recToggleBtn) return;
      const p = this.activePage();
      const rec = !!p?.recording;
      this.recToggleBtn.classList.toggle('is-recording', rec);
      this.recToggleBtn.classList.toggle('is-stopped', !rec);
      this.recToggleBtn.setAttribute('aria-pressed', String(rec));
      this.recToggleBtn.title = rec
        ? `停止 ${p?.name || '当前页'} 绘图记录`
        : `开启 ${p?.name || '当前页'} 绘图记录`;
      this.recToggleBtn.innerHTML = rec
        ? '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="2.5" width="3.5" height="11" rx="0.8"/><rect x="9" y="2.5" width="3.5" height="11" rx="0.8"/></svg>'
        : '<svg viewBox="0 0 16 16" aria-hidden="true"><polygon points="4,2.5 13.5,8 4,13.5"/></svg>';
    }

    _startInlineTabRename(tabEl, pageId) {
      const titleEl = tabEl.querySelector('.page-title');
      const page = this.pages.find((p) => p.id === pageId);
      if (!titleEl || !page) return;
      const input = document.createElement('input');
      input.className = 'page-rename-input';
      input.value = page.name;
      input.maxLength = 24;
      titleEl.replaceWith(input);
      input.focus();
      input.select();
      const commit = () => this.renamePage(pageId, input.value || page.name);
      input.onblur = commit;
      input.onkeydown = (ev) => {
        if (ev.key === 'Enter') input.blur();
        else if (ev.key === 'Escape') { input.value = page.name; input.blur(); }
      };
    }

    /* ==================== Cascading Right-Click Menu (Image 1 Style) ==================== */
    _initContextMenuEvents() {
      if (!this.host || !this.menuEl) return;
      this.host.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const cell = e.target.closest('.scope-lane-cell');
        const laneIdx = cell ? Number(cell.dataset.laneIdx || 0) : this.activeLaneIndex();
        this.selectLane(laneIdx);
        this._openContextMenu(e.clientX, e.clientY, laneIdx);
      });
      document.addEventListener('pointerdown', (e) => {
        if (!this.menuEl.classList.contains('hidden') && !this.menuEl.contains(e.target)) {
          this.menuEl.classList.add('hidden');
        }
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') this.menuEl.classList.add('hidden');
      });
    }

    _openContextMenu(clientX, clientY, laneIdx, activeSub = '') {
      const p = this.activePage();
      if (!p || !this.menuEl) return;
      const safeLane = Math.min(p.laneCount - 1, Math.max(0, laneIdx));
      const laneSelected = new Set(p.lanes[safeLane] || []);
      const allChs = this.allChannelPaths(p);
      const allSelected = allChs.length > 0 && laneSelected.size >= allChs.length;
      const ck = (cond) => `<span class="cm-ck">${cond ? '✓' : ''}</span>`;
      const rd = (cond) => `<span class="cm-ck">${cond ? '●' : '○'}</span>`;

      const channelItems = allChs.length
        ? `<button type="button" class="cm-all-btn ${allSelected ? 'is-all' : ''}" data-cm-ch-all="1">All</button><div class="cm-sep"></div>` +
          allChs.map((path) => {
            const on = laneSelected.has(path);
            const col = this.colorForSlot(path);
            return `<button type="button" data-cm-ch="${escHtml(path)}">${ck(on)}<i class="cm-dot" style="background:${col}"></i><span>${escHtml(this.channelShortLabel(p, path))}</span></button>`;
          }).join('')
        : '<div class="cm-empty">请先在左栏添加通道</div>';

      const subCls = (key) => `cm-item has-sub${activeSub === key ? ' is-open' : ''}`;
      const ext = this.extensions || DEFAULT_EXTENSIONS;

      const coordMenuHtml = ext.xy ? `
          <div class="${subCls('coord')}" data-cm-sub="coord">
            ${menuSvg('xy')}<span>坐标模式 (${p.coordMode.toUpperCase()})</span><i class="cm-arrow">›</i>
            <div class="cm-submenu">
              <button type="button" data-cm-coord="yt">${rd(p.coordMode === 'yt')}YT 时域图</button>
              <button type="button" data-cm-coord="xy">${rd(p.coordMode === 'xy')}XY 相图 / 轨迹</button>
              <div class="cm-sep"></div>
              <button type="button" data-cm="toggle-xy-aspect">${ck(p.xyEqualAspect)}<span>XY 等比例锁定 (1:1)</span></button>
              <div class="cm-sep"></div>
              <div class="cm-sub-head">XY 模式 X 通道源</div>
              ${(this.pageAllSelectedChannels(p).length
                ? this.pageAllSelectedChannels(p).map((pth) => {
                    const chIdx = this.slots.indexOf(pth);
                    const activeX = this._resolveXyXChannel(p);
                    return `<button type="button" data-cm-xy-x="${escHtml(pth)}">${rd(activeX === pth)}<i class="cm-dot" style="background:${this.colorForSlot(pth)}"></i><span>CH${chIdx} ${escHtml(pth.split('.').pop())}</span></button>`;
                  }).join('')
                : '<div class="cm-empty">请先添加通道</div>')}
            </div>
          </div>` : '';

      const fftMenuHtml = ext.fft ? `
          <div class="${subCls('fft')}" data-cm-sub="fft">
            ${menuSvg('fft')}<span>FFT 频谱分析</span><i class="cm-arrow">›</i>
            <div class="cm-submenu">
              <button type="button" data-cm="toggle-fft">${ck(p.fft.enabled)}<span>${p.fft.enabled ? '隐藏 FFT 频谱图' : '显示 FFT 频谱图'}</span></button>
              <button type="button" data-cm="toggle-fft-dc">${ck(p.fft.removeDc)}<span>去除直流分量 (Remove DC)</span></button>
              <div class="cm-sep"></div>
              <div class="cm-sub-head">FFT 点数</div>
              ${[256, 512, 1024, 2048, 4096].map((sz) => `<button type="button" data-cm-fft-size="${sz}">${rd(p.fft.size === sz)}${sz} 点</button>`).join('')}
              <div class="cm-sep"></div>
              <div class="cm-sub-head">窗函数</div>
              ${[['kaiser_auto', 'Kaiser (自适应 β)'], ['hann', 'Hann (汉宁窗)'], ['hamming', 'Hamming (海明窗)'], ['blackman', 'Blackman'], ['rect', 'Rect (矩形窗)']].map(([w, lbl]) =>
                `<button type="button" data-cm-fft-win="${w}">${rd(p.fft.window === w)}${lbl}</button>`
              ).join('')}
              <button type="button" data-cm="fft-kaiser-beta">${rd(p.fft.window === 'kaiser')}<span>Kaiser 手动 β (${Number(p.fft.kaiserBeta ?? 5).toFixed(1)})…</span></button>
              <div class="cm-sep"></div>
              <div class="cm-sub-head">纵轴刻度</div>
              <button type="button" data-cm-fft-scale="linear">${rd(p.fft.scale === 'linear')}线性幅值 (Linear)</button>
              <button type="button" data-cm-fft-scale="db">${rd(p.fft.scale === 'db')}分贝 (dB)</button>
            </div>
          </div>` : '';

      const mathMenuHtml = ext.math ? `
          <div class="${subCls('math')}" data-cm-sub="math">
            ${menuSvg('math')}<span>虚拟通道 (Math)</span><i class="cm-arrow">›</i>
            <div class="cm-submenu">
              <button type="button" data-cm="math-add">${ck(false)}<span>＋ 新建数学表达式通道…</span></button>
              ${(p.mathChannels?.length
                ? '<div class="cm-sep"></div>' + p.mathChannels.map((m, mi) =>
                    `<button type="button" data-cm-math-del="${escHtml(m.id)}" title="${escHtml(m.expr)}"><span>× 删除 M${mi} ${escHtml(m.name)} (${escHtml(m.expr.slice(0, 14))})</span></button>`
                  ).join('')
                : '')}
            </div>
          </div>` : '';

      const statsMenuHtml = ext.stats ? `
          <div class="${subCls('stats')}" data-cm-sub="stats">
            ${menuSvg('stats')}<span>数据统计 (STA)</span><i class="cm-arrow">›</i>
            <div class="cm-submenu">
              <div class="cm-sub-head">Shift + 左键拖动框选/移动统计区</div>
              <button type="button" data-cm="toggle-stats">${ck(p.statsEnabled)}<span>${p.statsEnabled ? '隐藏统计看板' : '显示统计看板'}</span></button>
              <button type="button" data-cm="toggle-stats-live">${ck(p.statsLive)}<span>实时更新看板 (≤5Hz)</span></button>
              <button type="button" data-cm="refresh-stats">${ck(false)}<span>立即刷新统计</span></button>
              <div class="cm-sep"></div>
              <div class="cm-sub-head">统计通道</div>
              ${(this.laneChannels(p, safeLane).length
                ? this.laneChannels(p, safeLane).map((pth) => {
                    const chIdx = this.slots.indexOf(pth);
                    const activeCh = (p.statsChannel && this.laneChannels(p, safeLane).includes(p.statsChannel))
                      ? p.statsChannel
                      : this.laneChannels(p, safeLane)[0];
                    return `<button type="button" data-cm-stach="${escHtml(pth)}">${rd(activeCh === pth)}<i class="cm-dot" style="background:${this.colorForSlot(pth)}"></i><span>CH${chIdx} ${escHtml(pth.split('.').pop())}</span></button>`;
                  }).join('')
                : '<div class="cm-empty">本栏暂无通道</div>')}
            </div>
          </div>` : '';

      const triggerMenuHtml = ext.trigger ? `
          <div class="${subCls('trigger')}" data-cm-sub="trigger">
            ${menuSvg('trigger')}<span>边沿触发 (Trigger)</span><i class="cm-arrow">›</i>
            <div class="cm-submenu">
              <button type="button" data-cm="toggle-trig">${ck(p.trigger.enabled)}<span>开启边沿条件触发</span></button>
              <button type="button" data-cm="rearm-trig">${ck(false)}<span>重新待机触发 (Re-Arm)</span><kbd>T</kbd></button>
              <div class="cm-sep"></div>
              <div class="cm-sub-head">触发模式</div>
              <button type="button" data-cm-trig-mode="single">${rd(p.trigger.mode === 'single')}单次 (Single · 抓拍冻结)</button>
              <button type="button" data-cm-trig-mode="normal">${rd(p.trigger.mode === 'normal')}常规 (Normal · 稳态锁定)</button>
              <button type="button" data-cm-trig-mode="auto">${rd(p.trigger.mode === 'auto')}自动 (Auto · 超时滚屏)</button>
              <div class="cm-sep"></div>
              <div class="cm-sub-head">触发边沿</div>
              <button type="button" data-cm-trig-edge="rising">${rd(p.trigger.edge === 'rising')}上升沿 (↑ Rising)</button>
              <button type="button" data-cm-trig-edge="falling">${rd(p.trigger.edge === 'falling')}下降沿 (↓ Falling)</button>
              <button type="button" data-cm-trig-edge="both">${rd(p.trigger.edge === 'both')}双边沿 (↕ Both)</button>
              <div class="cm-sep"></div>
              <div class="cm-sub-head">电平 (${fmtVal(p.trigger.level)}) · 拖拽画布橙线可调</div>
              <button type="button" data-cm="trig-level-input">${ck(false)}<span>手动输入触发电平…</span></button>
              <button type="button" data-cm="trig-level-cur">${ck(false)}<span>设为触发源当前值</span></button>
              <div class="cm-sep"></div>
              <div class="cm-sub-head">预触发位置 (Pre-Trigger)</div>
              ${[[0.1, '10%'], [0.2, '20% (默认)'], [0.3, '30%'], [0.5, '50% (居中)']].map(([r, lbl]) =>
                `<button type="button" data-cm-trig-pre="${r}">${rd(Math.abs(p.trigger.preRatio - r) < 0.01)}${lbl}</button>`
              ).join('')}
              <div class="cm-sep"></div>
              <div class="cm-sub-head">迟滞抗噪 (Hysteresis: ${p.trigger.hysteresis})</div>
              ${[0, 0.01, 0.05].map((h) =>
                `<button type="button" data-cm-trig-hyst="${h}">${rd(Math.abs(p.trigger.hysteresis - h) < 1e-6)}${h === 0 ? '关闭 (0)' : `±${h}`}</button>`
              ).join('')}
              <button type="button" data-cm="trig-hyst-input">${ck(![0, 0.01, 0.05].some((h) => Math.abs(p.trigger.hysteresis - h) < 1e-6))}<span>自定义迟滞…</span></button>
              <div class="cm-sep"></div>
              <div class="cm-sub-head">后端故障黑匣子 (P2 · 自动落盘 CSV)</div>
              <button type="button" data-cm="toggle-blackbox">${ck(!!this.blackboxState?.enabled)}<span>${this.blackboxState?.enabled ? `停止黑匣子 (已落盘 ${this.blackboxState.triggered_count || 0} 次)` : '按当前条件开启黑匣子 (±5s)'}</span></button>
              <div class="cm-sep"></div>
              <div class="cm-sub-head">触发源通道</div>
              ${(this.pageAllSelectedChannels(p).length
                ? this.pageAllSelectedChannels(p).map((pth) => {
                    const chIdx = this.slots.indexOf(pth);
                    const activeSrc = this._resolveTriggerChannel(p);
                    return `<button type="button" data-cm-trig-ch="${escHtml(pth)}">${rd(activeSrc === pth)}<i class="cm-dot" style="background:${this.colorForSlot(pth)}"></i><span>CH${chIdx} ${escHtml(pth.split('.').pop())}</span></button>`;
                  }).join('')
                : '<div class="cm-empty">请先添加通道</div>')}
            </div>
          </div>` : '';

      this.menuEl.innerHTML = `
        <div class="cm-group">
          <div class="${subCls('channels')}" data-cm-sub="channels">
            ${menuSvg('channels')}<span>通道配置${p.laneCount > 1 ? ` (栏 ${safeLane + 1})` : ''}</span><i class="cm-arrow">›</i>
            <div class="cm-submenu">${channelItems}</div>
          </div>
          <div class="${subCls('yaxis')}" data-cm-sub="yaxis">
            ${menuSvg('yaxis')}<span>Y 轴设置</span><i class="cm-arrow">›</i>
            <div class="cm-submenu">
              <button type="button" data-cm="toggle-dyny">${ck(p.dynamicY)}<span>动态 Y 轴跟随</span><kbd>D</kbd></button>
              <button type="button" data-cm="autoy">${ck(false)}<span>Auto Y 校准并锁定</span><kbd>A</kbd></button>
              <button type="button" data-cm="manualy">${ck(false)}<span>手动输入 Y 范围…</span></button>
            </div>
          </div>
          <div class="${subCls('xaxis')}" data-cm-sub="xaxis">
            ${menuSvg('xaxis')}<span>X 轴与容量</span><i class="cm-arrow">›</i>
            <div class="cm-submenu">
              <div class="cm-sub-head">时间窗口</div>
              ${[2, 5, 10, 30, 60].map((sec) => `<button type="button" data-cm-win="${sec}">${rd(p.windowSec === sec)}${sec} 秒</button>`).join('')}
              <div class="cm-sep"></div>
              <div class="cm-sub-head">缓存点数容量</div>
              ${[[10000, '1w 点'], [60000, '6w 点'], [120000, '12w 点'], [240000, '24w 点']].map(([pts, lbl]) =>
                `<button type="button" data-cm-cap="${pts}">${rd(p.maxPoints === pts)}${lbl}</button>`
              ).join('')}
              <div class="cm-sep"></div>
              <div class="cm-sub-head">滚轮缩放轴向</div>
              <button type="button" data-cm-wheel="xy">${rd(p.wheelMode === 'xy')}XY 联动缩放</button>
              <button type="button" data-cm-wheel="x">${rd(p.wheelMode === 'x')}仅缩放 X 轴</button>
              <button type="button" data-cm-wheel="y">${rd(p.wheelMode === 'y')}仅缩放 Y 轴</button>
            </div>
          </div>
          <div class="${subCls('lanes')}" data-cm-sub="lanes">
            ${menuSvg('lanes')}<span>分栏绘图 (${p.laneCount} 栏)</span><i class="cm-arrow">›</i>
            <div class="cm-submenu">
              ${[1, 2, 3, 4].map((n) => `<button type="button" data-cm-lanes="${n}">${rd(p.laneCount === n)}${n} 个分栏</button>`).join('')}
              <div class="cm-sep"></div>
              <button type="button" data-cm="custom-lanes">${ck(p.laneCount > 4)}自定义分栏数 (1–8)…</button>
            </div>
          </div>
          <div class="${subCls('scroll')}" data-cm-sub="scroll">
            ${menuSvg('scroll')}<span>记录与滚动</span><i class="cm-arrow">›</i>
            <div class="cm-submenu">
              <button type="button" data-cm="toggle-rec">${ck(p.recording)}<span>本页独立记录采集</span></button>
              <button type="button" data-cm="toggle-scroll">${ck(p.autoScroll)}<span>基线固定 · 波形左移</span><kbd>Space</kbd></button>
              <div class="cm-sep"></div>
              <div class="cm-sub-head">当前时间基线位置</div>
              ${[[0.8, '80% (宽右侧余量)'], [0.88, '88% (默认)'], [0.95, '95% (贴近右缘)'], [1.0, '100% (最右端)']].map(([r, lbl]) =>
                `<button type="button" data-cm-base="${r}">${rd(Math.abs(p.baselineRatio - r) < 0.01)}${lbl}</button>`
              ).join('')}
            </div>
          </div>
          <div class="${subCls('plotmode')}" data-cm-sub="plotmode">
            ${menuSvg('plotmode')}<span>绘图设置</span><i class="cm-arrow">›</i>
            <div class="cm-submenu">
              <div class="cm-sub-head">曲线绘图模式</div>
              <button type="button" data-cm-plot="line">${rd(p.plotMode === 'line')}线图 (Line)</button>
              <button type="button" data-cm-plot="points">${rd(p.plotMode === 'points')}点图 (Scatter)</button>
              <button type="button" data-cm-plot="line_points">${rd(p.plotMode === 'line_points')}点线图 (Line+Pts)</button>
            </div>
          </div>
          ${coordMenuHtml}
          ${fftMenuHtml}
          ${mathMenuHtml}
          <div class="${subCls('cursor')}" data-cm-sub="cursor">
            ${menuSvg('cursor')}<span>光标设置</span><i class="cm-arrow">›</i>
            <div class="cm-submenu">
              <div class="cm-sub-head">双击画布: X 光标 · Ctrl+双击: Y 光标</div>
              <button type="button" data-cm="clear-x">${ck(false)}<span>清除 X 光标 (${this.xCursors.length})</span></button>
              <button type="button" data-cm="clear-y">${ck(false)}<span>清除本栏 Y 光标 (${(this.yCursors.get(safeLane) || []).length})</span></button>
              <div class="cm-sep"></div>
              <button type="button" data-cm="clear-cursors">${ck(false)}<span>清除全部光标</span></button>
            </div>
          </div>
          ${statsMenuHtml}
          ${triggerMenuHtml}
        </div>
        <div class="cm-sep"></div>
        <div class="cm-group">
          <button type="button" class="cm-item" data-cm="export-csv">${menuSvg('save')}<span>保存当前图曲线 (.csv)</span></button>
          <button type="button" class="cm-item" data-cm="copy-shot">${menuSvg('camera')}<span>复制波形截图</span></button>
          <button type="button" class="cm-item" data-cm="toggle-sidebar">${menuSvg('eye')}<span>${p.showSidebar ? '隐藏右侧数值栏' : '显示右侧数值栏'}</span></button>
          <button type="button" class="cm-item" data-cm="demo">${menuSvg('wave')}<span>切换演示波形信号</span></button>
        </div>
        <div class="cm-sep"></div>
        <div class="cm-group">
          <button type="button" class="cm-item" data-cm="reset">${menuSvg('reset')}<span>复位视图</span><kbd>R</kbd></button>
          <button type="button" class="cm-item cm-danger" data-cm="clear">${menuSvg('trash')}<span>清空 ${escHtml(p.name)} 数据</span><kbd>C</kbd></button>
        </div>
      `;

      this.menuEl.classList.remove('hidden');
      this.menuEl.classList.remove('flip-left');
      const mw = this.menuEl.offsetWidth || 184;
      const mh = this.menuEl.offsetHeight || 310;
      const left = Math.max(8, Math.min(window.innerWidth - mw - 8, clientX));
      const top = Math.max(8, Math.min(window.innerHeight - mh - 8, clientY));
      this.menuEl.style.left = `${left}px`;
      this.menuEl.style.top = `${top}px`;
      if (left + mw + 195 > window.innerWidth) {
        this.menuEl.classList.add('flip-left');
      }

      // Hovering any top-level menu row switches the pinned open submenu cleanly.
      this.menuEl.querySelectorAll('.cm-item').forEach((row) => {
        row.addEventListener('pointerenter', () => {
          this.menuEl.querySelectorAll('.cm-item.is-open').forEach((el) => {
            if (el !== row) el.classList.remove('is-open');
          });
          if (row.classList.contains('has-sub')) row.classList.add('is-open');
        });
      });

      this.menuEl.onclick = (ev) => {
        const btn = ev.target.closest('button');
        if (!btn) return;
        const parentSub = btn.closest('[data-cm-sub]')?.dataset.cmSub || '';

        if (btn.dataset.cmChAll) {
          this.toggleAllOnLane(safeLane);
          this._openContextMenu(left, top, safeLane, 'channels');
          return;
        }
        if (btn.dataset.cmCh) {
          this.toggleChannelOnLane(btn.dataset.cmCh, safeLane);
          this._openContextMenu(left, top, safeLane, 'channels');
          return;
        }
        if (btn.dataset.cmWin) {
          this.updatePageSetting({ windowSec: Number(btn.dataset.cmWin), autoScroll: true });
          this._openContextMenu(left, top, safeLane, 'xaxis');
          return;
        }
        if (btn.dataset.cmCap) {
          this.updatePageSetting({ maxPoints: Number(btn.dataset.cmCap) });
          this._openContextMenu(left, top, safeLane, 'xaxis');
          return;
        }
        if (btn.dataset.cmWheel) {
          this.updatePageSetting({ wheelMode: btn.dataset.cmWheel });
          this._openContextMenu(left, top, safeLane, 'xaxis');
          return;
        }
        if (btn.dataset.cmLanes) {
          this.setLaneCount(Number(btn.dataset.cmLanes));
          this._openContextMenu(left, top, Math.min(Number(btn.dataset.cmLanes) - 1, safeLane), 'lanes');
          return;
        }
        if (btn.dataset.cmBase) {
          this.updatePageSetting({ baselineRatio: Number(btn.dataset.cmBase), autoScroll: true });
          this._openContextMenu(left, top, safeLane, 'scroll');
          return;
        }
        if (btn.dataset.cmPlot) {
          this.updatePageSetting({ plotMode: btn.dataset.cmPlot });
          this._openContextMenu(left, top, safeLane, 'plotmode');
          return;
        }
        if (btn.dataset.cmCoord) {
          this.updatePageSetting({ coordMode: btn.dataset.cmCoord });
          this._openContextMenu(left, top, safeLane, 'coord');
          return;
        }
        if (btn.dataset.cmXyX) {
          this.updatePageSetting({ coordMode: 'xy', xyXChannel: btn.dataset.cmXyX });
          this._openContextMenu(left, top, safeLane, 'coord');
          return;
        }
        if (btn.dataset.cmFftSize) {
          this.updateFft({ enabled: true, size: Number(btn.dataset.cmFftSize) });
          this._openContextMenu(left, top, safeLane, 'fft');
          return;
        }
        if (btn.dataset.cmFftWin) {
          this.updateFft({ enabled: true, window: btn.dataset.cmFftWin });
          this._openContextMenu(left, top, safeLane, 'fft');
          return;
        }
        if (btn.dataset.cmFftScale) {
          this.updateFft({ enabled: true, scale: btn.dataset.cmFftScale });
          this._openContextMenu(left, top, safeLane, 'fft');
          return;
        }
        if (btn.dataset.cmStach) {
          this.updatePageSetting({ statsEnabled: true, statsChannel: btn.dataset.cmStach });
          this._openContextMenu(left, top, safeLane, 'stats');
          return;
        }
        if (btn.dataset.cmTrigMode) {
          this.updateTrigger({ enabled: true, mode: btn.dataset.cmTrigMode });
          this._openContextMenu(left, top, safeLane, 'trigger');
          return;
        }
        if (btn.dataset.cmTrigEdge) {
          this.updateTrigger({ enabled: true, edge: btn.dataset.cmTrigEdge });
          this._openContextMenu(left, top, safeLane, 'trigger');
          return;
        }
        if (btn.dataset.cmTrigPre) {
          this.updateTrigger({ preRatio: Number(btn.dataset.cmTrigPre) });
          this._openContextMenu(left, top, safeLane, 'trigger');
          return;
        }
        if (btn.dataset.cmTrigHyst !== undefined) {
          this.updateTrigger({ hysteresis: Number(btn.dataset.cmTrigHyst) });
          this._openContextMenu(left, top, safeLane, 'trigger');
          return;
        }
        if (btn.dataset.cmTrigCh) {
          this.updateTrigger({ enabled: true, channel: btn.dataset.cmTrigCh });
          this._openContextMenu(left, top, safeLane, 'trigger');
          return;
        }
        if (btn.dataset.cmMathDel) {
          this.removeMathChannel(btn.dataset.cmMathDel);
          this._openContextMenu(left, top, safeLane, 'math');
          return;
        }

        const act = btn.dataset.cm;
        if (act === 'manualy') {
          this.menuEl.classList.add('hidden');
          this._promptManualY(safeLane);
          return;
        }
        if (act === 'trig-level-input') {
          this.menuEl.classList.add('hidden');
          this._promptTriggerLevel();
          return;
        }
        if (act === 'trig-hyst-input') {
          this.menuEl.classList.add('hidden');
          this._promptTriggerHysteresis();
          return;
        }
        if (act === 'fft-kaiser-beta') {
          this.menuEl.classList.add('hidden');
          this._promptKaiserBeta();
          return;
        }
        if (act === 'math-add') {
          this.menuEl.classList.add('hidden');
          this._promptAddMathChannel(safeLane);
          return;
        }
        if (act === 'toggle-blackbox') {
          const on = !this.blackboxState?.enabled;
          this.onAction('blackbox-config', {
            enabled: on,
            channel: this._resolveTriggerChannel(p) || '',
            edge: p.trigger.edge,
            level: p.trigger.level,
            hysteresis: p.trigger.hysteresis,
            pre_sec: 5,
            post_sec: 5,
            auto_rearm: true,
          });
          this.menuEl.classList.add('hidden');
          return;
        }
        if (act === 'custom-lanes') {
          this.menuEl.classList.add('hidden');
          this._promptCustomLanes();
          return;
        }
        if (act === 'export-csv') {
          this.menuEl.classList.add('hidden');
          this.exportCurrentLaneCsv(safeLane);
          return;
        }
        if (act === 'copy-shot') {
          this.menuEl.classList.add('hidden');
          this.copyPlotScreenshot();
          return;
        }
        if (act === 'toggle-rec') this.toggleRecording(p.id);
        else if (act === 'toggle-scroll') this.toggleFreeze();
        else if (act === 'toggle-dyny') this.updatePageSetting({ dynamicY: !p.dynamicY });
        else if (act === 'autoy') this.autoFitYOnce(safeLane);
        else if (act === 'toggle-stats') this.updatePageSetting({ statsEnabled: !p.statsEnabled });
        else if (act === 'toggle-xy-aspect') this.updatePageSetting({ xyEqualAspect: !p.xyEqualAspect });
        else if (act === 'toggle-fft') this.updateFft({ enabled: !p.fft.enabled });
        else if (act === 'toggle-fft-dc') this.updateFft({ removeDc: !p.fft.removeDc });
        else if (act === 'toggle-stats-live') this.updatePageSetting({ statsEnabled: true, statsLive: !p.statsLive });
        else if (act === 'refresh-stats') {
          this._statsCache = this._computeStats(p, safeLane);
          this.dirty = true;
        }
        else if (act === 'toggle-trig') this.updateTrigger({ enabled: !p.trigger.enabled });
        else if (act === 'rearm-trig') this.armTrigger(p.id);
        else if (act === 'trig-level-cur') {
          const ch = this._resolveTriggerChannel(p);
          const v = ch ? this.latestValues.get(ch) : undefined;
          if (Number.isFinite(v)) this.updateTrigger({ enabled: true, level: Number(v.toFixed(4)) });
        }
        else if (act === 'toggle-sidebar') this.updatePageSetting({ showSidebar: !p.showSidebar });
        else if (act === 'demo') this.onAction('toggle-demo');
        else if (act === 'reset') this.resetActiveView();
        else if (act === 'clear') this.clearActivePage();
        else if (act === 'clear-x') this.clearXCursors();
        else if (act === 'clear-y') this.clearYCursors(safeLane);
        else if (act === 'clear-cursors') { this.clearXCursors(); this.clearYCursors(); }

        // Keep context menu open after clicking settings items; only close on outside click or Escape.
        this._openContextMenu(left, top, safeLane, parentSub);
      };
    }

    _promptCustomLanes() {
      const p = this.activePage();
      if (!p) return;
      const ans = window.prompt('输入分栏数量（1–8）：', String(p.laneCount));
      if (!ans) return;
      const n = Number.parseInt(ans, 10);
      if (Number.isFinite(n) && n >= 1 && n <= 8) this.setLaneCount(n);
    }

    _promptManualY(laneIdx) {
      const p = this.activePage();
      const u = this.plots[laneIdx];
      if (!p || !u) return;
      const cur = this.laneY.get(laneIdx) || [u.scales.y.min ?? -10, u.scales.y.max ?? 10];
      const input = window.prompt(`输入栏 ${laneIdx + 1} 的 Y 轴范围（最小, 最大）：`, `${Number(cur[0]).toFixed(2)}, ${Number(cur[1]).toFixed(2)}`);
      if (!input) return;
      const parts = input.split(/[,，\s]+/).map(Number).filter(Number.isFinite);
      if (parts.length === 2 && parts[0] < parts[1]) {
        p.dynamicY = false;
        this.laneY.set(laneIdx, [parts[0], parts[1]]);
        this._savePages(false);
        this.dirty = true;
      }
    }

    _promptTriggerLevel() {
      const p = this.activePage();
      if (!p) return;
      const ans = window.prompt('输入触发电平数值：', String(p.trigger.level));
      if (ans == null || !ans.trim()) return;
      const v = Number(ans);
      if (Number.isFinite(v)) this.updateTrigger({ enabled: true, level: v });
    }

    _promptTriggerHysteresis() {
      const p = this.activePage();
      if (!p) return;
      const ans = window.prompt('输入触发迟滞带宽（>= 0，抗噪声抖动）：', String(p.trigger.hysteresis));
      if (ans == null || !ans.trim()) return;
      const v = Number(ans);
      if (Number.isFinite(v) && v >= 0) this.updateTrigger({ hysteresis: v });
    }

    _promptKaiserBeta() {
      const p = this.activePage();
      if (!p) return;
      const ans = window.prompt('输入 Kaiser 窗形状参数 β（0=矩形, 5≈汉宁, 8.6≈布莱克曼, 最大 14）：', String(p.fft.kaiserBeta ?? 5));
      if (ans == null || !ans.trim()) return;
      const v = Number(ans);
      if (Number.isFinite(v) && v >= 0 && v <= 14) {
        this.updateFft({ enabled: true, window: 'kaiser', kaiserBeta: v });
      }
    }

    _evalTriggerSample(page, buf, tSec, slotPaths, rowValues) {
      const cfg = page.trigger;
      if (!cfg?.enabled) return;
      const rt = this._getTriggerState(page);
      if (!rt || rt.state === 'off') return;

      const win = page.windowSec || 10;
      const preRatio = cfg.preRatio || 0.2;

      if (cfg.mode === 'single' && rt.state === 'capturing') {
        if (tSec >= rt.captureEndTime) {
          rt.state = 'triggered';
          page.recording = false;
          page.autoScroll = false;
          buf.needsGap = true;
          if (page.id === this.activePageId) {
            this.viewX = [rt.trigTime - win * preRatio, rt.trigTime + win * (1 - preRatio)];
            this.renderPageTabs();
            this._syncTrigBadge();
            this.onAction('toast', `Single 触发捕获完成 (t = ${(rt.trigTime * 1000).toFixed(2)} ms)`);
          }
          this._savePages(true);
        }
        return;
      }

      if (cfg.mode === 'single' && rt.state === 'triggered') return;

      const ch = this._resolveTriggerChannel(page);
      if (!ch) return;
      const colIdx = slotPaths.indexOf(ch);
      if (colIdx < 0) return;
      const val = rowValues[colIdx];
      const hitTime = evaluateTriggerTransition(cfg, rt, tSec, val);
      if (hitTime == null) return;

      rt.trigTime = hitTime;
      if (cfg.mode === 'single') {
        rt.state = 'capturing';
        rt.captureEndTime = hitTime + win * (1 - preRatio);
        if (page.id === this.activePageId) this._syncTrigBadge();
      } else {
        rt.state = 'triggered';
        if (page.id === this.activePageId) this._syncTrigBadge();
      }
    }

    /* ==================== Binary Stream Ingestion ==================== */
    startStream() {
      if (this.streaming) return;
      this.streaming = true;
      this._connectLoop();
    }

    stopStream() {
      this.streaming = false;
      if (this.abortCtrl) {
        this.abortCtrl.abort();
        this.abortCtrl = null;
      }
    }

    async _connectLoop() {
      while (this.streaming) {
        this.abortCtrl = new AbortController();
        try {
          const res = await fetch(`/api/scope-stream?token=${encodeURIComponent(this.token)}`, {
            signal: this.abortCtrl.signal,
            cache: 'no-store',
          });
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
          const reader = res.body.getReader();
          let leftover = new Uint8Array(0);

          while (this.streaming) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value || !value.byteLength) continue;
            let buf;
            if (leftover.byteLength) {
              buf = new Uint8Array(leftover.byteLength + value.byteLength);
              buf.set(leftover, 0);
              buf.set(value, leftover.byteLength);
            } else {
              buf = value;
            }
            const consumed = this._parsePackets(buf);
            leftover = consumed < buf.byteLength ? buf.slice(consumed) : new Uint8Array(0);
          }
        } catch (err) {
          if (!this.streaming || err?.name === 'AbortError') break;
          await new Promise((r) => setTimeout(r, 800));
        }
      }
    }

    _parsePackets(buf) {
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      let off = 0;
      const len = buf.byteLength;
      const rowScratch = new Float32Array(Math.max(16, this.slots.length));

      while (len - off >= 12) {
        const magic = view.getUint32(off, true);
        if (magic !== SCOPE_MAGIC) { off += 1; continue; }
        const gen = view.getUint32(off + 4, true);
        const rows = view.getUint16(off + 8, true);
        const cols = view.getUint8(off + 10);
        const flags = view.getUint8(off + 11);
        const pktLen = 12 + rows * (8 + 4 * cols);
        if (len - off < pktLen) break;

        if (this.expectedGeneration != null && gen !== this.expectedGeneration) {
          off += pktLen;
          continue;
        }

        if (gen !== this.generation) {
          this.generation = gen;
          this.latestValues.clear();
          this.triggerRuntime.clear();
          for (const page of this.pages) {
            const b = this.buffers.get(page.id);
            if (b) { b.clear(); b.ensureChannels(this.slots); }
          }
        }

        if (rows > 0 && cols > 0) {
          const usableCols = Math.min(cols, this.slots.length);
          let cursor = off + 12;
          for (let r = 0; r < rows; r += 1) {
            const tSec = view.getFloat64(cursor, true) / 1000.0;
            cursor += 8;
            for (let c = 0; c < cols; c += 1) {
              const val = view.getFloat32(cursor, true);
              cursor += 4;
              if (c < usableCols) {
                rowScratch[c] = val;
                this.latestValues.set(this.slots[c], val);
              }
            }
            if (usableCols > 0) {
              for (const page of this.pages) {
                if (!page.recording) continue;
                const b = this.buffers.get(page.id);
                if (b) {
                  if ((flags & FLAG_SNAPSHOT) && b.count > 0 && tSec <= b.times[b.linearIndex(b.count - 1)]) continue;
                  b.appendRow(tSec, this.slots, rowScratch);
                  if (page.mathChannels?.length) {
                    const lastPos = b.linearIndex(b.count - 1);
                    for (const mc of page.mathChannels) {
                      const mPath = `math:${mc.id}`;
                      const rt = this._getMathRuntime(mc);
                      const dt = Number.isFinite(rt.lastTime) ? (tSec - rt.lastTime) : 0;
                      rt.lastTime = tSec;
                      const mv = rt.fn ? rt.fn(rowScratch, dt, rt.state) : NaN;
                      const arr = b.cols.get(mPath);
                      if (arr) arr[lastPos] = Number.isFinite(mv) ? mv : NaN;
                      if (Number.isFinite(mv)) this.latestValues.set(mPath, mv);
                    }
                  }
                  this._evalTriggerSample(page, b, tSec, this.slots, rowScratch);
                }
              }
            }
          }
          this.dirty = true;
          const now = performance.now();
          if (now - this.lastSidebarEmitTs >= 65) {
            this.lastSidebarEmitTs = now;
            this._updateSidebarValues();
          }
        }
        off += pktLen;
      }
      return off;
    }

    /* ==================== N-Lane Plot Construction ==================== */
    _initResizeObserver() {
      if (!this.host || typeof ResizeObserver === 'undefined') return;
      this.resizeObserver = new ResizeObserver(() => this._resizePlotsToHost());
      this.resizeObserver.observe(this.host);
    }

    _resizePlotsToHost() {
      if (!this.host) return;
      this.laneEls.forEach((item, idx) => {
        const u = this.plots[idx];
        if (!u) return;
        const r = item.cell.getBoundingClientRect();
        if (r.width > 30 && r.height > 30) {
          u.setSize({ width: Math.floor(r.width), height: Math.floor(r.height) });
        }
      });
      if (this.fftPlot && this.fftEl?.cell) {
        const r = this.fftEl.cell.getBoundingClientRect();
        if (r.width > 30 && r.height > 30) {
          this.fftPlot.setSize({ width: Math.floor(r.width), height: Math.floor(r.height) });
        }
      }
      if (this.xyEl?.cell && this.xyEl?.canvas) {
        const r = this.xyEl.cell.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        if (r.width > 30 && r.height > 30) {
          this.xyEl.canvas.width = Math.floor(r.width * dpr);
          this.xyEl.canvas.height = Math.floor(r.height * dpr);
        }
      }
      this.dirty = true;
    }

    _rebuildPlots() {
      if (!this.host || typeof window.uPlot === 'undefined') return;
      for (const u of this.plots) u.destroy();
      this.plots = [];
      this.laneEls = [];
      if (this.fftPlot) {
        this.fftPlot.destroy();
        this.fftPlot = null;
      }
      this.fftEl = null;
      this.xyEl = null;
      this.host.innerHTML = '';

      const page = this.activePage();
      if (!page) return;
      const tc = this._themeColors();

      if (page.coordMode === 'xy') {
        this.host.style.gridTemplateColumns = 'minmax(0, 1fr)';
        this.host.style.gridTemplateRows = 'minmax(0, 1fr)';
        this._buildXYView(page);
        return;
      }

      const laneCount = page.laneCount;
      const showFft = !!page.fft?.enabled;
      this.host.style.gridTemplateColumns = 'minmax(0, 1fr)';
      this.host.style.gridTemplateRows = showFft
        ? `repeat(${laneCount}, minmax(0, 1fr)) minmax(120px, 0.58fr)`
        : `repeat(${laneCount}, minmax(0, 1fr))`;

      const syncGroup = window.uPlot.sync(page.id);

      for (let laneIdx = 0; laneIdx < laneCount; laneIdx += 1) {
        const channels = this.laneChannels(page, laneIdx);
        const cell = document.createElement('div');
        cell.className = `scope-lane-cell ${laneCount > 1 && laneIdx === page.activeLane ? 'is-active-lane' : ''}`;
        cell.dataset.laneIdx = String(laneIdx);
        cell.addEventListener('pointerdown', () => this.selectLane(laneIdx));
        this.host.appendChild(cell);

        const yBadge = document.createElement('div');
        yBadge.className = 'scope-y-cursor-pill hidden';
        cell.appendChild(yBadge);

        const xBadge = document.createElement('div');
        xBadge.className = 'scope-x-cursor-pill hidden';
        cell.appendChild(xBadge);

        const cursorLayer = document.createElement('div');
        cursorLayer.className = 'scope-cursors-layer';
        cell.appendChild(cursorLayer);

        const staLayer = document.createElement('div');
        staLayer.className = 'scope-sta-layer';
        cell.appendChild(staLayer);

        const trigLayer = document.createElement('div');
        trigLayer.className = 'scope-trig-layer';
        cell.appendChild(trigLayer);

        const staBoard = document.createElement('div');
        staBoard.className = 'scope-sta-board hidden';
        cell.appendChild(staBoard);

        // Fixed right-side purple "Now" baseline + bottom timestamp pill (Synex style!)
        const nowLine = document.createElement('div');
        nowLine.className = 'scope-now-baseline hidden';
        cell.appendChild(nowLine);
        const nowPill = document.createElement('div');
        nowPill.className = 'scope-now-pill hidden';
        cell.appendChild(nowPill);

        // Top-right corner FPS / Pts HUD per lane (exact Image 3 style!)
        const hud = document.createElement('div');
        hud.className = 'scope-hud-corner';
        hud.innerHTML = '<span class="hud-fps">FPS: 0.0</span><span class="hud-pts">Pts: 0</span>';
        cell.appendChild(hud);

        if (laneCount > 1) {
          const tag = document.createElement('div');
          tag.className = 'scope-lane-tag';
          tag.textContent = `栏 ${laneIdx + 1} · ${channels.length}ch`;
          cell.appendChild(tag);
        }

        const rect = cell.getBoundingClientRect();
        const width = Math.max(200, Math.floor(rect.width || this.host.clientWidth || 640));
        const height = Math.max(80, Math.floor(rect.height || (this.host.clientHeight / laneCount) || 220));

        const mode = page.plotMode || 'line';
        const series = [
          { label: 't' },
          ...channels.map((pth) => {
            const col = this.colorForSlot(pth);
            const s = {
              label: pth,
              stroke: col,
              width: 1.85,
              points: mode === 'line'
                ? { show: false }
                : { show: true, size: mode === 'points' ? 4.5 : 4, stroke: col, fill: col },
            };
            if (mode === 'points') s.paths = () => null;
            return s;
          }),
        ];

        const opts = {
          width,
          height,
          series,
          legend: { show: false },
          padding: [8, 10, 4, 2],
          cursor: {
            drag: { x: false, y: false, setScale: false },
            sync: { key: syncGroup.key },
            focus: { prox: 24 },
            points: { size: 5 },
          },
          scales: { x: { time: false, auto: false }, y: { auto: false } },
          axes: [
            {
              show: true,
              stroke: tc.axis,
              grid: { stroke: tc.grid, width: 1 },
              ticks: { stroke: tc.grid, width: 1, size: 4 },
              font: '10px "JetBrains Mono", Consolas, monospace',
              values: (_u, splits) => splits.map((v) => `${(Number(v) * 1000).toFixed(0)}ms`),
              size: 22,
            },
            {
              stroke: tc.axis,
              grid: { stroke: tc.grid, width: 1 },
              ticks: { stroke: tc.grid, width: 1, size: 3 },
              font: '10px "JetBrains Mono", Consolas, monospace',
              size: 54,
            },
          ],
          hooks: {
            setCursor: [(u) => {
              const top = u.cursor.top;
              const left = u.cursor.left;
              const plotH = u.bbox.height / devicePixelRatio;
              const plotW = u.bbox.width / devicePixelRatio;
              if (top == null || top < 0 || top > plotH) {
                yBadge.classList.add('hidden');
              } else {
                const yVal = u.posToVal(top, 'y');
                if (Number.isFinite(yVal)) {
                  yBadge.textContent = fmtVal(yVal);
                  yBadge.style.top = `${u.bbox.top / devicePixelRatio + top}px`;
                  yBadge.classList.remove('hidden');
                }
              }
              if (left == null || left < 0 || left > plotW) {
                xBadge.classList.add('hidden');
              } else {
                const xVal = u.posToVal(left, 'x');
                if (Number.isFinite(xVal)) {
                  xBadge.textContent = `${(xVal * 1000).toFixed(2)}`;
                  xBadge.style.left = `${u.bbox.left / devicePixelRatio + left}px`;
                  xBadge.style.top = `${u.bbox.top / devicePixelRatio + plotH + 2}px`;
                  xBadge.classList.remove('hidden');
                }
              }
            }],
          },
        };

        const emptyData = Array.from({ length: channels.length + 1 }, () => []);
        const u = new window.uPlot(opts, emptyData, cell);
        this._bindWheelAndDrag(u, cell, laneIdx, cursorLayer, trigLayer);
        this.plots.push(u);
        this.laneEls.push({
          cell,
          yBadge,
          xBadge,
          cursorLayer,
          staLayer,
          trigLayer,
          staBoard,
          nowLine,
          nowPill,
          hudFps: hud.querySelector('.hud-fps'),
          hudPts: hud.querySelector('.hud-pts'),
        });
      }

      if (showFft) {
        this._buildFftPlot(page, tc);
      }
    }

    /* ==================== Real-Time FFT Sub-Plot (uPlot) ==================== */
    _buildFftPlot(page, tc) {
      const channels = this.laneChannels(page, this.activeLaneIndex());
      const cell = document.createElement('div');
      cell.className = 'scope-fft-cell';
      this.host.appendChild(cell);

      const yBadge = document.createElement('div');
      yBadge.className = 'scope-y-cursor-pill hidden';
      cell.appendChild(yBadge);

      const xBadge = document.createElement('div');
      xBadge.className = 'scope-x-cursor-pill hidden';
      cell.appendChild(xBadge);

      const tag = document.createElement('div');
      tag.className = 'scope-lane-tag scope-fft-tag';
      tag.textContent = `FFT · ${page.fft.scale === 'db' ? 'dB' : 'Linear'} · ${page.fft.window}`;
      cell.appendChild(tag);

      const hud = document.createElement('div');
      hud.className = 'scope-hud-corner scope-fft-hud';
      hud.innerHTML = '<span class="fft-info">FFT 等待采样…</span>';
      cell.appendChild(hud);

      const rect = cell.getBoundingClientRect();
      const width = Math.max(200, Math.floor(rect.width || this.host.clientWidth || 640));
      const height = Math.max(100, Math.floor(rect.height || 150));

      const series = [
        { label: 'Hz' },
        ...channels.map((pth) => ({
          label: pth,
          stroke: this.colorForSlot(pth),
          width: 1.6,
          points: { show: false },
        })),
      ];

      const isDb = page.fft.scale === 'db';
      const opts = {
        width,
        height,
        series,
        legend: { show: false },
        padding: [8, 10, 4, 2],
        cursor: {
          drag: { x: false, y: false, setScale: false },
          focus: { prox: 24 },
          points: { size: 4 },
        },
        scales: { x: { time: false, auto: false }, y: { auto: false } },
        axes: [
          {
            show: true,
            stroke: tc.axis,
            grid: { stroke: tc.grid, width: 1 },
            ticks: { stroke: tc.grid, width: 1, size: 4 },
            font: '10px "JetBrains Mono", Consolas, monospace',
            values: (_u, splits) => splits.map((v) => `${Number(v).toFixed(v >= 100 ? 0 : 1)}Hz`),
            size: 22,
          },
          {
            stroke: tc.axis,
            grid: { stroke: tc.grid, width: 1 },
            ticks: { stroke: tc.grid, width: 1, size: 3 },
            font: '10px "JetBrains Mono", Consolas, monospace',
            values: (_u, splits) => splits.map((v) => (isDb ? `${Number(v).toFixed(0)}dB` : fmtVal(v))),
            size: 54,
          },
        ],
        hooks: {
          setCursor: [(u) => {
            const top = u.cursor.top;
            const left = u.cursor.left;
            const plotH = u.bbox.height / devicePixelRatio;
            const plotW = u.bbox.width / devicePixelRatio;
            if (top == null || top < 0 || top > plotH) {
              yBadge.classList.add('hidden');
            } else {
              const yVal = u.posToVal(top, 'y');
              if (Number.isFinite(yVal)) {
                yBadge.textContent = isDb ? `${yVal.toFixed(1)}dB` : fmtVal(yVal);
                yBadge.style.top = `${u.bbox.top / devicePixelRatio + top}px`;
                yBadge.classList.remove('hidden');
              }
            }
            if (left == null || left < 0 || left > plotW) {
              xBadge.classList.add('hidden');
            } else {
              const xVal = u.posToVal(left, 'x');
              if (Number.isFinite(xVal)) {
                xBadge.textContent = `${xVal.toFixed(2)}Hz`;
                xBadge.style.left = `${u.bbox.left / devicePixelRatio + left}px`;
                xBadge.style.top = `${u.bbox.top / devicePixelRatio + plotH + 2}px`;
                xBadge.classList.remove('hidden');
              }
            }
          }],
        },
      };

      const emptyData = Array.from({ length: channels.length + 1 }, () => []);
      const u = new window.uPlot(opts, emptyData, cell);

      // Wheel zoom, left-drag pan, and dblclick reset on FFT plot
      cell.addEventListener('wheel', (e) => {
        e.preventDefault();
        const r = u.over.getBoundingClientRect();
        const relX = e.clientX - r.left;
        const relY = e.clientY - r.top;
        const factor = e.deltaY < 0 ? 0.82 : 1 / 0.82;
        const doX = !(relX < 0 || e.ctrlKey);
        const doY = !(relY > r.height || e.shiftKey);
        if (doX && r.width > 10 && Number.isFinite(u.scales.x.min) && Number.isFinite(u.scales.x.max)) {
          const [x0, x1] = this.fftViewX || [u.scales.x.min, u.scales.x.max];
          const span = x1 - x0;
          if (span > 1e-4) {
            const ratio = Math.min(1, Math.max(0, relX / r.width));
            const anchor = x0 + span * ratio;
            const nextSpan = Math.max(0.1, span * factor);
            this.fftViewX = [Math.max(0, anchor - nextSpan * ratio), anchor + nextSpan * (1 - ratio)];
          }
        }
        if (doY && r.height > 10 && Number.isFinite(u.scales.y.min) && Number.isFinite(u.scales.y.max)) {
          const [y0, y1] = this.fftViewY || [u.scales.y.min, u.scales.y.max];
          const span = y1 - y0;
          if (span > 1e-8) {
            const ratio = 1 - Math.min(1, Math.max(0, relY / r.height));
            const anchor = y0 + span * ratio;
            const nextSpan = Math.max(1e-6, span * factor);
            this.fftViewY = [anchor - nextSpan * ratio, anchor + nextSpan * (1 - ratio)];
          }
        }
        this.lastFftEmitTs = 0;
        this.dirty = true;
      }, { passive: false });

      u.over.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        u.over.setPointerCapture(e.pointerId);
        u.over.style.cursor = 'grabbing';
        const sx = e.clientX;
        const sy = e.clientY;
        const ix = this.fftViewX || [u.scales.x.min ?? 0, u.scales.x.max ?? 100];
        const iy = this.fftViewY || [u.scales.y.min ?? 0, u.scales.y.max ?? 1];
        const onMove = (ev) => {
          const dx = ev.clientX - sx;
          const dy = ev.clientY - sy;
          const ow = Math.max(1, u.over.clientWidth);
          const oh = Math.max(1, u.over.clientHeight);
          const shiftX = -(dx / ow) * (ix[1] - ix[0]);
          const shiftY = (dy / oh) * (iy[1] - iy[0]);
          this.fftViewX = [Math.max(0, ix[0] + shiftX), Math.max(0.1, ix[1] + shiftX)];
          this.fftViewY = [iy[0] + shiftY, iy[1] + shiftY];
          this.lastFftEmitTs = 0;
          this.dirty = true;
        };
        const onUp = () => {
          u.over.style.cursor = '';
          u.over.removeEventListener('pointermove', onMove);
          u.over.removeEventListener('pointerup', onUp);
          u.over.removeEventListener('pointercancel', onUp);
        };
        u.over.addEventListener('pointermove', onMove);
        u.over.addEventListener('pointerup', onUp);
        u.over.addEventListener('pointercancel', onUp);
      });

      u.over.addEventListener('dblclick', (e) => {
        if (e.button !== 0) return;
        this.fftViewX = null;
        this.fftViewY = null;
        this.lastFftEmitTs = 0;
        this.dirty = true;
      });

      this.fftPlot = u;
      this.fftEl = { cell, yBadge, xBadge, info: hud.querySelector('.fft-info'), tag };
    }

    _updateFftPlot(page, buf) {
      if (!this.fftPlot || !this.fftEl || !page?.fft?.enabled || !buf) return;
      const channels = this.laneChannels(page, this.activeLaneIndex());
      if (!channels.length || buf.count < 64) {
        if (this.fftEl.info) this.fftEl.info.textContent = `FFT · 需 ≥64 采样点 (当前 ${buf.count})`;
        return;
      }
      const take = Math.min(buf.count, page.fft.size);
      const startIdx = buf.count - take;
      const times = new Float64Array(take);
      for (let i = 0; i < take; i += 1) {
        times[i] = buf.times[buf.linearIndex(startIdx + i)];
      }

      let freqs = null;
      let fs = 0;
      let nUsed = 0;
      let bestPeakFreq = 0;
      let bestPeakMag = -Infinity;
      let bestPeakCh = '';
      let effBeta = null;
      const magSeries = [];

      for (const pth of channels) {
        const col = buf.cols.get(pth);
        if (!col) { magSeries.push([]); continue; }
        const vals = new Float32Array(take);
        for (let i = 0; i < take; i += 1) {
          vals[i] = col[buf.linearIndex(startIdx + i)];
        }
        const res = computeFFT(times, vals, { ...page.fft, prevBeta: this._fftAutoBeta });
        if (!res) { magSeries.push([]); continue; }
        if (!freqs) {
          freqs = res.freqs;
          fs = res.fs;
          nUsed = res.n;
          effBeta = res.beta;
          if (page.fft.window === 'kaiser_auto' && Number.isFinite(res.beta)) {
            this._fftAutoBeta = res.beta;
          }
        }
        magSeries.push(res.mags);
        if (res.peakMag > bestPeakMag) {
          bestPeakMag = res.peakMag;
          bestPeakFreq = res.peakFreq;
          const ci = this.slots.indexOf(pth);
          bestPeakCh = `CH${ci >= 0 ? ci : ''}`;
        }
      }

      if (!freqs || !freqs.length) {
        if (this.fftEl.info) this.fftEl.info.textContent = 'FFT · 连续有效点数不足 64';
        return;
      }

      const data = [freqs, ...magSeries.map((m) => (m.length === freqs.length ? m : new Array(freqs.length).fill(null)))];
      const [xMin, xMax] = this.fftViewX || [0, freqs[freqs.length - 1] || 1];
      let [yMin, yMax] = this.fftViewY || this._autoYBoundsFromData(data);
      if (!this.fftViewY && page.fft.scale === 'linear') yMin = Math.max(0, yMin);

      this.fftPlot.batch(() => {
        this.fftPlot.setData(data, false);
        this.fftPlot.setScale('x', { min: xMin, max: xMax });
        this.fftPlot.setScale('y', { min: yMin, max: yMax });
      });

      if (this.fftEl.info) {
        const magTxt = page.fft.scale === 'db' ? `${bestPeakMag.toFixed(1)} dB` : fmtVal(bestPeakMag);
        this.fftEl.info.textContent = `fs≈${fs.toFixed(1)}Hz · N=${nUsed} · Peak ${bestPeakCh}: ${bestPeakFreq.toFixed(2)}Hz (${magTxt})`;
      }
      if (this.fftEl.tag) {
        const winLabel = effBeta != null ? `kaiser(β=${effBeta.toFixed(1)})` : page.fft.window;
        this.fftEl.tag.textContent = `FFT · ${page.fft.scale === 'db' ? 'dB' : 'Linear'} · ${winLabel}${page.fft.removeDc ? ' · AC' : ''}`;
      }
    }

    /* ==================== XY Phase / Trajectory Renderer (High-DPI Canvas 2D) ==================== */
    _buildXYView(page) {
      const cell = document.createElement('div');
      cell.className = 'scope-xy-cell';
      this.host.appendChild(cell);

      const canvas = document.createElement('canvas');
      canvas.className = 'scope-xy-canvas';
      cell.appendChild(canvas);

      const yBadge = document.createElement('div');
      yBadge.className = 'scope-y-cursor-pill hidden';
      cell.appendChild(yBadge);

      const xBadge = document.createElement('div');
      xBadge.className = 'scope-x-cursor-pill hidden';
      cell.appendChild(xBadge);

      const tag = document.createElement('div');
      tag.className = 'scope-lane-tag scope-xy-tag';
      cell.appendChild(tag);

      const hud = document.createElement('div');
      hud.className = 'scope-hud-corner';
      hud.innerHTML = '<span class="hud-fps">FPS: 0.0</span><span class="hud-pts">Pts: 0</span>';
      cell.appendChild(hud);

      const r = cell.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(200, Math.floor((r.width || this.host.clientWidth || 640) * dpr));
      canvas.height = Math.max(120, Math.floor((r.height || this.host.clientHeight || 260) * dpr));

      const pad = { left: 56, right: 14, top: 12, bottom: 24 };

      cell.addEventListener('wheel', (e) => {
        e.preventDefault();
        const b = this.xyBounds || this._lastXyComputedBounds;
        if (!b) return;
        const rect = cell.getBoundingClientRect();
        const relX = e.clientX - rect.left - pad.left;
        const relY = e.clientY - rect.top - pad.top;
        const pw = Math.max(10, rect.width - pad.left - pad.right);
        const ph = Math.max(10, rect.height - pad.top - pad.bottom);
        const factor = e.deltaY < 0 ? 0.82 : 1 / 0.82;
        const doX = !(relX < 0 || e.ctrlKey);
        const doY = !(relY > ph || e.shiftKey);
        const next = { ...b };
        if (doX) {
          const rx = Math.min(1, Math.max(0, relX / pw));
          const span = b.xMax - b.xMin;
          const anchor = b.xMin + span * rx;
          const ns = Math.max(1e-6, span * factor);
          next.xMin = anchor - ns * rx;
          next.xMax = anchor + ns * (1 - rx);
        }
        if (doY) {
          const ry = 1 - Math.min(1, Math.max(0, relY / ph));
          const span = b.yMax - b.yMin;
          const anchor = b.yMin + span * ry;
          const ns = Math.max(1e-6, span * factor);
          next.yMin = anchor - ns * ry;
          next.yMax = anchor + ns * (1 - ry);
        }
        this.xyBounds = next;
        page.dynamicY = false;
        this.dirty = true;
      }, { passive: false });

      cell.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const activeEl = document.activeElement;
        if (activeEl && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName)) activeEl.blur();
        e.preventDefault();
        cell.setPointerCapture(e.pointerId);
        cell.style.cursor = 'grabbing';
        const sx = e.clientX;
        const sy = e.clientY;
        const init = { ...(this.xyBounds || this._lastXyComputedBounds || { xMin: -1, xMax: 1, yMin: -1, yMax: 1 }) };
        const rect = cell.getBoundingClientRect();
        const pw = Math.max(10, rect.width - pad.left - pad.right);
        const ph = Math.max(10, rect.height - pad.top - pad.bottom);
        const onMove = (ev) => {
          const dx = ev.clientX - sx;
          const dy = ev.clientY - sy;
          const shiftX = -(dx / pw) * (init.xMax - init.xMin);
          const shiftY = (dy / ph) * (init.yMax - init.yMin);
          this.xyBounds = {
            xMin: init.xMin + shiftX,
            xMax: init.xMax + shiftX,
            yMin: init.yMin + shiftY,
            yMax: init.yMax + shiftY,
          };
          page.dynamicY = false;
          this.dirty = true;
        };
        const onUp = () => {
          cell.style.cursor = '';
          cell.removeEventListener('pointermove', onMove);
          cell.removeEventListener('pointerup', onUp);
          cell.removeEventListener('pointercancel', onUp);
        };
        cell.addEventListener('pointermove', onMove);
        cell.addEventListener('pointerup', onUp);
        cell.addEventListener('pointercancel', onUp);
      });

      cell.addEventListener('pointermove', (e) => {
        const rect = cell.getBoundingClientRect();
        this.xyHover = { x: e.clientX - rect.left, y: e.clientY - rect.top };
        this.dirty = true;
      });
      cell.addEventListener('pointerleave', () => {
        this.xyHover = null;
        yBadge.classList.add('hidden');
        xBadge.classList.add('hidden');
        this.dirty = true;
      });

      this.xyEl = {
        cell,
        canvas,
        pad,
        yBadge,
        xBadge,
        tag,
        hudFps: hud.querySelector('.hud-fps'),
        hudPts: hud.querySelector('.hud-pts'),
      };
    }

    _renderXYPlot(page, buf) {
      if (!this.xyEl?.canvas || !buf) return;
      const { canvas, pad, yBadge, xBadge, tag, hudPts } = this.xyEl;
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.width / dpr;
      const h = canvas.height / dpr;
      const pw = Math.max(20, w - pad.left - pad.right);
      const ph = Math.max(20, h - pad.top - pad.bottom);

      const ctx = canvas.getContext('2d');
      ctx.save();
      ctx.scale(dpr, dpr);
      const light = document.documentElement.dataset.theme === 'light';
      const tc = this._themeColors();
      ctx.fillStyle = light ? '#F9FAFD' : '#0B0B10';
      ctx.fillRect(0, 0, w, h);

      const xCh = this._resolveXyXChannel(page);
      const allCh = this.pageAllSelectedChannels(page);
      const yChs = allCh.filter((c) => c !== xCh);
      const drawYs = yChs.length ? yChs : (xCh ? [xCh] : []);
      const xIdx = xCh ? this.slots.indexOf(xCh) : -1;
      if (tag) {
        const xLabel = xCh ? `CH${xIdx >= 0 ? xIdx : ''} ${xCh.split('.').pop()}` : '未选';
        tag.textContent = `XY 相图 · X=${xLabel}${page.xyEqualAspect ? ' · 1:1' : ''} · 尾迹 ${page.windowSec}s`;
      }
      if (hudPts) hudPts.textContent = `Pts: ${fmtPtsCount(buf.count)}`;

      const hasData = !!(xCh && drawYs.length && buf.count > 0);
      const xArr = hasData ? buf.cols.get(xCh) : null;
      const latestT = hasData ? buf.times[buf.linearIndex(buf.count - 1)] : 0;
      const minT = latestT - (page.windowSec || 10);
      const i0 = hasData ? Math.max(0, buf.findIndexByTime(minT)) : 0;
      const i1 = hasData ? buf.count - 1 : -1;
      const yArrs = hasData ? drawYs.map((p) => buf.cols.get(p)) : [];

      // Compute bounds (always fall back to [-1, 1] so X/Y axes are visible immediately)
      let b = (!page.dynamicY && this.xyBounds) ? { ...this.xyBounds } : null;
      if (!b) {
        let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
        for (let i = i0; i <= i1; i += 1) {
          const pos = buf.linearIndex(i);
          const xv = xArr ? xArr[pos] : NaN;
          if (!Number.isFinite(xv)) continue;
          if (xv < xMin) xMin = xv;
          if (xv > xMax) xMax = xv;
          for (let c = 0; c < yArrs.length; c += 1) {
            const yv = yArrs[c] ? yArrs[c][pos] : NaN;
            if (!Number.isFinite(yv)) continue;
            if (yv < yMin) yMin = yv;
            if (yv > yMax) yMax = yv;
          }
        }
        if (!Number.isFinite(xMin) || !Number.isFinite(yMin)) {
          b = { xMin: -1, xMax: 1, yMin: -1, yMax: 1 };
        } else {
          // Include origin (0, 0) in phase-plane auto-fit when within 2x data span
          const xSpanRaw = xMax - xMin;
          const ySpanRaw = yMax - yMin;
          if (xMin > 0 && xMin <= Math.max(xSpanRaw * 2, 1e-6)) xMin = 0;
          if (xMax < 0 && -xMax <= Math.max(xSpanRaw * 2, 1e-6)) xMax = 0;
          if (yMin > 0 && yMin <= Math.max(ySpanRaw * 2, 1e-6)) yMin = 0;
          if (yMax < 0 && -yMax <= Math.max(ySpanRaw * 2, 1e-6)) yMax = 0;
          const xPad = xMax === xMin ? (Math.abs(xMin) * 0.1 || 1) : (xMax - xMin) * 0.08;
          const yPad = yMax === yMin ? (Math.abs(yMin) * 0.1 || 1) : (yMax - yMin) * 0.08;
          b = { xMin: xMin - xPad, xMax: xMax + xPad, yMin: yMin - yPad, yMax: yMax + yPad };
        }
      }

      if (page.xyEqualAspect) {
        const xSpan = b.xMax - b.xMin;
        const ySpan = b.yMax - b.yMin;
        const scale = Math.max(xSpan / pw, ySpan / ph);
        const cx = (b.xMin + b.xMax) * 0.5;
        const cy = (b.yMin + b.yMax) * 0.5;
        b = {
          xMin: cx - scale * pw * 0.5,
          xMax: cx + scale * pw * 0.5,
          yMin: cy - scale * ph * 0.5,
          yMax: cy + scale * ph * 0.5,
        };
      }
      this._lastXyComputedBounds = b;

      const toPx = (v) => pad.left + ((v - b.xMin) / (b.xMax - b.xMin)) * pw;
      const toPy = (v) => pad.top + (1 - (v - b.yMin) / (b.yMax - b.yMin)) * ph;

      // Grid & ticks
      ctx.strokeStyle = tc.grid;
      ctx.lineWidth = 1;
      ctx.fillStyle = tc.axis;
      ctx.font = '10px "JetBrains Mono", Consolas, monospace';
      const ticks = 5;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (let t = 0; t <= ticks; t += 1) {
        const frac = t / ticks;
        const py = pad.top + frac * ph;
        const yv = b.yMax - frac * (b.yMax - b.yMin);
        ctx.beginPath();
        ctx.moveTo(pad.left, py);
        ctx.lineTo(pad.left + pw, py);
        ctx.stroke();
        ctx.fillText(fmtVal(yv), pad.left - 6, py);
      }
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (let t = 0; t <= ticks; t += 1) {
        const frac = t / ticks;
        const px = pad.left + frac * pw;
        const xv = b.xMin + frac * (b.xMax - b.xMin);
        ctx.beginPath();
        ctx.moveTo(px, pad.top);
        ctx.lineTo(px, pad.top + ph);
        ctx.stroke();
        ctx.fillText(fmtVal(xv), px, pad.top + ph + 5);
      }

      // Always draw solid X & Y phase-plane axes (at true origin x=0 / y=0 when in view, else clamped to edge)
      const axisColor = light ? 'rgba(15, 23, 42, 0.52)' : 'rgba(226, 232, 240, 0.45)';
      const originX = toPx(0);
      const originY = toPy(0);
      const drawXAxisY = Math.max(pad.top, Math.min(pad.top + ph, originY));
      const drawYAxisX = Math.max(pad.left, Math.min(pad.left + pw, originX));

      ctx.strokeStyle = axisColor;
      ctx.fillStyle = axisColor;
      ctx.lineWidth = 1.35;
      // Horizontal X axis + right arrowhead
      ctx.beginPath();
      ctx.moveTo(pad.left, drawXAxisY);
      ctx.lineTo(pad.left + pw, drawXAxisY);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(pad.left + pw, drawXAxisY);
      ctx.lineTo(pad.left + pw - 7, drawXAxisY - 3.5);
      ctx.lineTo(pad.left + pw - 7, drawXAxisY + 3.5);
      ctx.closePath();
      ctx.fill();
      // Vertical Y axis + top arrowhead
      ctx.beginPath();
      ctx.moveTo(drawYAxisX, pad.top + ph);
      ctx.lineTo(drawYAxisX, pad.top);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(drawYAxisX, pad.top);
      ctx.lineTo(drawYAxisX - 3.5, pad.top + 7);
      ctx.lineTo(drawYAxisX + 3.5, pad.top + 7);
      ctx.closePath();
      ctx.fill();

      // Axis labels ('X', 'Y', and '0' at origin when both zero lines are inside view)
      ctx.font = 'bold 10px "JetBrains Mono", Consolas, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = drawXAxisY < pad.top + 16 ? 'top' : 'bottom';
      ctx.fillText('X', pad.left + pw - 9, drawXAxisY < pad.top + 16 ? drawXAxisY + 4 : drawXAxisY - 4);
      ctx.textAlign = drawYAxisX > pad.left + pw - 20 ? 'right' : 'left';
      ctx.textBaseline = 'top';
      ctx.fillText('Y', drawYAxisX > pad.left + pw - 20 ? drawYAxisX - 6 : drawYAxisX + 6, pad.top + 4);
      if (originX >= pad.left && originX <= pad.left + pw && originY >= pad.top && originY <= pad.top + ph) {
        ctx.font = '10px "JetBrains Mono", Consolas, monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'top';
        ctx.fillText('0', originX - 4, originY + 3);
      }

      if (!hasData) {
        ctx.restore();
        return;
      }

      // Clip plot area & render each Y trajectory
      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left, pad.top, pw, ph);
      ctx.clip();

      const mode = page.plotMode || 'line';
      const totalPts = i1 - i0 + 1;
      const step = totalPts > 8000 ? Math.ceil(totalPts / 8000) : 1;

      for (let c = 0; c < drawYs.length; c += 1) {
        const col = this.colorForSlot(drawYs[c]);
        const yArr = yArrs[c];
        if (!xArr || !yArr) continue;
        let lastPx = NaN;
        let lastPy = NaN;

        if (mode !== 'points') {
          ctx.strokeStyle = col;
          ctx.lineWidth = 1.75;
          ctx.beginPath();
          let penDown = false;
          for (let i = i0; i <= i1; i += step) {
            const pos = buf.linearIndex(i);
            const xv = xArr[pos];
            const yv = yArr[pos];
            if (!Number.isFinite(xv) || !Number.isFinite(yv)) {
              penDown = false;
              continue;
            }
            const px = toPx(xv);
            const py = toPy(yv);
            if (!penDown) { ctx.moveTo(px, py); penDown = true; }
            else ctx.lineTo(px, py);
            lastPx = px;
            lastPy = py;
          }
          ctx.stroke();
        }

        if (mode !== 'line') {
          ctx.fillStyle = col;
          for (let i = i0; i <= i1; i += step) {
            const pos = buf.linearIndex(i);
            const xv = xArr[pos];
            const yv = yArr[pos];
            if (!Number.isFinite(xv) || !Number.isFinite(yv)) continue;
            const px = toPx(xv);
            const py = toPy(yv);
            ctx.fillRect(px - 1.5, py - 1.5, 3, 3);
            lastPx = px;
            lastPy = py;
          }
        }

        // Latest point highlight marker
        const endPos = buf.linearIndex(i1);
        const ex = xArr[endPos];
        const ey = yArr[endPos];
        if (Number.isFinite(ex) && Number.isFinite(ey)) {
          lastPx = toPx(ex);
          lastPy = toPy(ey);
        }
        if (Number.isFinite(lastPx) && Number.isFinite(lastPy)) {
          ctx.fillStyle = col;
          ctx.beginPath();
          ctx.arc(lastPx, lastPy, 4.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = light ? '#FFFFFF' : '#09090B';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }

      // Hover crosshair + red pills
      if (this.xyHover) {
        const hx = this.xyHover.x;
        const hy = this.xyHover.y;
        if (hx >= pad.left && hx <= pad.left + pw && hy >= pad.top && hy <= pad.top + ph) {
          ctx.strokeStyle = 'rgba(248, 113, 113, 0.72)';
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.moveTo(hx, pad.top);
          ctx.lineTo(hx, pad.top + ph);
          ctx.moveTo(pad.left, hy);
          ctx.lineTo(pad.left + pw, hy);
          ctx.stroke();
          ctx.setLineDash([]);

          const xVal = b.xMin + ((hx - pad.left) / pw) * (b.xMax - b.xMin);
          const yVal = b.yMax - ((hy - pad.top) / ph) * (b.yMax - b.yMin);
          yBadge.textContent = fmtVal(yVal);
          yBadge.style.top = `${hy}px`;
          yBadge.classList.remove('hidden');
          xBadge.textContent = fmtVal(xVal);
          xBadge.style.left = `${hx}px`;
          xBadge.style.top = `${pad.top + ph + 2}px`;
          xBadge.classList.remove('hidden');
        } else {
          yBadge.classList.add('hidden');
          xBadge.classList.add('hidden');
        }
      }

      ctx.restore();
      ctx.restore();
    }

    _currentXBounds() {
      if (this.viewX) return [...this.viewX];
      const u0 = this.plots[0];
      if (u0 && Number.isFinite(u0.scales.x.min) && Number.isFinite(u0.scales.x.max)) {
        return [u0.scales.x.min, u0.scales.x.max];
      }
      const page = this.activePage();
      const win = page?.windowSec || 10;
      return [0, win];
    }

    _currentLaneYBounds(laneIdx) {
      if (this.laneY.has(laneIdx)) return [...this.laneY.get(laneIdx)];
      const u = this.plots[laneIdx];
      if (u && Number.isFinite(u.scales.y.min) && Number.isFinite(u.scales.y.max)) {
        return [u.scales.y.min, u.scales.y.max];
      }
      return [-1, 1];
    }

    _bindWheelAndDrag(u, cell, laneIdx, cursorLayer, trigLayer) {
      cell.addEventListener('wheel', (e) => {
        e.preventDefault();
        const page = this.activePage();
        if (!page) return;
        const rect = u.over.getBoundingClientRect();
        const relX = e.clientX - rect.left;
        const relY = e.clientY - rect.top;
        const inLeftAxis = relX < 0;
        const inBottomAxis = relY > rect.height;

        let doX = page.wheelMode === 'xy' || page.wheelMode === 'x';
        let doY = page.wheelMode === 'xy' || page.wheelMode === 'y';
        if (inLeftAxis || e.ctrlKey) { doX = false; doY = true; }
        else if (inBottomAxis || e.shiftKey) { doX = true; doY = false; }

        const factor = e.deltaY < 0 ? 0.82 : 1 / 0.82;

        if (doX && rect.width > 10) {
          const [x0, x1] = this._currentXBounds();
          const span = x1 - x0;
          if (span > 1e-5 && span < 1e7) {
            const ratio = Math.min(1, Math.max(0, relX / rect.width));
            const anchor = x0 + span * ratio;
            const nextSpan = Math.max(0.002, span * factor);
            this.viewX = [anchor - nextSpan * ratio, anchor + nextSpan * (1 - ratio)];
            page.autoScroll = false;
          }
        }
        if (doY && rect.height > 10) {
          const [y0, y1] = this._currentLaneYBounds(laneIdx);
          const span = y1 - y0;
          if (span > 1e-8 && span < 1e12) {
            const ratio = 1 - Math.min(1, Math.max(0, relY / rect.height));
            const anchor = y0 + span * ratio;
            const nextSpan = Math.max(1e-6, span * factor);
            this.laneY.set(laneIdx, [anchor - nextSpan * ratio, anchor + nextSpan * (1 - ratio)]);
            page.dynamicY = false;
          }
        }
        this.dirty = true;
        this.renderPageTabs();
      }, { passive: false });

      u.over.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const activeEl = document.activeElement;
        if (activeEl && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName)) {
          activeEl.blur();
        }
        e.preventDefault();
        const page = this.activePage();

        // Shift + Left Drag -> Create / Move / Resize STA Statistics Region
        if (e.shiftKey && page) {
          const rect = u.over.getBoundingClientRect();
          const relX = Math.min(rect.width, Math.max(0, e.clientX - rect.left));
          const clickT = u.posToVal(relX, 'x');
          if (!Number.isFinite(clickT)) return;

          u.over.setPointerCapture(e.pointerId);
          let mode = 'create';
          let fixedT = clickT;
          let moveOffset = 0;
          let origSpan = 0;

          if (page.statsEnabled && page.statsRange) {
            const [r0, r1] = page.statsRange;
            const px0 = u.valToPos(r0, 'x');
            const px1 = u.valToPos(r1, 'x');
            if (Math.abs(relX - px0) <= 10) {
              mode = 'resize';
              fixedT = r1;
              u.over.style.cursor = 'ew-resize';
            } else if (Math.abs(relX - px1) <= 10) {
              mode = 'resize';
              fixedT = r0;
              u.over.style.cursor = 'ew-resize';
            } else if (relX > px0 && relX < px1) {
              mode = 'move';
              moveOffset = clickT - r0;
              origSpan = r1 - r0;
              u.over.style.cursor = 'move';
            } else {
              mode = 'create';
              fixedT = clickT;
              u.over.style.cursor = 'crosshair';
            }
          } else {
            page.statsEnabled = true;
            u.over.style.cursor = 'crosshair';
          }

          const onStaMove = (ev) => {
            const curRelX = Math.min(rect.width, Math.max(0, ev.clientX - rect.left));
            const curT = u.posToVal(curRelX, 'x');
            if (!Number.isFinite(curT)) return;
            if (mode === 'move') {
              const next0 = curT - moveOffset;
              page.statsRange = [next0, next0 + origSpan];
            } else {
              const a = Math.min(fixedT, curT);
              const b = Math.max(fixedT, curT);
              page.statsRange = [a, b];
            }
            this._statsCache = this._computeStats(page, laneIdx);
            this.dirty = true;
          };
          const onStaUp = () => {
            u.over.style.cursor = '';
            u.over.removeEventListener('pointermove', onStaMove);
            u.over.removeEventListener('pointerup', onStaUp);
            u.over.removeEventListener('pointercancel', onStaUp);
            this._statsCache = this._computeStats(page, laneIdx);
            this._savePages(true);
            this.dirty = true;
          };
          u.over.addEventListener('pointermove', onStaMove);
          u.over.addEventListener('pointerup', onStaUp);
          u.over.addEventListener('pointercancel', onStaUp);
          return;
        }

        u.over.setPointerCapture(e.pointerId);
        u.over.style.cursor = 'grabbing';
        const startX = e.clientX;
        const startY = e.clientY;
        const initX = this._currentXBounds();
        const initY = this._currentLaneYBounds(laneIdx);
        let moved = false;

        const onMove = (ev) => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          if (!moved && Math.hypot(dx, dy) < 2) return;
          moved = true;
          const ow = Math.max(1, u.over.clientWidth);
          const oh = Math.max(1, u.over.clientHeight);
          const shiftX = -(dx / ow) * (initX[1] - initX[0]);
          const shiftY = (dy / oh) * (initY[1] - initY[0]);
          this.viewX = [initX[0] + shiftX, initX[1] + shiftX];
          this.laneY.set(laneIdx, [initY[0] + shiftY, initY[1] + shiftY]);
          if (page) { page.autoScroll = false; page.dynamicY = false; }
          this.dirty = true;
        };
        const onUp = () => {
          u.over.style.cursor = '';
          u.over.removeEventListener('pointermove', onMove);
          u.over.removeEventListener('pointerup', onUp);
          u.over.removeEventListener('pointercancel', onUp);
          if (moved) this.renderPageTabs();
        };
        u.over.addEventListener('pointermove', onMove);
        u.over.addEventListener('pointerup', onUp);
        u.over.addEventListener('pointercancel', onUp);
      });

      // Persistent event delegation on cursorLayer (survives per-frame innerHTML re-render!)
      if (cursorLayer) {
        cursorLayer.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return;
          const xEl = e.target.closest('[data-sc-x]');
          const yEl = e.target.closest('[data-sc-y]');
          if (!xEl && !yEl) return;
          e.stopPropagation();
          e.preventDefault();
          const rect = u.over.getBoundingClientRect();
          if (xEl) {
            const ci = Number(xEl.dataset.scX);
            const onMove = (ev) => {
              const relX = Math.min(rect.width, Math.max(0, ev.clientX - rect.left));
              const nextT = u.posToVal(relX, 'x');
              if (Number.isFinite(nextT) && ci < this.xCursors.length) {
                this.xCursors[ci] = nextT;
                this.dirty = true;
              }
            };
            const onUp = () => {
              window.removeEventListener('pointermove', onMove);
              window.removeEventListener('pointerup', onUp);
              window.removeEventListener('pointercancel', onUp);
            };
            window.addEventListener('pointermove', onMove);
            window.addEventListener('pointerup', onUp);
            window.addEventListener('pointercancel', onUp);
          } else if (yEl) {
            const ci = Number(yEl.dataset.scY);
            const onMove = (ev) => {
              const relY = Math.min(rect.height, Math.max(0, ev.clientY - rect.top));
              const nextY = u.posToVal(relY, 'y');
              const arr = this.yCursors.get(laneIdx);
              if (arr && ci < arr.length && Number.isFinite(nextY)) {
                arr[ci] = nextY;
                this.dirty = true;
              }
            };
            const onUp = () => {
              window.removeEventListener('pointermove', onMove);
              window.removeEventListener('pointerup', onUp);
              window.removeEventListener('pointercancel', onUp);
            };
            window.addEventListener('pointermove', onMove);
            window.addEventListener('pointerup', onUp);
            window.addEventListener('pointercancel', onUp);
          }
        });

        cursorLayer.addEventListener('dblclick', (e) => {
          if (e.button !== 0) return;
          const xEl = e.target.closest('[data-sc-x]');
          const yEl = e.target.closest('[data-sc-y]');
          if (xEl && !e.ctrlKey) {
            e.stopPropagation();
            e.preventDefault();
            this.xCursors.splice(Number(xEl.dataset.scX), 1);
            this.dirty = true;
          } else if (yEl && e.ctrlKey) {
            e.stopPropagation();
            e.preventDefault();
            const arr = this.yCursors.get(laneIdx);
            if (arr) {
              arr.splice(Number(yEl.dataset.scY), 1);
              if (!arr.length) this.yCursors.delete(laneIdx);
              this.dirty = true;
            }
          }
        });
      }

      // Persistent drag delegation for horizontal orange Trigger Level line
      if (trigLayer) {
        trigLayer.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return;
          if (!e.target.closest('[data-sc-trig-level]')) return;
          e.stopPropagation();
          e.preventDefault();
          const rect = u.over.getBoundingClientRect();
          const onMove = (ev) => {
            const p = this.activePage();
            if (!p?.trigger?.enabled) return;
            const relY = Math.min(rect.height, Math.max(0, ev.clientY - rect.top));
            const nextLevel = u.posToVal(relY, 'y');
            if (Number.isFinite(nextLevel)) {
              p.trigger.level = nextLevel;
              this.dirty = true;
            }
          };
          const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
            this._savePages(true);
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
          window.addEventListener('pointercancel', onUp);
        });
      }

      // Synex-style Dual Measurement Cursors:
      // Left dblclick -> add X1, X2 (with dt/Hz yellow arrow), 3rd dblclick clears X cursors.
      // Ctrl + Left dblclick -> add Y1, Y2 (with dy yellow arrow), 3rd Ctrl+dblclick clears Y cursors.
      u.over.addEventListener('dblclick', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const rect = u.over.getBoundingClientRect();
        if (e.ctrlKey) {
          const relY = Math.min(rect.height, Math.max(0, e.clientY - rect.top));
          const yVal = u.posToVal(relY, 'y');
          if (!Number.isFinite(yVal)) return;
          const list = this.yCursors.get(laneIdx) || [];
          if (list.length >= 2) this.yCursors.delete(laneIdx);
          else this.yCursors.set(laneIdx, [...list, yVal]);
        } else {
          const relX = Math.min(rect.width, Math.max(0, e.clientX - rect.left));
          const xVal = u.posToVal(relX, 'x');
          if (!Number.isFinite(xVal)) return;
          if (this.xCursors.length >= 2) this.xCursors = [];
          else this.xCursors = [...this.xCursors, xVal];
        }
        this.dirty = true;
      });
    }

    /* ==================== Data Extraction & Fixed Purple Baseline ==================== */
    _extractLaneData(buf, channels, xMin, xMax, plotWidth) {
      const cols = channels.length;
      if (!buf || !buf.count || !cols) return Array.from({ length: cols + 1 }, () => []);

      const i0 = Math.max(0, buf.findIndexByTime(xMin) - 1);
      const i1 = Math.min(buf.count - 1, buf.findIndexByTime(xMax) + 1);
      if (i1 < i0) return Array.from({ length: cols + 1 }, () => []);

      const n = i1 - i0 + 1;
      const colArrays = channels.map((p) => buf.cols.get(p));
      if (n <= plotWidth * 2) {
        const xs = new Array(n);
        const ys = Array.from({ length: cols }, () => new Array(n));
        for (let i = 0; i < n; i += 1) {
          const p = buf.linearIndex(i0 + i);
          xs[i] = buf.times[p];
          for (let c = 0; c < cols; c += 1) {
            const v = colArrays[c] ? colArrays[c][p] : NaN;
            ys[c][i] = Number.isFinite(v) ? v : null;
          }
        }
        return [xs, ...ys];
      }

      const buckets = Math.max(200, plotWidth);
      const stride = n / buckets;
      const outLen = buckets * 2;
      const xs = new Array(outLen);
      const ys = Array.from({ length: cols }, () => new Array(outLen));
      for (let b = 0; b < buckets; b += 1) {
        const bStart = i0 + Math.floor(b * stride);
        const bEnd = Math.min(i1, i0 + Math.floor((b + 1) * stride) - 1);
        xs[b * 2] = buf.times[buf.linearIndex(bStart)];
        xs[b * 2 + 1] = buf.times[buf.linearIndex(Math.max(bStart, bEnd))];
        for (let c = 0; c < cols; c += 1) {
          const arr = colArrays[c];
          if (!arr) { ys[c][b * 2] = null; ys[c][b * 2 + 1] = null; continue; }
          let mn = Infinity, mx = -Infinity, hasGap = false;
          for (let j = bStart; j <= bEnd; j += 1) {
            const v = arr[buf.linearIndex(j)];
            if (Number.isFinite(v)) { if (v < mn) mn = v; if (v > mx) mx = v; }
            else hasGap = true;
          }
          ys[c][b * 2] = Number.isFinite(mn) ? mn : null;
          ys[c][b * 2 + 1] = hasGap ? null : (Number.isFinite(mx) ? mx : null);
        }
      }
      return [xs, ...ys];
    }

    _autoYBoundsFromData(data) {
      let mn = Infinity, mx = -Infinity;
      for (let c = 1; c < data.length; c += 1) {
        const arr = data[c];
        for (let i = 0; i < arr.length; i += 1) {
          const v = arr[i];
          if (Number.isFinite(v)) { if (v < mn) mn = v; if (v > mx) mx = v; }
        }
      }
      if (!Number.isFinite(mn) || !Number.isFinite(mx)) return [-1, 1];
      if (mn === mx) { const pad = Math.abs(mn) * 0.1 || 1; return [mn - pad, mx + pad]; }
      const pad = (mx - mn) * 0.08;
      return [mn - pad, mx + pad];
    }

    _updateNowBaseline(u, laneEl, latestT, xMin, xMax) {
      if (!laneEl || latestT == null || xMax <= xMin) {
        laneEl?.nowLine.classList.add('hidden');
        laneEl?.nowPill.classList.add('hidden');
        return;
      }
      const ratio = (latestT - xMin) / (xMax - xMin);
      if (ratio < 0 || ratio > 1) {
        laneEl.nowLine.classList.add('hidden');
        laneEl.nowPill.classList.add('hidden');
        return;
      }
      const plotLeft = u.bbox.left / devicePixelRatio;
      const plotTop = u.bbox.top / devicePixelRatio;
      const plotW = u.bbox.width / devicePixelRatio;
      const plotH = u.bbox.height / devicePixelRatio;
      const px = plotLeft + ratio * plotW;

      laneEl.nowLine.style.left = `${px}px`;
      laneEl.nowLine.style.top = `${plotTop}px`;
      laneEl.nowLine.style.height = `${plotH}px`;
      laneEl.nowLine.classList.remove('hidden');

      laneEl.nowPill.textContent = `${(latestT * 1000).toFixed(1)}`;
      laneEl.nowPill.style.left = `${px}px`;
      laneEl.nowPill.style.top = `${plotTop + plotH + 2}px`;
      laneEl.nowPill.classList.remove('hidden');
    }

    _sampleChannelAtTime(buf, path, tSec) {
      if (!buf || !buf.count) return NaN;
      const arr = buf.cols.get(path);
      if (!arr) return NaN;
      const idx = buf.findIndexByTime(tSec);
      const p1 = buf.linearIndex(idx);
      const t1 = buf.times[p1];
      if (idx === 0 || Math.abs(t1 - tSec) < 1e-6) return arr[p1];
      const p0 = buf.linearIndex(idx - 1);
      const t0 = buf.times[p0];
      const v0 = arr[p0];
      const v1 = arr[p1];
      if (!Number.isFinite(v0) || !Number.isFinite(v1) || t1 <= t0) return NaN;
      const alpha = Math.min(1, Math.max(0, (tSec - t0) / (t1 - t0)));
      return v0 + (v1 - v0) * alpha;
    }

    _renderMeasureCursors(u, laneEl, laneIdx, buf, channels, xMin, xMax, yMin, yMax) {
      const layer = laneEl?.cursorLayer;
      if (!layer) return;
      const xs = this.xCursors;
      const ys = this.yCursors.get(laneIdx) || [];
      if (!xs.length && !ys.length) {
        if (layer.childElementCount) layer.innerHTML = '';
        return;
      }

      const plotLeft = u.bbox.left / devicePixelRatio;
      const plotTop = u.bbox.top / devicePixelRatio;
      const plotW = u.bbox.width / devicePixelRatio;
      const plotH = u.bbox.height / devicePixelRatio;
      const parts = [];

      // Render X Cursors + Intersection Tracers + dt(Hz) yellow double arrow
      const xPixels = [];
      xs.forEach((tSec, ci) => {
        if (xMax <= xMin) return;
        const px = plotLeft + ((tSec - xMin) / (xMax - xMin)) * plotW;
        xPixels.push(px);
        if (px < plotLeft - 2 || px > plotLeft + plotW + 2) return;
        parts.push(`<div class="sc-x-line" data-sc-x="${ci}" style="left:${px}px;top:${plotTop}px;height:${plotH}px"></div>`);
        parts.push(`<div class="sc-x-pill" style="left:${px}px;top:${plotTop + plotH + 2}px">${(tSec * 1000).toFixed(2)}</div>`);

        // Per-channel Tracer circles + value labels at X cursor (stagger overlapping labels)
        if (buf && buf.count && yMax > yMin) {
          const usedLabelY = [];
          channels.forEach((pth) => {
            const v = this._sampleChannelAtTime(buf, pth, tSec);
            if (!Number.isFinite(v)) return;
            const py = plotTop + (1 - (v - yMin) / (yMax - yMin)) * plotH;
            if (py < plotTop - 6 || py > plotTop + plotH + 6) return;
            const col = this.colorForSlot(pth);
            const chTag = this.channelShortLabel(this.activePage(), pth).split(' ')[0];
            let labelOffset = 0;
            while (usedLabelY.some((uy) => Math.abs(uy - (py + labelOffset)) < 12)) {
              labelOffset -= 13;
            }
            usedLabelY.push(py + labelOffset);
            parts.push(`<div class="sc-tracer" style="left:${px}px;top:${py}px;color:${col}"><i class="sc-ring" style="border-color:${col}"></i><span style="transform:translateY(${labelOffset}px)">${escHtml(chTag)}: ${escHtml(this.formatChannelValue(pth, v))}</span></div>`);
          });
        }
      });

      if (xs.length === 2 && xPixels.length === 2) {
        const dtMs = Math.abs(xs[1] - xs[0]) * 1000;
        const hzTxt = dtMs > 1e-4 ? ` (${(1000 / dtMs).toFixed(2)} Hz)` : '';
        const x1 = Math.max(plotLeft, Math.min(plotLeft + plotW, Math.min(xPixels[0], xPixels[1])));
        const x2 = Math.max(plotLeft, Math.min(plotLeft + plotW, Math.max(xPixels[0], xPixels[1])));
        if (x2 - x1 >= 4) {
          const arrowY = plotTop + plotH - 12;
          parts.push(`<div class="sc-dt-bar" style="left:${x1}px;width:${x2 - x1}px;top:${arrowY}px"><span class="sc-dt-label">dt = ${dtMs.toFixed(2)} ms${hzTxt}</span></div>`);
        }
      }

      // Render Y Cursors + dy yellow vertical double arrow
      const yPixels = [];
      ys.forEach((yVal, ci) => {
        if (yMax <= yMin) return;
        const py = plotTop + (1 - (yVal - yMin) / (yMax - yMin)) * plotH;
        yPixels.push(py);
        if (py < plotTop - 2 || py > plotTop + plotH + 2) return;
        parts.push(`<div class="sc-y-line" data-sc-y="${ci}" style="left:${plotLeft}px;width:${plotW}px;top:${py}px"></div>`);
        parts.push(`<div class="sc-y-pill" style="top:${py}px">${fmtVal(yVal)}</div>`);
      });

      if (ys.length === 2 && yPixels.length === 2) {
        const dy = Math.abs(ys[1] - ys[0]);
        const y1 = Math.max(plotTop, Math.min(plotTop + plotH, Math.min(yPixels[0], yPixels[1])));
        const y2 = Math.max(plotTop, Math.min(plotTop + plotH, Math.max(yPixels[0], yPixels[1])));
        if (y2 - y1 >= 6) {
          const arrowX = plotLeft + 10;
          parts.push(`<div class="sc-dy-bar" style="left:${arrowX}px;top:${y1}px;height:${y2 - y1}px"><span class="sc-dy-label">dy = ${fmtVal(dy)}</span></div>`);
        }
      }

      layer.innerHTML = parts.join('');
    }

    /* ==================== Region Statistics (STA) ==================== */
    _computeStats(page, laneIdx) {
      const buf = this.activeBuffer();
      if (!page || !page.statsEnabled || !page.statsRange || !buf) return null;
      const channels = this.laneChannels(page, laneIdx);
      const ch = (page.statsChannel && channels.includes(page.statsChannel))
        ? page.statsChannel
        : channels[0];
      const [t0, t1] = page.statsRange[0] <= page.statsRange[1]
        ? page.statsRange
        : [page.statsRange[1], page.statsRange[0]];
      const chIdx = ch ? this.slots.indexOf(ch) : -1;
      const chLabel = ch ? `CH${chIdx >= 0 ? chIdx : ''} ${ch.split('.').pop()}` : '无通道';
      const base = { ch, chLabel, color: ch ? this.colorForSlot(ch) : '#60A5FA', t0, t1, count: 0 };
      if (!ch || !buf.count) return base;

      const arr = buf.cols.get(ch);
      if (!arr) return base;
      const i0 = buf.findIndexByTime(t0);
      const i1 = buf.findIndexByTime(t1);
      let count = 0;
      let sum = 0;
      let sumSq = 0;
      let min = Infinity;
      let max = -Infinity;
      for (let i = i0; i <= i1 && i < buf.count; i += 1) {
        const p = buf.linearIndex(i);
        const t = buf.times[p];
        if (t < t0 || t > t1) continue;
        const v = arr[p];
        if (!Number.isFinite(v)) continue;
        count += 1;
        sum += v;
        sumSq += v * v;
        if (v < min) min = v;
        if (v > max) max = v;
      }
      if (!count) return base;
      const mean = sum / count;
      const rms = Math.sqrt(sumSq / count);
      const variance = Math.max(0, sumSq / count - mean * mean);
      return {
        ...base,
        count,
        mean,
        rms,
        min,
        max,
        pp: max - min,
        stdDev: Math.sqrt(variance),
      };
    }

    _renderStatsOverlay(u, laneEl, laneIdx, page, xMin, xMax) {
      const layer = laneEl?.staLayer;
      const board = laneEl?.staBoard;
      if (!layer || !board) return;

      if (!page?.statsEnabled || !page.statsRange) {
        if (layer.childElementCount) layer.innerHTML = '';
        board.classList.add('hidden');
        return;
      }

      const [t0, t1] = page.statsRange[0] <= page.statsRange[1]
        ? page.statsRange
        : [page.statsRange[1], page.statsRange[0]];
      const plotLeft = u.bbox.left / devicePixelRatio;
      const plotTop = u.bbox.top / devicePixelRatio;
      const plotW = u.bbox.width / devicePixelRatio;
      const plotH = u.bbox.height / devicePixelRatio;

      if (xMax > xMin) {
        const rawX0 = plotLeft + ((t0 - xMin) / (xMax - xMin)) * plotW;
        const rawX1 = plotLeft + ((t1 - xMin) / (xMax - xMin)) * plotW;
        const left = Math.max(plotLeft, Math.min(plotLeft + plotW, rawX0));
        const right = Math.max(plotLeft, Math.min(plotLeft + plotW, rawX1));
        if (right - left >= 2) {
          layer.innerHTML = `<div class="sc-sta-band" style="left:${left}px;top:${plotTop}px;width:${right - left}px;height:${plotH}px"><span class="sc-sta-tag">STA</span></div>`;
        } else if (layer.childElementCount) {
          layer.innerHTML = '';
        }
      }

      if (laneIdx !== this.activeLaneIndex()) {
        board.classList.add('hidden');
        return;
      }

      const st = this._statsCache || this._computeStats(page, laneIdx);
      this._statsCache = st;
      if (!st) {
        board.classList.add('hidden');
        return;
      }
      const rangeTxt = `${(st.t0 * 1000).toFixed(2)} ms - ${(st.t1 * 1000).toFixed(2)} ms`;
      const f = (v) => (st.count > 0 && Number.isFinite(v) ? fmtVal(v) : 'NA');
      board.innerHTML = `
        <div class="sta-head" style="color:${st.color}"><span>${escHtml(st.chLabel)}</span><span class="sta-meta">${page.statsLive ? 'LIVE' : 'HOLD'} · ${st.count} pts</span></div>
        <div class="sta-range">Range: ${rangeTxt}</div>
        <div class="sta-grid">
          <span>Mean: <b>${f(st.mean)}</b></span><span>RMS: <b>${f(st.rms)}</b></span>
          <span>Min: <b>${f(st.min)}</b></span><span>Max: <b>${f(st.max)}</b></span>
          <span>P-P: <b>${f(st.pp)}</b></span><span>StdDev: <b>${f(st.stdDev)}</b></span>
        </div>
      `;
      board.style.left = `${plotLeft + 8}px`;
      board.style.top = `${plotTop + 6}px`;
      board.classList.remove('hidden');
    }

    _renderTriggerOverlay(u, laneEl, page, channels, xMin, xMax, yMin, yMax) {
      const layer = laneEl?.trigLayer;
      if (!layer) return;
      const cfg = page?.trigger;
      if (!cfg?.enabled) {
        if (layer.childElementCount) layer.innerHTML = '';
        return;
      }

      const plotLeft = u.bbox.left / devicePixelRatio;
      const plotTop = u.bbox.top / devicePixelRatio;
      const plotW = u.bbox.width / devicePixelRatio;
      const plotH = u.bbox.height / devicePixelRatio;
      const parts = [];

      // Horizontal draggable trigger level line on lanes displaying the trigger source channel
      const srcCh = this._resolveTriggerChannel(page);
      if (srcCh && channels.includes(srcCh) && yMax > yMin) {
        const py = plotTop + (1 - (cfg.level - yMin) / (yMax - yMin)) * plotH;
        const clampedY = Math.max(plotTop, Math.min(plotTop + plotH, py));
        const inView = py >= plotTop - 2 && py <= plotTop + plotH + 2;
        if (inView) {
          parts.push(`<div class="sc-trig-level" data-sc-trig-level="1" style="left:${plotLeft}px;width:${plotW}px;top:${py}px" title="上下拖拽调整触发电平"></div>`);
        }
        parts.push(`<div class="sc-trig-pill ${inView ? '' : 'is-clamped'}" data-sc-trig-level="1" style="top:${clampedY}px" title="上下拖拽调整触发电平">T ${fmtVal(cfg.level)}</div>`);
      }

      // Vertical trigger timestamp marker across all lanes when triggered/capturing
      const rt = this._getTriggerState(page);
      if (rt?.trigTime != null && xMax > xMin) {
        const px = plotLeft + ((rt.trigTime - xMin) / (xMax - xMin)) * plotW;
        if (px >= plotLeft - 2 && px <= plotLeft + plotW + 2) {
          parts.push(`<div class="sc-trig-vline" style="left:${px}px;top:${plotTop}px;height:${plotH}px"><span class="sc-trig-vtag">T</span></div>`);
        }
      }

      layer.innerHTML = parts.join('');
    }

    /* ==================== Screenshot Copy & Current-Lane CSV Export ==================== */
    async copyPlotScreenshot() {
      const page = this.activePage();
      const canvases = page?.coordMode === 'xy'
        ? (this.xyEl?.canvas ? [this.xyEl.canvas] : [])
        : [...this.plots.map((u) => u.ctx?.canvas), this.fftPlot?.ctx?.canvas].filter(Boolean);
      if (!canvases.length) {
        this.onAction('toast', '暂无波形可截图');
        return;
      }
      const totalW = Math.max(...canvases.map((c) => c.width));
      const totalH = canvases.reduce((acc, c) => acc + c.height, 0);
      const out = document.createElement('canvas');
      out.width = totalW;
      out.height = totalH;
      const ctx = out.getContext('2d');
      const light = document.documentElement.dataset.theme === 'light';
      ctx.fillStyle = light ? '#F9FAFD' : '#0B0B10';
      ctx.fillRect(0, 0, totalW, totalH);
      let yOff = 0;
      for (const c of canvases) {
        ctx.drawImage(c, 0, yOff);
        yOff += c.height;
      }

      const blob = await new Promise((resolve) => out.toBlob(resolve, 'image/png'));
      if (!blob) {
        this.onAction('toast', '截图生成失败');
        return;
      }
      try {
        if (navigator.clipboard && typeof window.ClipboardItem !== 'undefined') {
          await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })]);
          this.onAction('toast', `已复制 ${page?.name || '示波器'} 截图到剪贴板`);
          return;
        }
      } catch {}
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `axon-scope-${(page?.name || 'page').replace(/\s+/g, '_')}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.onAction('toast', '剪贴板不可用，已下载 PNG 截图');
    }

    exportCurrentLaneCsv(laneIdx = this.activeLaneIndex()) {
      const page = this.activePage();
      const buf = this.activeBuffer();
      if (!page || !buf || !buf.count) {
        this.onAction('toast', '当前示波页暂无缓存数据可保存');
        return;
      }
      const channels = this.laneChannels(page, laneIdx);
      const cols = channels.length ? channels : this.pageAllSelectedChannels(page);
      if (!cols.length) {
        this.onAction('toast', '当前分栏未选择任何通道');
        return;
      }
      const colArrays = cols.map((p) => buf.cols.get(p));
      const header = ['t_ms', ...cols.map((p) => {
        const idx = this.slots.indexOf(p);
        return `CH${idx >= 0 ? idx : ''}_${p}`;
      })].join(',');
      const lines = [header];
      for (let i = 0; i < buf.count; i += 1) {
        const pos = buf.linearIndex(i);
        const tMs = (buf.times[pos] * 1000).toFixed(3);
        const vals = colArrays.map((arr) => {
          const v = arr ? arr[pos] : NaN;
          return Number.isFinite(v) ? String(v) : '';
        });
        lines.push(`${tMs},${vals.join(',')}`);
      }
      const csv = `\uFEFF${lines.join('\r\n')}\r\n`;
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const safeName = (page.name || 'page').replace(/[^\w\u4e00-\u9fa5-]+/g, '_');
      const filename = `axon_${safeName}_lane${laneIdx + 1}_${stamp}.csv`;
      const fallback = () => {
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        this.onAction('toast', `已下载 ${cols.length} 通道共 ${buf.count} 点 CSV`);
      };
      this.onAction('export-scope-csv', { filename, content: csv, fallback });
    }

    _tick(now) {
      const page = this.activePage();
      const buf = this.activeBuffer();
      const anyCh = this.pageAllSelectedChannels(page).length > 0;

      if (this.emptyEl) {
        const noSamples = !buf || buf.count === 0;
        this.emptyEl.classList.toggle('hidden', anyCh && !noSamples);
        if (!anyCh) {
          this.emptyEl.innerHTML = '<span>请在下方 <strong>Frame Inspector</strong> 点击 <strong>● 波形</strong> 或右键画布选择通道</span>';
        } else if (noSamples) {
          this.emptyEl.innerHTML = '<span>等待数据流 · 右键画布可开启 <strong>演示波形信号</strong> 或配置分栏与 XY 容量</span>';
        }
      }

      if (this.dirty && this.renderEnabled && this.stageFocused && page && buf) {
        if (page.coordMode === 'xy' && this.xyEl) {
          this._renderXYPlot(page, buf);
          this.framesRendered += 1;
          this.dirty = false;
        } else if (this.plots.length) {
          const win = page.windowSec || 10;
          const ratio = page.baselineRatio || 0.88;
          const latestT = buf.count > 0 ? buf.times[buf.linearIndex(buf.count - 1)] : null;
          let xMin = 0;
          let xMax = win;

          // Fixed right-side purple baseline or Trigger-anchored X window
          const trigCfg = page.trigger;
          const trigRt = trigCfg?.enabled ? this._getTriggerState(page) : null;
          const useTrigAnchor = page.autoScroll && trigCfg?.enabled && trigRt?.trigTime != null && (
            trigCfg.mode === 'normal' ||
            (trigCfg.mode === 'auto' && latestT != null && (latestT - trigRt.trigTime) <= Math.max(1.2, win * 0.6))
          );

          if (useTrigAnchor) {
            const pre = trigCfg.preRatio || 0.2;
            xMin = trigRt.trigTime - win * pre;
            xMax = trigRt.trigTime + win * (1 - pre);
          } else if (page.autoScroll || !this.viewX) {
            if (latestT != null) {
              xMin = latestT - win * ratio;
              xMax = latestT + win * (1 - ratio);
            }
          } else {
            [xMin, xMax] = this.viewX;
          }

          this.plots.forEach((u, laneIdx) => {
            const channels = this.laneChannels(page, laneIdx);
            const pw = Math.max(200, Math.floor(u.bbox.width / devicePixelRatio));
            const data = this._extractLaneData(buf, channels, xMin, xMax, pw);
            const [yMin, yMax] = (!page.dynamicY && this.laneY.has(laneIdx))
              ? this.laneY.get(laneIdx)
              : this._autoYBoundsFromData(data);
            if (!page.dynamicY && !this.laneY.has(laneIdx)) this.laneY.set(laneIdx, [yMin, yMax]);
            u.batch(() => {
              u.setData(data, false);
              u.setScale('x', { min: xMin, max: xMax });
              u.setScale('y', { min: yMin, max: yMax });
            });
            const el = this.laneEls[laneIdx];
            this._updateNowBaseline(u, el, latestT, xMin, xMax);
            this._renderMeasureCursors(u, el, laneIdx, buf, channels, xMin, xMax, yMin, yMax);
            if (page.statsEnabled && page.statsLive && laneIdx === this.activeLaneIndex() && now - this.lastStatsEmitTs >= 200) {
              this.lastStatsEmitTs = now;
              this._statsCache = this._computeStats(page, laneIdx);
            }
            this._renderStatsOverlay(u, el, laneIdx, page, xMin, xMax);
            this._renderTriggerOverlay(u, el, page, channels, xMin, xMax, yMin, yMax);
            if (el?.hudPts) el.hudPts.textContent = `Pts: ${fmtPtsCount(buf.count)}`;
          });

          if (page.fft?.enabled && this.fftPlot && now - this.lastFftEmitTs >= 100) {
            this.lastFftEmitTs = now;
            this._updateFftPlot(page, buf);
          }

          this.framesRendered += 1;
          this.dirty = false;
        }
      }

      if (now - this.lastFpsTs >= 1000) {
        this.fpsValue = (this.framesRendered * 1000) / (now - this.lastFpsTs);
        this.framesRendered = 0;
        this.lastFpsTs = now;
        for (const el of this.laneEls) {
          if (el.hudFps) el.hudFps.textContent = `FPS: ${this.fpsValue.toFixed(1)}`;
        }
        if (this.xyEl?.hudFps) this.xyEl.hudFps.textContent = `FPS: ${this.fpsValue.toFixed(1)}`;
      }

      this.rafId = requestAnimationFrame(this._tick);
    }
  }

  window.AxonScopeManager = AxonScopeManager;
  window.AxonTriggerEval = evaluateTriggerTransition;
  window.AxonComputeFFT = computeFFT;
  window.AxonCompileMath = compileMathExpr;
  window.axonFmtVal = fmtVal;
})();
