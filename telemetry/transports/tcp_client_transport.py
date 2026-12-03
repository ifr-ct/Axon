"""Single upstream TCP client for the vehicle telemetry link."""
from dataclasses import dataclass
import socket
import threading

from .base import BaseTransport


@dataclass
class TCPClientConfig:
    host: str = ''
    port: int = 9000

    @classmethod
    def from_dict(cls, value=None):
        if value is None:
            value = {}
        if isinstance(value, cls):
            value = value.to_dict()
        if not isinstance(value, dict):
            raise ValueError('TCP settings must be an object.')
        return cls(host=value.get('host', cls.host), port=value.get('port', cls.port)).validated(allow_empty_host=True)

    def validated(self, allow_empty_host=False):
        if not isinstance(self.host, str) or len(self.host) > 253:
            raise ValueError('Vehicle host must be a string of at most 253 characters.')
        if not allow_empty_host and not self.host.strip():
            raise ValueError('Vehicle host is required.')
        if type(self.port) is not int or not 1 <= self.port <= 65535:
            raise ValueError('Vehicle port must be an integer between 1 and 65535.')
        return type(self)(host=self.host.strip(), port=self.port)

    def to_dict(self):
        return dict(host=self.host, port=self.port)


def _configure_socket(sock: socket.socket):
    sock.settimeout(0.5)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
    except (AttributeError, OSError):
        return
    keepalive_ok = True
    for opt_name, value in (('TCP_KEEPIDLE', 5), ('TCP_KEEPINTVL', 1), ('TCP_KEEPCNT', 3)):
        opt = getattr(socket, opt_name, None)
        if opt is None:
            keepalive_ok = False
            continue
        try:
            sock.setsockopt(socket.IPPROTO_TCP, opt, value)
        except OSError:
            keepalive_ok = False
    if not keepalive_ok and hasattr(socket, 'SIO_KEEPALIVE_VALS'):
        try:
            sock.ioctl(socket.SIO_KEEPALIVE_VALS, (1, 5000, 1000))
        except OSError:
            pass


class TCPClientTransport(BaseTransport):
    def __init__(self, connect_timeout=3.0, backoff_delays=(1.0, 2.0, 4.0), max_backoff=5.0):
        super().__init__()
        self.lock = threading.RLock()
        self.sock = None
        self.config = None
        self.thread = None
        self.stop_event = threading.Event()
        self._generation = 0
        self.connect_timeout = connect_timeout
        self.backoff_delays = tuple(backoff_delays)
        self.max_backoff = max_backoff

    def connect(self, config):
        try:
            config = TCPClientConfig.from_dict(config).validated()
        except ValueError as error:
            self.error = str(error)
            self.reconnecting = False
            return False
        self.disconnect()
        with self.lock:
            self._generation += 1
            generation = self._generation
            self.config = config
            self.error = ''
            self.stop_event.clear()
            sock = None
            try:
                sock = socket.create_connection((config.host, config.port), timeout=self.connect_timeout)
                _configure_socket(sock)
            except OSError as error:
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass
                self.sock = None
                self.connected = False
                self.reconnecting = True
                self.error = f'Cannot connect to {config.host}:{config.port}: {error}'
                self.thread = threading.Thread(
                    target=self._run_loop, args=(generation, config, None), daemon=True
                )
                self.thread.start()
                return False
            self.sock = sock
            self.connected = True
            self.reconnecting = False
            self.thread = threading.Thread(
                target=self._run_loop, args=(generation, config, sock), daemon=True
            )
            self.thread.start()
        return True

    def _run_loop(self, generation, config, initial_sock):
        sock = initial_sock
        backoff_idx = 0
        while not self.stop_event.is_set():
            with self.lock:
                if self._generation != generation or self.stop_event.is_set():
                    break
            if sock is not None:
                self._read_until_disconnect(sock, generation)
                sock = None
                backoff_idx = 0
                if self.stop_event.is_set():
                    break
                with self.lock:
                    if self._generation != generation:
                        break
            delay = self.backoff_delays[backoff_idx] if backoff_idx < len(self.backoff_delays) else self.max_backoff
            backoff_idx += 1
            if self.stop_event.wait(delay):
                break
            with self.lock:
                if self.stop_event.is_set() or self._generation != generation:
                    break
            new_sock = None
            try:
                new_sock = socket.create_connection((config.host, config.port), timeout=self.connect_timeout)
                _configure_socket(new_sock)
            except OSError as error:
                if new_sock is not None:
                    try:
                        new_sock.close()
                    except OSError:
                        pass
                with self.lock:
                    if not self.stop_event.is_set() and self._generation == generation:
                        self.connected = False
                        self.reconnecting = True
                        self.error = f'Cannot connect to {config.host}:{config.port}: {error}'
                continue
            with self.lock:
                if self.stop_event.is_set() or self._generation != generation:
                    try:
                        new_sock.close()
                    except OSError:
                        pass
                    break
                self.sock = new_sock
                self.connected = True
                self.reconnecting = False
                self.error = ''
            sock = new_sock
            backoff_idx = 0

    def _read_until_disconnect(self, sock, generation):
        while not self.stop_event.is_set():
            try:
                data = sock.recv(4096)
            except socket.timeout:
                continue
            except OSError as error:
                self._fail(f'TCP receive failed: {error}', sock, generation)
                break
            if not data:
                self._fail('TCP connection closed by remote.', sock, generation)
                break
            callback = self.callback
            if callback:
                try:
                    callback(data)
                except Exception:
                    pass

    def _fail(self, message, sock, generation):
        disconnect_cb = None
        with self.lock:
            if self.stop_event.is_set() or self._generation != generation or sock is not self.sock:
                return
            self.sock = None
            self.connected = False
            self.reconnecting = True
            self.error = message
            disconnect_cb = self.disconnect_callback
        if sock:
            try:
                sock.close()
            except OSError:
                pass
        if disconnect_cb:
            try:
                disconnect_cb(message)
            except Exception:
                pass

    def disconnect(self):
        self.stop_event.set()
        with self.lock:
            self._generation += 1
            sock, self.sock = self.sock, None
            self.connected = False
            self.reconnecting = False
            self.error = ''
            thread = self.thread
            self.thread = None
        if sock:
            try:
                sock.close()
            except OSError:
                pass
        if thread and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=1)

    def send(self, payload: bytes) -> bool:
        disconnect_cb = None
        disconnect_msg = ''
        with self.lock:
            if not self.connected or not self.sock:
                self.error = 'TCP connection is not connected.'
                return False
            try:
                self.sock.sendall(payload)
            except OSError as error:
                sock, self.sock = self.sock, None
                self.connected = False
                self.reconnecting = True
                disconnect_msg = f'TCP send failed: {error}'
                self.error = disconnect_msg
                disconnect_cb = self.disconnect_callback
                try:
                    sock.close()
                except OSError:
                    pass
            else:
                self.error = ''
                return True
        if disconnect_cb:
            try:
                disconnect_cb(disconnect_msg)
            except Exception:
                pass
        return False

    def get_status(self):
        if self.connected and self.config:
            return f'TCP {self.config.host}:{self.config.port} · Connected'
        if self.reconnecting and self.config:
            return f'TCP {self.config.host}:{self.config.port} · 正在重连'
        if self.config:
            return f'TCP {self.config.host}:{self.config.port} · {"Error" if self.error else "Disconnected"}'
        return 'TCP disconnected'
