"""Backend fault blackbox recorder with pre/post-trigger ring buffer (P2)."""

from __future__ import annotations

from collections import deque
from datetime import datetime
import math
import os
from pathlib import Path
import re
import tempfile
import threading
import time

from .stream import JustFloatDecoder


class BlackboxRecorder:
    """Observes raw JustFloat RX bytes and dumps pre/post-trigger CSV on edge fault."""

    def __init__(self, default_dir: Path, max_samples: int = 20000):
        self._lock = threading.Lock()
        self._default_dir = Path(default_dir)
        self._output_dir: str = ''
        self._max_samples = max(500, int(max_samples))
        self._channels: list[str] = []
        self._decoder: JustFloatDecoder | None = None
        self._ring: deque[tuple[float, tuple[float, ...]]] = deque(maxlen=self._max_samples)
        self._t0: float | None = None

        # Trigger configuration
        self._enabled = False
        self._channel = ''
        self._edge = 'rising'  # 'rising' | 'falling' | 'both'
        self._level = 0.0
        self._hysteresis = 0.0
        self._pre_sec = 5.0
        self._post_sec = 5.0
        self._auto_rearm = True

        # Runtime state
        self._state = 'idle'  # 'idle' | 'armed' | 'capturing' | 'saved'
        self._last_val = math.nan
        self._rise_ready = False
        self._fall_ready = False
        self._trig_ms = 0.0
        self._capture_end_ms = 0.0
        self._capture_rows: list[tuple[float, tuple[float, ...]]] = []
        self._triggered_count = 0
        self._last_file = ''
        self._last_error = ''

    def configure_channels(self, channels: list[str]) -> None:
        cleaned = [str(c) for c in channels]
        with self._lock:
            if cleaned == self._channels:
                return
            self._channels = cleaned
            self._decoder = JustFloatDecoder(len(cleaned)) if cleaned else None
            self._ring.clear()
            self._capture_rows.clear()
            self._t0 = None
            self._reset_edge_state_locked()
            if self._enabled:
                self._state = 'armed'

    def set_output_dir(self, directory: str) -> None:
        with self._lock:
            self._output_dir = str(directory or '').strip()

    def configure(
        self,
        *,
        enabled: bool | None = None,
        channel: str | None = None,
        edge: str | None = None,
        level: float | None = None,
        hysteresis: float | None = None,
        pre_sec: float | None = None,
        post_sec: float | None = None,
        auto_rearm: bool | None = None,
        output_dir: str | None = None,
    ) -> dict:
        with self._lock:
            if channel is not None:
                self._channel = str(channel).strip()
            if edge is not None:
                if edge not in ('rising', 'falling', 'both'):
                    raise ValueError('Blackbox edge must be rising, falling, or both.')
                self._edge = edge
            if level is not None:
                v = float(level)
                if not math.isfinite(v):
                    raise ValueError('Blackbox trigger level must be finite.')
                self._level = v
            if hysteresis is not None:
                h = float(hysteresis)
                if not math.isfinite(h) or h < 0:
                    raise ValueError('Blackbox hysteresis must be >= 0.')
                self._hysteresis = h
            if pre_sec is not None:
                self._pre_sec = max(0.1, min(60.0, float(pre_sec)))
            if post_sec is not None:
                self._post_sec = max(0.1, min(60.0, float(post_sec)))
            if auto_rearm is not None:
                self._auto_rearm = bool(auto_rearm)
            if output_dir is not None:
                self._output_dir = str(output_dir).strip()
            if enabled is not None:
                self._enabled = bool(enabled)
                self._capture_rows.clear()
                self._reset_edge_state_locked()
                self._state = 'armed' if self._enabled else 'idle'
                self._last_error = ''
            return self._state_locked()

    def arm(self) -> dict:
        return self.configure(enabled=True)

    def stop(self) -> dict:
        return self.configure(enabled=False)

    def _reset_edge_state_locked(self) -> None:
        self._last_val = math.nan
        self._rise_ready = False
        self._fall_ready = False

    def _resolve_channel_index_locked(self) -> int:
        if not self._channels:
            return -1
        if self._channel and self._channel in self._channels:
            return self._channels.index(self._channel)
        return 0

    def _check_edge_locked(self, val: float) -> bool:
        if not math.isfinite(val):
            self._last_val = math.nan
            return False
        level = self._level
        hyst = self._hysteresis
        if hyst > 0:
            if val <= level - hyst:
                self._rise_ready = True
            if val >= level + hyst:
                self._fall_ready = True
        hit = False
        if math.isfinite(self._last_val):
            want_rise = self._edge in ('rising', 'both')
            want_fall = self._edge in ('falling', 'both')
            if want_rise and (hyst == 0 or self._rise_ready) and self._last_val < level <= val:
                hit = True
            if want_fall and (hyst == 0 or self._fall_ready) and self._last_val > level >= val:
                hit = True
        self._last_val = val
        if hit:
            self._rise_ready = False
            self._fall_ready = False
        return hit

    def feed(self, payload: bytes, now_sec: float | None = None) -> None:
        if not payload:
            return
        to_flush: tuple[list[str], str, list[tuple[float, tuple[float, ...]]], Path] | None = None
        with self._lock:
            if not self._enabled or not self._channels or self._decoder is None:
                return
            rows = self._decoder.feed(payload)
            if not rows:
                return
            now = time.monotonic() if now_sec is None else float(now_sec)
            if self._t0 is None:
                self._t0 = now
            base_ms = (now - self._t0) * 1000.0
            ch_idx = self._resolve_channel_index_locked()
            n_rows = len(rows)
            for i, vals in enumerate(rows):
                t_ms = base_ms + i * 0.001 if n_rows > 1 else base_ms
                entry = (t_ms, vals)
                self._ring.append(entry)

                if self._state == 'armed' and 0 <= ch_idx < len(vals):
                    if self._check_edge_locked(vals[ch_idx]):
                        self._state = 'capturing'
                        self._trig_ms = t_ms
                        self._capture_end_ms = t_ms + self._post_sec * 1000.0
                        cutoff = t_ms - self._pre_sec * 1000.0
                        self._capture_rows = [row for row in self._ring if row[0] >= cutoff]
                elif self._state == 'capturing':
                    self._capture_rows.append(entry)
                    if t_ms >= self._capture_end_ms:
                        to_flush = self._prepare_flush_locked(ch_idx)
                        break

        if to_flush is not None:
            self._write_csv(*to_flush)

    def notify_disconnect(self, _reason: str = '') -> None:
        to_flush: tuple[list[str], str, list[tuple[float, tuple[float, ...]]], Path] | None = None
        with self._lock:
            self._decoder = JustFloatDecoder(len(self._channels)) if self._channels else None
            self._reset_edge_state_locked()
            if self._state == 'capturing' and self._capture_rows:
                ch_idx = self._resolve_channel_index_locked()
                to_flush = self._prepare_flush_locked(ch_idx)
        if to_flush is not None:
            self._write_csv(*to_flush)

    def _prepare_flush_locked(self, ch_idx: int) -> tuple[list[str], str, list[tuple[float, tuple[float, ...]]], Path]:
        ch_name = self._channels[ch_idx] if 0 <= ch_idx < len(self._channels) else 'ch0'
        rows_copy = list(self._capture_rows)
        self._capture_rows.clear()
        self._reset_edge_state_locked()
        self._state = 'armed' if self._auto_rearm else 'saved'
        out_dir = Path(self._output_dir).expanduser() if self._output_dir else self._default_dir
        return list(self._channels), ch_name, rows_copy, out_dir

    def _write_csv(
        self,
        channels: list[str],
        trigger_ch: str,
        rows: list[tuple[float, tuple[float, ...]]],
        out_dir: Path,
    ) -> None:
        try:
            out_dir.mkdir(parents=True, exist_ok=True)
            safe_ch = re.sub(r'[^\w-]+', '_', trigger_ch.split('.')[-1])[:24] or 'ch0'
            stamp = datetime.now().strftime('%Y%m%d_%H%M%S_%f')[:-3]
            target = out_dir / f'blackbox_{stamp}_{safe_ch}.csv'
            header = 't_ms,' + ','.join(f'CH{i}_{name}' for i, name in enumerate(channels))
            lines = [header]
            for t_ms, vals in rows:
                cols = ','.join(f'{v:.7g}' if math.isfinite(v) else '' for v in vals)
                lines.append(f'{t_ms:.3f},{cols}')
            text = '\ufeff' + '\r\n'.join(lines) + '\r\n'
            fd, raw_tmp = tempfile.mkstemp(prefix='.tmp_bb_', suffix='.csv', dir=out_dir)
            tmp_path = Path(raw_tmp)
            try:
                with os.fdopen(fd, 'w', encoding='utf-8', newline='') as handle:
                    handle.write(text)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(tmp_path, target)
            finally:
                if tmp_path.exists():
                    tmp_path.unlink(missing_ok=True)
            with self._lock:
                self._triggered_count += 1
                self._last_file = str(target)
                self._last_error = ''
        except OSError as exc:
            with self._lock:
                self._last_error = str(exc)

    def _state_locked(self) -> dict:
        ch_idx = self._resolve_channel_index_locked()
        active_ch = self._channels[ch_idx] if 0 <= ch_idx < len(self._channels) else self._channel
        out_dir = str(Path(self._output_dir).expanduser()) if self._output_dir else str(self._default_dir)
        return {
            'enabled': self._enabled,
            'state': self._state,
            'channel': active_ch,
            'edge': self._edge,
            'level': self._level,
            'hysteresis': self._hysteresis,
            'pre_sec': self._pre_sec,
            'post_sec': self._post_sec,
            'auto_rearm': self._auto_rearm,
            'triggered_count': self._triggered_count,
            'last_file': self._last_file,
            'last_error': self._last_error,
            'buffered': len(self._ring),
            'output_dir': out_dir,
        }

    def state(self) -> dict:
        with self._lock:
            return self._state_locked()
