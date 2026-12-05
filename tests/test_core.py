import json
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zlib

from telemetry.bridge import Bridge
from telemetry.protocol import ChannelSlot, crc16, decode, encode, in_ram
from telemetry.storage import Storage
from telemetry.parser import parse_firmware
from elf_fixture import build_elf


class ProtocolTests(unittest.TestCase):
    def test_modbus_reference_vector(self):
        self.assertEqual(crc16(b'123456789'), 0x4B37)

    def test_wire_layout_and_roundtrip(self):
        slots = [ChannelSlot(0x200014A0, 0), ChannelSlot(0x30000004, 3)]
        frame = encode(slots, 0xA3F812C0)
        self.assertEqual(frame[:-2].hex(), 'aa5501c012f8a302a0140020000400003003')
        self.assertEqual(len(frame), 20)
        self.assertEqual(frame[-2:], crc16(frame[:-2]).to_bytes(2, 'little'))
        self.assertEqual(decode(frame), (0xA3F812C0, slots))

    def test_ram_full_extent(self):
        self.assertTrue(in_ram(0x2001FFFC, 4))
        self.assertFalse(in_ram(0x2001FFFE, 4))
        self.assertFalse(in_ram(0x20020000, 1))

    def test_invalid_slots_and_frame(self):
        for slots in ([], [ChannelSlot(0x60000000, 0)], [ChannelSlot(0x20000000, 7)], [ChannelSlot(0x20000000, 0)] * 13):
            with self.assertRaises(ValueError):
                encode(slots, 0)
        valid = encode([ChannelSlot(0x20000000, 0)], 42)
        for malformed in (valid[:-1], valid + b'\0', valid[:-1] + bytes([valid[-1] ^ 1]), b'bad'):
            with self.assertRaises(ValueError):
                decode(malformed)

    def test_custom_header_and_ranges(self):
        options = dict(header=b'\x12\x34', ranges=[(0x1000, 0x1100)], max_channels=1)
        frame = encode([ChannelSlot(0x1000, 6)], 1, **options)
        self.assertEqual(decode(frame, **options)[0], 1)


class ApplicationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.store = Storage(Path(self.temp.name) / 'settings.json')
        self.bridge = Bridge(self.store)
        self.bridge.call('demo')

    def tearDown(self):
        self.bridge.close()
        self.temp.cleanup()

    def test_path_only_persistence_and_rebinding(self):
        path = 'g_imu.pitch_rad'
        self.bridge.call('favorite', {'path':path})
        self.bridge.call('save_preset', {'name':'test'})
        self.bridge.flush()
        data = json.loads(self.store.path.read_text(encoding='utf-8'))
        self.assertEqual(data['favorites'], [path])
        self.assertNotIn('address', json.dumps(data))
        self.bridge.firmware['symbols'][0]['address'] += 16
        frame = bytes.fromhex(self.bridge.call('state')['frame']['hex'])
        self.assertEqual(decode(frame)[1][0].address, 0x200014B0)
        self.bridge.firmware['symbols'].pop(0)
        result = self.bridge.call('state')
        self.assertIn(path, result['favorites'])
        self.assertIsNone(result['frame'])
        self.assertIn('Missing', result['frame_error'])

    def test_preset_order_and_mock_send(self):
        self.bridge.call('slots', {'paths':['g_system.state', 'g_imu.pitch_rad']})
        self.bridge.call('save_preset', {'name':'ordered'})
        self.bridge.call('slots', {'paths':[]})
        result = self.bridge.call('load_preset', {'name':'ordered'})
        self.assertEqual(result['slots'], ['g_system.state', 'g_imu.pitch_rad'])
        self.assertEqual(len(self.bridge.call('send')['logs']), 1)

    def test_settings_validation(self):
        result = self.bridge.call('settings', {'header':'AA', 'max_channels':0, 'ranges':[]})
        self.assertIn('request_error', result)
        self.assertEqual(self.bridge.settings['header'], 'AA55')

    def test_invalid_firmware_keeps_current_symbols(self):
        path = Path(self.temp.name) / 'bad.axf'
        path.write_bytes(b'not an elf')
        self.bridge.call('load', {'path':str(path)})
        for _ in range(100):
            result = self.bridge.call('state')
            if not result['loading']:
                break
            time.sleep(.01)
        self.assertTrue(result['error'])
        self.assertEqual(result['firmware']['name'], 'demo_stm32h7.axf')


class ParserTests(unittest.TestCase):
    def test_arm_dwarf_struct_array_typedef_fingerprint(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'fixture.axf'
            build_elf(path)
            result = parse_firmware(path)
            symbols = {s['path']:s for s in result['symbols']}
            self.assertEqual(result['fingerprint'], zlib.crc32(b'12345678901234567890'))
            self.assertEqual(result['fingerprint_source'], 'CRC32(g_telemetry_build_stamp)')
            self.assertEqual(symbols['g_imu.roll']['address'], 0x20000004)
            self.assertEqual(symbols['g_values[1][2]']['address'], 0x20000024)
            self.assertEqual(symbols['g_counter']['type_id'], 1)
            self.assertEqual(symbols['g_armed']['type'], 'bool')
            self.assertEqual(symbols['g_armed']['type_id'], 6)
            payload = encode([ChannelSlot(symbols['g_armed']['address'], 6)], result['fingerprint'])
            self.assertEqual(decode(payload)[1][0], ChannelSlot(0x20000034, 6))
            self.assertEqual(len(symbols), 10)
            self.assertEqual(result['warnings'], [])

    def test_file_watcher_and_async_load(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'fixture.axf'
            build_elf(path)
            bridge = Bridge(Storage(Path(directory) / 'settings.json'))
            try:
                bridge.watch_interval = 0.05
                bridge.watch_settle = 0.02
                bridge.call('load', {'path':str(path)})
                if bridge.future:
                    bridge.future.result(timeout=5)
                self.assertFalse(bridge.call('state')['loading'])
                path.write_bytes(path.read_bytes() + b'new build')
                deadline = time.time() + 3
                while time.time() < deadline and not bridge.changed:
                    time.sleep(0.02)
                self.assertTrue(bridge.changed)
                self.assertTrue(bridge.call('state')['changed'])
                ignored = bridge.call('ignore_change')
                self.assertFalse(ignored['changed'])
                time.sleep(0.2)
                self.assertFalse(bridge.changed)
                self.assertFalse(bridge.call('state')['changed'])

                path.write_bytes(path.read_bytes() + b'newer build')
                deadline = time.time() + 3
                while time.time() < deadline and not bridge.changed:
                    time.sleep(0.02)
                self.assertTrue(bridge.changed)
                self.assertIn('request_error', bridge.call('reload'))
                self.assertIn('request_error', bridge.call('load', {'path': str(path)}))
                self.assertNotIn('request_error', bridge.call('reload', {'confirmed': True}))
                if bridge.future:
                    bridge.future.result(timeout=5)
                result = bridge.call('state')
                self.assertFalse(result['changed'])
                self.assertEqual(result['firmware']['name'], 'fixture.axf')
            finally:
                bridge.close()

    def test_reload_while_axf_is_missing_rearms_watcher(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'fixture.axf'
            build_elf(path)
            original = path.read_bytes()
            bridge = Bridge(Storage(Path(directory) / 'settings.json'))
            try:
                bridge.watch_interval = 0.05
                bridge.watch_settle = 0.02
                bridge.call('load', {'path':str(path)})
                if bridge.future:
                    bridge.future.result(timeout=5)
                bridge.call('state')
                path.unlink()
                deadline = time.time() + 3
                while time.time() < deadline and not bridge.changed:
                    time.sleep(0.02)
                self.assertTrue(bridge.changed)
                result = bridge.call('reload', {'confirmed': True})
                self.assertFalse(result['changed'])
                self.assertIn('not available', result['error'])

                path.write_bytes(original + b'rebuilt')
                deadline = time.time() + 3
                while time.time() < deadline and not bridge.changed:
                    time.sleep(0.02)
                self.assertTrue(bridge.changed)
                result = bridge.call('reload', {'confirmed': True})
                self.assertNotIn('request_error', result)
                if bridge.future:
                    bridge.future.result(timeout=5)
                self.assertFalse(bridge.call('state')['changed'])
            finally:
                bridge.close()

    def test_parser_disk_cache_hits_and_invalidates_on_change(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / 'fixture.axf'
            cache_dir = root / 'cache'
            build_elf(path)
            first = parse_firmware(path, cache_dir=cache_dir)
            cache_files = list(cache_dir.glob('v*_*.json'))
            self.assertEqual(len(cache_files), 1)
            with patch('elftools.elf.elffile.ELFFile', side_effect=AssertionError('should hit disk cache')):
                second = parse_firmware(path, cache_dir=cache_dir)
            self.assertEqual(second, first)

            # Corrupt cache should gracefully fall back to full parse.
            cache_files[0].write_text('{bad json', encoding='utf-8')
            recovered = parse_firmware(path, cache_dir=cache_dir)
            self.assertEqual(recovered['symbols'], first['symbols'])

            # Modified firmware content creates a fresh cache entry instead of serving stale symbols.
            path.write_bytes(path.read_bytes() + b'extra')
            third = parse_firmware(path, cache_dir=cache_dir)
            self.assertEqual(third['fingerprint'], first['fingerprint'])
            self.assertEqual(len(list(cache_dir.glob('v*_*.json'))), 2)

    def test_state_poll_skips_unchanged_symbols_and_bumps_revision_on_settings(self):
        with tempfile.TemporaryDirectory() as directory:
            bridge = Bridge(Storage(Path(directory) / 'settings.json'))
            try:
                full = bridge.call('demo')
                rev = full['firmware']['revision']
                self.assertIn('symbols', full['firmware'])

                polled = bridge.call('state', {'firmware_revision': rev})
                self.assertTrue(polled['firmware']['symbols_unchanged'])
                self.assertEqual(polled['firmware']['revision'], rev)
                self.assertNotIn('symbols', polled['firmware'])

                updated = bridge.call('settings', {
                    'header': 'AA55',
                    'max_channels': 12,
                    'ranges': [[0x20000000, 0x20020000]],
                })
                self.assertGreater(updated['firmware']['revision'], rev)
                self.assertIn('symbols', updated['firmware'])

                stale_poll = bridge.call('state', {'firmware_revision': rev})
                self.assertIn('symbols', stale_poll['firmware'])
                self.assertNotIn('symbols_unchanged', stale_poll['firmware'])
            finally:
                bridge.close()

    def test_switching_axf_in_same_workspace_updates_firmware_path(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            first_path = root / 'Wheelleg_V2.0.axf'
            second_path = root / 'Wheelleg_V2.0_Gimbal.axf'
            build_elf(first_path)
            build_elf(second_path)
            bridge = Bridge(Storage(root / 'settings.json'))
            try:
                bridge.call('load', {'path': str(first_path)})
                if bridge.future:
                    bridge.future.result(timeout=5)
                loaded_first = bridge.call('state')
                self.assertEqual(loaded_first['workspace']['firmware_path'], str(first_path.resolve()))
                self.assertIsNone(loaded_first['workspace']['loading_firmware_path'])

                fake_webview = SimpleNamespace(FileDialog=SimpleNamespace(OPEN=10))
                bridge.window = SimpleNamespace(create_file_dialog=lambda *_, **__: [str(second_path)])
                with patch.dict(sys.modules, {'webview': fake_webview}):
                    browsing = bridge.call('browse')
                if browsing['loading']:
                    self.assertEqual(browsing['workspace']['loading_firmware_path'], str(second_path.resolve()))
                if bridge.future:
                    bridge.future.result(timeout=5)
                loaded_second = bridge.call('state')
                self.assertEqual(loaded_second['workspace']['firmware_path'], str(second_path.resolve()))
                self.assertIsNone(loaded_second['workspace']['loading_firmware_path'])
            finally:
                bridge.close()

    def test_keil_compressed_writable_section_expands_from_symtab(self):
        import struct
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'compressed.axf'
            build_elf(path)
            raw = bytearray(path.read_bytes())
            shoff = struct.unpack_from('<I', raw, 32)[0]
            # Truncate .data (section 4) sh_size to 16 bytes, leaving g_counter (0x20000030) and g_armed (0x20000034)
            # outside sh_addr + sh_size, while adding STT_OBJECT entries in .symtab (section 7) for section 4.
            data_sh_off = shoff + 4 * 40
            struct.pack_into('<I', raw, data_sh_off + 20, 16)

            strtab_sh_off = shoff + 6 * 40
            symtab_sh_off = shoff + 7 * 40
            str_off, str_sz = struct.unpack_from('<II', raw, strtab_sh_off + 16)
            sym_off, sym_sz = struct.unpack_from('<II', raw, symtab_sh_off + 16)

            extra_str = b'g_counter\0g_armed\0'
            new_str_off = len(raw)
            raw.extend(raw[str_off:str_off + str_sz] + extra_str)
            struct.pack_into('<II', raw, strtab_sh_off + 16, new_str_off, str_sz + len(extra_str))

            new_sym_off = len(raw)
            extra_syms = (
                struct.pack('<IIIBBH', str_sz, 0x20000030, 4, 0x11, 0, 4)
                + struct.pack('<IIIBBH', str_sz + len(b'g_counter\0'), 0x20000034, 1, 0x11, 0, 4)
            )
            raw.extend(raw[sym_off:sym_off + sym_sz] + extra_syms)
            struct.pack_into('<II', raw, symtab_sh_off + 16, new_sym_off, sym_sz + len(extra_syms))
            path.write_bytes(raw)

            result = parse_firmware(path)
            symbols = {s['path']: s for s in result['symbols']}
            self.assertIn('g_counter', symbols)
            self.assertIn('g_armed', symbols)
            self.assertEqual(symbols['g_counter']['address'], 0x20000030)
            self.assertEqual(symbols['g_armed']['address'], 0x20000034)


if __name__ == '__main__':
    unittest.main()
