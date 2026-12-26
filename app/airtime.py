"""エアコンの運転の記録から、稼働時間 (電源が入っていた時間) を計算する.

記録は「区間のうち何 % 運転していたか」なので、割合に区間の長さを掛けて足す.
入切は取得のたび (既定 1 分) に調べているため、記録の間隔を長くしても合計はほとんど変わらない.
"""

FILL_SEC = 600  # これ以下の抜けは、前後の記録の平均で埋める. それより長い抜けは「記録なし」とする


def spans(rows: list, sec_at) -> list:
    """1 台分の記録 [(時刻, {項目: %})] (古い順) を、[(始まり, 終わり, {項目: %})] に直す. 短い抜けは埋める.

    sec_at(時刻) はそのときの記録の間隔 (秒). 区間は必ず間隔の倍数の時刻で終わる.
    """
    out = []
    for i, (ts, values) in enumerate(rows):
        sec = sec_at(ts)
        end = (ts // sec + 1) * sec
        if i + 1 == len(rows):
            out.append((ts, end, values))
            continue
        nxt, after = rows[i + 1]
        out.append((ts, min(end, nxt), values))
        if 0 < nxt - end <= FILL_SEC:
            # 前後とも運転中なら運転中、前後とも停止中なら停止中、違えば半分だけ運転していたことになる
            out.append((end, nxt, {k: (values.get(k, 0) + after.get(k, 0)) / 2 for k in {*values, *after}}))
    return out


def total(parts: list, since: int, until: int) -> dict:
    """since から until までの、運転していた秒数・モードごとの秒数・記録のある秒数."""
    on, rec, modes = 0.0, 0, {}
    for start, end, values in parts:
        sec = min(end, until) - max(start, since)
        if sec <= 0:
            continue
        rec += sec
        for name, percent in values.items():
            if name == "運転":
                on += sec * percent / 100
            elif percent:
                modes[name] = modes.get(name, 0) + sec * percent / 100
    return {"on": on, "rec": rec, "modes": modes}


def add(a: dict, b: dict) -> dict:
    return {"on": a["on"] + b["on"], "rec": a["rec"] + b["rec"],
            "modes": {k: a["modes"].get(k, 0) + b["modes"].get(k, 0) for k in {*a["modes"], *b["modes"]}}}
