import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { database, type accountStorage } from "./storage.js";
import { stripMessages } from "./strip.js";
import { message } from "./types.js";

type Storage = Awaited<ReturnType<typeof accountStorage>>;
type Row = { key: string; value: Uint8Array };

export function words(text: string) {
  return [
    ...new Set(
      text
        .normalize("NFKC")
        .toLowerCase()
        .match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [],
    ),
  ];
}

function messageList(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  if ("messages" in data && Array.isArray(data.messages)) return data.messages.flat();
  if ("items" in data && Array.isArray(data.items)) return data.items.map((item) => item?.message);
  return [];
}

export class Cache {
  private db;
  constructor(private storage: Storage) {
    this.db = database(storage.path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS records(key TEXT PRIMARY KEY, value BLOB NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(key TEXT PRIMARY KEY, value BLOB NOT NULL, channel TEXT NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS terms(term TEXT, message TEXT, PRIMARY KEY(term, message)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS reverse_terms ON terms(message);
    `);
    try {
      this.db
        .transaction(() => {
          const check = this.db.query<Row, []>("SELECT key,value FROM records WHERE key='check'").get();
          if (check) this.open(check);
          else this.db.run("INSERT INTO records VALUES('check',?,0)", [this.seal("check", true)]);
        })
        .immediate();
    } catch {
      this.close();
      throw new Error("Cannot unlock archive");
    }
  }

  private hash(value: string) {
    return createHmac("sha256", this.storage.index).update(value).digest("hex");
  }

  private seal(key: string, data: unknown) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.storage.encryption, iv);
    cipher.setAAD(Buffer.from(key));
    const body = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  }

  private open({ key, value }: Row): unknown {
    const cipher = createDecipheriv("aes-256-gcm", this.storage.encryption, value.slice(0, 12));
    cipher.setAAD(Buffer.from(key));
    cipher.setAuthTag(value.slice(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(value.slice(28)), cipher.final()]).toString());
  }

  get(path: string) {
    const row = this.db
      .query<Row, [string, number]>("SELECT key,value FROM records WHERE key=? AND expires>?")
      .get(this.hash("get:" + path), Date.now());
    if (!row) return undefined;
    const record = this.open(row) as { data: unknown; expires: number };
    return record.expires > Date.now() ? record.data : undefined;
  }

  set(path: string, data: unknown, ttl: number, updated = Date.now()) {
    const key = this.hash("get:" + path);
    const expires = updated + ttl;
    const value = this.seal(key, { path, data, expires });
    const rows = messageList(data).flatMap((item) => {
      if (!item || typeof item !== "object" || !("channel_id" in item)) return [];
      const parsed = message.safeParse(item);
      if (!parsed.success) return [];
      const msg = parsed.data;
      const id = this.hash("msg:" + msg.id);
      const [view] = stripMessages([msg]) as Record<string, unknown>[];
      const text: string[] = [];
      function collect(value: unknown) {
        if (typeof value === "string") text.push(value);
        else if (value && typeof value === "object") {
          for (const [field, child] of Object.entries(value)) {
            if (!["url", "timestamp", "edited_timestamp", "id", "channel_id"].includes(field)) collect(child);
          }
        }
      }
      collect(view);
      return [
        {
          id,
          channel: this.hash("channel:" + msg.channel_id),
          value: this.seal(id, msg),
          terms: words(text.join(" ")).map((word) => this.hash("word:" + word)),
        },
      ];
    });
    this.db
      .transaction(() => {
        this.db.query("INSERT OR REPLACE INTO records VALUES(?,?,?)").run(key, value, expires);
        for (const row of rows) {
          const result = this.db
            .query(
              "INSERT INTO messages VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated=excluded.updated WHERE messages.updated<=excluded.updated",
            )
            .run(row.id, row.value, row.channel, updated);
          if (!result.changes) continue;
          this.db.query("DELETE FROM terms WHERE message=?").run(row.id);
          for (const term of row.terms) this.db.query("INSERT INTO terms VALUES(?,?)").run(term, row.id);
        }
      })
      .immediate();
  }

  verify(path: string, data: unknown) {
    const row = this.db
      .query<Row, [string]>("SELECT key,value FROM records WHERE key=?")
      .get(this.hash("get:" + path));
    if (!row) throw new Error("Missing imported record");
    const record = this.open(row) as { path: string; data: unknown };
    if (record.path !== path || JSON.stringify(record.data) !== JSON.stringify(data))
      throw new Error("Verification failed");
  }

  messageCount() {
    return this.db.query<{ n: number }, []>("SELECT count(*) AS n FROM messages").get()!.n;
  }

  search(query: string, channel: string | undefined, limit: number, offset: number) {
    const terms = words(query).map((word) => this.hash("word:" + word));
    if (!terms.length || terms.length > 16) throw new Error("Invalid search terms");
    const rows = this.db
      .query<Row, (string | number)[]>(
        `
      SELECT key,value FROM messages WHERE key IN (
        SELECT message FROM terms WHERE term IN (${terms.map(() => "?").join(",")})
        GROUP BY message HAVING count(*)=?
      ) ${channel ? "AND channel=?" : ""}
      ORDER BY updated DESC,key LIMIT ? OFFSET ?
    `,
      )
      .all(...terms, terms.length, ...(channel ? [this.hash("channel:" + channel)] : []), limit + 1, offset);
    return {
      messages: stripMessages(rows.slice(0, limit).map((row) => message.parse(this.open(row)))),
      next_offset: rows.length > limit ? offset + limit : undefined,
    };
  }

  close() {
    this.db.close();
  }
}
