const $ = (selector) => document.querySelector(selector);
const esc = (value) => String(value).replace(/[&<>"']/g, (char) => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[char]));
const address = (value) => '0x' + value.toString(16).toUpperCase().padStart(8, '0');
const typeLabel = (symbol) => symbol.type === 'bool' ? 'bool' : ['f32','i32','u32','i16','u16','i8','u8'][symbol.type_id];
const icons = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/>',
  star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9Z"/>',
  connect: '<rect x="3" y="8" width="6" height="8" rx="2"/><rect x="15" y="8" width="6" height="8" rx="2"/><path d="M9 12h6M6 5v3m12-3v3M6 16v3m12-3v3"/>',
  settings: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3" fill="currentColor"/><circle cx="16" cy="17" r="3" fill="currentColor"/>',
  reload: '<path d="M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 13 3M18 18A8 8 0 0 1 5 15"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
  file: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9ZM14 3v6h6M8 13h8m-8 4h5"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a6.8 6.8 0 0 0 10.5 10.5Z"/>'
};
document.querySelectorAll('[data-icon]').forEach((el) => { el.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[el.dataset.icon]}</svg>`; });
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
}
applyTheme(document.documentElement.dataset.theme || 'dark');
$('#theme-toggle')?.addEventListener('click', () => {
  applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
});
let state = null;
let outputFormat = 'hex';
let currentView = 'workspace';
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
let lastRecordPickerKey = '';
const FAVORITES_PAGE_SIZE = 7;
let favoritesPage = 1;

function toast(message) {
  $('#toast').textContent = message;
  $('#toast').classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('#toast').classList.add('hidden'), 5000);
}

async function request(action, data = {}) {
  const response = await fetch('/api', { method: 'POST', headers: {'Content-Type': 'application/json', 'X-Api-Token': $('meta[name="api-token"]').content}, body: JSON.stringify({action, data}) });
  if (!response.ok) throw new Error(`Backend returned ${response.status}`);
  const result = await response.json();
  if (result.request_error) throw new Error(result.request_error);
  return result;
}

function applySnapshot(next) {
  if (next.firmware?.symbols_unchanged && state?.firmware?.revision === next.firmware.revision && Array.isArray(state.firmware.symbols)) {
    next.firmware = {...next.firmware, symbols: state.firmware.symbols};
    delete next.firmware.symbols_unchanged;
  }
  const lightState = state?.firmware ? {...state, firmware: {...state.firmware, symbols: undefined}} : state;
  const lightNext = next.firmware ? {...next, firmware: {...next.firmware, symbols: undefined}} : next;
  const serialized = JSON.stringify(lightNext);
  if (serialized !== lastSnapshot) {
    const oldError = state?.error;
    const wasChanged = state?.changed;
    const workspaceOnly = lightState && JSON.stringify({...lightState, workspace:undefined}) === JSON.stringify({...lightNext, workspace:undefined});
    state = next;
    lastSnapshot = serialized;
    if (workspaceOnly) renderWorkspace();
    else render();
    if (state.error && state.error !== oldError) toast(state.error);
    if (state.changed && !wasChanged) openReparseDialog();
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
  const query = $('#search').value.toLowerCase().trim();
  return !query || path.toLowerCase().includes(query) || (symbol && (address(symbol.address).toLowerCase().includes(query) || symbol.type.includes(query)));
}
function pill(label, tone = '') { return `<span class="pill"><b class="status-dot ${tone}"></b>${esc(label)}</span>`; }
function empty(text) { return `<div class="empty-note">${esc(text)}</div>`; }
function render() {
  renderWorkspace();
  const firmware = state.firmware;
  const symbols = symbolMap();
  $('#firmware-pill').innerHTML = `<b class="status-dot ${firmware ? '' : 'gray'}"></b>${firmware ? `${esc(firmware.name)} · ${address(firmware.fingerprint)}` : 'No firmware'}`;
  $('#firmware-pill').title = firmware ? `${firmware.name} · ${address(firmware.fingerprint)}` : 'No firmware';
  $('#load-state').textContent = state.loading ? 'Parsing DWARF in background…' : firmware ? `${firmware.symbols.length} variables · ${firmware.fingerprint_source}` : 'ELF + DWARF · ARM Cortex';
  ['#load', '#browse', '#demo', '#reload'].forEach((id) => { $(id).disabled = state.loading; });
  $('#change-alert .dot').classList.toggle('hidden', !state.changed);
  $('#change-alert').title = state.changed ? '固件已更新，请确认已烧录后重新解析' : '固件文件未变更';
  $('#fingerprint').textContent = firmware ? address(firmware.fingerprint) : '0x————————';
  $('#fingerprint-source').textContent = firmware ? firmware.fingerprint_source : '等待加载固件';
  $('#frame-status').outerHTML = `<span id="frame-status">${pill(state.frame ? 'Valid' : state.slots.length ? 'Invalid' : 'Empty', state.frame ? '' : state.slots.length ? 'amber' : 'gray')}</span>`;
  $('#metric-channels').innerHTML = `${state.slots.length} <small>/ ${state.settings.max_channels}</small>`;
  $('#metric-size').innerHTML = state.frame ? `${state.frame.size} <small>B</small>` : '—';
  $('#metric-crc').textContent = state.frame?.crc || '—';
  const ramState = !state.slots.length ? '' : state.slots.every((p) => symbols.get(p)?.valid) ? 'metric-ok' : 'metric-warn';
  $('#metric-ram').className = ramState;
  $('#metric-ram').textContent = !state.slots.length ? '—' : ramState === 'metric-ok' ? 'Pass' : 'Warning';
  $('#channel-preview').textContent = state.slots.length ? state.slots.map((p) => p.split('.').pop()).join(' · ') : 'Select symbols to get started';
  $('#channel-preview').title = state.slots.join('\n');
  $('#favorites-count').textContent = state.favorites.length;
  renderFavorites(symbols);
  $('#presets-list').innerHTML = Object.entries(state.presets).map(([name, paths]) => `<div class="preset"><button data-action="preset" data-name="${esc(name)}">${esc(name)}</button><span>${paths.length} channels</span><button data-action="delete-preset" data-name="${esc(name)}" aria-label="删除预设">×</button></div>`).join('') || empty('保存通道组合，快速切换调试场景。');
  renderTree();
  $('#slots-list').innerHTML = state.slots.map((path, index) => {
    const s = symbols.get(path);
    return `<div class="slot-row" draggable="true" data-index="${index}"><span class="grip">⠿</span><span class="ch-label">CH${index}</span><div class="variable-info"><div class="variable-name ${!s ? 'missing' : ''}" title="${esc(path)}">${esc(path)}</div><div class="variable-address">${s ? `${address(s.address)} · ${s.type}${s.valid ? '' : ' · Outside RAM'}` : 'Missing'}</div></div><button data-action="up" data-index="${index}" aria-label="上移通道" ${index === 0 ? 'disabled' : ''}>↑</button><button data-action="down" data-index="${index}" aria-label="下移通道" ${index === state.slots.length - 1 ? 'disabled' : ''}>↓</button><button data-action="remove-slot" data-index="${index}" aria-label="删除通道">×</button></div>`;
  }).join('') || empty('点击变量旁的 +，加入第一个通道。');
  $('#frame-error').textContent = state.frame_error;
  $('#byte-count').textContent = state.frame ? ` / ${state.frame.size} BYTES` : '';
  renderPayload();
  const transport = state.transport && typeof state.transport === 'object' ? state.transport : null;
  const recordingActive = !!state.recording?.active;
  $('#send').disabled = !state.frame || !transport?.connected || !!state.loading || !!state.changed || !!state.stale_firmware || recordingActive;
  $('#send').title = recordingActive ? 'CSV 录制进行中，已暂停下发新槽位配置帧' : '';
  $('#send-label').textContent = transport?.kind === 'serial' ? '串口发送' : transport?.kind === 'tcp' ? 'TCP 发送' : '模拟发送';
  $('#transport-status').textContent = transport ? transport.status : 'Backend outdated · 请关闭旧窗口并重新运行 start.bat';
  renderRecording();
  renderConnections();
  $('#log-count').textContent = state.logs.length;
  $('#log-output').textContent = state.logs.length ? state.logs.map((line, i) => `${i + 1}. ${line}`).join('\n') : '尚无发送记录。';
}

function selectedRecordColumns() {
  const slots = Array.isArray(state?.slots) ? state.slots : [];
  for (const path of [...recordExcluded]) {
    if (!slots.includes(path)) recordExcluded.delete(path);
  }
  return slots.filter(path => !recordExcluded.has(path));
}

function renderRecording() {
  const rec = state?.recording || {};
  const transport = state?.transport && typeof state.transport === 'object' ? state.transport : null;
  const active = !!rec.active;
  const pendingSave = !active && !!rec.pending_save;
  const hasError = !active && !!rec.error;
  const hasEnded = !active && !!rec.end_reason;
  const dotClass = active ? 'rec-blink' : hasError ? 'red' : pendingSave || hasEnded ? 'amber' : 'gray';
  const framesText = Number(rec.frames_written || 0).toLocaleString();
  const label = active ? `REC · ${framesText} 帧` : pendingSave ? `待保存 · ${framesText} 帧` : hasError ? '异常结束' : hasEnded ? '已结束' : '未录制';
  $('#record-state').classList.toggle('recording-pill', active);
  $('#record-state').innerHTML = `<b class="status-dot ${dotClass}"></b>${esc(label)}`;

  const topRecPill = $('#top-rec-pill');
  topRecPill.classList.toggle('hidden', !active);
  if (active) {
    topRecPill.innerHTML = `<b class="status-dot rec-blink"></b>REC · ${framesText} 帧`;
  }

  const slots = Array.isArray(state?.slots) ? state.slots : [];
  const selected = selectedRecordColumns();
  const pickerDisabled = active || pendingSave;
  const activeCols = active && Array.isArray(rec.columns) ? rec.columns : selected;
  $('#record-selected-count').textContent = `录制通道 (${activeCols.length}/${slots.length})`;
  $('#record-select-all').disabled = pickerDisabled || !slots.length || selected.length === slots.length;
  $('#record-select-none').disabled = pickerDisabled || !slots.length || selected.length === 0;

  const pickerKey = JSON.stringify([slots, pickerDisabled, activeCols]);
  if (pickerKey !== lastRecordPickerKey) {
    lastRecordPickerKey = pickerKey;
    const listEl = $('#record-channel-list');
    if (!slots.length) {
      listEl.innerHTML = '<div class="empty">加入监视通道后，可在此勾选要写入 CSV 的通道。</div>';
    } else {
      const activeSet = new Set(activeCols);
      listEl.innerHTML = slots.map((path, index) => {
        const checked = activeSet.has(path);
        const disabledAttr = pickerDisabled ? 'disabled' : '';
        const disabledClass = pickerDisabled ? ' is-disabled' : '';
        return `<label class="record-channel-chip${disabledClass}" title="${esc(path)}"><input type="checkbox" data-record-col="${esc(path)}" ${checked ? 'checked' : ''} ${disabledAttr}><span>CH${index}</span><code>${esc(path)}</code></label>`;
      }).join('');
    }
  }

  const linked = (transport?.kind === 'serial' || transport?.kind === 'tcp') && !!transport.connected;
  const canRecord = linked && !!state.firmware && !state.loading && !state.changed && !state.stale_firmware && !!state.frame && selected.length > 0 && !active && !pendingSave;
  $('#record-start').disabled = !canRecord;
  $('#record-stop').disabled = !active;
  $('#record-save').disabled = !pendingSave;
  $('#record-discard').disabled = !pendingSave;

  let hint = '勾选要记录的通道后，点击「开始录制」立即缓存帧数据；停止后再选择保存位置。';
  if (active) hint = 'CSV 录制进行中（已缓存到临时文件，每秒刷盘）；期间暂停下发新的槽位配置帧。';
  else if (pendingSave) hint = '本次录制已完成，请点击「选择保存位置」导出 .csv，或放弃临时缓存文件。';
  else if (hasError) hint = rec.end_reason || rec.error;
  else if (!linked) hint = transport?.reconnecting ? 'TCP 正在重连；请等待连上并确认通道后再开始录制。' : '请先连接串口或 TCP 上游，再开始 CSV 录制。';
  else if (!state.firmware || state.loading) hint = '请先等待当前固件解析完成。';
  else if (state.changed || state.stale_firmware) hint = '请先确认并重新解析当前固件后，再开始 CSV 录制。';
  else if (!state.frame) hint = '请先配置有效的遥测通道后再开始 CSV 录制。';
  else if (!selected.length) hint = '请至少勾选 1 个当前监视通道后再开始录制。';
  const hintEl = $('#record-hint');
  hintEl.textContent = hint;
  hintEl.classList.toggle('error-text', hasError);
}

function renderConnections() {
  const transport = state.transport;
  const setCardState = (card, cardState) => {
    const el = document.querySelector(`[data-card="${card}"]`);
    if (el) el.dataset.state = cardState;
  };
  if (!transport || typeof transport !== 'object') {
    setCardState('serial', 'error');
    setCardState('tcp', 'error');
    setCardState('proxy', 'error');
    $('#serial-state').innerHTML = '<b class="status-dot red"></b>Backend outdated';
    $('#tcp-state').innerHTML = '<b class="status-dot red"></b>Backend outdated';
    $('#proxy-state').innerHTML = '<b class="status-dot red"></b>Backend outdated';
    $('#serial-error').textContent = '当前窗口由旧版后端进程提供服务。请关闭所有 Axon 窗口，再重新运行 start.bat。';
    $('#tcp-error').textContent = '';
    $('#proxy-error').textContent = '';
    $('#serial-ports-status').textContent = '后端版本过旧，无法枚举串口。';
    ['#serial-port', '#serial-port-select', '#serial-baud', '#serial-data-bits',
     '#tcp-host', '#tcp-port', '#proxy-host', '#proxy-port'].forEach((selector) => { $(selector).disabled = true; });
    ['#serial-connect', '#serial-disconnect', '#tcp-connect', '#tcp-disconnect',
     '#proxy-start', '#proxy-stop', '#use-mock'].forEach((selector) => { $(selector).disabled = true; });
    return;
  }
  const serialConnected = transport.kind === 'serial' && transport.connected;
  const serialSelected = transport.kind === 'serial';
  const serialLabel = serialConnected ? 'Serial connected' : serialSelected ? 'Serial disconnected' : 'Serial not selected';
  $('#serial-state').innerHTML = `<b class="status-dot ${serialConnected ? '' : serialSelected ? 'amber' : 'gray'}"></b>${esc(serialLabel)}`;
  $('#serial-error').textContent = serialSelected ? transport.error || '' : '';
  ['#serial-port', '#serial-port-select', '#serial-baud', '#serial-data-bits'].forEach((selector) => { $(selector).disabled = serialConnected; });
  $('#serial-connect').disabled = serialConnected;
  $('#serial-disconnect').disabled = !serialConnected;

  const tcpConnected = transport.kind === 'tcp' && transport.connected;
  const tcpReconnecting = transport.kind === 'tcp' && !!transport.reconnecting;
  const tcpSelected = transport.kind === 'tcp';
  const tcpLabel = tcpConnected ? 'TCP connected' : tcpReconnecting ? '正在重连' : tcpSelected ? 'TCP disconnected' : 'TCP not selected';
  $('#tcp-state').innerHTML = `<b class="status-dot ${tcpConnected ? '' : tcpSelected ? 'amber' : 'gray'}"></b>${esc(tcpLabel)}`;
  $('#tcp-error').textContent = tcpSelected ? transport.error || '' : '';
  ['#tcp-host', '#tcp-port'].forEach((selector) => { $(selector).disabled = tcpConnected || tcpReconnecting; });
  $('#tcp-connect').disabled = tcpConnected || tcpReconnecting;
  $('#tcp-disconnect').disabled = !tcpConnected && !tcpReconnecting;

  const proxy = transport.proxy || {};
  const proxyRunning = !!proxy.running;
  const proxyError = proxy.error || '';
  const proxyLabel = proxyRunning ? `Proxy listening · ${proxy.clients || 0}` : proxyError ? 'Proxy error' : 'Proxy stopped';
  $('#proxy-state').innerHTML = `<b class="status-dot ${proxyRunning ? '' : proxyError ? 'red' : 'gray'}"></b>${esc(proxyLabel)}`;
  $('#proxy-error').textContent = proxyError;
  ['#proxy-host', '#proxy-port'].forEach((selector) => { $(selector).disabled = proxyRunning; });
  $('#proxy-start').disabled = proxyRunning;
  $('#proxy-stop').disabled = !proxyRunning;

  setCardState('serial', serialConnected ? 'connected' : serialSelected && transport.error ? 'error' : 'idle');
  setCardState('tcp', tcpConnected ? 'connected' : tcpSelected && transport.error ? 'error' : 'idle');
  setCardState('proxy', proxyRunning ? 'connected' : proxyError ? 'error' : 'idle');

  $('#use-mock').disabled = transport.kind === 'mock' && transport.connected;
}

function populateConnectionForm() {
  if (!state || !state.transport || typeof state.transport !== 'object') return;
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
  if (!state?.changed) {
    toast('固件文件未变更');
    return;
  }
  const dialog = $('#reparse-dialog');
  if (dialog.open) return;
  if (document.querySelector('dialog[open]')) {
    toast('检测到 .axf 更新，请先关闭当前对话框后处理。');
    return;
  }
  $('#reparse-file').textContent = state.workspace?.firmware_path || state.firmware?.name || '当前固件';
  $('#reparse-fingerprint').textContent = state.firmware ? address(state.firmware.fingerprint) : '—';
  dialog.showModal();
}

function renderFavorites(symbols) {
  const filtered = state.favorites.filter((path) => matches(symbols.get(path), path));
  const totalPages = Math.max(1, Math.ceil(filtered.length / FAVORITES_PAGE_SIZE));
  favoritesPage = Math.min(Math.max(1, favoritesPage), totalPages);
  const start = (favoritesPage - 1) * FAVORITES_PAGE_SIZE;
  const visible = filtered.slice(start, start + FAVORITES_PAGE_SIZE);
  $('#favorites-list').innerHTML = visible.map((path) => {
    const s = symbols.get(path), selected = state.slots.includes(path);
    return `<div class="favorite-row"><span class="type-icon ${s?.type === 'bool' ? 'bool' : s?.type_id ? 'int' : 'float'}">${s ? typeLabel(s) : '?'}</span><div class="variable-info"><div class="variable-name ${!s ? 'missing' : ''}" title="${esc(path)}">${esc(path)}</div><div class="variable-address">${s ? `${address(s.address)} · ${s.type}` : 'Missing · 等待符号重新匹配'}</div></div><button class="pill ${selected ? 'selected' : ''}" data-action="toggle-slot" data-path="${esc(path)}" ${!s || !s.valid ? 'disabled' : ''}><b class="status-dot ${!s || !s.valid ? 'amber' : selected ? '' : 'gray'}"></b>${!s ? 'Missing' : !s.valid ? 'RAM' : selected ? 'Added' : '＋ Add'}</button><button class="remove-fav" data-action="favorite" data-path="${esc(path)}" title="取消收藏" aria-label="取消收藏">×</button></div>`;
  }).join('') || empty(state.favorites.length ? '没有匹配的收藏变量。' : '点击变量旁的 ☆，收藏常用变量。');
  $('#favorites-pager').classList.toggle('hidden', filtered.length <= FAVORITES_PAGE_SIZE);
  $('#favorites-page-info').textContent = `第 ${favoritesPage} / ${totalPages} 页`;
  $('#favorites-prev').disabled = favoritesPage <= 1;
  $('#favorites-next').disabled = favoritesPage >= totalPages;
}

function renderTree() {
  if (!state.firmware) {
    $('#symbol-tree').innerHTML = empty(state.loading ? '正在后台解析工作区固件…' : '加载固件或示例符号，开始配置。');
    $('#symbol-count').textContent = '0 symbols';
    $('#parser-notes').textContent = '';
    return;
  }
  const query = $('#search').value.toLowerCase().trim();
  const all = state.firmware.symbols.filter((s) => matches(s, s.path));
  const filtered = all.slice(0, 500);
  $('#symbol-count').textContent = `${all.length} symbols`;
  const root = {children: new Map()};
  filtered.forEach((s) => {
    const parts = s.path.match(/[^.[\]]+|\[[^\]]+\]/g) || [s.path];
    let parent = root;
    parts.forEach((part, index) => {
      if (!parent.children.has(part)) parent.children.set(part, {children: new Map()});
      parent = parent.children.get(part);
      if (index === parts.length - 1) parent.symbol = s;
    });
  });
  const build = (node, prefix = '', pathPrefix = '', ancestorMatched = false) => [...node.children].map(([label, child]) => {
    const key = prefix + '/' + label;
    const branchPath = pathPrefix + (pathPrefix && !label.startsWith('[') ? '.' : '') + label;
    if (child.symbol) {
      const s = child.symbol, favorite = state.favorites.includes(s.path), selected = state.slots.includes(s.path);
      return `<div class="leaf"><span class="leaf-type">${typeLabel(s)}</span><div class="variable-info"><div class="variable-name" title="${esc(s.path)}">${esc(label)}</div><div class="variable-address ${s.valid ? '' : 'warning-address'}">${address(s.address)}${s.valid ? '' : ' · Outside RAM'}</div></div><button data-action="favorite" data-path="${esc(s.path)}" class="${favorite ? 'selected' : ''}" aria-label="${favorite ? '取消收藏' : '收藏'} ${esc(s.path)}">${favorite ? '★' : '☆'}</button><button data-action="toggle-slot" data-path="${esc(s.path)}" class="plus ${selected ? 'selected' : ''}" aria-label="${selected ? '移出' : '添加'} ${esc(s.path)}" ${!s.valid ? 'disabled title="地址不在合法 RAM 内"' : ''}>${selected ? '✓' : '+'}</button></div>`;
    }
    const nameMatched = ancestorMatched || (query && branchPath.toLowerCase().includes(query));
    const isOpen = query ? (searchBranchOverrides.get(key) ?? !nameMatched) : openBranches.has(key);
    return `<details data-branch="${esc(key)}" ${isOpen ? 'open' : ''}><summary><span class="folder-mark">▱</span>${esc(label)}<span class="tiny muted">${child.children.size}</span></summary><div class="tree-branch">${build(child, key, branchPath, nameMatched)}</div></details>`;
  }).join('');
  $('#symbol-tree').innerHTML = build(root) || empty('没有匹配的符号。');
  const notes = [...state.firmware.warnings];
  if (all.length > 500) notes.unshift(`显示前 500 / ${all.length} 个叶子，请搜索缩小范围。`);
  $('#parser-notes').textContent = notes.slice(0, 3).join(' · ') + (notes.length > 3 ? ` · 另有 ${notes.length - 3} 条解析提示（悬停查看前 50 条）` : '');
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
  if (!state.frame) { $('#payload').textContent = state.frame_error ? '请修复通道配置后重新生成。' : '等待选择通道…'; return; }
  if (outputFormat !== 'hex') { $('#payload').textContent = state.frame[outputFormat]; return; }
  const segments = state.frame.segments;
  $('#payload').innerHTML = segments.map((segment, i) => `<span class="segment-${i < 2 ? 'header' : i === 2 ? 'fingerprint' : i === 3 ? 'count' : i === segments.length - 1 ? 'crc' : 'slot'}">${esc(segment.toUpperCase())}</span>`).join('');
}

async function copy(format) {
  const result = await api('generate');
  if (!result?.frame) return;
  try { await navigator.clipboard.writeText(result.frame[format]); toast('已复制到剪贴板'); }
  catch { toast('剪贴板不可用，请从帧透视区手动复制。'); }
}

function setView(view) {
  currentView = view;
  const isWorkspace = view === 'workspace' || view === 'favorites';
  $('#workspace').classList.toggle('hidden', !isWorkspace);
  $('#connections-view').classList.toggle('hidden', view !== 'connections');
  $('#settings-view').classList.toggle('hidden', view !== 'settings');
  $('.heading').classList.toggle('hidden', !isWorkspace);
  document.querySelectorAll('.nav[data-view]').forEach((el) => el.classList.toggle('active', el.dataset.view === view));
  if (view === 'favorites') { $('.favorites-section').scrollIntoView({behavior:'smooth', block:'center'}); }
  if (view === 'settings' && state) {
    $('#setting-header').value = state.settings.header;
    $('#setting-max').value = state.settings.max_channels;
    $('#setting-ram').value = state.settings.ranges.map(([a, b]) => `${address(a)}-${address(b)}`).join('\n');
  }
  if (view === 'connections' && state) {
    populateConnectionForm();
    refreshSerialPorts(true);
  }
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
    $('#search').value = '';
    $('#firmware-path').value = loadingPath || activePath;
    lastWorkspaceFirmwarePath = activePath;
    lastLoadingFirmwarePath = loadingPath;
    if (currentView === 'settings') setView('settings');
    if (currentView === 'connections') {
      populateConnectionForm();
      refreshSerialPorts(true);
    }
  } else {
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
  $('#recent-workspaces').innerHTML = workspace.recent.map((path) => `<button data-workspace-action="open" data-workspace-path="${esc(path)}" class="recent-workspace ${path === workspace.path ? 'current' : ''}" title="${esc(path)}"><span>${esc(path.split(/[\\/]/).pop())}</span><small>${esc(path)}</small></button>`).join('') || '<div class="workspace-location">暂无最近工作区</div>';
}

async function workspaceAction(action, path) {
  $('#workspace-menu').classList.add('hidden');
  $('#workspace-toggle').setAttribute('aria-expanded', 'false');
  if (path || state?.workspace.native_dialog || ['save', 'reveal'].includes(action)) {
    const result = await api(`workspace_${action}`, path ? {path} : {});
    if (result && action !== 'reveal') toast('工作区已更新');
    return;
  }
  workspaceDialogAction = action;
  $('#workspace-dialog-title').textContent = {new:'新建工作区', open:'打开工作区', save_as:'工作区另存为'}[action];
  $('#workspace-name-label').classList.toggle('hidden', action !== 'new');
  $('#new-workspace-name').required = action === 'new';
  $('#new-workspace-name').value = '';
  $('#workspace-file-path').value = action === 'save_as' ? state.workspace.path || '' : '';
  $('#workspace-dialog').showModal();
}

document.addEventListener('click', async (event) => {
  const target = event.target.closest('button');
  if (!target) return;
  if (target.dataset.workspaceAction) return workspaceAction(target.dataset.workspaceAction, target.dataset.workspacePath);
  if (target.dataset.view) return setView(target.dataset.view);
  if (target.dataset.format) {
    outputFormat = target.dataset.format;
    document.querySelectorAll('[data-format]').forEach((el) => el.classList.toggle('selected', el === target));
    return state && renderPayload();
  }
  const action = target.dataset.action;
  if (!action || !state) return;
  const path = target.dataset.path;
  if (action === 'favorite') return api('favorite', {path});
  if (action === 'preset') return api('load_preset', {name:target.dataset.name});
  if (action === 'delete-preset') return api('delete_preset', {name:target.dataset.name});
  const paths = [...state.slots];
  const index = Number(target.dataset.index);
  if (action === 'toggle-slot') {
    const existing = paths.indexOf(path);
    if (existing >= 0) paths.splice(existing, 1); else paths.push(path);
  } else if (action === 'remove-slot') paths.splice(index, 1);
  else if (action === 'up' && index > 0) [paths[index - 1], paths[index]] = [paths[index], paths[index - 1]];
  else if (action === 'down' && index < paths.length - 1) [paths[index + 1], paths[index]] = [paths[index], paths[index + 1]];
  else return;
  await api('slots', {paths});
});
$('#demo').onclick = () => api('demo');
$('#empty-demo').onclick = () => api('demo');
$('#load').onclick = () => {
  const path = $('#firmware-path').value.trim().replace(/^"|"$/g, '');
  if (state?.changed && path && path === state.workspace?.firmware_path) {
    openReparseDialog();
    return;
  }
  api('load', {path});
};
$('#firmware-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#load').click(); });
$('#browse').onclick = async () => {
  $('#firmware-path').blur();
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
  await api('reload', {confirmed:true});
};
$('#search').addEventListener('input', () => {
  searchBranchOverrides.clear();
  favoritesPage = 1;
  if (state) { renderFavorites(symbolMap()); renderTree(); }
});
$('#favorites-prev').onclick = () => {
  if (!state) return;
  favoritesPage = Math.max(1, favoritesPage - 1);
  renderFavorites(symbolMap());
};
$('#favorites-next').onclick = () => {
  if (!state) return;
  favoritesPage += 1;
  renderFavorites(symbolMap());
};
document.addEventListener('keydown', (e) => { if (e.key === '/' && !['INPUT','TEXTAREA'].includes(document.activeElement.tagName)) { e.preventDefault(); $('#search').focus(); } });
$('#clear-slots').onclick = () => api('slots', {paths:[]});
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
$('#serial-connect').onclick = async () => {
  const config = {port:$('#serial-port').value.trim(), baudrate:Number($('#serial-baud').value), data_bits:Number($('#serial-data-bits').value)};
  const proxy = {host:$('#proxy-host').value.trim(), port:Number($('#proxy-port').value)};
  const result = await api('transport_connect', {kind:'serial', config, proxy});
  if (!result) return;
  const error = result.transport.error || result.transport.proxy?.error;
  if (error) toast(error);
  else if (result.transport.connected) toast(`串口 ${config.port} 已连接`);
};
$('#serial-disconnect').onclick = async () => { const result = await api('transport_disconnect'); if (result) toast('串口已断开'); };
$('#tcp-connect').onclick = async () => {
  const config = {host:$('#tcp-host').value.trim(), port:Number($('#tcp-port').value)};
  const proxy = {host:$('#proxy-host').value.trim(), port:Number($('#proxy-port').value)};
  const result = await api('transport_connect', {kind:'tcp', config, proxy});
  if (!result) return;
  const proxyError = result.transport.proxy?.error;
  const error = result.transport.error || proxyError;
  if (result.transport.connected) toast(proxyError ? `TCP 已连接，但本地代理失败：${proxyError}` : `TCP ${config.host}:${config.port} 已连接`);
  else if (result.transport.reconnecting) toast(proxyError ? `正在重连 ${config.host}:${config.port}（本地代理失败：${proxyError}）` : `正在重连 ${config.host}:${config.port}，本地代理已启动`);
  else if (error) toast(error);
};
$('#tcp-disconnect').onclick = async () => { const result = await api('transport_disconnect'); if (result) toast('TCP 与本地代理已断开'); };
$('#proxy-start').onclick = async () => {
  const config = {host:$('#proxy-host').value.trim(), port:Number($('#proxy-port').value)};
  const result = await api('proxy_start', {config});
  if (!result) return;
  if (result.transport.proxy.error) toast(result.transport.proxy.error);
  else if (result.transport.proxy.running) toast(`本地代理已监听 ${config.host}:${config.port}`);
};
$('#proxy-stop').onclick = async () => { const result = await api('proxy_stop'); if (result) toast('本地代理已停止'); };
$('#use-mock').onclick = async () => { const result = await api('transport_connect', {kind:'mock'}); if (result) toast('已切换到模拟发送'); };
$('#serial-refresh').onclick = () => refreshSerialPorts();
$('#serial-port-select').onchange = () => {
  const value = $('#serial-port-select').value;
  if (value) $('#serial-port').value = value;
};
$('#save-preset').onclick = () => { if (!state?.slots.length) return toast('请先选择通道'); $('#preset-dialog').showModal(); $('#preset-name').focus(); };
$('#cancel-preset').onclick = () => $('#preset-dialog').close();
$('#preset-form').onsubmit = async (e) => { e.preventDefault(); if (await api('save_preset', {name:$('#preset-name').value})) { $('#preset-dialog').close(); toast('预设已保存'); } };
$('#settings-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const ranges = $('#setting-ram').value.trim().split('\n').map((line) => {
      const match = line.trim().match(/^(0x[\da-f]+|\d+)\s*-\s*(0x[\da-f]+|\d+)$/i);
      if (!match) throw new Error('RAM 格式错误，使用 0x20000000-0x20020000');
      return [Number(match[1]), Number(match[2])];
    });
    if (await api('settings', {header:$('#setting-header').value, max_channels:Number($('#setting-max').value), ranges})) toast('协议配置已保存');
  } catch (error) { toast(error.message); }
};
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
  e.preventDefault(); const row = e.target.closest('.slot-row');
  document.querySelectorAll('#slots-list .drag-over').forEach((el) => el.classList.remove('drag-over'));
  if (row && dragging !== null) { const paths = [...state.slots]; const [moved] = paths.splice(dragging, 1); paths.splice(Number(row.dataset.index), 0, moved); dragging = null; await api('slots', {paths}); }
});
$('#slots-list').addEventListener('dragend', () => { dragging = null; document.querySelectorAll('.dragging, #slots-list .drag-over').forEach((el) => el.classList.remove('dragging', 'drag-over')); });
$('#dropzone').addEventListener('dragenter', (e) => { e.preventDefault(); $('#dropzone').classList.add('drag-active'); });
$('#dropzone').addEventListener('dragover', (e) => { e.preventDefault(); $('#dropzone').classList.add('drag-active'); });
$('#dropzone').addEventListener('dragleave', (e) => { if (!e.currentTarget.contains(e.relatedTarget)) $('#dropzone').classList.remove('drag-active'); });
$('#dropzone').addEventListener('drop', (e) => {
  e.preventDefault();
  $('#dropzone').classList.remove('drag-active');
  const file = e.dataTransfer.files[0];
  if (file?.path) { $('#firmware-path').value = file.path; $('#load').click(); }
  else if (file && window.pywebview) { /* Native DOM drop callback resolves the full path. */ }
  else {
    const text = e.dataTransfer.getData('text/plain');
    if (text && !text.startsWith('file:')) { $('#firmware-path').value = text.trim(); $('#load').click(); }
    else toast('浏览器不会暴露文件绝对路径，请使用桌面浏览按钮或粘贴本地路径。');
  }
});
$('#workspace-toggle').onclick = () => {
  const closed = $('#workspace-menu').classList.toggle('hidden');
  $('#workspace-toggle').setAttribute('aria-expanded', String(!closed));
};
document.addEventListener('click', (event) => {
  if (!event.target.closest('.workspace-switcher')) {
    $('#workspace-menu').classList.add('hidden');
    $('#workspace-toggle').setAttribute('aria-expanded', 'false');
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    $('#workspace-menu').classList.add('hidden');
    $('#workspace-toggle').setAttribute('aria-expanded', 'false');
  }
});
$('#cancel-workspace').onclick = () => $('#workspace-dialog').close();
$('#workspace-form').onsubmit = async (event) => {
  event.preventDefault();
  const data = {path:$('#workspace-file-path').value.trim(), name:$('#new-workspace-name').value.trim()};
  if (await api(`workspace_${workspaceDialogAction}`, data)) {
    $('#workspace-dialog').close();
    toast('工作区已更新');
  }
};

let sdkTab = 'generator';
let sdkPort = 'bare_metal';
let sdkFile = 'axon_config.h';
let sdkFiles = {};
let sdkRegions = [];
let sdkRefreshTimer = null;
let sdkSeq = 0;
let sdkReady = false;

function parseSdkAddr(text) {
  const cleaned = String(text || '').trim();
  if (!/^(0x[\da-f]+|\d+)$/i.test(cleaned)) return NaN;
  const val = Number(cleaned);
  return Number.isInteger(val) && val >= 0 && val <= 0x100000000 ? val : NaN;
}

function formatSdkSpan(start, end) {
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return '无效';
  const bytes = end - start;
  if (bytes >= 1048576 && bytes % 1048576 === 0) return `${bytes / 1048576} MB`;
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KB`;
  return `${bytes} B`;
}

function loadSdkRegionsFromWorkspace() {
  const ranges = state?.settings?.ranges || [[0x20000000, 0x20020000]];
  sdkRegions = ranges.map(([start, end], index) => ({
    name: `RAM_${index}`,
    startText: address(start),
    endText: end === 0x100000000 ? '0x100000000' : address(end),
  }));
}

function renderSdkRamRows() {
  const list = $('#sdk-ram-list');
  list.innerHTML = sdkRegions.map((row, idx) => {
    const s = parseSdkAddr(row.startText);
    const e = parseSdkAddr(row.endText);
    const span = formatSdkSpan(s, e);
    const validStart = !Number.isNaN(s) && (Number.isNaN(e) || s < e);
    const validEnd = !Number.isNaN(e) && (Number.isNaN(s) || s < e);
    return `<div class="sdk-ram-row" data-ram-index="${idx}"><input class="sdk-ram-name" data-ram-field="name" value="${esc(row.name)}" placeholder="RAM_${idx}" maxlength="40"><input class="${validStart ? '' : 'invalid'}" data-ram-field="startText" value="${esc(row.startText)}" placeholder="0x20000000"><input class="${validEnd ? '' : 'invalid'}" data-ram-field="endText" value="${esc(row.endText)}" placeholder="0x20020000"><span class="sdk-ram-size">${span}</span><button type="button" class="sdk-ram-del" data-ram-remove="${idx}" aria-label="删除 RAM 区域" ${sdkRegions.length <= 1 ? 'disabled' : ''}>×</button></div>`;
  }).join('');
}

function collectSdkPayload(includeSync = false) {
  const ram_regions = sdkRegions.map((row, idx) => {
    const start = parseSdkAddr(row.startText);
    const end = parseSdkAddr(row.endText);
    if (Number.isNaN(start) || Number.isNaN(end) || start >= end) {
      throw new Error(`第 ${idx + 1} 行 RAM 区间无效，需满足 0 <= start < end <= 0x100000000。`);
    }
    return { name: row.name.trim() || `RAM_${idx}`, start, end };
  });
  const timeout = Number($('#sdk-timeout').value);
  if (!Number.isInteger(timeout) || timeout < 50 || timeout > 10000) {
    throw new Error('帧间超时需为 50–10000 ms 的整数。');
  }
  return {
    port: sdkPort,
    header: state?.settings?.header || 'AA55',
    max_channels: Number(state?.settings?.max_channels || 12),
    ram_regions,
    frame_timeout_ms: timeout,
    rx_ring_size: Number($('#sdk-ring').value),
    include_justfloat: $('#sdk-justfloat').checked,
    enable_cmd_reset: $('#sdk-cmd-reset').checked,
    allow_zero_fingerprint: $('#sdk-allow-zero-fp').checked,
    strict_alignment: $('#sdk-strict-align').checked,
    sync_workspace_ram: includeSync && $('#sdk-sync-ram').checked,
  };
}

function showSdkFile(filename) {
  sdkFile = filename;
  document.querySelectorAll('[data-sdk-file]').forEach((btn) => {
    const exists = btn.dataset.sdkFile in sdkFiles;
    btn.classList.toggle('hidden', !exists);
    btn.classList.toggle('selected', exists && btn.dataset.sdkFile === filename);
  });
  const content = sdkFiles[filename] || '';
  $('#sdk-output').value = content;
  $('#sdk-output').scrollTop = 0;
  const lines = content ? content.split('\n').length : 0;
  $('#sdk-file-meta').textContent = content ? `${lines} 行 · ${content.length.toLocaleString()} 字符` : '—';
}

function setSdkStatus(message, isError = false) {
  const el = $('#sdk-status');
  el.textContent = message;
  el.classList.toggle('error', isError);
}

function setSdkExportEnabled(enabled) {
  ['#sdk-copy-file', '#sdk-download-zip', '#sdk-export-dir'].forEach((sel) => { $(sel).disabled = !enabled; });
}

async function refreshSdkFiles(syncWorkspace = false) {
  clearTimeout(sdkRefreshTimer);
  const seq = ++sdkSeq;
  sdkReady = false;
  setSdkExportEnabled(false);
  const header = state?.settings?.header || 'AA55';
  const maxCh = Number(state?.settings?.max_channels || 12);
  $('#sdk-protocol-summary').textContent = `帧头 0x${header} · 最大 ${maxCh} 通道 · CRC-16/MODBUS${maxCh > 12 ? '（注意：工作区超过协议契约 12 通道）' : ''}`;
  let payload;
  try {
    payload = collectSdkPayload(syncWorkspace);
  } catch (error) {
    setSdkStatus(error.message, true);
    return;
  }
  setSdkStatus('正在生成 C99 接入库…');
  try {
    const result = await request('sdk_generate', payload);
    if (seq !== sdkSeq) return;
    sdkFiles = result.files || {};
    showSdkFile(sdkFile in sdkFiles ? sdkFile : 'axon_config.h');
    sdkReady = true;
    setSdkExportEnabled(true);
    const count = Object.keys(sdkFiles).length;
    setSdkStatus(`已生成 ${count} 个 C99 接入文件，可直接复制或导出到嵌入式工程。`);
    if (payload.sync_workspace_ram) api('state', {}, true);
  } catch (error) {
    if (seq !== sdkSeq) return;
    sdkReady = false;
    setSdkExportEnabled(false);
    setSdkStatus(error.message, true);
  }
}

function scheduleSdkRefresh() {
  clearTimeout(sdkRefreshTimer);
  sdkSeq += 1;
  sdkReady = false;
  setSdkExportEnabled(false);
  setSdkStatus('配置已变更，正在重新生成…');
  sdkRefreshTimer = setTimeout(() => refreshSdkFiles(false), 180);
}

function renderSdkGuide() {
  const header = (state?.settings?.header || 'AA55').match(/../g)?.join(' ') || 'AA 55';
  const maxCh = Number(state?.settings?.max_channels || 12);
  const rangesText = (state?.settings?.ranges || []).map(([a, b]) => `[${address(a)}, ${b === 0x100000000 ? '0x100000000' : address(b)})`).join(' , ');
  $('#sdk-guide-content').innerHTML = `
    <article class="sdk-guide-card">
      <h3>01 / 固定线协议与常见误区</h3>
      <table class="sdk-guide-table">
        <tr><th>偏移 / 字段</th><th>长度</th><th>当前值 / 约束</th></tr>
        <tr><td>Header</td><td>2 B</td><td><code>${esc(header)}</code>（跟随工作区设置）</td></tr>
        <tr><td>Cmd</td><td>1 B</td><td><code>0x01</code> 设置动态槽位（<code>0x00</code> 默认源恢复为可选扩展）</td></tr>
        <tr><td>Fingerprint</td><td>4 B</td><td>uint32 LE（<code>g_telemetry_build_stamp</code> 的 CRC32）</td></tr>
        <tr><td>Count N</td><td>1 B</td><td><code>1..${maxCh}</code>（<strong>N=0 非法</strong>，严禁当作清空命令）</td></tr>
        <tr><td>Slots × N</td><td>5×N B</td><td><code>Addr u32 LE + Type u8</code>（总长 <code>10 + 5N</code> B）</td></tr>
        <tr><td>CRC16</td><td>2 B LE</td><td>MODBUS（初值 <code>0xFFFF</code>，多项式 <code>0xA001</code>，<code>"123456789" → 0x4B37</code>）</td></tr>
      </table>
      <ul>
        <li><strong>Type 0..6</strong>：<code>0:f32</code>, <code>1:i32</code>, <code>2:u32</code>, <code>3:i16</code>, <code>4:u16</code>, <code>5:i8</code>, <code>6:u8/bool</code>；<strong>严禁新增 type 7</strong>。</li>
        <li>严禁 <code>*(uint32_t*)&buf[3]</code> 或 packed struct 强转读取，必须用显式小端按字节拼装。</li>
      </ul>
    </article>
    <article class="sdk-guide-card">
      <h3>02 / RAM 白名单与构建指纹易错点</h3>
      <ul>
        <li><strong>半开区间检查</strong>：<code>[start, end)</code> 必须包含整个变量宽度（<code>addr + width &lt;= end</code> 且防 32 位溢出）。当前工作区：<code>${esc(rangesText || '未设置')}</code>。</li>
        <li><strong>以实际链接脚本为准</strong>：导出库前请核对 Keil <code>.sct</code> / GCC <code>.ld</code> / IAR <code>.icf</code> 与编译输出的 <code>.map</code>，不可套用其他型号 MCU 内存表。</li>
        <li><strong>指纹只算 NUL 前字符串</strong>：<code>g_telemetry_build_stamp</code> 必须为 <code>extern "C"</code> 全局字符数组（非 4 字节整数），仅到首个 <code>'\\0'</code> 计算 CRC32（<code>0xEDB88320</code>）。</li>
        <li><strong>增量构建强制刷新指纹</strong>：严禁复用旧 <code>axon_build_stamp.o</code>，否则地址变化后旧帧仍会通过校验。Keil 勾选 <strong>Always Build</strong>；CMake（Ninja/Make/VS 通用）用 <code>OUTPUT axon_stamp.force axon_build_stamp_gen.c</code> + <code>target_sources()</code> 替代静态 <code>axon_build_stamp.c</code>（<strong>勿用 <code>PRE_BUILD</code></strong>，也勿依赖 VS 不支持的 <code>OBJECT_DEPENDS</code>）；Makefile 依赖 <code>.PHONY</code>；IAR 在 Pre-build 删除旧 <code>.o</code>。</li>
      </ul>
    </article>
    <article class="sdk-guide-card">
      <h3>03 / 裸机、FreeRTOS 与 Plotter 去重坑</h3>
      <ul>
        <li><strong>ISR 只喂 RingBuffer</strong>：UART DMA+IDLE / 中断回调只调 <code>axon_rx_push_at()</code>（推荐传接收时间戳，或无时钟时调 <code>axon_rx_push()</code>），解帧 <code>axon_poll()</code> 放主循环或任务。</li>
        <li><strong>500ms 帧间超时与滑动重同步</strong>：按接收时间判断超时；超时仅丢弃过期残帧并滑动重同步，保留紧跟其后的完整短帧。</li>
        <li><strong>自定义 RTOS 锁保护</strong>：自定义模式未在 <code>axon_port_user.h</code> 定义锁宏时编译期直接 <code>#error</code> 阻断；重导出到同一目录不会覆盖手工配置的 <code>axon_port_user.h</code>。</li>
        <li><strong>重复地址去重坑</strong>：若两通道选同一变量，直接传指针给去重 Plotter 会丢通道。<code>axon_sample_floats()</code> 已先把值复制到独立 <code>float[]</code> 再返回。</li>
        <li><strong>只读与原子切换</strong>：先全部写入 staging 表，全部校验通过再进临界区一次性替换活跃槽位；任何错误保留原配置。</li>
      </ul>
    </article>
    <article class="sdk-guide-card">
      <h3>04 / 已有私有串口协议库时如何适配</h3>
      <ul>
        <li><strong>已有私有拆包/路由器（必须任务上下文）</strong>：无需再跑 RingBuffer，直接把切出的整帧传入 <code>axon_apply_frame(&g_axon, frame, len)</code>。<strong>注意：该函数内部调用临界区（FreeRTOS 为 <code>taskENTER_CRITICAL()</code>），严禁在 UART/DMA ISR 中调用</strong>；若私有拆包器在 ISR 中切帧，请先投递到任务再调用。</li>
        <li><strong>共用串口防冲突</strong>：在「协议设置」把帧头改掉避开私有帧头；私有路由器识别到 Axon 帧头时转发给 Axon 即可。</li>
        <li><strong>复用私有发送库（如 <code>usart10_telemetry_runtime_send</code>）</strong>：直接把 <code>axon_sample_floats()</code> 输出数组传给私有发送函数；若需原始整数封包改用 <code>axon_snapshot_slots()</code>。</li>
      </ul>
      <pre class="sdk-code-snippet">float vals[AXON_MAX_CHANNELS];
axon_poll(&amp;g_axon, now_ms); /* 若用私有拆包器则改调 axon_apply_frame() */
size_t n = axon_sample_floats(&amp;g_axon, vals, AXON_MAX_CHANNELS);
if (n &gt; 0U) my_private_telemetry_send(vals, (uint8_t)n);
else my_default_telemetry_send();</pre>
    </article>
  `;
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

document.querySelectorAll('[data-sdk-tab]').forEach((btn) => {
  btn.onclick = () => setSdkTab(btn.dataset.sdkTab);
});

document.querySelectorAll('[data-sdk-port]').forEach((btn) => {
  btn.onclick = () => {
    sdkPort = btn.dataset.sdkPort;
    document.querySelectorAll('[data-sdk-port]').forEach((item) => {
      const active = item === btn;
      item.classList.toggle('selected', active);
      item.setAttribute('aria-pressed', String(active));
    });
    refreshSdkFiles(false);
  };
});

document.querySelectorAll('[data-sdk-file]').forEach((btn) => {
  btn.onclick = () => showSdkFile(btn.dataset.sdkFile);
});

$('#sdk-ram-reload').onclick = () => {
  loadSdkRegionsFromWorkspace();
  renderSdkRamRows();
  refreshSdkFiles(false);
};
$('#sdk-ram-add').onclick = () => {
  sdkRegions.push({ name: `RAM_${sdkRegions.length}`, startText: '0x20000000', endText: '0x20010000' });
  renderSdkRamRows();
  refreshSdkFiles(false);
};
$('#sdk-ram-list').addEventListener('input', (event) => {
  const rowEl = event.target.closest('[data-ram-index]');
  if (!rowEl) return;
  const idx = Number(rowEl.dataset.ramIndex);
  const field = event.target.dataset.ramField;
  if (!field || !sdkRegions[idx]) return;
  sdkRegions[idx][field] = event.target.value;
  const s = parseSdkAddr(sdkRegions[idx].startText);
  const e = parseSdkAddr(sdkRegions[idx].endText);
  rowEl.querySelector('.sdk-ram-size').textContent = formatSdkSpan(s, e);
  const startInput = rowEl.querySelector('[data-ram-field="startText"]');
  const endInput = rowEl.querySelector('[data-ram-field="endText"]');
  startInput.classList.toggle('invalid', Number.isNaN(s) || (!Number.isNaN(e) && s >= e));
  endInput.classList.toggle('invalid', Number.isNaN(e) || (!Number.isNaN(s) && s >= e));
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
['#sdk-ring', '#sdk-justfloat', '#sdk-cmd-reset', '#sdk-allow-zero-fp', '#sdk-strict-align'].forEach((sel) => {
  $(sel).addEventListener('change', () => refreshSdkFiles(false));
});

$('#sdk-copy-file').onclick = async () => {
  if (!sdkReady) return;
  const preview = $('#sdk-output');
  preview.focus();
  preview.select();
  try {
    // Preserve the click's user activation in embedded desktop browsers.
    if (!document.execCommand('copy')) {
      await Promise.race([
        navigator.clipboard.writeText(preview.value),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Clipboard timeout')), 1500))
      ]);
    }
    toast(`已复制 ${sdkFile}`);
  } catch {
    setSdkStatus('剪贴板不可用，已选中全文，请按 Ctrl+C 复制。', true);
  }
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
    link.href = url;
    link.download = result.filename || 'axon_firmware_sdk.zip';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    if (payload.sync_workspace_ram) api('state', {}, true);
    setSdkStatus(`已生成并下载 ${link.download}`);
    toast('已下载固件接入库 ZIP');
  } catch (error) {
    setSdkStatus(error.message, true);
  }
};

async function exportSdkToDirectory(directory = '') {
  const payload = collectSdkPayload(true);
  if (directory) payload.directory = directory;
  const result = await request('sdk_export_dir', payload);
  if (result.cancelled) return;
  if (payload.sync_workspace_ram) api('state', {}, true);
  const preservedNote = result.preserved?.length ? `（已保留 ${result.preserved.join(', ')}）` : '';
  setSdkStatus(`已导出 ${result.file_count} 个文件至 ${result.exported_dir}${preservedNote}`);
  toast(`已导出到 ${result.exported_dir}`);
}

$('#sdk-export-dir').onclick = async () => {
  try {
    if (!state?.workspace?.native_dialog) {
      collectSdkPayload(true);
      $('#sdk-dir-dialog').showModal();
      $('#sdk-dir-path').focus();
      return;
    }
    await exportSdkToDirectory();
  } catch (error) {
    setSdkStatus(error.message, true);
  }
};

$('#cancel-sdk-dir').onclick = () => $('#sdk-dir-dialog').close();
$('#sdk-dir-form').onsubmit = async (event) => {
  event.preventDefault();
  try {
    await exportSdkToDirectory($('#sdk-dir-path').value.trim());
    $('#sdk-dir-dialog').close();
  } catch (error) {
    setSdkStatus(error.message, true);
    toast(error.message);
  }
};

$('#record-channel-list').onchange = (event) => {
  const input = event.target.closest('input[data-record-col]');
  if (!input) return;
  const col = input.dataset.recordCol;
  if (input.checked) recordExcluded.delete(col);
  else recordExcluded.add(col);
  renderRecording();
};

$('#record-select-all').onclick = () => {
  recordExcluded.clear();
  renderRecording();
};

$('#record-select-none').onclick = () => {
  for (const path of (state?.slots || [])) recordExcluded.add(path);
  renderRecording();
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
      if (result?.cancelled) {
        applySnapshot(result);
        toast('已取消保存，已自动放弃本次录制');
        return;
      }
      applySnapshot(result);
      toast(`已保存 CSV：${result.recording?.path || ''}`);
    } catch (error) {
      toast(error.message);
    }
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
  if (!columns.length) {
    toast('请至少勾选 1 个当前监视通道后再开始录制。');
    return;
  }
  const result = await api('record_start', { columns });
  if (result) toast(`开始录制（${columns.length} 列）`);
};

$('#record-stop').onclick = async () => {
  const result = await api('record_stop');
  if (!result) return;
  toast(`已停止录制（共 ${Number(result.recording?.frames_written || 0).toLocaleString()} 帧）`);
  if (result.recording?.pending_save) await triggerRecordSave();
};

$('#record-save').onclick = async () => {
  await triggerRecordSave();
};

$('#record-discard').onclick = async () => {
  const result = await api('record_discard');
  if (result) toast('已放弃未保存的临时录制文件');
};

$('#cancel-record-save').onclick = async () => {
  $('#record-save-dialog').close();
  await discardCancelledRecording();
};
$('#record-save-dialog').addEventListener('cancel', async (event) => {
  event.preventDefault();
  $('#record-save-dialog').close();
  await discardCancelledRecording();
});
$('#record-save-form').onsubmit = async (event) => {
  event.preventDefault();
  const path = $('#record-file-path').value.trim();
  if (!path) {
    toast('请输入有效的 .csv 保存路径。');
    return;
  }
  try {
    const result = await request('record_save', { path });
    applySnapshot(result);
    $('#record-save-dialog').close();
    toast(`已保存 CSV：${result.recording?.path || ''}`);
  } catch (error) {
    toast(error.message);
  }
};

api('state');
setInterval(() => {
  if (!busy) api('state', state?.firmware?.revision != null ? {firmware_revision: state.firmware.revision} : {}, true);
}, 1200);
