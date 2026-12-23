"""配布用に、NAS に置くだけの ZIP (dist/nas-temp.zip) と写真入りの手順書 (dist/install.html) を作る.

    python3 tools/make_zip.py

Synology は存在しないフォルダをマウントできないので、空の data フォルダも入れる.
.env や記録データなど、このパソコンにだけあるファイルは入れない (入れるものを下に並べる).
"""

import base64
import re
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FILES = [ROOT / "Dockerfile", ROOT / "docker-compose.yml",
         *sorted((ROOT / "app").glob("*.py")), *sorted((ROOT / "app" / "static").glob("*.*"))]

out = ROOT / "dist" / "nas-temp.zip"
out.parent.mkdir(exist_ok=True)
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
    zf.mkdir("nas-temp/data")
    for f in FILES:
        if not f.name.startswith("."):
            zf.write(f, f"nas-temp/{f.relative_to(ROOT).as_posix()}")
    print("\n".join(zf.namelist()))
print(f"→ {out} ({out.stat().st_size / 1024:.0f} KB)")

# 手順書は 1 つのファイルで渡せるように、写真を中に埋め込む
guide = ROOT / "docs" / "install"
html = re.sub(r'src="([\w.-]+\.png)"',
              lambda m: f'src="data:image/png;base64,{base64.b64encode((guide / m[1]).read_bytes()).decode()}"',
              (guide / "index.html").read_text(encoding="utf-8"))
(out.parent / "install.html").write_text(html, encoding="utf-8")
print(f"→ {out.parent / 'install.html'} ({len(html) / 1024:.0f} KB)")
