"use strict";

const COLORS = ["#e4572e", "#2e86de", "#17a589", "#a55eea", "#f39c12", "#8e44ad", "#16a085", "#d35400",
  "#7f8c8d", "#c2185b", "#5c6bc0", "#7cb342", "#00acc1", "#8d6e63"];
const colorMap = new Map();
let hours = 24;
let smooth = false;  // グラフの線をなめらかにつなぐか
let interval = 60;
let hasData = false;  // サーバーが NAS から 1 回でも取得できているか

const $ = (id) => document.getElementById(id);
const fmtTime = (t, withDate) => new Date(t * 1000).toLocaleString("ja-JP",
  withDate ? { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }
           : { hour: "2-digit", minute: "2-digit" });
// 軸の目盛り: 間隔に合わせて「時刻」「月/日」「年/月」を使い分ける
function axisLabel(t, step, span) {
  const d = new Date(t * 1000);
  if (step >= 28 * 86400) return `${d.getFullYear()}/${d.getMonth() + 1}`;
  if (step >= 86400) return span > 365 * 86400 ? `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
                                               : `${d.getMonth() + 1}/${d.getDate()}`;
  return span > 86400 ? fmtTime(t, true) : fmtTime(t, false);
}
const tipTime = (t, span) => new Date(t * 1000).toLocaleString("ja-JP", span > 365 * 86400
  ? { year: "numeric", month: "numeric", day: "numeric" }
  : { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const num = (v) => (v == null ? "—" : Number(v).toLocaleString("ja-JP"));

// エアコンの画面の色は固定 (ほかのグラフの色の割り当てに影響しないよう、別に持つ)
const AIR_COLORS = { "室温": "#17a589", "設定温度": "#a55eea", "外気温": "#2e86de" };
const MODE_COLORS = { "暖房": "#f97316", "冷房": "#0ea5e9", "除湿": "#84cc16", "送風": "#94a3b8", "自動": "#a855f7", "その他": "#94a3b8" };

// エアコンのウィンドウの色。番号で決めるので、並べ替えたり名前を変えたりしても同じ色のまま (登録は 8 台まで)。
// 運転中の色 (オレンジ・水色・黄緑) とは紛れない色にする
const UNIT_COLORS = ["#0d9488", "#8b5cf6", "#db2777", "#3b82f6", "#a16207", "#64748b", "#15803d", "#b91c1c"];
const unitColor = (id) => UNIT_COLORS[(id - 1) % UNIT_COLORS.length];

function colorOf(name) {
  if (AIR_COLORS[name]) return AIR_COLORS[name];
  if (!colorMap.has(name)) colorMap.set(name, COLORS[colorMap.size % COLORS.length]);
  return colorMap.get(name);
}

// LAN は「eth1」の名前で記録し、グラフにもそのまま出す (IP アドレスは変わることがあるため)。
// 設定画面でだけ、どの LAN か分かるように今の IP アドレスを添える
const lanIp = new Map();
const labelOf = (name) => {
  const [id, dir] = name.split(" ");
  return lanIp.has(id) ? `${id}（${lanIp.get(id)}）${dir}` : name;
};
// 記録の間隔 (秒) を「5分」「1時間」「1日」の形にする
const fmtEvery = (s) => (s % 86400 === 0 ? `${s / 86400}日` : s % 3600 === 0 ? `${s / 3600}時間` : s % 60 === 0 ? `${s / 60}分` : `${s}秒`);
// 通信量 (KB/秒で記録) は、大きさに合わせて KB と MB を使い分ける
const fmtRate = (v) => (v >= 1000 ? `${+(v / 1000).toFixed(1)}MB` : `${+v.toFixed(1)}KB`);

function fmtUptime(sec) {
  if (sec == null) return "—";
  const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600);
  return d ? `${d}日 ${h}時間` : `${h}時間 ${Math.floor(sec % 3600 / 60)}分`;
}

function lifeBar(v) {
  if (v == null) return "—";
  const cls = v <= 10 ? "bad" : v <= 30 ? "warn" : "";
  return `${v}%<span class="life ${cls}"><i style="width:${v}%"></i></span>`;
}

// ---- 最初の設定 (SNMP のコミュニティ名) ----------------------------------------

let setupBusy = false;
$("setup-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const say = (text, bad) => { $("setup-message").textContent = text; $("setup-message").className = bad ? "bad" : "muted"; };
  setupBusy = $("setup-save").disabled = true;
  say("NAS につないで確かめています…");
  try {
    const res = await fetch("api/community", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ community: $("community").value.trim() }) });
    if (!res.ok) throw new Error((await res.json()).error);
    say("つながりました。最初の値を読んでいます…");
    for (let i = 0; i < 30; i++) {
      const r = await (await fetch("api/current")).json();
      if (r.data && !r.error) { location.reload(); return; }
      await new Promise((ok) => setTimeout(ok, 1000));
    }
    say("つながりましたが、値がまだ読めません。少し待ってから再読み込みしてください。", true);
  } catch (err) {
    say(`つながりませんでした: ${err.message}`, true);
  }
  setupBusy = $("setup-save").disabled = false;
});

// ---- 現在値 ----------------------------------------------------------------

async function loadCurrent() {
  try {
    const r = await (await fetch("api/current")).json();
    interval = r.interval_sec || 60;
    const d = r.data;
    hasData = !!d;
    (d?.network || []).forEach((n) => lanIp.set(n.id, n.ip));
    // 一度も読めていないか、3 分以上読めていないときは、つなぐ設定を出す (たまの失敗では出さない)
    const failing = !!r.error && (!r.last_success || r.ts - r.last_success >= 180);
    if (!setupBusy) $("setup").hidden = !failing;
    const errEl = $("error");
    errEl.hidden = !r.error || (failing && !r.last_success);
    if (r.error) {
      errEl.textContent = `NAS (${r.host}) からの取得に失敗しています: ${r.error}` +
        (r.last_success ? ` ／ 最終成功 ${fmtTime(r.last_success, true)}` : "");
    }
    if (!d) { $("meta").textContent = `${r.host} からの最初の取得を待っています…`; return; }

    $("meta").textContent = `${d.model ?? "Synology"} (${r.host}) ・ ${d.dsm_version ?? ""} ・ ` +
      `${fmtTime(r.last_success, true)} 更新 ・ ${interval}秒ごと`;

    // CPU 温度が読めない NAS では、代わりにシステム温度を出す
    const cards = [d.cpu_temperature != null
        ? { name: "CPU", temp: d.cpu_temperature, sub: "CPU 全体の温度" }
        : { name: "システム", temp: d.system_temperature, sub: "本体内部温度" },
      ...d.disks.map((k) => ({ name: k.id, temp: k.temperature,
        sub: `${k.model} ・ ${k.status}` + (k.remain_life != null ? ` ・ 寿命 ${k.remain_life}%` : "") }))];
    $("current").innerHTML = cards.map((c) => `
      <div class="card" style="--c:${colorOf(c.name)}">
        <div class="name">${esc(c.name)}</div>
        <div class="value">${c.temp ?? "—"}<small> ℃</small></div>
        <div class="sub">${esc(c.sub)}</div>
      </div>`).join("");

    const okCls = (v) => (v === "正常" ? "ok" : "bad");
    const items = [
      ["システム", d.system_status, okCls(d.system_status)],
      ["電源", d.power_status, okCls(d.power_status)],
      ["システムファン", d.system_fan, okCls(d.system_fan)],
      ["CPU ファン", d.cpu_fan, okCls(d.cpu_fan)],
      ["CPU 使用率", d.cpu_usage == null ? "—" : `${d.cpu_usage}%`, ""],
      ["稼働時間", fmtUptime(d.uptime_sec), ""],
    ];
    $("status").innerHTML = items.map(([k, v, c]) =>
      `<div><dt>${k}</dt><dd class="${c}">${esc(v)}</dd></div>`).join("");

    renderHealth(d);
  } catch (e) {
    $("error").hidden = false;
    $("error").textContent = `サーバーに接続できません: ${e}`;
  }
}

function renderHealth(d) {
  const rows = d.disks.map((k) => ({ name: `${k.id}（${k.type ?? ""}）`, life: k.remain_life, s: k.smart || {} }))
    .concat((d.smart_unmatched || []).map((s) => ({ name: s.device, life: null, s })));
  const bad = (v) => (v > 0 ? "bad" : "");
  // data-label は、狭い画面で表を縦に組み替えたときの見出し (style.css)
  $("health").innerHTML = `
    <tr><th>ディスク</th><th>残り寿命</th><th>通電時間</th><th>代替処理済み</th><th>代替待ち</th><th>修正不能</th><th>CRC エラー</th></tr>` +
    rows.map(({ name, life, s }) => `
    <tr>
      <td>${esc(name)}</td>
      <td data-label="残り寿命">${life == null ? "対象外" : lifeBar(life)}</td>
      <td data-label="通電時間">${s.power_on_hours == null ? "—" : `${num(s.power_on_hours)} 時間（${(s.power_on_hours / 8760).toFixed(1)}年）`}</td>
      <td data-label="代替処理済み" class="${bad(s.reallocated)}">${num(s.reallocated)}</td>
      <td data-label="代替待ち" class="${bad(s.pending)}">${num(s.pending)}</td>
      <td data-label="修正不能" class="${bad(s.uncorrectable)}">${num(s.uncorrectable)}</td>
      <td data-label="CRC エラー" class="${bad(s.crc_errors)}">${num(s.crc_errors)}</td>
    </tr>`).join("");
}

// ---- グラフ ----------------------------------------------------------------

const PAD = { l: 40, r: 8, t: 6, b: 18 };

// 目盛りの位置: 1 か月以上の間隔は月初め、それより短いものはローカル時刻の区切りに合わせる
function axisTicks(t0, t1, step) {
  const out = [];
  if (step >= 28 * 86400) {
    const months = Math.round(step / (30.44 * 86400));
    const d = new Date(t0 * 1000);
    d.setDate(1); d.setHours(0, 0, 0, 0);
    d.setMonth(Math.ceil(d.getMonth() / months) * months);
    while (d.getTime() / 1000 <= t1) {
      if (d.getTime() / 1000 >= t0) out.push(d.getTime() / 1000);
      d.setMonth(d.getMonth() + months);
    }
    return out;
  }
  const tzOff = new Date().getTimezoneOffset() * 60;
  for (let t = Math.ceil((t0 - tzOff) / step) * step + tzOff; t <= t1; t += step) out.push(t);
  return out;
}

function niceStep(range, target) {
  const raw = range / target, mag = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
}

class Chart {
  constructor({ kind, title, unit, fixed, snap, hideWhenEmpty, small, minHours, count, note, prefix, rate, box = "charts" }) {
    // title の {間隔} には、記録の間隔 (5分など) が入る
    // snap: 縦軸の上下の端を、データが収まる範囲で、この値の倍数にそろえる
    // prefix: 系列名がこれで始まるものだけを描き、凡例からは prefix を省く (ディスクごとのグラフ用)
    Object.assign(this, { kind, title, unit, fixed, snap, hideWhenEmpty, minHours, count, prefix, rate });
    this.fmt = rate ? (v) => `${fmtRate(v)}/秒` : (v) => `${v}${unit}`;       // 吹き出しの値
    this.fmtAxis = rate ? fmtRate : (v) => `${+v.toFixed(1)}${unit}`;           // 縦軸の目盛り
    this.hidden = new Set();
    this.names = new Set();  // これまでに見つかった系列 (データのない期間へ動かしても凡例を残す)
    this.end = null;         // 表示する期間の終わり (秒)。null なら最新に追従する
    this.seq = this.shown = 0;
    this.hist = null;
    this.geom = null;
    this.el = document.createElement("div");
    this.el.className = "chart";
    this.el.dataset.id = this.id = prefix ? `${kind}:${prefix}` : kind;  // 並び順を覚えるための名前
    this.el.dataset.kind = kind;  // グラフごとの色の目印は CSS で付ける
    this.el.innerHTML = `<h3 title="ドラッグで並べ替え"><i class="grip" aria-hidden="true"></i><span class="name"></span><span class="past" hidden><span class="period"></span>` +
      `<button type="button">最新に戻る</button></span></h3>
      <div class="chart-wrap"><canvas></canvas><div class="tooltip" hidden></div></div>
      <div class="legend"></div>` + (note ? `<p class="muted note">${esc(note)}</p>` : "");
    this.setEvery(["volume", "life", "smart"].includes(kind) ? 86400 : 300);  // 読み込むまでは既定の間隔
    $(box).appendChild(this.el);
    this.cv = this.el.querySelector("canvas");
    this.tip = this.el.querySelector(".tooltip");
    this.legend = this.el.querySelector(".legend");
    this.past = this.el.querySelector(".past");
    this.past.querySelector("button").addEventListener("click", () => this.moveTo(null));

    this.legend.addEventListener("click", (e) => {
      const n = e.target.closest("span")?.dataset.n;
      if (!n) return;
      this.hidden.has(n) ? this.hidden.delete(n) : this.hidden.add(n);
      this.renderLegend(); this.draw();
    });
    this.cv.addEventListener("mousemove", (e) => this.hover(e));
    this.cv.addEventListener("click", (e) => this.hover(e));
    this.cv.addEventListener("mouseleave", () => { this.tip.hidden = true; this.draw(); });
    this.cv.addEventListener("wheel", (e) => this.wheel(e), { passive: false });
    this.cv.addEventListener("pointerdown", (e) => this.swipe(e));
  }

  setEvery(sec) {
    this.every = sec;
    this.el.querySelector("h3 .name").textContent = this.title.replace("{間隔}", fmtEvery(sec));
  }

  // ホイール: 上で過去へ、下で新しい方へ動かす (横スクロールも可)。カーソルのあるグラフだけが動く
  wheel(e) {
    const hist = this.hist;
    if (e.ctrlKey || !this.canPan()) return;  // 全部入りきっているときは、ふつうにページをスクロールする
    e.preventDefault();
    const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    const px = d * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1);
    if (!px) return;
    this.panTo(this.end ?? hist.now, px);
  }

  // 指で横になぞると、グラフが指について動く (右へなぞると過去へ)。縦になぞったときはページのスクロールになる
  swipe(e) {
    if (e.pointerType === "mouse" || !e.isPrimary || !this.canPan()) return;
    const start = this.end ?? this.hist.now;
    let moving = false;
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      const dx = ev.clientX - e.clientX;
      if (!moving && Math.abs(dx) < 8) return;  // ただのタップでは動かさない
      moving = true;
      this.panTo(start, -dx);
    };
    const done = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", done);
      window.removeEventListener("pointercancel", done);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", done);
    window.addEventListener("pointercancel", done);
  }

  // 表示しきれていない過去の記録があるか
  canPan() {
    const h = this.hist;
    return !!h && hours !== 0 && h.first != null && h.first + (h.to - h.from) < h.now;
  }

  // 表示の終わりを base から px (画面の幅) だけ動かす。記録の最初と現在を超えない
  panTo(base, px) {
    const { from, to, first, now } = this.hist, span = to - from;
    const end = base + px / (this.cv.clientWidth - PAD.l - PAD.r) * span;
    this.moveTo(end >= now ? null : Math.round(Math.max(end, first + span)));
  }

  moveTo(end) {
    if (end === this.end) return;
    this.end = end;
    this.tip.hidden = true;
    this.draw();    // 手元のデータですぐ動かし、足りない分は読み込んでから描き直す
    this.reload();
  }

  // 動かしている間に読み込みが重ならないよう、1 つ終わってから最後の位置で読み直す
  async reload() {
    if (this.loading) { this.again = true; return; }
    this.loading = true;
    do { this.again = false; await this.load(); } while (this.again);
    this.loading = false;
  }

  // いま表示する期間 [始まり, 終わり]
  view() {
    const { from, to, now } = this.hist;
    const end = this.end ?? now;
    return hours === 0 ? [from, to] : [end - (to - from), end];
  }

  fetch(end) { return fetchHistory(this.kind, this.minHours, end); }

  async load(pre) {
    const end = this.end, range = hours, seq = ++this.seq;
    let hist;
    try {
      hist = end == null && pre ? pre : await this.fetch(end);
    } catch (e) { return; }
    // 読み込み中に期間を変えた・最新に戻した・新しい結果が先に届いた場合は捨てる
    if (range !== hours || (end == null) !== (this.end == null) || seq < this.shown) return;
    this.shown = seq;
    this.hist = hist;
    if (hist.interval_sec) this.setEvery(hist.interval_sec);
    if (this.prefix) {
      const series = {};
      for (const [n, pts] of Object.entries(this.hist.series)) {
        if (diskOf(n) === this.prefix) series[n.slice(this.prefix.length + 1)] = pts;
      }
      this.hist = { ...this.hist, series };
    }
    if (end == null) this.names.clear();  // 最新の表示では、いま選ばれている項目だけを凡例に出す
    Object.keys(this.hist.series).forEach((n) => this.names.add(n));
    const empty = !Object.keys(this.hist.series).length;
    // 記録する項目に選ばれていれば、まだ記録がなくてもグラフを出して待っていることを伝える
    const waiting = hasData && hist.recorded && !this.prefix;
    this.el.hidden = empty && this.end == null && (hist.recorded === false || (this.hideWhenEmpty && !waiting));
    if (this.el.hidden) return;
    this.renderLegend();
    this.draw();
  }

  renderLegend() {
    this.legend.innerHTML = [...this.names].sort().map((n) =>
      `<span data-n="${esc(n)}" class="${this.hidden.has(n) ? "off" : ""}" style="--c:${colorOf(n)}">` +
      `<i class="sw"></i>${esc(n)}</span>`).join("");
  }

  draw(hoverT) {
    if (this.el.hidden) return;
    const cv = this.cv, dpr = window.devicePixelRatio || 1;
    const W = cv.clientWidth, H = cv.clientHeight;
    cv.width = W * dpr; cv.height = H * dpr;
    const ctx = cv.getContext("2d");
    ctx.scale(dpr, dpr);
    const css = getComputedStyle(document.documentElement);
    const muted = css.getPropertyValue("--muted"), line = css.getPropertyValue("--line");
    ctx.font = "11px system-ui, sans-serif";

    const hist = this.hist;
    const [t0, t1] = hist ? this.view() : [0, 1];
    this.past.hidden = this.end == null;
    if (this.end != null) this.past.querySelector(".period").textContent = `${tipTime(t0, t1 - t0)} 〜 ${tipTime(t1, t1 - t0)}`;
    const series = Object.entries(hist?.series ?? {}).filter(([n]) => !this.hidden.has(n))
      .map(([n, pts]) => [n, pts.filter(([t]) => t >= t0 - hist.bucket_sec && t <= t1)]);
    const vals = series.flatMap(([, pts]) => pts.map((p) => p[1]));
    if (!hist || !vals.length) {
      ctx.fillStyle = muted; ctx.textAlign = "center";
      ctx.fillText(hist?.recorded && hist.first == null ? `最初の記録を待っています（${fmtEvery(this.every)}ほどで出ます）`
        : "この期間のデータはまだありません", W / 2, H / 2);
      this.geom = null; return;
    }

    let lo, hi;
    if (this.fixed) [lo, hi] = this.fixed;
    else if (this.count) { lo = 0; hi = Math.max(4, Math.ceil(Math.max(...vals) * 1.2)); }  // 件数は 0 から
    else if (this.rate) { lo = 0; hi = Math.max(1, ...vals) * 1.05; }
    else if (this.snap) {
      lo = Math.floor(Math.min(...vals) / this.snap) * this.snap; hi = Math.ceil(Math.max(...vals) / this.snap) * this.snap;
      if (lo === hi) lo ? lo -= this.snap : hi += this.snap;
    } else {
      lo = Math.floor(Math.min(...vals) - 2); hi = Math.ceil(Math.max(...vals) + 2);
      if (this.unit === "%") { lo = Math.max(0, lo); hi = Math.min(100, hi); }
    }
    let yStep = niceStep(hi - lo, H < 200 ? 3 : 5);
    if (this.snap) yStep = this.snap * (hi - lo > this.snap * 6 ? 2 : 1);
    if (this.count) yStep = Math.max(1, Math.round(yStep));
    if (!this.snap) { lo = Math.floor(lo / yStep) * yStep; hi = Math.ceil(hi / yStep) * yStep; }
    const x = (t) => PAD.l + (t - t0) / (t1 - t0) * (W - PAD.l - PAD.r);
    const y = (v) => PAD.t + (hi - v) / (hi - lo) * (H - PAD.t - PAD.b);
    const gap = Math.max(hist.gap_sec ?? hist.bucket_sec * 3, 180);  // これより空いたら、記録が途切れているとみなす
    const gapOf = (name) => hist.gaps?.[name] ?? gap;  // 系列ごとに記録の間隔が違うとき
    this.geom = { t0, t1, W, series, gap, gapOf };
    this.drawBack?.(ctx, x, W, H);

    // グリッドと Y 軸
    ctx.strokeStyle = line; ctx.fillStyle = muted; ctx.lineWidth = 1;
    ctx.textAlign = "right"; ctx.textBaseline = "middle";
    for (let v = Math.ceil(lo / yStep) * yStep; v <= hi + 1e-9; v += yStep) {
      ctx.beginPath(); ctx.moveTo(PAD.l, y(v) + .5); ctx.lineTo(W - PAD.r, y(v) + .5); ctx.stroke();
      ctx.fillText(this.fmtAxis(v), PAD.l - 6, y(v));
    }
    // X 軸
    const span = t1 - t0, D = 86400;
    const steps = [600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, D, 2 * D, 7 * D, 14 * D,
                   30 * D, 91 * D, 182 * D, 365 * D, 730 * D, 1826 * D];
    const xStep = steps.find((s) => span / s <= Math.max(3, (W - PAD.l) / (W < 420 ? 60 : 90))) || 3652 * D;
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    for (const t of axisTicks(t0, t1, xStep)) ctx.fillText(axisLabel(t, xStep, span), x(t), H - PAD.b + 4);

    // 系列 (取得間隔の 3 倍以上空いたら線を切り、孤立点は丸で描く)
    ctx.save();
    ctx.beginPath(); ctx.rect(PAD.l - 3, 0, W - PAD.l - PAD.r + 6, H); ctx.clip();  // 期間の外にはみ出さない
    ctx.lineWidth = 2; ctx.lineJoin = "round";
    for (const [name, pts] of series) {
      const gap = gapOf(name);
      ctx.strokeStyle = ctx.fillStyle = colorOf(name);
      ctx.setLineDash(hist.dashed?.has(name) ? [5, 4] : []);  // エアコンの温度は点線
      ctx.beginPath();
      if (smooth && !this.count) smoothLine(ctx, pts, x, y, gap);
      else pts.forEach(([t, v], i) => {
        if (i === 0 || t - pts[i - 1][0] > gap) ctx.moveTo(x(t), y(v));
        else {
          // 件数は階段状に描く (増えた日に垂直に上がるので、いつ増えたかが分かる)
          if (this.count) ctx.lineTo(x(t), y(pts[i - 1][1]));
          ctx.lineTo(x(t), y(v));
        }
      });
      ctx.stroke();
      ctx.setLineDash([]);
      pts.forEach(([t, v], i) => {
        const prev = i > 0 && t - pts[i - 1][0] <= gap;
        const next = i < pts.length - 1 && pts[i + 1][0] - t <= gap;
        if (!prev && !next) { ctx.beginPath(); ctx.arc(x(t), y(v), 3, 0, Math.PI * 2); ctx.fill(); }
      });
    }

    ctx.restore();

    if (hoverT != null) {
      ctx.strokeStyle = muted; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x(hoverT) + .5, PAD.t); ctx.lineTo(x(hoverT) + .5, H - PAD.b); ctx.stroke();
    }
  }

  hover(e) {
    const g = this.geom;
    if (!g) return;
    const rect = this.cv.getBoundingClientRect(), mx = e.clientX - rect.left;
    const t = g.t0 + (mx - PAD.l) / (g.W - PAD.l - PAD.r) * (g.t1 - g.t0);
    const nearest = (pts) => pts.reduce((b, p) => (!b || Math.abs(p[0] - t) < Math.abs(b[0] - t) ? p : b), null);
    // 全系列でカーソルに一番近い記録の時刻に合わせる。近くに記録がなければカーソルの時刻のまま出す
    // (途中から記録を始めた項目や、欠けている項目があっても、ほかの項目の値は見られるようにする)
    const reach = Math.max(g.gap, 8 / (g.W - PAD.l - PAD.r) * (g.t1 - g.t0));
    const best = nearest(g.series.map(([, pts]) => nearest(pts)).filter(Boolean));
    const ht = best && Math.abs(best[0] - t) <= reach ? best[0] : Math.min(g.t1, Math.max(g.t0, t));
    const hits = g.series.map(([n, pts]) => {
      const p = pts.reduce((b, q) => (!b || Math.abs(q[0] - ht) < Math.abs(b[0] - ht) ? q : b), null);
      return [n, p && Math.abs(p[0] - ht) <= g.gapOf(n) ? p : null];
    });
    this.draw(ht);
    this.tip.innerHTML = `<div>${tipTime(ht, g.t1 - g.t0)}</div>` + hits.map(([n, p]) =>
      `<div style="--c:${colorOf(n)}"><i class="sw"></i>${esc(n)}: <b>${p ? this.fmt(p[1]) : "記録なし"}</b></div>`).join("") + (this.tipExtra?.(ht) ?? "");
    this.tip.hidden = false;
    const room = rect.width - this.tip.offsetWidth;  // 狭い画面でも、吹き出しがグラフからはみ出さないようにする
    const left = Math.max(0, mx + 14 > room ? Math.min(room, mx - this.tip.offsetWidth - 14) : mx + 14);
    this.tip.style.left = `${left}px`; this.tip.style.top = "10px";
  }
}

// 記録の点を必ず通る、なめらかな曲線を引く (単調 3 次補間)。山と谷では傾きを 0 にするので、
// 曲線が実際の最高・最低をはみ出すことはない。gap より空いたところでは線を切る
function smoothLine(ctx, pts, x, y, gap) {
  for (let s = 0, e; s < pts.length; s = e) {
    for (e = s + 1; e < pts.length && pts[e][0] - pts[e - 1][0] <= gap;) e++;
    const p = pts.slice(s, e).map(([t, v]) => [x(t), y(v)]);
    const h = [], d = [];  // となりの点までの幅と傾き
    for (let i = 0; i < p.length - 1; i++) {
      h.push(p[i + 1][0] - p[i][0]);
      d.push((p[i + 1][1] - p[i][1]) / h[i]);
    }
    const m = p.map((_, i) => {  // 各点での曲線の傾き
      if (i === 0 || i === p.length - 1) return d[i ? i - 1 : 0] ?? 0;
      const a = d[i - 1], b = d[i];
      if (a * b <= 0) return 0;
      const mean = (a * h[i] + b * h[i - 1]) / (h[i - 1] + h[i]);
      return Math.sign(a) * Math.min(2 * Math.abs(a), 2 * Math.abs(b), Math.abs(mean));
    });
    ctx.moveTo(p[0][0], p[0][1]);
    for (let i = 0; i < p.length - 1; i++) {
      const k = h[i] / 3;
      ctx.bezierCurveTo(p[i][0] + k, p[i][1] + m[i] * k, p[i + 1][0] - k, p[i + 1][1] - m[i + 1] * k, p[i + 1][0], p[i + 1][1]);
    }
  }
}

// 寿命のように記録が粗いものは、短い期間を選んでも最低 minHours 分を表示する
async function fetchHistory(kind, minHours, end) {
  const h = hours === 0 ? 0 : Math.max(hours, minHours || 0);
  return (await fetch(`api/history?kind=${kind}&hours=${h}` + (end == null ? "" : `&to=${end}`))).json();
}

let airInfo = null;  // エアコンの設定と今の値。サーバーが対応していないとき (画面だけ新しいとき) は null のまま
// エアコンの記録の項目名「1 室温」を、画面に出す名前「リビング 室温」に直す
const airName = (sensor) => {
  const [id, item] = sensor.split(" ");
  return `${airInfo?.units.find((u) => String(u.id) === id)?.name ?? id} ${item}`;
};

// エアコン 1 台 (id) の運転の記録から、区間ごとに、運転していた割合と一番長く使ったモードを出す
function runsOf(id, series) {
  const top = new Map();
  for (const [name, pts] of Object.entries(series)) {
    const [unit, mode] = name.split(" ");
    if (unit !== String(id) || mode === "運転") continue;
    for (const [t, v] of pts) if (v > (top.get(t)?.[1] ?? 0)) top.set(t, [mode, v]);
  }
  return (series[`${id} 運転`] ?? []).map(([t, v]) => ({ t, v, mode: v > 0 ? top.get(t)?.[0] ?? "その他" : null }));
}
const modesOf = (runs) => [...new Set(runs.map((r) => r.mode).filter(Boolean))];

// 運転中の色の濃さ [明るい画面, 暗い画面]。明るい画面では、薄いと背景に紛れて見えない
const RUN_STRENGTH = { overlay: [.24, .14], air: [.3, .14] };
const darkMode = matchMedia("(prefers-color-scheme: dark)");
const runStrength = (where) => RUN_STRENGTH[where][darkMode.matches ? 1 : 0];

// 運転していた時間の背景に色を付ける。区間の一部だけ運転していたときは、その分うすくする
function drawRuns(ctx, x, W, H, runs, sec, strength, lane = 0, lanes = 1) {
  const h = (H - PAD.t - PAD.b) / lanes;
  // 拡大率が 150% などのときも、区間の境目を画面の実際のドットに合わせる (ずれると境目が半透明になり、縞に見える)
  const dpr = ctx.getTransform().a, snap = (v) => Math.round(v * dpr) / dpr, thin = Math.ceil(dpr) / dpr;
  ctx.save();
  ctx.beginPath(); ctx.rect(PAD.l, PAD.t + h * lane, W - PAD.l - PAD.r, h); ctx.clip();
  let end = -Infinity;  // 塗り終えた右端。1 ドットより細い区間が隣と重なって、縞にならないようにする
  runs.forEach(({ t, v, mode }, i) => {
    if (!mode) return;
    const left = snap(x(t)), a = Math.max(left, end);
    const b = Math.max(left + thin, snap(x(Math.min(runs[i + 1]?.t ?? Infinity, t + sec))));
    if (b <= a) return;
    end = b;
    ctx.globalAlpha = strength * (.25 + .75 * v / 100);
    ctx.fillStyle = MODE_COLORS[mode];
    ctx.fillRect(a, 0, b - a, H);
  });
  ctx.restore();
}

// 記録が途切れている時間を [始まり, 終わり] の並びで返す。times は記録の時刻 (古い順)。
// 記録を始める前 (earlier が false で、最初の記録より前) は、途切れたものとは数えない
function gapsOf(times, { from, to, bucket_sec: sec, gap_sec }, earlier) {
  const min = Math.max(gap_sec, 180), out = [];
  if (!times.length) return earlier ? [[from, to]] : out;
  if (earlier && times[0] - from > min) out.push([from, times[0]]);
  times.forEach((t, i) => {
    const next = times[i + 1] ?? to;
    if (next - t > min) out.push([t + sec, next]);
  });
  return out;
}

// データがない時間の背景に、灰色の斜線を引く
const NO_DATA = "データなし";
function drawGaps(ctx, x, W, H, gaps, strength, lane = 0, lanes = 1) {
  const h = (H - PAD.t - PAD.b) / lanes, top = PAD.t + h * lane;
  ctx.save();
  ctx.beginPath(); ctx.rect(PAD.l, top, W - PAD.l - PAD.r, h); ctx.clip();
  ctx.beginPath();
  for (const [a, b] of gaps) ctx.rect(x(a), top, Math.max(1, x(b) - x(a)), h);
  ctx.clip();
  ctx.strokeStyle = ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--muted");
  ctx.globalAlpha = strength * .25;
  if (gaps.length) ctx.fillRect(PAD.l, top, W, h);
  ctx.globalAlpha = strength;
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (gaps.length) for (let p = PAD.l - H; p < W; p += 7) { ctx.moveTo(p, H); ctx.lineTo(p + H, 0); }
  ctx.stroke();
  ctx.restore();
}
const gapLegend = (off) => `<span data-n="${NO_DATA}" class="${off ? "off" : ""}"><i class="sw gap"></i>${NO_DATA}</span>`;

// 吹き出しの「運転: 暖房」の行
function runTip(label, t, runs, sec, gap, gaps) {
  if (gaps.some(([a, b]) => t >= a && t < b)) return `<div><i class="sw gap"></i>${esc(label)}: <b>記録なし</b></div>`;
  if (!runs.length) return "";
  const r = runs.reduce((b, q) => (Math.abs(q.t - t) < Math.abs(b.t - t) ? q : b));
  const text = Math.abs(r.t - t) > gap ? "記録なし" : !r.mode ? "停止"
    : r.mode + (r.v < 100 ? `（${fmtEvery(sec)}のうち ${Math.round(r.v)}%）` : "");
  return `<div style="--c:${MODE_COLORS[r.mode] ?? "transparent"}"><i class="sw"></i>${esc(label)}: <b>${esc(text)}</b></div>`;
}
const runLegend = (key, text, mode, off) =>
  `<span data-n="${esc(key)}" class="${off ? "off" : ""}" style="--c:${MODE_COLORS[mode]}"><i class="sw band"></i>${esc(text)}</span>`;

class TempChart extends Chart {
  // 設定で選んだエアコンの温度と運転を、NAS の温度と同じ期間で重ねる
  async fetch(end) {
    const temp = await super.fetch(end), overlay = airInfo?.enabled ? airInfo.overlay : [];
    const lines = overlay.filter((s) => !s.endsWith(" 運転")), bands = overlay.filter((s) => s.endsWith(" 運転"));
    const [air, run] = await Promise.all([lines.length ? fetchRange("air", temp) : null, bands.length ? fetchRange("airrun", temp) : null]);
    const series = { ...temp.series }, gaps = {}, dashed = new Set();
    for (const s of lines) {
      if (!air.series[s]) continue;
      const name = airName(s);
      series[name] = air.series[s];
      gaps[name] = Math.max(air.gap_sec, 180);
      dashed.add(name);
    }
    return { ...temp, series, gaps, dashed, bucket_sec: Math.max(temp.bucket_sec, air?.bucket_sec ?? 0),
             bands: bands.map((s) => ({ name: airName(s), runs: runsOf(s.split(" ")[0], run.series),
               gaps: gapsOf((run.series[s] ?? []).map((p) => p[0]), run, run.earlier?.includes(s)) })),
             runSec: run?.bucket_sec, runGap: Math.max(run?.gap_sec ?? 0, 180) };
  }

  // 2 台以上のときは、上下に分けて塗る
  bands() { return (this.hist?.bands ?? []).filter((b) => !this.hidden.has(b.name)); }
  drawBack(ctx, x, W, H) {
    this.bands().forEach((b, i, all) => {
      drawRuns(ctx, x, W, H, b.runs, this.hist.runSec, runStrength("overlay"), i, all.length);
      if (!this.hidden.has(NO_DATA)) drawGaps(ctx, x, W, H, b.gaps, .22, i, all.length);
    });
  }
  tipExtra(t) { return this.bands().map((b) => runTip(b.name, t, b.runs, this.hist.runSec, this.hist.runGap, b.gaps)).join(""); }
  renderLegend() {
    super.renderLegend();
    this.legend.innerHTML += (this.hist?.bands ?? []).flatMap((b) => modesOf(b.runs).map((m) =>
      runLegend(b.name, `${b.name.replace(/ 運転$/, "")} ${m}中`, m, this.hidden.has(b.name)))).join("") +
      (this.bands().some((b) => b.gaps.length) ? gapLegend(this.hidden.has(NO_DATA)) : "");
  }
}

// すでに読んだ履歴 like と同じ期間を読む
const fetchRange = async (kind, like) =>
  (await fetch(`api/history?kind=${kind}&hours=${(like.to - like.from) / 3600}&to=${like.to}`)).json();

const charts = [
  new TempChart({ kind: "temp", title: "温度（{間隔}ごとの平均）", unit: "℃" }),
  new Chart({ kind: "cpu", title: "使用率（{間隔}ごとの平均）", unit: "%", snap: 10, small: true }),
  new Chart({ kind: "net", title: "通信量（1秒あたり・{間隔}ごとの平均）", rate: true, hideWhenEmpty: true, small: true }),
  new Chart({ kind: "volume", title: "ボリューム使用率（{間隔}ごと）", unit: "%", fixed: [0, 100],
              hideWhenEmpty: true, small: true, minHours: 720 }),
  new Chart({ kind: "life", title: "SSD の残り寿命（{間隔}ごと）", unit: "%",
              hideWhenEmpty: true, small: true, minHours: 720 }),
];

// ディスクのエラー数はディスクごとに 1 つずつグラフを作る (ディスクは記録された系列名から見つける)
// 系列名は「Disk 1 代替処理済み」の形 (server.py の SMART_LABELS)。「CRC エラー」は空白を含むので、
// 項目名を後ろから照らし合わせてディスク名を取り出す
const SMART_LABELS = ["代替処理済み", "代替待ち", "修正不能", "CRC エラー"];
const diskOf = (name) => {
  const label = SMART_LABELS.find((l) => name.endsWith(" " + l));
  return label ? name.slice(0, -(label.length + 1)) : name.slice(0, name.lastIndexOf(" "));
};
const SMART_MIN_HOURS = 720;
const smartCharts = new Map();  // ディスク名 -> Chart
async function loadSmartCharts() {
  let hist;
  try { hist = await fetchHistory("smart", SMART_MIN_HOURS); } catch (e) { return; }
  const disks = [...new Set(Object.keys(hist.series).map(diskOf))]
    .sort((a, b) => a.localeCompare(b, "ja", { numeric: true }));
  for (const disk of disks) {
    if (!smartCharts.has(disk)) {
      smartCharts.set(disk, new Chart({ kind: "smart", prefix: disk, title: `${disk} のエラー数（{間隔}ごと）`,
        unit: "件", hideWhenEmpty: true, small: true, minHours: SMART_MIN_HOURS, count: true,
        note: "線が上がったところがエラーの増えたとき。寿命とエラー数は最低30日分を表示" }));
    }
  }
  applyOrder();
  await Promise.all([...smartCharts.values()].map((c) => c.load(hist)));
}

// ---- エアコンの画面 ----------------------------------------------------------
// 設定で有効にしたときだけ、画面の上に切り替えボタンが出る

class AirChart extends Chart {
  // エアコン 1 台の温度と運転を、同じ期間でまとめて読む
  async fetch(end) {
    const air = await fetchHistory("air", 0, end), run = await fetchRange("airrun", air);
    const series = {};
    for (const [n, pts] of Object.entries(air.series)) {
      const [unit, item] = n.split(" ");
      if (unit === String(this.unit)) series[item] = pts;
    }
    // 運転を記録していないエアコンでは、温度の記録の途切れを見る
    const runs = runsOf(this.unit, run.series), mine = (s) => s.startsWith(`${this.unit} `);
    const gaps = runs.length ? gapsOf(runs.map((r) => r.t), run, run.earlier?.some(mine))
      : gapsOf([...new Set(Object.values(series).flat().map((p) => p[0]))].sort((a, b) => a - b), air, air.earlier?.some(mine));
    return { ...air, series, runs, gaps, runSec: run.bucket_sec, runGap: Math.max(run.gap_sec, 180) };
  }

  drawBack(ctx, x, W, H) {
    if (!this.hidden.has("運転")) drawRuns(ctx, x, W, H, this.hist.runs, this.hist.runSec, runStrength("air"));
    if (!this.hidden.has(NO_DATA)) drawGaps(ctx, x, W, H, this.hist.gaps, .4);
  }
  tipExtra(t) {
    return this.hidden.has("運転") ? "" : runTip("運転", t, this.hist.runs, this.hist.runSec, this.hist.runGap, this.hist.gaps);
  }
  renderLegend() {
    super.renderLegend();
    this.legend.innerHTML += modesOf(this.hist?.runs ?? []).map((m) => runLegend("運転", `${m}の運転中`, m, this.hidden.has("運転"))).join("") +
      (this.hist?.gaps.length ? gapLegend(this.hidden.has(NO_DATA)) : "");
  }
}
const airCharts = new Map();  // エアコンの番号 -> Chart
function syncAirCharts() {
  const units = airInfo?.enabled ? airInfo.units : [];
  for (const [id, c] of airCharts) {
    if (!units.some((u) => u.id === id)) { c.el.remove(); airCharts.delete(id); }
  }
  for (const u of units) {
    let c = airCharts.get(u.id);
    if (!c) {
      c = new AirChart({ kind: "air", title: "", unit: "℃", box: "air-charts",
        note: " " });  // 中身は下で入れる
      c.unit = u.id;
      c.el.style.setProperty("--accent", unitColor(u.id));
      c.el.querySelector("h3").removeAttribute("title");
      airCharts.set(u.id, c);
    }
    c.title = `${u.name}（{間隔}ごとの平均）`;
    c.el.querySelector(".note").textContent = "上の名前を押すと、線や背景の色を消したり出したりできます" +
      (u.items.includes("外気温") ? `。外気温は、${OUTDOOR_NOTES[u.type]}` : "");
    c.setEvery(c.every);
    $("air-charts").append(c.el);  // 設定の順に並べる
  }
}

// ---- エアコンの稼働時間 (日別・月別) ---------------------------------------------
const fmtSpan = (sec) => {
  const m = Math.round(sec / 60);
  return m < 60 ? `${m}分` : `${Math.floor(m / 60).toLocaleString("ja-JP")}時間${m % 60 ? `${m % 60}分` : ""}`;
};
const MISSING_MIN = 600;  // これより短い抜けはサーバーが前後から埋めるので、残るのは集めている途中の分だけ

const USAGE_LEFT = 52;  // 「400時間」が入る幅

// 棒の高さ height を、モードごとの時間の割合で分ける (長く使った順)。少ししか使わなかったモードも、見える高さ (4px) にし、
// その分は一番長く使ったモードから引くので、棒全体の高さは合計の時間のまま変わらない
function modeHeights(modes, height) {
  const used = Object.keys(MODE_COLORS).filter((m) => modes[m] > 0).sort((a, b) => modes[b] - modes[a]);
  if (!used.length) return [["その他", height]];
  const [top, ...rest] = used;
  if (height < 4 * used.length) return [[top, height]];  // 棒が低すぎて分けられない
  const all = used.reduce((n, m) => n + modes[m], 0);
  const parts = rest.map((m) => [m, Math.max(4, height * modes[m] / all)]);
  return [[top, height - parts.reduce((n, [, h]) => n + h, 0)], ...parts];
}

class UsageChart {
  constructor(id) {
    this.id = id;
    this.el = document.createElement("div");
    this.el.className = "chart";
    this.el.style.setProperty("--accent", unitColor(id));
    this.el.innerHTML = `<h3></h3><div class="chart-wrap"><canvas></canvas><div class="tooltip" hidden></div></div><div class="legend"></div>`;
    this.cv = this.el.querySelector("canvas");
    this.tip = this.el.querySelector(".tooltip");
    for (const type of ["mousemove", "click"]) this.cv.addEventListener(type, (e) => this.hover(e));
    this.cv.addEventListener("mouseleave", () => { this.tip.hidden = true; this.draw(); });
    // 過去へ動かす操作は、温度のグラフと同じ
    this.cv.addEventListener("wheel", (e) => Chart.prototype.wheel.call(this, e), { passive: false });
    this.cv.addEventListener("pointerdown", (e) => Chart.prototype.swipe.call(this, e));
  }

  get hist() { return { now: usageRange()[0] }; }  // 動かす前の位置。稼働時間は、表示の終わりではなく始まりで数える
  get end() { return usageFrom; }
  canPan() { return !!this.slot && usageCanPan(); }
  panTo(base, px) { moveUsage(base + px / this.slot); }

  // data: { monthly, dates: [[年, 月, 日]], rows, today }。today は今日 (今月) の位置で、表示していなければ -1
  // max: 縦軸の上限 (時間)。エアコンどうしを見比べられるよう、全部のグラフでそろえる
  show(name, data, max) {
    Object.assign(this, { data, max, rows: data.rows.map((r) => r[this.id]) });
    const sum = (key) => this.rows.reduce((n, r) => n + (r?.[key] ?? 0), 0);
    const on = sum("on"), rec = sum("rec");
    this.el.querySelector("h3").textContent = `${name}　${!rec ? "この期間の記録はありません" : on ? `合計 ${fmtSpan(on)}` : "運転なし"}` +
      (on && rec >= 86400 ? `（1日あたり ${fmtSpan(on / (rec / 86400))}）` : "");
    const modes = Object.keys(MODE_COLORS).filter((m) => this.rows.some((r) => r?.modes[m]));
    this.modes = modes;
    this.el.querySelector(".legend").innerHTML = modes.map((m) => `<span style="--c:${MODE_COLORS[m]}"><i class="sw"></i>${m}</span>`).join("") +
      (this.rows.some((r) => r?.rec && !r.on) ? `<span style="--c:var(--muted)"><i class="sw zero"></i>運転なし</span>` : "") +
      (this.rows.some((r) => r?.missing > MISSING_MIN) ? `<span><i class="sw gap"></i>記録なし</span>` : "");
    this.draw();
  }

  draw(at) {
    if (!this.data) return;
    const cv = this.cv, dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
    if (!W) return;
    cv.width = W * dpr; cv.height = H * dpr;
    const ctx = cv.getContext("2d");
    ctx.scale(dpr, dpr);
    const css = getComputedStyle(document.documentElement);
    const muted = css.getPropertyValue("--muted"), line = css.getPropertyValue("--line");
    ctx.font = "11px system-ui, sans-serif";
    const n = this.rows.length, slot = (W - USAGE_LEFT - PAD.r) / n, bar = Math.min(48, slot * .7), bottom = H - PAD.b;
    const step = [1, 2, 3, 6].find((s) => s >= this.max / 5) ?? niceStep(this.max, 5), top = Math.ceil(this.max / step) * step;
    const y = (h) => bottom - h / top * (bottom - PAD.t);
    this.slot = slot;
    if (at != null) { ctx.fillStyle = line; ctx.globalAlpha = .6; ctx.fillRect(USAGE_LEFT + slot * at, PAD.t, slot, bottom - PAD.t); ctx.globalAlpha = 1; }
    ctx.strokeStyle = line; ctx.fillStyle = muted; ctx.textAlign = "right"; ctx.textBaseline = "middle";
    for (let h = 0; h <= top; h += step) {
      ctx.beginPath(); ctx.moveTo(USAGE_LEFT, y(h) + .5); ctx.lineTo(W - PAD.r, y(h) + .5); ctx.stroke();
      ctx.fillText(`${h}時間`, USAGE_LEFT - 4, y(h));
    }
    const { monthly, dates, today } = this.data, every = [1, 2, 5, 10].find((s) => slot * s >= 30) ?? 10;
    const num = (i) => dates[i][monthly ? 1 : 2], near = Math.ceil(30 / slot);
    // 年や月の変わり目は必ず書き、それと重なる手前の目盛りは省く
    const label = (i) => num(i) === 1 ? `${dates[i][monthly ? 0 : 1]}/1`
      : (every === 2 ? num(i) % 2 === 0 : num(i) % every) || dates.slice(i + 1, i + near).some((d) => d[monthly ? 1 : 2] === 1) ? ""
      : `${num(i)}${monthly ? "月" : "日"}`;
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    this.rows.forEach((r, i) => {
      const left = USAGE_LEFT + slot * i + (slot - bar) / 2;
      if (i === today) { ctx.fillStyle = css.getPropertyValue("--text"); ctx.font = "bold 11px system-ui, sans-serif"; }
      ctx.fillText(label(i), left + bar / 2, bottom + 4);
      ctx.fillStyle = muted; ctx.font = "11px system-ui, sans-serif";
      if (!r) return;
      if (r.rec && !r.on) ctx.fillRect(left, bottom - 2, bar, 2);  // 記録はあるが、運転しなかった
      const h = r.on / 3600;
      if (h) {
        let base = bottom;
        for (const [m, px] of modeHeights(r.modes, Math.max(1, bottom - y(h)))) {  // 下から積む
          ctx.fillStyle = MODE_COLORS[m];
          ctx.fillRect(left, base - px, bar, px);
          base -= px;
        }
      }
      if (r.missing > MISSING_MIN) {  // 記録のない時間は、運転していた時間の上に斜線で積む
        const a = y(h + r.missing / 3600), b = y(h);
        ctx.save();
        ctx.beginPath(); ctx.rect(left, a, bar, b - a); ctx.clip();
        ctx.strokeStyle = muted; ctx.globalAlpha = .5; ctx.beginPath();
        for (let p = left - (b - a); p < left + bar; p += 6) { ctx.moveTo(p, b); ctx.lineTo(p + b - a, a); }
        ctx.stroke(); ctx.restore();
      }
      ctx.fillStyle = muted;
    });
  }

  hover(e) {
    if (!this.slot) return;
    const rect = this.cv.getBoundingClientRect(), mx = e.clientX - rect.left, i = Math.floor((mx - USAGE_LEFT) / this.slot);
    if (i < 0 || i >= this.rows.length) { this.tip.hidden = true; this.draw(); return; }
    const { monthly, dates, today } = this.data, r = this.rows[i], [year, month, day] = dates[i];
    this.draw(i);
    this.tip.innerHTML = `<div>${year}年${month}月${monthly ? "" : `${day}日`}${i === today ? "（途中）" : ""}</div>` +
      (!r ? "<div>記録なし</div>" : (r.rec ? `<div>運転: <b>${fmtSpan(r.on)}</b></div>` : "") +
        this.modes.filter((m) => r.modes[m]).map((m) => `<div style="--c:${MODE_COLORS[m]}"><i class="sw"></i>${m}: <b>${fmtSpan(r.modes[m])}</b></div>`).join("") +
        (r.missing > MISSING_MIN ? `<div><i class="sw gap"></i>記録なし: <b>${fmtSpan(r.missing)}</b></div>` : ""));
    this.tip.hidden = false;
    const room = rect.width - this.tip.offsetWidth;
    this.tip.style.left = `${Math.max(0, mx + 14 > room ? Math.min(room, mx - this.tip.offsetWidth - 14) : mx + 14)}px`;
    this.tip.style.top = "10px";
  }
}

const USAGE_KEY = "nas-temp.usage";
const usageCharts = new Map();  // エアコンの番号 -> UsageChart
// 日や月は通し番号 (slot) で扱う。サーバーは日別なら 1 か月、月別なら 1 年ずつ返すので、その単位 (period) で読んでつなぐ
// usageFrom: 表示の始まり (スクロール中は小数もある)。null なら今月の 1 日 (月別なら今年の 1 月)。usageSpan: 1 画面に出す数。usageLast: 今日 (今月)
let usageBy = "day", usageFrom = null, usageSpan = 31, usageLast = null, usageSeq = 0, usageFilling = false;
let usagePeriods = new Map();  // 読み込んだ分
try { if (localStorage.getItem(USAGE_KEY) === "month") usageBy = "month"; } catch (e) { /* 日別のまま */ }

const usageSlot = (y, m, d) => (usageBy === "day" ? Date.UTC(y, m - 1, d) / 864e5 : y * 12 + m - 1);
function usageDate(slot) {
  if (usageBy === "month") return [Math.floor(slot / 12), slot % 12 + 1, 1];
  const d = new Date(slot * 864e5);
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
}
const periodOf = (slot) => { const [y, m] = usageDate(slot); return usageBy === "day" ? y * 12 + m - 1 : y; };
const periodStart = (p) => (usageBy === "day" ? usageSlot(Math.floor(p / 12), p % 12 + 1, 1) : p * 12);
const usageUnits = () => (airInfo?.enabled && airInfo.usage !== false ? airInfo.units.filter((u) => u.items.includes("運転")) : []);

const usageHome = () => periodStart(periodOf(usageLast));  // 何もしていないときの始まり
const periodLength = (p) => periodStart(p + 1) - periodStart(p);

// 表示する期間 [始まり, 終わり]。まだ来ていない日も、月の終わりまで場所をとる
function usageRange() {
  const from = Math.round(usageFrom ?? usageHome());
  return [from, from + (from === usageHome() ? periodLength(periodOf(from)) : usageSpan) - 1];
}
// 読む期間。まだ来ていない期間は読まない
function usageNeeds() {
  const [from, to] = usageRange(), out = [];
  for (let p = periodOf(from); p <= periodOf(Math.min(to, usageLast)); p++) out.push(p);
  return out;
}
// 表示に要るのに、まだ読んでいない分
const usageMissing = () => (usageLast == null ? [] : usageNeeds().filter((p) => !usagePeriods.has(p)));
// 記録の始まり。それより前の記録が残っているときは、ひとつ前の期間までとし、読んだら決め直す
function usageFirst() {
  for (const p of [...usagePeriods.keys()].sort((a, b) => a - b)) {
    const { older, rows } = usagePeriods.get(p), i = rows.findIndex((r) => Object.keys(r).length);
    if (older) return periodStart(p - 1);
    if (i >= 0) return periodStart(p) + i;
  }
  return usageLast;
}
const usageMin = () => periodStart(periodOf(usageFirst()));  // 記録が始まった月の 1 日まで動かせる
const usageCanPan = () => usageLast != null && usageMin() < usageHome();
const clampUsage = (from) => { const v = Math.max(from, usageMin()); return v >= usageHome() ? null : v; };

async function fetchUsage(p) {
  const [y, m] = p == null ? [] : usageDate(periodStart(p));
  const res = await fetch(`api/airtime?by=${usageBy}` + (p == null ? "" : `&year=${y}&month=${m}`));
  return res.ok ? res.json() : null;
}

// 表示中の期間を読み直す
async function loadUsage() {
  const units = usageUnits(), seq = ++usageSeq;
  if (!units.length) { $("usage").hidden = true; return; }
  try {
    const now = await fetchUsage();
    if (seq !== usageSeq) return;  // 読んでいる間に日別・月別を変えた
    if (!now) { $("usage").hidden = true; return; }  // 画面だけ新しいときは、この欄ごと出さない
    usageLast = usageSlot(now.year, now.month ?? now.today, now.today);
    const got = new Map([[periodOf(usageLast), now]]), rest = usageNeeds().filter((p) => !got.has(p));
    const data = await Promise.all(rest.map(fetchUsage));
    if (seq !== usageSeq || data.includes(null)) return;
    rest.forEach((p, i) => got.set(p, data[i]));
    usagePeriods = got;  // 削除や読み込みで変わることがあるので、前に読んだ分は捨てる
  } catch (e) { return; }
  if (usageFrom != null) usageFrom = clampUsage(usageFrom);
  showUsage();
  fillUsage();
}

// 動かして足りなくなった分だけを、1 つずつ読む
async function fillUsage() {
  if (usageFilling) return;
  usageFilling = true;
  try {
    for (let p; (p = usageMissing().at(-1)) != null;) {
      const by = usageBy, data = await fetchUsage(p);
      if (by !== usageBy) continue;
      if (!data) break;
      usagePeriods.set(p, data);
      if (usageFrom != null) usageFrom = clampUsage(usageFrom);
      showUsage();
    }
  } catch (e) { /* 次の更新で読み直す */ }
  usageFilling = false;
}

function moveUsage(from, span = usageRange()[1] - usageRange()[0] + 1) {
  const before = String(usageRange());
  usageSpan = span;
  usageFrom = clampUsage(from);
  if (String(usageRange()) === before) return;
  for (const c of usageCharts.values()) c.tip.hidden = true;
  showUsage();  // 手元のデータですぐ動かし、足りない分は読み込んでから描き直す
  fillUsage();
}

function showUsage() {
  const units = usageUnits(), monthly = usageBy === "month", [from, to] = usageRange(), dates = [], rows = [];
  for (let s = from; s <= to; s++) {
    const p = periodOf(s);
    dates.push(usageDate(s));
    rows.push(usagePeriods.get(p)?.rows[s - periodStart(p)] ?? {});
  }
  const data = { monthly, dates, rows, today: usageLast <= to ? usageLast - from : -1 };
  $("usage").hidden = !units.length;
  for (const [id, c] of usageCharts) if (!units.some((u) => u.id === id)) { c.el.remove(); usageCharts.delete(id); }
  const text = ([y, m, d]) => (monthly ? `${y}年${m}月` : `${y}/${m}/${d}`);
  const p = periodOf(from), whole = from === periodStart(p) && to === periodStart(p + 1) - 1;  // ちょうど 1 か月 (1 年)
  $("usage-period").textContent = !whole ? `${text(dates[0])}〜${text(dates.at(-1))}` : `${dates[0][0]}年${monthly ? "" : `${dates[0][1]}月`}`;
  $("usage-by").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.by === usageBy));
  $("usage-move").querySelector('[data-move="-1"]').disabled = from <= usageMin();
  $("usage-move").querySelector('[data-move="1"]').disabled = from >= usageHome();
  const high = Math.max(0, ...rows.flatMap((r) => units.map((u) => r[u.id]).filter(Boolean)
    .map((t) => t.on + (t.missing > MISSING_MIN ? t.missing : 0)))) / 3600;
  for (const u of units) {
    if (!usageCharts.has(u.id)) usageCharts.set(u.id, new UsageChart(u.id));
    const c = usageCharts.get(u.id);
    $("usage-charts").append(c.el);  // 設定の順に並べる
    c.show(u.name, data, Math.max(4, high));
  }
}

// ボタンを押したときは、いつも 1 日 (月別なら 1 月) から始まる表示にそろえる
$("usage-by").addEventListener("click", (e) => {
  const by = e.target.closest("button")?.dataset.by;
  if (!by) return;
  if (by === usageBy) { if (usageLast != null) moveUsage(usageHome()); return; }  // 今月 (今年) に戻る
  usageBy = by;
  usageFrom = usageLast = null;
  usagePeriods = new Map();
  try { localStorage.setItem(USAGE_KEY, by); } catch (err) { /* 覚えられなくても表示は変える */ }
  loadUsage();
});
$("usage-move").addEventListener("click", (e) => {
  const move = +e.target.closest("button")?.dataset.move;
  if (!move || usageLast == null) return;
  const from = usageRange()[0], now = periodOf(from);
  const p = move < 0 && from > periodStart(now) ? now : now + move;  // 月の途中から ◀ なら、まずその月の 1 日へ
  moveUsage(periodStart(p), periodLength(p));
});

let view = location.hash === "#air" ? "air" : "nas";

async function fetchAir() {
  const res = await fetch("api/air");
  return res.ok ? res.json() : null;
}

function showView() {
  const on = !!airInfo?.enabled;
  if (!on) view = "nas";
  $("views").hidden = !on;
  $("views").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  $("view-nas").hidden = view !== "nas";
  $("view-air").hidden = view !== "air";
}

async function loadAir() {
  try { airInfo = await fetchAir(); } catch (e) { return; }  // つながらないことは loadCurrent が伝える
  showView();
  syncAirCharts();
  if (view === "air") renderAir();
}

// 停止中の外気温の注意書き。故障と間違えないように出す。
// 三菱重工は記録しない作り。ECHONET Lite は返ってきた値を記録するが、停止中に正しい値が返るかは確かめていない
const OUTDOOR_NOTES = { wfrac: "停止中は記録しません", echonet: "停止中は正しく取れないことがあります" };

function renderAir() {
  $("air-now").innerHTML = airInfo.units.map(({ id, name, values: v, error, last_success: last, model, items, note, moved, type }) => {
    const cards = [];
    if (items.includes("運転")) {
      const text = v?.on == null ? "—" : v.on ? v.mode ?? "運転中" : "停止";
      cards.push(["運転", text, "", v?.on ? MODE_COLORS[v.mode] ?? "#94a3b8" : "var(--line)"]);
    }
    for (const n of ["室温", "設定温度", "外気温"]) if (items.includes(n)) cards.push([n, v?.[n] ?? "—", "℃", AIR_COLORS[n]]);
    // 四角の中に入れると高さがそろわないので、下に 1 行で出す
    const outdoor = items.includes("外気温") && v && !v.on ? `<p class="muted note below">外気温は、${OUTDOOR_NOTES[type]}</p>` : "";
    const meta = [model ?? "型番なし", last ? `${fmtTime(last, true)} 更新` : error ? "" : "最初の取得を待っています"].filter(Boolean).join(" ・ ");
    // アドレスを自動で切り替えたことは、1 週間知らせる
    const changed = moved && Date.now() / 1000 - moved.ts < 7 * 86400
      ? `<p class="muted note moved">${esc(fmtTime(moved.ts, true))} に、変わったアドレス（${esc(moved.from)} から）へ自動で切り替えました。</p>` : "";
    return `<section style="--accent:${unitColor(id)}"><h2>${esc(name)} <span class="muted note">${esc(meta)}</span></h2>` +
      (error ? `<div class="error">${esc(error)}${note ? `<br>${esc(note)}` : ""}</div>` : "") +
      `<div class="cards">${cards.map(([n, value, unit, color]) => `
        <div class="card" style="--c:${color}">
          <div class="name">${esc(n)}</div>
          <div class="value">${esc(value)}<small> ${unit}</small></div>
        </div>`).join("")}</div>${outdoor}${changed}</section>`;
  }).join("");
}

function setView(next) {
  view = next;
  showView();
  history.replaceState(null, "", view === "air" ? "#air" : location.pathname);  // 再読み込みしても同じ画面を出す
  if (view === "air") renderAir();
  loadCharts();
}
$("views").addEventListener("click", (e) => {
  const next = e.target.closest("button")?.dataset.view;
  if (next && next !== view) setView(next);
});

// ---- グラフの並べ替え --------------------------------------------------------
// 見出しをつかんで動かす。グラフの上はカーソルとホイールの操作に使うので、つかめるのは見出しだけ。
// 指では、ページを動かそうとして並べ替えてしまわないよう、見出しの左の点々 (grip) だけでつかむ。
// 要素は動かさず CSS の order だけを変え、並び順はブラウザに覚えさせる
const ORDER_KEY = "nas-temp.order";
const chartEls = () => [...$("charts").children];
let chartOrder = [];
try {
  const saved = JSON.parse(localStorage.getItem(ORDER_KEY));
  if (Array.isArray(saved)) chartOrder = saved.filter((id) => typeof id === "string");
} catch (e) { /* 既定の並びのまま */ }

function applyOrder() {
  // まだ覚えていないグラフ (増えたディスクなど) は最後に並べる
  const ids = chartEls().map((el) => el.dataset.id);
  const all = [...chartOrder, ...ids.filter((id) => !chartOrder.includes(id))];
  chartEls().forEach((el) => { el.style.order = all.indexOf(el.dataset.id); });
  return all;
}
applyOrder();

// つかんだグラフの写し. カーソルについて動き、元の場所には入る位置を示す枠が残る
function dragGhost(el, e) {
  const box = el.getBoundingClientRect(), ghost = el.cloneNode(true);
  const from = el.querySelectorAll("canvas");
  ghost.querySelectorAll("canvas").forEach((c, i) => {  // 描いた線は複製されないので写す
    if (from[i].width && from[i].height) c.getContext("2d").drawImage(from[i], 0, 0);
  });
  ghost.classList.add("ghost");
  ghost.style.width = `${box.width}px`;
  ghost.style.height = `${box.height}px`;
  document.body.append(ghost);
  const dx = e.clientX - box.left, dy = e.clientY - box.top;
  return { move: (x, y) => { ghost.style.transform = `translate(${x - dx}px, ${y - dy}px)`; },
           remove: () => ghost.remove() };
}

$("charts").addEventListener("pointerdown", (e) => {
  const head = e.target.closest("h3");
  if (!head || e.button !== 0 || e.target.closest("button")) return;
  if (e.pointerType === "touch" && !e.target.closest(".grip")) return;
  const el = head.closest(".chart"), id = el.dataset.id, before = chartOrder;
  let moving = false, ghost;
  const move = (ev) => {
    if (ev.pointerId !== e.pointerId) return;
    if (!moving) {
      if (Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 6) return;  // ただのクリックでは動かさない
      moving = true;
      ghost = dragGhost(el, e);
      el.classList.add("dragging");
      document.body.classList.add("sorting");
    }
    ghost.move(ev.clientX, ev.clientY);
    if (ev.clientY < 40) window.scrollBy(0, -15);
    else if (ev.clientY > window.innerHeight - 40) window.scrollBy(0, 15);
    const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".chart");
    if (!over || over === el) return;
    const all = applyOrder(), from = all.indexOf(id), to = all.indexOf(over.dataset.id);
    all.splice(from, 1);
    all.splice(to, 0, id);
    chartOrder = all;
    applyOrder();
  };
  const finish = (cancel) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", abort);
    window.removeEventListener("keydown", key);
    if (!moving) return;
    ghost.remove();
    el.classList.remove("dragging");
    document.body.classList.remove("sorting");
    if (cancel) { chartOrder = before; applyOrder(); return; }
    try { localStorage.setItem(ORDER_KEY, JSON.stringify(chartOrder)); } catch (err) { /* 覚えられなくても表示は変える */ }
  };
  const up = (ev) => { if (ev.pointerId === e.pointerId) finish(false); };
  const abort = (ev) => { if (ev.pointerId === e.pointerId) finish(true); };
  const key = (ev) => { if (ev.key === "Escape") finish(true); };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", abort);
  window.addEventListener("keydown", key);
});

// 記録や設定が変わったとき: なくなった項目が凡例に残らないよう、系列名を集め直して最新の表示に戻す
function resetCharts() {
  allCharts().forEach((c) => { c.names.clear(); c.end = null; });
  loadCharts();
}

const allCharts = () => [...charts, ...smartCharts.values(), ...airCharts.values()];
const drawAll = () => [...allCharts(), ...usageCharts.values()].forEach((c) => c.draw());
darkMode.addEventListener("change", drawAll);  // 明るさの切り替えにすぐ合わせる
// 見えている画面のグラフだけを読む
const loadCharts = () => (view === "air" ? Promise.all([...[...airCharts.values()].map((c) => c.load()), loadUsage()]) : Promise.all([...charts.map((c) => c.load()), loadSmartCharts()]));

window.addEventListener("resize", drawAll);
// 選んだ期間はブラウザに覚えさせ、次に開いたときも同じ期間で表示する (保存できない環境では 24 時間から)
const RANGE_KEY = "nas-temp.hours";
const markRange = () => document.querySelectorAll(".periods button")
  .forEach((b) => b.classList.toggle("active", +b.dataset.h === hours));
try {
  const saved = localStorage.getItem(RANGE_KEY);
  if ([...document.querySelectorAll(".periods button")].some((b) => b.dataset.h === saved)) hours = +saved;
} catch (e) { /* 既定のまま */ }
markRange();

document.querySelectorAll(".periods").forEach((el) => el.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  hours = +b.dataset.h;
  markRange();
  try { localStorage.setItem(RANGE_KEY, b.dataset.h); } catch (e) { /* 覚えられなくても表示は変える */ }
  allCharts().forEach((c) => { c.end = null; });  // 期間を選び直したら最新に戻す
  loadCharts();
}));

// 線のつなぎ方 (直線・なめらか) もブラウザに覚えさせる。選ぶのは設定画面
const SMOOTH_KEY = "nas-temp.smooth";
try { smooth = localStorage.getItem(SMOOTH_KEY) === "1"; } catch (e) { /* 直線のまま */ }
function setSmooth(on) {
  smooth = on;
  try { localStorage.setItem(SMOOTH_KEY, on ? "1" : "0"); } catch (e) { /* 覚えられなくても表示は変える */ }
}

// ---- 設定画面 ----------------------------------------------------------------

// 項目の種類 (kind) ごとに、入るグラフの名前と単位を決める。エラー数だけはディスクごとに分かれる
const GROUPS = {
  temp: ["温度", "℃"], cpu: ["使用率", "%"], net: ["通信量", ""], volume: ["ボリューム使用率", "%"],
  life: ["SSD の残り寿命", "%"], smart: ["のエラー数", "件"],
};
const itemValue = (i) => (i.value == null ? "—" : i.kind === "net" ? `${fmtRate(i.value)}/秒`
  : `${num(i.value)}${GROUPS[i.kind][1]}`);
const settingsBox = $("settings");

function settingsError(msg) {
  $("settings-error").hidden = !msg;
  $("settings-error").textContent = msg || "";
}

// 「すべての項目を記録する」のオン・オフで、下のチェックの意味が変わることを伝える
function settingsHelp() {
  $("settings-help").textContent = $("record-all").checked
    ? "チェックした項目だけをグラフに出します（種類に合ったグラフに自動で入ります）。外した項目も記録は続くので、あとからチェックすれば過去の分も見られます。"
    : "チェックした項目だけを記録し、種類に合ったグラフに自動で出します。外した項目は記録もグラフ表示も止めますが、それまでの記録は消えません。";
}
$("record-all").addEventListener("change", settingsHelp);

// グラフごとの記録の間隔。選べる間隔が 1 つだけの種類は固定
let recordKinds = [];  // この NAS で取れる項目の種類 (容量の目安の計算用)
function everyField(kind, title, { sec, options }) {
  if (options.length < 2) return `<p class="every">記録の間隔<span>${fmtEvery(sec)}ごと（固定）</span></p>`;
  return `<p class="every">記録の間隔<select data-every="${kind}" data-saved="${sec}" aria-label="${esc(title)}の記録の間隔">` +
    options.map((s) => `<option value="${s}"${s === sec ? " selected" : ""}>${fmtEvery(s)}ごと</option>`).join("") + "</select></p>";
}
// 1 件あたり約 67 バイト (5 分ごとの 1 項目で 1 年に約 7 MB)
function settingsSize(every) {
  const of = (k) => +(document.querySelector(`select[data-every="${k}"]`)?.value ?? every[k].sec);
  const mb = recordKinds.reduce((sum, k) => sum + 365 * 86400 / of(k) * 67 / 1e6, 0);
  $("record-all-size").textContent = `グラフに出さない項目も記録します。この NAS では全部で 1 年に約 ${Math.max(1, Math.round(mb))} MB です。`;
}

// ---- エアコンの設定画面 ---------------------------------------------------------

const airBox = $("air-settings");
const airError = (msg) => { $("air-settings-error").hidden = !msg; $("air-settings-error").textContent = msg || ""; };
const field = (el, name) => el.querySelector(`[data-f="${name}"]`);

function addAirUnit(u) {
  const el = document.createElement("fieldset");
  el.className = "air-unit";
  el.dataset.id = u.id ?? "";
  el.innerHTML = `<legend></legend>
    <div class="air-row"><span>名前</span><div><input type="text" data-f="name" maxlength="20" placeholder="リビング" aria-label="名前"></div></div>
    <div class="air-row"><span>種類</span><div><select data-f="type" aria-label="種類">${airInfo.types.map((t) =>
      `<option value="${esc(t.id)}">${esc(t.label)}</option>`).join("")}</select></div></div>
    <div class="air-row"><span>IP アドレス</span><div><input type="text" data-f="address" placeholder="192.168.1.20" inputmode="decimal"
      maxlength="15" autocomplete="off" spellcheck="false" aria-label="IP アドレス"><button type="button" class="btn test">つながるか試す</button></div></div>
    <p class="air-message muted" role="status"></p>
    <div class="air-items">${airInfo.choices.map((n) => `<label><input type="checkbox" value="${esc(n)}"${u.items.includes(n) ? " checked" : ""}>` +
      `${esc(n === "運転" ? "運転の入切とモード" : n)}</label>`).join("")}</div>
    <p class="muted note">使えることを確かめた機種: <b data-f="verified"></b><br><span data-f="note"></span></p>
    <p class="remove"><button type="button" class="btn danger">このエアコンを外す</button></p>`;
  const say = (text, bad) => { const m = el.querySelector(".air-message"); m.textContent = text; m.className = `air-message ${bad ? "bad" : "muted"}`; };
  const about = () => {
    const t = airInfo.types.find((x) => x.id === field(el, "type").value);
    field(el, "verified").textContent = t.verified;
    field(el, "note").textContent = t.note;
  };
  field(el, "name").value = u.name;
  field(el, "type").value = u.type;
  field(el, "address").value = u.address;
  about();
  if (u.model) say(`いまの相手: ${u.model}`);
  field(el, "type").addEventListener("change", () => { about(); say(""); });
  field(el, "address").addEventListener("input", () => say(""));
  el.querySelector(".remove button").addEventListener("click", () => { el.remove(); numberAirUnits(); renderFound(); });
  el.querySelector(".test").addEventListener("click", async (e) => {
    e.target.disabled = true;
    say("エアコンに聞いています…");
    try {
      const res = await fetch("api/air/test", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: field(el, "type").value, address: field(el, "address").value.trim() }) });
      const v = await res.json();
      if (!res.ok) throw new Error(v.error);
      say(["つながりました", v.model ?? "型番なし", v.on == null ? "" : v.on ? `${v.mode}の運転中` : "停止中",
        ...["室温", "設定温度", "外気温"].map((n) => (v[n] == null ? "" : `${n} ${v[n]}℃`))].filter(Boolean).join(" ・ "));
    } catch (err) { say(`つながりませんでした: ${err.message}`, true); }
    e.target.disabled = false;
  });
  $("air-units").append(el);
  numberAirUnits();
}
function numberAirUnits() {
  const all = [...$("air-units").children];
  all.forEach((el, i) => { el.querySelector("legend").textContent = `${i + 1} 台目`; });
  $("air-add").disabled = all.length >= airInfo.max_units;
}
// 家の中を探して一覧にし、選んだものを登録欄に入れる
let airFound = [];
function renderFound() {
  const used = new Set([...$("air-units").children].map((el) => field(el, "address").value.trim()));
  $("air-found").innerHTML = airFound.map((f, i) => `<div><b>${esc(f.model ?? "型番なし")}</b><span class="muted">${esc(f.address)}</span>` +
    (used.has(f.address) ? `<span class="muted done">下の欄にあります</span>` : `<button type="button" class="btn" data-i="${i}">登録欄に入れる</button>`) + "</div>").join("");
}
$("air-find").addEventListener("click", async () => {
  airFound = [];
  renderFound();
  $("air-find").disabled = true;
  $("air-find-message").textContent = "同じネットワークの機器に聞いて、エアコンを探しています。10〜20 秒ほどかかります…";
  try {
    const res = await fetch("api/air/find", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const v = await res.json();
    if (!res.ok) throw new Error(v.error);
    airFound = v.found;
    $("air-find-message").textContent = airFound.length ? `${airFound.length} 台見つかりました。`
      : "対応しているエアコンは見つかりませんでした。エアコンが Wi-Fi につながっているか確かめてください。";
  } catch (err) { $("air-find-message").textContent = `探せませんでした: ${err.message}`; }
  renderFound();
  $("air-find").disabled = false;
});
$("air-found").addEventListener("click", (e) => {
  const f = airFound[e.target.closest("button")?.dataset.i];
  if (!f) return;
  // 何も入れていない欄があれば、それを使う
  [...$("air-units").children].filter((el) => !field(el, "address").value.trim() && !field(el, "name").value.trim()).forEach((el) => el.remove());
  addAirUnit({ name: (f.model ?? "エアコン").slice(0, 20), type: f.type, address: f.address, items: airInfo.choices });
  renderFound();
});
$("air-units").addEventListener("input", renderFound);

const newAirUnit = () => addAirUnit({ name: "", type: airInfo.types[0].id, address: "", items: airInfo.choices });
$("air-add").addEventListener("click", newAirUnit);
$("air-enabled").addEventListener("change", () => {
  $("air-fields").hidden = !$("air-enabled").checked;
  if ($("air-enabled").checked && !$("air-units").children.length) newAirUnit();
});

async function openAir() {
  airError("");
  $("air-units").innerHTML = $("air-found").innerHTML = $("air-find-message").textContent = "";
  airFound = [];
  $("air-save").disabled = true;
  airBox.showModal();
  await loadAir();
  if (!airInfo) { airError("エアコンの設定を読み込めません。"); return; }
  $("air-enabled").checked = airInfo.enabled;
  $("air-fields").hidden = !airInfo.enabled;
  $("air-search").checked = airInfo.search;
  $("air-usage").checked = airInfo.usage !== false;
  airInfo.units.forEach(addAirUnit);
  $("air-every").innerHTML = airInfo.interval.options.map((s) =>
    `<option value="${s}"${s === airInfo.interval.sec ? " selected" : ""}>${fmtEvery(s)}ごと</option>`).join("");
  $("air-save").disabled = false;
}
$("open-air").addEventListener("click", openAir);
$("air-cancel").addEventListener("click", () => airBox.close());

airBox.querySelector("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  airError("");
  $("air-save").disabled = true;
  $("air-save").textContent = "確かめています…";  // 新しく足したエアコンには、実際につないでみる
  try {
    const body = { enabled: $("air-enabled").checked, search: $("air-search").checked, usage: $("air-usage").checked, interval: +$("air-every").value,
      units: [...$("air-units").children].map((el) => ({ id: el.dataset.id ? +el.dataset.id : null, name: field(el, "name").value.trim(),
        type: field(el, "type").value, address: field(el, "address").value.trim(),
        items: [...el.querySelectorAll(".air-items input:checked")].map((c) => c.value) })) };
    const res = await fetch("api/air", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error((await res.json()).error);
    airBox.close();
    await loadAir();
    renderAirPart();
    resetCharts();
    setTimeout(loadAir, 8000);  // 最初の値は数秒で読めるので、次の更新を待たずに出す
  } catch (err) { airError(`保存できませんでした: ${err.message}`); }
  $("air-save").disabled = false;
  $("air-save").textContent = "保存";
});

// NAS の設定画面のうち、エアコンに関わる部分
function renderAirPart() {
  $("air-open").hidden = !airInfo;
  if (!airInfo) return;
  $("air-summary").textContent = airInfo.enabled ? `${airInfo.units.map((u) => u.name).join("・")}を記録しています` : "記録していません";
  const box = $("air-overlay");
  if (!box) return;
  const can = airInfo.enabled ? airInfo.units.flatMap((u) => ["室温", "外気温", "運転"].filter((i) => u.items.includes(i)).map((i) => `${u.id} ${i}`)) : [];
  box.hidden = !can.length;
  box.innerHTML = `<p class="muted">エアコンの情報を重ねる（温度は点線、運転中の時間は背景の薄い色）</p>` + can.map((s) =>
    `<label><input type="checkbox" data-overlay="${esc(s)}"${airInfo.overlay.includes(s) ? " checked" : ""}>${esc(airName(s))}${s.endsWith(" 運転") ? "中の表示" : ""}</label>`).join("") +
    airInfo.units.filter((u) => u.items.includes("外気温")).map((u) =>
      `<p class="muted note">${esc(u.name)}の外気温は、${OUTDOOR_NOTES[u.type]}。</p>`).join("");
}

$("open-settings").addEventListener("click", async () => {
  if (view === "air") { openAir(); return; }  // 「設定」は、いま見ている画面の設定を開く
  settingsError("");
  $("air-open").hidden = true;
  $("settings-items").innerHTML = "";
  $("record-all").disabled = true;
  $("settings-save").disabled = true;
  $(smooth ? "line-smooth" : "line-straight").checked = true;
  settingsBox.showModal();
  try {
    const { items, record_all: all, intervals } = await (await fetch("api/settings")).json();
    await loadAir();
    renderAirPart();
    $("record-all").checked = $("record-all").defaultChecked = all;
    settingsHelp();
    if (!items.length) { settingsError("NAS からの最初の取得を待っています。少し待ってから開き直してください。"); return; }
    const groups = new Map();
    for (const i of items) {
      const disk = i.kind === "smart" ? diskOf(i.sensor) : "";
      const title = disk ? `${disk} ${GROUPS.smart[0]}` : GROUPS[i.kind][0];
      if (!groups.has(title)) groups.set(title, []);
      groups.get(title).push({ ...i, name: disk ? i.sensor.slice(disk.length + 1) : labelOf(i.sensor) });
    }
    const hasCpuTemp = items.some((i) => i.id === "temp:CPU");
    const systemNote = `<p class="muted note">※「システム」は NAS が出す値で、どこの温度かははっきりしません（機種によって出方が違います）。` +
      (hasCpuTemp ? "「CPU」を記録していれば、選ぶ必要はありません。" : "この NAS では CPU の温度が読めないので、代わりに使います。") + "</p>";
    $("settings-items").innerHTML = [...groups].map(([title, list]) => `
      <fieldset data-kind="${list[0].kind}"><legend>グラフ「${esc(title)}」</legend>` + list.map((i) => `
        <label><input type="checkbox" data-id="${esc(i.id)}"${i.recorded ? " checked" : ""}>${esc(i.name)}
          <span class="now-value">${itemValue(i)}</span></label>`).join("") +
        (list.some((i) => i.id === "temp:システム") ? systemNote : "") +
        (list[0].kind === "temp" ? `<div id="air-overlay" class="overlay" hidden></div>` : "") + `
        ${everyField(list[0].kind, title, intervals[list[0].kind])}
      </fieldset>`).join("");
    renderAirPart();
    recordKinds = items.map((i) => i.kind);
    settingsSize(intervals);
    // エラー数の間隔は全ディスクで共通なので、1 つ変えたらほかのディスクもそろえる
    $("settings-items").onchange = (e) => {
      const kind = e.target.dataset.every;
      if (!kind) return;
      $("settings-items").querySelectorAll(`select[data-every="${kind}"]`).forEach((s) => { s.value = e.target.value; });
      settingsSize(intervals);
    };
    $("record-all").disabled = false;
    $("settings-save").disabled = false;
  } catch (e) { settingsError(`設定を読み込めません: ${e}`); }
});

$("settings-cancel").addEventListener("click", () => settingsBox.close());

settingsBox.querySelector("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = {};
  // 変えた項目だけを送る (触っていない項目は、既定の自動切り替えのままにする)
  settingsBox.querySelectorAll("input[data-id]").forEach((c) => {
    if (c.checked !== c.defaultChecked) body[c.dataset.id] = c.checked;
  });
  if ($("record-all").checked !== $("record-all").defaultChecked) body.record_all = $("record-all").checked;
  const every = {};
  settingsBox.querySelectorAll("select[data-every]").forEach((s) => {
    if (s.value !== s.dataset.saved) every[s.dataset.every] = +s.value;
  });
  if (Object.keys(every).length) body.intervals = every;
  const overlay = [...settingsBox.querySelectorAll("input[data-overlay]")];
  if (overlay.some((c) => c.checked !== c.defaultChecked)) body.air_overlay = overlay.filter((c) => c.checked).map((c) => c.dataset.overlay);
  $("settings-save").disabled = true;
  try {
    const res = await fetch("api/settings", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error((await res.json()).error);
    setSmooth($("line-smooth").checked);
    settingsBox.close();
    await loadAir();
    resetCharts();
  } catch (err) {
    settingsError(`保存できませんでした: ${err.message}`);
    $("settings-save").disabled = false;
  }
});

// ---- 記録データの管理 --------------------------------------------------------

const dataBox = $("data"), confirmBox = $("confirm-delete");
const fmtSize = (b) => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);
const fmtDay = (t) => new Date(t * 1000).toLocaleDateString("ja-JP", { month: "numeric", day: "numeric" });
let dataYears = [];
const pickedYears = () => [...dataBox.querySelectorAll("input:checked")]
  .map((c) => dataYears.find((y) => y.year === +c.value));

function dataError(msg) { $("data-error").hidden = !msg; $("data-error").textContent = msg || ""; }
function dataButtons(busy) {
  const none = !pickedYears().length;
  $("data-delete").disabled = $("data-export").disabled = busy || none;
  $("data-import").disabled = busy;
  dataBox.querySelectorAll("input").forEach((c) => { c.disabled = busy; });
}

function renderData({ size, years }) {
  dataYears = years;
  $("data-size").textContent = years.length ? `データベースの大きさ: ${fmtSize(size)}` : "記録はまだありません。";
  $("data-years").innerHTML = years.map((y) => `
    <label><input type="checkbox" value="${y.year}">${y.year}年（${fmtDay(y.first)}〜${fmtDay(y.last)}）
      <span class="now-value">${num(y.count)}件・約${fmtSize(y.size)}</span></label>`).join("");
  dataButtons(false);
}

$("open-data").addEventListener("click", async () => {
  dataError(""); $("data-message").textContent = ""; $("data-size").textContent = "読み込み中…";
  $("data-years").innerHTML = "";
  dataButtons(true);
  dataBox.showModal();
  try { renderData(await (await fetch("api/data")).json()); }
  catch (e) { $("data-size").textContent = ""; dataError(`読み込めません: ${e.message}`); }
});
$("data-years").addEventListener("change", () => dataButtons(false));
$("data-close").addEventListener("click", () => dataBox.close());

$("data-export").addEventListener("click", () => {
  const a = document.createElement("a");
  a.href = `api/data/export?years=${pickedYears().map((y) => y.year).join(",")}`;
  a.download = "";
  a.click();
  $("data-message").textContent = "書き出しています。1年分で数秒〜数十秒かかり、できるとダウンロードが始まります。";
});

$("data-import").addEventListener("click", () => $("data-file").click());
$("data-file").addEventListener("change", async () => {
  const file = $("data-file").files[0];
  $("data-file").value = "";  // 同じファイルをもう一度選べるように
  if (!file) return;
  dataError(""); $("data-message").textContent = "";
  if (!/\.zip$/i.test(file.name) || file.size > 50e6) { dataError("この画面から書き出した ZIP（50 MB まで）を選んでください。"); return; }
  $("data-message").textContent = `${file.name} を読み込んでいます。終わるまでお待ちください…`;
  dataButtons(true);
  try {
    const res = await fetch("api/data/import", { method: "POST", headers: { "Content-Type": "application/zip" }, body: file });
    const r = await res.json();
    if (!res.ok) throw new Error(r.error);
    renderData(r);
    $("data-message").textContent = `${num(r.added)}件を読み込みました。` +
      (r.skipped ? `${num(r.skipped)}件はすでに記録があるため、今ある方を残しました。` : "");
    resetCharts();
  } catch (e) {
    $("data-message").textContent = "";
    dataError(`読み込めませんでした: ${e.message}`);
    dataButtons(false);
  }
});

$("data-delete").addEventListener("click", () => {
  const picked = pickedYears(), count = picked.reduce((s, y) => s + y.count, 0);
  const thisYear = picked.some((y) => y.year === new Date().getFullYear());
  $("confirm-text").textContent = `${picked.map((y) => `${y.year}年`).join("・")}の記録 ${num(count)}件を削除します。` +
    "設定で外している項目の記録も含みます。" + (thisYear ? "今年の分は、今日までの記録がすべて消えます。" : "");
  confirmBox.showModal();
});
$("confirm-cancel").addEventListener("click", () => confirmBox.close());
$("confirm-ok").addEventListener("click", async () => {
  const years = pickedYears().map((y) => y.year);
  confirmBox.close();
  dataError(""); $("data-message").textContent = "削除しています。終わるまでお待ちください…";
  dataButtons(true);
  try {
    const res = await fetch("api/data/delete", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ years }) });
    const r = await res.json();
    if (!res.ok) throw new Error(r.error);
    renderData(r);
    $("data-message").textContent = `${num(r.deleted)}件を削除しました。`;
    resetCharts();
  } catch (e) {
    $("data-message").textContent = "";
    dataError(`削除の結果を確認できませんでした: ${e.message}`);
    dataButtons(false);
  }
});

// ---- 自動更新 ----------------------------------------------------------------

async function tick() {
  await loadCurrent();
  await loadAir();
  await loadCharts();
  setTimeout(tick, Math.max(15, Math.min(interval, 300)) * 1000);
}
tick();
