"""NAS 温度モニター: 定期収集 + SQLite 保存 + Web 表示 (標準ライブラリのみ)."""

import csv
import io
import json
import logging
import math
import os
import shutil
import sqlite3
import tempfile
import threading
import time
import zipfile
import zlib
from datetime import datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from collector import collect, cpu_temperatures
from snmp import SnmpClient, SnmpError

# PC で直接動かすとき用: プロジェクト直下の .env を読む (環境変数が優先)
_env = Path(__file__).parent.parent / ".env"
if _env.exists():
    for _line in _env.read_text(encoding="utf-8").splitlines():
        if "=" in _line and not _line.lstrip().startswith("#"):
            _k, _v = _line.split("=", 1)
            os.environ.setdefault(_k.strip(), _v.strip())

SNMP_HOST = os.environ.get("SNMP_HOST", "127.0.0.1")
SNMP_PORT = int(os.environ.get("SNMP_PORT", "161"))
SNMP_COMMUNITY = os.environ.get("SNMP_COMMUNITY") or "public"      # 画面で設定したものがあれば、そちらを使う
INTERVAL_SEC = int(os.environ.get("INTERVAL_SEC", "60"))          # NAS から取得する間隔 (画面の現在値)
TEMP_RECORD_SEC = int(os.environ.get("TEMP_RECORD_SEC", "300"))    # 温度・CPU を保存する間隔 (この間の平均)
LIFE_RECORD_SEC = int(os.environ.get("LIFE_RECORD_SEC", "86400"))  # SSD 寿命・ディスクのエラー数を保存する間隔
RETENTION_DAYS = int(os.environ.get("RETENTION_DAYS", "0"))        # 保存日数 (0 = 無期限)
HTTP_PORT = int(os.environ.get("HTTP_PORT", "8080"))
DB_PATH = os.environ.get("DB_PATH", str(Path(__file__).parent.parent / "data" / "nas-temp.db"))
STATIC_DIR = Path(__file__).parent / "static"
MAX_POINTS = 600  # グラフ 1 系列あたりの最大点数

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("nas-temp")

state = {"ts": None, "data": None, "error": None, "last_success": None}
state_lock = threading.Lock()
# 書き込みは 1 つずつ行う (年ごとの削除は時間がかかるので、その間の記録は失敗させずに待たせる)
write_lock = threading.Lock()


def db_connect():
    Path(DB_PATH).parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB_PATH, timeout=10)
    con.execute("PRAGMA journal_mode=WAL")
    return con


def init_db():
    with db_connect() as con:
        con.execute("CREATE TABLE IF NOT EXISTS readings ("
                    " ts INTEGER NOT NULL, sensor TEXT NOT NULL, value REAL NOT NULL)")
        con.execute("CREATE INDEX IF NOT EXISTS idx_readings_ts ON readings(ts)")
        # 旧版のデータベースには kind 列がないので追加する (既存の行はすべて温度)
        cols = [r[1] for r in con.execute("PRAGMA table_info(readings)")]
        if "kind" not in cols:
            con.execute("ALTER TABLE readings ADD COLUMN kind TEXT NOT NULL DEFAULT 'temp'")
        con.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        # 長期間のグラフを速く出すための索引 (種類 + 時刻)
        con.execute("CREATE INDEX IF NOT EXISTS idx_readings_kind_ts ON readings(kind, ts)")


# 温度(℃) / CPU・メモリ使用率(%) / 通信量(KB/秒) / ボリューム使用率(%) / SSD 残り寿命(%) / ディスクのエラー数(件) と、
# それぞれの保存間隔の既定値 (設定画面で変えたものは record_sec() で読む)
RECORD_SEC = {"temp": TEMP_RECORD_SEC, "cpu": TEMP_RECORD_SEC, "net": TEMP_RECORD_SEC,
              "volume": LIFE_RECORD_SEC, "life": LIFE_RECORD_SEC, "smart": LIFE_RECORD_SEC}
KINDS = tuple(RECORD_SEC)
# 設定画面で選べる保存間隔 (秒). ここにない寿命は、めったに変わらない値なので固定
MINUTES, HOURS = (60, 300, 600, 1800, 3600), (3600, 21600, 43200, 86400)
INTERVAL_CHOICES = {"temp": MINUTES, "cpu": MINUTES, "net": MINUTES, "volume": HOURS, "smart": HOURS}
DAILY = ("volume", "life", "smart")  # 区間で最初に取れた値を 1 つだけ保存する種類
# グラフ用にまとめるとき: エラー数は増えた瞬間を見逃さないよう最大値、それ以外は平均
AGG = {"smart": "MAX"}
SMART_LABELS = {"reallocated": "代替処理済み", "pending": "代替待ち",
                "uncorrectable": "修正不能", "crc_errors": "CRC エラー"}


def catalog(data: dict) -> list:
    """この NAS でいま取れている項目 [(kind, sensor, value), ...]. どのグラフに入るかは kind で決まる."""
    out = [("temp", name, v) for name, v in data["cpu_temperatures"].items()]
    out.append(("temp", "システム", data["system_temperature"]))
    out += [("temp", d["id"], d["temperature"]) for d in data["disks"]]
    out.append(("cpu", "CPU", data["cpu_usage"]))
    out.append(("cpu", "メモリ", data["memory_usage"]))
    out += [("volume", v["id"], v["usage"]) for v in data["volumes"]]
    out += [("life", d["id"], d.get("remain_life")) for d in data["disks"]]
    for d in data["disks"]:
        out += [("smart", f"{d['id']} {label}", (d.get("smart") or {}).get(key))
                for key, label in SMART_LABELS.items()]
    out = [item for item in out if item[2] is not None]
    # 通信量は前回との差なので、起動して最初の 1 回は値がない (None)。設定画面には出したいので残す
    for n in data["network"]:
        out += [("net", f"{n['id']} 受信", n["rx"]), ("net", f"{n['id']} 送信", n["tx"])]
    return out


# ---- 記録する項目の選択 (設定画面) ----
# 画面で選んだものだけを {"kind:sensor": true/false} の形でデータベースに保存し、それ以外は既定に従う
# "record_all" が true のときは全項目を記録し、選択はグラフに出すかどうかだけを決める
choices: dict = {}
choices_lock = threading.Lock()


def load_choices():
    with db_connect() as con:
        row = con.execute("SELECT value FROM settings WHERE key = 'record'").fetchone()
    with choices_lock:
        choices.clear()
        choices.update(json.loads(row[0]) if row else {})


def save_choices(new: dict):
    with choices_lock:
        merged = {**choices, **new}
        with write_lock, db_connect() as con:
            con.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('record', ?)",
                        (json.dumps(merged, ensure_ascii=False),))
        choices.update(merged)


# ---- 記録の間隔 (設定画面) ----
# いつから何秒ごとにしたかを {kind: [[ts, 秒], ...]} の形で残す. 間隔の違う記録が混ざった期間でも、
# 記録が途切れたのか、間隔が長いだけなのかをグラフで見分けるため
intervals: dict = {}


def load_intervals():
    with db_connect() as con:
        row = con.execute("SELECT value FROM settings WHERE key = 'intervals'").fetchone()
    with choices_lock:
        intervals.clear()
        intervals.update(json.loads(row[0]) if row else {})


def record_sec(kind: str) -> int:
    """いまの保存間隔 (秒)."""
    with choices_lock:
        changes = intervals.get(kind)
    return changes[-1][1] if changes else RECORD_SEC[kind]


def interval_options(kind: str) -> list:
    """選べる間隔. 取得の間隔より短くはできない. 1 つだけなら固定."""
    if kind not in INTERVAL_CHOICES:
        return [record_sec(kind)]
    return sorted({s for s in INTERVAL_CHOICES[kind] if s >= INTERVAL_SEC} | {RECORD_SEC[kind], record_sec(kind)})


def save_intervals(new: dict):
    now = int(time.time())
    changed = {kind: sec for kind, sec in new.items() if sec != record_sec(kind)}
    if not changed:
        return
    with choices_lock:
        merged = {**intervals, **{k: [*intervals.get(k, []), [now, sec]] for k, sec in changed.items()}}
        with write_lock, db_connect() as con:
            con.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('intervals', ?)", (json.dumps(merged),))
        intervals.update(merged)


def used_intervals(kind: str, since: int, until: int) -> list:
    """since から until までの間に使っていた保存間隔."""
    with choices_lock:
        changes = [[0, RECORD_SEC[kind]], *intervals.get(kind, [])]
    ends = [c[0] for c in changes[1:]] + [math.inf]
    return [sec for (start, sec), end in zip(changes, ends) if start <= until and end >= since] or [changes[-1][1]]


def record_all() -> bool:
    with choices_lock:
        return choices.get("record_all", False)


def is_selected(kind: str, sensor: str) -> bool:
    """設定画面で選ばれているか (グラフに出すか. record_all でなければ記録するかも決める)."""
    with choices_lock:
        chosen = choices.get(f"{kind}:{sensor}")
    if chosen is not None:
        return chosen
    if kind == "temp" and sensor == "システム":
        # システム温度は「CPU とディスクで一番熱いもの」とほぼ同じ値なので、CPU 温度が読めない NAS でだけ使う
        return "CPU" not in cpu_temperatures(SNMP_HOST)
    return not (kind in ("volume", "net") or (kind, sensor) == ("cpu", "メモリ")
                or (kind == "temp" and sensor.startswith("CPU コア")))


def samples(data: dict) -> list:
    everything = record_all()
    return [item for item in catalog(data) if item[2] is not None and (everything or is_selected(item[0], item[1]))]


class Recorder:
    """取得のたびに値を受け取り、種類ごとの保存間隔でまとめて保存する.

    温度・使用率・通信量: 区間 (既定 5 分) の平均を、区間の開始時刻で保存する.
    ボリューム・寿命・エラー数: ほとんど変わらないので、区間 (既定 1 日) で最初に取れた値を保存する.
    区間の長さは設定画面で変えられる. 変えたときは、そこまでの分を元の区間として保存して区切る.
    """

    AVERAGED = ("temp", "cpu", "net")

    def __init__(self):
        self.bucket: dict = {}   # kind -> いま集めている区間 (長さ, 番号)
        self.start: dict = {}    # kind -> いま集めている区間を保存するときの時刻
        self.values: dict = {}   # (kind, sensor) -> [値...]
        self.saved: dict = {}    # DAILY の種類の (kind, sensor) -> 最後に保存した区間の開始時刻
        now = int(time.time())
        with db_connect() as con:  # 再起動しても同じ区間に二重に保存しない
            for kind in DAILY:
                for sensor, last in con.execute(
                        "SELECT sensor, MAX(ts) FROM readings WHERE kind = ? GROUP BY sensor", (kind,)):
                    self.saved[(kind, sensor)] = min(last, now)

    def add(self, ts: int, data: dict):
        rows, saved_now = [], {}
        for kind in self.AVERAGED:
            sec = record_sec(kind)
            old, new = self.bucket.get(kind), (sec, ts // sec)
            if old == new:
                continue
            start = new[1] * sec
            if old:
                rows += self._flush(kind)
                if old[0] != sec:  # 間隔を変えた直後の区間は途中から始まる (前の記録と時刻が重ならないようにする)
                    start = max(start, ts // 60 * 60, self.start[kind] + 1)
            self.bucket[kind], self.start[kind] = new, start
        for kind, sensor, value in samples(data):
            if kind in DAILY:
                start = ts - ts % record_sec(kind)
                if start > self.saved.get((kind, sensor), -1):
                    rows.append((start, sensor, value, kind))
                    saved_now[(kind, sensor)] = start
            else:
                self.values.setdefault((kind, sensor), []).append(value)
        self.saved.update(saved_now)
        if rows:
            with write_lock, db_connect() as con:
                con.executemany("INSERT INTO readings (ts, sensor, value, kind) VALUES (?, ?, ?, ?)", rows)

    def _flush(self, kind: str) -> list:
        t = self.start[kind]
        rows = []
        for (k, sensor), vals in list(self.values.items()):
            if k == kind and vals:
                rows.append((t, sensor, round(sum(vals) / len(vals), 1), kind))
                del self.values[(k, sensor)]
        return rows


def purge_old():
    if RETENTION_DAYS <= 0:
        return  # 無期限
    cutoff = int(time.time()) - RETENTION_DAYS * 86400
    with write_lock, db_connect() as con:
        n = con.execute("DELETE FROM readings WHERE ts < ?", (cutoff,)).rowcount
    if n:
        log.info("古いデータを %d 件削除しました", n)


# ---- SNMP のコミュニティ名 (最初の設定画面) ----
# 画面で入れたものはデータベースに保存し、.env より優先する. パスワードのようなものなので、画面やログには出さない
client = SnmpClient(SNMP_HOST, SNMP_COMMUNITY, SNMP_PORT)
collect_now = threading.Event()  # 待たずにすぐ取得させる合図


def load_community():
    with db_connect() as con:
        row = con.execute("SELECT value FROM settings WHERE key = 'community'").fetchone()
    if row:
        client.community = row[0].encode()


def set_community(name: str) -> bool:
    """実際に NAS につないで試し、答えが返ったときだけ保存する."""
    try:
        SnmpClient(SNMP_HOST, name, SNMP_PORT, timeout=2.0, retries=1).get("1.3.6.1.2.1.1.1.0")
    except (SnmpError, OSError):
        return False
    with write_lock, db_connect() as con:
        con.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('community', ?)", (name,))
    client.community = name.encode()
    collect_now.set()
    log.info("画面からコミュニティ名を設定しました")
    return True


def collector_loop():
    recorder = Recorder()
    last_purge = 0.0
    while True:
        collect_now.clear()
        started = time.time()
        ts = int(started)
        try:
            data = collect(client)
            recorder.add(ts, data)
            with state_lock:
                state.update(ts=ts, data=data, error=None, last_success=ts)
            log.info("取得: CPU %s℃ / システム %s℃ / ディスク %s", data["cpu_temperature"], data["system_temperature"],
                     ", ".join(f"{d['id']}={d['temperature']}℃" for d in data["disks"]))
        except Exception as e:  # 取得失敗でもループは継続
            log.warning("取得失敗: %s", e)
            with state_lock:
                state.update(ts=ts, error=str(e))
        if started - last_purge > 86400:
            purge_old()
            last_purge = started
        collect_now.wait(max(1.0, INTERVAL_SEC - (time.time() - started)))


def history(hours: float, kind: str = "temp", to: int | None = None) -> dict:
    """to (省略時は現在) までの hours 時間分の履歴. hours が 0 なら記録の最初から (全期間)."""
    now = int(time.time())
    until = now if to is None else min(to, now)
    with db_connect() as con:
        first = con.execute("SELECT MIN(ts) FROM readings WHERE kind = ?", (kind,)).fetchone()[0]
        if hours > 0:
            since = until - int(hours * 3600)
        else:
            until = now
            since = min(first or now, now - 86400)
        used = used_intervals(kind, since, until)
        bucket = max(min(used), (until - since) // MAX_POINTS)
        agg = AGG.get(kind, "AVG")  # AGG の値は固定の文字列なので SQL に埋め込んでよい
        rows = con.execute(
            f"SELECT sensor, (ts / ?) * ? AS t, ROUND({agg}(value), 1) FROM readings"
            " WHERE ts >= ? AND ts <= ? AND kind = ? GROUP BY sensor, t ORDER BY sensor, t",
            (bucket, bucket, since, until, kind)).fetchall()
    series: dict = {}
    # 選ばれていない項目は、記録があってもグラフには出さない
    show = {sensor: is_selected(kind, sensor) for sensor in {r[0] for r in rows}}
    for sensor, t, v in rows:
        if not show[sensor]:
            continue
        series.setdefault(sensor, []).append([t, v])
    # recorded: この種類で選ばれている項目があるか (1 つもなければ画面はグラフごと隠す)
    with state_lock:
        data = state["data"]
    recorded = data is None or any(k == kind and is_selected(k, s) for k, s, _ in catalog(data))
    # first (最も古い記録) と now は、画面で過去にさかのぼれる範囲を決めるのに使う
    return {"from": since, "to": until, "first": first, "now": now, "bucket_sec": bucket, "series": series,
            "recorded": recorded, "interval_sec": record_sec(kind),
            # これより空いていたら、記録が途切れているとみなす
            "gap_sec": max(bucket, *used) * 3}


# ---- 記録データの管理 (年ごとの削除・書き出し) ----

def year_range(year: int) -> tuple:
    return int(datetime(year, 1, 1).timestamp()), int(datetime(year + 1, 1, 1).timestamp())


def data_summary() -> dict:
    """年ごとの件数と、データベースの大きさ. 年ごとの大きさは件数の割合から出した目安."""
    size = sum(p.stat().st_size for p in (Path(DB_PATH), Path(DB_PATH + "-wal")) if p.exists())
    years = []
    with db_connect() as con:
        first, last = con.execute("SELECT MIN(ts), MAX(ts) FROM readings").fetchone()
        if first is not None:
            for y in range(datetime.fromtimestamp(first).year, datetime.fromtimestamp(last).year + 1):
                n, a, b = con.execute("SELECT COUNT(*), MIN(ts), MAX(ts) FROM readings WHERE ts >= ? AND ts < ?",
                                      year_range(y)).fetchone()
                if n:
                    years.append({"year": y, "count": n, "first": a, "last": b})
    total = sum(y["count"] for y in years)
    for y in years:
        y["size"] = round(size * y["count"] / total)
    return {"size": size, "years": years}


def delete_years(years: list) -> int:
    deleted = 0
    with write_lock:
        with db_connect() as con:
            for y in years:
                deleted += con.execute("DELETE FROM readings WHERE ts >= ? AND ts < ?", year_range(y)).rowcount
        con.close()
        log.info("%s の記録を %d 件削除しました", ", ".join(f"{y}年" for y in years), deleted)
        # 消しただけではファイルは小さくならないので詰め直す. 失敗しても削除は済んでいる
        try:
            con = db_connect()
            con.isolation_level = None
            con.execute("VACUUM")
            con.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
            con.close()
        except sqlite3.Error as e:
            log.warning("データベースの詰め直しに失敗しました: %s", e)
    return deleted


EXPORT_NAMES = {"temp": ("温度", "℃"), "cpu": ("使用率", "%"), "net": ("通信量", "KB/秒"),
                "volume": ("ボリューム使用率", "%"), "life": ("SSD 残り寿命", "%"), "smart": ("エラー数", "件")}


def export_years(years: list, out):
    """年ごとに CSV (1 行が 1 時刻、1 列が 1 項目) を作り、ZIP に圧縮して out に書く."""
    frequent = tuple(k for k in KINDS if k not in DAILY)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf, db_connect() as con:
        for y in years:
            for title, kinds in (("温度・使用率・通信量", frequent), ("容量・寿命・エラー数", DAILY)):
                where = f"ts >= ? AND ts < ? AND kind IN ({','.join('?' * len(kinds))})"
                args = (*year_range(y), *kinds)
                cols = sorted(con.execute(f"SELECT DISTINCT kind, sensor FROM readings WHERE {where}", args),
                              key=lambda c: (kinds.index(c[0]), c[1]))
                if not cols:
                    continue
                pos = {c: i for i, c in enumerate(cols, 1)}
                # 先頭の BOM は、Excel でそのまま開いても文字化けしないようにするため
                info = zipfile.ZipInfo(f"{y}年_{title}.csv", time.localtime()[:6])
                info.compress_type = zipfile.ZIP_DEFLATED
                with zf.open(info, "w") as raw, \
                        io.TextIOWrapper(raw, encoding="utf-8-sig", newline="") as text:
                    w = csv.writer(text)
                    w.writerow(["日時"] + [f"{EXPORT_NAMES[k][0]} {s} ({EXPORT_NAMES[k][1]})" for k, s in cols])
                    line, line_ts = None, None
                    for ts, kind, sensor, value in con.execute(
                            f"SELECT ts, kind, sensor, value FROM readings WHERE {where} ORDER BY ts", args):
                        if ts != line_ts:
                            if line:
                                w.writerow(line)
                            line = [datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M" + (":%S" if ts % 60 else ""))] + [""] * len(cols)
                            line_ts = ts
                        line[pos[(kind, sensor)]] = f"{value:g}" if abs(value) < 1e5 else str(value)
                    w.writerow(line)


IMPORT_MAX_BYTES = 50_000_000        # 送られてくる ZIP の上限 (1 年分は 1〜2 MB)
IMPORT_MAX_UNZIPPED = 1_000_000_000  # 展開後の上限


def parse_column(header: str) -> tuple:
    """書き出したときの見出し「温度 CPU (℃)」を (kind, sensor) に戻す."""
    for kind, (title, unit) in EXPORT_NAMES.items():
        if header.startswith(title + " ") and header.endswith(f" ({unit})"):
            sensor = header[len(title) + 1:-len(unit) - 3]
            if sensor:
                return kind, sensor
    raise ValueError(f"見出し「{header[:40]}」が分かりません")


def import_rows(f):
    """書き出した ZIP から (ts, kind, sensor, value) を取り出す. 形が違うときは ValueError."""
    limit = time.time() + 86400
    with zipfile.ZipFile(f) as zf:
        files = [i for i in zf.infolist() if i.filename.lower().endswith(".csv")]
        if not files:
            raise ValueError("CSV が入っていません")
        if sum(i.file_size for i in files) > IMPORT_MAX_UNZIPPED:
            raise ValueError("中身が大きすぎます")
        for info in files:
            with zf.open(info) as raw, io.TextIOWrapper(raw, encoding="utf-8-sig", newline="") as text:
                rows = csv.reader(text)
                head = next(rows, [])
                if head[:1] != ["日時"]:
                    raise ValueError("この画面から書き出した CSV ではありません")
                cols = [parse_column(h) for h in head[1:]]
                for n, row in enumerate(rows, 2):
                    try:
                        ts = int(datetime.fromisoformat(row[0]).timestamp())
                        values = [float(v) if v else None for v in row[1:]]
                    except (ValueError, IndexError, OverflowError, OSError):
                        raise ValueError(f"{n} 行目を読み取れません") from None
                    if len(values) != len(cols) or not 0 < ts < limit \
                            or any(v is not None and not math.isfinite(v) for v in values):
                        raise ValueError(f"{n} 行目の内容が不正です")
                    for (kind, sensor), v in zip(cols, values):
                        if v is not None:
                            yield ts, kind, sensor, v


def import_data(f) -> dict:
    """ZIP の記録を追加する. 同じ時刻・同じ項目の記録がすでにあれば、今ある方を残す.

    先に一時テーブルへ全部読み、最後まで正しく読めたときだけ本体に入れる (途中まで入ることはない).
    """
    con = db_connect()
    try:
        con.execute("CREATE TEMP TABLE incoming (ts INTEGER, kind TEXT, sensor TEXT, value REAL,"
                    " PRIMARY KEY (kind, sensor, ts)) WITHOUT ROWID")
        con.executemany("INSERT OR IGNORE INTO incoming VALUES (?, ?, ?, ?)", import_rows(f))
        con.commit()
        total = con.execute("SELECT COUNT(*) FROM incoming").fetchone()[0]
        with write_lock, con:
            added = con.execute(
                "INSERT INTO readings (ts, sensor, value, kind) SELECT ts, sensor, value, kind FROM incoming i"
                " WHERE NOT EXISTS (SELECT 1 FROM readings r WHERE r.kind = i.kind AND r.ts = i.ts"
                " AND r.sensor = i.sensor) ORDER BY ts").rowcount
        con.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()  # 書き込み用の一時ファイル (-wal) を小さく戻す
    finally:
        con.close()
    log.info("記録を %d 件読み込みました (%d 件はすでにあるため追加せず)", added, total - added)
    return {"added": added, "skipped": total - added}


def settings() -> dict:
    """設定画面に出す項目の一覧 (最初の取得が終わるまでは空)."""
    with state_lock:
        data = state["data"]
    return {"record_all": record_all(),
            "intervals": {kind: {"sec": record_sec(kind), "options": interval_options(kind)} for kind in KINDS},
            "items": [{"id": f"{kind}:{sensor}", "kind": kind, "sensor": sensor, "value": value,
                       "recorded": is_selected(kind, sensor)}
                      for kind, sensor, value in (catalog(data) if data else [])]}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC_DIR), **kwargs)

    def log_message(self, fmt, *args):
        pass  # アクセスログは出さない

    def end_headers(self):
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")  # 更新後に古い画面が残らないように
        super().end_headers()

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/api/current":
            with state_lock:
                snap = dict(state)
            snap.update(host=SNMP_HOST, interval_sec=INTERVAL_SEC)
            return self._json(snap)
        if url.path == "/api/history":
            q = parse_qs(url.query)
            kind = q.get("kind", ["temp"])[0]
            if kind not in KINDS:
                return self._json({"error": "kind が不正です"}, 400)
            try:
                hours = float(q.get("hours", ["24"])[0])
                if hours > 0:
                    hours = max(hours, 0.25)
                    if RETENTION_DAYS > 0:
                        hours = min(hours, RETENTION_DAYS * 24)
                to = int(q["to"][0]) if "to" in q else None
            except ValueError:
                return self._json({"error": "hours か to が不正です"}, 400)
            return self._json(history(hours, kind, to))
        if url.path == "/api/settings":
            return self._json(settings())
        if url.path == "/api/data":
            return self._json(data_summary())
        if url.path == "/api/data/export":
            return self._export(parse_qs(url.query).get("years", [""])[0])
        return super().do_GET()

    def _import(self):
        if self.headers.get_content_type() != "application/zip":  # よそのサイトから勝手に送られるのも防ぐ
            return self._json({"error": "ZIP で送ってください"}, 415)
        try:
            left = int(self.headers.get("Content-Length", ""))
        except ValueError:
            left = 0
        if not 0 < left <= IMPORT_MAX_BYTES:
            return self._json({"error": "ファイルが空か、大きすぎます"}, 400)
        with tempfile.TemporaryFile() as f:
            while left > 0:
                chunk = self.rfile.read(min(left, 65536))
                if not chunk:
                    return self._json({"error": "ファイルが途中で切れています"}, 400)
                f.write(chunk)
                left -= len(chunk)
            try:
                result = import_data(f)
            except (ValueError, zipfile.BadZipFile, zlib.error, NotImplementedError, RuntimeError, csv.Error) as e:
                msg = str(e) if type(e) is ValueError else "ZIP が壊れているか、対応していない形式です"
                return self._json({"error": msg}, 400)
        return self._json({**data_summary(), **result})

    def _export(self, text: str):
        known = {y["year"] for y in data_summary()["years"]}
        years = sorted({int(y) for y in text.split(",") if y.isascii() and y.isdigit()} & known)
        if not years:
            return self._json({"error": "書き出す年がありません"}, 400)
        name = f"nas-temp_{years[0]}" + (f"-{years[-1]}" if len(years) > 1 else "") + ".zip"
        with tempfile.TemporaryFile() as f:
            export_years(years, f)
            size = f.tell()
            f.seek(0)
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Disposition", f'attachment; filename="{name}"')
            self.send_header("Content-Length", str(size))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            shutil.copyfileobj(f, self.wfile)

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/api/data/import":
            return self._import()
        if path not in ("/api/settings", "/api/data/delete", "/api/community"):
            return self._json({"error": "見つかりません"}, 404)
        # JSON 以外を断ることで、よそのサイトのフォームなどから勝手に送られるのを防ぐ
        if self.headers.get_content_type() != "application/json":
            return self._json({"error": "JSON で送ってください"}, 415)
        try:
            size = int(self.headers.get("Content-Length", ""))
            new = json.loads(self.rfile.read(size)) if 0 < size <= 65536 else None
        except ValueError:
            new = None
        if path == "/api/community":
            name = new.get("community") if isinstance(new, dict) else None
            if not isinstance(name, str) or not 0 < len(name) <= 64 or not name.isascii() or not name.isprintable():
                return self._json({"error": "コミュニティ名は 64 文字までの半角英数字と記号で入れてください"}, 400)
            if not set_community(name):
                return self._json({"error": "NAS から答えがありません。コミュニティ名が DSM と同じか、大文字と小文字も含めて確かめてください"}, 400)
            return self._json({"ok": True})
        if path == "/api/data/delete":
            years = new.get("years") if isinstance(new, dict) else None
            known = {y["year"] for y in data_summary()["years"]}
            if not isinstance(years, list) or not years or not all(type(y) is int and y in known for y in years):
                return self._json({"error": "削除する年が不正です"}, 400)
            deleted = delete_years(sorted(set(years)))
            return self._json({**data_summary(), "deleted": deleted})
        known = {i["id"] for i in settings()["items"]} | {"record_all"}
        every = new.pop("intervals", {}) if isinstance(new, dict) else None
        if not isinstance(new, dict) or not all(k in known and isinstance(v, bool) for k, v in new.items()) \
                or not isinstance(every, dict) \
                or not all(k in KINDS and type(v) is int and v in interval_options(k) for k, v in every.items()):
            return self._json({"error": "設定の内容が不正です"}, 400)
        save_choices(new)
        save_intervals(every)
        log.info("設定を変更: すべて記録 %s / 選択 %s / 間隔(秒) %s", "オン" if record_all() else "オフ",
                 ", ".join(i["id"] for i in settings()["items"] if i["recorded"]) or "なし",
                 ", ".join(f"{k}={record_sec(k)}" for k in KINDS))
        return self._json(settings())


def main():
    init_db()
    load_choices()
    load_intervals()
    load_community()
    log.info("対象 %s:%d / 取得 %d 秒ごと / 保存(秒): %s / 保存期間 %s / DB %s",
             SNMP_HOST, SNMP_PORT, INTERVAL_SEC, ", ".join(f"{k}={record_sec(k)}" for k in KINDS),
             f"{RETENTION_DAYS} 日" if RETENTION_DAYS > 0 else "無期限", DB_PATH)
    threading.Thread(target=collector_loop, daemon=True).start()
    log.info("Web 画面: http://0.0.0.0:%d/", HTTP_PORT)
    ThreadingHTTPServer(("0.0.0.0", HTTP_PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
