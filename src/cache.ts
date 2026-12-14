import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { database, type accountStorage } from "./storage.js";

type Row = { value: Uint8Array; expires: number };

export class Cache {
  private db;
  constructor(private storage: ReturnType<typeof accountStorage>) {
    this.db = database(storage.path);
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS responses(key TEXT PRIMARY KEY, value BLOB NOT NULL, expires INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS expiration ON responses(expires);
      `);
      this.purge(Date.now());
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private purge(now: number) {
    this.db.query("DELETE FROM responses WHERE expires<=?").run(now);
  }

  private hash(path: string) {
    return createHmac("sha256", this.storage.index).update(path).digest("hex");
  }

  get(path: string) {
    const key = this.hash(path);
    const row = this.db
      .query<Row, [string, number]>("SELECT value,expires FROM responses WHERE key=? AND expires>?")
      .get(key, Date.now());
    if (!row) return undefined;
    const { value, expires } = row;
    try {
      const cipher = createDecipheriv("aes-256-gcm", this.storage.encryption, value.slice(0, 12));
      cipher.setAAD(Buffer.from(key + ":" + expires));
      cipher.setAuthTag(value.slice(12, 28));
      return JSON.parse(
        Buffer.concat([cipher.update(value.slice(28)), cipher.final()]).toString(),
      ) as unknown;
    } catch {
      return undefined;
    }
  }

  set(path: string, data: unknown, ttl: number) {
    const now = Date.now();
    const expires = now + ttl;
    const key = this.hash(path);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.storage.encryption, iv);
    cipher.setAAD(Buffer.from(key + ":" + expires));
    const body = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
    const value = Buffer.concat([iv, cipher.getAuthTag(), body]);
    this.db
      .transaction(() => {
        this.purge(now);
        if (ttl > 0) this.db.query("INSERT OR REPLACE INTO responses VALUES(?,?,?)").run(key, value, expires);
        else this.db.query("DELETE FROM responses WHERE key=?").run(key);
      })
      .immediate();
  }

  close() {
    this.db.close();
  }
}
