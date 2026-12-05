from pathlib import Path
import socket
import socketserver
import tempfile
import threading
import time
import unittest
from unittest.mock import MagicMock, patch

from telemetry.bridge import Bridge
from telemetry.storage import Storage
from telemetry.transports import (LocalProxyServer, ProxyConfig, TCPClientConfig,
                                  TCPClientTransport)
from telemetry.transports import tcp_client_transport
from tests.elf_fixture import build_elf


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def wait_for(predicate, timeout=2):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return False


def recv_exact(sock, size):
    data = b''
    while len(data) < size:
        chunk = sock.recv(size - len(data))
        if not chunk:
            break
        data += chunk
    return data


class _UpstreamHandler(socketserver.BaseRequestHandler):
    def handle(self):
        server = self.server
        server.client = self.request
        server.connected.set()
        try:
            while not server.stopping.is_set():
                data = self.request.recv(4096)
                if not data:
                    break
                server.received.extend(data)
        except OSError:
            pass
        finally:
            server.disconnected.set()


class UpstreamServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True
    block_on_close = False

    def __init__(self, port=0):
        super().__init__(('127.0.0.1', port), _UpstreamHandler)
        self.connected = threading.Event()
        self.disconnected = threading.Event()
        self.stopping = threading.Event()
        self.received = bytearray()
        self.client = None
        self.thread = threading.Thread(target=self.serve_forever, kwargs=dict(poll_interval=0.1), daemon=True)
        self.thread.start()

    @property
    def port(self):
        return self.server_address[1]

    def send(self, payload):
        self.client.sendall(payload)

    def stop(self):
        self.stopping.set()
        if self.client:
            try:
                self.client.close()
            except OSError:
                pass
        try:
            self.shutdown()
        except Exception:
            pass
        self.server_close()


class TCPClientTransportTests(unittest.TestCase):
    def setUp(self):
        self.server = UpstreamServer()

    def tearDown(self):
        self.server.stop()

    def test_connect_send_and_receive(self):
        transport = TCPClientTransport()
        received = []
        transport.on_receive(received.append)
        self.assertTrue(transport.connect(TCPClientConfig('127.0.0.1', self.server.port)))
        self.assertTrue(self.server.connected.wait(2))
        self.assertTrue(transport.send(b'\x01\x02\x03'))
        self.assertTrue(wait_for(lambda: bytes(self.server.received) == b'\x01\x02\x03'))
        self.server.send(b'\xA5\x5A')
        self.assertTrue(wait_for(lambda: b''.join(received) == b'\xA5\x5A'))
        transport.disconnect()
        self.assertFalse(transport.connected)
        self.assertTrue(self.server.disconnected.wait(2))

    def test_connect_failure_is_reported(self):
        port = free_port()
        transport = TCPClientTransport()
        try:
            self.assertFalse(transport.connect(TCPClientConfig('127.0.0.1', port)))
            self.assertFalse(transport.connected)
            self.assertTrue(transport.reconnecting)
            self.assertIn('Cannot connect', transport.error)
            self.assertIn('正在重连', transport.get_status())
        finally:
            transport.disconnect()

    def test_empty_host_is_rejected(self):
        transport = TCPClientTransport()
        self.assertFalse(transport.connect(TCPClientConfig()))
        self.assertFalse(transport.connected)
        self.assertFalse(transport.reconnecting)
        self.assertIn('required', transport.error)

    def test_keepalive_and_backoff_sequence_and_cancel_closes_late_socket(self):
        transport = TCPClientTransport(connect_timeout=0.5, backoff_delays=(1.0, 2.0, 4.0), max_backoff=5.0)
        delays = []
        late_sock = socket.socket()
        in_connect = threading.Event()
        release_connect = threading.Event()

        def fake_wait(delay):
            delays.append(delay)
            return len(delays) >= 5

        def fake_create_connection(addr, timeout=None):
            self.assertEqual(timeout, 0.5)
            in_connect.set()
            release_connect.wait(2)
            return late_sock

        with patch.object(transport.stop_event, 'wait', side_effect=fake_wait):
            with patch('telemetry.transports.tcp_client_transport.socket.create_connection',
                       side_effect=OSError('refused')):
                self.assertFalse(transport.connect(TCPClientConfig('127.0.0.1', free_port())))
                self.assertTrue(wait_for(lambda: len(delays) >= 5))
        transport.disconnect()
        self.assertEqual(delays[:5], [1.0, 2.0, 4.0, 5.0, 5.0])

        # Verify late socket returned after disconnect() is immediately closed
        transport2 = TCPClientTransport(connect_timeout=0.5, backoff_delays=(0.01,), max_backoff=0.01)
        calls = [0]

        def connect_then_hang(addr, timeout=None):
            calls[0] += 1
            if calls[0] == 1:
                raise OSError('initial refused')
            return fake_create_connection(addr, timeout)

        with patch('telemetry.transports.tcp_client_transport.socket.create_connection',
                   side_effect=connect_then_hang):
            self.assertFalse(transport2.connect(TCPClientConfig('127.0.0.1', free_port())))
            self.assertTrue(in_connect.wait(2))
            transport2.disconnect()
            release_connect.set()
            self.assertTrue(wait_for(lambda: late_sock.fileno() == -1))

        # Verify keepalive tolerates unavailable/failing individual options
        fake_sock = MagicMock()
        fake_sock.setsockopt.side_effect = [None, OSError('unsupported'), None, None]
        tcp_client_transport._configure_socket(fake_sock)
        fake_sock.settimeout.assert_called_once_with(0.5)
        self.assertGreaterEqual(fake_sock.setsockopt.call_count, 4)


class ProxyServerTests(unittest.TestCase):
    def test_broadcasts_to_connected_viewers(self):
        proxy = LocalProxyServer(ProxyConfig('127.0.0.1', free_port()))
        self.assertTrue(proxy.start())
        first = socket.create_connection(('127.0.0.1', proxy.config.port), timeout=2)
        first.settimeout(2)
        try:
            self.assertTrue(wait_for(lambda: proxy.state()['clients'] == 1))
            proxy.broadcast(b'abc')
            self.assertEqual(recv_exact(first, 3), b'abc')

            second = socket.create_connection(('127.0.0.1', proxy.config.port), timeout=2)
            second.settimeout(2)
            try:
                self.assertTrue(wait_for(lambda: proxy.state()['clients'] == 2))
                proxy.broadcast(b'def')
                self.assertEqual(recv_exact(first, 3), b'def')
                self.assertEqual(recv_exact(second, 3), b'def')
            finally:
                second.close()
        finally:
            first.close()
            proxy.stop()
        self.assertFalse(proxy.state()['running'])

    def test_stop_is_idempotent(self):
        proxy = LocalProxyServer(ProxyConfig('127.0.0.1', free_port()))
        self.assertTrue(proxy.start())
        proxy.stop()
        proxy.stop()
        self.assertFalse(proxy.state()['running'])


class BridgeTCPTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.storage = Storage(config_dir=Path(self.temp.name))
        self.bridge = Bridge(self.storage)
        self.bridge.call('demo')
        self.server = UpstreamServer()

    def tearDown(self):
        self.bridge.close()
        self.server.stop()
        self.temp.cleanup()

    def connect(self, proxy_port):
        return self.bridge.call('transport_connect', {
            'kind':'tcp',
            'config':{'host':'127.0.0.1', 'port':self.server.port},
            'proxy':{'host':'127.0.0.1', 'port':proxy_port},
        })

    def test_send_and_forward_telemetry_to_viewer(self):
        proxy_port = free_port()
        result = self.connect(proxy_port)
        self.assertNotIn('request_error', result)
        self.assertEqual(result['transport']['kind'], 'tcp')
        self.assertTrue(result['transport']['connected'])
        self.assertTrue(result['transport']['proxy']['running'])
        self.assertEqual(result['transport']['proxy']['port'], proxy_port)
        self.assertTrue(self.server.connected.wait(2))

        viewer = socket.create_connection(('127.0.0.1', proxy_port), timeout=2)
        viewer.settimeout(2)
        try:
            self.assertTrue(wait_for(lambda: self.bridge.manager.proxy.state()['clients'] == 1))
            self.server.send(b'\x10\x20')
            self.assertEqual(recv_exact(viewer, 2), b'\x10\x20')

            self.server.received.clear()
            sent = self.bridge.call('send')
            self.assertNotIn('request_error', sent)
            self.assertEqual(len(sent['logs']), 1)
            frame = bytes.fromhex(sent['frame']['hex'])
            self.assertTrue(wait_for(lambda: bytes(self.server.received) == frame))
        finally:
            viewer.close()

        self.bridge.flush()
        document = self.storage.read()
        self.assertEqual(document['transport']['tcp']['host'], '127.0.0.1')
        self.assertEqual(document['transport']['tcp']['port'], self.server.port)
        self.assertEqual(document['transport']['proxy']['port'], proxy_port)
        self.bridge.close()

        restored = Bridge(self.storage)
        try:
            state = restored.call('state')
            self.assertEqual(state['transport']['kind'], 'mock')
            self.assertEqual(state['transport']['tcp']['host'], '127.0.0.1')
            self.assertEqual(state['transport']['proxy']['port'], proxy_port)
            self.assertFalse(state['transport']['proxy']['running'])
        finally:
            restored.close()

    def test_connect_failure_starts_proxy_and_recovers_when_module_boots(self):
        port = free_port()
        proxy_port = free_port()
        result = self.bridge.call('transport_connect', {
            'kind': 'tcp', 'config': {'host': '127.0.0.1', 'port': port},
            'proxy': {'host': '127.0.0.1', 'port': proxy_port},
        })
        self.assertNotIn('request_error', result)
        self.assertEqual(result['transport']['kind'], 'tcp')
        self.assertFalse(result['transport']['connected'])
        self.assertTrue(result['transport']['reconnecting'])
        self.assertIn('Cannot connect', result['transport']['error'])
        self.assertTrue(result['transport']['proxy']['running'])
        self.assertIn('request_error', self.bridge.call('send'))

        # Speed up retry for test and boot module on same port
        self.bridge.manager.transport.backoff_delays = (0.05,)
        self.bridge.manager.transport.max_backoff = 0.05
        booted = UpstreamServer(port=port)
        try:
            self.assertTrue(booted.connected.wait(2))
            self.assertTrue(wait_for(lambda: self.bridge.call('state')['transport']['connected']))
            state = self.bridge.call('state')['transport']
            self.assertFalse(state['reconnecting'])
            self.assertEqual(state['error'], '')
            self.assertEqual(bytes(booted.received), b'')
        finally:
            self.bridge.call('transport_disconnect')
            booted.stop()

    def test_reconnect_keeps_vofa_viewer_and_never_resends_config_frame(self):
        proxy_port = free_port()
        upstream_port = self.server.port
        result = self.connect(proxy_port)
        self.assertTrue(result['transport']['connected'])
        self.assertTrue(self.server.connected.wait(2))
        self.bridge.manager.transport.backoff_delays = (0.05, 0.05)
        self.bridge.manager.transport.max_backoff = 0.05

        viewer = socket.create_connection(('127.0.0.1', proxy_port), timeout=2)
        viewer.settimeout(2)
        try:
            self.assertTrue(wait_for(lambda: self.bridge.manager.proxy.state()['clients'] == 1))
            self.server.send(b'\x11\x22')
            self.assertEqual(recv_exact(viewer, 2), b'\x11\x22')

            # Simulate Wi-Fi module power loss during flashing
            self.server.stop()
            self.assertTrue(wait_for(lambda: self.bridge.call('state')['transport']['reconnecting']))
            mid = self.bridge.call('state')['transport']
            self.assertFalse(mid['connected'])
            self.assertTrue(mid['proxy']['running'])
            self.assertEqual(mid['proxy']['clients'], 1)
            self.assertIn('request_error', self.bridge.call('send'))

            # Module comes back online on original host:port
            recovered = UpstreamServer(port=upstream_port)
            try:
                self.assertTrue(recovered.connected.wait(2))
                self.assertTrue(wait_for(lambda: self.bridge.call('state')['transport']['connected']))
                after = self.bridge.call('state')['transport']
                self.assertFalse(after['reconnecting'])
                self.assertEqual(after['error'], '')
                self.assertTrue(after['proxy']['running'])
                self.assertEqual(after['proxy']['clients'], 1)

                # Same VOFA+ viewer socket receives live data after recovery
                recovered.send(b'\x33\x44')
                self.assertEqual(recv_exact(viewer, 2), b'\x33\x44')
                # Verify no config frame was auto-resent to upstream
                time.sleep(0.05)
                self.assertEqual(bytes(recovered.received), b'')

                # Even after reconnect, sending is blocked while .axf change is unconfirmed or parsing
                self.bridge.changed = True
                blocked = self.bridge.call('send')
                self.assertIn('request_error', blocked)
                self.assertIn('Firmware file changed', blocked['request_error'])
                time.sleep(0.05)
                self.assertEqual(bytes(recovered.received), b'')
                self.bridge.changed = False

                self.bridge.future = object()
                try:
                    blocked_loading = self.bridge.call('send')
                    self.assertIn('request_error', blocked_loading)
                    self.assertIn('Wait for the current firmware parse', blocked_loading['request_error'])
                finally:
                    self.bridge.future = None
            finally:
                self.bridge.call('transport_disconnect')
                recovered.stop()
        finally:
            viewer.close()

    def test_manual_disconnect_or_workspace_switch_cancels_reconnect(self):
        upstream_port = self.server.port
        proxy_port = free_port()
        self.assertTrue(self.connect(proxy_port)['transport']['connected'])
        self.bridge.manager.transport.backoff_delays = (0.05,)
        self.bridge.manager.transport.max_backoff = 0.05
        self.server.stop()
        self.assertTrue(wait_for(lambda: self.bridge.call('state')['transport']['reconnecting']))

        # Manual disconnect cancels retry and stops proxy
        disc = self.bridge.call('transport_disconnect')['transport']
        self.assertFalse(disc['connected'])
        self.assertFalse(disc['reconnecting'])
        self.assertFalse(disc['proxy']['running'])

        late_server = UpstreamServer(port=upstream_port)
        try:
            self.assertFalse(late_server.connected.wait(0.2))
        finally:
            late_server.stop()

        # Re-enter reconnecting and cancel via workspace switch
        port2 = free_port()
        self.bridge.call('transport_connect', {
            'kind': 'tcp', 'config': {'host': '127.0.0.1', 'port': port2},
            'proxy': {'host': '127.0.0.1', 'port': free_port()},
        })
        self.assertTrue(self.bridge.call('state')['transport']['reconnecting'])
        target = Path(self.temp.name) / 'cancel_switch.axon'
        switched = self.bridge.call('workspace_new', {'path': str(target), 'name': 'CancelSwitch'})['transport']
        self.assertEqual(switched['kind'], 'mock')
        self.assertFalse(switched['reconnecting'])
        self.assertFalse(switched['proxy']['running'])
        late_server2 = UpstreamServer(port=port2)
        try:
            self.assertFalse(late_server2.connected.wait(0.2))
        finally:
            late_server2.stop()

    def test_reconnecting_error_updates_to_latest_retry_error(self):
        with patch('telemetry.transports.tcp_client_transport.socket.create_connection',
                   side_effect=[OSError('first failure'), OSError('second retry failure')]):
            result = self.bridge.call('transport_connect', {
                'kind': 'tcp', 'config': {'host': '127.0.0.1', 'port': free_port()},
                'proxy': {'host': '127.0.0.1', 'port': free_port()},
            })
            self.assertIn('first failure', result['transport']['error'])
            self.bridge.manager.transport.backoff_delays = (0.02,)
            self.bridge.manager.transport.max_backoff = 0.02
            self.assertTrue(wait_for(lambda: 'second retry failure' in self.bridge.call('state')['transport']['error']))
        self.bridge.call('transport_disconnect')

        app_js = Path('web/app.js').read_text(encoding='utf-8')
        self.assertIn('!!state.loading || !!state.changed || !!state.stale_firmware', app_js)
        self.assertIn('本地代理失败', app_js)

    def test_failed_reload_keeps_symbols_for_view_but_blocks_send_until_reparsed(self):
        axf = Path(self.temp.name) / 'fixture.axf'
        build_elf(axf)
        valid_bytes = axf.read_bytes()
        self.bridge.watch_interval = 0.05
        self.bridge.watch_settle = 0.02
        self.bridge.call('load', {'path': str(axf)})
        self.assertTrue(wait_for(lambda: not self.bridge.call('state')['loading']))
        loaded = self.bridge.call('state')
        self.assertFalse(loaded['stale_firmware'])
        self.bridge.call('slots', {'paths': ['g_imu.pitch']})

        self.assertTrue(self.connect(free_port())['transport']['connected'])
        self.server.received.clear()

        # Corrupt .axf after flashing, confirm reload, and verify parse failure blocks send
        axf.write_bytes(b'corrupted elf')
        self.assertTrue(wait_for(lambda: self.bridge.call('state')['changed']))
        self.bridge.call('reload', {'confirmed': True})
        self.assertTrue(wait_for(lambda: not self.bridge.call('state')['loading']))
        failed = self.bridge.call('state')
        self.assertFalse(failed['changed'])
        self.assertTrue(failed['stale_firmware'])
        self.assertIsNotNone(failed['firmware'])

        blocked = self.bridge.call('send')
        self.assertIn('request_error', blocked)
        self.assertIn('Last firmware parse failed', blocked['request_error'])
        time.sleep(0.05)
        self.assertEqual(bytes(self.server.received), b'')

        # Restore valid .axf and re-parse -> stale_firmware clears and send succeeds
        axf.write_bytes(valid_bytes + b'\x00')
        self.assertTrue(wait_for(lambda: self.bridge.call('state')['changed']))
        self.bridge.call('reload', {'confirmed': True})
        self.assertTrue(wait_for(lambda: not self.bridge.call('state')['loading']))
        recovered = self.bridge.call('state')
        self.assertFalse(recovered['stale_firmware'])
        sent = self.bridge.call('send')
        self.assertNotIn('request_error', sent)
        frame = bytes.fromhex(sent['frame']['hex'])
        self.assertTrue(wait_for(lambda: bytes(self.server.received) == frame))

        # Mistyping a nonexistent .axf path via load must NOT mark current valid firmware stale
        self.server.received.clear()
        missing_res = self.bridge.call('load', {'path': str(Path(self.temp.name) / 'does_not_exist.axf')})
        self.assertFalse(missing_res['stale_firmware'])
        self.assertTrue(missing_res['error'])
        sent_after_typo = self.bridge.call('send')
        self.assertNotIn('request_error', sent_after_typo)
        self.assertTrue(wait_for(lambda: bytes(self.server.received) == frame))

    def test_proxy_start_and_stop_actions(self):
        port = free_port()
        result = self.bridge.call('proxy_start', {'config':{'host':'127.0.0.1', 'port':port}})
        self.assertNotIn('request_error', result)
        self.assertTrue(result['transport']['proxy']['running'])
        self.assertEqual(result['transport']['proxy']['port'], port)
        result = self.bridge.call('proxy_stop')
        self.assertFalse(result['transport']['proxy']['running'])
        self.bridge.flush()
        self.assertEqual(self.storage.read()['transport']['proxy']['port'], port)

    def test_workspace_switch_stops_tcp_and_proxy(self):
        result = self.connect(free_port())
        self.assertTrue(result['transport']['connected'])
        target = Path(self.temp.name) / 'next.axon'
        result = self.bridge.call('workspace_new', {'path':str(target), 'name':'Next'})
        self.assertNotIn('request_error', result)
        self.assertEqual(self.bridge.manager.kind, 'mock')
        self.assertIsNone(self.bridge.manager.proxy)
        self.assertEqual(result['transport']['kind'], 'mock')
        self.assertFalse(result['transport']['proxy']['running'])


if __name__ == '__main__':
    unittest.main()
