import type { Database } from "bun:sqlite";
import { z } from "zod";
import { id, message } from "./types.js";
import { stripMessages } from "./strip.js";

type Message = z.output<typeof message>;

function fold(text: string) {
  return text.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "").replaceAll("ł", "l");
}

function tokens(text: string) {
  return fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

export const localQuery = z
  .strictObject({
    query: z.string().trim().min(1).max(512),
    mode: z
      .enum(["all", "any", "phrase", "prefix", "contains"])
      .optional()
      .describe(
        "Default all words. Prefix matches word starts. Contains matches literal substrings of at least 3 characters including punctuation.",
      ),
    sort: z.enum(["relevance", "newest", "oldest"]).optional(),
    channel_id: id.optional(),
    author_id: id.optional(),
    after: z.iso.date().optional().describe("First day, inclusive in UTC"),
    before: z.iso.date().optional().describe("End date, exclusive in UTC"),
    has: z.enum(["link", "file", "embed"]).optional(),
    compact: z
      .boolean()
      .optional()
      .describe("Short excerpts with message, channel, author and timestamp instead of full messages"),
    offset: z.int().nonnegative().optional(),
    limit: z.int().min(1).max(25).optional(),
  })
  .refine(
    (a) =>
      a.mode === "contains"
        ? Array.from(fold(a.query)).length >= 3
        : tokens(a.query).length > 0 && tokens(a.query).length <= 32,
    "Use 1–32 words or a substring of at least three characters",
  )
  .refine((a) => !a.after || !a.before || a.after < a.before, "Expected after earlier than before");

export type LocalQuery = z.output<typeof localQuery>;
const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';

function expression(q: LocalQuery) {
  const text = fold(q.query);
  if (q.mode === "contains" || q.mode === "phrase") return quote(text);
  const parts: string[] = [];
  for (const [item] of text.matchAll(/"[^"]+"|[\p{L}\p{N}]+\*?/gu)) {
    if (item.startsWith('"')) {
      if (tokens(item).length) parts.push(quote(item.slice(1, -1)));
    } else {
      parts.push(quote(item.replace(/\*$/, "")) + (q.mode === "prefix" || item.endsWith("*") ? "*" : ""));
    }
  }
  return parts.join(q.mode === "any" ? " OR " : " AND ");
}

function fields(msg: Message) {
  const [view] = stripMessages([msg]) as Record<string, unknown>[];
  const more: string[] = [];
  function append(value: unknown) {
    if (typeof value === "string") more.push(value);
    else if (value && typeof value === "object")
      for (const [key, child] of Object.entries(value)) {
        if (!["timestamp", "edited_timestamp", "id", "channel_id", "content_type"].includes(key))
          append(child);
      }
  }
  const { content, author, attachments, component_text, ...rest } = view;
  append(rest);
  const files = msg.attachments?.map((a) => a.filename).join("\n") ?? "";
  const urls = msg.attachments?.map((a) => a.url.split("?")[0]) ?? [];
  const body = [content, component_text].filter(Boolean).join("\n");
  const names = [msg.author?.username, msg.author?.global_name].filter(Boolean).join(" ");
  const extras = more.concat(urls).join("\n");
  return { body, names, files, extras };
}

export function preview(msg: Message, q: LocalQuery) {
  const { body, names, files, extras } = fields(msg);
  const text = [body, files, extras].filter(Boolean).join("\n") || names;
  const normalized = fold(text);
  const needles = q.mode === "contains" ? [fold(q.query)] : tokens(q.query);
  const positions = needles.map((t) => normalized.indexOf(t)).filter((p) => p >= 0);
  const start = Math.max(0, Math.min(...positions, text.length) - 90);
  return {
    id: msg.id,
    channel_id: msg.channel_id,
    author: msg.author,
    timestamp: msg.timestamp,
    excerpt: (start ? "…" : "") + text.slice(start, start + 280) + (text.length > start + 280 ? "…" : ""),
  };
}

export class SearchIndex {
  constructor(
    private db: Database,
    persistent: boolean,
  ) {
    const schema = persistent ? "main" : "temp";
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${schema}.documents(
        rowid INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, channel TEXT NOT NULL, author TEXT,
        sent INTEGER NOT NULL, file INTEGER NOT NULL, link INTEGER NOT NULL, embed INTEGER NOT NULL,
        body TEXT, names TEXT, files TEXT, extras TEXT
      );
      CREATE INDEX IF NOT EXISTS ${schema}.by_channel ON documents(channel,sent);
      CREATE INDEX IF NOT EXISTS ${schema}.by_author ON documents(author,sent);
      CREATE VIRTUAL TABLE IF NOT EXISTS ${schema}.terms_fts USING fts5(
        body,names,files,extras,content=documents,tokenize='unicode61 remove_diacritics 2',prefix='2 3 4'
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS ${schema}.fragments_fts USING fts5(
        body,names,files,extras,content=documents,tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS ${schema}.doc_added AFTER INSERT ON documents BEGIN
        INSERT INTO terms_fts(rowid,body,names,files,extras) VALUES(new.rowid,new.body,new.names,new.files,new.extras);
        INSERT INTO fragments_fts(rowid,body,names,files,extras) VALUES(new.rowid,new.body,new.names,new.files,new.extras);
      END;
      CREATE TRIGGER IF NOT EXISTS ${schema}.doc_removed AFTER DELETE ON documents BEGIN
        INSERT INTO terms_fts(terms_fts,rowid,body,names,files,extras) VALUES('delete',old.rowid,old.body,old.names,old.files,old.extras);
        INSERT INTO fragments_fts(fragments_fts,rowid,body,names,files,extras) VALUES('delete',old.rowid,old.body,old.names,old.files,old.extras);
      END;
    `);
  }

  put(key: string, msg: Message) {
    const { body, names, files, extras } = fields(msg);
    this.db.query("DELETE FROM documents WHERE key=?").run(key);
    this.db
      .query(
        `INSERT INTO documents(key,channel,author,sent,file,link,embed,body,names,files,extras)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        key,
        msg.channel_id,
        msg.author?.id ?? null,
        Date.parse(msg.timestamp),
        Number(!!msg.attachments?.length),
        Number(/https?:\/\//i.test(body) || msg.embeds?.some((e) => e.url) === true),
        Number(!!msg.embeds?.length),
        fold(body),
        fold(names),
        fold(files),
        fold(extras),
      );
  }

  check() {
    for (const table of ["terms_fts", "fragments_fts"]) {
      this.db.exec(`INSERT INTO ${table}(${table},rank) VALUES('integrity-check',1)`);
    }
  }

  find(q: LocalQuery) {
    const table = q.mode === "contains" ? "fragments_fts" : "terms_fts";
    const conditions = [table + " MATCH ?"];
    const values: (string | number)[] = [expression(q)];
    for (const [column, value] of [
      ["d.channel=?", q.channel_id],
      ["d.author=?", q.author_id],
      ["d.sent>=?", q.after && Date.parse(q.after)],
      ["d.sent<?", q.before && Date.parse(q.before)],
    ] as const) {
      if (value !== undefined) {
        conditions.push(column);
        values.push(value);
      }
    }
    if (q.has) conditions.push("d." + q.has + "=1");
    const order =
      q.sort === "oldest" ? "d.sent ASC" : q.sort === "newest" ? "d.sent DESC" : "rank ASC,d.sent DESC";
    const filter = `FROM ${table} JOIN documents d ON d.rowid=${table}.rowid WHERE ${conditions.join(" AND ")}`;
    const countFilter = conditions.length === 1 ? "FROM " + table + " WHERE " + conditions[0] : filter;
    const total = this.db
      .query<{ n: number }, (string | number)[]>("SELECT count(*) n " + countFilter)
      .get(...values)!.n;
    const rows = this.db
      .query<{ key: string; value: Uint8Array }, (string | number)[]>(
        `
      SELECT m.key,m.value FROM (
        SELECT d.key ${filter} AND rank MATCH 'bm25(8.0,2.0,5.0,1.0)'
        ORDER BY ${order},d.rowid DESC LIMIT ? OFFSET ?
      ) hits JOIN messages m ON m.key=hits.key
    `,
      )
      .all(...values, q.limit ?? 25, q.offset ?? 0);
    return { total, rows };
  }
}
