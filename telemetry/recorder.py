"""Asynchronous bounded-queue CSV telemetry recorder."""
import csv
from datetime import datetime, timezone
import os
from pathlib import Path
import queue
import shutil
import tempfile
import threading
import time

from .stream import FrameSyncError, JustFloatDecoder


def _format_utc_ms(wall_ns: int) -> str:
    dt = datetime.fromtimestamp(wall_ns // 1_000_000_000, tz=timezone.utc)
    ms = (wall_ns // 1_000_000) % 1000
    return f'{dt.strftime("%Y-%m-%dT%H:%M:%S")}.{ms:03d}Z'


def normalize_csv_path(raw_path: str | Path) -> Path:
    text = str(raw_path or '').strip()
    if not text:
        raise ValueError('请输入有效的 CSV 文件路径。')
    target = Path(text).expanduser()
    if target.suffix.lower() != '.csv':
        target = Path(f'{target}.csv')
    return target.resolve()


class _Session:
    def __init__(
        self,
        staging_path: Path,
        stream_columns: tuple[str, ...],
        columns: tuple[str, ...],
        selected_indices: tuple[int, ...],
        handle,
        max_queue_items: int,
        start_mono_ns: int,
        started_at: str,
    ):
        self.staging_path = staging_path
        self.saved_path: Path | None = None
        self.stream_columns = stream_columns
        self.columns = columns
        self.selected_indices = selected_indices
        self.all_selected = selected_indices == tuple(range(len(stream_columns)))
        self.decoder = JustFloatDecoder(len(stream_columns))
        self.row_fmt = '%s,%.3f,' + ','.join(['%.9g'] * len(columns)) + '\n'
        self.queue: queue.Queue = queue.Queue(maxsize=max_queue_items)
        self.handle = handle
        self.start_mono_ns = start_mono_ns
        self.started_at = started_at
        self.accepting = True
        self.finished = False
        self.pending_save = False
        self.discarded = False
        self.frames_written = 0
        self.end_reason = ''
        self.error = ''
        self.stop_event = threading.Event()
        self.done_event = threading.Event()
        self.thread: threading.Thread | None = None
        self.drain_on_stop = True


class CsvRecorder:
    """Bypass CSV recorder with non-blocking RX enqueue and record-first temp staging."""

    def __init__(
        self,
        max_queue_items: int = 4096,
        flush_interval: float = 1.0,
        staging_dir: str | Path | None = None,
    ):
        self.max_queue_items = max_queue_items
        self.flush_interval = flush_interval
        self.staging_dir = (
            Path(staging_dir).expanduser().resolve()
            if staging_dir is not None
            else (Path(tempfile.gettempdir()) / 'axon_recordings').resolve()
        )
        self.lock = threading.Lock()
        self._active: _Session | None = None
        self._latest: _Session | None = None

    def is_recording(self) -> bool:
        with self.lock:
            return self._latest is not None and not self._latest.finished

    def start(
        self,
        columns: list[str] | tuple[str, ...],
        *,
        stream_columns: list[str] | tuple[str, ...] | None = None,
    ) -> dict:
        if not columns or not all(isinstance(col, str) and col.strip() for col in columns):
            raise ValueError('请至少选择一个有效通道后再开始录制。')
        col_tuple = tuple(columns)
        if len(set(col_tuple)) != len(col_tuple):
            raise ValueError('录制通道列表中存在重复项。')
        stream_tuple = tuple(stream_columns) if stream_columns is not None else col_tuple
        if not stream_tuple or not all(isinstance(col, str) and col.strip() for col in stream_tuple):
            raise ValueError('当前监视通道列表无效，无法开始录制。')
        if len(set(stream_tuple)) != len(stream_tuple):
            raise ValueError('监视通道列表中存在重复项。')
        index_by_name = {name: idx for idx, name in enumerate(stream_tuple)}
        missing = [col for col in col_tuple if col not in index_by_name]
        if missing:
            raise ValueError(f'所选通道不在当前监视通道中：{", ".join(missing)}')
        selected_indices = tuple(index_by_name[col] for col in col_tuple)

        with self.lock:
            prev = self._latest
            if self._active is not None or (prev is not None and not prev.finished):
                raise ValueError('当前正在录制 CSV，请先停止当前录制。')
            if prev is not None and prev.pending_save:
                raise ValueError('上一次录制尚未保存，请先选择保存位置或放弃临时文件。')
            stamp = f'{datetime.now().strftime("%Y%m%d_%H%M%S")}_{time.monotonic_ns() % 1_000_000:06d}'
            staging_path = self.staging_dir / f'axon_stage_{stamp}.csv'
            try:
                self.staging_dir.mkdir(parents=True, exist_ok=True)
                handle = open(staging_path, 'x', encoding='utf-8-sig', newline='', buffering=65536)
            except OSError as error:
                raise ValueError(f'无法创建临时录制文件：{error}') from error

            try:
                csv.writer(handle, lineterminator='\n').writerow(['timestamp_utc', 'elapsed_ms', *col_tuple])
                handle.flush()
            except OSError as error:
                try:
                    handle.close()
                except OSError:
                    pass
                try:
                    staging_path.unlink(missing_ok=True)
                except OSError:
                    pass
                raise ValueError(f'写入 CSV 表头失败：{error}') from error

            start_mono_ns = time.monotonic_ns()
            started_at = _format_utc_ms(time.time_ns())
            session = _Session(
                staging_path,
                stream_tuple,
                col_tuple,
                selected_indices,
                handle,
                self.max_queue_items,
                start_mono_ns,
                started_at,
            )
            worker = threading.Thread(target=self._worker, args=(session,), daemon=True)
            session.thread = worker
            self._active = session
            self._latest = session
            worker.start()
        return self.state()

    def feed(self, payload: bytes) -> None:
        session = self._active
        if not payload or session is None:
            return
        wall_ns = time.time_ns()
        mono_ns = time.monotonic_ns()
        with self.lock:
            if self._active is not session or not session.accepting:
                return
            try:
                session.queue.put_nowait((payload, wall_ns, mono_ns))
            except queue.Full:
                self._trigger_stop_locked(
                    session,
                    reason='接收队列已满，写盘速度跟不上输入，已结束录制',
                    error='接收队列溢出',
                    drain=False,
                )

    def stop(self, reason: str = '手动停止', *, error: str = '', wait: bool = True, drain: bool = True) -> dict:
        with self.lock:
            session = self._active
            if session is not None:
                self._trigger_stop_locked(session, reason=reason, error=error, drain=drain)
            else:
                session = self._latest
        if wait and session is not None and not session.finished:
            if session.thread is not threading.current_thread():
                session.done_event.wait(timeout=5.0)
        return self.state()

    def notify_disconnect(self, reason: str = '设备连接已断开') -> None:
        self.stop(reason=reason, wait=False, drain=True)

    def _trigger_stop_locked(self, session: _Session, reason: str, error: str, drain: bool) -> None:
        session.accepting = False
        if self._active is session:
            self._active = None
        if not session.end_reason:
            session.end_reason = reason
        if error and not session.error:
            session.error = error
        session.drain_on_stop = session.drain_on_stop and drain
        session.stop_event.set()
        try:
            session.queue.put_nowait(None)
        except queue.Full:
            pass

    def _fail_session(self, session: _Session, reason: str, error: str) -> None:
        with self.lock:
            if self._active is session:
                self._active = None
            session.accepting = False
            if not session.end_reason:
                session.end_reason = reason
            if not session.error:
                session.error = error
            session.stop_event.set()

    def _worker(self, session: _Session) -> None:
        last_flush = time.monotonic()
        dirty_rows = False
        try:
            while True:
                if session.stop_event.is_set() and not session.drain_on_stop:
                    break
                try:
                    item = session.queue.get(timeout=0.2)
                except queue.Empty:
                    now = time.monotonic()
                    if dirty_rows and (now - last_flush) >= self.flush_interval:
                        try:
                            session.handle.flush()
                        except OSError as err:
                            self._fail_session(session, f'写盘失败：{err}', str(err))
                            break
                        dirty_rows = False
                        last_flush = now
                    if session.stop_event.is_set() and session.queue.empty():
                        break
                    continue

                if item is None:
                    break

                payload, wall_ns, mono_ns = item
                try:
                    frames = session.decoder.feed(payload)
                except FrameSyncError as err:
                    self._fail_session(session, f'帧校验失败：{err}', str(err))
                    break

                if frames:
                    ts_utc = _format_utc_ms(wall_ns)
                    elapsed_ms = max(0.0, (mono_ns - session.start_mono_ns) / 1_000_000.0)
                    row_fmt = session.row_fmt
                    if session.all_selected:
                        lines = [row_fmt % (ts_utc, elapsed_ms, *vals) for vals in frames]
                    else:
                        selected = session.selected_indices
                        lines = [
                            row_fmt % (ts_utc, elapsed_ms, *(vals[i] for i in selected))
                            for vals in frames
                        ]
                    try:
                        session.handle.writelines(lines)
                    except OSError as err:
                        self._fail_session(session, f'写盘失败：{err}', str(err))
                        break
                    session.frames_written += len(frames)
                    dirty_rows = True

                now = time.monotonic()
                if dirty_rows and (now - last_flush) >= self.flush_interval:
                    try:
                        session.handle.flush()
                    except OSError as err:
                        self._fail_session(session, f'写盘失败：{err}', str(err))
                        break
                    dirty_rows = False
                    last_flush = now
        finally:
            try:
                session.handle.flush()
            except OSError as err:
                self._fail_session(session, f'写盘失败：{err}', str(err))
            try:
                session.handle.close()
            except OSError as err:
                self._fail_session(session, f'关闭 CSV 文件失败：{err}', str(err))
            with self.lock:
                if self._active is session:
                    self._active = None
                session.accepting = False
                session.finished = True
                if not session.discarded and session.saved_path is None:
                    session.pending_save = session.staging_path.exists()
            session.done_event.set()

    def save_to(self, dest_path: str | Path) -> dict:
        target = normalize_csv_path(dest_path)
        with self.lock:
            s = self._latest
            if s is None:
                raise ValueError('当前没有可保存的 CSV 录制结果。')
            if not s.finished:
                raise ValueError('当前仍在录制 CSV，请先停止录制后再保存。')
            if not s.pending_save or not s.staging_path.exists():
                raise ValueError('没有待保存的临时录制文件。')
            if target.exists():
                raise ValueError('目标 CSV 文件已存在，请更换新文件名。')
            try:
                target.parent.mkdir(parents=True, exist_ok=True)
                with open(s.staging_path, 'rb') as src, open(target, 'xb') as dst:
                    shutil.copyfileobj(src, dst, length=1024 * 1024)
                    dst.flush()
                    os.fsync(dst.fileno())
            except FileExistsError as error:
                raise ValueError('目标 CSV 文件已存在，请更换新文件名。') from error
            except OSError as error:
                try:
                    target.unlink(missing_ok=True)
                except OSError:
                    pass
                raise ValueError(f'保存 CSV 文件失败：{error}') from error
            try:
                s.staging_path.unlink(missing_ok=True)
            except OSError:
                pass
            s.saved_path = target
            s.pending_save = False
            s.discarded = False
        return self.state()

    def discard(self) -> dict:
        with self.lock:
            s = self._latest
            if s is None:
                return self._empty_state()
            if not s.finished:
                raise ValueError('当前仍在录制 CSV，请先停止录制后再放弃。')
            try:
                s.staging_path.unlink(missing_ok=True)
            except OSError as error:
                raise ValueError(f'清理临时录制文件失败：{error}') from error
            s.pending_save = False
            s.discarded = True
        return self.state()

    @staticmethod
    def _empty_state() -> dict:
        return dict(
            active=False,
            accepting=False,
            pending_save=False,
            path='',
            stream_columns=[],
            columns=[],
            frames_written=0,
            end_reason='',
            error='',
            started_at='',
        )

    def state(self) -> dict:
        with self.lock:
            s = self._latest
            if s is None:
                return self._empty_state()
            path = str(s.saved_path) if s.saved_path is not None else ''
            return dict(
                active=not s.finished,
                accepting=s.accepting,
                pending_save=s.pending_save,
                path=path,
                stream_columns=list(s.stream_columns),
                columns=list(s.columns),
                frames_written=s.frames_written,
                end_reason=s.end_reason,
                error=s.error,
                started_at=s.started_at,
            )
