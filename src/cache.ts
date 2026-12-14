import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { SearchIndex, localQuery, preview, type LocalQuery } from "./search.js";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { database, hasCipher, cipherPath, type accountStorage } from "./storage.js";
import { stripMessages } from "./strip.js";
import { message } from "./types.js";

type Storage = Awaited<ReturnType<typeof accountStorage>>;
type Row = { key: string; value: Uint8Array };

function words(text: string) {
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
  private db: Database;
  private searchIndex?: SearchIndex;
  private generation = -1;
  readonly encrypted: boolean;
  readonly path: string;

  constructor(
    private storage: Storage,
    useCipher = hasCipher,
  ) {
    const target = cipherPath(storage.path);
    this.encrypted = useCipher && storage.path !== ":memory:";
    if (!this.encrypted && (existsSync(target) || process.env.DISCORD_SQLCIPHER === "required"))
      throw new Error("SQLCipher required");
    if (this.encrypted && !existsSync(target) && existsSync(storage.path)) {
      const source = new Database(storage.path, { readonly: true });
      try {
        const check = source.query<Row, []>("SELECT key,value FROM records WHERE key='check'").get();
        if (!check || this.open(check) !== true) throw new Error("Missing archive key check");
      } catch {
        throw new Error("Cannot unlock archive");
      } finally {
        source.close();
      }
    }
    this.path = this.encrypted ? target : storage.path;
    this.db = database(this.path, this.encrypted ? storage.cipher : undefined);
    try {
      this.db
        .transaction(() => {
          this.db.exec(`
          CREATE TABLE IF NOT EXISTS records(key TEXT PRIMARY KEY, value BLOB NOT NULL, expires INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS messages(key TEXT PRIMARY KEY, value BLOB NOT NULL, channel TEXT NOT NULL, updated INTEGER NOT NULL);
        `);
          if (!this.encrypted)
            this.db.exec(`
          CREATE TABLE IF NOT EXISTS terms(term TEXT, message TEXT, PRIMARY KEY(term, message)) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS reverse_terms ON terms(message);
        `);
          const check = this.db.query<Row, []>("SELECT key,value FROM records WHERE key='check'").get();
          if (check) this.open(check);
          else if (this.encrypted && existsSync(storage.path)) this.importArchive();
          else this.db.query("INSERT INTO records VALUES('check',?,0)").run(this.seal("check", true));
          if (this.encrypted) {
            this.searchIndex = new SearchIndex(this.db, true);
            if (!check) {
              this.reindex(this.searchIndex);
              this.searchIndex.check();
            }
          }
        })
        .immediate();
    } catch (e) {
      this.close();
      throw new Error("Cannot unlock archive", { cause: e });
    }
  }

  private importArchive() {
    const source = new Database(this.storage.path, { readonly: true });
    try {
      source.transaction(() => {
        const check = source.query<Row, []>("SELECT key,value FROM records WHERE key='check'").get();
        if (!check || this.open(check) !== true) throw new Error("Missing archive key check");
        const insert = this.db.query("INSERT INTO records VALUES(?,?,?)");
        for (const row of source
          .query<Row & { expires: number }, []>("SELECT key,value,expires FROM records")
          .iterate()) {
          this.open(row);
          insert.run(row.key, row.value, row.expires);
        }
        const add = this.db.query("INSERT INTO messages VALUES(?,?,?,?)");
        for (const row of source
          .query<Row & { channel: string; updated: number }, []>(
            "SELECT key,value,channel,updated FROM messages",
          )
          .iterate()) {
          add.run(row.key, row.value, row.channel, row.updated);
        }
        for (const table of ["messages", "records"]) {
          const sql = "SELECT count(*) n FROM " + table;
          if (
            source.query<{ n: number }, []>(sql).get()!.n !== this.db.query<{ n: number }, []>(sql).get()!.n
          )
            throw new Error("Incomplete import");
        }
      })();
    } finally {
      source.close();
    }
  }

  private reindex(index: SearchIndex) {
    for (const row of this.db.query<Row, []>("SELECT key,value FROM messages").iterate()) {
      index.put(row.key, message.parse(this.open(row)));
    }
  }

  private index() {
    if (this.encrypted) return this.searchIndex!;
    const version = this.db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
    if (!this.searchIndex || this.generation !== version) {
      this.searchIndex ??= new SearchIndex(this.db, false);
      this.db.exec("DELETE FROM temp.documents");
      this.reindex(this.searchIndex);
      this.generation = version;
    }
    return this.searchIndex;
  }

  verifyIntegrity() {
    if (this.encrypted && this.db.query("PRAGMA cipher_integrity_check").all().length)
      throw new Error("Invalid page authentication");
    if (
      this.db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check !== "ok"
    )
      throw new Error("Invalid database");
    this.index().check();
    return {
      encrypted: this.encrypted,
      records: this.db.query<{ n: number }, []>("SELECT count(*) n FROM records").get()!.n,
      messages: this.messageCount(),
    };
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

      const text: string[] = [];
      function collect(value: unknown) {
        if (typeof value === "string") text.push(value);
        else if (value && typeof value === "object") {
          for (const [field, child] of Object.entries(value)) {
            if (!["url", "timestamp", "edited_timestamp", "id", "channel_id"].includes(field)) collect(child);
          }
        }
      }
      if (!this.encrypted) collect(stripMessages([msg]));
      return [
        {
          id,
          msg,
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
          if (this.encrypted) {
            this.searchIndex!.put(row.id, row.msg);
            continue;
          }
          if (
            this.searchIndex &&
            this.generation ===
              this.db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version
          ) {
            this.searchIndex.put(row.id, row.msg);
          }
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
    return this.find({ query, channel_id: channel, limit, offset });
  }

  find(input: LocalQuery) {
    const q = localQuery.parse(input);
    return this.db.transaction(() => {
      const { total, rows } = this.index().find(q);
      const data = rows.map((row) => message.parse(this.open(row)));
      const next = (q.offset ?? 0) + data.length;
      return {
        messages: q.compact ? data.map((msg) => preview(msg, q)) : stripMessages(data),
        scope: "local_archive" as const,
        total_results: total,
        indexed_messages: this.messageCount(),
        next_offset: next < total ? next : undefined,
      };
    })();
  }

  close() {
    this.db.close();
  }
}
