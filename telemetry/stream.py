"""JustFloat binary telemetry frame decoder."""
import struct

JUSTFLOAT_TAIL = b'\x00\x00\x80\x7f'
_POS_INF = float('inf')


class FrameSyncError(ValueError):
    """Raised when incoming bytes violate the locked JustFloat channel layout."""


class JustFloatDecoder:
    """Decode fixed-channel little-endian JustFloat frames from a byte stream."""

    def __init__(self, channel_count: int):
        if type(channel_count) is not int or not 1 <= channel_count <= 255:
            raise ValueError('Channel count must be an integer between 1 and 255.')
        self.channel_count = channel_count
        self.payload_size = 4 * channel_count
        self.frame_size = self.payload_size + 4
        self._struct = struct.Struct(f'<{channel_count}f')
        self._buf = bytearray()
        self.synced = False

    def feed(self, chunk: bytes) -> list[tuple[float, ...]]:
        if not chunk:
            return []
        self._buf.extend(chunk)
        frames: list[tuple[float, ...]] = []

        if not self.synced:
            pos = 0
            while True:
                idx = self._buf.find(JUSTFLOAT_TAIL, pos)
                if idx == -1:
                    if (pos == 0 and len(self._buf) >= self.frame_size + 4) or len(self._buf) >= 2 * self.frame_size + 4:
                        raise FrameSyncError('未在预期帧长内检测到 JustFloat 帧尾，通道数或数据格式不符。')
                    return frames
                if idx > self.payload_size + 3:
                    raise FrameSyncError('首帧长度超过锁定通道数，通道数或数据格式不符。')

                if idx == self.payload_size:
                    vals = self._struct.unpack_from(self._buf, 0)
                    if _POS_INF not in vals:
                        frames.append(vals)
                        del self._buf[:self.frame_size]
                        self.synced = True
                        break

                start = idx + 4
                if len(self._buf) < start + self.frame_size:
                    if len(self._buf) >= 2 * self.frame_size + 4:
                        raise FrameSyncError('无法按锁定通道数同步 JustFloat 帧边界。')
                    return frames

                if self._buf[start + self.payload_size:start + self.frame_size] == JUSTFLOAT_TAIL:
                    vals = self._struct.unpack_from(self._buf, start)
                    if _POS_INF not in vals:
                        frames.append(vals)
                        del self._buf[:start + self.frame_size]
                        self.synced = True
                        break

                pos = idx + 1
                if len(self._buf) >= 2 * self.frame_size + 4 and pos > self.payload_size + 3:
                    raise FrameSyncError('通道数或帧边界与 JustFloat 协议不符。')

        cursor = 0
        buf = self._buf
        frame_size = self.frame_size
        payload_size = self.payload_size
        buf_len = len(buf)
        while buf_len - cursor >= frame_size:
            if buf[cursor + payload_size:cursor + frame_size] != JUSTFLOAT_TAIL:
                del buf[:cursor]
                raise FrameSyncError('JustFloat 帧尾位置不符，设备通道数或帧边界已变化。')
            vals = self._struct.unpack_from(buf, cursor)
            if _POS_INF in vals:
                del buf[:cursor]
                raise FrameSyncError('帧载荷内出现非预期 JustFloat 帧尾，通道数不符。')
            frames.append(vals)
            cursor += frame_size
        if cursor:
            del buf[:cursor]
        return frames
