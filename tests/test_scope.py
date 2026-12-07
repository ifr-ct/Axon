import shutil
import struct
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import urlopen
from unittest.mock import patch

from main import make_server
from telemetry.bridge import Bridge
from telemetry.scope import FLAG_DISCONNECTED, FLAG_SNAPSHOT, SCOPE_MAGIC, ScopeHub
from telemetry.storage import Storage
from telemetry.stream import JUSTFLOAT_TAIL
from telemetry.trigger import BlackboxRecorder


def pack_justfloat(*values: float) -> bytes:
    return struct.pack(f'<{len(values)}f', *values) + JUSTFLOAT_TAIL


class ScopeTests(unittest.TestCase):
    def test_batch_timestamps_stay_ordered(self):
        hub = ScopeHub()
        self.addCleanup(hub.close)
        hub.configure(['a'])
        origin = hub._origin_ns
        for offset in (100_000_000, 100_500_000, 100_500_000):
            hub.push_frames([(1.0,), (2.0,)], origin + offset)
        times = [row[0] for row in hub._ring]
        self.assertTrue(all(a < b for a, b in zip(times, times[1:])), times)
        self.assertAlmostEqual(times[-1], 100.5, places=4)

    def test_real_scope_mapping_changes_only_after_successful_send(self):
        with tempfile.TemporaryDirectory() as tmp:
            bridge = Bridge(Storage(Path(tmp) / 'workspace.axon'))
            self.addCleanup(bridge.close)
            bridge.call('demo')
            original = list(bridge.slots)
            bridge.manager.kind = 'serial'
            bridge.call('slots', {'paths': list(reversed(original))})
            bridge._on_transport_data(pack_justfloat(10, 20, 30, 40))
            self.assertEqual(bridge.scope.state()['channels'], original)
            self.assertEqual(bridge.scope._ring[-1][1], (10, 20, 30, 40))
            with patch.object(bridge.manager, 'send', return_value=False):
                self.assertIn('request_error', bridge.call('send'))
            self.assertEqual(bridge.scope.state()['channels'], original)
            with patch.object(bridge.manager, 'send', return_value=True):
                self.assertNotIn('request_error', bridge.call('send'))
            self.assertEqual(bridge.scope.state()['channels'], list(reversed(original)))
            self.assertEqual(bridge.scope.state()['buffered'], 0)
            bridge.saved['presets']['old'] = original
            bridge.call('load_preset', {'name': 'old'})
            self.assertEqual(bridge.scope.state()['channels'], list(reversed(original)))
            bridge.close()

    def test_workspace_switch_clears_scope_with_identical_slots(self):
        with tempfile.TemporaryDirectory() as tmp:
            bridge = Bridge(Storage(Path(tmp) / 'workspace.axon'))
            self.addCleanup(bridge.close)
            bridge.call('demo')
            bridge.scope.push_frames([(1, 2, 3, 4)])
            generation = bridge.scope.state()['generation']
            document = bridge.workspace_document(bridge.workspace_path)
            bridge._activate_workspace(document, Path(tmp) / 'other.axon')
            state = bridge.scope.state()
            self.assertEqual(state['buffered'], 0)
            self.assertFalse(state['connected'])
            self.assertGreater(state['generation'], generation)
            self.assertEqual(state['channels'], [])
            bridge.close()

    def test_frontend_snapshot_and_sdk_contracts(self):
        node_bin = shutil.which('node')
        if not node_bin:
            self.skipTest('node not available for frontend regression check')
        script = r"""
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const ctx = { window: {}, document: { documentElement: { dataset: {} } }, performance: { now: () => 0 } };
let code = fs.readFileSync('web/scope.js', 'utf8');
code = code.replace('window.AxonScopeManager =', 'window.ScopePageBuffer = ScopePageBuffer; window.AxonScopeManager =');
vm.runInNewContext(code, ctx);
const manager = Object.create(ctx.window.AxonScopeManager.prototype);
const buffer = new ctx.window.ScopePageBuffer(2000);
buffer.ensureChannels(['a']);
Object.assign(manager, { slots: ['a'], pages: [{ id: 'p', recording: true }],
  buffers: new Map([['p', buffer]]), latestValues: new Map(), triggerRuntime: new Map(),
  expectedGeneration: 1, generation: 0, lastSidebarEmitTs: 0, _evalTriggerSample() {} });
function packet(gen, flags, times) {
  const b = Buffer.alloc(12 + times.length * 12);
  b.writeUInt32LE(0x43535841, 0); b.writeUInt32LE(gen, 4);
  b.writeUInt16LE(times.length, 8); b[10] = 1; b[11] = flags;
  times.forEach((t, i) => { b.writeDoubleLE(t * 1000, 12 + i * 12); b.writeFloatLE(t, 20 + i * 12); });
  return b;
}
manager._parsePackets(packet(1, 1, [1, 2]));
manager._parsePackets(packet(1, 0, [3]));
manager._parsePackets(packet(1, 1, [1, 2, 3, 4]));
assert.equal(buffer.count, 4);
assert.deepEqual(Array.from({ length: buffer.count }, (_, i) => buffer.times[buffer.linearIndex(i)]), [1, 2, 3, 4]);
manager.expectedGeneration = 2;
manager._parsePackets(packet(1, 0, [5]));
assert.equal(buffer.count, 4);
manager._parsePackets(packet(2, 0, [1]));
assert.equal(buffer.count, 1);
assert.equal(buffer.times[0], 1);

const app = fs.readFileSync('web/app.js', 'utf8');
const fields = { '#sdk-justfloat': { checked: false } };
const sdk = { $: id => fields[id] || { value: '', checked: false },
  sdkRegions: [{ name: 'RAM', startText: '0x20000000', endText: '0x20020000' }],
  sdkPort: 'bare_metal', sdkSeq: 0, sdkFile: 'axon_config.h', Blob,
  setSdkStatus() {}, setSdkExportEnabled() {}, showSdkFile() {},
  request: async (action, payload) => { sdk.result = { action, payload }; return { files: {} }; } };
vm.runInNewContext(app.slice(app.indexOf('function parseSdkAddr('), app.indexOf('function showSdkFile(')), sdk);
vm.runInNewContext(app.slice(app.indexOf('async function refreshSdkFiles('), app.indexOf('function scheduleSdkRefresh(')), sdk);
(async () => {
  await sdk.refreshSdkFiles();
  assert.equal(sdk.result.action, 'sdk_generate');
  assert.equal(sdk.result.payload.include_justfloat, false);
  fields['#sdk-justfloat'].checked = true;
  await sdk.refreshSdkFiles();
  assert.equal(sdk.result.payload.include_justfloat, true);
})().catch(e => { console.error(e); process.exitCode = 1; });
"""
        subprocess.run([node_bin, '-e', script], capture_output=True, text=True, check=True)

    def test_scope_hub_decodes_and_snapshots_binary_packets(self):
        hub = ScopeHub(max_samples=1000, snapshot_limit=100)
        hub.configure(['ch0', 'ch1'])
        sub, init_snap = hub.subscribe()
        magic, gen, rows, cols, flags = struct.unpack_from('<IIHBB', init_snap, 0)
        self.assertEqual(magic, SCOPE_MAGIC)
        self.assertEqual(rows, 0)
        self.assertEqual(cols, 2)
        self.assertTrue(flags & FLAG_SNAPSHOT)

        hub.feed(pack_justfloat(1.5, -2.25) + pack_justfloat(3.0, 4.5))
        packets = hub.poll_subscriber(sub, timeout=0.5)
        self.assertIsNotNone(packets)
        self.assertEqual(len(packets), 1)
        m2, g2, r2, c2, f2 = struct.unpack_from('<IIHBB', packets[0], 0)
        self.assertEqual((m2, g2, r2, c2, f2), (SCOPE_MAGIC, gen, 2, 2, 0))
        t0, v0, v1 = struct.unpack_from('<dff', packets[0], 12)
        self.assertGreaterEqual(t0, 0.0)
        self.assertAlmostEqual(v0, 1.5, places=5)
        self.assertAlmostEqual(v1, -2.25, places=5)

        # Pop-out subscriber immediately receives buffered history snapshot.
        sub2, snap2 = hub.subscribe()
        _, _, sr2, sc2, sf2 = struct.unpack_from('<IIHBB', snap2, 0)
        self.assertEqual((sr2, sc2), (2, 2))
        self.assertTrue(sf2 & FLAG_SNAPSHOT)

        # Disconnect keeps buffered samples for post-mortem inspection.
        hub.set_connected(False)
        self.assertEqual(hub.state()['buffered'], 2)
        disc_pkts = hub.poll_subscriber(sub2, timeout=0.5)
        self.assertTrue(struct.unpack_from('<IIHBB', disc_pkts[-1], 0)[4] & FLAG_DISCONNECTED)

        hub.unsubscribe(sub)
        hub.unsubscribe(sub2)
        hub.close()

    def test_bridge_scope_actions_and_stream_http_route(self):
        with tempfile.TemporaryDirectory() as tmp:
            bridge = Bridge(Storage(Path(tmp) / 'workspace.axon'))
            try:
                bridge.call('demo')
                self.assertEqual(len(bridge.scope.state()['channels']), 4)

                win_res = bridge.call('scope_open_window')
                self.assertFalse(win_res['native_window'])
                self.assertEqual(win_res['scope_url'], '/?window=scope')

                csv_out_dir = Path(tmp) / 'csv_exports'
                bridge.call('settings', {
                    'header': bridge.settings['header'],
                    'max_channels': bridge.settings['max_channels'],
                    'ranges': bridge.settings['ranges'],
                    'csv_dir': str(csv_out_dir),
                })
                self.assertEqual(bridge.settings['csv_dir'], str(csv_out_dir))
                exp1 = bridge.call('scope_export_csv', {'filename': 'page1.csv', 'content': 't_ms,ch0\n0,1.5\n'})
                exp2 = bridge.call('scope_export_csv', {'filename': 'page1.csv', 'content': 't_ms,ch0\n1,2.5\n'})
                self.assertEqual(Path(exp1['saved_path']), csv_out_dir / 'page1.csv')
                self.assertEqual(Path(exp2['saved_path']), csv_out_dir / 'page1_1.csv')
                self.assertIn('1.5', Path(exp1['saved_path']).read_text(encoding='utf-8'))
                self.assertIn('2.5', Path(exp2['saved_path']).read_text(encoding='utf-8'))

                bridge.call('scope_demo_start', {'hz': 50})
                time.sleep(0.12)
                self.assertGreater(bridge.scope.state()['buffered'], 0)
                bridge.call('scope_demo_stop')
                self.assertFalse(bridge.scope.state()['demo_running'])

                server = make_server(bridge, 0)
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                base = f'http://127.0.0.1:{server.server_port}'
                try:
                    # Static assets served cleanly
                    for route in ('/scope.js', '/vendor/uPlot.iife.min.js', '/vendor/uPlot.min.css'):
                        with urlopen(base + route, timeout=2) as resp:
                            self.assertEqual(resp.status, 200)
                            self.assertGreater(len(resp.read()), 100)

                    # Unauthenticated scope stream is rejected
                    with self.assertRaises(HTTPError) as ctx:
                        urlopen(base + '/api/scope-stream', timeout=2)
                    self.assertEqual(ctx.exception.code, 403)

                    # Authenticated scope stream delivers initial binary header
                    with urlopen(base + '/', timeout=2) as resp:
                        html = resp.read().decode('utf-8')
                    for ui_marker in ('id="scope-page-tabs"', 'id="scope-context-menu"', 'id="scope-toggle-all"', 'id="scope-value-sidebar"', 'id="scope-sidebar-toggle"', 'id="scope-rec-toggle"', 'id="scope-trig-badge"'):
                        self.assertIn(ui_marker, html)
                    with urlopen(base + '/scope.js', timeout=2) as resp:
                        scope_js = resp.read().decode('utf-8')
                    for feature in ('AxonScopeManager', 'BroadcastChannel', 'wheel', 'contextmenu', 'setLaneCount', 'baselineRatio', 'cm-submenu', 'data-cm-ch-all', 'toggleAllOnLane', 'xCursors', 'yCursors', '_renderMeasureCursors', 'plotMode', 'statsEnabled', '_computeStats', 'copyPlotScreenshot', 'exportCurrentLaneCsv', 'armTrigger', 'updateTrigger', '_evalTriggerSample', '_renderTriggerOverlay', 'data-cm-trig-mode', 'AxonTriggerEval', 'AxonComputeFFT', 'coordMode', 'xyXChannel', 'xyEqualAspect', '_renderXYPlot', '_updateFftPlot', 'data-cm-coord', 'data-cm-fft-size'):
                        self.assertIn(feature, scope_js)
                    marker = 'name="api-token" content="'
                    token = html.split(marker, 1)[1].split('"', 1)[0]
                    with urlopen(f'{base}/api/scope-stream?token={token}', timeout=2) as resp:
                        self.assertEqual(resp.status, 200)
                        header = resp.read(12)
                        magic, _, rows, cols, flags = struct.unpack('<IIHBB', header)
                        self.assertEqual(magic, SCOPE_MAGIC)
                        self.assertEqual(cols, 4)
                        self.assertTrue(flags & FLAG_SNAPSHOT)
                        self.assertGreater(rows, 0)
                finally:
                    bridge.scope.close()
                    server.shutdown()
                    server.server_close()
            finally:
                bridge.close()

    def test_edge_trigger_eval_engine(self):
        node_bin = shutil.which('node')
        if not node_bin:
            self.skipTest('node not available for JS trigger unit check')
        script = r"""
const fs = require('fs');
const vm = require('vm');
const code = fs.readFileSync('web/scope.js', 'utf8');
const ctx = { window: {}, document: { documentElement: { dataset: {} } }, performance: { now: () => 0 } };
ctx.globalThis = ctx;
vm.runInNewContext(code, ctx);
const evalTrig = ctx.window.AxonTriggerEval;
if (typeof evalTrig !== 'function') throw new Error('AxonTriggerEval missing');

// 1. Rising edge with linear interpolation
const rt1 = { lastVal: NaN, lastTime: NaN, riseReady: false, fallReady: false, lastTriggerTime: NaN };
const cfg1 = { edge: 'rising', level: 1.0, hysteresis: 0, holdoffMs: 0 };
if (evalTrig(cfg1, rt1, 0.0, 0.0) !== null) throw new Error('unexpected first sample hit');
const tHit = evalTrig(cfg1, rt1, 1.0, 2.0);
if (Math.abs(tHit - 0.5) > 1e-6) throw new Error('bad rising interp: ' + tHit);

// 2. Hysteresis prevents noise chatter around threshold
const rt2 = { lastVal: NaN, lastTime: NaN, riseReady: false, fallReady: false, lastTriggerTime: NaN };
const cfg2 = { edge: 'rising', level: 1.0, hysteresis: 0.2, holdoffMs: 0 };
evalTrig(cfg2, rt2, 0.0, 0.5); // <= 0.8 arms riseReady
if (evalTrig(cfg2, rt2, 0.1, 1.2) === null) throw new Error('expected first hyst hit');
evalTrig(cfg2, rt2, 0.2, 0.9); // still > 0.8, must not re-arm
if (evalTrig(cfg2, rt2, 0.3, 1.1) !== null) throw new Error('chatter should be suppressed');
evalTrig(cfg2, rt2, 0.4, 0.7); // <= 0.8 re-arms
if (evalTrig(cfg2, rt2, 0.5, 1.1) === null) throw new Error('expected re-armed hit');

// 3. Falling edge + holdoff + NaN gap protection
const rt3 = { lastVal: NaN, lastTime: NaN, riseReady: false, fallReady: false, lastTriggerTime: NaN };
const cfg3 = { edge: 'falling', level: 0.5, hysteresis: 0, holdoffMs: 200 };
evalTrig(cfg3, rt3, 0.0, 1.0);
const fHit = evalTrig(cfg3, rt3, 0.1, 0.0);
if (Math.abs(fHit - 0.05) > 1e-6) throw new Error('bad falling interp: ' + fHit);
evalTrig(cfg3, rt3, 0.15, 1.0);
if (evalTrig(cfg3, rt3, 0.2, 0.0) !== null) throw new Error('holdoff should suppress hit');
evalTrig(cfg3, rt3, 0.5, 1.0);
evalTrig(cfg3, rt3, 0.6, NaN); // gap resets lastVal
if (evalTrig(cfg3, rt3, 0.7, 0.0) !== null) throw new Error('should not trigger across NaN gap');
console.log('TRIGGER_OK');
"""
        proc = subprocess.run([node_bin, '-e', script], capture_output=True, text=True, check=True)
        self.assertIn('TRIGGER_OK', proc.stdout)

    def test_fft_engine_accuracy(self):
        node_bin = shutil.which('node')
        if not node_bin:
            self.skipTest('node not available for JS FFT unit check')
        script = r"""
const fs = require('fs');
const vm = require('vm');
const code = fs.readFileSync('web/scope.js', 'utf8');
const ctx = { window: {}, document: { documentElement: { dataset: {} } }, performance: { now: () => 0 } };
ctx.globalThis = ctx;
vm.runInNewContext(code, ctx);
const computeFFT = ctx.window.AxonComputeFFT;
if (typeof computeFFT !== 'function') throw new Error('AxonComputeFFT missing');

// Synthesize fs=1000Hz signal: 3.0 DC + 2.0*sin(2*pi*50*t) + 0.5*sin(2*pi*120*t)
const fsHz = 1000;
const N = 1024;
const times = new Float64Array(N);
const vals = new Float32Array(N);
for (let i = 0; i < N; i += 1) {
  const t = i / fsHz;
  times[i] = t;
  vals[i] = 3.0 + 2.0 * Math.sin(2 * Math.PI * 50 * t) + 0.5 * Math.sin(2 * Math.PI * 120 * t);
}

const lin = computeFFT(times, vals, { size: 1024, window: 'hann', scale: 'linear', removeDc: true });
if (!lin) throw new Error('FFT returned null');
if (Math.abs(lin.fs - 1000) > 1) throw new Error('bad fs: ' + lin.fs);
if (Math.abs(lin.peakFreq - 50) > 1.2) throw new Error('bad peak freq: ' + lin.peakFreq);
if (Math.abs(lin.peakMag - 2.0) > 0.15) throw new Error('bad peak mag: ' + lin.peakMag);

const db = computeFFT(times, vals, { size: 1024, window: 'hann', scale: 'db', removeDc: true });
const bin50 = Math.round(50 * N / fsHz);
const bin120 = Math.round(120 * N / fsHz);
const diffDb = db.mags[bin50] - db.mags[bin120];
if (Math.abs(diffDb - 12.04) > 1.5) throw new Error('bad dB ratio: ' + diffDb);

// NaN gap in first half should only FFT the contiguous tail without producing NaN
const gapTimes = new Float64Array(300);
const gapVals = new Float32Array(300);
for (let i = 0; i < 300; i += 1) {
  gapTimes[i] = i / 500;
  gapVals[i] = i === 100 ? NaN : Math.sin(2 * Math.PI * 40 * gapTimes[i]);
}
const tail = computeFFT(gapTimes, gapVals, { size: 256, window: 'hann', scale: 'linear', removeDc: true });
if (!tail || tail.n !== 128) throw new Error('expected 128-pt tail FFT, got ' + (tail && tail.n));
if (tail.mags.some((v) => !Number.isFinite(v))) throw new Error('NaN in FFT output');

// Kaiser manual beta & adaptive beta
const kMan = computeFFT(times, vals, { size: 1024, window: 'kaiser', kaiserBeta: 8.6, scale: 'linear', removeDc: true });
if (!kMan || Math.abs(kMan.peakFreq - 50) > 1.2 || Math.abs(kMan.peakMag - 2.0) > 0.15) throw new Error('bad kaiser manual');
if (Math.abs(kMan.beta - 8.6) > 1e-6) throw new Error('bad kaiser beta: ' + kMan.beta);

const kAuto1 = computeFFT(times, vals, { size: 1024, window: 'kaiser_auto', scale: 'linear', removeDc: true });
if (!kAuto1 || !(kAuto1.beta >= 2 && kAuto1.beta <= 10)) throw new Error('bad kaiser_auto beta: ' + (kAuto1 && kAuto1.beta));
const kAuto2 = computeFFT(times, vals, { size: 1024, window: 'kaiser_auto', scale: 'linear', removeDc: true, prevBeta: 4.0 });
if (!kAuto2 || Math.abs(kAuto2.beta - (4.0 * 0.8 + kAuto1.beta * 0.2)) > 1e-6) throw new Error('bad kaiser EMA');
console.log('FFT_OK');
"""
        proc = subprocess.run([node_bin, '-e', script], capture_output=True, text=True, check=True)
        self.assertIn('FFT_OK', proc.stdout)

    def test_blackbox_pre_post_trigger_and_disconnect_flush(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / 'bb'
            bb = BlackboxRecorder(default_dir=out_dir, max_samples=500)
            bb.configure_channels(['ch0', 'ch1'])
            bb.configure(enabled=True, channel='ch0', edge='rising', level=5.0, hysteresis=0.5, pre_sec=1.0, post_sec=0.5, auto_rearm=False)

            # Pre-trigger samples (0.0s .. 0.4s)
            bb.feed(pack_justfloat(1.0, 10.0), now_sec=0.0)
            bb.feed(pack_justfloat(2.0, 20.0), now_sec=0.2)
            # Trigger hit at 0.5s
            bb.feed(pack_justfloat(6.0, 60.0), now_sec=0.5)
            self.assertEqual(bb.state()['state'], 'capturing')
            # Post-trigger samples until >= 1.0s
            bb.feed(pack_justfloat(7.0, 70.0), now_sec=0.8)
            bb.feed(pack_justfloat(8.0, 80.0), now_sec=1.05)

            st = bb.state()
            self.assertEqual(st['state'], 'saved')
            self.assertEqual(st['triggered_count'], 1)
            saved = Path(st['last_file'])
            self.assertTrue(saved.is_file())
            text = saved.read_text(encoding='utf-8-sig')
            self.assertIn('t_ms,CH0_ch0,CH1_ch1', text)
            self.assertIn(',1,10', text)
            self.assertIn(',8,80', text)

            # Mid-capture disconnect flushes partial fault capture immediately
            bb.configure(enabled=True, auto_rearm=True)
            bb.feed(pack_justfloat(0.0, 0.0), now_sec=2.0)
            bb.feed(pack_justfloat(9.0, 90.0), now_sec=2.1)
            self.assertEqual(bb.state()['state'], 'capturing')
            bb.notify_disconnect('unplugged')
            self.assertEqual(bb.state()['triggered_count'], 2)
            self.assertEqual(bb.state()['state'], 'armed')

    def test_math_channel_compiler_and_enum_demo(self):
        with tempfile.TemporaryDirectory() as tmp:
            bridge = Bridge(Storage(Path(tmp) / 'workspace.axon'))
            try:
                snap = bridge.call('demo')
                state_sym = next(s for s in snap['firmware']['symbols'] if s['path'] == 'g_system.state')
                self.assertEqual(state_sym.get('enum_map', {}).get('1'), 'STAND')
                self.assertIn('blackbox', snap)
            finally:
                bridge.close()

        node_bin = shutil.which('node')
        if not node_bin:
            self.skipTest('node not available for JS math unit check')
        script = r"""
const fs = require('fs');
const vm = require('vm');
const code = fs.readFileSync('web/scope.js', 'utf8');
const ctx = { window: {}, document: { documentElement: { dataset: {} } }, performance: { now: () => 0 } };
ctx.globalThis = ctx;
vm.runInNewContext(code, ctx);
const compile = ctx.window.AxonCompileMath;
if (typeof compile !== 'function') throw new Error('AxonCompileMath missing');

const c1 = compile('sqrt(CH0^2 + CH1^2) - 1');
const v1 = c1.fn([3, 4], 0.01, []);
if (Math.abs(v1 - 4.0) > 1e-6) throw new Error('bad arithmetic: ' + v1);

const cDiff = compile('diff(CH0)');
const sDiff = new Array(cDiff.stateSize).fill(NaN);
cDiff.fn([1.0], 0.01, sDiff);
const dv = cDiff.fn([1.5], 0.01, sDiff);
if (Math.abs(dv - 50.0) > 1e-5) throw new Error('bad diff: ' + dv);

const cLpf = compile('lpf(CH0, 0.5)');
const sLpf = new Array(cLpf.stateSize).fill(NaN);
cLpf.fn([0.0], 0.01, sLpf);
const lv = cLpf.fn([10.0], 0.01, sLpf);
if (Math.abs(lv - 5.0) > 1e-6) throw new Error('bad lpf: ' + lv);

let threw = false;
try { compile('process.exit(1)'); } catch { threw = true; }
if (!threw) throw new Error('unsafe identifier should throw');
console.log('MATH_OK');
"""
        proc = subprocess.run([node_bin, '-e', script], capture_output=True, text=True, check=True)
        self.assertIn('MATH_OK', proc.stdout)


if __name__ == '__main__':
    unittest.main()
