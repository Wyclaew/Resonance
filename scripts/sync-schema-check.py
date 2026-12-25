#!/usr/bin/env python3
"""Senkron şema denetimi.

Motorun (src/lib/sync/engine.ts) her tablo için beklediği SÜTUNLARI hem sunucu
şemasıyla (docs/supabase-schema.sql) hem yerel şemayla (lib.rs migration'ları)
karşılaştırır.

NEDEN: uygulamaya yeni tablo/sütun eklenip Supabase şeması güncellenmeyince
senkron "Could not find the table ... in the schema cache" ile patlıyor ve bu
YALNIZCA çalışma anında, kullanıcının makinesinde görülüyor. Bu betik aynı
sapmayı derleme öncesi yakalar.
"""
import re
import sys

sys.dont_write_bytecode = True  # depoda __pycache__ kalmasın
from local_schema import ROOT, local_columns, open_local_db

sys.stderr.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)  # Windows konsolu cp1252 olabilir

engine = (ROOT / "src/lib/sync/engine.ts").read_text(encoding="utf-8")
schema = (ROOT / "docs/supabase-schema.sql").read_text(encoding="utf-8")
schema = re.sub(r"--[^\n]*", "", schema)
problems = []


def names(text):
    return re.findall(r'"([a-z_0-9]+)"', text)


# engine.ts TABLES -> { tablo: {alan: [sütunlar]} }
block = re.search(r"const TABLES: TableSpec\[\] = \[\n(.*?)\n\];", engine, re.S)
if not block:
    sys.exit("engine.ts içinde TABLES bulunamadı: betik güncellenmeli")
body = re.sub(r"//[^\n]*", "", block.group(1))
specs = {}
for entry in re.split(r"(?=\bname:\s*\")", body)[1:]:
    fields = dict(re.findall(r"\b(cols|fillOnce|optionalCols):\s*\[(.*?)\]", entry, re.S))
    specs[names(entry)[0]] = {k: names(v) for k, v in fields.items()}

# supabase-schema.sql -> { tablo: {sütunlar} }: CREATE TABLE gövdesi + ALTER TABLE
cloud = {}
for tbl, cols in re.findall(
    r"create table if not exists public\.(\w+)\s*\((.*?)\n\);", schema, re.S | re.I
):
    cloud[tbl] = set(re.findall(r"^\s*(?!primary key|unique|constraint)(\w+)\s", cols, re.M | re.I))
for tbl, actions in re.findall(r"alter table (?:only )?public\.(\w+)\s+(.*?);", schema, re.S | re.I):
    added = re.findall(r"add column (?:if not exists )?(\w+)", actions, re.I)
    cloud.setdefault(tbl, set()).update(added)

local = local_columns(open_local_db())

for tbl, spec in specs.items():
    cols = spec.get("cols", [])
    if not cols:
        problems.append(f"{tbl}: engine.ts içinde cols okunamadı")
    for where, have in (("sunucu", cloud), ("yerel", local)):
        if tbl not in have:
            problems.append(f"{tbl}: {where} şemasında tablo yok")
            continue
        missing = [c for c in cols if c not in have[tbl]]
        if missing:
            problems.append(f"{tbl}: {where} şemasında eksik sütun -> {', '.join(missing)}")
    for field in ("fillOnce", "optionalCols"):
        extra = [c for c in spec.get(field, []) if c not in cols]
        if extra:
            problems.append(f"{tbl}: {field} içinde olup cols'ta olmayan -> {', '.join(extra)}")

# Tetikleyici, LWW, RLS ve realtime listelerinin HER BİRİNDE tablo anılmış mı?
lists = re.findall(r"foreach tbl in array array\[(.*?)\]", schema, re.S)
LISTS = ("synced_at tetikleyicisi", "LWW tetikleyicisi", "RLS", "realtime")
if len(lists) != len(LISTS):
    problems.append(f"sunucu şemasında {len(LISTS)} tablo listesi beklenirdi, {len(lists)} bulundu")
for label, members in zip(LISTS, lists):
    missing = [t for t in specs if f"'{t}'" not in members]
    if missing:
        problems.append(f"{label} listesinde yok -> {', '.join(missing)}")

for p in problems:
    print("  ✗", p)
if problems:
    sys.exit(f"SORUN: {len(problems)}")
print(f"  ✓ {len(specs)} tablo, motor sunucu ve yerel şemayla uyumlu")
