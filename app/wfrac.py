"""三菱重工のエアコン (無線 LAN アプリ Smart M-Air に対応したもの) の状態を読む.

メーカーが公開した方法ではなく、有志のプログラム pywfrac (https://github.com/blues-sechseck/pywfrac) を参考にした.
送るのは読み取り (getDeviceInfo / getAirconStat) だけで、登録や、運転を変える命令は送らない.
返事にはアプリの登録番号などが入っているので、返事そのものは記録やログに出さない.
"""

import base64
import http.client
import json
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

PORT = 51443
MODES = {0: "自動", 4: "除湿", 8: "冷房", 12: "送風", 16: "暖房"}
OPERATOR = str(uuid.uuid4())

_guard = threading.Lock()
_units: dict = {}  # アドレス -> [ロック, 最後に話した時刻]. 1 台と同時に話せるのは 1 つで、間を 1 秒以上空ける


class WfracError(Exception):
    pass


def _post(ip: str, command: str, contents, timeout: float, connect: float | None = None) -> dict:
    body = {"apiVer": "1.0", "command": command, "deviceId": "nas-temp-monitor", "operatorId": OPERATOR,
            "timestamp": int(time.time())}  # エアコンはこの時刻を時計として使うので、正しい時刻を送る
    if contents:
        body["contents"] = contents
    with _guard:
        unit = _units.setdefault(ip, [threading.Lock(), 0.0])
    with unit[0]:
        time.sleep(max(0.0, min(1.2, unit[1] + 1.2 - time.monotonic())))
        con = http.client.HTTPConnection(ip, PORT, timeout=connect or timeout)
        try:
            con.connect()
            con.sock.settimeout(timeout)
            con.request("POST", f"/beaver/command/{command}", json.dumps(body), {"Content-Type": "application/json"})
            data = json.loads(con.getresponse().read(65536))
            out = data["contents"]
            if data.get("result", 0) != 0 or not isinstance(out, dict):
                raise ValueError
            return out
        except (OSError, http.client.HTTPException):
            raise WfracError("エアコンから返事がありません") from None
        except (ValueError, KeyError, TypeError):
            raise WfracError("エアコンの返事を読み取れません") from None
        finally:
            con.close()
            unit[1] = time.monotonic()


def decode(stat: str) -> dict:
    """airconStat (base64) を読む."""
    try:
        b = base64.b64decode(stat, validate=True)
        start = b[18] * 4 + 21
        c, v = b[start:start + 18], b[start + 19:-2]
        if len(c) != 18:
            raise ValueError
        on = c[2] & 3 == 1
        out = {"on": on, "mode": MODES.get(c[2] & 0x3C, "その他"), "室温": None, "外気温": None,
               "設定温度": c[4] / 2 if 0 < c[4] <= 100 else None}
        for i in range(0, len(v) - 3, 4):
            if v[i] == 0x80 and v[i + 1] == 0x20:
                out["室温"] = INDOOR[v[i + 2]]
            # 止まっている間の外気温は、前に動いていたときの値が残っていることがあるので使わない
            elif v[i] == 0x80 and v[i + 1] == 0x10 and on:
                out["外気温"] = OUTDOOR[v[i + 2]]
        return out
    except (ValueError, IndexError, TypeError):
        raise WfracError("エアコンの返事を読み取れません") from None


def read(ip: str, items, key=None, timeout: float = 20) -> dict:
    """key は前に読んだときの機器の番号. 分かっていれば、聞くのは 1 回で済む."""
    if key is None:
        key = _post(ip, "getDeviceInfo", None, timeout).get("airconId")
        if not isinstance(key, str) or not key:
            raise WfracError("エアコンの返事を読み取れません")
    r = _post(ip, "getAirconStat", {"airconId": key}, timeout)
    if r.get("airconId", key) != key:
        key = str(r["airconId"])
    return {"model": "三菱重工", "key": key, **decode(r.get("airconStat"))}


def find(hosts: list, key=None) -> dict:
    """hosts から見つかったエアコンの {アドレス: 型番の代わりの名前} を返す. key があれば、その番号の機器だけ."""
    def ask(ip):
        try:
            found = _post(ip, "getDeviceInfo", None, 20, connect=1.5).get("airconId")
            return bool(found) and key in (None, found)
        except WfracError:
            return False
    with ThreadPoolExecutor(32) as pool:
        return {ip: "三菱重工" for ip, ok in zip(hosts, pool.map(ask, hosts)) if ok}


# 返事の 1 バイトを温度 (℃) に直す表. pywfrac の utils.py による (ライセンスはこのファイルの最後)
OUTDOOR = tuple(map(float, """
    -50 -50 -50 -50 -50 -48.9 -46 -44 -42 -41 -39 -38 -37 -36 -35 -34 -33 -32 -31 -30 -29 -28.5 -28 -27 -26
    -25.5 -25 -24 -23.5 -23 -22.5 -22 -21.5 -21 -20.5 -20 -19.5 -19 -18.5 -18 -17.5 -17 -16.5 -16 -15.5 -15
    -14.6 -14.3 -14 -13.5 -13 -12.6 -12.3 -12 -11.5 -11 -10.6 -10.3 -10 -9.6 -9.3 -9 -8.6 -8.3 -8 -7.6 -7.3 -7
    -6.6 -6.3 -6 -5.6 -5.3 -5 -4.6 -4.3 -4 -3.7 -3.5 -3.2 -3 -2.6 -2.3 -2 -1.7 -1.5 -1.2 -1 -0.6 -0.3 0 0.2
    0.5 0.7 1 1.3 1.6 2 2.2 2.5 2.7 3 3.2 3.5 3.7 4 4.2 4.5 4.7 5 5.2 5.5 5.7 6 6.2 6.5 6.7 7 7.2 7.5 7.7 8
    8.2 8.5 8.7 9 9.2 9.5 9.7 10 10.2 10.5 10.7 11 11.2 11.5 11.7 12 12.2 12.5 12.7 13 13.2 13.5 13.7 14 14.2
    14.4 14.6 14.8 15 15.2 15.5 15.7 16 16.2 16.5 16.7 17 17.2 17.5 17.7 18 18.2 18.5 18.7 19 19.2 19.4 19.6
    19.8 20 20.2 20.5 20.7 21 21.2 21.5 21.7 22 22.2 22.5 22.7 23 23.2 23.5 23.7 24 24.2 24.5 24.7 25 25.2
    25.5 25.7 26 26.2 26.5 26.7 27 27.2 27.5 27.7 28 28.2 28.5 28.7 29 29.2 29.5 29.7 30 30.2 30.5 30.7 31
    31.3 31.6 32 32.2 32.5 32.7 33 33.2 33.5 33.7 34 34.3 34.6 35 35.2 35.5 35.7 36 36.3 36.6 37 37.2 37.5
    37.7 38 38.3 38.6 39 39.3 39.6 40 40.3 40.6 41 41.3 41.6 42 42.3 42.6 43
""".split()))
INDOOR = tuple(map(float, """
    -30 -30 -30 -30 -30 -30 -30 -30 -30 -30 -30 -30 -30 -30 -30 -30 -29 -28 -27 -26 -25 -24 -23 -22.5 -22 -21
    -20 -19.5 -19 -18 -17.5 -17 -16.5 -16 -15 -14.5 -14 -13.5 -13 -12.5 -12 -11.5 -11 -10.5 -10 -9.5 -9 -8.6
    -8.3 -8 -7.5 -7 -6.5 -6 -5.6 -5.3 -5 -4.5 -4 -3.6 -3.3 -3 -2.6 -2.3 -2 -1.6 -1.3 -1 -0.5 0 0.3 0.6 1 1.3
    1.6 2 2.3 2.6 3 3.2 3.5 3.7 4 4.3 4.6 5 5.3 5.6 6 6.3 6.6 7 7.2 7.5 7.7 8 8.3 8.6 9 9.2 9.5 9.7 10 10.3
    10.6 11 11.2 11.5 11.7 12 12.3 12.6 13 13.2 13.5 13.7 14 14.2 14.5 14.7 15 15.3 15.6 16 16.2 16.5 16.7 17
    17.2 17.5 17.7 18 18.2 18.5 18.7 19 19.2 19.5 19.7 20 20.2 20.5 20.7 21 21.2 21.5 21.7 22 22.2 22.5 22.7
    23 23.2 23.5 23.7 24 24.2 24.5 24.7 25 25.2 25.5 25.7 26 26.2 26.5 26.7 27 27.2 27.5 27.7 28 28.2 28.5
    28.7 29 29.2 29.5 29.7 30 30.2 30.5 30.7 31 31.3 31.6 32 32.2 32.5 32.7 33 33.2 33.5 33.7 34 34.2 34.5
    34.7 35 35.3 35.6 36 36.2 36.5 36.7 37 37.2 37.5 37.7 38 38.3 38.6 39 39.2 39.5 39.7 40 40.3 40.6 41 41.2
    41.5 41.7 42 42.3 42.6 43 43.2 43.5 43.7 44 44.3 44.6 45 45.3 45.6 46 46.2 46.5 46.7 47 47.3 47.6 48 48.3
    48.6 49 49.3 49.6 50 50.3 50.6 51 51.3 51.6 52
""".split()))

# ---- pywfrac のライセンス (上の温度の表) ----
# MIT License
#
# Copyright (c) 2022 jeatheak
# Copyright (c) 2026 blues-sechseck
#
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documentation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to whom the Software is
# furnished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in all
# copies or substantial portions of the Software.
#
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
# IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
# FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
# AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
# LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
# OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
# SOFTWARE.
