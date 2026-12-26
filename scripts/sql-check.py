#!/usr/bin/env python3
"""SQL denetimi: src/**/*.ts(x) içindeki sorgular.

  1. `INSERT OR REPLACE INTO tracks` yasak: satırı silip ekler, CASCADE şarkıyı
     bütün listelerden uçurur.
  2. Silmesi tombstone olan tabloyu okuyan sorgu `deleted` sütununa bakmalı.
  3. `deleted` sütunu olmayan tabloda `deleted` kullanılamaz.
  4. Sabit sorgular gerçek yerel şemada EXPLAIN ile derlenir.
  5. Senkron tablosuna INSERT `updated_at` (varsa `uid`, `device_id`) vermeli:
     damgasız satır buluta hiç çıkmaz, uid'siz satır iki cihazda çakışır.
  6. `playlist_tracks` UPDATE'i `deleted`e bakmalı: silinmiş üyeliğin damgası
     ilerlerse silme geri alınır.
  7. Oy ya da dinleme yazan dosya `ensureTrack` çağırmalı: yoksa parça
     `tracks`'te olmaz ve sinyal sayılmaz.

Sınır: `${...}` içeren ya da `+` ile birleştirilen sorgular derlenmez, onlarda
yalnız metin kurallarına bakılır.
"""
import re
import sqlite3
import sys

sys.dont_write_bytecode = True  # depoda __pycache__ kalmasın
from local_schema import ROOT, local_columns, open_local_db

sys.stderr.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)  # Windows konsolu cp1252 olabilir

# Silinmiş satırları BİLEREK okuyan sorgular: (dosya, sorguda geçen metin).
ALLOW = [
    # Yedekten geri yükleme: geri alınmış oy da "zaten var" sayılır, dirilmesin.
    ("src/lib/backup.ts", "SELECT COUNT(*) AS c FROM votes"),
    # Bu cihazın kendi satırı, yalnız zaman damgası karşılaştırılır.
    ("src/lib/deviceQueue.ts", "FROM device_queue q LEFT JOIN now_playing n ON n.device_id = q.device_id"),
    # Açık olan listenin adı, kimliğiyle okunur.
    ("src/lib/playlistRadio.ts", "SELECT name FROM playlists WHERE id = $1"),
    # Eski dinleme, liste sonradan silinmiş olsa da o listenin tarzıyla yorumlanır.
    ("src/lib/acceptance.ts", "SELECT p.style_json FROM playlists p WHERE p.id = r.playlist_id"),
    ("src/lib/tasteCore.ts", "LEFT JOIN playlists p ON p.id = h.playlist_id"),
]

# Parçayı zaten kendisi yazan dosyalar: yedek, önce `tracks`'i geri yükler.
NO_ENSURE = {"src/lib/backup.ts"}

SQL_START = re.compile(
    r"\s*(SELECT\s|WITH\s+\w+.*?\sAS\s*\(|(INSERT|REPLACE)\s+(OR\s+\w+\s+)?INTO\s|UPDATE\s+\S+\s+SET\s|DELETE\s+FROM\s)",
    re.S,
)
REGEX_LITERAL = re.compile(r"/(?![/*])(?:[^/\\\n\[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+/")
NOT_ALIAS = {
    "on", "where", "set", "join", "left", "inner", "cross", "group", "order", "limit",
    "union", "using", "values", "as", "having", "natural", "except", "intersect",
}


def literals(src, i=0, nested=False):
    """TS kaynağındaki dizeler: (konum, metin, `+` ile birleşik mi). İç içe şablonlar dahil."""
    found, depth, prev = [], 0, ""
    while i < len(src):
        c = src[i]
        if src.startswith("//", i):
            i = src.find("\n", i) if "\n" in src[i:] else len(src)
        elif src.startswith("/*", i):
            i = src.index("*/", i) + 2
        elif c == "/" and prev in "(,=:[!&|?{};" and REGEX_LITERAL.match(src, i):
            i, prev = REGEX_LITERAL.match(src, i).end(), "/"
        elif c in "\"'":
            # JSX metnindeki kesme işareti dize sanılırsa satır sonunda biter.
            end = i + 1
            while end < len(src) and src[end] not in (c, "\n"):
                end += 2 if src[end] == "\\" else 1
            found.append((i, src[i + 1 : end], joined(src, end + 1, prev)))
            i, prev = end + 1, c
        elif c == "`":
            start, i = i, i + 1
            while src[i] != "`":
                if src.startswith("${", i):
                    inner, i = literals(src, i + 2, True)
                    found += inner
                else:
                    i += 2 if src[i] == "\\" else 1
            i += 1
            found.append((start, src[start + 1 : i - 1], joined(src, i, prev)))
            prev = c
        else:
            depth += (c == "{") - (c == "}")
            i += 1
            if nested and depth < 0:
                return found, i
            prev = prev if c.isspace() else c
    return found, i


def queries(src):
    """Dosyadaki SQL'ler; aynı dosyada sabit olan `${AD}` parçaları yerine konur."""
    found = literals(src)[0]
    consts = {}
    for pos, text, is_joined in found:
        m = re.search(r"\bconst (\w+)\s*=\s*$", src[max(0, pos - 80) : pos])
        if m and not is_joined and "${" not in text:
            consts[m.group(1)] = text
    fragments = {n for n in consts if "${" + n + "}" in src}
    for pos, text, is_joined in found:
        if any(text is consts[n] for n in fragments):
            continue  # tek başına sorgu değil, yerine konduğu yerde denetlenir
        for n in fragments:
            text = text.replace("${" + n + "}", consts[n])
        if SQL_START.match(text):
            yield pos, text, is_joined or "${" in text


def joined(src, end, prev):
    return prev == "+" or src[end : end + 40].lstrip().startswith("+")


def scopes(sql):
    """Her (alt) sorguyu kendi düzeyinde ver: iç SELECT'ler dıştakinden ayrılır."""
    sql = re.sub(r"'(?:[^']|'')*'", "''", re.sub(r"--[^\n]*", "", sql))
    out = []
    inner = re.compile(r"\((\s*(?:SELECT|WITH)\b(?:[^()]|\((?!\s*(?:SELECT|WITH)\b)[^()]*\))*)\)", re.I)
    while True:
        m = inner.search(sql)
        if not m:
            return out + [sql]
        out.append(m.group(1))
        sql = sql[: m.start()] + "()" + sql[m.end() :]


def check_deleted(sql, columns):
    for scope in scopes(sql):
        for part in re.split(r"\b(?:UNION(?:\s+ALL)?|EXCEPT|INTERSECT)\b", scope):
            refs = {}
            reads = set()
            for kw, tbl, alias in re.findall(
                r"\b(FROM|JOIN|INTO|UPDATE)\s+(\w+)(?:\s+(?:AS\s+)?(\w+))?", part, re.I
            ):
                if tbl not in columns:
                    continue
                name = tbl if not alias or alias.lower() in NOT_ALIAS else alias
                refs[name] = tbl
                if kw.upper() in ("FROM", "JOIN") and "deleted" in columns[tbl]:
                    reads.add(name)
            qualified = set(re.findall(r"\b(\w+)\.deleted\b", part))
            bare = re.search(r"(?<![.\w])deleted\b", part)
            for name in qualified:
                if name in refs and "deleted" not in columns[refs[name]]:
                    yield f"`{refs[name]}` tablosunda deleted sütunu yok"
            if bare and refs and not any("deleted" in columns[t] for t in refs.values()):
                yield f"`{', '.join(sorted(set(refs.values())))}` tablosunda deleted sütunu yok"
            if re.match(r"\s*DELETE\b", part, re.I):
                continue
            for name in sorted(reads - qualified):
                if not (bare and len(reads) == 1):
                    yield f"`{refs[name]}` okunuyor ama deleted süzülmüyor"


def check_writes(sql, columns):
    m = re.match(r"\s*(?:INSERT|REPLACE)\b.*?\bINTO\s+(\w+)\s*\(([^)]*)\)", sql, re.I | re.S)
    if m and m[1] in columns and "${" not in m[2]:
        given = set(re.findall(r"\w+", m[2]))
        need = {"updated_at"} | ({"uid", "device_id"} if "uid" in columns[m[1]] else set())
        missing = sorted((need & set(columns[m[1]])) - given)
        if missing:
            yield f"`{m[1]}` INSERT'inde eksik: {', '.join(missing)}"
    if re.match(r"\s*UPDATE\s+playlist_tracks\b", sql, re.I) and not re.search(r"\bdeleted\b", sql):
        yield "`playlist_tracks` UPDATE'i deleted'e bakmıyor"


def compile_error(db, sql):
    try:
        args = {n: None for n in re.findall(r"\$(\d+)", sql)}
        db.execute("EXPLAIN " + sql, args)
    except sqlite3.Error as e:
        return f"derlenmiyor: {e}"


def main():
    db = open_local_db()
    columns = local_columns(db)
    problems, compiled, dynamic_count, used = [], 0, 0, set()
    for path in sorted((ROOT / "src").rglob("*.ts*")):
        rel = path.relative_to(ROOT).as_posix()
        src = path.read_text(encoding="utf-8")
        for pos, sql, dynamic in queries(src):
            found = []
            if re.search(r"\bREPLACE\s+INTO\s+tracks\b", sql, re.I):
                found.append("INSERT OR REPLACE INTO tracks yasak (ensureTrack kullan)")
            allowed = {a for a in ALLOW if a[0] == rel and a[1] in sql}
            used |= allowed
            found += check_writes(sql, columns)
            if (
                re.match(r"\s*INSERT\b.*?\bINTO\s+(votes|play_history)\b", sql, re.I | re.S)
                and "ensureTrack" not in src
                and rel not in NO_ENSURE
            ):
                found.append("oy/dinleme yazılıyor ama dosyada ensureTrack yok")
            found += [
                p for p in check_deleted(sql, columns) if not (allowed and "süzülmüyor" in p)
            ]
            if dynamic:
                dynamic_count += 1
            else:
                compiled += 1
                error = compile_error(db, sql)
                if error and not any("sütunu yok" in p for p in found):
                    found.append(error)
            line = src.count("\n", 0, pos) + 1
            problems += [f"{rel}:{line}: {p}" for p in found]
    for entry in ALLOW:
        if entry not in used:
            print(f"  not: izin listesindeki kayıt artık eşleşmiyor: {entry}")
    for p in problems:
        print("  ✗", p)
    # Tarayıcı bozulursa "0 sorgu, sorun yok" diye geçmesin.
    if compiled < 50:
        sys.exit(f"Yalnız {compiled} sabit sorgu bulundu: tarayıcı bozulmuş olabilir")
    if problems:
        sys.exit(f"SORUN: {len(problems)}")
    print(f"  ✓ {compiled} sorgu şemada derlendi, {dynamic_count} dinamik sorguya metin olarak bakıldı")


if __name__ == "__main__":
    main()
