"""エアコンの状態を読む. 送るのは読み取りだけで、運転を変える命令は送らない.

ECHONET Lite (UDP 3610, ESV 0x62) の読み方はこのファイルに、三菱重工のものは wfrac.py にある.
"""

import ipaddress
import os
import socket
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import wfrac

PORT = 3610
AIRCON = bytes.fromhex("013001")      # 家庭用エアコン
CONTROLLER = bytes.fromhex("05ff01")  # こちら側 (コントローラー)
EPC_POWER, EPC_MODE, EPC_TARGET, EPC_ROOM, EPC_OUTDOOR, EPC_MODEL, EPC_ID = 0x80, 0xB0, 0xB3, 0xBB, 0xBE, 0x8C, 0x83
MODES = {0x41: "自動", 0x42: "冷房", 0x43: "暖房", 0x44: "除湿", 0x45: "送風"}

# 設定画面で選べる項目と、読むのに使う番号
ITEMS = {"室温": (EPC_ROOM,), "設定温度": (EPC_TARGET,), "外気温": (EPC_OUTDOOR,), "運転": (EPC_POWER, EPC_MODE)}

_lock = threading.Lock()  # 3610 番は同時に 1 つしか使えない


class AirError(Exception):
    pass


def valid_address(text) -> bool:
    """家の中の IPv4 アドレスか (外のネットワークへは送らない)."""
    try:
        a = ipaddress.IPv4Address(text)
    except ValueError:
        return False
    return a.is_private and not (a.is_loopback or a.is_link_local or a.is_multicast or a.is_unspecified or a.is_reserved)


def _ask(sock, ip: str, epc: int, timeout: float, tries: int):
    """1 項目を聞く. 値のバイト列、対応していない項目なら b"" を返す. 返事がなければ None."""
    for _ in range(tries):
        tid = os.urandom(2)
        sock.sendto(b"\x10\x81" + tid + CONTROLLER + AIRCON + bytes([0x62, 1, epc, 0]), (ip, PORT))
        end = time.monotonic() + timeout
        while (left := end - time.monotonic()) > 0:
            sock.settimeout(left)
            try:
                d, _ = sock.recvfrom(1500)
            except (TimeoutError, ConnectionError):
                continue
            # 差出人の IP は経路によって変わることがあるので、番号 (tid) と機器の種類で見分ける
            if (len(d) >= 14 and d[:4] == b"\x10\x81" + tid and d[4:7] == AIRCON and d[10] in (0x72, 0x52)
                    and d[12] == epc and len(d) >= 14 + d[13]):
                return d[14:14 + d[13]] if d[10] == 0x72 else b""
    return None


def _celsius(raw):
    """1 バイトの符号付きの温度. 0x7E (測れない) などの特別な値は None."""
    if not raw or len(raw) != 1 or raw[0] in (0x7E, 0x7F, 0x80):
        return None
    return int.from_bytes(raw, "big", signed=True)


def _text(raw):
    return (raw or b"").split(b"\0")[0].decode("ascii", "replace").strip() or None


def _key(number, model):
    """機器を見分ける値. 1 台ごとの番号 (0x83) があればそれを、なければ型番を使う."""
    if number and any(number[4:]):  # 先頭の 4 バイトは形式とメーカー
        return "id:" + number.hex()
    return f"model:{_text(model)}"


def read_echonet(ip: str, items, key=None, timeout: float = 2.5, tries: int = 2) -> dict:
    raw = {}
    with _lock, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        try:
            sock.bind(("", PORT))  # 返事を必ず 3610 番に返す機器があるので、こちらも 3610 番で待つ
        except OSError:
            raise AirError("3610 番のポートをほかのソフトが使っているため、エアコンを読めません") from None
        try:
            who = (EPC_MODEL, EPC_ID) if key is None else (EPC_ID,) if key.startswith("id:") else (EPC_MODEL,)
            for epc in (*who, *(e for i in ITEMS if i in items for e in ITEMS[i])):
                raw[epc] = _ask(sock, ip, epc, timeout, tries)
                if raw[epc] is None:
                    raise AirError("エアコンから返事がありません")
        except OSError as e:
            raise AirError(f"エアコンに送れません: {e.strerror or e}") from None
    out = {"model": _text(raw.get(EPC_MODEL)), "key": _key(raw.get(EPC_ID), raw.get(EPC_MODEL))}
    if "室温" in items:
        out["室温"] = _celsius(raw[EPC_ROOM])
    if "外気温" in items:
        out["外気温"] = _celsius(raw[EPC_OUTDOOR])
    if "設定温度" in items:
        t = _celsius(raw[EPC_TARGET])
        out["設定温度"] = t if t is not None and 0 <= t <= 50 else None  # 自動運転などで決まっていないときは範囲外の値になる
    if "運転" in items:
        out["on"] = {b"\x30": True, b"\x31": False}.get(raw[EPC_POWER])
        out["mode"] = MODES.get(raw[EPC_MODE][0], "その他") if raw[EPC_MODE] else None
    return out


def find_echonet(hosts: list, key=None) -> dict:
    """hosts に読み取りを送り、見つかったエアコンの {アドレス: 型番} を返す. key があれば、その機器だけ."""
    epc = EPC_ID if key and key.startswith("id:") else EPC_MODEL
    found = {}
    with _lock, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        try:
            sock.bind(("", PORT))
        except OSError:
            raise AirError("3610 番のポートをほかのソフトが使っているため、エアコンを探せません") from None
        for _ in range(2):  # 取りこぼしに備えて 2 回聞く
            asked = {}  # 番号 (tid) -> 聞いた相手
            for ip in hosts:
                tid = os.urandom(2)
                while tid in asked:
                    tid = os.urandom(2)
                asked[tid] = ip
                try:
                    sock.sendto(b"\x10\x81" + tid + CONTROLLER + AIRCON + bytes([0x62, 1, epc, 0]), (ip, PORT))
                except OSError:
                    pass  # 使われていないアドレス
                time.sleep(0.005)
            end = time.monotonic() + 3
            while (left := end - time.monotonic()) > 0:
                sock.settimeout(left)
                try:
                    d, _ = sock.recvfrom(1500)
                except (TimeoutError, OSError):
                    continue
                if (len(d) >= 14 and d[2:4] in asked and d[4:7] == AIRCON and d[10] in (0x72, 0x52) and d[12] == epc
                        and len(d) >= 14 + d[13]):
                    raw = d[14:14 + d[13]]
                    if key is None or _key(raw if epc == EPC_ID else None, raw if epc == EPC_MODEL else None) == key:
                        found[asked[d[2:4]]] = _text(raw) if epc == EPC_MODEL else None
    return found


# つなぎ方の種類. verified は、実機で読めることを確かめた機種 (設定画面に出す)
TYPES = {
    "echonet": {"label": "ECHONET Lite 対応（富士通ゼネラルなど）", "read": read_echonet, "find": find_echonet,
                "verified": "富士通ゼネラル ノクリア AS-Z565S2W",
                "note": "「ECHONET Lite」に対応したほかのエアコンでも使える可能性がありますが、確かめていません。"
                        "外気温は、停止中は正しく取れないことがあります。"},
    "wfrac": {"label": "三菱重工（Smart M-Air 対応）", "read": wfrac.read, "find": wfrac.find,
              "verified": "三菱重工 SRK2824S-W",
              "note": "メーカーが公開した方法ではないため、エアコンやアプリの更新で読めなくなることがあります。"
                      "外気温は運転中だけ記録します。"},
}


def read_air(kind: str, ip: str, items=tuple(ITEMS), key=None) -> dict:
    """エアコンを読む. 返すのは model, key (機器を見分ける値) と、items に当たる 室温・設定温度・外気温・on・mode."""
    if not valid_address(ip):
        raise AirError("エアコンのアドレスが正しくありません")
    try:
        r = TYPES[kind]["read"](ip, items, key)
    except wfrac.WfracError as e:
        raise AirError(str(e)) from None
    wanted = {"model", "key", *(i for i in items if i != "運転"), *(("on", "mode") if "運転" in items else ())}
    return {k: v for k, v in r.items() if k in wanted}


def find_air(kind: str, last: str, key: str, skip=()) -> list:
    """前のアドレスと同じネットワーク (末尾だけが違う 254 個) から、key の機器を探す. 送るのは読み取りだけ."""
    if not valid_address(last):
        raise AirError("エアコンのアドレスが正しくありません")
    return sorted(TYPES[kind]["find"]([h for h in _neighbors(last) if h not in skip], key))


def _neighbors(ip: str) -> list:
    return [str(h) for h in ipaddress.IPv4Network(f"{ip}/24", strict=False).hosts()]


def list_air(addresses: list) -> list:
    """NAS のアドレスと同じネットワークにあるエアコンの一覧 [{"type", "address", "model"}]. 送るのは読み取りだけ."""
    hosts = list(dict.fromkeys(h for a in addresses if valid_address(a) for h in _neighbors(a) if h not in addresses))
    if not hosts:
        raise AirError("NAS のアドレスが分からないため、探せません。アドレスを直接入れてください")
    with ThreadPoolExecutor(len(TYPES)) as pool:
        jobs = {kind: pool.submit(t["find"], hosts) for kind, t in TYPES.items()}
        found = [{"type": kind, "address": ip, "model": model} for kind, job in jobs.items() for ip, model in job.result().items()]
    return sorted(found, key=lambda f: ipaddress.IPv4Address(f["address"]))
