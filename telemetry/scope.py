"""Real-time JustFloat oscilloscope ring buffer and binary stream hub."""
from collections import deque
import math
import struct
import threading
import time

from .stream import FrameSyncError, JustFloatDecoder

SCOPE_MAGIC = 0x43535841  # b'AXSC' little-endian
FLAG_SNAPSHOT = 1 << 0
FLAG_DISCONNECTED = 1 << 1

_HEADER_STRUCT = struct.Struct('<IIHBB')


class _Subscriber:
    __slots__ = ('queue', 'event', 'closed')

    def __init__(self, max_packets: int = 64):
        self.queue: deque[bytes] = deque(maxlen=max_packets)
        self.event = threading.Event()
        self.closed = False


class ScopeHub:
    """Decodes incoming JustFloat bytes into a bounded ring buffer and fans out binary packets."""

    def __init__(self, max_samples: int = 60_000, snapshot_limit: int = 12_000):
        self.max_samples = max(1000, int(max_samples))
        self.snapshot_limit = max(500, int(snapshot_limit))
        self._lock = threading.Lock()
        self._channels: tuple[str, ...] = ()
        self._decoder: JustFloatDecoder | None = None
        self._generation = 1
        self._origin_ns = time.monotonic_ns()
        self._ring: deque[tuple[float, tuple[float, ...]]] = deque(maxlen=self.max_samples)
        self._subscribers: set[_Subscriber] = set()
        self._closed = False
        self._connected = False
        self._sync_error = ''
        self._frames_total = 0
        self._rate_window_ns = time.monotonic_ns()
        self._rate_frames = 0
        self._sample_rate_hz = 0.0
        self._demo_stop = threading.Event()
        self._demo_thread: threading.Thread | None = None
        self._demo_running = False

    def configure(self, channels: list[str] | tuple[str, ...], *, clear_on_change: bool = True) -> None:
        ch_tuple = tuple(channels)
        with self._lock:
            if ch_tuple == self._channels:
                return
            self._channels = ch_tuple
            self._decoder = JustFloatDecoder(len(ch_tuple)) if ch_tuple else None
            self._sync_error = ''
            if clear_on_change:
                self._reset_buffer_locked()

    def clear(self) -> None:
        with self._lock:
            self._sync_error = ''
            if self._channels:
                self._decoder = JustFloatDecoder(len(self._channels))
            self._reset_buffer_locked()

    def _reset_buffer_locked(self) -> None:
        self._generation += 1
        self._origin_ns = time.monotonic_ns()
        self._ring.clear()
        self._frames_total = 0
        self._rate_frames = 0
        self._rate_window_ns = self._origin_ns
        self._sample_rate_hz = 0.0
        pkt = self._pack_packet(self._generation, [], len(self._channels), FLAG_SNAPSHOT)
        self._broadcast_locked(pkt)

    def set_connected(self, connected: bool) -> None:
        with self._lock:
            self._connected = bool(connected)
            if not connected:
                self._sample_rate_hz = 0.0
                if self._channels:
                    self._decoder = JustFloatDecoder(len(self._channels))
                pkt = self._pack_packet(self._generation, [], len(self._channels), FLAG_DISCONNECTED)
                self._broadcast_locked(pkt)

    def feed(self, payload: bytes) -> None:
        if not payload:
            return
        now_ns = time.monotonic_ns()
        with self._lock:
            if self._closed or self._decoder is None or not self._channels:
                return
            self._connected = True
            try:
                frames = self._decoder.feed(payload)
            except FrameSyncError as error:
                self._sync_error = str(error)
                self._decoder = JustFloatDecoder(len(self._channels))
                return
            if not frames:
                return
            self._sync_error = ''
            self._ingest_frames_locked(frames, now_ns)

    def push_frames(self, frames: list[tuple[float, ...]], now_ns: int | None = None) -> None:
        if not frames:
            return
        ts = time.monotonic_ns() if now_ns is None else now_ns
        with self._lock:
            if self._closed or not self._channels:
                return
            self._connected = True
            self._ingest_frames_locked(frames, ts)

    def _ingest_frames_locked(self, frames: list[tuple[float, ...]], now_ns: int) -> None:
        count = len(frames)
        t_end_ms = (now_ns - self._origin_ns) / 1_000_000.0
        self._frames_total += count
        self._rate_frames += count
        dt_ns = now_ns - self._rate_window_ns
        if dt_ns >= 500_000_000:
            self._sample_rate_hz = round(self._rate_frames * 1_000_000_000.0 / dt_ns, 1)
            self._rate_frames = 0
            self._rate_window_ns = now_ns

        # Distribute timestamps across batched frames when multiple frames arrive in one USB chunk.
        step_ms = (1000.0 / self._sample_rate_hz) if self._sample_rate_hz > 1.0 else 1.0
        previous_ms = self._ring[-1][0] if self._ring else -1.0
        t_end_ms = max(t_end_ms, previous_ms + 0.000001 * count)
        if count > 1:
            t_start = max(0.0, t_end_ms - step_ms * (count - 1))
            if t_start <= previous_ms:
                step_ms = (t_end_ms - previous_ms) / count
                t_start = previous_ms + step_ms
            rows = [(t_start + i * step_ms, vals) for i, vals in enumerate(frames)]
        else:
            rows = [(t_end_ms, frames[0])]

        for row in rows:
            self._ring.append(row)

        if self._subscribers:
            pkt = self._pack_packet(self._generation, rows, len(self._channels), 0)
            self._broadcast_locked(pkt)

    @staticmethod
    def _pack_packet(generation: int, rows: list[tuple[float, tuple[float, ...]]], cols: int, flags: int) -> bytes:
        n_rows = len(rows)
        if n_rows == 0 or cols == 0:
            return _HEADER_STRUCT.pack(SCOPE_MAGIC, generation, 0, cols, flags)
        row_struct = struct.Struct(f'<d{cols}f')
        buf = bytearray(_HEADER_STRUCT.size + n_rows * row_struct.size)
        _HEADER_STRUCT.pack_into(buf, 0, SCOPE_MAGIC, generation, n_rows, cols, flags)
        offset = _HEADER_STRUCT.size
        for t_ms, vals in rows:
            row_struct.pack_into(buf, offset, t_ms, *vals[:cols])
            offset += row_struct.size
        return bytes(buf)

    def _broadcast_locked(self, packet: bytes) -> None:
        for sub in tuple(self._subscribers):
            if not sub.closed:
                sub.queue.append(packet)
                sub.event.set()

    def subscribe(self) -> tuple[_Subscriber, bytes]:
        sub = _Subscriber()
        with self._lock:
            self._subscribers.add(sub)
            cols = len(self._channels)
            if self._ring and cols:
                # Send the most recent snapshot_limit samples for instant pop-out continuity.
                items = list(self._ring)[-self.snapshot_limit:]
                snap = self._pack_packet(self._generation, items, cols, FLAG_SNAPSHOT)
            else:
                snap = self._pack_packet(self._generation, [], cols, FLAG_SNAPSHOT)
        return sub, snap

    def unsubscribe(self, sub: _Subscriber) -> None:
        sub.closed = True
        sub.event.set()
        with self._lock:
            self._subscribers.discard(sub)

    def poll_subscriber(self, sub: _Subscriber, timeout: float = 0.5) -> list[bytes] | None:
        if self._closed or sub.closed:
            return None
        sub.event.wait(timeout=timeout)
        if self._closed or sub.closed:
            return None
        with self._lock:
            sub.event.clear()
            if not sub.queue:
                return [self._pack_packet(self._generation, [], len(self._channels), 0)]
            packets = list(sub.queue)
            sub.queue.clear()
            return packets

    def start_demo(self, hz: float = 100.0) -> None:
        with self._lock:
            if self._demo_running:
                return
            self._demo_stop.clear()
            self._demo_running = True
            self._sample_rate_hz = hz
            t = threading.Thread(target=self._demo_loop, args=(hz,), daemon=True)
            self._demo_thread = t
            t.start()

    def stop_demo(self) -> None:
        with self._lock:
            if not self._demo_running:
                return
            self._demo_stop.set()
            self._demo_running = False
            thread = self._demo_thread
            self._demo_thread = None
        if thread and thread is not threading.current_thread():
            thread.join(timeout=1.0)

    def _demo_loop(self, hz: float) -> None:
        dt = 1.0 / max(10.0, hz)
        phase = 0.0
        batch_size = max(1, int(round(hz / 50.0)))
        while not self._demo_stop.is_set() and not self._closed:
            t0 = time.monotonic()
            with self._lock:
                cols = len(self._channels)
            if cols > 0:
                batch = []
                for _ in range(batch_size):
                    phase += dt
                    vals = []
                    for ch in range(cols):
                        if ch == 0:
                            vals.append(24.0 + 14.0 * math.sin(phase * 3.1) + 2.5 * math.sin(phase * 11.4))
                        elif ch == 1:
                            vals.append(23.5 + 13.5 * math.sin(phase * 3.1 - 0.55) + 1.8 * math.cos(phase * 9.7))
                        elif ch == 2:
                            vals.append(48.0 + 6.5 * math.sin(phase * 1.45) + 1.2 * math.cos(phase * 5.2))
                        elif ch == 3:
                            vals.append(1.0 if math.sin(phase * 1.9) > -0.25 else 0.0)
                        else:
                            vals.append(10.0 * math.sin(phase * (1.2 + 0.7 * ch) + ch))
                    batch.append(tuple(vals))
                self.push_frames(batch)
            sleep_for = batch_size * dt - (time.monotonic() - t0)
            if sleep_for > 0:
                self._demo_stop.wait(sleep_for)

    def state(self) -> dict:
        with self._lock:
            return {
                'channels': list(self._channels),
                'generation': self._generation,
                'buffered': len(self._ring),
                'capacity': self.max_samples,
                'frames_total': self._frames_total,
                'sample_rate_hz': self._sample_rate_hz,
                'connected': self._connected,
                'sync_error': self._sync_error,
                'demo_running': self._demo_running,
            }

    def close(self) -> None:
        self.stop_demo()
        with self._lock:
            self._closed = True
            for sub in tuple(self._subscribers):
                sub.closed = True
                sub.event.set()
            self._subscribers.clear()
