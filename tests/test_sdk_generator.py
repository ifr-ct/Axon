import base64
import io
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

from telemetry.bridge import Bridge
from telemetry.protocol import ChannelSlot, crc16, encode
from telemetry.sdk_generator import (
    build_sdk_zip,
    export_sdk_directory,
    generate_sdk_files,
    validate_sdk_options,
)
from telemetry.storage import Storage


class SdkGeneratorTests(unittest.TestCase):
    def test_validate_and_generate_ports(self):
        for port, expected_macro in (
            ('bare_metal', '#define AXON_PORT_BARE_METAL        1'),
            ('freertos', '#define AXON_PORT_FREERTOS          1'),
            ('custom', '#define AXON_PORT_CUSTOM            1'),
        ):
            with self.subTest(port=port):
                files = generate_sdk_files({
                    'port': port,
                    'header': '1234',
                    'max_channels': 8,
                    'frame_timeout_ms': 400,
                    'rx_ring_size': 512,
                    'ram_regions': [{'name': 'DTCM */ bad', 'start': 0x20000000, 'end': 0x20020000}],
                    'include_justfloat': True,
                    'enable_cmd_reset': True,
                })
                expected_files = {
                    'axon_config.h', 'axon_telemetry.h', 'axon_telemetry.c',
                    'axon_build_stamp.c', 'README_AXON.md',
                }
                if port == 'custom':
                    expected_files.add('axon_port_user.h')
                self.assertEqual(set(files.keys()), expected_files)
                cfg = files['axon_config.h']
                self.assertIn(expected_macro, cfg)
                self.assertIn('#define AXON_FRAME_HEADER_0         0x12U', cfg)
                self.assertIn('#define AXON_FRAME_HEADER_1         0x34U', cfg)
                self.assertIn('#define AXON_MAX_CHANNELS           8U', cfg)
                self.assertIn('0x20000000UL, 0x2001FFFFUL', cfg)
                self.assertNotIn('*/ bad', cfg)
                self.assertNotIn('__get_PRIMASK', cfg)
                self.assertIn('__asm("primask")', cfg)
                self.assertIn('axon_pack_justfloat', files['axon_telemetry.h'])
                self.assertIn('axon_rx_push_at', files['axon_telemetry.h'])
                self.assertIn('Never call from an ISR', files['axon_telemetry.h'])
                self.assertIn('AXON_CMD_RESET_DEFAULT', files['axon_telemetry.c'])
                self.assertIn('AXON_BUILD_STAMP', files['axon_build_stamp.c'])
                self.assertIn('AXON_BUILD_STAMP_HEADER', files['axon_build_stamp.c'])
                self.assertIn('CMake', files['README_AXON.md'])
                self.assertIn('axon_stamp.force', files['README_AXON.md'])
                self.assertIn('切勿使用 `add_custom_command(... PRE_BUILD)`', files['README_AXON.md'])
                # Verify CMake snippet keeps literal quotes and \n escapes intact and avoids OBJECT_DEPENDS
                self.assertIn(
                    r'file(WRITE "${STAMP_OUT}" "#define AXON_BUILD_STAMP \"${_ts} ${_rnd}\"\n#include \"axon_build_stamp.c\"\n")',
                    files['README_AXON.md'],
                )
                self.assertIn('target_sources(your_firmware PRIVATE "${AXON_STAMP_C}")', files['README_AXON.md'])
                self.assertNotIn('OBJECT_DEPENDS "${', files['README_AXON.md'])
                self.assertIn('Makefile', files['README_AXON.md'])
                self.assertIn('IAR', files['README_AXON.md'])
                self.assertIn('严禁在 UART/DMA ISR 中直接调用', files['README_AXON.md'])

    def test_end_at_4gb_boundary_and_invalid_options(self):
        cfg = validate_sdk_options({
            'ram_regions': [{'name': 'HIGH', 'start': 0xFFFFF000, 'end': 0x100000000}],
        })
        self.assertEqual(cfg['ram_regions'][0]['end'], 0x100000000)
        files = generate_sdk_files(cfg)
        self.assertIn('{ 0xFFFFF000UL, 0xFFFFFFFFUL }', files['axon_config.h'])

        bad_cases = [
            {'port': 'rt_thread'},
            {'header': 'AA'},
            {'header': 'ZZZZ'},
            {'max_channels': 0},
            {'max_channels': 256},
            {'max_channels': True},
            {'frame_timeout_ms': 10},
            {'rx_ring_size': 300},
            {'max_channels': 30, 'rx_ring_size': 128},
            {'ram_regions': []},
            {'ram_regions': [{'name': 'bad', 'start': 0x20000000, 'end': 0x20000000}]},
            {'ram_regions': [{'name': 'bad', 'start': 0, 'end': 0x100000001}]},
            {'include_justfloat': 'yes'},
        ]
        for bad in bad_cases:
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    validate_sdk_options(bad)

    def test_zip_and_directory_export(self):
        files = generate_sdk_files()
        raw_zip = build_sdk_zip(files)
        with zipfile.ZipFile(io.BytesIO(raw_zip), 'r') as zf:
            names = set(zf.namelist())
            self.assertEqual(names, {f'axon/{k}' for k in files})
            for name, content in files.items():
                self.assertEqual(zf.read(f'axon/{name}').decode('utf-8'), content)

        with tempfile.TemporaryDirectory() as directory:
            out_dir = export_sdk_directory(files, directory)
            self.assertEqual(out_dir.name, 'axon')
            for name, content in files.items():
                self.assertEqual((out_dir / name).read_text(encoding='utf-8'), content)

        # Custom RTOS mode must preserve user-edited axon_port_user.h across re-exports
        with tempfile.TemporaryDirectory() as directory:
            custom_files = generate_sdk_files({'port': 'custom', 'header': 'AA55'})
            out_dir = export_sdk_directory(custom_files, directory)
            user_port = out_dir / 'axon_port_user.h'
            custom_lock = '#define AXON_LOCK_DECLARE() int my_lock = 0\n#define AXON_LOCK_ENTER() (void)my_lock\n#define AXON_LOCK_EXIT() (void)my_lock\n'
            user_port.write_text(custom_lock, encoding='utf-8')
            updated_files = generate_sdk_files({'port': 'custom', 'header': 'BB66'})
            export_sdk_directory(updated_files, directory)
            self.assertEqual(user_port.read_text(encoding='utf-8'), custom_lock)
            self.assertIn('0xBBU', (out_dir / 'axon_config.h').read_text(encoding='utf-8'))

    def test_bridge_sdk_actions_and_optional_sync(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bridge = Bridge(Storage(config_dir=root / 'cfg'))
            try:
                gen = bridge.call('sdk_generate', {
                    'port': 'freertos',
                    'ram_regions': [{'name': 'SRAM', 'start': 0x20000000, 'end': 0x20010000}],
                })
                self.assertNotIn('request_error', gen)
                self.assertIn('axon_telemetry.c', gen['files'])
                self.assertFalse(bridge.dirty)
                self.assertEqual(bridge.settings['ranges'], [[0x20000000, 0x20020000], [0x24000000, 0x24080000], [0x30000000, 0x30048000]])

                zip_res = bridge.call('sdk_export_zip', {'port': 'bare_metal'})
                raw = base64.b64decode(zip_res['data_base64'])
                with zipfile.ZipFile(io.BytesIO(raw), 'r') as zf:
                    self.assertIn('axon/axon_config.h', zf.namelist())

                # Verify SDK actions dispatch through Bridge._action per repository convention
                direct = bridge._action('sdk_generate', {'port': 'bare_metal'})
                self.assertIn('axon_config.h', direct['files'])

                export_res = bridge.call('sdk_export_dir', {
                    'directory': str(root / 'fw'),
                    'port': 'custom',
                    'ram_regions': [{'name': 'DTCM', 'start': 0x20000000, 'end': 0x20008000}],
                    'sync_workspace_ram': True,
                })
                self.assertEqual(export_res['file_count'], 6)
                self.assertEqual(export_res['preserved'], [])
                self.assertTrue((root / 'fw' / 'axon' / 'axon_telemetry.c').is_file())
                self.assertEqual(bridge.settings['ranges'], [[0x20000000, 0x20008000]])
                self.assertTrue(bridge.dirty)

                # Re-exporting custom mode preserves axon_port_user.h and reports it
                port_user = root / 'fw' / 'axon' / 'axon_port_user.h'
                port_user.write_text('/* custom rtos lock */\n', encoding='utf-8')
                re_export = bridge.call('sdk_export_dir', {
                    'directory': str(root / 'fw'),
                    'port': 'custom',
                    'ram_regions': [{'name': 'DTCM', 'start': 0x20000000, 'end': 0x20008000}],
                })
                self.assertEqual(re_export['preserved'], ['axon_port_user.h'])
                self.assertEqual(port_user.read_text(encoding='utf-8'), '/* custom rtos lock */\n')

                # Native folder dialog cancel path
                fake_webview = SimpleNamespace(FileDialog=SimpleNamespace(FOLDER=30))
                bridge.window = SimpleNamespace(create_file_dialog=lambda *_, **__: ())
                with patch.dict('sys.modules', {'webview': fake_webview}):
                    cancelled = bridge.call('sdk_export_dir', {'port': 'bare_metal'})
                self.assertTrue(cancelled['cancelled'])
            finally:
                bridge.close()

    def test_c99_real_gcc_compilation_and_protocol_end_to_end(self):
        gcc = shutil.which('gcc')
        if not gcc:
            self.skipTest('gcc not available on PATH')

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            sdk_dir = export_sdk_directory(
                generate_sdk_files({
                    'port': 'bare_metal',
                    'header': 'AA55',
                    'max_channels': 12,
                    'frame_timeout_ms': 500,
                    'rx_ring_size': 256,
                    'ram_regions': [{'name': 'TEST_SRAM', 'start': 0x20000000, 'end': 0x20001000}],
                    'include_justfloat': True,
                    'enable_cmd_reset': True,
                    'allow_zero_fingerprint': False,
                    'strict_alignment': True,
                }),
                root / 'sdk',
            )

            # Custom RTOS mode MUST fail-closed without lock macros in axon_port_user.h
            custom_dir = export_sdk_directory(
                generate_sdk_files({
                    'port': 'custom',
                    'max_channels': 255,
                    'rx_ring_size': 2048,
                    'ram_regions': [{'name': 'TEST_SRAM', 'start': 0x20000000, 'end': 0x20001000}],
                }),
                root / 'sdk_custom',
            )
            custom_fail = subprocess.run(
                [gcc, '-std=c99', '-Wall', '-Wextra', '-Werror', '-I', str(custom_dir),
                 '-c', str(custom_dir / 'axon_telemetry.c'), '-o', str(root / 'custom_fail.o')],
                capture_output=True, text=True,
            )
            self.assertNotEqual(custom_fail.returncode, 0, 'custom port without lock macros should fail compilation')
            self.assertIn('AXON_PORT_CUSTOM requires', custom_fail.stderr)

            # Providing custom RTOS lock macros in axon_port_user.h compiles cleanly even at 255 channels
            (custom_dir / 'axon_port_user.h').write_text(
                '#ifndef AXON_PORT_USER_H\n#define AXON_PORT_USER_H\n'
                '#define AXON_LOCK_DECLARE() uint32_t custom_irq_ = 0U\n'
                '#define AXON_LOCK_ENTER() do { custom_irq_ = 1U; } while (0)\n'
                '#define AXON_LOCK_EXIT() do { (void)custom_irq_; } while (0)\n'
                '#endif\n',
                encoding='utf-8',
            )
            custom_compile = subprocess.run(
                [gcc, '-std=c99', '-Wall', '-Wextra', '-Werror', '-I', str(custom_dir),
                 '-c', str(custom_dir / 'axon_telemetry.c'), '-o', str(root / 'custom_255.o')],
                capture_output=True, text=True,
            )
            self.assertEqual(custom_compile.returncode, 0, custom_compile.stderr)

            # Bare-metal 255 channels strict GCC compile check (-Werror=type-limits)
            bm255_dir = export_sdk_directory(
                generate_sdk_files({
                    'port': 'bare_metal',
                    'max_channels': 255,
                    'rx_ring_size': 2048,
                    'ram_regions': [{'name': 'TEST_SRAM', 'start': 0x20000000, 'end': 0x20001000}],
                }),
                root / 'sdk_bm255',
            )
            bm255_compile = subprocess.run(
                [gcc, '-std=c99', '-Wall', '-Wextra', '-Werror', '-I', str(bm255_dir),
                 '-c', str(bm255_dir / 'axon_telemetry.c'), '-o', str(root / 'bm_255.o')],
                capture_output=True, text=True,
            )
            self.assertEqual(bm255_compile.returncode, 0, bm255_compile.stderr)

            # FreeRTOS 255 channels strict GCC compile check with stub FreeRTOS headers
            frtos_dir = export_sdk_directory(
                generate_sdk_files({
                    'port': 'freertos',
                    'max_channels': 255,
                    'rx_ring_size': 2048,
                    'ram_regions': [{'name': 'TEST_SRAM', 'start': 0x20000000, 'end': 0x20001000}],
                }),
                root / 'sdk_frtos255',
            )
            (frtos_dir / 'FreeRTOS.h').write_text('/* stub */\n', encoding='utf-8')
            (frtos_dir / 'task.h').write_text(
                'static inline void taskENTER_CRITICAL(void) {}\n'
                'static inline void taskEXIT_CRITICAL(void) {}\n',
                encoding='utf-8',
            )
            frtos_compile = subprocess.run(
                [gcc, '-std=c99', '-Wall', '-Wextra', '-Werror', '-I', str(frtos_dir),
                 '-c', str(frtos_dir / 'axon_telemetry.c'), '-o', str(root / 'frtos_255.o')],
                capture_output=True, text=True,
            )
            self.assertEqual(frtos_compile.returncode, 0, frtos_compile.stderr)

            # Verify -DAXON_BUILD_STAMP and -DAXON_BUILD_STAMP_HEADER overrides compile cleanly
            stamp_compile = subprocess.run(
                [gcc, '-std=c99', '-Wall', '-Wextra', '-Werror', '-I', str(sdk_dir),
                 '-DAXON_BUILD_STAMP="build-override-42"',
                 '-c', str(sdk_dir / 'axon_build_stamp.c'), '-o', str(root / 'stamp_override.o')],
                capture_output=True, text=True,
            )
            self.assertEqual(stamp_compile.returncode, 0, stamp_compile.stderr)

            (root / 'axon_stamp.h').write_text('#define AXON_BUILD_STAMP "cmake-ninja-build-99"\n', encoding='utf-8')
            header_stamp_compile = subprocess.run(
                [gcc, '-std=c99', '-Wall', '-Wextra', '-Werror', '-I', str(sdk_dir), '-I', str(root),
                 '-DAXON_BUILD_STAMP_HEADER="axon_stamp.h"',
                 '-c', str(sdk_dir / 'axon_build_stamp.c'), '-o', str(root / 'stamp_header.o')],
                capture_output=True, text=True,
            )
            self.assertEqual(header_stamp_compile.returncode, 0, header_stamp_compile.stderr)

            # Verify generated CMake wrapper pattern (#define AXON_BUILD_STAMP + #include "axon_build_stamp.c") compiles cleanly
            gen_wrapper = root / 'axon_build_stamp_gen.c'
            gen_wrapper.write_text(
                '#define AXON_BUILD_STAMP "2026-11-30 01:25:00 a9B3xZ"\n#include "axon_build_stamp.c"\n',
                encoding='utf-8',
            )
            wrapper_compile = subprocess.run(
                [gcc, '-std=c99', '-Wall', '-Wextra', '-Werror', '-I', str(sdk_dir),
                 '-c', str(gen_wrapper), '-o', str(root / 'stamp_wrapper.o')],
                capture_output=True, text=True,
            )
            self.assertEqual(wrapper_compile.returncode, 0, wrapper_compile.stderr)

            # Verify frontend debounce invalidates in-flight sdkSeq to prevent stale copy re-enable
            app_js = Path('web/app.js').read_text(encoding='utf-8')
            sched_idx = app_js.index('function scheduleSdkRefresh()')
            sched_body = app_js[sched_idx:app_js.index('}', sched_idx) + 1]
            self.assertIn('sdkSeq', sched_body)
            self.assertIn('setSdkExportEnabled(false)', sched_body)

            (sdk_dir / 'test_map.h').write_text(
                '#include <stdint.h>\n'
                'extern uint8_t g_axon_test_ram[4096];\n'
                '#define AXON_ADDR_TO_PTR(addr32) ((const void *)(g_axon_test_ram + ((addr32) - 0x20000000U)))\n',
                encoding='utf-8',
            )

            harness_src = r'''
#include <assert.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "axon_telemetry.h"

uint8_t g_axon_test_ram[4096];

static void put_f32(uint32_t off, float v) { memcpy(&g_axon_test_ram[off], &v, 4); }
static void put_i32(uint32_t off, int32_t v) { memcpy(&g_axon_test_ram[off], &v, 4); }
static void put_u32(uint32_t off, uint32_t v) { memcpy(&g_axon_test_ram[off], &v, 4); }
static void put_i16(uint32_t off, int16_t v) { memcpy(&g_axon_test_ram[off], &v, 2); }
static void put_u16(uint32_t off, uint16_t v) { memcpy(&g_axon_test_ram[off], &v, 2); }

static size_t read_hex_arg(const char *hex, uint8_t *out) {
    size_t n = strlen(hex) / 2U;
    for (size_t i = 0; i < n; ++i) {
        unsigned int b = 0;
        sscanf(hex + i * 2U, "%02x", &b);
        out[i] = (uint8_t)b;
    }
    return n;
}

int main(int argc, char **argv) {
    assert(argc == 8);
    assert(axon_crc16_modbus((const uint8_t *)"123456789", 9U) == 0x4B37U);

    put_f32(0x00U, 1.5f);
    put_i32(0x04U, -42);
    put_u32(0x08U, 1000U);
    put_i16(0x0CU, -123);
    put_u16(0x0EU, 456U);
    g_axon_test_ram[0x10U] = (uint8_t)(int8_t)-7;
    g_axon_test_ram[0x11U] = 1U;

    axon_ctx_t ctx;
    axon_init(&ctx, 0U);
    uint32_t fp = ctx.stats.fw_fingerprint;
    printf("FP=%08X\n", (unsigned)fp);

    uint8_t valid1[128], bad_crc[128], bad_ram[128], unaligned[128], bad_n0[128], reset_frame[128], short_frame[128];
    size_t l_valid1 = read_hex_arg(argv[1], valid1);
    size_t l_bad_crc = read_hex_arg(argv[2], bad_crc);
    size_t l_bad_ram = read_hex_arg(argv[3], bad_ram);
    size_t l_unaligned = read_hex_arg(argv[4], unaligned);
    size_t l_bad_n0 = read_hex_arg(argv[5], bad_n0);
    size_t l_reset = read_hex_arg(argv[6], reset_frame);
    size_t l_short = read_hex_arg(argv[7], short_frame);

    /* Patch real firmware fingerprint into frames that expect matching fingerprint + fix CRC */
    uint8_t *to_patch[6] = { valid1, bad_ram, unaligned, bad_n0, reset_frame, short_frame };
    size_t lens[6] = { l_valid1, l_bad_ram, l_unaligned, l_bad_n0, l_reset, l_short };
    for (int k = 0; k < 6; ++k) {
        to_patch[k][3] = (uint8_t)(fp & 0xFFU);
        to_patch[k][4] = (uint8_t)((fp >> 8U) & 0xFFU);
        to_patch[k][5] = (uint8_t)((fp >> 16U) & 0xFFU);
        to_patch[k][6] = (uint8_t)((fp >> 24U) & 0xFFU);
        uint16_t crc = axon_crc16_modbus(to_patch[k], lens[k] - 2U);
        to_patch[k][lens[k] - 2U] = (uint8_t)(crc & 0xFFU);
        to_patch[k][lens[k] - 1U] = (uint8_t)((crc >> 8U) & 0xFFU);
    }

    /* 1. Leading noise + orphan 0xAA + 1-byte chunked valid frame */
    uint8_t noise[4] = { 0x11U, 0x22U, 0x33U, 0xAAU };
    axon_rx_push(&ctx, noise, 4U);
    assert(axon_poll(&ctx, 10U) == 0U);
    assert(ctx.frame_len == 1U && ctx.frame_buf[0] == 0xAAU); /* orphan 0xAA preserved */
    axon_rx_push(&ctx, (const uint8_t *)"\x99", 1U); /* breaks orphan */
    assert(axon_poll(&ctx, 20U) == 0U);

    for (size_t i = 0; i < l_valid1; ++i) {
        axon_rx_push(&ctx, &valid1[i], 1U);
        axon_poll(&ctx, (uint32_t)(30U + i * 5U));
    }
    assert(ctx.stats.frames_ok == 1U);
    assert(ctx.stats.active_channels == 8U);

    float vals[AXON_MAX_CHANNELS];
    size_t n = axon_sample_floats(&ctx, vals, AXON_MAX_CHANNELS);
    assert(n == 8U);
    assert(fabsf(vals[0] - 1.5f) < 1e-6f);
    assert(fabsf(vals[1] - (-42.0f)) < 1e-6f);
    assert(fabsf(vals[2] - 1000.0f) < 1e-6f);
    assert(fabsf(vals[3] - (-123.0f)) < 1e-6f);
    assert(fabsf(vals[4] - 456.0f) < 1e-6f);
    assert(fabsf(vals[5] - (-7.0f)) < 1e-6f);
    assert(fabsf(vals[6] - 1.0f) < 1e-6f);
    assert(fabsf(vals[7] - 1.5f) < 1e-6f); /* duplicate address slot preserved! */

    uint8_t jf[64];
    size_t jf_len = axon_pack_justfloat(vals, n, jf, sizeof(jf));
    assert(jf_len == 8U * 4U + 4U);
    assert(jf[jf_len - 4U] == 0x00U && jf[jf_len - 3U] == 0x00U &&
           jf[jf_len - 2U] == 0x80U && jf[jf_len - 1U] == 0x7FU);

    /* 2. Bad CRC, bad RAM, unaligned, N=0 must ALL preserve previous 8 active channels */
    assert(axon_apply_frame(&ctx, bad_crc, l_bad_crc) == AXON_ERR_CRC);
    assert(axon_apply_frame(&ctx, bad_ram, l_bad_ram) == AXON_ERR_RAM);
    assert(axon_apply_frame(&ctx, unaligned, l_unaligned) == AXON_ERR_ALIGN);
    assert(axon_apply_frame(&ctx, bad_n0, l_bad_n0) == AXON_ERR_LEN);
    assert(axon_sample_floats(&ctx, vals, AXON_MAX_CHANNELS) == 8U);

    /* 3. Timeout discards partial frame and recovers on next frame */
    axon_rx_push(&ctx, valid1, 6U);
    axon_poll(&ctx, 1000U);
    assert(ctx.frame_len == 6U);
    axon_rx_push(&ctx, valid1, l_valid1);
    assert(axon_poll(&ctx, 1600U) == 1U); /* gap 600ms > 500ms */
    assert(ctx.stats.frames_ok == 2U);

    /* 3b. Late poll after timely RX (with axon_rx_push_at): tail arrives at +100ms, polled at +700ms */
    axon_rx_push_at(&ctx, short_frame, 6U, 2000U);
    assert(axon_poll(&ctx, 2000U) == 0U);
    assert(ctx.frame_len == 6U);
    axon_rx_push_at(&ctx, short_frame + 6U, l_short - 6U, 2100U);
    assert(axon_poll(&ctx, 2700U) == 1U);
    assert(ctx.stats.frames_ok == 3U);
    assert(ctx.stats.active_channels == 1U);

    /* 3c. Timed-out split frame (601ms > 500ms) WITH poll between chunks must NOT be stitched */
    axon_rx_push_at(&ctx, valid1, 10U, 3000U);
    assert(axon_poll(&ctx, 3000U) == 0U);
    assert(ctx.frame_len == 10U);
    axon_rx_push_at(&ctx, valid1 + 10U, l_valid1 - 10U, 3601U);
    assert(axon_poll(&ctx, 3601U) == 0U);
    assert(ctx.frame_len == 0U);
    assert(ctx.stats.frames_ok == 3U);

    /* 3c2. Timed-out split frame (601ms > 500ms) WITHOUT poll between chunks must NOT be stitched */
    axon_rx_push_at(&ctx, valid1, 10U, 3800U);
    axon_rx_push_at(&ctx, valid1 + 10U, l_valid1 - 10U, 4401U);
    assert(axon_poll(&ctx, 4401U) == 0U);
    assert(ctx.frame_len == 0U);
    assert(ctx.stats.frames_ok == 3U);

    /* 3c3. Non-timestamped axon_rx_push with 601ms poll gap must NOT stitch stale prefix */
    axon_rx_push(&ctx, valid1, 10U);
    assert(axon_poll(&ctx, 4600U) == 0U);
    axon_rx_push(&ctx, valid1 + 10U, l_valid1 - 10U);
    assert(axon_poll(&ctx, 5201U) == 0U);
    assert(ctx.frame_len == 0U);
    assert(ctx.stats.frames_ok == 3U);

    /* 3c4. Unpolled ring gap rescues trailing valid short frame before gap AND decodes frame after gap */
    axon_rx_push_at(&ctx, valid1, 15U, 5500U);
    axon_rx_push_at(&ctx, short_frame, l_short, 5510U);
    axon_rx_push_at(&ctx, short_frame, l_short, 6111U); /* 601ms after 5510ms */
    assert(axon_poll(&ctx, 6111U) == 2U);
    assert(ctx.frame_len == 0U);
    assert(ctx.stats.frames_ok == 5U);

    /* 3d. Multi-chunk timely RX with delayed intermediate poll (axon_rx_push_at tracks RX time) */
    axon_rx_push_at(&ctx, short_frame, 5U, 7000U);
    assert(axon_poll(&ctx, 7000U) == 0U);
    axon_rx_push_at(&ctx, short_frame + 5U, 5U, 7350U);
    assert(axon_poll(&ctx, 7650U) == 0U); /* 7650 - 7000 > 500, but chunk 2 arrived at 7350 (gap 350ms, idle 300ms) */
    assert(ctx.frame_len == 10U);
    axon_rx_push_at(&ctx, short_frame + 10U, l_short - 10U, 7750U);
    assert(axon_poll(&ctx, 7760U) == 1U);
    assert(ctx.stats.frames_ok == 6U);
    assert(ctx.stats.active_channels == 1U);

    /* 3e. Truncated long frame (N=8, expects 50B) + immediate complete short frame (N=1, 15B):
     * timeout must resync and decode the trailing complete short frame rather than wiping frame_buf. */
    axon_rx_push_at(&ctx, valid1, 15U, 8000U);
    axon_rx_push_at(&ctx, short_frame, l_short, 8010U);
    assert(axon_poll(&ctx, 8020U) == 0U); /* waiting for 50B of truncated N=8 frame */
    assert(ctx.frame_len == (uint16_t)(15U + l_short));
    assert(axon_poll(&ctx, 8600U) == 1U); /* timeout resync rescues trailing short_frame! */
    assert(ctx.frame_len == 0U);
    assert(ctx.stats.frames_ok == 7U);
    assert(ctx.stats.active_channels == 1U);

    /* 3f. Truncated long frame (8B with N=8) followed after timeout by complete short frame (15B) */
    axon_rx_push_at(&ctx, valid1, 8U, 9000U);
    assert(axon_poll(&ctx, 9000U) == 0U);
    assert(ctx.frame_len == 8U);
    axon_rx_push_at(&ctx, short_frame, l_short, 9600U);
    assert(axon_poll(&ctx, 9600U) == 1U);
    assert(ctx.frame_len == 0U);
    assert(ctx.stats.frames_ok == 8U);

    /* 4. Cmd=0x00 reset */
    assert(axon_apply_frame(&ctx, reset_frame, l_reset) == AXON_ERR_NONE);
    assert(axon_sample_floats(&ctx, vals, AXON_MAX_CHANNELS) == 0U);
    printf("ALL_C99_PASS\n");
    return 0;
}
'''
            harness_path = root / 'test_harness.c'
            harness_path.write_text(harness_src, encoding='utf-8')
            exe_path = root / 'test_runner.exe'

            compile_res = subprocess.run(
                [
                    gcc, '-std=c99', '-Wall', '-Wextra', '-Werror',
                    '-I', str(sdk_dir),
                    '-include', str(sdk_dir / 'test_map.h'),
                    str(harness_path),
                    str(sdk_dir / 'axon_telemetry.c'),
                    str(sdk_dir / 'axon_build_stamp.c'),
                    '-o', str(exe_path),
                ],
                capture_output=True, text=True,
            )
            self.assertEqual(compile_res.returncode, 0, compile_res.stderr)

            # Build real frames with Python encoder (using temporary 0 fingerprint; C patches build stamp FP)
            valid1 = encode([
                ChannelSlot(0x20000000, 0),
                ChannelSlot(0x20000004, 1),
                ChannelSlot(0x20000008, 2),
                ChannelSlot(0x2000000C, 3),
                ChannelSlot(0x2000000E, 4),
                ChannelSlot(0x20000010, 5),
                ChannelSlot(0x20000011, 6),
                ChannelSlot(0x20000000, 0),  # duplicate address slot
            ], 0, ranges=[(0x20000000, 0x20001000)])
            bad_crc = valid1[:-1] + bytes([valid1[-1] ^ 0xFF])
            bad_ram = encode([ChannelSlot(0x20000FFE, 0)], 0, ranges=[(0x20000000, 0x20010000)])
            unaligned = encode([ChannelSlot(0x20000001, 0)], 0, ranges=[(0x20000000, 0x20001000)])
            bad_n0_body = b'\xaa\x55\x01\x00\x00\x00\x00\x00'
            bad_n0 = bad_n0_body + struct.pack('<H', crc16(bad_n0_body))
            reset_body = b'\xaa\x55\x00\x00\x00\x00\x00'
            reset_frame = reset_body + struct.pack('<H', crc16(reset_body))
            short_frame = encode([ChannelSlot(0x20000000, 0)], 0, ranges=[(0x20000000, 0x20001000)])

            run_res = subprocess.run(
                [str(exe_path), valid1.hex(), bad_crc.hex(), bad_ram.hex(),
                 unaligned.hex(), bad_n0.hex(), reset_frame.hex(), short_frame.hex()],
                capture_output=True, text=True,
            )
            self.assertEqual(run_res.returncode, 0, run_res.stderr + '\n' + run_res.stdout)
            self.assertIn('ALL_C99_PASS', run_res.stdout)


if __name__ == '__main__':
    unittest.main()
