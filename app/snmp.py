"""標準ライブラリだけで書いた最小限の SNMP v2c クライアント (GET / GETBULK ウォーク)."""

import random
import socket

# ---- BER エンコード ----------------------------------------------------------


def _len(n: int) -> bytes:
    if n < 0x80:
        return bytes([n])
    b = n.to_bytes((n.bit_length() + 7) // 8, "big")
    return bytes([0x80 | len(b)]) + b


def _tlv(tag: int, value: bytes) -> bytes:
    return bytes([tag]) + _len(len(value)) + value


def _int(v: int) -> bytes:
    return _tlv(0x02, v.to_bytes(max(1, (v.bit_length() + 8) // 8), "big", signed=True))


def _oid(oid: str) -> bytes:
    parts = [int(p) for p in oid.strip(".").split(".")]
    out = bytearray([parts[0] * 40 + parts[1]])
    for p in parts[2:]:
        chunk = [p & 0x7F]
        p >>= 7
        while p:
            chunk.append(0x80 | (p & 0x7F))
            p >>= 7
        out += bytes(reversed(chunk))
    return _tlv(0x06, bytes(out))


# ---- BER デコード ------------------------------------------------------------


def _read(data: bytes, pos: int):
    tag = data[pos]
    n = data[pos + 1]
    pos += 2
    if n & 0x80:
        k = n & 0x7F
        n = int.from_bytes(data[pos:pos + k], "big")
        pos += k
    return tag, data[pos:pos + n], pos + n


def _decode_oid(b: bytes) -> str:
    parts = [b[0] // 40, b[0] % 40]
    v = 0
    for c in b[1:]:
        v = (v << 7) | (c & 0x7F)
        if not c & 0x80:
            parts.append(v)
            v = 0
    return ".".join(map(str, parts))


class EndOfMib:
    """noSuchObject / noSuchInstance / endOfMibView を表す."""


END = EndOfMib()


def _decode_value(tag: int, b: bytes):
    if tag == 0x02:
        return int.from_bytes(b, "big", signed=True)
    if tag in (0x41, 0x42, 0x43, 0x46):  # Counter32, Gauge32, TimeTicks, Counter64
        return int.from_bytes(b, "big")
    if tag == 0x04:
        return b.decode("utf-8", "replace").rstrip("\x00")
    if tag == 0x06:
        return _decode_oid(b)
    if tag == 0x40:
        return ".".join(map(str, b))
    if tag in (0x80, 0x81, 0x82):
        return END
    return None


def _children(b: bytes):
    pos = 0
    while pos < len(b):
        tag, val, pos = _read(b, pos)
        yield tag, val


# ---- クライアント ------------------------------------------------------------


class SnmpError(Exception):
    pass


class SnmpClient:
    def __init__(self, host: str, community: str = "public", port: int = 161,
                 timeout: float = 3.0, retries: int = 2):
        self.addr = (host, port)
        self.community = community.encode()
        self.timeout = timeout
        self.retries = retries

    def _request(self, pdu_tag: int, oids, a: int = 0, b: int = 0):
        req_id = random.randint(1, 0x7FFFFFFF)
        varbinds = b"".join(_tlv(0x30, _oid(o) + b"\x05\x00") for o in oids)
        pdu = _tlv(pdu_tag, _int(req_id) + _int(a) + _int(b) + _tlv(0x30, varbinds))
        msg = _tlv(0x30, _int(1) + _tlv(0x04, self.community) + pdu)

        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.settimeout(self.timeout)
            for _ in range(self.retries + 1):
                s.sendto(msg, self.addr)
                try:
                    while True:
                        data, _ = s.recvfrom(65535)
                        result = self._parse(data, req_id)
                        if result is not None:
                            return result
                except socket.timeout:
                    continue
        raise SnmpError(f"SNMP タイムアウト: {self.addr[0]}:{self.addr[1]}")

    @staticmethod
    def _parse(data: bytes, req_id: int):
        _, msg, _ = _read(data, 0)
        items = list(_children(msg))
        _, pdu = items[2]
        fields = list(_children(pdu))
        if int.from_bytes(fields[0][1], "big", signed=True) != req_id:
            return None  # 別リクエストへの応答
        err = int.from_bytes(fields[1][1], "big")
        if err:
            raise SnmpError(f"SNMP エラー status={err}")
        out = []
        for _, vb in _children(fields[3][1]):
            (_, oid_b), (vtag, val_b) = list(_children(vb))
            out.append((_decode_oid(oid_b), _decode_value(vtag, val_b)))
        return out

    def get(self, *oids) -> dict:
        """スカラー値を取得. 存在しない OID は結果に含めない."""
        return {o: v for o, v in self._request(0xA0, oids) if v is not END}

    def walk(self, base: str, max_repetitions: int = 25) -> dict:
        """base 以下のすべての OID を GETBULK で取得."""
        base = base.strip(".")
        prefix = base + "."
        result = {}
        current = base
        while True:
            rows = self._request(0xA5, [current], 0, max_repetitions)
            if not rows:
                return result
            for oid, val in rows:
                if val is END or not oid.startswith(prefix):
                    return result
                result[oid] = val
                current = oid
