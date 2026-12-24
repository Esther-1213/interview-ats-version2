"""src/page.html과 src/app.js를 합쳐 index.html을 만듭니다."""
from pathlib import Path

root = Path(__file__).parent
page = (root / "src/page.html").read_text(encoding="utf-8")
app = (root / "src/app.js").read_text(encoding="utf-8")
(root / "index.html").write_text(page + "<script>\n" + app + "</script>\n</body>\n</html>\n", encoding="utf-8")
