import { test, expect, spyOn } from "bun:test";
import { Cache } from "../src/cache.js";
import { accountStorage, database } from "../src/storage.js";
import { temp, files, msg } from "./helpers.js";
import { statSync } from "node:fs";

const token = "synthetic-token-marker";
const storage = (dir = temp()) => accountStorage("user", "123", token, dir);

test("only encrypted responses and keyed lookups reach SQLite and its WAL", () => {
  const dir = temp(),
    key = storage(dir),
    cache = new Cache(key);
  cache.set("queryMarker", [msg], 60000);
  expect(cache.get("queryMarker")).toEqual([msg]);
  const checkFiles = () => {
    const bytes = files(dir);
    for (const text of ["queryMarker", "hiddenMarker", token, key.encryption, key.index])
      expect(bytes.includes(text)).toBeFalse();
  };
  checkFiles();
  cache.close();
  checkFiles();
  expect(statSync(key.path).mode & 0o777).toBe(0o600);
  const next = new Cache(storage(dir));
  expect(next.get("queryMarker")).toEqual([msg]);
  expect(next.get("different")).toBeUndefined();
  next.close();
  const db = database(key.path);
  expect(db.query("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([
    { name: "responses" },
  ]);
  expect(db.query("SELECT count(*) n FROM responses").get()).toEqual({ n: 1 });
  db.close();
});

test("expired responses miss immediately and are purged on writes and startup", () => {
  const key = storage(),
    c = new Cache(key);
  const now = Date.now();
  const clock = spyOn(Date, "now");
  try {
    clock.mockReturnValue(now);
    c.set("a", [msg], 1000);
    c.set("b", { messages: [[msg]] }, 2000);
    clock.mockReturnValue(now + 1000);
    expect(c.get("a")).toBeUndefined();
    expect(c.get("b")).toEqual({ messages: [[msg]] });
    c.set("c", { items: [{ message: msg }] }, 5000);
    const db = database(key.path);
    expect(db.query("SELECT count(*) n FROM responses").get()).toEqual({ n: 2 });
    clock.mockReturnValue(now + 2000);
    const next = new Cache(key);
    expect(db.query("SELECT count(*) n FROM responses").get()).toEqual({ n: 1 });
    expect(next.get("c")).toEqual({ items: [{ message: msg }] });
    next.set("c", [msg], 0);
    expect(c.get("c")).toBeUndefined();
    expect(db.query("SELECT count(*) n FROM responses").get()).toEqual({ n: 0 });
    db.close();
    next.close();
  } finally {
    clock.mockRestore();
    c.close();
  }
});

test("neither edits to expiry nor damaged ciphertext can turn into a cache hit", () => {
  const key = storage(),
    c = new Cache(key),
    db = database(key.path);
  for (const sql of [
    "UPDATE responses SET expires=expires+60000",
    "UPDATE responses SET value=randomblob(length(value))",
    "UPDATE responses SET value=x'00'",
  ]) {
    c.set("p", [msg], 60000);
    db.exec(sql);
    expect(c.get("p")).toBeUndefined();
  }
  c.set("p", [msg], 60000);
  expect(c.get("p")).toEqual([msg]);
  db.close();
  c.close();
});

test("token rotation changes both keys while concurrent sessions remain isolated", () => {
  const dir = temp(),
    first = storage(dir),
    second = accountStorage("user", "123", "another", dir);
  expect(first.path).toBe(second.path);
  expect(first.encryption).not.toEqual(first.index);
  expect(second.encryption).not.toEqual(first.encryption);
  expect(second.index).not.toEqual(first.index);
  const a = new Cache(first),
    b = new Cache(second);
  a.set("p", "one", 60000);
  expect(b.get("p")).toBeUndefined();
  b.set("p", "two", 60000);
  expect(a.get("p")).toBe("one");
  expect(b.get("p")).toBe("two");
  a.close();
  b.close();
});
