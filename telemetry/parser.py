"""Resolve statically located DWARF variables without guessing dynamic locations."""
from collections import Counter
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import tempfile
import zlib

PARSER_CACHE_VERSION = 3
MAX_CACHE_ENTRIES = 16

TYPE_MAP = {(2, 1): (6, 'bool'), (4, 4): (0, 'float'), (5, 4): (1, 'int32'), (7, 4): (2, 'uint32'),
            (5, 2): (3, 'int16'), (7, 2): (4, 'uint16'), (5, 1): (5, 'int8'),
            (6, 1): (5, 'int8'), (7, 1): (6, 'uint8'), (8, 1): (6, 'uint8')}


def demo():
    rows = []
    for path, addr, tid, kind in [
        ('g_imu.pitch_rad', 0x200014A0, 0, 'float'), ('g_imu.roll_rad', 0x200014A4, 0, 'float'),
        ('g_imu.yaw_rad', 0x200014A8, 0, 'float'), ('g_imu.accel[0]', 0x200014AC, 0, 'float'),
        ('g_imu.accel[1]', 0x200014B0, 0, 'float'), ('g_imu.accel[2]', 0x200014B4, 0, 'float'),
        ('g_chassis.leg.left_wheel_measured_rad_s', 0x24000020, 0, 'float'),
        ('g_chassis.leg.right_wheel_measured_rad_s', 0x24000024, 0, 'float'),
        ('g_motor.target_rpm', 0x30000000, 1, 'int32'), ('g_motor.current_ma', 0x30000004, 3, 'int16'),
        ('g_system.uptime_ms', 0x20000010, 2, 'uint32'), ('g_system.error_count', 0x20000014, 4, 'uint16'),
        ('g_system.temperature', 0x20000016, 5, 'int8'), ('g_system.state', 0x20000017, 6, 'uint8'),
        ('g_system.armed', 0x20000018, 6, 'bool'),
        ('g_diagnostic.external', 0x60000000, 0, 'float')]:
        row = dict(path=path, address=addr, type_id=tid, type=kind, size={0:4,1:4,2:4,3:2,4:2,5:1,6:1}[tid])
        if path == 'g_system.state':
            row['enum_map'] = {'0': 'IDLE', '1': 'STAND', '2': 'RUN', '3': 'JUMP', '4': 'FAULT'}
        rows.append(row)
    return dict(name='demo_stm32h7.axf', fingerprint=0xA3F812C0, symbols=rows,
                warnings=['Demo symbols • no firmware file loaded'], fingerprint_source='Demo fixture')


def _read_cache(cache_dir, digest, filename):
    cache_file = Path(cache_dir) / f'v{PARSER_CACHE_VERSION}_{digest}.json'
    try:
        cached = json.loads(cache_file.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    if (not isinstance(cached, dict)
            or type(cached.get('fingerprint')) is not int
            or not isinstance(cached.get('fingerprint_source'), str)
            or not isinstance(cached.get('symbols'), list)
            or not isinstance(cached.get('warnings'), list)):
        return None
    try:
        os.utime(cache_file, None)
    except OSError:
        pass
    return dict(name=filename, fingerprint=cached['fingerprint'],
                fingerprint_source=cached['fingerprint_source'],
                symbols=cached['symbols'], warnings=cached['warnings'])


def _write_cache(cache_dir, digest, result):
    directory = Path(cache_dir)
    temp_path = None
    try:
        directory.mkdir(parents=True, exist_ok=True)
        payload = json.dumps({
            'fingerprint': result['fingerprint'],
            'fingerprint_source': result['fingerprint_source'],
            'symbols': result['symbols'],
            'warnings': result['warnings'],
        }, ensure_ascii=False, separators=(',', ':'))
        fd, raw_temp = tempfile.mkstemp(prefix='.tmp_axon_cache_', suffix='.json', dir=directory)
        temp_path = Path(raw_temp)
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            handle.write(payload)
        os.replace(temp_path, directory / f'v{PARSER_CACHE_VERSION}_{digest}.json')
        temp_path = None
        entries = sorted(directory.glob('v*_*.json'), key=lambda p: p.stat().st_mtime, reverse=True)
        for stale in entries[MAX_CACHE_ENTRIES:]:
            stale.unlink(missing_ok=True)
    except OSError:
        if temp_path and temp_path.exists():
            try:
                temp_path.unlink()
            except OSError:
                pass


def parse_firmware(path, cache_dir=None):
    source_path = Path(path)
    content = source_path.read_bytes()
    digest = hashlib.sha256(content).hexdigest() if cache_dir else ''
    if cache_dir:
        cached = _read_cache(cache_dir, digest, source_path.name)
        if cached is not None:
            return cached

    from elftools.elf.elffile import ELFFile
    from elftools.dwarf.dwarf_expr import DWARFExprParser

    elf = ELFFile(BytesIO(content))
    if elf.elfclass != 32 or not elf.little_endian or elf['e_type'] != 'ET_EXEC' or elf['e_machine'] != 'EM_ARM':
        raise ValueError('Expected a linked 32-bit little-endian ARM ELF/AXF executable.')
    if not elf.has_dwarf_info():
        raise ValueError('No DWARF debug information. Rebuild firmware with debug symbols.')
    dwarf = elf.get_dwarf_info(relocate_dwarf_sections=False)
    expressions = DWARFExprParser(dwarf.structs)
    warnings, rows, candidates = [], [], []
    skipped_locations = 0
    sections = list(elf.iter_sections())
    writable_ranges = {idx: [sec['sh_addr'], sec['sh_addr'] + sec['sh_size']]
                       for idx, sec in enumerate(sections) if (sec['sh_flags'] & 3) == 3}
    symtab = elf.get_section_by_name('.symtab')
    if symtab:
        # Keil armlink may set sh_size of compressed RW SHT_PROGBITS sections smaller than runtime RAM span.
        for symbol in symtab.iter_symbols():
            idx = symbol['st_shndx']
            sym_size = symbol['st_size']
            if idx in writable_ranges and symbol['st_info']['type'] == 'STT_OBJECT' and sym_size > 0:
                val = symbol['st_value']
                if val >= writable_ranges[idx][0] and val + sym_size > writable_ranges[idx][1]:
                    writable_ranges[idx][1] = val + sym_size
    allocated = tuple((start, end) for start, end in writable_ranges.values())

    unwrap_cache = {}
    size_cache = {}
    dims_cache = {}
    member_cache = {}

    def attr(die, name_key, default=None):
        value = die.attributes.get(name_key)
        return value.value if value else default

    def name(die):
        value = attr(die, 'DW_AT_name', b'')
        return value.decode('utf-8', 'replace') if isinstance(value, bytes) else str(value)

    def ref(die):
        return die.get_DIE_from_attribute('DW_AT_type') if 'DW_AT_type' in die.attributes else None

    def unwrap(die):
        if not die:
            return None
        cached = unwrap_cache.get(die.offset)
        if cached is not None or die.offset in unwrap_cache:
            return cached
        current = die
        seen = set()
        while current and current.tag in ('DW_TAG_typedef', 'DW_TAG_const_type', 'DW_TAG_volatile_type',
                                          'DW_TAG_restrict_type', 'DW_TAG_atomic_type'):
            if current.offset in seen:
                current = None
                break
            seen.add(current.offset)
            current = ref(current)
        unwrap_cache[die.offset] = current
        return current

    def dimensions(die):
        cached = dims_cache.get(die.offset)
        if cached is not None:
            return cached
        result = []
        for sub in die.iter_children():
            if sub.tag == 'DW_TAG_subrange_type':
                lower = attr(sub, 'DW_AT_lower_bound', 0)
                count = attr(sub, 'DW_AT_count')
                upper = attr(sub, 'DW_AT_upper_bound')
                if not isinstance(lower, int) or (count is None and not isinstance(upper, int)):
                    raise ValueError('dynamic array bound')
                count = count if count is not None else upper - lower + 1
                if not isinstance(count, int) or count < 0:
                    raise ValueError('invalid array bound')
                result.append((lower, count))
        if not result:
            raise ValueError('unsized array')
        frozen = tuple(result)
        dims_cache[die.offset] = frozen
        return frozen

    def size(die):
        die = unwrap(die)
        if not die:
            return 0
        cached = size_cache.get(die.offset)
        if cached is not None:
            return cached
        explicit = attr(die, 'DW_AT_byte_size')
        if explicit is not None:
            size_cache[die.offset] = explicit
            return explicit
        if die.tag == 'DW_TAG_array_type':
            value = size(ref(die))
            for _, count in dimensions(die):
                value *= count
            size_cache[die.offset] = value
            return value
        size_cache[die.offset] = 0
        return 0

    def member_offset(member):
        value = attr(member, 'DW_AT_data_member_location')
        if isinstance(value, int):
            return value
        if value is not None:
            ops = expressions.parse_expr(value)
            if len(ops) == 1 and ops[0].op_name == 'DW_OP_plus_uconst':
                return ops[0].args[0]
        raise ValueError('nonconstant member offset')

    def members_of(die):
        cached = member_cache.get(die.offset)
        if cached is not None:
            return cached
        items = []
        is_union = die.tag == 'DW_TAG_union_type'
        for member in die.iter_children():
            if member.tag != 'DW_TAG_member' or attr(member, 'DW_AT_external', False):
                continue
            member_name = name(member)
            suffix = '.' + member_name if member_name else ''
            try:
                if 'DW_AT_bit_size' in member.attributes:
                    raise ValueError('bitfield is not addressable')
                offset = 0 if is_union else member_offset(member)
                items.append((suffix, offset, ref(member), None))
            except ValueError as error:
                items.append((suffix, 0, None, str(error)))
        frozen = tuple(items)
        member_cache[die.offset] = frozen
        return frozen

    def expand(die, path_name, address, depth=0):
        if depth > 32 or len(rows) >= 100000:
            raise ValueError('expansion limit reached (32 levels / 100000 leaves)')
        die = unwrap(die)
        if not die:
            raise ValueError('missing type')
        tag = die.tag
        if tag in ('DW_TAG_structure_type', 'DW_TAG_class_type', 'DW_TAG_union_type'):
            for suffix, offset, member_type, err in members_of(die):
                child_path = path_name + suffix
                if err is not None:
                    warnings.append(f'{child_path}: {err}')
                    continue
                try:
                    expand(member_type, child_path, address + offset, depth + 1)
                except ValueError as error:
                    warnings.append(f'{child_path}: {error}')
        elif tag == 'DW_TAG_array_type':
            element = ref(die)
            dims = dimensions(die)
            elem_size = size(element)
            if elem_size <= 0:
                raise ValueError('unknown element size')
            strides = [elem_size] * len(dims)
            for idx in range(len(dims) - 2, -1, -1):
                strides[idx] = strides[idx + 1] * dims[idx + 1][1]

            def walk(index, prefix, base):
                if index == len(dims):
                    expand(element, prefix, base, depth + 1)
                    return
                lower, count = dims[index]
                if count > 100000:
                    raise ValueError('array expansion limit reached')
                stride = strides[index]
                for i in range(count):
                    walk(index + 1, f'{prefix}[{lower + i}]', base + stride * i)

            walk(0, path_name, address)
        else:
            base_type = unwrap(ref(die)) if tag == 'DW_TAG_enumeration_type' else die
            elem_size = size(die)
            key = (attr(base_type, 'DW_AT_encoding'), elem_size) if base_type else None
            if key not in TYPE_MAP or tag not in ('DW_TAG_base_type', 'DW_TAG_enumeration_type'):
                raise ValueError('unsupported type (pointer, double, or incomplete type)')
            tid, kind = TYPE_MAP[key]
            row = dict(path=path_name, address=address, type_id=tid, type=kind, size=elem_size)
            if tag == 'DW_TAG_enumeration_type':
                enum_map = {}
                for child in die.iter_children():
                    if child.tag != 'DW_TAG_enumerator':
                        continue
                    ename = name(child)
                    cval = attr(child, 'DW_AT_const_value')
                    if ename and cval is not None:
                        enum_map[str(int(cval))] = ename
                if enum_map:
                    row['enum_map'] = enum_map
            rows.append(row)

    for cu in dwarf.iter_CUs():
        cu_name = name(cu.get_top_DIE())
        for die in cu.iter_DIEs():
            if die.tag != 'DW_TAG_variable' or 'DW_AT_location' not in die.attributes:
                continue
            location = die.attributes['DW_AT_location']
            if location.form not in ('DW_FORM_exprloc', 'DW_FORM_block', 'DW_FORM_block1', 'DW_FORM_block2', 'DW_FORM_block4'):
                skipped_locations += 1
                continue
            ops = expressions.parse_expr(location.value)
            if len(ops) != 1 or ops[0].op_name != 'DW_OP_addr':
                continue  # Stack locals and computed locations are not static RAM symbols.
            address = ops[0].args[0]
            if not any(start <= address < end for start, end in allocated):
                continue
            declaration = die.get_DIE_from_attribute('DW_AT_specification') if 'DW_AT_specification' in die.attributes else die
            variable_name = name(declaration) or name(die)
            if not variable_name:
                continue
            scope, parent = [], die.get_parent()
            while parent and parent.tag != 'DW_TAG_compile_unit':
                if name(parent):
                    scope.insert(0, name(parent))
                parent = parent.get_parent()
            variable_name = '::'.join(scope + [variable_name])
            candidates.append((variable_name, cu_name, die, declaration, address))
    counts = Counter(item[0] for item in candidates)
    seen_paths = set()
    for variable_name, cu_name, die, declaration, address in candidates:
        label = f'{cu_name}::{variable_name}' if counts[variable_name] > 1 else variable_name
        if label in seen_paths:
            warnings.append(f'{label}: ambiguous duplicate skipped')
            continue
        seen_paths.add(label)
        try:
            expand(ref(die) or ref(declaration), label, address)
        except ValueError as error:
            warnings.append(f'{label}: {error}')

    fingerprint, source = 0, 'Missing g_telemetry_build_stamp'
    if symtab:
        for symbol in symtab.get_symbol_by_name('g_telemetry_build_stamp') or []:
            index = symbol['st_shndx']
            sym_size = symbol['st_size']
            if not isinstance(index, int) or sym_size <= 0:
                continue
            section = elf.get_section(index)
            offset = symbol['st_value'] - section['sh_addr']
            if section['sh_type'] != 'SHT_NOBITS' and 0 <= offset <= section['sh_size'] - sym_size:
                stamp = section.data()[offset:offset + sym_size].split(b'\0', 1)[0]
                fingerprint = zlib.crc32(stamp)
                source = 'CRC32(g_telemetry_build_stamp)'
                break
    if not rows:
        warnings.append('No supported static RAM leaves found.')
    if skipped_locations:
        warnings.insert(0, f'{skipped_locations} dynamic/location-list variables skipped (includes optimized stack locals).')
    result = dict(name=source_path.name, fingerprint=fingerprint, fingerprint_source=source, symbols=rows, warnings=warnings)
    if cache_dir:
        _write_cache(cache_dir, digest, result)
    return result
