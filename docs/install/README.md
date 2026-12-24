<!-- index.html から tools/make_public.py で作る. 直接は直さない -->

<h1>Synology 温度モニターの入れ方</h1>
<p>Synology の NAS に入れて、温度やディスクの状態をブラウザで見られるようにします。プログラムの知識は要りません。</p>
<p><b>Synology 専用です。</b>動作を確かめた機種は DS718+ と DS220+ だけです。ほかのメーカーの NAS では検証しておらず、ディスクの温度は出ません。</p>
<p><b>画面の写真は DSM 7.2 のものです。</b>DSM の版によって、ボタンの場所や名前が少し違うことがあります。</p>
<p><b>用意するもの</b></p>
<ul>
  <li><code>nas-temp.zip</code> … <a href="https://github.com/tkcob1985/nas-temp/releases/latest">ダウンロードのページ</a>を開き、「Assets」の <code>nas-temp.zip</code> を押して保存します（パソコンで解凍せず、そのまま使います）</li>
  <li>NAS の管理画面（DSM 7.2 以降）に管理者で入れるアカウント</li>
</ul>

<h2>1. SNMP を有効にする</h2>
<p>NAS の温度を読むための機能です。</p>
<ol>
  <li>DSM で <b>コントロールパネル</b>を開き、「接続性」の<b>「端末と SNMP」</b>を押します。
    <p><img src="control-panel.png" width="600" alt="コントロールパネルの一覧"></p></li>
  <li>上の<b>「SNMP」</b>タブを押します。</li>
  <li>「SNMP サービスを有効にする」と「SNMPv1、SNMPv2c サービス」にチェックを入れます。</li>
  <li>「コミュニティ」に、好きな英数字を入れます。合言葉のようなものなので、推測されにくい文字にします（写真の <code>my-nas-1234</code> は例です。同じ文字は使わないでください）。</li>
  <li>「適用」を押します。入れた文字は、最後の手順でもう一度使います。
    <p><img src="snmp.png" width="600" alt="SNMP の設定画面"></p></li>
</ol>

<h2>2. Container Manager を入れる</h2>
<p><b>パッケージセンター</b>で「Container Manager」を探し、「インストール」を押します。ボタンが「開く」になっていれば、もう入っています。次へ進みます。</p>
    <p><img src="package.png" width="600" alt="パッケージセンターで Container Manager を検索したところ"></p>

<h2>3. ZIP を NAS に置いて解凍する</h2>
<ol>
  <li><b>File Station</b> を開き、左の一覧で <code>docker</code> を選びます。</li>
  <li>「アップロード」→「アップロード - 上書き」で <code>nas-temp.zip</code> を選びます。
    <p><img src="upload.png" width="600" alt="File Station で docker を開き、アップロードのメニューを出したところ"></p></li>
  <li>置いた <code>nas-temp.zip</code> を右クリックし、「解凍」から「ここに解凍」を選びます。</li>
  <li><code>docker</code> の中に <code>nas-temp</code> フォルダができ、開いて次の 4 つが並んでいれば成功です。
    <p><img src="folder.png" width="600" alt="解凍してできた nas-temp フォルダの中身"></p></li>
</ol>
<div>すでにこのモニターを使っている NAS では、この手順は使わないでください。設定ファイルが上書きされることがあります。更新のしかたは、<a href="https://github.com/tkcob1985/nas-temp#プログラムを更新するとき">README の「プログラムを更新するとき」</a>を見てください。</div>

<h2>4. プロジェクトを作る</h2>
<ol>
  <li><b>Container Manager</b> を開き、左の「プロジェクト」→「作成」を押します。</li>
  <li>「プロジェクト名」に <code>nas-temp</code> と入れます。</li>
  <li>「パス」の右のボタンを押し、<code>docker</code> の中の <code>nas-temp</code> を選んで「選択」を押します。
    <p><img src="path.png" alt="フォルダを選ぶ画面"></p></li>
  <li>「既存の docker-compose.yml があります」と出たら、<b>「既存の docker-compose.yml を使用してプロジェクトを作成」</b>を選んで「OK」を押します。
    <p><img src="compose.png" alt="既存の docker-compose.yml を使うかを選ぶ画面"></p></li>
  <li>次のようになったら「次へ」を押します。
    <p><img src="project.png" width="600" alt="プロジェクト名とパスを入れ終わった画面"></p></li>
  <li>そのあとも、ほかは変えずに「次へ」で進み、最後に「完了」を押します。初回は、必要なものをインターネットから取り込むので数分かかることがあります。</li>
  <li>一覧の <code>nas-temp</code> の左が緑の丸になれば、動いています。
    <p><img src="running.png" width="600" alt="プロジェクトの一覧で nas-temp が緑の丸になったところ"></p></li>
</ol>

<h2>5. ブラウザで開いてつなぐ</h2>
<ol>
  <li>ブラウザで <code>http://NASのIPアドレス:8088/</code> を開きます（例：<code>http://192.168.1.10:8088/</code>）。</li>
  <li>「NAS につなぐ設定」が出たら、手順 1 で決めた文字を入れて「つなぐ」を押します。
    <p><img src="setup.png" width="600" alt="NAS につなぐ設定の画面"></p></li>
  <li>温度が表示されたら完了です。グラフの線は、5 分ほどたつと出始めます。
    <p><img src="done.png" width="600" alt="温度が表示された画面"></p></li>
</ol>

<h2>USB の外付け HDD も記録したいとき</h2>
<p>USB でつないだ HDD は、ここまでの手順だけでは出ません。DSM にタスクを 1 つ登録すると加わります。手順は、写真付きの<a href="https://github.com/tkcob1985/nas-temp/blob/main/docs/USB_HDD.md">「USB HDD の温度を記録する」</a>を見てください。</p>

<h2>うまくいかないとき</h2>
<dl>
  <dt>「つながりませんでした」と出る</dt>
  <dd>手順 1 の「コミュニティ」と同じ文字か、大文字と小文字も含めて確かめてください。DSM で「適用」を押し忘れていないかも見てください。</dd>
  <dt>ページが開かない</dt>
  <dd>Container Manager の「プロジェクト」で <code>nas-temp</code> が緑の丸か確かめてください。DSM のファイアウォールを使っている場合は、8088 番（TCP）を許可します。</dd>
  <dt>「Bind mount failed」と出て起動しない</dt>
  <dd><code>docker/nas-temp</code> の中に <code>data</code> フォルダがありません。File Station で作ってから、もう一度「操作」→「構築」をしてください。</dd>
</dl>
<div>この画面にはログインがありません。同じネットワークの人は誰でも見られて、設定も変えられます。インターネットには公開しないでください。</div>
