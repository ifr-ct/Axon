"""Generate standalone C99 embedded firmware libraries for Axon telemetry."""
import io
import os
from pathlib import Path
import re
import tempfile
import zipfile

from .protocol import RAM_RANGES

VALID_PORTS = ('bare_metal', 'freertos', 'custom')
VALID_RING_SIZES = (128, 256, 512, 1024, 2048)
PRESERVE_EXISTING_FILES = frozenset({'axon_port_user.h'})
PORT_LABELS = {
    'bare_metal': '裸机 (Bare-metal · PRIMASK)',
    'freertos': 'FreeRTOS (taskENTER_CRITICAL)',
    'custom': '自定义 RTOS 临界区宏',
}


def _sanitize_comment(text: str, fallback: str) -> str:
    cleaned = re.sub(r'[\r\n\t\x00-\x1f\x7f]+', ' ', str(text or '')).strip()
    cleaned = cleaned.replace('*/', '* /').replace('/*', '/ *')
    return cleaned[:40] if cleaned else fallback


def _format_size(byte_count: int) -> str:
    if byte_count >= 1024 * 1024 and byte_count % (1024 * 1024) == 0:
        return f'{byte_count // (1024 * 1024)} MB'
    if byte_count >= 1024 and byte_count % 1024 == 0:
        return f'{byte_count // 1024} KB'
    return f'{byte_count} B'


def validate_sdk_options(options: dict | None, fallback_settings: dict | None = None) -> dict:
    opts = dict(options or {})
    defaults = fallback_settings or {'header': 'AA55', 'max_channels': 12, 'ranges': RAM_RANGES}

    port = opts.get('port', 'bare_metal')
    if port not in VALID_PORTS:
        raise ValueError('Unsupported target runtime port (choose bare_metal, freertos, or custom).')

    raw_header = str(opts.get('header', defaults.get('header', 'AA55'))).replace(' ', '').strip()
    try:
        header_bytes = bytes.fromhex(raw_header)
    except ValueError as error:
        raise ValueError('Frame header must be 2 bytes of hex (e.g. AA55).') from error
    if len(header_bytes) != 2:
        raise ValueError('Frame header must be exactly 2 bytes (4 hex digits).')
    header = header_bytes.hex().upper()

    max_channels = opts.get('max_channels', defaults.get('max_channels', 12))
    if type(max_channels) is not int or not 1 <= max_channels <= 255:
        raise ValueError('Maximum channels must be an integer between 1 and 255.')

    frame_timeout_ms = opts.get('frame_timeout_ms', 500)
    if type(frame_timeout_ms) is not int or not 50 <= frame_timeout_ms <= 10000:
        raise ValueError('Frame timeout must be an integer between 50 and 10000 ms.')

    rx_ring_size = opts.get('rx_ring_size', 256)
    if type(rx_ring_size) is not int or rx_ring_size not in VALID_RING_SIZES:
        raise ValueError('RX ring buffer size must be one of 128, 256, 512, 1024, or 2048.')
    min_frame_need = max(15, 10 + 5 * max_channels)
    if rx_ring_size < min_frame_need:
        raise ValueError(f'RX ring buffer ({rx_ring_size} B) must be >= {min_frame_need} B for {max_channels} channels.')

    raw_regions = opts.get('ram_regions')
    if raw_regions is None:
        raw_regions = [{'name': f'RAM_{idx}', 'start': a, 'end': b}
                       for idx, (a, b) in enumerate(defaults.get('ranges', RAM_RANGES))]
    if not isinstance(raw_regions, list) or not raw_regions:
        raise ValueError('Provide at least one valid half-open RAM region [start, end).')

    ram_regions = []
    for idx, entry in enumerate(raw_regions):
        if not isinstance(entry, dict):
            raise ValueError('Each RAM region must be an object with start and end.')
        start = entry.get('start')
        end = entry.get('end')
        if type(start) is not int or type(end) is not int or not 0 <= start < end <= 0x100000000:
            raise ValueError(f'Invalid RAM region at row {idx + 1}: require 0 <= start < end <= 0x100000000.')
        ram_regions.append({
            'name': _sanitize_comment(entry.get('name', ''), f'RAM_{idx}'),
            'start': start,
            'end': end,
        })

    flags = {}
    for key, default_val in (
        ('include_justfloat', True),
        ('enable_cmd_reset', False),
        ('allow_zero_fingerprint', False),
        ('strict_alignment', False),
    ):
        value = opts.get(key, default_val)
        if type(value) is not bool:
            raise ValueError(f'{key} must be a boolean.')
        flags[key] = value

    return {
        'port': port,
        'header': header,
        'max_channels': max_channels,
        'frame_timeout_ms': frame_timeout_ms,
        'rx_ring_size': rx_ring_size,
        'ram_regions': ram_regions,
        **flags,
    }


def _render_config_h(cfg: dict) -> str:
    h0 = int(cfg['header'][:2], 16)
    h1 = int(cfg['header'][2:], 16)
    region_lines = []
    for region in cfg['ram_regions']:
        last = region['end'] - 1
        span = _format_size(region['end'] - region['start'])
        region_lines.append(
            f'    {{ 0x{region["start"]:08X}UL, 0x{last:08X}UL }}, '
            f'/* {region["name"]}: [0x{region["start"]:08X}, 0x{region["end"]:08X}) ({span}) */'
        )
    regions_macro = ' \\\n'.join(region_lines)

    port_bare = 1 if cfg['port'] == 'bare_metal' else 0
    port_freertos = 1 if cfg['port'] == 'freertos' else 0
    port_custom = 1 if cfg['port'] == 'custom' else 0

    return f'''#ifndef AXON_CONFIG_H
#define AXON_CONFIG_H

#include <stdint.h>

/* Protocol parameters (generated by Axon SDK Generator) */
#define AXON_FRAME_HEADER_0         0x{h0:02X}U
#define AXON_FRAME_HEADER_1         0x{h1:02X}U
#define AXON_MAX_CHANNELS           {cfg['max_channels']}U
#define AXON_FRAME_TIMEOUT_MS       {cfg['frame_timeout_ms']}U
#define AXON_RX_RING_SIZE           {cfg['rx_ring_size']}U

/* Optional behavior flags */
#define AXON_INCLUDE_JUSTFLOAT      {1 if cfg['include_justfloat'] else 0}
#define AXON_ENABLE_CMD_RESET       {1 if cfg['enable_cmd_reset'] else 0}
#define AXON_ALLOW_ZERO_FINGERPRINT {1 if cfg['allow_zero_fingerprint'] else 0}
#define AXON_STRICT_ALIGNMENT       {1 if cfg['strict_alignment'] else 0}

/* Target concurrency adaptation (exactly one selected) */
#define AXON_PORT_BARE_METAL        {port_bare}
#define AXON_PORT_FREERTOS          {port_freertos}
#define AXON_PORT_CUSTOM            {port_custom}

#if AXON_PORT_FREERTOS
#include "FreeRTOS.h"
#include "task.h"
#define AXON_LOCK_DECLARE() (void)0
#define AXON_LOCK_ENTER()   taskENTER_CRITICAL()
#define AXON_LOCK_EXIT()    taskEXIT_CRITICAL()
#elif AXON_PORT_BARE_METAL
#if defined(__CC_ARM)
static __inline uint32_t axon_read_primask_(void) {{
    register uint32_t reg_primask __asm("primask");
    return reg_primask;
}}
static __inline void axon_write_primask_(uint32_t pri_mask) {{
    register uint32_t reg_primask __asm("primask");
    reg_primask = pri_mask;
}}
#define AXON_LOCK_DECLARE() uint32_t axon_primask_ = 0U
#define AXON_LOCK_ENTER()   do {{ axon_primask_ = axon_read_primask_(); __disable_irq(); __schedule_barrier(); }} while (0)
#define AXON_LOCK_EXIT()    do {{ __schedule_barrier(); axon_write_primask_(axon_primask_); }} while (0)
#elif defined(__ICCARM__)
#include <intrinsics.h>
#define AXON_LOCK_DECLARE() __istate_t axon_primask_ = 0U
#define AXON_LOCK_ENTER()   do {{ axon_primask_ = __get_interrupt_state(); __disable_interrupt(); }} while (0)
#define AXON_LOCK_EXIT()    do {{ __set_interrupt_state(axon_primask_); }} while (0)
#elif (defined(__ARMCC_VERSION) || defined(__GNUC__)) && (defined(__arm__) || defined(__ARM_ARCH))
static __inline uint32_t axon_read_primask_(void) {{
    uint32_t val;
    __asm__ __volatile__("mrs %0, primask" : "=r"(val));
    return val;
}}
#define AXON_LOCK_DECLARE() uint32_t axon_primask_ = 0U
#define AXON_LOCK_ENTER()   do {{ axon_primask_ = axon_read_primask_(); __asm__ __volatile__("cpsid i" ::: "memory"); }} while (0)
#define AXON_LOCK_EXIT()    do {{ __asm__ __volatile__("msr primask, %0" :: "r"(axon_primask_) : "memory"); }} while (0)
#else
/* Host simulation fallback when compiling unit tests outside ARM Cortex-M. */
#define AXON_LOCK_DECLARE() uint32_t axon_primask_ = 0U
#define AXON_LOCK_ENTER()   do {{ (void)axon_primask_; }} while (0)
#define AXON_LOCK_EXIT()    do {{ (void)axon_primask_; }} while (0)
#endif
#elif AXON_PORT_CUSTOM
/* User-owned RTOS lock macros live in axon_port_user.h (preserved on re-export) or compiler -D flags. */
#ifndef AXON_SKIP_PORT_USER_HEADER
#include "axon_port_user.h"
#endif
#if !defined(AXON_LOCK_ENTER) || !defined(AXON_LOCK_EXIT)
#if defined(AXON_ALLOW_UNSAFE_NO_LOCK) && (AXON_ALLOW_UNSAFE_NO_LOCK)
#ifndef AXON_LOCK_DECLARE
#define AXON_LOCK_DECLARE() uint32_t axon_lock_dummy_ = 0U
#endif
#ifndef AXON_LOCK_ENTER
#define AXON_LOCK_ENTER()   do {{ (void)axon_lock_dummy_; }} while (0)
#endif
#ifndef AXON_LOCK_EXIT
#define AXON_LOCK_EXIT()    do {{ (void)axon_lock_dummy_; }} while (0)
#endif
#else
#error "AXON_PORT_CUSTOM requires AXON_LOCK_DECLARE/AXON_LOCK_ENTER/AXON_LOCK_EXIT in axon_port_user.h (or -D flags). Define AXON_ALLOW_UNSAFE_NO_LOCK=1 only for single-threaded host tests."
#endif
#endif
#ifndef AXON_LOCK_DECLARE
#define AXON_LOCK_DECLARE() (void)0
#endif
#endif

#if defined(__CC_ARM)
#define AXON_COMPILER_BARRIER() __schedule_barrier()
#elif defined(__ICCARM__)
#define AXON_COMPILER_BARRIER() __DMB()
#elif defined(__GNUC__) || defined(__ARMCC_VERSION)
#define AXON_COMPILER_BARRIER() __asm__ __volatile__("" ::: "memory")
#else
#define AXON_COMPILER_BARRIER() do {{ }} while (0)
#endif

#ifndef AXON_ADDR_TO_PTR
#define AXON_ADDR_TO_PTR(addr32) ((const void *)(uintptr_t)(addr32))
#endif

typedef struct {{
    uint32_t start;
    uint32_t last; /* Inclusive upper bound (end - 1) to avoid uint32 overflow. */
}} axon_ram_region_t;

/* User-verified MCU RAM whitelist (must match actual linker script / .map). */
#define AXON_RAM_REGION_LIST \\
{regions_macro}

#endif /* AXON_CONFIG_H */
'''


def _render_telemetry_h(cfg: dict) -> str:
    justfloat_decl = ''
    if cfg['include_justfloat']:
        justfloat_decl = (
            '\n/* Optional VOFA+ JustFloat packer: writes count*4 bytes + 00 00 80 7F tail. */\n'
            'size_t axon_pack_justfloat(const float *values, size_t count, uint8_t *out_buf, size_t out_cap);\n'
        )
    return f'''#ifndef AXON_TELEMETRY_H
#define AXON_TELEMETRY_H

#include <stddef.h>
#include <stdint.h>

#include "axon_config.h"

#ifdef __cplusplus
extern "C" {{
#endif

#define AXON_CMD_RESET_DEFAULT 0x00U
#define AXON_CMD_SET_SLOTS     0x01U
#define AXON_MAX_FRAME_LEN     (10U + 5U * AXON_MAX_CHANNELS)
#define AXON_RX_GAP_SLOTS      16U

/* Defined in axon_build_stamp.c; mark only that file Always Build in Keil. */
extern const char g_telemetry_build_stamp[];

typedef enum {{
    AXON_TYPE_F32 = 0,
    AXON_TYPE_I32 = 1,
    AXON_TYPE_U32 = 2,
    AXON_TYPE_I16 = 3,
    AXON_TYPE_U16 = 4,
    AXON_TYPE_I8 = 5,
    AXON_TYPE_U8_BOOL = 6
}} axon_type_t;

typedef enum {{
    AXON_ERR_NONE = 0,
    AXON_ERR_HEADER = 1,
    AXON_ERR_CMD = 2,
    AXON_ERR_LEN = 3,
    AXON_ERR_CRC = 4,
    AXON_ERR_FINGERPRINT = 5,
    AXON_ERR_TYPE = 6,
    AXON_ERR_RAM = 7,
    AXON_ERR_ALIGN = 8
}} axon_err_t;

typedef struct {{
    uint32_t address;
    uint8_t type_id;
    uint8_t size;
}} axon_slot_t;

typedef struct {{
    uint32_t rx_bytes;
    uint32_t rx_overflow_bytes;
    uint32_t discarded_bytes;
    uint32_t frames_ok;
    uint32_t err_crc;
    uint32_t err_len;
    uint32_t err_cmd;
    uint32_t err_fingerprint;
    uint32_t err_type;
    uint32_t err_ram;
    uint32_t err_align;
    uint32_t max_gap_ms;
    uint16_t last_chunk_len;
    uint32_t fw_fingerprint;
    uint8_t active_channels;
    uint8_t dynamic_active;
    uint8_t last_error;
}} axon_stats_t;

typedef struct {{
    uint8_t rx_ring[AXON_RX_RING_SIZE];
    volatile uint16_t rx_head;
    volatile uint16_t rx_tail;
    uint16_t rx_gap_pos[AXON_RX_GAP_SLOTS];
    volatile uint8_t rx_gap_head;
    volatile uint8_t rx_gap_tail;
    volatile uint32_t rx_first_push_ms;
    volatile uint32_t rx_last_push_ms;
    volatile uint8_t rx_has_push_time;
    uint8_t frame_buf[AXON_MAX_FRAME_LEN];
    uint16_t frame_len;
    uint32_t frame_timeout_ms;
    uint32_t last_rx_ms;
    uint8_t has_rx_time;
    axon_slot_t active_slots[AXON_MAX_CHANNELS];
    uint8_t active_count;
    uint8_t dynamic_active;
    axon_stats_t stats;
}} axon_ctx_t;

/* Initialize context and compute fw_fingerprint from g_telemetry_build_stamp. Pass 0 to use AXON_FRAME_TIMEOUT_MS. */
void axon_init(axon_ctx_t *ctx, uint32_t frame_timeout_ms);

/* ISR-safe SPSC push from UART/USB/TCP RX callback. Returns bytes accepted into ring buffer. */
size_t axon_rx_push(axon_ctx_t *ctx, const uint8_t *data, size_t len);

/* ISR-safe SPSC push with explicit receive timestamp (ms) so frame timeout tracks RX time rather than poll delay. */
size_t axon_rx_push_at(axon_ctx_t *ctx, const uint8_t *data, size_t len, uint32_t rx_ms);

/* Run in main loop or task: drains ring buffer, handles timeout/resync, applies valid frames. Returns decoded count. */
uint16_t axon_poll(axon_ctx_t *ctx, uint32_t now_ms);

/*
 * Direct single-frame entry for projects that already frame packets in a private protocol parser.
 * IMPORTANT: Uses AXON_LOCK_ENTER()/EXIT() (taskENTER_CRITICAL() in FreeRTOS) and MUST run in
 * task or main-loop context ONLY. Never call from an ISR; pass ISR-framed packets to a task first.
 */
axon_err_t axon_apply_frame(axon_ctx_t *ctx, const uint8_t *frame, size_t len);

/* Read active channels into independent out_values[] (safe against pointer-deduplicating plotters). Returns 0 if idle. */
size_t axon_sample_floats(const axon_ctx_t *ctx, float *out_values, size_t max_count);

/* Copy active slot descriptors under critical section for private uplink formatters. Returns 0 if idle. */
size_t axon_snapshot_slots(const axon_ctx_t *ctx, axon_slot_t *out_slots, size_t max_count);

uint16_t axon_crc16_modbus(const uint8_t *data, size_t len);
uint32_t axon_crc32_str(const char *str);
{justfloat_decl}
#ifdef __cplusplus
}}
#endif

#endif /* AXON_TELEMETRY_H */
'''


def _render_telemetry_c(cfg: dict) -> str:
    cmd_reset_len_case = ''
    cmd_reset_apply_branch = ''
    if cfg['enable_cmd_reset']:
        cmd_reset_len_case = '''        case AXON_CMD_RESET_DEFAULT:
            return 9U;
'''
        cmd_reset_apply_branch = '''    if (cmd == AXON_CMD_RESET_DEFAULT) {
        if (len != 9U) {
            ctx->stats.err_len += 1U;
            ctx->stats.last_error = (uint8_t)AXON_ERR_LEN;
            return AXON_ERR_LEN;
        }
        if (axon_read_le16(&frame[7U]) != axon_crc16_modbus(frame, 7U)) {
            ctx->stats.err_crc += 1U;
            ctx->stats.last_error = (uint8_t)AXON_ERR_CRC;
            return AXON_ERR_CRC;
        }
        fp = axon_read_le32(&frame[3U]);
        if (!axon_fingerprint_ok(ctx, fp)) {
            ctx->stats.err_fingerprint += 1U;
            ctx->stats.last_error = (uint8_t)AXON_ERR_FINGERPRINT;
            return AXON_ERR_FINGERPRINT;
        }
        AXON_LOCK_ENTER();
        ctx->active_count = 0U;
        ctx->dynamic_active = 0U;
        AXON_LOCK_EXIT();
        ctx->stats.frames_ok += 1U;
        ctx->stats.active_channels = 0U;
        ctx->stats.dynamic_active = 0U;
        ctx->stats.last_error = (uint8_t)AXON_ERR_NONE;
        return AXON_ERR_NONE;
    }
'''

    strict_align_check = ''
    if cfg['strict_alignment']:
        strict_align_check = '''            if ((addr % (uint32_t)width) != 0U) {
                ctx->stats.err_align += 1U;
                ctx->stats.last_error = (uint8_t)AXON_ERR_ALIGN;
                return AXON_ERR_ALIGN;
            }
'''

    justfloat_impl = ''
    if cfg['include_justfloat']:
        justfloat_impl = '''
size_t axon_pack_justfloat(const float *values, size_t count, uint8_t *out_buf, size_t out_cap)
{
    static const uint8_t tail[4] = { 0x00U, 0x00U, 0x80U, 0x7FU };
    size_t i;
    if (values == NULL || out_buf == NULL || count == 0U) {
        return 0U;
    }
    if (count > (SIZE_MAX - 4U) / 4U || out_cap < (count * 4U + 4U)) {
        return 0U;
    }
    for (i = 0U; i < count; ++i) {
        memcpy(out_buf + i * 4U, &values[i], 4U);
    }
    memcpy(out_buf + count * 4U, tail, 4U);
    return count * 4U + 4U;
}
'''

    return f'''#include "axon_telemetry.h"

#include <stdbool.h>
#include <string.h>

typedef char axon_check_ring_pow2_[((AXON_RX_RING_SIZE & (AXON_RX_RING_SIZE - 1U)) == 0U) ? 1 : -1];
typedef char axon_check_ring_fit_[(AXON_RX_RING_SIZE >= AXON_MAX_FRAME_LEN) ? 1 : -1];
typedef char axon_check_max_ch_[(AXON_MAX_CHANNELS >= 1U && AXON_MAX_CHANNELS <= 255U) ? 1 : -1];
typedef char axon_check_float_size_[(sizeof(float) == 4U) ? 1 : -1];

static bool axon_channel_count_valid(uint8_t count)
{{
    if (count == 0U) {{
        return false;
    }}
#if AXON_MAX_CHANNELS < 255U
    if (count > AXON_MAX_CHANNELS) {{
        return false;
    }}
#endif
    return true;
}}

#define AXON_INVALID_LEN 0xFFFFU

static const axon_ram_region_t k_ram_regions[] = {{
AXON_RAM_REGION_LIST
}};

static uint16_t axon_read_le16(const uint8_t *p)
{{
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8U));
}}

static uint32_t axon_read_le32(const uint8_t *p)
{{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8U) |
           ((uint32_t)p[2] << 16U) | ((uint32_t)p[3] << 24U);
}}

static uint8_t axon_type_width(uint8_t type_id)
{{
    switch (type_id) {{
    case AXON_TYPE_F32:
    case AXON_TYPE_I32:
    case AXON_TYPE_U32:
        return 4U;
    case AXON_TYPE_I16:
    case AXON_TYPE_U16:
        return 2U;
    case AXON_TYPE_I8:
    case AXON_TYPE_U8_BOOL:
        return 1U;
    default:
        return 0U;
    }}
}}

static bool axon_in_ram(uint32_t addr, uint8_t width)
{{
    size_t i;
    uint32_t last_byte;
    size_t count = sizeof(k_ram_regions) / sizeof(k_ram_regions[0]);
    if (width == 0U || addr > (0xFFFFFFFFUL - (uint32_t)(width - 1U))) {{
        return false;
    }}
    last_byte = (uint32_t)(addr + (uint32_t)(width - 1U));
    for (i = 0U; i < count; ++i) {{
        if (addr >= k_ram_regions[i].start && last_byte <= k_ram_regions[i].last) {{
            return true;
        }}
    }}
    return false;
}}

static bool axon_fingerprint_ok(const axon_ctx_t *ctx, uint32_t fp)
{{
#if AXON_ALLOW_ZERO_FINGERPRINT
    if (fp == 0U) {{
        return true;
    }}
#endif
    return fp == ctx->stats.fw_fingerprint;
}}

static void axon_remove_bytes(axon_ctx_t *ctx, uint16_t count)
{{
    if (count >= ctx->frame_len) {{
        ctx->frame_len = 0U;
        return;
    }}
    memmove(ctx->frame_buf, ctx->frame_buf + count, (size_t)(ctx->frame_len - count));
    ctx->frame_len = (uint16_t)(ctx->frame_len - count);
}}

static void axon_discard_bytes(axon_ctx_t *ctx, uint16_t count)
{{
    uint16_t actual = (count > ctx->frame_len) ? ctx->frame_len : count;
    ctx->stats.discarded_bytes += actual;
    axon_remove_bytes(ctx, actual);
}}

static uint16_t axon_expected_len(const uint8_t *buf, uint16_t avail)
{{
    if (avail < 3U) {{
        return 0U;
    }}
    switch (buf[2]) {{
{cmd_reset_len_case}    case AXON_CMD_SET_SLOTS:
        if (avail < 8U) {{
            return 0U;
        }}
        if (!axon_channel_count_valid(buf[7])) {{
            return AXON_INVALID_LEN;
        }}
        return (uint16_t)(10U + 5U * (uint16_t)buf[7]);
    default:
        return AXON_INVALID_LEN;
    }}
}}

static uint16_t axon_drain_frames(axon_ctx_t *ctx)
{{
    uint16_t decoded = 0U;
    for (;;) {{
        uint16_t total;
        axon_err_t err;

        while (ctx->frame_len >= 2U &&
               !(ctx->frame_buf[0] == AXON_FRAME_HEADER_0 &&
                 ctx->frame_buf[1] == AXON_FRAME_HEADER_1)) {{
            axon_discard_bytes(ctx, 1U);
        }}

        /* Keep a trailing HEADER_0 byte; it may start the next valid frame. */
        if (ctx->frame_len == 1U && ctx->frame_buf[0] != AXON_FRAME_HEADER_0) {{
            axon_discard_bytes(ctx, 1U);
        }}
        if (ctx->frame_len < 2U) {{
            break;
        }}

        total = axon_expected_len(ctx->frame_buf, ctx->frame_len);
        if (total == 0U) {{
            break;
        }}
        if (total == AXON_INVALID_LEN || total > sizeof(ctx->frame_buf)) {{
            if (ctx->frame_len >= 3U &&
                ctx->frame_buf[2] != AXON_CMD_SET_SLOTS
#if AXON_ENABLE_CMD_RESET
                && ctx->frame_buf[2] != AXON_CMD_RESET_DEFAULT
#endif
                ) {{
                ctx->stats.err_cmd += 1U;
                ctx->stats.last_error = (uint8_t)AXON_ERR_CMD;
            }} else {{
                ctx->stats.err_len += 1U;
                ctx->stats.last_error = (uint8_t)AXON_ERR_LEN;
            }}
            axon_discard_bytes(ctx, 1U);
            continue;
        }}
        if (ctx->frame_len < total) {{
            break;
        }}

        err = axon_apply_frame(ctx, ctx->frame_buf, total);
        if (err == AXON_ERR_NONE) {{
            decoded += 1U;
            axon_remove_bytes(ctx, total);
        }} else if (err == AXON_ERR_CRC || err == AXON_ERR_LEN ||
                   err == AXON_ERR_CMD || err == AXON_ERR_HEADER) {{
            axon_discard_bytes(ctx, 1U);
        }} else {{
            /* Valid header and CRC, semantic check failed: drop the bad frame cleanly. */
            axon_discard_bytes(ctx, total);
        }}
    }}
    return decoded;
}}

uint16_t axon_crc16_modbus(const uint8_t *data, size_t len)
{{
    uint16_t crc = 0xFFFFU;
    size_t i;
    uint8_t bit;
    if (data == NULL) {{
        return crc;
    }}
    for (i = 0U; i < len; ++i) {{
        crc ^= data[i];
        for (bit = 0U; bit < 8U; ++bit) {{
            crc = (uint16_t)((crc & 1U) ? ((crc >> 1U) ^ 0xA001U) : (crc >> 1U));
        }}
    }}
    return crc;
}}

uint32_t axon_crc32_str(const char *str)
{{
    uint32_t crc = 0xFFFFFFFFUL;
    uint8_t bit;
    if (str == NULL) {{
        return 0U;
    }}
    while (*str != '\\0') {{
        crc ^= (uint8_t)(*str++);
        for (bit = 0U; bit < 8U; ++bit) {{
            crc = (crc & 1U) ? ((crc >> 1U) ^ 0xEDB88320UL) : (crc >> 1U);
        }}
    }}
    return crc ^ 0xFFFFFFFFUL;
}}

void axon_init(axon_ctx_t *ctx, uint32_t frame_timeout_ms)
{{
    if (ctx == NULL) {{
        return;
    }}
    memset(ctx, 0, sizeof(*ctx));
    ctx->frame_timeout_ms = (frame_timeout_ms > 0U) ? frame_timeout_ms : AXON_FRAME_TIMEOUT_MS;
    ctx->stats.fw_fingerprint = axon_crc32_str(g_telemetry_build_stamp);
}}

static uint16_t axon_timeout_resync(axon_ctx_t *ctx, uint16_t stale_bytes)
{{
    uint16_t decoded = 0U;
    while (stale_bytes > 0U && ctx->frame_len > 0U) {{
        uint16_t before = ctx->frame_len;
        uint16_t consumed;
        axon_discard_bytes(ctx, 1U);
        decoded += axon_drain_frames(ctx);
        consumed = (uint16_t)(before - ctx->frame_len);
        if (consumed >= stale_bytes) {{
            stale_bytes = 0U;
        }} else {{
            stale_bytes = (uint16_t)(stale_bytes - consumed);
        }}
    }}
    return decoded;
}}

static bool axon_elapsed_gt(uint32_t later_ms, uint32_t earlier_ms, uint32_t limit_ms, uint32_t *out_gap)
{{
    uint32_t diff = (uint32_t)(later_ms - earlier_ms);
    if (diff >= 0x80000000UL) {{
        if (out_gap != NULL) {{
            *out_gap = 0U;
        }}
        return false;
    }}
    if (out_gap != NULL) {{
        *out_gap = diff;
    }}
    return diff > limit_ms;
}}

static size_t axon_rx_push_impl(axon_ctx_t *ctx, const uint8_t *data, size_t len, uint32_t rx_ms, uint8_t has_time)
{{
    uint16_t head;
    uint16_t tail;
    uint16_t used;
    uint16_t avail;
    size_t take;
    size_t i;
    const uint16_t mask = (uint16_t)(AXON_RX_RING_SIZE - 1U);

    if (ctx == NULL || data == NULL || len == 0U) {{
        return 0U;
    }}
    ctx->stats.last_chunk_len = (uint16_t)((len > 0xFFFFU) ? 0xFFFFU : len);

    head = ctx->rx_head;
    tail = ctx->rx_tail;
    used = (uint16_t)(head - tail);
    avail = (uint16_t)(AXON_RX_RING_SIZE - used);

    take = (len < (size_t)avail) ? len : (size_t)avail;
    if (take > 0U && has_time != 0U && used > 0U && ctx->rx_has_push_time != 0U &&
        axon_elapsed_gt(rx_ms, ctx->rx_last_push_ms, ctx->frame_timeout_ms, NULL)) {{
        uint8_t gap_used = (uint8_t)(ctx->rx_gap_head - ctx->rx_gap_tail);
        if (gap_used >= AXON_RX_GAP_SLOTS) {{
            ctx->stats.rx_overflow_bytes += (uint32_t)len;
            return 0U;
        }}
        ctx->rx_gap_pos[ctx->rx_gap_head & (AXON_RX_GAP_SLOTS - 1U)] = head;
        AXON_COMPILER_BARRIER();
        ctx->rx_gap_head = (uint8_t)(ctx->rx_gap_head + 1U);
    }}

    for (i = 0U; i < take; ++i) {{
        ctx->rx_ring[(uint16_t)(head + i) & mask] = data[i];
    }}
    ctx->stats.rx_bytes += (uint32_t)take;
    if (len > take) {{
        ctx->stats.rx_overflow_bytes += (uint32_t)(len - take);
    }}
    if (take > 0U) {{
        if (has_time != 0U) {{
            if (used == 0U || ctx->rx_has_push_time == 0U) {{
                ctx->rx_first_push_ms = rx_ms;
            }}
            ctx->rx_last_push_ms = rx_ms;
            ctx->rx_has_push_time = 1U;
        }} else {{
            ctx->rx_has_push_time = 0U;
        }}
    }}

    AXON_COMPILER_BARRIER();
    ctx->rx_head = (uint16_t)(head + (uint16_t)take);
    return take;
}}

size_t axon_rx_push(axon_ctx_t *ctx, const uint8_t *data, size_t len)
{{
    return axon_rx_push_impl(ctx, data, len, 0U, 0U);
}}

size_t axon_rx_push_at(axon_ctx_t *ctx, const uint8_t *data, size_t len, uint32_t rx_ms)
{{
    return axon_rx_push_impl(ctx, data, len, rx_ms, 1U);
}}

uint16_t axon_poll(axon_ctx_t *ctx, uint32_t now_ms)
{{
    uint16_t head;
    uint16_t tail;
    uint16_t pending;
    uint8_t gap_head;
    uint8_t gap_tail;
    uint16_t decoded = 0U;
    uint8_t has_push_time = 0U;
    uint32_t first_push_ms = now_ms;
    uint32_t last_push_ms = now_ms;
    const uint16_t mask = (uint16_t)(AXON_RX_RING_SIZE - 1U);
    const uint8_t gap_mask = (uint8_t)(AXON_RX_GAP_SLOTS - 1U);

    if (ctx == NULL) {{
        return 0U;
    }}

    head = ctx->rx_head;
    tail = ctx->rx_tail;
    AXON_COMPILER_BARRIER();
    gap_head = ctx->rx_gap_head;
    gap_tail = ctx->rx_gap_tail;
    AXON_COMPILER_BARRIER();
    pending = (uint16_t)(head - tail);
    if (pending > 0U) {{
        has_push_time = ctx->rx_has_push_time;
        if (has_push_time != 0U) {{
            first_push_ms = ctx->rx_first_push_ms;
            last_push_ms = ctx->rx_last_push_ms;
        }}
    }}

    if (ctx->frame_len > 0U && ctx->has_rx_time != 0U) {{
        uint32_t gap_ms = 0U;
        uint32_t ref_ms = (pending > 0U && has_push_time != 0U) ? first_push_ms : now_ms;
        bool timed_out = axon_elapsed_gt(ref_ms, ctx->last_rx_ms, ctx->frame_timeout_ms, &gap_ms);
        if (pending > 0U && gap_ms > ctx->stats.max_gap_ms) {{
            ctx->stats.max_gap_ms = gap_ms;
        }}
        if (timed_out) {{
            decoded += axon_timeout_resync(ctx, ctx->frame_len);
            if (ctx->frame_len == 0U) {{
                ctx->has_rx_time = 0U;
            }}
        }}
    }}

    if (pending == 0U) {{
        if (ctx->frame_len == 0U) {{
            ctx->has_rx_time = 0U;
        }}
        return decoded;
    }}

    while (pending > 0U) {{
        uint16_t limit = pending;
        uint16_t room;
        uint16_t take;
        uint16_t i;

        if (gap_tail != gap_head) {{
            uint16_t gap_pos = ctx->rx_gap_pos[gap_tail & gap_mask];
            uint16_t dist = (uint16_t)(gap_pos - tail);
            if (dist == 0U) {{
                gap_tail = (uint8_t)(gap_tail + 1U);
                AXON_COMPILER_BARRIER();
                ctx->rx_gap_tail = gap_tail;
                if (ctx->frame_len > 0U) {{
                    decoded += axon_timeout_resync(ctx, ctx->frame_len);
                }}
                continue;
            }}
            if (dist < limit) {{
                limit = dist;
            }}
        }}

        room = (uint16_t)(sizeof(ctx->frame_buf) - ctx->frame_len);
        if (room == 0U) {{
            decoded += axon_drain_frames(ctx);
            if (ctx->frame_len == sizeof(ctx->frame_buf)) {{
                axon_discard_bytes(ctx, 1U);
            }}
            continue;
        }}

        take = (limit < room) ? limit : room;
        for (i = 0U; i < take; ++i) {{
            ctx->frame_buf[ctx->frame_len + i] = ctx->rx_ring[(uint16_t)(tail + i) & mask];
        }}
        ctx->frame_len = (uint16_t)(ctx->frame_len + take);
        tail = (uint16_t)(tail + take);
        pending = (uint16_t)(pending - take);

        AXON_COMPILER_BARRIER();
        ctx->rx_tail = tail;

        decoded += axon_drain_frames(ctx);
    }}

    if (ctx->frame_len > 0U) {{
        ctx->last_rx_ms = (has_push_time != 0U) ? last_push_ms : now_ms;
        ctx->has_rx_time = 1U;
        if (has_push_time != 0U &&
            axon_elapsed_gt(now_ms, ctx->last_rx_ms, ctx->frame_timeout_ms, NULL)) {{
            decoded += axon_timeout_resync(ctx, ctx->frame_len);
        }}
    }}
    if (ctx->frame_len == 0U) {{
        ctx->has_rx_time = 0U;
    }}

    return decoded;
}}

axon_err_t axon_apply_frame(axon_ctx_t *ctx, const uint8_t *frame, size_t len)
{{
    uint8_t cmd;
    uint8_t count;
    uint32_t fp;
    uint16_t i;
    axon_slot_t staging[AXON_MAX_CHANNELS];
    AXON_LOCK_DECLARE();

    if (ctx == NULL || frame == NULL || len < 3U) {{
        if (ctx != NULL) {{
            ctx->stats.err_len += 1U;
            ctx->stats.last_error = (uint8_t)AXON_ERR_LEN;
        }}
        return AXON_ERR_LEN;
    }}

    if (frame[0] != AXON_FRAME_HEADER_0 || frame[1] != AXON_FRAME_HEADER_1) {{
        ctx->stats.last_error = (uint8_t)AXON_ERR_HEADER;
        return AXON_ERR_HEADER;
    }}

    cmd = frame[2];
{cmd_reset_apply_branch}
    if (cmd != AXON_CMD_SET_SLOTS) {{
        ctx->stats.err_cmd += 1U;
        ctx->stats.last_error = (uint8_t)AXON_ERR_CMD;
        return AXON_ERR_CMD;
    }}

    if (len < 8U) {{
        ctx->stats.err_len += 1U;
        ctx->stats.last_error = (uint8_t)AXON_ERR_LEN;
        return AXON_ERR_LEN;
    }}

    count = frame[7];
    if (!axon_channel_count_valid(count) || len != (size_t)(10U + 5U * (size_t)count)) {{
        ctx->stats.err_len += 1U;
        ctx->stats.last_error = (uint8_t)AXON_ERR_LEN;
        return AXON_ERR_LEN;
    }}

    if (axon_read_le16(&frame[len - 2U]) != axon_crc16_modbus(frame, len - 2U)) {{
        ctx->stats.err_crc += 1U;
        ctx->stats.last_error = (uint8_t)AXON_ERR_CRC;
        return AXON_ERR_CRC;
    }}

    fp = axon_read_le32(&frame[3U]);
    if (!axon_fingerprint_ok(ctx, fp)) {{
        ctx->stats.err_fingerprint += 1U;
        ctx->stats.last_error = (uint8_t)AXON_ERR_FINGERPRINT;
        return AXON_ERR_FINGERPRINT;
    }}

    for (i = 0U; i < (uint16_t)count; ++i) {{
        size_t pos = 8U + (size_t)i * 5U;
        uint32_t addr = axon_read_le32(&frame[pos]);
        uint8_t tid = frame[pos + 4U];
        uint8_t width = axon_type_width(tid);
        if (width == 0U) {{
            ctx->stats.err_type += 1U;
            ctx->stats.last_error = (uint8_t)AXON_ERR_TYPE;
            return AXON_ERR_TYPE;
        }}
        if (!axon_in_ram(addr, width)) {{
            ctx->stats.err_ram += 1U;
            ctx->stats.last_error = (uint8_t)AXON_ERR_RAM;
            return AXON_ERR_RAM;
        }}
{strict_align_check}        staging[i].address = addr;
        staging[i].type_id = tid;
        staging[i].size = width;
    }}

    AXON_LOCK_ENTER();
    for (i = 0U; i < (uint16_t)count; ++i) {{
        ctx->active_slots[i] = staging[i];
    }}
    ctx->active_count = count;
    ctx->dynamic_active = 1U;
    AXON_LOCK_EXIT();

    ctx->stats.frames_ok += 1U;
    ctx->stats.active_channels = count;
    ctx->stats.dynamic_active = 1U;
    ctx->stats.last_error = (uint8_t)AXON_ERR_NONE;
    return AXON_ERR_NONE;
}}

size_t axon_snapshot_slots(const axon_ctx_t *ctx, axon_slot_t *out_slots, size_t max_count)
{{
    uint8_t count;
    uint8_t active;
    uint16_t i;
    AXON_LOCK_DECLARE();

    if (ctx == NULL || out_slots == NULL || max_count == 0U) {{
        return 0U;
    }}

    AXON_LOCK_ENTER();
    active = ctx->dynamic_active;
    count = ctx->active_count;
    if (active != 0U) {{
        if ((size_t)count > max_count) {{
            count = (uint8_t)max_count;
        }}
        for (i = 0U; i < (uint16_t)count; ++i) {{
            out_slots[i] = ctx->active_slots[i];
        }}
    }} else {{
        count = 0U;
    }}
    AXON_LOCK_EXIT();

    return (size_t)count;
}}

size_t axon_sample_floats(const axon_ctx_t *ctx, float *out_values, size_t max_count)
{{
    axon_slot_t slots[AXON_MAX_CHANNELS];
    size_t count;
    size_t i;

    if (ctx == NULL || out_values == NULL || max_count == 0U) {{
        return 0U;
    }}

    count = axon_snapshot_slots(ctx, slots, (max_count < AXON_MAX_CHANNELS) ? max_count : AXON_MAX_CHANNELS);
    for (i = 0U; i < count; ++i) {{
        const void *ptr = AXON_ADDR_TO_PTR(slots[i].address);
        switch (slots[i].type_id) {{
        case AXON_TYPE_F32: {{
            float v = 0.0f;
            memcpy(&v, ptr, 4U);
            out_values[i] = v;
            break;
        }}
        case AXON_TYPE_I32: {{
            int32_t v = 0;
            memcpy(&v, ptr, 4U);
            out_values[i] = (float)v;
            break;
        }}
        case AXON_TYPE_U32: {{
            uint32_t v = 0U;
            memcpy(&v, ptr, 4U);
            out_values[i] = (float)v;
            break;
        }}
        case AXON_TYPE_I16: {{
            int16_t v = 0;
            memcpy(&v, ptr, 2U);
            out_values[i] = (float)v;
            break;
        }}
        case AXON_TYPE_U16: {{
            uint16_t v = 0U;
            memcpy(&v, ptr, 2U);
            out_values[i] = (float)v;
            break;
        }}
        case AXON_TYPE_I8: {{
            int8_t v = 0;
            memcpy(&v, ptr, 1U);
            out_values[i] = (float)v;
            break;
        }}
        case AXON_TYPE_U8_BOOL:
        default: {{
            uint8_t v = 0U;
            memcpy(&v, ptr, 1U);
            out_values[i] = (float)v;
            break;
        }}
        }}
    }}
    return count;
}}
{justfloat_impl}'''


def _render_port_user_h() -> str:
    return '''#ifndef AXON_PORT_USER_H
#define AXON_PORT_USER_H

/*
 * User-owned RTOS critical section hooks for AXON_PORT_CUSTOM.
 * Re-exporting the SDK to the same directory will NOT overwrite this file once created.
 *
 * Uncomment ONE RTOS template below (or define your own lock macros):
 *
 * --- RT-Thread ---
 * #include <rthw.h>
 * #define AXON_LOCK_DECLARE() rt_base_t axon_irq_level_ = 0
 * #define AXON_LOCK_ENTER()   do { axon_irq_level_ = rt_hw_interrupt_disable(); } while (0)
 * #define AXON_LOCK_EXIT()    do { rt_hw_interrupt_enable(axon_irq_level_); } while (0)
 *
 * --- ThreadX ---
 * #include "tx_api.h"
 * #define AXON_LOCK_DECLARE() TX_INTERRUPT_SAVE_AREA
 * #define AXON_LOCK_ENTER()   TX_DISABLE
 * #define AXON_LOCK_EXIT()    TX_RESTORE
 *
 * --- CMSIS-RTOS2 ---
 * #include "cmsis_os2.h"
 * #define AXON_LOCK_DECLARE() int32_t axon_lock_state_ = 0
 * #define AXON_LOCK_ENTER()   do { axon_lock_state_ = osKernelLock(); } while (0)
 * #define AXON_LOCK_EXIT()    do { (void)osKernelRestoreLock(axon_lock_state_); } while (0)
 */

#endif /* AXON_PORT_USER_H */
'''


def _render_build_stamp_c() -> str:
    return '''#include "axon_telemetry.h"

/*
 * CRITICAL: Rebuild this file on EVERY firmware link so g_telemetry_build_stamp
 * changes whenever variable addresses may shift. Reusing an old axon_build_stamp.o
 * in an incremental build lets stale frames pass fingerprint validation!
 *
 * - Keil MDK: Right-click axon_build_stamp.c -> Options for File -> check "Always Build".
 * - CMake (Ninja / Make / VS): Use add_custom_command(OUTPUT axon_stamp.force axon_build_stamp_gen.c ...)
 *   and pass axon_build_stamp_gen.c to target_sources() instead of static axon_build_stamp.c
 *   (do NOT use PRE_BUILD, which runs as PRE_LINK on Ninja/Make, and avoid OBJECT_DEPENDS on VS).
 * - Makefile / ARM-GCC: Make axon_build_stamp.o depend on a .PHONY FORCE target or pass -DAXON_BUILD_STAMP.
 * - IAR EWARM: Delete axon_build_stamp.o in Pre-build command line before each build.
 */
#ifdef AXON_BUILD_STAMP_HEADER
#include AXON_BUILD_STAMP_HEADER
#endif
#ifndef AXON_BUILD_STAMP
#define AXON_BUILD_STAMP __DATE__ " " __TIME__
#endif

#if defined(__ICCARM__)
__root const char g_telemetry_build_stamp[] = AXON_BUILD_STAMP;
#elif defined(__GNUC__) || defined(__ARMCC_VERSION) || defined(__CC_ARM)
__attribute__((used)) const char g_telemetry_build_stamp[] = AXON_BUILD_STAMP;
#else
const char g_telemetry_build_stamp[] = AXON_BUILD_STAMP;
#endif
'''


def _render_readme(cfg: dict) -> str:
    regions_table = '\n'.join(
        f'| `{r["name"]}` | `0x{r["start"]:08X}` | `0x{r["end"]:08X}` | {_format_size(r["end"] - r["start"])} |'
        for r in cfg['ram_regions']
    )
    custom_note = ''
    if cfg['port'] == 'custom':
        custom_note = (
            '\n3. **自定义 RTOS 锁配置**：在 `axon_port_user.h` 中填写 `AXON_LOCK_DECLARE` / '
            '`AXON_LOCK_ENTER` / `AXON_LOCK_EXIT`（未定义将触发 `#error` 阻止无锁并发）。'
            '后续重新导出到同一目录时会自动保留已存在的 `axon_port_user.h`。\n'
        )
    justfloat_block = ''
    if cfg['include_justfloat']:
        justfloat_block = '''
## 4. VOFA+ JustFloat 上行打包示例

```c
uint8_t tx_buf[AXON_MAX_CHANNELS * 4U + 4U];
size_t tx_len = axon_pack_justfloat(vals, n, tx_buf, sizeof(tx_buf));
if (tx_len > 0U) {
    uart_send_bytes(tx_buf, tx_len);
}
```
'''
    files_list = (
        '`axon_config.h`、`axon_port_user.h`、`axon_telemetry.h`、`axon_telemetry.c`、`axon_build_stamp.c`'
        if cfg['port'] == 'custom'
        else '`axon_config.h`、`axon_telemetry.h`、`axon_telemetry.c`、`axon_build_stamp.c`'
    )
    cmake_snippet = r'''     ```cmake
     # gen_axon_stamp.cmake:
     #   string(TIMESTAMP _ts "%Y-%m-%d %H:%M:%S" UTC)
     #   string(RANDOM LENGTH 6 _rnd)
     #   file(WRITE "${STAMP_OUT}" "#define AXON_BUILD_STAMP \"${_ts} ${_rnd}\"\n#include \"axon_build_stamp.c\"\n")
     set(AXON_STAMP_C "${CMAKE_CURRENT_BINARY_DIR}/axon_build_stamp_gen.c")
     add_custom_command(
         OUTPUT "${CMAKE_CURRENT_BINARY_DIR}/axon_stamp.force" "${AXON_STAMP_C}"
         COMMAND ${CMAKE_COMMAND} "-DSTAMP_OUT=${AXON_STAMP_C}" -P "${CMAKE_CURRENT_SOURCE_DIR}/gen_axon_stamp.cmake"
         COMMENT "Refreshing Axon build stamp"
     )
     # 用生成的 ${AXON_STAMP_C} 替代静态 axon/axon_build_stamp.c 加入目标（并确保 axon/ 在 include 目录中）
     target_sources(your_firmware PRIVATE "${AXON_STAMP_C}")
     target_include_directories(your_firmware PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/axon")
     ```'''
    return f'''# Axon C99 固件接入库

- **当前配置模式**：{PORT_LABELS[cfg['port']]}
- **帧头 / 最大通道**：`0x{cfg['header']}` / `{cfg['max_channels']}`
- **帧间超时 / RingBuffer**：`{cfg['frame_timeout_ms']} ms` / `{cfg['rx_ring_size']} B`

## 1. 已生成的 RAM 白名单（请对照 `.sct` / `.ld` / `.map` 核对）

| 区域名 | 起始 (包含) | 结束 (不包含) | 容量 |
| --- | --- | --- | --- |
{regions_table}

## 2. 工程引入与增量构建指纹刷新（必做）

1. 将 {files_list} 加入工程并添加头文件路径。
2. **关键（防增量构建沿用旧指纹）**：每次重新链接固件都必须重新编译 `axon_build_stamp.c`，否则复用旧 `axon_build_stamp.o` 会导致变量地址已变化但指纹不变、旧配置帧仍通过校验：
   - **Keil MDK**：右键 `axon_build_stamp.c` → *Options for File* → 勾选 **Always Build**。
   - **Makefile / ARM-GCC**：让 `axon_build_stamp.o` 依赖 `.PHONY`（`FORCE`），或每次链接传入 `-DAXON_BUILD_STAMP="\\"$(BUILD_ID)\\""`。
   - **CMake（Ninja / Make / Visual Studio 通用）**：**切勿使用 `add_custom_command(... PRE_BUILD)`**（Ninja/Make 将其作为 `PRE_LINK` 在编译后执行），也不要依赖仅 Makefile/Ninja 支持的 `OBJECT_DEPENDS`。请用“永不存在的 sentinel 输出 + 生成包装源文件 `axon_build_stamp_gen.c`”替代静态 `axon_build_stamp.c` 加入目标：
{cmake_snippet}
   - **IAR EWARM**：在 *Pre-build command line* 删除旧 `axon_build_stamp.o`。{custom_note}

## 3. 接入示例

### A. 裸机 / FreeRTOS 通用接入

```c
#include "axon_telemetry.h"

static axon_ctx_t g_axon;

void app_telemetry_init(void) {{
    axon_init(&g_axon, 0U); /* 0 = 使用 AXON_FRAME_TIMEOUT_MS */
}}

/* UART DMA+IDLE / USB CDC / TCP 接收回调中调用（ISR 安全、无锁 SPSC） */
void on_uart_rx_isr(const uint8_t *buf, size_t len, uint32_t now_ms) {{
    /* 推荐传接收时间戳，避免任务延迟轮询误触发超时；无 ISR 时钟可改调 axon_rx_push(&g_axon, buf, len) */
    axon_rx_push_at(&g_axon, buf, len, now_ms);
}}

/* 主循环或遥测任务中周期调用（任务上下文） */
void telemetry_step(uint32_t now_ms) {{
    float vals[AXON_MAX_CHANNELS];
    axon_poll(&g_axon, now_ms);
    size_t n = axon_sample_floats(&g_axon, vals, AXON_MAX_CHANNELS);
    if (n > 0U) {{
        /* 发送 vals[0..n-1]（支持重复地址，已拷贝至独立数组） */
    }} else {{
        /* 尚未切换动态通道：继续发送默认固定遥测 */
    }}
}}
```

### B. 已有私有串口协议库时如何适配

- **复用私有拆包器（必须任务上下文）**：如果工程已按帧切分数据包，把整帧传给 `axon_apply_frame(&g_axon, frame, len)`，无需再走 `axon_rx_push` / `axon_poll`。**注意：`axon_apply_frame()` 内部进入临界区（FreeRTOS 下调用 `taskENTER_CRITICAL()`），严禁在 UART/DMA ISR 中直接调用**；若私有拆包器在 ISR 中切帧，请先通过队列/流缓冲交由任务调用 `axon_apply_frame()`，或在 ISR 中只调 `axon_rx_push_at()`。
- **复用私有发送库（如 `usart10_telemetry_runtime_send`）**：调用 `n = axon_sample_floats(&g_axon, vals, AXON_MAX_CHANNELS)`，若 `n > 0U` 直接把 `vals` 和 `n` 传给现有发送函数；若需原始整数或自定义二进制封包，调用 `axon_snapshot_slots(&g_axon, slots, max)`。
{justfloat_block}'''


def generate_sdk_files(options: dict | None = None, fallback_settings: dict | None = None) -> dict[str, str]:
    cfg = validate_sdk_options(options, fallback_settings)
    files = {
        'axon_config.h': _render_config_h(cfg),
    }
    if cfg['port'] == 'custom':
        files['axon_port_user.h'] = _render_port_user_h()
    files.update({
        'axon_telemetry.h': _render_telemetry_h(cfg),
        'axon_telemetry.c': _render_telemetry_c(cfg),
        'axon_build_stamp.c': _render_build_stamp_c(),
        'README_AXON.md': _render_readme(cfg),
    })
    return files


def build_sdk_zip(files: dict[str, str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
        for filename, content in files.items():
            info = zipfile.ZipInfo(f'axon/{filename}', date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, content.encode('utf-8'))
    return buf.getvalue()


def export_sdk_directory(files: dict[str, str], target_dir: str | Path) -> Path:
    base = Path(str(target_dir).strip()).expanduser().resolve()
    out_dir = base if base.name.lower() == 'axon' else (base / 'axon')
    out_dir.mkdir(parents=True, exist_ok=True)
    for filename, content in files.items():
        if '/' in filename or '\\' in filename or '..' in filename:
            raise ValueError(f'Invalid SDK filename: {filename}')
        dest = out_dir / filename
        if filename in PRESERVE_EXISTING_FILES and dest.exists():
            continue
        temp_path = None
        try:
            fd, raw_temp = tempfile.mkstemp(prefix=f'.tmp_{filename}_', dir=out_dir)
            temp_path = Path(raw_temp)
            with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as handle:
                handle.write(content)
            os.replace(temp_path, dest)
            temp_path = None
        finally:
            if temp_path and temp_path.exists():
                try:
                    temp_path.unlink()
                except OSError:
                    pass
    return out_dir
