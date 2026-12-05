import csv
import os
from pathlib import Path
import socket
import struct
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from main import make_server
from telemetry.bridge import Bridge
from telemetry.recorder import CsvRecorder
from telemetry.storage import Storage
from telemetry.stream import FrameSyncError, JUSTFLOAT_TAIL, JustFloatDecoder
from tests.elf_fixture import build_elf
from tests.test_serial import FakeSerial
from tests.test_tcp import UpstreamServer, free_port, recv_exact, wait_for


def pack_justfloat(values):
    return struct.pack(f'<{len(values)}f', *values) + JUSTFLOAT_TAIL


class JustFloatDecoderTests(unittest.TestCase):
    def test_split_and_glued_packets(self):
        decoder = JustFloatDecoder(3)
        f1 = pack_justfloat((1.25, -2.5, 3.75))
        f2 = pack_justfloat((0.0, 10.5, -0.125))
        stream = f1 + f2

        # 1-byte and 3-byte split including split across frame tail
        decoded = []
        for idx in range(0, len(stream), 3):
            decoded.extend(decoder.feed(stream[idx:idx + 3]))
        self.assertEqual(len(decoded), 2)
        self.assertAlmostEqual(decoded[0][0], 1.25, places=6)
        self.assertAlmostEqual(decoded[0][1], -2.5, places=6)
        self.assertAlmostEqual(decoded[0][2], 3.75, places=6)
        self.assertAlmostEqual(decoded[1][0], 0.0, places=6)
        self.assertAlmostEqual(decoded[1][1], 10.5, places=6)
        self.assertAlmostEqual(decoded[1][2], -0.125, places=6)

        # Glued chunk
        decoder2 = JustFloatDecoder(2)
        glued = pack_justfloat((1.0, 2.0)) + pack_justfloat((3.0, 4.0)) + pack_justfloat((5.0, 6.0))
        res = decoder2.feed(glued)
        self.assertEqual(len(res), 3)
        self.assertEqual([tuple(round(v, 3) for v in row) for row in res], [(1.0, 2.0), (3.0, 4.0), (5.0, 6.0)])

    def test_mid_frame_start_and_partial_tail_and_accidental_tail_bytes(self):
        # Mid-frame start: partial tail [00 80 7F] + full frames
        decoder = JustFloatDecoder(2)
        f0 = pack_justfloat((99.0, -99.0))
        f1 = pack_justfloat((11.0, 22.0))
        f2 = pack_justfloat((33.0, 44.0))
        out = decoder.feed(b'\x00\x80\x7f' + f1 + f2)
        self.assertEqual(len(out), 1)
        self.assertAlmostEqual(out[0][0], 33.0, places=6)
        self.assertAlmostEqual(out[0][1], 44.0, places=6)

        # Mid-frame start inside payload of previous frame f0[3:] + f1 + f2
        decoder_mid = JustFloatDecoder(2)
        out_mid = decoder_mid.feed(f0[3:] + f1 + f2)
        self.assertEqual(len(out_mid), 2)
        self.assertAlmostEqual(out_mid[0][0], 11.0, places=6)
        self.assertAlmostEqual(out_mid[1][1], 44.0, places=6)

        # Accidental unaligned 00 00 80 7F inside normal float payload (0.0 + 0.998046875) before real f1
        accidental_payload = struct.pack('<ff', 0.0, struct.unpack('<f', b'\x00\x80\x7f\x3f')[0])
        decoder2 = JustFloatDecoder(2)
        false_start = accidental_payload[2:] + JUSTFLOAT_TAIL + pack_justfloat((7.0, 8.0)) + pack_justfloat((9.0, 10.0))
        out2 = decoder2.feed(false_start)
        self.assertEqual(len(out2), 2)
        self.assertAlmostEqual(out2[0][0], 7.0, places=6)
        self.assertAlmostEqual(out2[1][1], 10.0, places=6)

    def test_wrong_channel_count_and_midstream_corruption_raise(self):
        # Device sends 2 channels (exact divisor case M=2, N=5), decoder expects 5
        decoder_mn = JustFloatDecoder(5)
        stream_2ch = b''.join(pack_justfloat((float(i), float(i + 1))) for i in range(8))
        with self.assertRaises(FrameSyncError):
            decoder_mn.feed(stream_2ch)

        # Device sends 1 channel, decoder expects 3
        decoder_1_3 = JustFloatDecoder(3)
        stream_1ch = b''.join(pack_justfloat((float(i),)) for i in range(8))
        with self.assertRaises(FrameSyncError):
            decoder_1_3.feed(stream_1ch)

        # Device sends 4 channels, decoder expects 2 (M > N)
        decoder_4_2 = JustFloatDecoder(2)
        stream_4ch = b''.join(pack_justfloat((1.0, 2.0, 3.0, 4.0)) for _ in range(4))
        with self.assertRaises(FrameSyncError):
            decoder_4_2.feed(stream_4ch)

        # Midstream frame boundary shift
        decoder_shift = JustFloatDecoder(2)
        good = pack_justfloat((1.0, 2.0))
        shifted = b'\x01' + pack_justfloat((3.0, 4.0))
        self.assertEqual(len(decoder_shift.feed(good)), 1)
        with self.assertRaises(FrameSyncError):
            decoder_shift.feed(shifted)


class CsvRecorderTests(unittest.TestCase):
    def test_bom_header_column_order_and_shared_chunk_timestamp(self):
        with tempfile.TemporaryDirectory() as directory:
            staging_dir = Path(directory) / 'staging'
            csv_path = Path(directory) / 'capture'
            rec = CsvRecorder(flush_interval=0.05, staging_dir=staging_dir)
            started = rec.start(['g_b', 'g_a'])
            self.assertTrue(started['active'])
            self.assertEqual(started['path'], '')

            chunk = pack_justfloat((1.5, -2.5)) + pack_justfloat((3.25, 4.5))
            rec.feed(chunk)
            state = rec.stop('手动停止')
            self.assertFalse(state['active'])
            self.assertTrue(state['pending_save'])
            self.assertEqual(state['frames_written'], 2)
            self.assertEqual(state['end_reason'], '手动停止')
            self.assertEqual(len(list(staging_dir.glob('*.csv'))), 1)

            saved = rec.save_to(csv_path)
            expected_path = (Path(directory) / 'capture.csv').resolve()
            self.assertFalse(saved['pending_save'])
            self.assertEqual(Path(saved['path']), expected_path)
            self.assertTrue(expected_path.exists())
            self.assertEqual(list(staging_dir.glob('*.csv')), [])

            raw = expected_path.read_bytes()
            self.assertTrue(raw.startswith(b'\xef\xbb\xbf'))
            with expected_path.open('r', encoding='utf-8-sig', newline='') as f:
                rows = list(csv.reader(f))
            self.assertEqual(rows[0], ['timestamp_utc', 'elapsed_ms', 'g_b', 'g_a'])
            self.assertEqual(len(rows), 3)
            self.assertEqual(rows[1][0], rows[2][0])
            self.assertEqual(rows[1][1], rows[2][1])
            self.assertEqual(rows[1][2:], ['1.5', '-2.5'])
            self.assertEqual(rows[2][2:], ['3.25', '4.5'])

    def test_subset_columns_decode_full_stream_and_validate_frame(self):
        with tempfile.TemporaryDirectory() as directory:
            rec = CsvRecorder(flush_interval=0.05, staging_dir=Path(directory) / 'staging')
            rec.start(['g_1', 'g_3'], stream_columns=['g_0', 'g_1', 'g_2', 'g_3'])
            rec.feed(pack_justfloat((10.0, 20.0, 30.0, 40.0)))
            rec.feed(pack_justfloat((1.0, 2.0, 3.0, 4.0)))
            rec.stop('手动停止')
            out = Path(directory) / 'subset.csv'
            rec.save_to(out)
            with out.open('r', encoding='utf-8-sig', newline='') as f:
                rows = list(csv.reader(f))
            self.assertEqual(rows[0], ['timestamp_utc', 'elapsed_ms', 'g_1', 'g_3'])
            self.assertEqual(rows[1][2:], ['20', '40'])
            self.assertEqual(rows[2][2:], ['2', '4'])

            # Wrong upstream channel count still triggers frame sync error on 4ch decoder
            rec2 = CsvRecorder(flush_interval=0.05, staging_dir=Path(directory) / 'staging2')
            rec2.start(['g_1'], stream_columns=['g_0', 'g_1', 'g_2', 'g_3'])
            rec2.feed(b''.join(pack_justfloat((1.0, 2.0)) for _ in range(6)))
            self.assertTrue(wait_for(lambda: not rec2.state()['active']))
            st = rec2.state()
            self.assertIn('帧校验失败', st['end_reason'])
            rec2.discard()

    def test_existing_file_rejected_without_overwrite_and_discard(self):
        with tempfile.TemporaryDirectory() as directory:
            csv_path = Path(directory) / 'existing.csv'
            csv_path.write_text('keep-me', encoding='utf-8')
            staging_dir = Path(directory) / 'staging'
            rec = CsvRecorder(staging_dir=staging_dir)
            rec.start(['g_a'])
            rec.feed(pack_justfloat((7.5,)))
            rec.stop('手动停止')

            with self.assertRaises(ValueError):
                rec.save_to(csv_path)
            self.assertEqual(csv_path.read_text(encoding='utf-8'), 'keep-me')
            self.assertTrue(rec.state()['pending_save'])

            new_path = Path(directory) / 'saved_after_retry.csv'
            rec.save_to(new_path)
            self.assertFalse(rec.state()['pending_save'])
            self.assertTrue(new_path.exists())

            rec.start(['g_a'])
            rec.feed(pack_justfloat((9.5,)))
            rec.stop('手动停止')
            self.assertTrue(rec.state()['pending_save'])
            discarded = rec.discard()
            self.assertFalse(discarded['pending_save'])
            self.assertEqual(list(staging_dir.glob('*.csv')), [])

    def test_disk_write_failure_stops_gracefully_and_preserves_flushed_rows(self):
        with tempfile.TemporaryDirectory() as directory:
            rec = CsvRecorder(flush_interval=0.01, staging_dir=Path(directory) / 'staging')
            rec.start(['g_a'])
            rec.feed(pack_justfloat((10.0,)))
            self.assertTrue(wait_for(lambda: rec.state()['frames_written'] == 1))
            time.sleep(0.03)  # Allow periodic flush to hit disk

            session = rec._active
            real_handle = session.handle

            class FailingHandle:
                def writelines(self, lines):
                    raise OSError('No space left on device')

                def flush(self):
                    real_handle.flush()

                def close(self):
                    real_handle.close()

            session.handle = FailingHandle()
            rec.feed(pack_justfloat((20.0,)))
            self.assertTrue(wait_for(lambda: not rec.state()['active']))
            st = rec.state()
            self.assertIn('写盘失败', st['end_reason'])
            self.assertIn('No space left', st['error'])
            self.assertTrue(st['pending_save'])

            out = Path(directory) / 'recovered.csv'
            rec.save_to(out)
            with out.open('r', encoding='utf-8-sig', newline='') as f:
                rows = list(csv.reader(f))
            self.assertEqual(len(rows), 2)
            self.assertEqual(rows[1][2], '10')

    def test_queue_overflow_stops_recording_without_raising(self):
        with tempfile.TemporaryDirectory() as directory:
            rec = CsvRecorder(max_queue_items=2, flush_interval=1.0, staging_dir=Path(directory) / 'staging')
            rec.start(['g_a'])
            session = rec._active
            # Block worker temporarily by monkeypatching decoder.feed to pause once
            gate = threading.Event()
            orig_feed = session.decoder.feed

            def slow_once(chunk):
                gate.wait(2)
                return orig_feed(chunk)

            session.decoder.feed = slow_once
            try:
                for i in range(10):
                    rec.feed(pack_justfloat((float(i),)))
            finally:
                gate.set()
            self.assertTrue(wait_for(lambda: not rec.state()['active']))
            st = rec.state()
            self.assertIn('接收队列', st['end_reason'])
            self.assertEqual(st['error'], '接收队列溢出')


class BridgeRecordingIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.storage = Storage(config_dir=Path(self.temp.name))
        self.bridge = Bridge(self.storage)
        self.bridge.call('demo')
        self.bridge.call('slots', {'paths': ['g_imu.pitch_rad', 'g_imu.roll_rad']})

    def tearDown(self):
        self.bridge.close()
        self.temp.cleanup()

    def test_serial_parallel_vofa_and_unplug_ends_csv(self):
        fake = FakeSerial()
        proxy_port = free_port()
        with patch('telemetry.transports.serial_transport.serial.Serial', return_value=fake):
            conn = self.bridge.call('transport_connect', {
                'kind': 'serial',
                'config': {'port': 'COM7', 'baudrate': 115200, 'data_bits': 8},
                'proxy': {'host': '127.0.0.1', 'port': proxy_port},
            })
            self.assertTrue(conn['transport']['connected'])
            viewer = socket.create_connection(('127.0.0.1', proxy_port), timeout=2)
            viewer.settimeout(2)
            try:
                self.assertTrue(wait_for(lambda: self.bridge.manager.proxy.state()['clients'] == 1))
                started = self.bridge.call('record_start', {
                    'columns': ['g_imu.roll_rad'],
                })
                self.assertTrue(started['recording']['active'])
                self.assertEqual(started['recording']['columns'], ['g_imu.roll_rad'])

                # Send command blocked while recording
                blocked_send = self.bridge.call('send')
                self.assertIn('request_error', blocked_send)
                self.assertIn('暂停下发', blocked_send['request_error'])

                frame = pack_justfloat((0.25, -0.5))
                fake.feed(frame)
                self.assertEqual(recv_exact(viewer, len(frame)), frame)
                self.assertTrue(wait_for(lambda: self.bridge.call('state')['recording']['frames_written'] == 1))

                # Unplug serial -> ends CSV immediately and enters pending_save
                fake.fail_read = True
                self.assertTrue(wait_for(lambda: not self.bridge.call('state')['recording']['active']))
                ended = self.bridge.call('state')['recording']
                self.assertIn('断开', ended['end_reason'])
                self.assertTrue(ended['pending_save'])

                csv_path = Path(self.temp.name) / 'serial_rec.csv'
                saved = self.bridge.call('record_save', {'path': str(csv_path)})
                self.assertFalse(saved['recording']['pending_save'])
                with csv_path.open('r', encoding='utf-8-sig', newline='') as f:
                    rows = list(csv.reader(f))
                self.assertEqual(rows[0], ['timestamp_utc', 'elapsed_ms', 'g_imu.roll_rad'])
                self.assertEqual(rows[1][2:], ['-0.5'])
            finally:
                viewer.close()

    def test_tcp_reboot_ends_old_csv_and_keeps_vofa_proxy_isolated(self):
        server = UpstreamServer()
        proxy_port = free_port()
        upstream_port = server.port
        try:
            self.bridge.call('transport_connect', {
                'kind': 'tcp',
                'config': {'host': '127.0.0.1', 'port': upstream_port},
                'proxy': {'host': '127.0.0.1', 'port': proxy_port},
            })
            self.assertTrue(server.connected.wait(2))
            self.bridge.manager.transport.backoff_delays = (0.04,)
            self.bridge.manager.transport.max_backoff = 0.04

            viewer = socket.create_connection(('127.0.0.1', proxy_port), timeout=2)
            viewer.settimeout(2)
            try:
                self.assertTrue(wait_for(lambda: self.bridge.manager.proxy.state()['clients'] == 1))
                self.bridge.call('record_start', {
                    'columns': ['g_imu.pitch_rad', 'g_imu.roll_rad'],
                })

                pre_frame = pack_justfloat((1.0, 2.0))
                server.send(pre_frame)
                self.assertEqual(recv_exact(viewer, len(pre_frame)), pre_frame)
                self.assertTrue(wait_for(lambda: self.bridge.call('state')['recording']['frames_written'] == 1))
            finally:
                pass
        finally:
            # Simulate reboot: drop old upstream and quickly bring up new upstream BEFORE polling state
            server.stop()

        recovered = UpstreamServer(port=upstream_port)
        try:
            self.assertTrue(recovered.connected.wait(2))
            self.assertTrue(wait_for(lambda: self.bridge.call('state')['transport']['connected']))
            # Rebooted firmware immediately streams different default channels
            post_frame = pack_justfloat((99.0, 88.0, 77.0))
            recovered.send(post_frame)
            self.assertEqual(recv_exact(viewer, len(post_frame)), post_frame)
        finally:
            viewer.close()
            recovered.stop()

        st = self.bridge.call('state')['recording']
        self.assertFalse(st['active'])
        self.assertTrue(st['pending_save'])
        self.assertEqual(st['frames_written'], 1)
        self.assertIn('断开', st['end_reason'])
        csv_path = Path(self.temp.name) / 'tcp_rec.csv'
        self.bridge.call('record_save', {'path': str(csv_path)})
        with csv_path.open('r', encoding='utf-8-sig', newline='') as f:
            rows = list(csv.reader(f))
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[1][2:], ['1', '2'])

    def test_preconditions_lifecycle_stops_and_native_save_dialog(self):
        # Mock transport rejected
        bad_mock = self.bridge.call('record_start', {
            'columns': ['g_imu.pitch_rad', 'g_imu.roll_rad'],
        })
        self.assertIn('request_error', bad_mock)

        # TCP connected lifecycle checks
        server = UpstreamServer()
        try:
            self.bridge.call('transport_connect', {
                'kind': 'tcp',
                'config': {'host': '127.0.0.1', 'port': server.port},
                'proxy': {'host': '127.0.0.1', 'port': free_port()},
            })
            self.assertTrue(server.connected.wait(2))

            # Empty / non-monitored columns rejected
            self.assertIn('request_error', self.bridge.call('record_start', {'columns': []}))
            self.assertIn('request_error', self.bridge.call('record_start', {'columns': ['wrong']}))

            # Immediate start without path or pre-confirm dialog
            started = self.bridge.call('record_start', {'columns': ['g_imu.roll_rad']})
            self.assertTrue(started['recording']['active'])
            self.assertFalse(started['recording']['pending_save'])

            stopped = self.bridge.call('record_stop')
            self.assertFalse(stopped['recording']['active'])
            self.assertTrue(stopped['recording']['pending_save'])

            # Cannot start new recording while pending_save is unresolved
            self.assertIn('request_error', self.bridge.call('record_start', {'columns': ['g_imu.roll_rad']}))

            # Native save dialog cancel auto-discards pending_save and clears staging
            fake_webview = SimpleNamespace(FileDialog=SimpleNamespace(SAVE=20))
            self.bridge.window = SimpleNamespace(create_file_dialog=lambda *_, **__: ())
            with patch.dict('sys.modules', {'webview': fake_webview}):
                cancelled = self.bridge.call('record_save', {})
            self.assertTrue(cancelled['cancelled'])
            self.assertTrue(cancelled['discarded'])
            self.assertFalse(cancelled['recording']['pending_save'])
            self.assertEqual(list((Path(self.temp.name) / 'recordings').glob('*.csv')), [])

            # Can immediately start a fresh recording and save via native dialog
            self.bridge.call('record_start', {'columns': ['g_imu.roll_rad']})
            self.bridge.call('record_stop')
            save_target = Path(self.temp.name) / 'native_rec.csv'
            self.bridge.window = SimpleNamespace(create_file_dialog=lambda *_, **__: [str(save_target)])
            with patch.dict('sys.modules', {'webview': fake_webview}):
                saved = self.bridge.call('record_save', {})
            self.assertFalse(saved['recording']['pending_save'])
            self.assertEqual(Path(saved['recording']['path']), save_target.resolve())

            # Firmware change stops active recording; discard removes staging
            axf = Path(self.temp.name) / 'fw.axf'
            build_elf(axf)
            self.bridge.call('load', {'path': str(axf)})
            if self.bridge.future:
                self.bridge.future.result(timeout=5)
            self.bridge.call('slots', {'paths': ['g_imu.pitch', 'g_imu.roll']})

            self.bridge.call('record_start', {'columns': ['g_imu.pitch']})
            axf.write_bytes(axf.read_bytes() + b'\x00')
            self.bridge.watch_interval = 0.05
            self.bridge.watch_settle = 0.02
            self.assertTrue(wait_for(lambda: self.bridge.call('state')['changed']))
            self.assertTrue(wait_for(lambda: not self.bridge.call('state')['recording']['active']))
            ended = self.bridge.call('state')['recording']
            self.assertIn('固件文件已更新', ended['end_reason'])
            self.assertTrue(ended['pending_save'])

            discarded = self.bridge.call('record_discard')
            self.assertFalse(discarded['recording']['pending_save'])
        finally:
            self.bridge.window = None
            server.stop()

    def test_http_ui_smoke_includes_recording_elements_and_state(self):
        server = make_server(self.bridge)
        port = server.server_port
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        try:
            import json
            import re
            import urllib.request
            with urllib.request.urlopen(f'http://127.0.0.1:{port}/') as resp:
                html = resp.read().decode('utf-8')
            for marker in ('id="record-top-group"', 'id="record-start"', 'id="record-stop"', 'id="record-save"', 'id="record-discard"', 'id="record-save-dialog"', 'id="record-toggle-all"'):
                self.assertIn(marker, html)
            token_match = re.search(r'<meta name="api-token" content="([^"]+)"', html)
            self.assertIsNotNone(token_match)
            token = token_match.group(1)
            with urllib.request.urlopen(f'http://127.0.0.1:{port}/app.js') as resp:
                js = resp.read().decode('utf-8')
            for action_name in ('record_start', 'record_save', 'record_discard', 'toggle-csv'):
                self.assertIn(action_name, js)
            with urllib.request.urlopen(f'http://127.0.0.1:{port}/style.css') as resp:
                css = resp.read().decode('utf-8')
            self.assertIn('rec-blink', css)
            req = urllib.request.Request(
                f'http://127.0.0.1:{port}/api',
                data=json.dumps({'action': 'state', 'data': {}}).encode('utf-8'),
                headers={'Content-Type': 'application/json', 'X-Api-Token': token},
            )
            with urllib.request.urlopen(req) as resp:
                body = json.loads(resp.read().decode('utf-8'))
            self.assertIn('recording', body)
            self.assertFalse(body['recording']['active'])
            self.assertFalse(body['recording']['pending_save'])
        finally:
            server.shutdown()
            server.server_close()

    @unittest.skipUnless(os.environ.get('AXON_LONG_ACCEPTANCE') == '1', 'Set AXON_LONG_ACCEPTANCE=1 for 60s 1kHz test')
    def test_12ch_1khz_60s_sustained_loopback_and_proxy(self):
        slots = [
            'g_imu.pitch_rad', 'g_imu.roll_rad', 'g_imu.yaw_rad',
            'g_imu.accel[0]', 'g_imu.accel[1]', 'g_imu.accel[2]',
            'g_chassis.leg.left_wheel_measured_rad_s', 'g_chassis.leg.right_wheel_measured_rad_s',
            'g_motor.target_rpm', 'g_motor.current_ma', 'g_system.uptime_ms', 'g_system.error_count',
        ]
        self.bridge.call('slots', {'paths': slots})
        server = UpstreamServer()
        proxy_port = free_port()
        csv_path = Path(self.temp.name) / 'sustained_60s.csv'
        total_frames = 60_000
        frame_bytes = 52
        expected_total_bytes = total_frames * frame_bytes
        proxy_received = bytearray()
        proxy_done = threading.Event()
        viewer = None

        try:
            self.bridge.call('transport_connect', {
                'kind': 'tcp',
                'config': {'host': '127.0.0.1', 'port': server.port},
                'proxy': {'host': '127.0.0.1', 'port': proxy_port},
            })
            self.assertTrue(server.connected.wait(2))
            viewer = socket.create_connection(('127.0.0.1', proxy_port), timeout=5)
            viewer.settimeout(5)
            self.assertTrue(wait_for(lambda: self.bridge.manager.proxy.state()['clients'] == 1))

            def drain_viewer():
                while len(proxy_received) < expected_total_bytes:
                    chunk = viewer.recv(65536)
                    if not chunk:
                        break
                    proxy_received.extend(chunk)
                proxy_done.set()

            reader = threading.Thread(target=drain_viewer, daemon=True)
            reader.start()

            self.bridge.call('record_start', {'columns': slots})

            sent_stream = bytearray()
            batch_size = 10  # 10 frames per 10 ms tick -> 1 kHz sustained over 60 s
            start_t = time.perf_counter()
            for b in range(total_frames // batch_size):
                chunk = bytearray()
                base = b * batch_size
                for j in range(batch_size):
                    idx = float(base + j)
                    chunk.extend(pack_justfloat(tuple(idx + k * 0.01 for k in range(12))))
                sent_stream.extend(chunk)
                server.send(bytes(chunk))
                target_t = start_t + (b + 1) * 0.01
                sleep_s = target_t - time.perf_counter()
                if sleep_s > 0:
                    time.sleep(sleep_s)

            self.assertTrue(proxy_done.wait(10))
            self.assertTrue(wait_for(lambda: self.bridge.call('state')['recording']['frames_written'] == total_frames, timeout=10))
            stopped = self.bridge.call('record_stop')['recording']
            self.assertEqual(stopped['frames_written'], total_frames)
            self.assertEqual(stopped['error'], '')
            self.assertEqual(bytes(proxy_received), bytes(sent_stream))
            saved = self.bridge.call('record_save', {'path': str(csv_path)})['recording']
            self.assertFalse(saved['pending_save'])

            with csv_path.open('r', encoding='utf-8-sig', newline='') as handle:
                lines = sum(1 for _ in handle)
            self.assertEqual(lines, total_frames + 1)
        finally:
            if viewer:
                viewer.close()
            server.stop()


if __name__ == '__main__':
    unittest.main()
