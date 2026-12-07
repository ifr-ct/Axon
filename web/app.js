const $ = (selector) => document.querySelector(selector);
const esc = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const address = (value) => '0x' + value.toString(16).toUpperCase().padStart(8, '0');
const typeLabel = (symbol) => symbol.type === 'bool' ? 'bool' : ['f32', 'i32', 'u32', 'i16', 'u16', 'i8', 'u8'][symbol.type_id];
const typeClass = (symbol) => !symbol ? '' : symbol.type === 'bool' ? 'bool' : symbol.type_id === 0 ? 'float' : 'int';
const isScopeWindow = document.documentElement.dataset.windowMode === 'scope';

const icons = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/>',
  connect: '<rect x="3" y="8" width="6" height="8" rx="2"/><rect x="15" y="8" width="6" height="8" rx="2"/><path d="M9 12h6M6 5v3m12-3v3M6 16v3m12-3v3"/>',
  settings: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3" fill="currentColor"/><circle cx="16" cy="17" r="3" fill="currentColor"/>',
  reload: '<path d="M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 13 3M18 18A8 8 0 0 1 5 15"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
  file: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9ZM14 3v6h6M8 13h8m-8 4h5"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a6.8 6.8 0 0 0 10.5 10.5Z"/>',
};
document.querySelectorAll('[data-icon]').forEach((el) => {
  if (icons[el.dataset.icon]) {
    el.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[el.dataset.icon]}</svg>`;
  }
});

let scopeInstance = null;

function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('axon-theme', next); } catch {}
  const toggle = $('#theme-toggle');
  if (toggle) {
    const label = next === 'dark' ? '切换到浅色模式' : '切换到深色模式';
    const iconName = next === 'dark' ? 'sun' : 'moon';
    toggle.title = label;
    toggle.setAttribute('aria-label', label);
    toggle.innerHTML = `<i data-icon="${iconName}"><svg viewBox="0 0 24 24" aria-hidden="true">${icons[iconName]}</svg></i>`;
  }
  if (scopeInstance) scopeInstance.refreshTheme();
}
applyTheme(document.documentElement.dataset.theme || 'dark');
$('#theme-toggle')?.addEventListener('click', () => {
  applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
});
window.addEventListener('storage', (e) => {
  if (e.key === 'axon-theme' && (e.newValue === 'light' || e.newValue === 'dark')) {
    applyTheme(e.newValue);
  }
});

let state = null;
let outputFormat = 'hex';
let currentView = 'workspace';
let sourceTab = 'all';      // 'all' | 'favorites'
let stageTab = 'scope';     // 'scope' | 'payload' | 'log'
let busy = false;
let dragging = null;
let toastTimer;
let lastSnapshot = '';
let workspaceGeneration = null;
let lastWorkspaceFirmwarePath = null;
let lastLoadingFirmwarePath = '';
let workspaceDialogAction = 'open';
const openBranches = new Set();
const searchBranchOverrides = new Map();
const recordExcluded = new Set();
let browserScopeWin = null;

function toast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 4500);
}

async function request(action, data = {}) {
  const response = await fetch('/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Api-Token': $('meta[name="api-token"]').content },
    body: JSON.stringify({ action, data }),
  });
  if (!response.ok) throw new Error(`Backend returned ${response.status}`);
  const result = await response.json();
  if (result.request_error) throw new Error(result.request_error);
  return result;
}

function applySnapshot(next) {
  if (!next || !Array.isArray(next.slots) || !next.settings) return;
  if (next.firmware?.symbols_unchanged && state?.firmware?.revision === next.firmware.revision && Array.isArray(state.firmware.symbols)) {
    next.firmware = { ...next.firmware, symbols: state.firmware.symbols };
    delete next.firmware.symbols_unchanged;
  }
  const lightState = state?.firmware ? { ...state, firmware: { ...state.firmware, symbols: undefined } } : state;
  const lightNext = next.firmware ? { ...next, firmware: { ...next.firmware, symbols: undefined } } : next;
  const serialized = JSON.stringify(lightNext);
  if (serialized !== lastSnapshot) {
    const oldError = state?.error;
    const wasChanged = state?.changed;
    const workspaceOnly = lightState && JSON.stringify({ ...lightState, workspace: undefined }) === JSON.stringify({ ...lightNext, workspace: undefined });
    state = next;
    lastSnapshot = serialized;
    if (workspaceOnly) renderWorkspace();
    else render();
    if (state.error && state.error !== oldError) toast(state.error);
    if (!isScopeWindow && state.changed && !wasChanged) openReparseDialog();
  }
}

async function api(action, data = {}, silent = false) {
  if (busy) return;
  busy = true;
  try {
    const next = await request(action, data);
    applySnapshot(next);
    return next;
  } catch (error) {
    if (!silent) toast(error.message);
  } finally {
    busy = false;
  }
}

function symbolMap() { return new Map((state?.firmware?.symbols || []).map((s) => [s.path, s])); }
function matches(symbol, path) {
  const query = ($('#search')?.value || '').toLowerCase().trim();
  return !query || path.toLowerCase().includes(query) || (symbol && (address(symbol.address).toLowerCase().includes(query) || symbol.type.includes(query)));
}
function empty(text) { return `<div class="empty-note">${esc(text)}</div>`; }

function selectedRecordColumns() {
  const slots = Array.isArray(state?.slots) ? state.slots : [];
  for (const path of [...recordExcluded]) {
    if (!slots.includes(path)) recordExcluded.delete(path);
  }
  return slots.filter((path) => !recordExcluded.has(path));
}

/* ==================== Resizable Splitters (Mouse Drag + Persistence) ==================== */
function initSplitters() {
  if (isScopeWindow) return;
  const workbench = $('#workspace');
  const rightStack = $('#right-stack');
  const vSplit = $('#v-splitter');
  const hSplit = $('#h-splitter');

  try {
    const savedW = localStorage.getItem('axon-left-w');
    if (savedW) workbench.style.setProperty('--left-pane-width', savedW);
    const savedH = localStorage.getItem('axon-top-h');
    if (savedH) rightStack.style.setProperty('--top-pane-height', savedH);
  } catch {}

  if (vSplit) {
    vSplit.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      vSplit.setPointerCapture(e.pointerId);
      vSplit.classList.add('is-dragging');
      const rect = workbench.getBoundingClientRect();
      const onMove = (ev) => {
        const pct = Math.min(66, Math.max(24, ((ev.clientX - rect.left - 12) / (rect.width - 24)) * 100));
        const val = `${pct.toFixed(2)}%`;
        workbench.style.setProperty('--left-pane-width', val);
        try { localStorage.setItem('axon-left-w', val); } catch {}
      };
      const onUp = () => {
        vSplit.classList.remove('is-dragging');
        vSplit.removeEventListener('pointermove', onMove);
        vSplit.removeEventListener('pointerup', onUp);
      };
      vSplit.addEventListener('pointermove', onMove);
      vSplit.addEventListener('pointerup', onUp);
    });
    vSplit.addEventListener('dblclick', () => {
      workbench.style.setProperty('--left-pane-width', '41%');
      try { localStorage.setItem('axon-left-w', '41%'); } catch {}
    });
  }

  if (hSplit) {
    hSplit.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      hSplit.setPointerCapture(e.pointerId);
      hSplit.classList.add('is-dragging');
      const rect = rightStack.getBoundingClientRect();
      const onMove = (ev) => {
        const pct = Math.min(76, Math.max(22, ((ev.clientY - rect.top) / rect.height) * 100));
        const val = `${pct.toFixed(2)}%`;
        rightStack.style.setProperty('--top-pane-height', val);
        try { localStorage.setItem('axon-top-h', val); } catch {}
      };
      const onUp = () => {
        hSplit.classList.remove('is-dragging');
        hSplit.removeEventListener('pointermove', onMove);
        hSplit.removeEventListener('pointerup', onUp);
      };
      hSplit.addEventListener('pointermove', onMove);
      hSplit.addEventListener('pointerup', onUp);
    });
    hSplit.addEventListener('dblclick', () => {
      rightStack.style.setProperty('--top-pane-height', '46%');
      try { localStorage.setItem('axon-top-h', '46%'); } catch {}
    });
  }
}
initSplitters();

/* ==================== Oscilloscope Initialization & Controls ==================== */
function syncInspectorScopeSummary() {
  const btn = $('#scope-toggle-all');
  if (!btn || !scopeInstance) return;
  const slots = state?.slots || [];
  const page = scopeInstance.activePage();
  const count = scopeInstance.activePageSelectedChannels().length;
  const laneSuffix = page && page.laneCount > 1 ? ` · 栏${scopeInstance.activeLaneIndex() + 1}` : '';
  btn.textContent = `● ${page ? page.name : 'Page 1'}${laneSuffix} 波形 ${count} / ${slots.length}`;
  btn.disabled = !slots.length;
}

function initScope() {
  if (typeof window.AxonScopeManager !== 'function') return;
  scopeInstance = new window.AxonScopeManager({
    host: $('#scope-plot'),
    tabsHost: $('#scope-page-tabs'),
    sidebarEl: $('#scope-value-sidebar'),
    sidebarListEl: $('#scope-value-list'),
    sidebarToggleBtn: $('#scope-sidebar-toggle'),
    recToggleBtn: $('#scope-rec-toggle'),
    trigBadgeBtn: $('#scope-trig-badge'),
    emptyEl: $('#scope-empty'),
    menuEl: $('#scope-context-menu'),
    token: $('meta[name="api-token"]').content,
    isStandalone: isScopeWindow,
    onPagesChange: () => {
      if (state && !isScopeWindow) render();
      else syncInspectorScopeSummary();
    },
    onAction: async (act, payload) => {
      if (act === 'focus-scope-tab') {
        if (stageTab !== 'scope') setStageTab('scope');
      } else if (act === 'toggle-demo') {
        if (state?.scope?.demo_running) await api('scope_demo_stop');
        else await api('scope_demo_start', { hz: 100 });
      } else if (act === 'toast' && payload) {
        toast(String(payload));
      } else if (act === 'blackbox-config' && payload) {
        const res = await api('blackbox_config', payload);
        if (res?.blackbox) {
          toast(res.blackbox.enabled
            ? `后端黑匣子已启动 · 命中将自动保存至 ${res.blackbox.output_dir}`
            : '后端黑匣子已停止');
        }
      } else if (act === 'export-scope-csv' && payload) {
        try {
          const res = await request('scope_export_csv', { filename: payload.filename, content: payload.content });
          if (!res || res.cancelled) return;
          if (res.saved_path) {
            toast(`CSV 已保存：${res.saved_path}`);
          } else if (res.fallback_download && typeof payload.fallback === 'function') {
            payload.fallback();
          }
        } catch (error) {
          toast(error.message);
        }
      }
    },
  });

  scopeInstance.renderPageTabs();
  $('#scope-popout')?.addEventListener('click', openScopePopout);
  $('#scope-focus-win')?.addEventListener('click', openScopePopout);
  $('#scope-toggle-all')?.addEventListener('click', () => {
    scopeInstance?.toggleAllOnActivePage();
  });

  scopeInstance.startStream();
}

async function openScopePopout() {
  const result = await api('scope_open_window');
  if (!result) return;
  if (!result.native_window && result.scope_url) {
    browserScopeWin = window.open(result.scope_url, 'axon-scope-window', 'width=1280,height=760');
    if (browserScopeWin) browserScopeWin.focus();
  }
  syncScopeStreamState();
}

function isPopoutActive() {
  if (isScopeWindow) return false;
  const nativeOpen = !!state?.scope?.window_open;
  const browserOpen = !!(browserScopeWin && !browserScopeWin.closed);
  return nativeOpen || browserOpen;
}

function syncScopeStreamState() {
  if (!scopeInstance) return;
  const popped = isPopoutActive();
  $('#scope-popout-mask')?.classList.toggle('hidden', !popped);
  scopeInstance.renderEnabled = isScopeWindow || (currentView === 'workspace' && !popped);
  scopeInstance.stageFocused = isScopeWindow || stageTab === 'scope';
  scopeInstance.renderPageTabs();
  if (isScopeWindow || currentView === 'workspace') scopeInstance.startStream();
  else scopeInstance.stopStream();
}

function setSourceTab(tab) {
  sourceTab = tab === 'favorites' ? 'favorites' : 'all';
  document.querySelectorAll('[data-source-tab]').forEach((btn) => {
    const active = btn.dataset.sourceTab === sourceTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $('#symbol-tree').classList.toggle('hidden', sourceTab !== 'all');
  $('#favorites-list').classList.toggle('hidden', sourceTab !== 'favorites');
  $('#parser-notes').classList.toggle('hidden', sourceTab !== 'all');
}

function setStageTab(tab) {
  stageTab = ['scope', 'payload', 'log'].includes(tab) ? tab : 'scope';
  document.querySelectorAll('[data-stage-tab]').forEach((btn) => {
    const active = btn.dataset.stageTab === stageTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $('#stage-panel-scope').classList.toggle('hidden', stageTab !== 'scope');
  $('#stage-panel-payload').classList.toggle('hidden', stageTab !== 'payload');
  $('#stage-panel-log').classList.toggle('hidden', stageTab !== 'log');
  syncScopeStreamState();
  if (stageTab === 'scope' && scopeInstance) {
    scopeInstance.dirty = true;
    scopeInstance._resizePlotsToHost();
  }
}

initScope();

/* ==================== Render ==================== */
function render() {
  renderWorkspace();
  const firmware = state.firmware;
  const symbols = symbolMap();

  // Topbar Firmware Capsule & Footprint Strip
  $('#firmware-name-label').textContent = firmware ? firmware.name : 'No firmware';
  $('#firmware-toggle').title = firmware ? `${firmware.name} · ${address(firmware.fingerprint)}\n${state.workspace?.firmware_path || ''}` : '点击加载 .axf 固件';
  $('#load-state').textContent = state.loading ? 'Parsing DWARF…' : firmware ? `${firmware.symbols.length} variables` : 'ELF + DWARF · ARM Cortex';
  ['#load', '#browse', '#demo', '#reload'].forEach((id) => { const el = $(id); if (el) el.disabled = state.loading; });
  $('#change-alert .dot')?.classList.toggle('hidden', !state.changed);
  $('#change-alert').title = state.changed ? '固件已更新，请确认已烧录后重新解析' : '固件文件未变更';

  $('#fingerprint').textContent = firmware ? address(firmware.fingerprint) : '0x————————';
  $('#fingerprint-source').textContent = firmware ? firmware.fingerprint_source : '等待加载固件';
  $('#frame-status-dot').className = `status-dot ${state.frame ? '' : state.slots.length ? 'amber' : 'gray'}`;
  $('#metric-channels').innerHTML = `${state.slots.length}<small>/${state.settings.max_channels}</small>`;
  $('#metric-size').textContent = state.frame ? `${state.frame.size} B` : '—';
  $('#metric-crc').textContent = state.frame?.crc || '—';
  const ramOk = state.slots.length > 0 && state.slots.every((p) => symbols.get(p)?.valid);
  $('#metric-ram').className = `fp-val ${!state.slots.length ? '' : ramOk ? 'metric-ok' : 'metric-warn'}`;
  $('#metric-ram').textContent = !state.slots.length ? '—' : ramOk ? 'PASS' : 'WARN';

  // Topbar Quick Link Pill
  const transport = state.transport && typeof state.transport === 'object' ? state.transport : null;
  const linkDot = $('#top-link-dot');
  const linkLabel = $('#top-link-label');
  const proxyBadge = $('#top-proxy-badge');
  if (transport) {
    if (transport.kind === 'serial' && transport.connected) {
      linkDot.className = 'status-dot';
      linkLabel.textContent = `${transport.serial?.port || 'COM'} · ${transport.serial?.baudrate || 115200}`;
    } else if (transport.kind === 'tcp' && transport.connected) {
      linkDot.className = 'status-dot';
      linkLabel.textContent = `TCP ${transport.tcp?.host || ''}:${transport.tcp?.port || ''}`;
    } else if (transport.kind === 'tcp' && transport.reconnecting) {
      linkDot.className = 'status-dot amber';
      linkLabel.textContent = 'TCP 重连中…';
    } else if (transport.kind === 'mock') {
      linkDot.className = 'status-dot gray';
      linkLabel.textContent = 'Mock 模拟';
    } else {
      linkDot.className = 'status-dot red';
      linkLabel.textContent = '未连接';
    }
    const proxy = transport.proxy || {};
    proxyBadge.classList.toggle('hidden', !proxy.running);
    if (proxy.running) proxyBadge.textContent = `VOFA+ :${proxy.port || 9000}`;
  }

  // Presets Quick-Rail
  const presetEntries = Object.entries(state.presets || {});
  $('#presets-list').innerHTML = presetEntries.map(([name, paths]) =>
    `<div class="preset-chip"><button type="button" data-action="preset" data-name="${esc(name)}">${esc(name)}<small>${paths.length}</small></button><button type="button" class="preset-del" data-action="delete-preset" data-name="${esc(name)}" title="删除预设" aria-label="删除预设">×</button></div>`
  ).join('') || '<span class="muted tiny">尚无预设</span>';

  // Unified Symbol Selector (All + Favorites)
  $('#favorites-count').textContent = state.favorites.length;
  renderFavorites(symbols);
  renderTree();

  // Sync slots, enum metadata & blackbox state into multi-page scope manager BEFORE rendering slot rows
  if (scopeInstance) {
    scopeInstance.setSymbolMeta(symbols);
    scopeInstance.setBlackboxState(state.blackbox);
    scopeInstance.setSlots(state.scope?.channels || [], state.scope?.generation);
    syncScopeStreamState();
  }
  const activePageName = scopeInstance?.activePage()?.name || 'Page 1';

  // Frame Inspector Slots (Live Value + Inline Scope Toggle + Inline CSV Toggle + ↑ ↓ ×)
  const rec = state.recording || {};
  const recActive = !!rec.active;
  const recPending = !recActive && !!rec.pending_save;
  const csvLocked = recActive || recPending;
  const selectedCols = selectedRecordColumns();
  const activeCsvSet = new Set(recActive && Array.isArray(rec.columns) ? rec.columns : selectedCols);

  $('#slots-list').innerHTML = state.slots.map((path, index) => {
    const s = symbols.get(path);
    const csvOn = activeCsvSet.has(path);
    const scopeOn = scopeInstance ? scopeInstance.isChannelOnActivePage(path) : true;
    const traceColor = scopeInstance ? scopeInstance.colorForSlot(path) : '#AF50FF';
    const tLabel = s ? typeLabel(s) : '?';
    return `<div class="slot-row" draggable="true" data-index="${index}">
      <span class="grip">⠿</span>
      <span class="ch-label">CH${index}</span>
      <span class="type-badge ${typeClass(s)}">${tLabel}</span>
      <div class="variable-info">
        <div class="variable-name ${!s ? 'missing' : ''}" title="${esc(path)}">${esc(path)}</div>
        <div class="variable-address">${s ? `${address(s.address)} · ${s.type}${s.valid ? '' : ' · Outside RAM'}` : 'Missing'}</div>
      </div>
      <div class="slot-actions">
        <button type="button" class="scope-toggle-btn ${scopeOn ? '' : 'is-off'}" data-action="toggle-scope" data-path="${esc(path)}" title="${scopeOn ? `已在 ${esc(activePageName)} 显示曲线（点击隐藏）` : `点击加入 ${esc(activePageName)} 示波页`}"><i class="sw-dot" style="background:${traceColor}"></i>波形</button>
        <button type="button" class="csv-toggle-btn ${csvOn ? '' : 'is-off'}" data-action="toggle-csv" data-path="${esc(path)}" ${csvLocked ? 'disabled' : ''} title="${csvOn ? '已加入 CSV 录制（点击取消）' : '未加入 CSV 录制（点击开启）'}">${csvOn ? '● CSV' : '○ CSV'}</button>
        <button type="button" class="slot-ctrl-btn" data-action="up" data-index="${index}" aria-label="上移通道" ${index === 0 ? 'disabled' : ''}>↑</button>
        <button type="button" class="slot-ctrl-btn" data-action="down" data-index="${index}" aria-label="下移通道" ${index === state.slots.length - 1 ? 'disabled' : ''}>↓</button>
        <button type="button" class="slot-ctrl-btn danger" data-action="remove-slot" data-index="${index}" aria-label="删除通道">×</button>
      </div>
    </div>`;
  }).join('') || empty('点击左栏变量旁的 ＋ 添加第一个遥测通道。');

  syncInspectorScopeSummary();

  $('#frame-error').textContent = state.frame_error;
  $('#byte-count').textContent = state.frame ? `${state.frame.size} B` : '0 B';
  renderPayload();

  // Send Dock
  $('#send').disabled = !state.frame || !transport?.connected || !!state.loading || !!state.changed || !!state.stale_firmware || recActive;
  $('#send').title = recActive ? 'CSV 录制进行中，已暂停下发新槽位配置帧' : '';
  $('#send-label').textContent = transport?.kind === 'serial' ? '串口发送' : transport?.kind === 'tcp' ? 'TCP 发送' : '发送配置帧';
  $('#transport-status').textContent = transport ? transport.status : 'Backend outdated';

  renderRecording();
  renderConnections();
  $('#log-count').textContent = state.logs.length;
  $('#log-output').textContent = state.logs.length ? state.logs.map((line, i) => `${i + 1}. ${line}`).join('\n') : '尚无发送记录。';
}

function renderRecording() {
  const rec = state?.recording || {};
  const transport = state?.transport && typeof state.transport === 'object' ? state.transport : null;
  const active = !!rec.active;
  const pendingSave = !active && !!rec.pending_save;
  const slots = Array.isArray(state?.slots) ? state.slots : [];
  const selected = selectedRecordColumns();
  const activeCols = active && Array.isArray(rec.columns) ? rec.columns : selected;
  const framesText = Number(rec.frames_written || 0).toLocaleString();

  // Frame Inspector Header Summary Toggle
  const sumBtn = $('#record-toggle-all');
  if (sumBtn) {
    sumBtn.textContent = `● CSV 监视 ${activeCols.length} / ${slots.length}`;
    sumBtn.disabled = active || pendingSave || !slots.length;
  }

  // Topbar Standalone Record Controls
  const linked = (transport?.kind === 'serial' || transport?.kind === 'tcp') && !!transport.connected;
  const canRecord = linked && !!state.firmware && !state.loading && !state.changed && !state.stale_firmware && !!state.frame && selected.length > 0 && !active && !pendingSave;

  $('#record-top-count').textContent = `${selected.length}/${slots.length}`;
  $('#record-start').classList.toggle('hidden', active || pendingSave);
  $('#record-start').disabled = !canRecord;
  $('#record-start').title = !linked
    ? '请先连接串口或 TCP 上游后再开始记录'
    : !selected.length
      ? '请至少开启 1 个通道的 CSV 监视'
      : `开始记录 ${selected.length} 个通道至临时 CSV`;

  $('#record-stop').classList.toggle('hidden', !active);
  if (active) $('#record-live-label').textContent = `REC · ${framesText} 帧`;

  $('#record-save').classList.toggle('hidden', !pendingSave);
  $('#record-discard').classList.toggle('hidden', !pendingSave);
  if (pendingSave) $('#record-pending-label').textContent = `保存 CSV (${framesText}帧)`;
}

function renderFavorites(symbols) {
  const filtered = state.favorites.filter((path) => matches(symbols.get(path), path));
  $('#favorites-list').innerHTML = filtered.map((path) => {
    const s = symbols.get(path);
    const slotIdx = state.slots.indexOf(path);
    const selected = slotIdx >= 0;
    return `<div class="favorite-row ${selected ? 'is-added' : ''}">
      <span class="leaf-type ${typeClass(s)}">${s ? typeLabel(s) : '?'}</span>
      <div class="variable-info">
        <div class="variable-name ${!s ? 'missing' : ''}" title="${esc(path)}">${esc(path)}</div>
        <div class="variable-address">${s ? `${address(s.address)} · ${s.type}` : 'Missing · 等待符号重新匹配'}</div>
      </div>
      <button type="button" class="star-btn selected" data-action="favorite" data-path="${esc(path)}" title="取消收藏">★</button>
      <button type="button" class="plus ${selected ? 'selected' : ''}" data-action="toggle-slot" data-path="${esc(path)}" ${!s || !s.valid ? 'disabled' : ''}>${!s ? 'Missing' : !s.valid ? 'RAM' : selected ? `CH${slotIdx}` : '＋ 添加'}</button>
    </div>`;
  }).join('') || empty(state.favorites.length ? '没有匹配的收藏变量。' : '点击变量旁的 ☆，收藏常用变量。');
}

function renderTree() {
  if (!state.firmware) {
    $('#symbol-count').textContent = '0';
    $('#parser-notes').textContent = '';
    if (state.loading) $('#symbol-tree').innerHTML = empty('正在后台解析工作区固件…');
    return;
  }
  const query = $('#search').value.toLowerCase().trim();
  const all = state.firmware.symbols.filter((s) => matches(s, s.path));
  const filtered = all.slice(0, 500);
  $('#symbol-count').textContent = all.length.toLocaleString();
  const root = { children: new Map() };
  filtered.forEach((s) => {
    const parts = s.path.match(/[^.[\]]+|\[[^\]]+\]/g) || [s.path];
    let parent = root;
    parts.forEach((part, index) => {
      if (!parent.children.has(part)) parent.children.set(part, { children: new Map() });
      parent = parent.children.get(part);
      if (index === parts.length - 1) parent.symbol = s;
    });
  });
  const build = (node, prefix = '', pathPrefix = '', ancestorMatched = false) => [...node.children].map(([label, child]) => {
    const key = prefix + '/' + label;
    const branchPath = pathPrefix + (pathPrefix && !label.startsWith('[') ? '.' : '') + label;
    if (child.symbol) {
      const s = child.symbol;
      const favorite = state.favorites.includes(s.path);
      const slotIdx = state.slots.indexOf(s.path);
      const selected = slotIdx >= 0;
      return `<div class="leaf ${selected ? 'is-added' : ''}">
        <span class="leaf-type ${typeClass(s)}">${typeLabel(s)}</span>
        <div class="variable-info">
          <div class="variable-name" title="${esc(s.path)}">${esc(label)}</div>
          <div class="variable-address ${s.valid ? '' : 'warning-address'}">${address(s.address)}${s.valid ? '' : ' · Outside RAM'}</div>
        </div>
        <button type="button" data-action="favorite" data-path="${esc(s.path)}" class="star-btn ${favorite ? 'selected' : ''}" aria-label="${favorite ? '取消收藏' : '收藏'}">${favorite ? '★' : '☆'}</button>
        <button type="button" data-action="toggle-slot" data-path="${esc(s.path)}" class="plus ${selected ? 'selected' : ''}" ${!s.valid ? 'disabled title="地址不在合法 RAM 内"' : ''}>${selected ? `CH${slotIdx}` : '＋ 添加'}</button>
      </div>`;
    }
    const nameMatched = ancestorMatched || (query && branchPath.toLowerCase().includes(query));
    const isOpen = query ? (searchBranchOverrides.get(key) ?? !nameMatched) : openBranches.has(key);
    return `<details data-branch="${esc(key)}" ${isOpen ? 'open' : ''}><summary><span class="folder-mark">▸</span>${esc(label)}<span class="tiny muted" style="margin-left:auto">${child.children.size}</span></summary><div class="tree-branch">${build(child, key, branchPath, nameMatched)}</div></details>`;
  }).join('');
  $('#symbol-tree').innerHTML = build(root) || empty('没有匹配的符号。');
  const notes = [...state.firmware.warnings];
  if (all.length > 500) notes.unshift(`显示前 500 / ${all.length} 个叶子，搜索可实时定位全集`);
  $('#parser-notes').textContent = notes.slice(0, 2).join(' · ') + (notes.length > 2 ? ` · 另有 ${notes.length - 2} 条提示` : '');
  $('#parser-notes').title = notes.slice(0, 50).join('\n');
  $('#symbol-tree').querySelectorAll('details').forEach((el) => {
    const initialOpen = el.open;
    el.addEventListener('toggle', () => {
      if (!el.isConnected) return;
      if (query) {
        if (el.open !== initialOpen || searchBranchOverrides.has(el.dataset.branch)) {
          searchBranchOverrides.set(el.dataset.branch, el.open);
        }
      } else if (el.open) openBranches.add(el.dataset.branch);
      else openBranches.delete(el.dataset.branch);
    });
  });
}

function renderPayload() {
  const inlineEl = $('#payload');
  const fullEl = $('#payload-full');
  if (!state.frame) {
    const msg = state.frame_error ? '请修复通道配置后重新生成。' : '等待选择通道…';
    inlineEl.textContent = msg;
    fullEl.textContent = msg;
    return;
  }
  if (outputFormat !== 'hex') {
    inlineEl.textContent = state.frame[outputFormat];
    fullEl.textContent = state.frame[outputFormat];
    return;
  }
  const segments = state.frame.segments;
  const html = segments.map((segment, i) =>
    `<span class="segment-${i < 2 ? 'header' : i === 2 ? 'fingerprint' : i === 3 ? 'count' : i === segments.length - 1 ? 'crc' : 'slot'}">${esc(segment.toUpperCase())}</span>`
  ).join('');
  inlineEl.innerHTML = html;
  fullEl.innerHTML = html;
}

async function copy(format) {
  const result = await api('generate');
  if (!result?.frame) return;
  try { await navigator.clipboard.writeText(result.frame[format]); toast('已复制到剪贴板'); }
  catch { toast('剪贴板不可用，请从帧字节透视区手动复制。'); }
}

function setView(view) {
  currentView = view;
  $('#workspace').classList.toggle('hidden', view !== 'workspace');
  $('#connections-view').classList.toggle('hidden', view !== 'connections');
  $('#settings-view').classList.toggle('hidden', view !== 'settings');
  document.querySelectorAll('.nav[data-view]').forEach((el) => el.classList.toggle('active', el.dataset.view === view));
  if (view === 'settings' && state) {
    $('#setting-header').value = state.settings.header;
    $('#setting-max').value = state.settings.max_channels;
    $('#setting-ram').value = state.settings.ranges.map(([a, b]) => `${address(a)}-${address(b)}`).join('\n');
    if ($('#setting-csv-dir')) $('#setting-csv-dir').value = state.settings.csv_dir || '';
    if (scopeInstance) {
      const ext = scopeInstance.getExtensions();
      document.querySelectorAll('[data-scope-ext]').forEach((cb) => {
        cb.checked = !!ext[cb.dataset.scopeExt];
      });
    }
  }
  if (view === 'connections' && state) {
    populateConnectionForm();
    refreshSerialPorts(true);
  }
  syncScopeStreamState();
}

function renderConnections() {
  const transport = state.transport;
  const setCardState = (card, cardState) => {
    const el = document.querySelector(`[data-card="${card}"]`);
    if (el) el.dataset.state = cardState;
  };
  if (!transport || typeof transport !== 'object') return;
  const serialConnected = transport.kind === 'serial' && transport.connected;
  const serialSelected = transport.kind === 'serial';
  $('#serial-state').innerHTML = `<b class="status-dot ${serialConnected ? '' : serialSelected ? 'amber' : 'gray'}"></b>${serialConnected ? 'Serial connected' : serialSelected ? 'Serial disconnected' : 'Serial not selected'}`;
  $('#serial-error').textContent = serialSelected ? transport.error || '' : '';
  ['#serial-port', '#serial-port-select', '#serial-baud', '#serial-data-bits'].forEach((s) => { $(s).disabled = serialConnected; });
  $('#serial-connect').disabled = serialConnected;
  $('#serial-disconnect').disabled = !serialConnected;

  const tcpConnected = transport.kind === 'tcp' && transport.connected;
  const tcpReconnecting = transport.kind === 'tcp' && !!transport.reconnecting;
  const tcpSelected = transport.kind === 'tcp';
  $('#tcp-state').innerHTML = `<b class="status-dot ${tcpConnected ? '' : tcpSelected ? 'amber' : 'gray'}"></b>${tcpConnected ? 'TCP connected' : tcpReconnecting ? '正在重连' : tcpSelected ? 'TCP disconnected' : 'TCP not selected'}`;
  $('#tcp-error').textContent = tcpSelected ? transport.error || '' : '';
  ['#tcp-host', '#tcp-port'].forEach((s) => { $(s).disabled = tcpConnected || tcpReconnecting; });
  $('#tcp-connect').disabled = tcpConnected || tcpReconnecting;
  $('#tcp-disconnect').disabled = !tcpConnected && !tcpReconnecting;

  const proxy = transport.proxy || {};
  const proxyRunning = !!proxy.running;
  const proxyError = proxy.error || '';
  $('#proxy-state').innerHTML = `<b class="status-dot ${proxyRunning ? '' : proxyError ? 'red' : 'gray'}"></b>${proxyRunning ? `Proxy listening · ${proxy.clients || 0}` : proxyError ? 'Proxy error' : 'Proxy stopped'}`;
  $('#proxy-error').textContent = proxyError;
  ['#proxy-host', '#proxy-port'].forEach((s) => { $(s).disabled = proxyRunning; });
  $('#proxy-start').disabled = proxyRunning;
  $('#proxy-stop').disabled = !proxyRunning;

  setCardState('serial', serialConnected ? 'connected' : serialSelected && transport.error ? 'error' : 'idle');
  setCardState('tcp', tcpConnected ? 'connected' : tcpSelected && transport.error ? 'error' : 'idle');
  setCardState('proxy', proxyRunning ? 'connected' : proxyError ? 'error' : 'idle');
  $('#use-mock').disabled = transport.kind === 'mock' && transport.connected;
}

function populateConnectionForm() {
  if (!state?.transport || typeof state.transport !== 'object') return;
  const serial = state.transport.serial || {};
  $('#serial-port').value = serial.port || 'COM3';
  $('#serial-baud').value = serial.baudrate || 115200;
  $('#serial-data-bits').value = String(serial.data_bits || 8);
  const tcp = state.transport.tcp || {};
  $('#tcp-host').value = tcp.host || '';
  $('#tcp-port').value = tcp.port || 9000;
  const proxy = state.transport.proxy || {};
  $('#proxy-host').value = proxy.host || '127.0.0.1';
  $('#proxy-port').value = proxy.port || 9000;
}

async function refreshSerialPorts(silent = false) {
  try {
    const result = await request('serial_ports');
    const ports = result.ports || [];
    const options = ports.map((port) => `<option value="${esc(port.device)}">${esc(port.device)} · ${esc(port.description || '')}</option>`).join('');
    $('#serial-ports').innerHTML = options;
    $('#serial-port-select').innerHTML = '<option value="">选择检测到的端口…</option>' + options;
    $('#serial-ports-status').textContent = ports.length ? `检测到 ${ports.length} 个串口` : '未检测到串口，请检查 USB 驱动或设备管理器。';
    const current = $('#serial-port').value.trim();
    $('#serial-port-select').value = ports.some((port) => port.device === current) ? current : '';
  } catch (error) {
    $('#serial-ports-status').textContent = `枚举失败：${error.message}`;
    if (!silent) toast(error.message);
  }
}

function openReparseDialog() {
  if (!state?.changed) { toast('固件文件未变更'); return; }
  const dialog = $('#reparse-dialog');
  if (dialog.open || document.querySelector('dialog[open]')) return;
  $('#reparse-file').textContent = state.workspace?.firmware_path || state.firmware?.name || '当前固件';
  $('#reparse-fingerprint').textContent = state.firmware ? address(state.firmware.fingerprint) : '—';
  dialog.showModal();
}

function renderWorkspace() {
  const workspace = state.workspace;
  if (!workspace) return;
  const activePath = workspace.firmware_path || '';
  const loadingPath = workspace.loading_firmware_path || '';
  if (workspaceGeneration !== workspace.generation) {
    workspaceGeneration = workspace.generation;
    openBranches.clear();
    searchBranchOverrides.clear();
    if ($('#search')) $('#search').value = '';
    if ($('#firmware-path')) $('#firmware-path').value = loadingPath || activePath;
    lastWorkspaceFirmwarePath = activePath;
    lastLoadingFirmwarePath = loadingPath;
    if (currentView === 'settings') setView('settings');
    if (currentView === 'connections') { populateConnectionForm(); refreshSerialPorts(true); }
  } else if ($('#firmware-path')) {
    const inputFocused = document.activeElement === $('#firmware-path');
    if (loadingPath && loadingPath !== lastLoadingFirmwarePath) {
      if (!inputFocused) $('#firmware-path').value = loadingPath;
      lastLoadingFirmwarePath = loadingPath;
    } else if (!loadingPath && lastLoadingFirmwarePath) {
      lastLoadingFirmwarePath = '';
    }
    if (activePath !== lastWorkspaceFirmwarePath) {
      if (!inputFocused) $('#firmware-path').value = activePath;
      lastWorkspaceFirmwarePath = activePath;
    }
  }
  $('#workspace-name').textContent = workspace.name;
  $('#workspace-save-dot').className = `status-dot ${workspace.status === 'pending' ? 'amber' : workspace.status === 'error' ? 'red' : ''}`;
  const status = workspace.status === 'error' ? '保存失败' : workspace.status === 'pending' ? '等待保存…' : '已保存';
  $('#workspace-save-label').textContent = status;
  $('#workspace-toggle').title = `${workspace.name} · ${status}\n${workspace.path || '尚未选择保存位置'}`;
  $('#workspace-location').textContent = workspace.path || '尚未选择保存位置，请另存为';
  $('#workspace-save-error').textContent = workspace.save_error;
  $('#recent-workspaces').innerHTML = workspace.recent.map((path) =>
    `<button data-workspace-action="open" data-workspace-path="${esc(path)}" class="recent-workspace ${path === workspace.path ? 'current' : ''}" title="${esc(path)}"><span>${esc(path.split(/[\\/]/).pop())}</span><small>${esc(path)}</small></button>`
  ).join('') || '<div class="workspace-location">暂无最近工作区</div>';
}

async function workspaceAction(action, path) {
  $('#workspace-menu').classList.add('hidden');
  $('#workspace-toggle').setAttribute('aria-expanded', 'false');
  if (path || state?.workspace.native_dialog || ['save', 'reveal'].includes(action)) {
    const result = await api(`workspace_${action}`, path ? { path } : {});
    if (result && action !== 'reveal') toast('工作区已更新');
    return;
  }
  workspaceDialogAction = action;
  $('#workspace-dialog-title').textContent = { new: '新建工作区', open: '打开工作区', save_as: '工作区另存为' }[action];
  $('#workspace-name-label').classList.toggle('hidden', action !== 'new');
  $('#new-workspace-name').required = action === 'new';
  $('#new-workspace-name').value = '';
  $('#workspace-file-path').value = action === 'save_as' ? state.workspace.path || '' : '';
  $('#workspace-dialog').showModal();
}

/* ==================== Event Delegation ==================== */
document.addEventListener('click', async (event) => {
  const target = event.target.closest('button');
  if (!target) return;
  if (target.dataset.workspaceAction) return workspaceAction(target.dataset.workspaceAction, target.dataset.workspacePath);
  if (target.dataset.view) return setView(target.dataset.view);
  if (target.dataset.sourceTab) return setSourceTab(target.dataset.sourceTab);
  if (target.dataset.stageTab) return setStageTab(target.dataset.stageTab);
  if (target.dataset.format) {
    outputFormat = target.dataset.format;
    document.querySelectorAll('[data-format]').forEach((el) => el.classList.toggle('selected', el === target));
    return state && renderPayload();
  }
  const action = target.dataset.action;
  if (!action || !state) return;
  const path = target.dataset.path;
  if (action === 'favorite') return api('favorite', { path });
  if (action === 'preset') return api('load_preset', { name: target.dataset.name });
  if (action === 'delete-preset') return api('delete_preset', { name: target.dataset.name });
  if (action === 'toggle-scope') {
    scopeInstance?.toggleChannelOnActivePage(path);
    return;
  }
  if (action === 'toggle-csv') {
    if (recordExcluded.has(path)) recordExcluded.delete(path);
    else recordExcluded.add(path);
    render();
    return;
  }
  const paths = [...state.slots];
  const index = Number(target.dataset.index);
  if (action === 'toggle-slot') {
    const existing = paths.indexOf(path);
    if (existing >= 0) paths.splice(existing, 1); else paths.push(path);
  } else if (action === 'remove-slot') paths.splice(index, 1);
  else if (action === 'up' && index > 0) [paths[index - 1], paths[index]] = [paths[index], paths[index - 1]];
  else if (action === 'down' && index < paths.length - 1) [paths[index + 1], paths[index]] = [paths[index], paths[index + 1]];
  else return;
  await api('slots', { paths });
});

$('#top-link-pill').onclick = () => setView(currentView === 'connections' ? 'workspace' : 'connections');
$('#payload').onclick = () => setStageTab('payload');

$('#firmware-toggle').onclick = () => {
  const closed = $('#firmware-menu').classList.toggle('hidden');
  $('#firmware-toggle').setAttribute('aria-expanded', String(!closed));
  if (!closed) $('#firmware-path').focus();
};
$('#workspace-toggle').onclick = () => {
  const closed = $('#workspace-menu').classList.toggle('hidden');
  $('#workspace-toggle').setAttribute('aria-expanded', String(!closed));
};
document.addEventListener('click', (event) => {
  if (!event.target.closest('.workspace-switcher')) {
    $('#workspace-menu').classList.add('hidden');
    $('#workspace-toggle').setAttribute('aria-expanded', 'false');
  }
  if (!event.target.closest('.firmware-switcher')) {
    $('#firmware-menu').classList.add('hidden');
    $('#firmware-toggle').setAttribute('aria-expanded', 'false');
  }
});
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    $('#workspace-menu')?.classList.add('hidden');
    $('#workspace-toggle')?.setAttribute('aria-expanded', 'false');
    $('#firmware-menu')?.classList.add('hidden');
    $('#firmware-toggle')?.setAttribute('aria-expanded', 'false');
  }
  const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
  if (event.key === '/' && !typing && !isScopeWindow) {
    event.preventDefault();
    $('#search')?.focus();
    return;
  }
  const inScope = !typing && !document.querySelector('dialog[open]') && (isScopeWindow || (currentView === 'workspace' && stageTab === 'scope'));
  if (inScope && scopeInstance) {
    if (event.code === 'Space' && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      scopeInstance.toggleFreeze();
      const p = scopeInstance.activePage();
      toast(p?.autoScroll ? '示波器已恢复实时滚动 (Space)' : '示波器已冻结 (Space)');
    } else if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      if (event.code === 'KeyR') {
        event.preventDefault();
        scopeInstance.resetActiveView();
        toast('已复位示波视图 (R)');
      } else if (event.code === 'KeyA') {
        event.preventDefault();
        scopeInstance.autoFitYOnce();
        toast('已执行 Auto Y 校准并锁定 (A)');
      } else if (event.code === 'KeyD') {
        event.preventDefault();
        const p = scopeInstance.activePage();
        if (p) {
          scopeInstance.updatePageSetting({ dynamicY: !p.dynamicY });
          toast(p.dynamicY ? '动态 Y 轴：开启 (D)' : '动态 Y 轴：关闭 (D)');
        }
      } else if (event.code === 'KeyC') {
        event.preventDefault();
        scopeInstance.clearActivePage();
        toast('已清空当前示波页缓存 (C)');
      } else if (event.code === 'KeyT') {
        const p = scopeInstance.activePage();
        if (p?.trigger?.enabled) {
          event.preventDefault();
          scopeInstance.armTrigger();
        }
      }
    }
  }
}, true);

$('#demo').onclick = () => { $('#firmware-menu').classList.add('hidden'); api('demo'); };
$('#empty-demo')?.addEventListener('click', () => api('demo'));
$('#load').onclick = () => {
  const path = $('#firmware-path').value.trim().replace(/^"|"$/g, '');
  if (state?.changed && path && path === state.workspace?.firmware_path) {
    openReparseDialog();
    return;
  }
  $('#firmware-menu').classList.add('hidden');
  api('load', { path });
};
$('#firmware-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#load').click(); });
$('#browse').onclick = async () => {
  $('#firmware-path').blur();
  $('#firmware-menu').classList.add('hidden');
  const result = await api('browse');
  const nextPath = result?.workspace?.loading_firmware_path || result?.workspace?.firmware_path;
  if (nextPath) $('#firmware-path').value = nextPath;
};
$('#reload').onclick = () => { if (state?.changed) openReparseDialog(); else api('reload'); };
$('#change-alert').onclick = () => { if (state?.changed) openReparseDialog(); else toast('固件文件未变更'); };
$('#ignore-reparse').onclick = async () => {
  $('#reparse-dialog').close();
  const result = await api('ignore_change');
  if (result) toast('已忽略本次更新；文件再次变化时会重新提示。');
};
$('#confirm-reparse').onclick = async () => {
  $('#reparse-dialog').close();
  await api('reload', { confirmed: true });
};
$('#search').addEventListener('input', () => {
  searchBranchOverrides.clear();
  if (state) { renderFavorites(symbolMap()); renderTree(); }
});
$('#clear-slots').onclick = () => api('slots', { paths: [] });
$('#copy-hex').onclick = () => copy('hex');
$('#copy-c').onclick = () => copy('c_array');
$('#copy-output').onclick = () => copy(outputFormat);
$('#send').onclick = async () => {
  const result = await api('send');
  if (!result) return;
  if (result.transport.kind === 'serial') toast(`已通过串口发送 ${result.frame?.size ?? 0} 字节`);
  else if (result.transport.kind === 'tcp') toast(`已通过 TCP 发送 ${result.frame?.size ?? 0} 字节`);
  else toast('模拟发送成功 · 未发送到真实设备');
};

// Connections & Settings
$('#serial-connect').onclick = async () => {
  const config = { port: $('#serial-port').value.trim(), baudrate: Number($('#serial-baud').value), data_bits: Number($('#serial-data-bits').value) };
  const proxy = { host: $('#proxy-host').value.trim(), port: Number($('#proxy-port').value) };
  const result = await api('transport_connect', { kind: 'serial', config, proxy });
  if (!result) return;
  const error = result.transport.error || result.transport.proxy?.error;
  if (error) toast(error);
  else if (result.transport.connected) toast(`串口 ${config.port} 已连接`);
};
$('#serial-disconnect').onclick = async () => { const r = await api('transport_disconnect'); if (r) toast('串口已断开'); };
$('#tcp-connect').onclick = async () => {
  const config = { host: $('#tcp-host').value.trim(), port: Number($('#tcp-port').value) };
  const proxy = { host: $('#proxy-host').value.trim(), port: Number($('#proxy-port').value) };
  const result = await api('transport_connect', { kind: 'tcp', config, proxy });
  if (!result) return;
  const proxyError = result.transport.proxy?.error;
  const error = result.transport.error || proxyError;
  if (result.transport.connected) toast(proxyError ? `TCP 已连接，但本地代理失败：${proxyError}` : `TCP ${config.host}:${config.port} 已连接`);
  else if (result.transport.reconnecting) toast(`正在重连 ${config.host}:${config.port}`);
  else if (error) toast(error);
};
$('#tcp-disconnect').onclick = async () => { const r = await api('transport_disconnect'); if (r) toast('TCP 与本地代理已断开'); };
$('#proxy-start').onclick = async () => {
  const config = { host: $('#proxy-host').value.trim(), port: Number($('#proxy-port').value) };
  const r = await api('proxy_start', { config });
  if (!r) return;
  if (r.transport.proxy.error) toast(r.transport.proxy.error);
  else if (r.transport.proxy.running) toast(`本地代理已监听 ${config.host}:${config.port}`);
};
$('#proxy-stop').onclick = async () => { const r = await api('proxy_stop'); if (r) toast('本地代理已停止'); };
$('#use-mock').onclick = async () => { const r = await api('transport_connect', { kind: 'mock' }); if (r) toast('已切换到模拟发送'); };
$('#serial-refresh').onclick = () => refreshSerialPorts();
$('#serial-port-select').onchange = () => { const v = $('#serial-port-select').value; if (v) $('#serial-port').value = v; };

$('#save-preset').onclick = () => { if (!state?.slots.length) return toast('请先选择通道'); $('#preset-dialog').showModal(); $('#preset-name').focus(); };
$('#cancel-preset').onclick = () => $('#preset-dialog').close();
$('#preset-form').onsubmit = async (e) => { e.preventDefault(); if (await api('save_preset', { name: $('#preset-name').value })) { $('#preset-dialog').close(); toast('预设已保存'); } };

$('#pick-csv-dir')?.addEventListener('click', async () => {
  try {
    const res = await request('scope_pick_csv_dir', {});
    if (res?.path && $('#setting-csv-dir')) {
      $('#setting-csv-dir').value = res.path;
    }
  } catch (error) {
    toast(error.message);
  }
});

document.querySelectorAll('[data-scope-ext]').forEach((cb) => {
  cb.addEventListener('change', () => {
    if (!scopeInstance) return;
    scopeInstance.setExtensions({ [cb.dataset.scopeExt]: cb.checked });
  });
});

$('#settings-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const ranges = $('#setting-ram').value.trim().split('\n').map((line) => {
      const m = line.trim().match(/^(0x[\da-f]+|\d+)\s*-\s*(0x[\da-f]+|\d+)$/i);
      if (!m) throw new Error('RAM 格式错误，使用 0x20000000-0x20020000');
      return [Number(m[1]), Number(m[2])];
    });
    const csv_dir = $('#setting-csv-dir')?.value.trim() || '';
    if (await api('settings', { header: $('#setting-header').value, max_channels: Number($('#setting-max').value), ranges, csv_dir })) toast('配置已保存');
  } catch (error) { toast(error.message); }
};

// Drag & Drop Slot Reorder
$('#slots-list').addEventListener('dragstart', (e) => { const row = e.target.closest('.slot-row'); if (!row) return; dragging = Number(row.dataset.index); row.classList.add('dragging'); e.dataTransfer.setData('text/plain', String(dragging)); e.dataTransfer.effectAllowed = 'move'; });
$('#slots-list').addEventListener('dragover', (e) => {
  if (dragging === null) return;
  e.preventDefault();
  const row = e.target.closest('.slot-row');
  document.querySelectorAll('#slots-list .drag-over').forEach((el) => { if (el !== row) el.classList.remove('drag-over'); });
  if (row && Number(row.dataset.index) !== dragging) row.classList.add('drag-over');
});
$('#slots-list').addEventListener('dragleave', (e) => {
  const row = e.target.closest('.slot-row');
  if (row && !row.contains(e.relatedTarget)) row.classList.remove('drag-over');
});
$('#slots-list').addEventListener('drop', async (e) => {
  e.preventDefault();
  const row = e.target.closest('.slot-row');
  document.querySelectorAll('#slots-list .drag-over').forEach((el) => el.classList.remove('drag-over'));
  if (row && dragging !== null) {
    const paths = [...state.slots];
    const [moved] = paths.splice(dragging, 1);
    paths.splice(Number(row.dataset.index), 0, moved);
    dragging = null;
    await api('slots', { paths });
  }
});
$('#slots-list').addEventListener('dragend', () => { dragging = null; document.querySelectorAll('.dragging, #slots-list .drag-over').forEach((el) => el.classList.remove('dragging', 'drag-over')); });

// Firmware Dropzone
$('#dropzone').addEventListener('dragenter', (e) => { e.preventDefault(); $('#dropzone').classList.add('drag-active'); });
$('#dropzone').addEventListener('dragover', (e) => { e.preventDefault(); $('#dropzone').classList.add('drag-active'); });
$('#dropzone').addEventListener('dragleave', (e) => { if (!e.currentTarget.contains(e.relatedTarget)) $('#dropzone').classList.remove('drag-active'); });
$('#dropzone').addEventListener('drop', (e) => {
  e.preventDefault();
  $('#dropzone').classList.remove('drag-active');
  const file = e.dataTransfer.files[0];
  if (file?.path) { $('#firmware-path').value = file.path; $('#load').click(); }
  else if (file && window.pywebview) { /* Native pywebview drop resolves full path. */ }
  else {
    const text = e.dataTransfer.getData('text/plain');
    if (text && !text.startsWith('file:')) { $('#firmware-path').value = text.trim(); $('#load').click(); }
    else toast('浏览器不会暴露文件绝对路径，请使用桌面浏览按钮或粘贴本地路径。');
  }
});

$('#cancel-workspace').onclick = () => $('#workspace-dialog').close();
$('#workspace-form').onsubmit = async (event) => {
  event.preventDefault();
  const data = { path: $('#workspace-file-path').value.trim(), name: $('#new-workspace-name').value.trim() };
  if (await api(`workspace_${workspaceDialogAction}`, data)) { $('#workspace-dialog').close(); toast('工作区已更新'); }
};

/* ==================== Topbar CSV Recording & Inline Toggle All ==================== */
$('#record-toggle-all').onclick = () => {
  const slots = state?.slots || [];
  if (!slots.length) return;
  if (selectedRecordColumns().length === slots.length) {
    for (const p of slots) recordExcluded.add(p);
  } else {
    recordExcluded.clear();
  }
  render();
};

async function discardCancelledRecording() {
  if (!state?.recording?.pending_save) return;
  const result = await api('record_discard');
  if (result) toast('已取消保存，已自动放弃本次录制');
}

async function triggerRecordSave() {
  const rec = state?.recording || {};
  if (!rec.pending_save) return;
  if (state?.workspace?.native_dialog) {
    try {
      const result = await request('record_save', {});
      if (result?.cancelled) { applySnapshot(result); toast('已取消保存，已自动放弃本次录制'); return; }
      applySnapshot(result);
      toast(`已保存 CSV：${result.recording?.path || ''}`);
    } catch (error) { toast(error.message); }
    return;
  }
  const cols = Array.isArray(rec.columns) ? rec.columns.length : 0;
  const frames = Number(rec.frames_written || 0).toLocaleString();
  $('#record-save-summary').textContent = `本次共录制 ${frames} 帧（${cols} 列），请输入要保存的新 .csv 路径；取消将自动放弃本次录制。`;
  $('#record-save-dialog').showModal();
  $('#record-file-path').focus();
}

$('#record-start').onclick = async () => {
  const columns = selectedRecordColumns();
  if (!columns.length) { toast('请至少开启 1 个通道的 CSV 监视后再开始记录。'); return; }
  const result = await api('record_start', { columns });
  if (result) toast(`开始记录（${columns.length} 通道）`);
};
$('#record-stop').onclick = async () => {
  const result = await api('record_stop');
  if (!result) return;
  toast(`已停止记录（共 ${Number(result.recording?.frames_written || 0).toLocaleString()} 帧）`);
  if (result.recording?.pending_save) await triggerRecordSave();
};
$('#record-save').onclick = async () => triggerRecordSave();
$('#record-discard').onclick = async () => { const r = await api('record_discard'); if (r) toast('已放弃未保存的临时录制文件'); };
$('#cancel-record-save').onclick = async () => { $('#record-save-dialog').close(); await discardCancelledRecording(); };
$('#record-save-dialog').addEventListener('cancel', async (e) => { e.preventDefault(); $('#record-save-dialog').close(); await discardCancelledRecording(); });
$('#record-save-form').onsubmit = async (e) => {
  e.preventDefault();
  const path = $('#record-file-path').value.trim();
  if (!path) { toast('请输入有效的 .csv 保存路径。'); return; }
  try {
    const result = await request('record_save', { path });
    applySnapshot(result);
    $('#record-save-dialog').close();
    toast(`已保存 CSV：${result.recording?.path || ''}`);
  } catch (error) { toast(error.message); }
};

/* ==================== C99 Firmware SDK Generator Dialog ==================== */
let sdkTab = 'generator';
let sdkPort = 'bare_metal';
let sdkFile = 'axon_config.h';
let sdkFiles = {};
let sdkRegions = [];
let sdkRefreshTimer = null;
let sdkSeq = 0;
let sdkReady = false;

function parseSdkAddr(text) {
  const cleaned = String(text || '').trim().replace(/_/g, '');
  if (!cleaned) return NaN;
  if (/^0x[0-9a-f]+$/i.test(cleaned)) return Number.parseInt(cleaned.slice(2), 16);
  if (/^[0-9]+$/.test(cleaned)) return Number.parseInt(cleaned, 10);
  return NaN;
}
function formatSdkSpan(start, end) {
  if (Number.isNaN(start) || Number.isNaN(end) || start >= end) return '无效';
  const span = end - start;
  if (span >= 1048576 && span % 1048576 === 0) return `${span / 1048576} MB`;
  if (span >= 1024 && span % 1024 === 0) return `${span / 1024} KB`;
  return `${span} B`;
}
function loadSdkRegionsFromWorkspace() {
  const ranges = state?.settings?.ranges?.length ? state.settings.ranges : [[0x20000000, 0x20020000]];
  sdkRegions = ranges.map(([start, end], i) => ({ name: i === 0 ? 'SRAM' : `RAM_${i}`, startText: address(start), endText: address(end) }));
}
function renderSdkRamRows() {
  $('#sdk-ram-list').innerHTML = sdkRegions.map((row, idx) => {
    const s = parseSdkAddr(row.startText), e = parseSdkAddr(row.endText);
    const badStart = Number.isNaN(s) || (!Number.isNaN(e) && s >= e);
    const badEnd = Number.isNaN(e) || (!Number.isNaN(s) && s >= e);
    return `<div class="sdk-ram-row" data-ram-index="${idx}"><input class="sdk-ram-name" data-ram-field="name" value="${esc(row.name)}" placeholder="SRAM"><input class="${badStart ? 'invalid' : ''}" data-ram-field="startText" value="${esc(row.startText)}"><input class="${badEnd ? 'invalid' : ''}" data-ram-field="endText" value="${esc(row.endText)}"><span class="sdk-ram-size">${formatSdkSpan(s, e)}</span><button type="button" class="sdk-ram-del" data-ram-remove="${idx}" ${sdkRegions.length <= 1 ? 'disabled' : ''}>×</button></div>`;
  }).join('');
}
function collectSdkPayload(strict = true) {
  const regions = sdkRegions.map((row, idx) => {
    const start = parseSdkAddr(row.startText), end = parseSdkAddr(row.endText);
    if (Number.isNaN(start) || Number.isNaN(end)) { if (strict) throw new Error(`第 ${idx + 1} 段 RAM 地址格式无效`); return null; }
    if (start < 0 || end > 0x100000000 || start >= end) { if (strict) throw new Error(`第 ${idx + 1} 段 RAM 起止地址无效`); return null; }
    return { name: row.name.trim() || `RAM_${idx}`, start, end };
  }).filter(Boolean);
  if (strict && !regions.length) throw new Error('至少需要配置一段合法 RAM 区域。');
  return {
    port: sdkPort, ram_regions: regions,
    frame_timeout_ms: Number($('#sdk-timeout').value) || 500,
    rx_ring_size: Number($('#sdk-ring').value) || 256,
    include_justfloat: $('#sdk-justfloat').checked,
    enable_cmd_reset: $('#sdk-cmd-reset').checked,
    allow_zero_fingerprint: $('#sdk-allow-zero-fp').checked,
    strict_alignment: $('#sdk-strict-align').checked,
    sync_workspace_ram: $('#sdk-sync-ram').checked,
  };
}
function showSdkFile(name) {
  if (!sdkFiles[name]) name = Object.keys(sdkFiles)[0] || 'axon_config.h';
  sdkFile = name;
  document.querySelectorAll('[data-sdk-file]').forEach((btn) => {
    const fname = btn.dataset.sdkFile;
    btn.classList.toggle('hidden', !(fname in sdkFiles));
    btn.classList.toggle('selected', fname === name);
  });
  const text = sdkFiles[name] || '';
  $('#sdk-output').value = text;
  $('#sdk-file-meta').textContent = `${text ? text.split('\n').length : 0} lines · ${new Blob([text]).size} B`;
}
function setSdkStatus(text, isError = false) {
  const el = $('#sdk-status');
  el.textContent = text;
  el.classList.toggle('error', isError);
}
function setSdkExportEnabled(enabled) {
  sdkReady = enabled;
  ['#sdk-copy-file', '#sdk-download-zip', '#sdk-export-dir'].forEach((s) => { $(s).disabled = !enabled; });
}
async function refreshSdkFiles(syncRam = false) {
  const seq = ++sdkSeq;
  let payload;
  try { payload = collectSdkPayload(true); payload.sync_workspace_ram = syncRam; }
  catch (err) { setSdkExportEnabled(false); setSdkStatus(err.message, true); return; }
  setSdkStatus('正在生成 C99 固件接入库预览…');
  try {
    const result = await request('sdk_generate', payload);
    if (seq !== sdkSeq) return;
    sdkFiles = result.files || {};
    const opt = result.options || {};
    $('#sdk-protocol-summary').textContent = `帧头 ${opt.header || 'AA55'} · 最大 ${opt.max_channels || 12} 通道 · CRC-16/MODBUS · ${opt.ram_regions?.length || 1} 段 RAM`;
    showSdkFile(sdkFile in sdkFiles ? sdkFile : 'axon_config.h');
    setSdkExportEnabled(true);
    setSdkStatus(`已生成 ${Object.keys(sdkFiles).length} 个 C99 文件，可直接导出或下载 ZIP。`);
  } catch (err) {
    if (seq !== sdkSeq) return;
    setSdkExportEnabled(false);
    setSdkStatus(err.message, true);
  }
}
function scheduleSdkRefresh() {
  sdkSeq += 1;
  setSdkExportEnabled(false);
  clearTimeout(sdkRefreshTimer);
  sdkRefreshTimer = setTimeout(() => refreshSdkFiles(false), 180);
}
function renderSdkGuide() {
  const header = state?.settings?.header || 'AA55';
  const maxCh = state?.settings?.max_channels || 12;
  $('#sdk-guide-content').innerHTML = `
    <article class="sdk-guide-card"><h3>1. 下行配置帧协议（长度 10 + 5N）</h3><table class="sdk-guide-table"><thead><tr><th>偏移</th><th>字段</th><th>格式与说明</th></tr></thead><tbody><tr><td>0..1</td><td>Header</td><td><code>${esc(header)}</code>（2B，按工作区设置）</td></tr><tr><td>2</td><td>Cmd</td><td><code>0x01</code> 切换监视通道</td></tr><tr><td>3..6</td><td>Fingerprint</td><td><code>uint32 LE</code> = CRC32(<code>g_telemetry_build_stamp</code>，不含 NUL)</td></tr><tr><td>7</td><td>N</td><td><code>uint8</code>，范围 <code>1..${maxCh}</code></td></tr><tr><td>8..8+5N-1</td><td>Slots × N</td><td>每项 <code>addr(u32 LE) + type_id(u8, 0..6)</code></td></tr><tr><td>末尾 2B</td><td>CRC16</td><td><code>CRC-16/MODBUS</code>（init <code>0xFFFF</code>，poly <code>0xA001</code>，小端）</td></tr></tbody></table></article>
    <article class="sdk-guide-card"><h3>2. 类型编码与工程易错点</h3><ul><li><code>0:f32 / 1:i32 / 2:u32 / 3:i16 / 4:u16 / 5:i8 / 6:u8(bool)</code></li><li>构建指纹来源为 <code>g_telemetry_build_stamp</code>，增量构建需重编 <code>axon_build_stamp.c</code>。</li><li>RAM 白名单为左闭右开 <code>[start, end)</code>，须与实际链接脚本核对。</li><li><code>axon_rx_push_at</code> 可在 ISR 调用；<code>axon_poll</code> 与 <code>axon_apply_frame</code> 请放任务上下文。</li></ul></article>`;
}
function setSdkTab(tab) {
  sdkTab = tab;
  document.querySelectorAll('[data-sdk-tab]').forEach((btn) => {
    const active = btn.dataset.sdkTab === tab;
    btn.classList.toggle('selected', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $('#sdk-panel-generator').classList.toggle('hidden', tab !== 'generator');
  $('#sdk-panel-guide').classList.toggle('hidden', tab !== 'guide');
  if (tab === 'guide') renderSdkGuide();
}

$('#open-integration').onclick = () => {
  loadSdkRegionsFromWorkspace();
  renderSdkRamRows();
  setSdkTab('generator');
  $('#integration-dialog').showModal();
  refreshSdkFiles(false);
};
$('#close-integration').onclick = () => $('#integration-dialog').close();
document.querySelectorAll('[data-sdk-tab]').forEach((btn) => { btn.onclick = () => setSdkTab(btn.dataset.sdkTab); });
document.querySelectorAll('[data-sdk-port]').forEach((btn) => {
  btn.onclick = () => {
    sdkPort = btn.dataset.sdkPort;
    document.querySelectorAll('[data-sdk-port]').forEach((item) => {
      item.classList.toggle('selected', item === btn);
      item.setAttribute('aria-pressed', String(item === btn));
    });
    refreshSdkFiles(false);
  };
});
document.querySelectorAll('[data-sdk-file]').forEach((btn) => { btn.onclick = () => showSdkFile(btn.dataset.sdkFile); });
$('#sdk-ram-reload').onclick = () => { loadSdkRegionsFromWorkspace(); renderSdkRamRows(); refreshSdkFiles(false); };
$('#sdk-ram-add').onclick = () => { sdkRegions.push({ name: `RAM_${sdkRegions.length}`, startText: '0x20000000', endText: '0x20010000' }); renderSdkRamRows(); refreshSdkFiles(false); };
$('#sdk-ram-list').addEventListener('input', (event) => {
  const rowEl = event.target.closest('[data-ram-index]');
  if (!rowEl) return;
  const idx = Number(rowEl.dataset.ramIndex), field = event.target.dataset.ramField;
  if (!field || !sdkRegions[idx]) return;
  sdkRegions[idx][field] = event.target.value;
  const s = parseSdkAddr(sdkRegions[idx].startText), e = parseSdkAddr(sdkRegions[idx].endText);
  rowEl.querySelector('.sdk-ram-size').textContent = formatSdkSpan(s, e);
  rowEl.querySelector('[data-ram-field="startText"]').classList.toggle('invalid', Number.isNaN(s) || (!Number.isNaN(e) && s >= e));
  rowEl.querySelector('[data-ram-field="endText"]').classList.toggle('invalid', Number.isNaN(e) || (!Number.isNaN(s) && s >= e));
  scheduleSdkRefresh();
});
$('#sdk-ram-list').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-ram-remove]');
  if (!btn || sdkRegions.length <= 1) return;
  sdkRegions.splice(Number(btn.dataset.ramRemove), 1);
  renderSdkRamRows();
  refreshSdkFiles(false);
});
$('#sdk-timeout').addEventListener('input', scheduleSdkRefresh);
['#sdk-ring', '#sdk-justfloat', '#sdk-cmd-reset', '#sdk-allow-zero-fp', '#sdk-strict-align'].forEach((s) => $(s).addEventListener('change', () => refreshSdkFiles(false)));
$('#sdk-copy-file').onclick = async () => {
  if (!sdkReady) return;
  const preview = $('#sdk-output');
  preview.focus(); preview.select();
  try {
    if (!document.execCommand('copy')) await navigator.clipboard.writeText(preview.value);
    toast(`已复制 ${sdkFile}`);
  } catch { setSdkStatus('剪贴板不可用，已选中全文，请按 Ctrl+C 复制。', true); }
};
$('#sdk-download-zip').onclick = async () => {
  try {
    const payload = collectSdkPayload(true);
    const result = await request('sdk_export_zip', payload);
    const bin = atob(result.data_base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
    const link = document.createElement('a');
    link.href = url; link.download = result.filename || 'axon_firmware_sdk.zip';
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    if (payload.sync_workspace_ram) api('state', {}, true);
    toast('已下载固件接入库 ZIP');
  } catch (err) { setSdkStatus(err.message, true); }
};
async function exportSdkToDirectory(directory = '') {
  const payload = collectSdkPayload(true);
  if (directory) payload.directory = directory;
  const result = await request('sdk_export_dir', payload);
  if (result.cancelled) return;
  if (payload.sync_workspace_ram) api('state', {}, true);
  setSdkStatus(`已导出 ${result.file_count} 个文件至 ${result.exported_dir}`);
  toast(`已导出到 ${result.exported_dir}`);
}
$('#sdk-export-dir').onclick = async () => {
  try {
    if (!state?.workspace?.native_dialog) { collectSdkPayload(true); $('#sdk-dir-dialog').showModal(); $('#sdk-dir-path').focus(); return; }
    await exportSdkToDirectory();
  } catch (err) { setSdkStatus(err.message, true); }
};
$('#cancel-sdk-dir').onclick = () => $('#sdk-dir-dialog').close();
$('#sdk-dir-form').onsubmit = async (e) => {
  e.preventDefault();
  try { await exportSdkToDirectory($('#sdk-dir-path').value.trim()); $('#sdk-dir-dialog').close(); }
  catch (err) { setSdkStatus(err.message, true); toast(err.message); }
};

api('state');
setInterval(() => {
  if (!busy) api('state', state?.firmware?.revision != null ? { firmware_revision: state.firmware.revision } : {}, true);
}, 1200);
