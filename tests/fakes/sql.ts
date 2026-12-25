// tauri-plugin-sql'in sahtesi: gerçek SQLite, gerçek migration'lar.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

declare const __ROOT__: string;

/** lib.rs içindeki migration SQL'lerini sürüm sırasıyla okur. */
export function migrations(): { version: number; sql: string }[] {
  const src = readFileSync(`${__ROOT__}/src-tauri/src/lib.rs`, "utf8");
  const out: { version: number; sql: string }[] = [];
  const re = /version: (\d+),[\s\S]*?sql: (?:r#"([\s\S]*?)"#|"((?:[^"\\]|\\.)*)")/g;
  for (const m of src.matchAll(re)) {
    out.push({ version: Number(m[1]), sql: m[2] ?? m[3].replace(/\\"/g, '"') });
  }
  return out;
}

let raw = open();
function open(upTo = Infinity): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const m of migrations()) if (m.version <= upTo) db.exec(m.sql);
  return db;
}
export function resetDb(upTo?: number): void {
  raw = open(upTo);
}
export function rows(sql: string, ...params: any[]): any[] {
  return raw.prepare(sql).all(...params);
}
export function run(sql: string, ...params: any[]): void {
  raw.prepare(sql).run(...params);
}

const named = (params: unknown[] = []) =>
  Object.fromEntries(
    params.map((p, i) => [`$${i + 1}`, (typeof p === "boolean" ? Number(p) : p ?? null) as any])
  );

export default class Database {
  static async load(): Promise<Database> {
    return new Database();
  }
  async select<T>(sql: string, params?: unknown[]): Promise<T> {
    return raw.prepare(sql).all(named(params)).map((r) => ({ ...r })) as T;
  }
  async execute(sql: string, params?: unknown[]): Promise<{ rowsAffected: number }> {
    const r = raw.prepare(sql).run(named(params));
    return { rowsAffected: Number(r.changes) };
  }
}
