from concurrent.futures import ThreadPoolExecutor
import base64
from datetime import datetime
from pathlib import Path
import os
import subprocess
import sys
import threading

from .parser import demo, parse_firmware
from .onboarding import generate_prompt
from .protocol import ChannelSlot, RAM_RANGES, in_ram
from .recorder import CsvRecorder
from .scope import ScopeHub
from .trigger import BlackboxRecorder
from .sdk_generator import (
    PRESERVE_EXISTING_FILES,
    build_sdk_zip,
    export_sdk_directory,
    generate_sdk_files,
    validate_sdk_options,
)
from .storage import (LEGACY_WORKSPACE_SUFFIX, WORKSPACE_SUFFIX, Storage, default_workspace,
                      relative_firmware_path)
from .transports import ProxyConfig, SerialConfig, TCPClientConfig, TransportManager, list_serial_ports


class Bridge:
    def __init__(self, storage=None):
        self.lock = threading.RLock()
        self.storage = storage or Storage()
        self.error = ''
        try:
            self.app_state = self.storage.read_app_state()
        except (ValueError, OSError) as error:
            self.app_state = dict(last_workspace=None, recent_workspaces=[], window_size=dict(width=1440, height=960))
            self.error = f'Global state could not be read: {error}'
        self.saved = dict(favorites=[], presets={})
        self.settings = dict(header='AA55', max_channels=12, ranges=RAM_RANGES, crc='CRC-16/MODBUS')
        self.firmware = None
        self.firmware_revision = 0
        self.slots = []
        self.path = None
        self.stamp = None
        self.loading_stamp = None
        self.loading_path = None
        self.future = None
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.manager = TransportManager()
        self.recorder = CsvRecorder(staging_dir=self.storage.directory / 'recordings')
        self.scope = ScopeHub()
        self.blackbox = BlackboxRecorder(default_dir=self.storage.directory / 'blackbox')
        self.manager.set_stream_observers(on_data=self._on_transport_data, on_disconnect=self._on_transport_disconnect)
        self.serial_config = SerialConfig()
        self.tcp_config = TCPClientConfig()
        self.proxy_config = ProxyConfig()
        self.writable_ram_ranges = []
        self.window = None
        self.scope_window = None
        self.server_url = None
        self.workspace_path = self.storage.path
        self.workspace_name = '默认工作区'
        self.transport_config = {}
        self.dirty = False
        self.save_error = ''
        self.save_timer = None
        self.save_generation = 0
        self.workspace_generation = 0
        self.changed = False
        self.stale_firmware = False
        self.loading_is_reload = False
        self.ignored_active = False
        self.ignored_stamp = None
        self.watch_interval = 1.0
        self.watch_settle = 0.5
        self.watch_stop = threading.Event()
        self.watch_thread = None
        global_error = self.error
        try:
            last = self.app_state['last_workspace']
            target = Path(last) if last and Path(last).is_file() else self.storage.path
            if not target.is_file() and target == self.storage.path and self.storage.legacy_path.is_file():
                target = self.storage.legacy_path
            document = self.storage.read(target) if target.is_file() else default_workspace()
            self._activate_workspace(document, target)
        except (ValueError, OSError, TypeError) as error:
            # A broken file stays untouched; fallback uses a fresh in-memory workspace.
            self._activate_workspace(default_workspace(), None)
            self.error = f'Workspace could not be restored: {error}'
        if global_error and not self.error:
            self.error = global_error

    @staticmethod
    def validate_settings(value):
        header = bytes.fromhex(value['header'])
        maximum = int(value['max_channels'])
        ranges = [[int(a), int(b)] for a, b in value['ranges']]
        csv_dir = str(value.get('csv_dir') or '').strip()
        if len(header) != 2 or not 1 <= maximum <= 255 or not ranges or any(not 0 <= a < b <= 0x100000000 for a, b in ranges):
            raise ValueError('Use a two-byte header, 1–255 channels, and valid half-open RAM ranges.')
        return dict(header=header.hex().upper(), max_channels=maximum, ranges=ranges, crc='CRC-16/MODBUS', csv_dir=csv_dir)

    def persist(self):
        self.dirty = True
        self.save_error = ''
        self.save_generation += 1
        if self.save_timer:
            self.save_timer.cancel()
        self.save_timer = threading.Timer(.5, self._autosave, args=(self.save_generation,))
        self.save_timer.daemon = True
        self.save_timer.start()

    def _autosave(self, generation):
        with self.lock:
            if generation != self.save_generation:
                return
            try:
                self.flush()
            except (OSError, ValueError) as error:
                self.save_error = str(error)

    def workspace_document(self, target):
        return dict(schema_version=1, name=self.workspace_name,
                    axf_path=relative_firmware_path(self.path, target),
                    mcu_ram_ranges=self.settings['ranges'],
                    writable_ram_ranges=list(self.writable_ram_ranges),
                    protocol={k: self.settings[k] for k in ('header', 'max_channels', 'crc')},
                    favorites=list(self.saved['favorites']),
                    presets={k: list(v) for k, v in self.saved['presets'].items()},
                    active_slots=list(self.slots), transport=self.transport_config,
                    csv_dir=self.settings.get('csv_dir', ''))

    def _remember_workspace(self):
        if self.workspace_path:
            path = str(self.workspace_path)
            self.app_state['last_workspace'] = path
            self.app_state['recent_workspaces'] = [path] + [p for p in self.app_state['recent_workspaces'] if os.path.normcase(p) != os.path.normcase(path)][:4]
        self.storage.write_app_state(self.app_state)

    def flush(self):
        if self.save_timer:
            self.save_timer.cancel()
            self.save_timer = None
        if not self.dirty:
            return
        if not self.workspace_path:
            raise ValueError('Choose Save As to save this workspace.')
        try:
            self.storage.write(self.workspace_document(self.workspace_path), self.workspace_path)
            self._remember_workspace()
        except (OSError, ValueError) as error:
            self.save_error = str(error)
            raise
        self.dirty = False
        self.save_error = ''

    def remember_window_size(self, width, height):
        with self.lock:
            if width >= 200 and height >= 200:
                self.app_state['window_size'] = dict(width=int(width), height=int(height))

    def prepare_close(self):
        with self.lock:
            try:
                self.flush()
                self._remember_workspace()
                return True
            except (OSError, ValueError) as error:
                self.error = f'Could not save before closing: {error}'
                return False

    def close(self):
        try:
            with self.lock:
                self.flush()
                self._remember_workspace()
        finally:
            self.watch_stop.set()
            thread, self.watch_thread = self.watch_thread, None
            if thread and thread.is_alive() and thread is not threading.current_thread():
                thread.join(timeout=2)
            self.recorder.stop('退出 Axon', wait=True)
            self.scope.close()
            if self.scope_window is not None:
                try:
                    self.scope_window.destroy()
                except Exception:
                    pass
                self.scope_window = None
            self.manager.disconnect()
            self.pool.shutdown(wait=False, cancel_futures=True)

    def _on_transport_data(self, payload):
        self.recorder.feed(payload)
        self.scope.feed(payload)
        self.blackbox.feed(payload)

    def _on_transport_disconnect(self, reason):
        self.recorder.notify_disconnect(f'设备连接已断开（{reason}）')
        self.scope.set_connected(False)
        self.blackbox.notify_disconnect(reason)

    def _start_parse(self, path, is_reload=False):
        try:
            stat = Path(path).stat()
        except OSError:
            if is_reload:
                self.changed = False
                self.ignored_active = bool(self.path and self.stamp)
                self.ignored_stamp = self._file_stamp(self.path) if self.ignored_active else None
            raise
        self.loading_path = str(Path(path).resolve())
        self.loading_stamp = (stat.st_mtime_ns, stat.st_size)
        self.loading_is_reload = is_reload
        self.changed = False
        self.ignored_active = False
        self.ignored_stamp = None
        self.future = self.pool.submit(parse_firmware, self.loading_path, self.storage.directory / 'cache')
        self._ensure_watcher()

    @staticmethod
    def _file_stamp(path):
        try:
            stat = Path(path).stat()
            return (stat.st_mtime_ns, stat.st_size)
        except OSError:
            return None

    def _current_change(self):
        if not self.path or not self.stamp:
            return False
        current = self._file_stamp(self.path)
        if self.ignored_active:
            if current == self.ignored_stamp:
                return False
            self.ignored_active = False
            self.ignored_stamp = None
        return current != self.stamp

    def _ensure_watcher(self):
        if self.watch_thread and self.watch_thread.is_alive():
            return
        self.watch_stop.clear()
        self.watch_thread = threading.Thread(target=self._watch_loop, daemon=True)
        self.watch_thread.start()

    def _watch_loop(self):
        while not self.watch_stop.wait(self.watch_interval):
            with self.lock:
                if self.future or not self.path or not self.stamp or self.changed:
                    continue
                path, stamp = self.path, self.stamp
                if self.ignored_active and self._file_stamp(path) == self.ignored_stamp:
                    continue
                if self.ignored_active:
                    self.ignored_active = False
                    self.ignored_stamp = None
            first = self._file_stamp(path)
            if first == stamp:
                continue
            if self.watch_stop.wait(self.watch_settle):
                return
            if self._file_stamp(path) != first:
                continue
            with self.lock:
                if self.ignored_active and self._file_stamp(path) == self.ignored_stamp:
                    continue
                if not self.future and path == self.path and stamp == self.stamp:
                    self.changed = True
                    self.recorder.stop('检测到固件文件已更新', wait=False)

    def _activate_workspace(self, document, path):
        if self.future:
            self.future.cancel()
        self.future = None
        self.workspace_generation += 1
        self.workspace_path = Path(path).resolve() if path else None
        self.workspace_name = document['name']
        self.settings = self.validate_settings({
            **document['protocol'],
            'ranges': document['mcu_ram_ranges'],
            'csv_dir': document.get('csv_dir', ''),
        })
        self.saved = dict(favorites=list(document['favorites']), presets={k: list(v) for k, v in document['presets'].items()})
        self.slots = list(document['active_slots'])
        self.writable_ram_ranges = [[int(a), int(b)] for a, b in document.get('writable_ram_ranges', [])]
        self.transport_config = dict(document['transport'])
        self.serial_config = SerialConfig()
        self.tcp_config = TCPClientConfig()
        self.proxy_config = ProxyConfig()
        self.recorder.stop('已切换工作区', wait=True)
        self.scope.stop_demo()
        self.manager.reset()
        self.scope.configure([])
        self.scope.clear()
        self.scope.set_connected(False)
        self.blackbox.stop()
        self.blackbox.configure_channels([])
        self.blackbox.set_output_dir(self.settings.get('csv_dir', ''))
        self.firmware, self.path, self.stamp = None, None, None
        self.loading_path = None
        self.firmware_revision += 1
        self.changed = False
        self.stale_firmware = False
        self.loading_is_reload = False
        self.ignored_active = False
        self.ignored_stamp = None
        self.error, self.save_error, self.dirty = '', '', False
        for key, factory, attribute in (('serial', SerialConfig.from_dict, 'serial_config'),
                                        ('tcp', TCPClientConfig.from_dict, 'tcp_config'),
                                        ('proxy', ProxyConfig.from_dict, 'proxy_config')):
            value = self.transport_config.get(key)
            if value is not None:
                try:
                    setattr(self, attribute, factory(value))
                except ValueError as error:
                    self.error = f'Invalid {key} settings; using defaults: {error}'
        if document['axf_path']:
            firmware_path = Path(document['axf_path'])
            if not firmware_path.is_absolute():
                firmware_path = self.workspace_path.parent / firmware_path
            self.path = str(firmware_path.resolve())
            try:
                self._start_parse(self.path)
            except OSError as error:
                self.error = f'Firmware unavailable; workspace selections retained: {error}'

    def _workspace_dialog(self, save=False):
        if not self.window:
            raise ValueError(f'Enter an {WORKSPACE_SUFFIX} path in browser mode.')
        import webview
        file_types = (f'Axon workspace (*{WORKSPACE_SUFFIX})',) if save else (
            f'Axon workspace (*{WORKSPACE_SUFFIX})', f'Legacy workspace (*{LEGACY_WORKSPACE_SUFFIX})')
        options = dict(file_types=file_types)
        if save:
            options['save_filename'] = self.workspace_name + WORKSPACE_SUFFIX
        result = self.window.create_file_dialog(webview.FileDialog.SAVE if save else webview.FileDialog.OPEN, **options)
        if isinstance(result, (tuple, list)):
            return result[0] if result else None
        return result

    def _workspace_action(self, action, data):
        if action == 'workspace_info':
            return
        if action == 'workspace_reveal':
            if not self.workspace_path or not self.workspace_path.exists():
                raise ValueError('Save the workspace before locating it.')
            if sys.platform == 'win32':
                subprocess.Popen(['explorer.exe', '/select,', str(self.workspace_path)])
            elif sys.platform == 'darwin':
                subprocess.Popen(['open', '-R', str(self.workspace_path)])
            else:
                subprocess.Popen(['xdg-open', str(self.workspace_path.parent)])
            return
        if action == 'workspace_save':
            self.flush()
            return
        path = data.get('path') or self._workspace_dialog(save=action != 'workspace_open')
        if not path:
            return
        target = Path(path).expanduser().resolve()
        if action == 'workspace_open':
            if target.suffix.lower() not in (WORKSPACE_SUFFIX, LEGACY_WORKSPACE_SUFFIX):
                raise ValueError(f'Choose an {WORKSPACE_SUFFIX} workspace file; legacy {LEGACY_WORKSPACE_SUFFIX} files may be opened.')
        else:
            if target.suffix.lower() != WORKSPACE_SUFFIX:
                target = target.with_suffix(WORKSPACE_SUFFIX)
        if action == 'workspace_open':
            document = self.storage.read(target)  # Validate fully before leaving current workspace.
            self.flush()
            self._activate_workspace(document, target)
        elif action == 'workspace_new':
            if target.exists():
                raise ValueError('A workspace already exists at this path. Choose a new filename.')
            name = data.get('name', target.stem).strip()
            document = default_workspace(name)
            self.flush()
            self.storage.write(document, target)
            self._activate_workspace(document, target)
        elif action == 'workspace_save_as':
            self.storage.write(self.workspace_document(target), target)
            self.workspace_path = target
            self.dirty, self.save_error = False, ''
            if self.save_timer:
                self.save_timer.cancel()
                self.save_timer = None
        else:
            raise ValueError('Unknown workspace action.')
        self._remember_workspace()

    def _frame(self):
        symbols = {s['path']: s for s in (self.firmware or {}).get('symbols', [])}
        missing = [p for p in self.slots if p not in symbols]
        if missing:
            raise ValueError('Missing channels: ' + ', '.join(missing))
        selected = [ChannelSlot(symbols[p]['address'], symbols[p]['type_id']) for p in self.slots]
        options = dict(header=bytes.fromhex(self.settings['header']), max_channels=self.settings['max_channels'], ranges=self.settings['ranges'])
        return selected, (self.firmware or {}).get('fingerprint', 0), options

    def snapshot(self, known_firmware_revision=None):
        if self.future and self.future.done():
            pending, self.future = self.future, None
            try:
                loaded = pending.result()
                self.firmware = loaded
                self.firmware_revision += 1
                self.stamp = self.loading_stamp
                self.path = self.loading_path
                self.loading_path = None
                self.loading_is_reload = False
                self.changed = False
                self.stale_firmware = False
                self.ignored_active = False
                self.ignored_stamp = None
                self.error = ''
                self.recorder.stop('固件已重新解析', wait=False)
                self.persist()
            except Exception as error:
                was_reload = self.loading_is_reload
                self.loading_path = None
                self.loading_is_reload = False
                self.error = str(error)
                if was_reload:
                    self.changed = False
                    self.stale_firmware = bool(self.firmware)
                    self.ignored_active = bool(self.path and self.stamp)
                    self.ignored_stamp = self._file_stamp(self.path) if self.ignored_active else None
        changed = self.changed
        firmware = None
        if self.firmware:
            if known_firmware_revision is not None and known_firmware_revision == self.firmware_revision:
                firmware = {k: v for k, v in self.firmware.items() if k != 'symbols'}
                firmware['revision'] = self.firmware_revision
                firmware['symbols_unchanged'] = True
            else:
                firmware = {**self.firmware, 'revision': self.firmware_revision,
                            'symbols': [{**s, 'valid': in_ram(s['address'], s['size'], self.settings['ranges'])} for s in self.firmware['symbols']]}
        frame, frame_error = None, ''
        if self.slots:
            try:
                slots, fingerprint, options = self._frame()
                payload = self.manager.generate(slots, fingerprint, **options)
                frame = dict(hex=payload.hex(' ').upper(), c_array='{ ' + ', '.join(f'0x{b:02X}' for b in payload) + ' }',
                             python="bytes.fromhex('" + payload.hex(' ') + "')", size=len(payload), crc=f'0x{int.from_bytes(payload[-2:], "little"):04X}',
                             segments=[payload[:2].hex(' '), payload[2:3].hex(), payload[3:7].hex(' '), payload[7:8].hex()] +
                                      [payload[8+i*5:13+i*5].hex(' ') for i in range(len(slots))] + [payload[-2:].hex(' ')])
            except ValueError as error:
                frame_error = str(error)
        transport = self.manager.state()
        transport['serial'] = self.serial_config.to_dict()
        transport['tcp'] = self.tcp_config.to_dict()
        transport['proxy'].update(self.proxy_config.to_dict())
        return dict(firmware=firmware, slots=self.slots, favorites=self.saved['favorites'], presets=self.saved['presets'],
                    settings=self.settings, loading=bool(self.future), changed=changed,
                    stale_firmware=self.stale_firmware, error=self.error,
                    frame=frame, frame_error=frame_error, transport=transport, logs=list(self.manager.log),
                    recording=self.recorder.state(),
                    blackbox=self.blackbox.state(),
                    scope={**self.scope.state(), 'window_open': bool(self.scope_window)},
                    workspace=dict(name=self.workspace_name, path=str(self.workspace_path) if self.workspace_path else None,
                                   generation=self.workspace_generation, firmware_path=self.path,
                                   loading_firmware_path=self.loading_path if self.future else None,
                                   status='error' if self.save_error else 'pending' if self.dirty else 'saved',
                                   save_error=self.save_error, recent=self.app_state['recent_workspaces'],
                                   native_dialog=bool(self.window)))

    def _sdk_sync_ram(self, normalized_options, data):
        if data.get('sync_workspace_ram'):
            ranges = [[r['start'], r['end']] for r in normalized_options['ram_regions']]
            self.settings = self.validate_settings({
                'header': self.settings['header'],
                'max_channels': self.settings['max_channels'],
                'ranges': ranges,
            })
            self.firmware_revision += 1
            self.persist()

    def _sdk_action(self, action, data):
        normalized = validate_sdk_options(data, self.settings)
        files = generate_sdk_files(normalized, self.settings)
        if action == 'sdk_generate':
            self._sdk_sync_ram(normalized, data)
            return {'files': files, 'options': normalized}
        if action == 'sdk_export_zip':
            self._sdk_sync_ram(normalized, data)
            return {'filename': 'axon_firmware_sdk.zip',
                    'data_base64': base64.b64encode(build_sdk_zip(files)).decode('ascii')}
        if action == 'sdk_export_dir':
            directory = str(data.get('directory', '')).strip()
            if not directory:
                if not self.window:
                    raise ValueError('浏览器模式下请输入本地导出目录路径，或改用“下载 ZIP”。')
                import webview
                result = self.window.create_file_dialog(webview.FileDialog.FOLDER)
                directory = result[0] if isinstance(result, (tuple, list)) and result else (result or '')
                if not directory:
                    return {'cancelled': True}
            base = Path(directory).expanduser().resolve()
            out_preview = base if base.name.lower() == 'axon' else (base / 'axon')
            preserved = sorted(name for name in files if name in PRESERVE_EXISTING_FILES and (out_preview / name).exists())
            out_dir = export_sdk_directory(files, directory)
            self._sdk_sync_ram(normalized, data)
            return {
                'exported_dir': str(out_dir),
                'file_count': len(files),
                'files': sorted(files.keys()),
                'preserved': preserved,
            }
        raise ValueError('Unknown action.')

    def call(self, action, data=None):
        with self.lock:
            try:
                if action == 'integration_prompt':
                    data = data or {}
                    return {'prompt': generate_prompt(data.get('kind', 'firmware'), self.snapshot(),
                                                     project=data.get('project', ''), mcu=data.get('mcu', ''),
                                                     link=data.get('link', ''), include_context=data.get('include_context', True))}
                if action == 'serial_ports':
                    return {'ports': list_serial_ports()}
                payload_data = data or {}
                custom_response = self._action(action, payload_data)
                if custom_response is not None:
                    return custom_response
                return self.snapshot(known_firmware_revision=payload_data.get('firmware_revision') if action == 'state' else None)
            except Exception as error:
                return {'request_error': str(error)}

    def _record_dialog(self, default_name=None):
        if not self.window:
            raise ValueError('浏览器模式下请输入本地 .csv 保存路径。')
        import webview
        csv_dir = self.settings.get('csv_dir', '')
        directory = csv_dir if csv_dir and Path(csv_dir).is_dir() else ''
        result = self.window.create_file_dialog(
            webview.FileDialog.SAVE,
            directory=directory,
            file_types=('CSV files (*.csv)',),
            save_filename=default_name or f'axon_{datetime.now().strftime("%Y%m%d_%H%M%S")}.csv',
        )
        if isinstance(result, (tuple, list)):
            return result[0] if result else None
        return result

    def _folder_dialog(self, initial_dir=''):
        if not self.window:
            raise ValueError('浏览器模式下请直接输入本地文件夹路径。')
        import webview
        directory = initial_dir if initial_dir and Path(initial_dir).is_dir() else ''
        result = self.window.create_file_dialog(webview.FileDialog.FOLDER, directory=directory)
        if isinstance(result, (tuple, list)):
            return result[0] if result else None
        return result

    def _record_action(self, action, data):
        if action == 'record_stop':
            self.recorder.stop('手动停止', wait=True)
            return None
        if action == 'record_discard':
            self.recorder.discard()
            return None
        if action == 'record_save':
            path = str(data.get('path') or '').strip()
            if not path:
                path = self._record_dialog()
                if not path:
                    self.recorder.discard()
                    return {**self.snapshot(), 'cancelled': True, 'discarded': True}
            self.recorder.save_to(path)
            return None
        if action != 'record_start':
            raise ValueError('Unknown recording action.')
        if self.recorder.is_recording():
            raise ValueError('当前正在录制 CSV，请先停止当前录制。')
        if self.recorder.state().get('pending_save'):
            raise ValueError('上一次录制尚未保存，请先选择保存位置或放弃临时文件。')
        if self.manager.kind not in ('serial', 'tcp') or not self.manager.transport.connected:
            raise ValueError('请先连接串口或 TCP 上游后再开始 CSV 录制。')
        if not self.firmware:
            raise ValueError('请先加载固件并选择通道后再开始 CSV 录制。')
        if self.future:
            raise ValueError('固件正在解析中，请稍候再开始录制。')
        if self.stale_firmware:
            raise ValueError('上次固件解析失败，请重新解析有效 .axf 后再开始录制。')
        if not self.changed and self.path and self.stamp:
            self.changed = self._current_change()
        if self.changed:
            self.recorder.stop('检测到固件文件已更新', wait=False)
            raise ValueError('固件文件已变更，请先确认更新或忽略后再开始录制。')
        slots, fingerprint, options = self._frame()
        self.manager.generate(slots, fingerprint, **options)
        raw_columns = data.get('columns')
        if raw_columns is None:
            selected_columns = list(self.slots)
        else:
            if not isinstance(raw_columns, list) or not raw_columns or not all(isinstance(col, str) for col in raw_columns):
                raise ValueError('请至少选择一个当前监视通道后再开始录制。')
            selected_columns = list(raw_columns)
        self.recorder.start(selected_columns, stream_columns=list(self.slots))
        return None

    def _scope_action(self, action, data):
        if action == 'scope_clear':
            self.scope.clear()
            return None
        if action == 'scope_demo_start':
            if self.manager.kind != 'mock':
                raise ValueError('请先切换到模拟链路后再启动演示波形。')
            if not self.slots:
                raise ValueError('请先添加至少 1 个通道后再启动演示波形。')
            self.scope.configure(self.slots, clear_on_change=True)
            self.scope.start_demo(hz=float(data.get('hz', 100.0)))
            return None
        if action == 'scope_demo_stop':
            self.scope.stop_demo()
            return None
        if action == 'scope_open_window':
            if self.window and self.server_url:
                if self.scope_window is not None:
                    try:
                        self.scope_window.restore()
                    except Exception:
                        pass
                    return {**self.snapshot(), 'native_window': True}
                import webview
                win = webview.create_window(
                    'Axon Scope',
                    f'{self.server_url}/?window=scope',
                    width=1280,
                    height=760,
                    min_size=(760, 480),
                )
                def _on_scope_closed():
                    with self.lock:
                        if self.scope_window is win:
                            self.scope_window = None
                win.events.closed += _on_scope_closed
                self.scope_window = win
                return {**self.snapshot(), 'native_window': True}
            return {**self.snapshot(), 'native_window': False, 'scope_url': '/?window=scope'}
        if action == 'scope_close_window':
            if self.scope_window is not None:
                win, self.scope_window = self.scope_window, None
                try:
                    win.destroy()
                except Exception:
                    pass
            return None
        if action == 'scope_pick_csv_dir':
            chosen = self._folder_dialog(self.settings.get('csv_dir', ''))
            if not chosen:
                return {'cancelled': True}
            return {'path': str(chosen)}
        if action == 'scope_export_csv':
            raw_name = Path(str(data.get('filename') or f'axon_scope_{datetime.now().strftime("%Y%m%d_%H%M%S")}.csv')).name
            if not raw_name.lower().endswith('.csv'):
                raw_name += '.csv'
            content = str(data.get('content') or '')
            csv_dir = self.settings.get('csv_dir', '').strip()
            if csv_dir:
                folder = Path(csv_dir).expanduser()
                folder.mkdir(parents=True, exist_ok=True)
                target = folder / raw_name
                stem, suffix = target.stem, target.suffix
                idx = 1
                while target.exists():
                    target = folder / f'{stem}_{idx}{suffix}'
                    idx += 1
            elif self.window:
                chosen = self._record_dialog(default_name=raw_name)
                if not chosen:
                    return {'cancelled': True}
                target = Path(chosen)
                if target.suffix.lower() != '.csv':
                    target = target.with_suffix('.csv')
            else:
                return {'fallback_download': True}
            target.write_text(content, encoding='utf-8')
            return {'saved_path': str(target)}
        raise ValueError('Unknown scope action.')

    def _blackbox_action(self, action, data):
        if action == 'blackbox_stop':
            self.blackbox.stop()
            return None
        if action == 'blackbox_arm':
            if self.slots:
                self.blackbox.configure_channels(self.slots)
            self.blackbox.set_output_dir(self.settings.get('csv_dir', ''))
            self.blackbox.arm()
            return None
        if action == 'blackbox_config':
            if self.slots:
                self.blackbox.configure_channels(self.slots)
            self.blackbox.set_output_dir(self.settings.get('csv_dir', ''))
            self.blackbox.configure(
                enabled=data.get('enabled'),
                channel=data.get('channel'),
                edge=data.get('edge'),
                level=data.get('level'),
                hysteresis=data.get('hysteresis'),
                pre_sec=data.get('pre_sec'),
                post_sec=data.get('post_sec'),
                auto_rearm=data.get('auto_rearm'),
            )
            return None
        raise ValueError('Unknown blackbox action.')

    def _action(self, action, data):
        if action.startswith('workspace_'):
            return self._workspace_action(action, data)
        if action.startswith('sdk_'):
            return self._sdk_action(action, data)
        if action.startswith('record_'):
            return self._record_action(action, data)
        if action.startswith('scope_'):
            return self._scope_action(action, data)
        if action.startswith('blackbox_'):
            return self._blackbox_action(action, data)
        if action == 'state':
            return
        if action == 'demo':
            if self.future:
                raise ValueError('Wait for the current parse to finish.')
            self.recorder.stop('已切换到示例固件', wait=True)
            self.firmware, self.path, self.stamp = demo(), None, None
            self.firmware_revision += 1
            self.changed = False
            self.stale_firmware = False
            self.ignored_active = False
            self.ignored_stamp = None
            self.slots = ['g_imu.pitch_rad', 'g_imu.roll_rad', 'g_motor.target_rpm', 'g_system.state']
            if self.manager.kind == 'mock':
                self.scope.configure(self.slots)
            self.error = ''
            self.persist()
        elif action in ('load', 'reload', 'browse'):
            if self.future:
                raise ValueError('A firmware file is already loading.')
            path = self.path if action == 'reload' else data.get('path')
            if action == 'browse':
                if not self.window:
                    raise ValueError('Enter a local path in browser mode, or use the desktop file picker.')
                import webview
                result = self.window.create_file_dialog(webview.FileDialog.OPEN, file_types=('Firmware (*.axf;*.elf)',))
                path = result[0] if result else None
                if not path:
                    return
            if not path or Path(path).suffix.lower() not in ('.axf', '.elf'):
                raise ValueError('Choose a local .axf or .elf file.')
            try:
                resolved_target = str(Path(path).resolve())
            except OSError:
                resolved_target = str(path)
            is_same_path = bool(self.path and resolved_target == str(Path(self.path).resolve()))
            is_reload = action == 'reload' or is_same_path
            if is_reload:
                if not self.changed and self.path and self.stamp:
                    self.changed = self._current_change()
                if self.changed and not data.get('confirmed'):
                    raise ValueError('Confirm that the current .axf has been flashed before re-parsing.')
            try:
                self._start_parse(path, is_reload=is_reload)
                self.recorder.stop('固件正在重新加载', wait=True)
                self.error = ''
            except OSError as error:
                if is_reload:
                    self.stale_firmware = bool(self.firmware)
                self.error = ('Firmware file is not available yet; wait for the build to finish. '
                              f'固件暂不可用，已继续监听下次变化。{error}')
        elif action == 'favorite':
            path = data['path']
            favorites = self.saved['favorites']
            if path in favorites:
                favorites.remove(path)
            else:
                if path not in {s['path'] for s in (self.firmware or {}).get('symbols', [])}:
                    raise ValueError('Symbol no longer exists.')
                favorites.append(path)
            self.persist()
        elif action == 'slots':
            paths = data['paths']
            if not isinstance(paths, list) or not all(isinstance(p, str) for p in paths) or len(set(paths)) != len(paths):
                raise ValueError('Channel paths must be unique strings.')
            if len(paths) > self.settings['max_channels']:
                raise ValueError('Maximum channel count reached.')
            self.slots = paths
            if self.manager.kind == 'mock':
                self.scope.configure(self.slots)
            self.persist()
        elif action == 'save_preset':
            name = data['name'].strip()
            if not name or len(name) > 80:
                raise ValueError('Enter a preset name (1–80 characters).')
            self.saved['presets'][name] = list(self.slots)
            self.persist()
        elif action == 'load_preset':
            self.slots = list(self.saved['presets'][data['name']])
            if self.manager.kind == 'mock':
                self.scope.configure(self.slots)
            self.persist()
        elif action == 'delete_preset':
            self.saved['presets'].pop(data['name'], None)
            self.persist()
        elif action == 'settings':
            settings = self.validate_settings(data)
            self.settings = settings
            self.blackbox.set_output_dir(self.settings.get('csv_dir', ''))
            self.firmware_revision += 1
            self.persist()
        elif action == 'transport_connect':
            kind = data.get('kind')
            if kind == 'mock':
                self.recorder.stop('已切换通信链路', wait=True)
                self.manager.connect('mock')
            elif kind == 'serial':
                config = SerialConfig.from_dict(data.get('config'))
                proxy_config = ProxyConfig.from_dict(data['proxy']) if data.get('proxy') is not None else None
                self.recorder.stop('已切换通信链路', wait=True)
                self.scope.stop_demo()
                self.scope.configure([])
                self.blackbox.configure_channels([])
                self.manager.connect('serial', config, proxy_config)
                self.serial_config = config
                self.transport_config = {**self.transport_config, 'serial': config.to_dict()}
                if proxy_config is not None:
                    self.proxy_config = proxy_config
                    self.transport_config['proxy'] = proxy_config.to_dict()
                self.persist()
            elif kind == 'tcp':
                config = TCPClientConfig.from_dict(data.get('config'))
                proxy_config = ProxyConfig.from_dict(data['proxy']) if data.get('proxy') is not None else self.proxy_config
                self.recorder.stop('已切换通信链路', wait=True)
                self.scope.stop_demo()
                self.scope.configure([])
                self.blackbox.configure_channels([])
                self.manager.connect('tcp', config, proxy_config)
                self.tcp_config = config
                self.proxy_config = proxy_config
                self.transport_config = {**self.transport_config, 'tcp': config.to_dict(),
                                         'proxy': proxy_config.to_dict()}
                self.persist()
            else:
                raise ValueError('Unknown transport type.')
        elif action == 'transport_disconnect':
            self.recorder.stop('已手动断开连接', wait=True)
            self.manager.disconnect()
        elif action == 'ignore_change':
            if not self.changed:
                raise ValueError('No firmware update to ignore.')
            self.ignored_active = bool(self.path and self.stamp)
            self.ignored_stamp = self._file_stamp(self.path) if self.ignored_active else None
            self.changed = False
        elif action == 'proxy_start':
            config = ProxyConfig.from_dict(data.get('config'))
            self.proxy_config = config
            self.manager.start_proxy(config)
            self.transport_config = {**self.transport_config, 'proxy': config.to_dict()}
            self.persist()
        elif action == 'proxy_stop':
            self.manager.stop_proxy()
        elif action in ('generate', 'send'):
            slots, fingerprint, options = self._frame()
            if action == 'send':
                if self.recorder.is_recording():
                    raise ValueError('CSV 录制进行中，已暂停下发新的槽位配置帧，请先停止录制。')
                if self.future:
                    raise ValueError('Wait for the current firmware parse to finish.')
                if self.stale_firmware:
                    raise ValueError('Last firmware parse failed; re-parse a valid .axf before sending.')
                if not self.changed and self.path and self.stamp:
                    self.changed = self._current_change()
                if self.changed:
                    raise ValueError('Firmware file changed; confirm or ignore the update before sending.')
                if not self.manager.send(slots, fingerprint, **options):
                    raise ValueError(self.manager.error or 'Transport is disconnected.')
                self.scope.configure(self.slots)
                self.blackbox.configure_channels(self.slots)
            else:
                self.manager.generate(slots, fingerprint, **options)
        else:
            raise ValueError('Unknown action.')
