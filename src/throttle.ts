import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { database } from "./storage.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export class Throttle {
  private db;
  private acquire;

  constructor(
    path: string,
    private interval = 3000,
  ) {
    this.db = database(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS limits(scope TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS buckets(route TEXT PRIMARY KEY, bucket TEXT NOT NULL);
    `);
    this.db.query("DELETE FROM limits WHERE until_ms<=?").run(Date.now());
    this.acquire = this.db.transaction((route: string, major: string) => {
      const now = Date.now();
      const bucket = this.bucket(route, major);
      const row = this.db
        .query<{ until_ms: number | null }, [string, string]>(
          "SELECT max(until_ms) AS until_ms FROM limits WHERE scope IN ('global',?,?)",
        )
        .get(route, bucket);
      const remaining = (row?.until_ms ?? 0) - now;
      if (remaining > 0) return remaining;
      this.defer("global", now + this.interval);
      return 0;
    });
  }

  private route(path: string) {
    const parts = path.split("?")[0].split("/");
    const major = hash(parts.slice(0, 3).join("/"));
    const route = hash(
      parts
        .map((part, i) => (i > 2 && (/^\d+$/.test(part) || parts[i - 1] === "reactions") ? ":id" : part))
        .join("/"),
    );
    return { major, route };
  }

  private bucket(route: string, major: string) {
    const row = this.db
      .query<{ bucket: string }, [string]>("SELECT bucket FROM buckets WHERE route=?")
      .get(route);
    return row ? hash(major + row.bucket) : route;
  }

  private defer(scope: string, until: number) {
    this.db
      .query(
        "INSERT INTO limits VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET until_ms=max(until_ms,excluded.until_ms)",
      )
      .run(scope, until);
  }

  async wait(path: string, signal: AbortSignal) {
    const start = Date.now();
    const { route, major } = this.route(path);
    while (true) {
      signal.throwIfAborted();
      const ms = this.acquire.immediate(route, major);
      if (!ms) return Date.now() - start;
      await sleep(Math.min(ms, 60000), undefined, { signal });
    }
  }

  observe(path: string, headers: Headers, status: number, retry?: number, global = false) {
    const { route, major } = this.route(path);
    const bucket = headers.get("x-ratelimit-bucket");
    const reset = Number(headers.get("x-ratelimit-reset-after"));
    const seconds = Math.max(
      status === 429 ? (retry ?? 5) : 0,
      headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset) ? reset : 0,
    );
    if (!bucket && !seconds) return;
    this.db
      .transaction(() => {
        if (bucket) this.db.query("INSERT OR REPLACE INTO buckets VALUES(?,?)").run(route, hash(bucket));
        if (seconds > 0) {
          const scope =
            global ||
            headers.get("x-ratelimit-global") === "true" ||
            headers.get("x-ratelimit-scope") === "global"
              ? "global"
              : this.bucket(route, major);
          this.defer(scope, Date.now() + Math.ceil(seconds * 1000));
        }
      })
      .immediate();
  }

  close() {
    this.db.close();
  }
}
