"""Synology NAS から SNMP で温度・ディスクの健康状態・CPU 使用率を取得する."""

import os
import re
import time
from pathlib import Path

from snmp import SnmpClient

SYNO = "1.3.6.1.4.1.6574"
OID_SYSTEM_STATUS = SYNO + ".1.1.0"
OID_TEMPERATURE = SYNO + ".1.2.0"
OID_POWER_STATUS = SYNO + ".1.3.0"
OID_SYSTEM_FAN = SYNO + ".1.4.1.0"
OID_CPU_FAN = SYNO + ".1.4.2.0"
OID_MODEL = SYNO + ".1.5.1.0"
OID_DSM_VERSION = SYNO + ".1.5.3.0"
DISK_TABLE = SYNO + ".2.1.1"   # .2 ID, .3 型番, .4 種類, .5 状態, .6 温度, .11 残り寿命
OID_MEMORY_USAGE = SYNO + ".1.7.2.0"  # メモリ使用率 (%)
RAID_TABLE = SYNO + ".3.1.1"   # .2 名前, .4 空き容量, .5 全体の容量 (ボリュームとストレージプール)
SMART_TABLE = SYNO + ".5.1.1"  # .2 デバイス, .3 項目名, .8 生の値
OID_CPU_IDLE = "1.3.6.1.4.1.2021.11.11.0"
IF_TABLE = "1.3.6.1.2.1.31.1.1.1"     # .1 名前, .6 受信バイト数, .10 送信バイト数 (どちらも累計)
IF_STATUS = "1.3.6.1.2.1.2.2.1.8"     # 1 = つながっている
IP_IFINDEX = "1.3.6.1.2.1.4.20.1.2"   # IP アドレス -> LAN の番号
OID_UPTIME = "1.3.6.1.2.1.25.1.1.0"  # hrSystemUptime (NAS 本体の稼働時間)

STATUS = {1: "正常", 2: "異常"}
DISK_STATUS = {1: "正常", 2: "初期化済み", 3: "未初期化", 4: "システム領域破損", 5: "破損"}

# SMART の項目名はメーカーで違うので、意味ごとに候補を並べて最初に見つかったものを使う
SMART_KEYS = {
    "power_on_hours": ["Power_On_Hours"],
    # Seagate (ST8000VN004 など) は Retired_Sectors_Count / Pending-Sparing_Count などの名前で返す
    "reallocated": ["Reallocated_Sector_Ct", "Reallocate_NAND_Blk_Cnt", "Reallocated_NAND_Blk_Cnt",
                    "Retired_Sectors_Count"],
    "pending": ["Current_Pending_Sector", "Current_Pending_ECC_Cnt", "Pending-Sparing_Count"],
    "uncorrectable": ["Offline_Uncorrectable", "Uncorrectable_Sectors_Count",
                      "Reported_Uncorrect", "Reported_Uncorrectables"],
    "crc_errors": ["UDMA_CRC_Error_Count", "Ultra_DMA_CRC_Error_Count"],
}
SMART_INTERVAL_SEC = 600  # SMART はほとんど変わらないので 10 分ごとに取得

_smart_cache = {"ts": 0.0, "data": []}


HWMON = Path("/sys/class/hwmon")


def cpu_temperatures(host: str) -> dict:
    """CPU の温度 {"CPU": 全体, "CPU コア 0": コア別, ...}.

    Synology の SNMP には項目がないので、Linux のセンサー (coretemp) を直接読む.
    読めるのは自分が動いている機械の値だけなので、取得先が自分自身でないとき (PC で試すとき) は空.
    Intel 以外などでセンサーがない NAS でも空.
    """
    if host not in ("127.0.0.1", "localhost"):
        return {}
    out = {}
    try:
        for dev in sorted(HWMON.glob("hwmon*")):
            if (dev / "name").read_text().strip() != "coretemp":
                continue
            for label in sorted(dev.glob("temp*_label")):
                name = label.read_text().strip()
                value = round(int((dev / label.name.replace("_label", "_input")).read_text()) / 1000)
                if name.startswith("Physical id"):
                    out.setdefault("CPU", value)
                elif name.startswith("Core "):
                    out[f"CPU コア {name[5:]}"] = value
    except (OSError, ValueError):
        pass
    return out


def _table(client: SnmpClient, base: str) -> dict:
    rows: dict = {}
    for oid, val in client.walk(base).items():
        col, idx = oid[len(base) + 1:].split(".", 1)
        rows.setdefault(idx, {})[col] = val
    return rows


def _smart(client: SnmpClient) -> list:
    devices: dict = {}
    for row in _table(client, SMART_TABLE).values():
        dev = str(row.get("2", "")).replace("/dev/", "")
        devices.setdefault(dev, {})[row.get("3")] = row.get("8")
    out = []
    for dev, attrs in devices.items():
        item = {"device": dev}
        for key, names in SMART_KEYS.items():
            item[key] = next((attrs[n] for n in names if n in attrs), None)
        out.append(item)
    return out


USB_MAX_AGE_SEC = 900  # これより古い書き出しは使わない (タスクが止まっているのに、同じ値を記録し続けないため)
_usb_known: dict = {}  # デバイス名 -> 最後に読めた内容. 休止中は型番も読めないので、それまでの分を使う


def usb_disks() -> list:
    """USB HDD の温度と SMART. Synology の SNMP には出ないので、DSM のタスク (tools/usb-disks.sh) が書き出したものを読む.

    ファイルがない・古い・USB HDD がつながっていないときは空. 休止中の HDD は温度だけ None にする.
    """
    default = Path(__file__).parent.parent / "data" / "nas-temp.db"
    path = Path(os.environ.get("DB_PATH") or default).with_name("usb-disks.txt")
    try:
        if time.time() - path.stat().st_mtime > USB_MAX_AGE_SEC:
            return []
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return []
    out, seen = [], {}
    for block in re.split(r"^@@ ", text, flags=re.M)[1:]:
        dev = block.split("\n", 1)[0].strip()
        disk = _usb_parse(dev, block)
        if disk:
            _usb_known[dev] = disk
        elif re.search(r"\b(STANDBY|SLEEP)\b", block) and dev in _usb_known:
            disk = {**_usb_known[dev], "temperature": None, "status": "休止中"}
        else:
            continue  # USB メモリなど、SMART を読めないもの
        # DSM の「USB Disk 2」の番号や sdq などの名前は挿し直すと変わるので、変わらない型番で呼ぶ
        name = "USB " + disk["model"].split("-")[0]
        seen[name] = seen.get(name, 0) + 1
        out.append({"id": name if seen[name] == 1 else f"{name} ({seen[name]})", **disk})
    return out


def _usb_parse(dev: str, text: str) -> dict | None:
    """smartctl の出力 1 台分. 型番か SMART の表がなければ None."""
    model = re.search(r"^Device Model:\s*(.+)", text, re.M)
    attrs = {m[1]: int(m[2]) for m in re.finditer(
        r"^\s*\d+\s+(\S+)\s+0x[0-9a-f]+(?:\s+\S+){6}\s+(\d+)", text, re.M)}
    if not model or not attrs:
        return None
    temp = attrs.get("Temperature_Celsius", attrs.get("Airflow_Temperature_Cel"))
    smart = {key: next((attrs[n] for n in names if n in attrs), None) for key, names in SMART_KEYS.items()}
    health = re.search(r"overall-health.*:\s*(\w+)", text)
    return {
        "model": model[1].strip(),
        "type": "HDD" if re.search(r"^Rotation Rate:\s*\d+ rpm", text, re.M) else "SSD",
        "status": "不明" if not health else "正常" if health[1] == "PASSED" else "異常",
        "temperature": temp if temp is not None and 0 < temp < 120 else None,
        "remain_life": None,
        "smart": {"device": dev, **smart},
    }


def _volumes(client: SnmpClient) -> list:
    """ボリュームごとの使用率. ストレージプールの行は、ボリュームに割り当て済みの量なので使わない."""
    out = []
    for row in _table(client, RAID_TABLE).values():
        name, free, total = str(row.get("2", "")), row.get("4"), row.get("5")
        if name.startswith("Volume") and isinstance(free, int) and isinstance(total, int) and total > 0:
            out.append({"id": name, "usage": round((total - free) / total * 100, 1)})
    return out


_net_prev: dict = {}  # LAN の名前 -> (取得した時刻, 受信の累計, 送信の累計)


def _network(client: SnmpClient) -> list:
    """LAN ごとの通信量 (KB/秒). 累計しか取れないので、前回の取得との差から求める.

    Docker の内部やつながっていない LAN は除き、IP アドレスのある LAN ポートだけを対象にする.
    初回と、NAS の再起動で累計が 0 に戻ったときは None.
    """
    ips = {str(idx): oid[len(IP_IFINDEX) + 1:] for oid, idx in client.walk(IP_IFINDEX).items()}
    status = client.walk(IF_STATUS)
    now = time.time()
    out = []
    for idx, row in _table(client, IF_TABLE).items():
        name, rx, tx = str(row.get("1", "")), row.get("6"), row.get("10")
        if (idx not in ips or ips[idx].startswith("169.254.") or status.get(f"{IF_STATUS}.{idx}") != 1
                or not re.fullmatch(r"(ovs_)?(eth|bond)\d+", name)
                or not isinstance(rx, int) or not isinstance(tx, int)):
            continue
        prev, _net_prev[name] = _net_prev.get(name), (now, rx, tx)
        rates = {"rx": None, "tx": None}
        if prev and now > prev[0] and rx >= prev[1] and tx >= prev[2]:
            sec = now - prev[0]
            rates = {"rx": round((rx - prev[1]) / sec / 1000, 1), "tx": round((tx - prev[2]) / sec / 1000, 1)}
        out.append({"id": name, "ip": ips[idx], **rates})
    return out


def collect(client: SnmpClient) -> dict:
    cpu_temps = cpu_temperatures(client.addr[0])  # SNMP の取得で CPU が働く前に読む
    s = client.get(OID_SYSTEM_STATUS, OID_TEMPERATURE, OID_POWER_STATUS, OID_SYSTEM_FAN,
                   OID_CPU_FAN, OID_MODEL, OID_DSM_VERSION, OID_CPU_IDLE, OID_UPTIME,
                   OID_MEMORY_USAGE)

    rows = _table(client, DISK_TABLE)
    disks = []
    for idx in sorted(rows, key=lambda i: int(i.split(".")[0])):
        r = rows[idx]
        life = r.get("11")
        disks.append({
            "id": r.get("2") or f"Disk {idx}",
            "model": (r.get("3") or "").strip(),
            "type": r.get("4"),
            "status": DISK_STATUS.get(r.get("5"), str(r.get("5"))),
            "temperature": r.get("6"),
            "remain_life": life if isinstance(life, int) and 0 <= life <= 100 else None,
        })

    now = time.time()
    if now - _smart_cache["ts"] > SMART_INTERVAL_SEC:
        try:
            _smart_cache.update(ts=now, data=_smart(client))
        except Exception:
            pass  # SMART が取れなくても温度の取得は続ける
    smart = _smart_cache["data"]
    # ディスクと SMART のデバイスが同じ数なら順番どおりに対応づける
    matched = len(smart) == len(disks)
    if matched:
        for d, sm in zip(disks, smart):
            d["smart"] = sm
    try:
        disks += usb_disks()
    except Exception:
        pass  # USB HDD が読めなくても、ほかの取得は続ける

    try:
        volumes = _volumes(client)
    except Exception:
        volumes = []  # 容量が取れなくても温度の取得は続ける

    try:
        network = _network(client)
    except Exception:
        network = []

    cpu_idle = s.get(OID_CPU_IDLE)
    uptime = s.get(OID_UPTIME)
    return {
        "model": s.get(OID_MODEL),
        "dsm_version": s.get(OID_DSM_VERSION),
        "system_status": STATUS.get(s.get(OID_SYSTEM_STATUS), "不明"),
        "power_status": STATUS.get(s.get(OID_POWER_STATUS), "不明"),
        "system_fan": STATUS.get(s.get(OID_SYSTEM_FAN), "不明"),
        "cpu_fan": STATUS.get(s.get(OID_CPU_FAN), "不明"),
        "cpu_usage": None if cpu_idle is None else max(0, 100 - cpu_idle),
        "uptime_sec": None if uptime is None else uptime // 100,
        "memory_usage": s.get(OID_MEMORY_USAGE),
        "volumes": volumes,
        "network": network,
        "cpu_temperature": cpu_temps.get("CPU"),
        "cpu_temperatures": cpu_temps,
        "system_temperature": s.get(OID_TEMPERATURE),  # CPU 温度が読めない NAS での代わり
        "disks": disks,
        "smart_unmatched": [] if matched else smart,
    }
