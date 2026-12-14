import { test, expect } from "bun:test";
import { Cache } from "../src/cache.js";
import { Database } from "bun:sqlite";
import { database } from "../src/storage.js";
import { temp, storage, files, msg } from "./helpers.js";
import { join } from "node:path";
import { writeFileSync, mkdirSync, statSync, readFileSync } from "node:fs";
import { migrate } from "../src/migrate.js";

test("disk cache and WAL never receive unencrypted content, path or index terms", () => {
  const dir = temp(),
    key = storage(dir),
    cache = new Cache(key);
  cache.set("queryMarker", [msg], 60000);
  expect(cache.get("queryMarker")).toEqual([msg]);
  expect(files(dir).includes("queryMarker")).toBeFalse();
  expect(files(dir).includes("hiddenMarker")).toBeFalse();
  expect(files(dir).includes("hiddenmarker")).toBeFalse();
  cache.close();
  const next = new Cache(key);
  expect(next.get("queryMarker")).toEqual([msg]);
  expect(next.search("ZAŻÓŁĆ hiddenmarker", msg.channel_id, 5, 0).messages).toHaveLength(1);
  expect(next.search("hiddenmarker", "9", 5, 0).messages).toHaveLength(0);
  expect(next.search("hiddenmarker missing", undefined, 5, 0).messages).toHaveLength(0);
  next.close();
  expect(files(dir).includes("hiddenMarker")).toBeFalse();
  expect(statSync(next.path).mode & 0o777).toBe(0o600);
});

test("TTL expires responses without removing local history and edits replace terms", () => {
  const c = new Cache(storage(temp()));
  c.set("path", [msg], 0);
  expect(c.get("path")).toBeUndefined();
  expect(c.search("hiddenMarker", undefined, 1, 0).messages).toHaveLength(1);
  c.set("path", [{ ...msg, content: "changed" }], 6000);
  expect(c.search("hiddenMarker", undefined, 1, 0).messages).toHaveLength(0);
  expect(c.messageCount()).toBe(1);
  c.close();
});

test("pins, search hits and messages share one paginated index", () => {
  const c = new Cache(storage(temp()));
  c.set("a", { items: [{ message: msg }] }, 6000);
  c.set("b", { messages: [[msg, { ...msg, id: "12" }]] }, 6000);
  expect(c.messageCount()).toBe(2);
  expect(c.search("hiddenMarker", undefined, 1, 0).next_offset).toBe(1);
  expect(c.search("hiddenMarker", undefined, 1, 1).next_offset).toBeUndefined();
  c.close();
});

test("wrong keys and tampering fail closed", () => {
  const key = storage(temp()),
    c = new Cache(key);
  c.set("p", [msg], 60000);
  c.close();
  expect(() => new Cache({ ...key, encryption: Buffer.alloc(32) })).toThrow("unlock");
  const db = database(c.path, c.encrypted ? key.cipher : undefined);
  db.exec("UPDATE records SET value=randomblob(length(value)) WHERE key!='check'");
  db.close();
  const next = new Cache(key);
  expect(() => next.get("p")).toThrow();
  next.close();
});

test("legacy import verifies files and archived rows, retains originals and is repeatable", () => {
  const root = temp(),
    dir = temp(),
    c = new Cache(storage(dir));
  const folder = join(root, "logs", "responses");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "a.json");
  writeFileSync(file, JSON.stringify([msg]));
  mkdirSync(join(root, "attachments"));
  writeFileSync(join(root, "attachments", "a"), Buffer.from([0, 5, 4, 0]));
  const db = new Database(join(root, "cache.db"));
  db.exec("CREATE TABLE cache(key TEXT,value TEXT,expires_at INTEGER)");
  db.query("INSERT INTO cache VALUES(?,?,?)").run("test", JSON.stringify([msg]), Date.now());
  db.close();
  const result = migrate(root, c);
  expect(result).toEqual({ verifiedRows: 1, verifiedFiles: 2, indexedMessages: 1 });
  expect(migrate(root, c)).toEqual(result);
  expect(readFileSync(file, "utf8")).toBe(JSON.stringify([msg]));
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(files(dir).includes("hiddenMarker")).toBeFalse();
  c.close();
});

test("OS key creation is atomic and lost keys never get replaced", async () => {
  const { accountStorage } = await import("../src/storage.js");
  const original = process.env.DISCORD_STORAGE_KEY;
  delete process.env.DISCORD_STORAGE_KEY;
  let stored: string | null = null;
  let writes = 0;
  const secrets = {
    get: async () => stored,
    set: async ({ value }: { value: string }) => {
      writes++;
      stored = value;
    },
  };
  try {
    const dir = temp();
    const [a, b] = await Promise.all([
      accountStorage("user", "123", dir, false, secrets),
      accountStorage("user", "123", dir, false, secrets),
    ]);
    expect(writes).toBe(1);
    expect(a).toEqual(b);
    new Cache(a).close();
    stored = null;
    await expect(accountStorage("user", "123", dir, true, secrets)).rejects.toThrow("Missing storage key");
    expect(writes).toBe(1);
    const locked = {
      ...secrets,
      get: async () => {
        throw new Error("locked");
      },
    };
    const transient = await accountStorage("user", "456", dir, true, locked);
    expect(transient.path).toBe(":memory:");
    await expect(accountStorage("user", "456", dir, false, locked)).rejects.toThrow("locked");
  } finally {
    if (original !== undefined) process.env.DISCORD_STORAGE_KEY = original;
  }
});
