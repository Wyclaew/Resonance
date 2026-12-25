"""Yerel SQLite şeması: src-tauri/src/lib.rs içindeki migration'lar bellekte kurulur."""
import pathlib
import re
import sqlite3

ROOT = pathlib.Path(__file__).resolve().parent.parent
MIGRATION = re.compile(
    r'version: (\d+),.*?sql: (?:r#"(.*?)"#|"((?:[^"\\]|\\.)*)")', re.S
)


def open_local_db():
    source = (ROOT / "src-tauri/src/lib.rs").read_text(encoding="utf-8")
    found = MIGRATION.findall(source)
    # Biçim değişir de bir migration okunamazsa eksik şemayla SESSİZCE geçme.
    if not found or len(found) != len(re.findall(r"\bversion: \d+,", source)):
        raise SystemExit("lib.rs migration'ları okunamadı: scripts/local_schema.py güncellenmeli")
    db = sqlite3.connect(":memory:")
    for _, raw, quoted in sorted(found, key=lambda m: int(m[0])):
        db.executescript(raw or quoted.replace('\\"', '"'))
    return db


def local_columns(db):
    tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")]
    return {t: {c[1] for c in db.execute(f"PRAGMA table_info({t})")} for t in tables}
