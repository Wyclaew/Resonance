// Bellek içi Supabase: sunucu saati (synced_at), "yeni satır kazanır"
// tetikleyicisi ve eksik sütun hatası gerçeğindeki gibi davranır.
type Row = Record<string, any>;

export const cloud = {
  tables: new Map<string, Row[]>(),
  /** Sunucuda henüz olmayan sütunlar: { tablo: [sütun] }; ["*"] = tablo yok. */
  missing: {} as Record<string, string[]>,
  userId: "u1" as string | null,
  offline: false,
  requests: [] as { table: string; op: string }[],
  clock: 0,
  authListeners: [] as ((e: string, s: unknown) => void)[],
  changeListeners: [] as { table: string; fn: (p: { new: Row }) => void }[],
};
export function resetCloud(): void {
  cloud.tables.clear();
  cloud.missing = {};
  cloud.userId = "u1";
  cloud.offline = false;
  cloud.requests = [];
  cloud.clock = 0;
}
export function cloudRows(table: string): Row[] {
  return cloud.tables.get(table) ?? [];
}
const stamp = () => new Date(Date.UTC(2026, 0, 1) + cloud.clock++ * 1000).toISOString();

/** Başka bir cihazın yazdığı satırlar; `sameInstant` tek işlem gibi damgalar. */
export function seedCloud(table: string, rows: Row[], sameInstant = false): void {
  const at = stamp();
  cloud.tables.set(table, [
    ...cloudRows(table),
    ...rows.map((r) => ({ user_id: "u1", ...r, synced_at: sameInstant ? at : stamp() })),
  ]);
}

class Query {
  private filters: ((r: Row) => boolean)[] = [];
  private orders: string[] = [];
  private span: [number, number] | null = null;
  private op: "select" | "upsert" | "insert" | "delete" = "select";
  private payload: Row[] = [];
  private conflict: string[] = [];
  private head = false;
  private one = false;
  private notNull = "";
  constructor(private table: string) {}
  select(_cols = "*", o?: { head?: boolean }) {
    this.head = !!o?.head;
    return this;
  }
  upsert(rows: Row | Row[], o: { onConflict: string }) {
    this.op = "upsert";
    this.payload = [rows].flat();
    this.conflict = o.onConflict.split(",");
    return this;
  }
  insert(rows: Row | Row[]) {
    this.op = "insert";
    this.payload = [rows].flat();
    return this;
  }
  delete() {
    this.op = "delete";
    return this;
  }
  eq(c: string, v: any) {
    this.filters.push((r) => r[c] === v);
    return this;
  }
  in(c: string, v: any[]) {
    this.filters.push((r) => v.includes(r[c]));
    return this;
  }
  gt(c: string, v: any) {
    this.filters.push((r) => r[c] > v);
    return this;
  }
  gte(c: string, v: any) {
    this.filters.push((r) => r[c] >= v);
    return this;
  }
  not(c: string, _op: string, _v: null) {
    this.notNull = c;
    this.filters.push((r) => r[c] !== null && r[c] !== undefined);
    return this;
  }
  order(c: string) {
    this.orders.push(c);
    return this;
  }
  limit(n: number) {
    this.span = [0, n - 1];
    return this;
  }
  range(a: number, b: number) {
    this.span = [a, b];
    return this;
  }
  single() {
    this.one = true;
    return this;
  }
  then(ok: (v: any) => any, no?: (e: any) => any) {
    return Promise.resolve().then(() => this.run()).then(ok, no);
  }
  private run(): { data: any; error: any; count?: number } {
    cloud.requests.push({ table: this.table, op: this.op });
    if (cloud.offline) return { data: null, error: { message: "TypeError: Load failed" } };
    if (cloud.missing[this.table]?.includes("*")) {
      return {
        data: null,
        error: {
          code: "PGRST205",
          message: `Could not find the table 'public.${this.table}' in the schema cache`,
        },
      };
    }
    const all = cloudRows(this.table);
    const match = (r: Row) => this.filters.every((f) => f(r));
    if (this.op === "upsert" || this.op === "insert") {
      const bad = (cloud.missing[this.table] ?? []).find((c) => this.payload.some((r) => c in r));
      if (bad) {
        return {
          data: null,
          error: {
            code: "PGRST204",
            message: `Could not find the '${bad}' column of '${this.table}' in the schema cache`,
          },
        };
      }
      const at = stamp();
      const next = [...all];
      for (const r of this.payload) {
        const i = this.conflict.length
          ? next.findIndex((x) => this.conflict.every((c) => x[c] === r[c]))
          : -1;
        const row = { ...(i >= 0 ? next[i] : {}), ...r, synced_at: at };
        if (i < 0) next.push(row);
        else if (r.updated_at > next[i].updated_at) next[i] = row;
      }
      cloud.tables.set(this.table, next);
      return { data: null, error: null };
    }
    if (this.op === "delete") {
      cloud.tables.set(this.table, all.filter((r) => !match(r)));
      return { data: null, error: null };
    }
    if (this.notNull && cloud.missing[this.table]?.includes(this.notNull)) {
      return {
        data: null,
        error: { code: "42703", message: `column ${this.table}.${this.notNull} does not exist` },
      };
    }
    let out = all.filter(match);
    for (const c of [...this.orders].reverse()) {
      out = [...out].sort((a, b) => (a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0));
    }
    const count = out.length;
    if (this.span) out = out.slice(this.span[0], this.span[1] + 1);
    if (this.head) return { data: null, error: null, count };
    return { data: this.one ? out[0] : out.map((r) => ({ ...r })), error: null };
  }
}

export function createClient() {
  const channel = {
    on(_: string, o: { table: string }, fn: (p: { new: Row }) => void) {
      cloud.changeListeners.push({ table: o.table, fn });
      return channel;
    },
    subscribe(fn?: (s: string) => void) {
      fn?.("SUBSCRIBED");
      return channel;
    },
    unsubscribe: async () => {
      cloud.changeListeners = [];
    },
  };
  return {
    auth: {
      getSession: async () => ({
        data: { session: cloud.userId ? { user: { id: cloud.userId } } : null },
      }),
      onAuthStateChange(fn: (e: string, s: unknown) => void) {
        cloud.authListeners.push(fn);
        return { data: { subscription: { unsubscribe() {} } } };
      },
      signOut: async () => {
        cloud.userId = null;
      },
    },
    from: (t: string) => new Query(t),
    channel: () => channel,
  };
}
