import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, existsSync } from "node:fs";
import { Cache } from "../src/cache.js";
import { hasCipher, cipherPath } from "../src/storage.js";
import { msg, temp, storage, files } from "./helpers.js";

const rows = [
  { ...msg, id: "10", content: "Zażółć gęślą jaźń. Błękitna łódź płynie", timestamp: "2025-01-03T11:00:00Z" },
  {
    ...msg,
    id: "11",
    content: "Łódź jest błękitna",
    timestamp: "2025-01-02T18:00:00Z",
    author: { id: "22", username: "adam" },
  },
  {
    ...msg,
    id: "12",
    content: "Link https://example.com/feature-408",
    channel_id: "777",
    attachments: [
      { filename: "FV_Łódź_2025.pdf", size: 9, url: "https://cdn.invalid/file?secret=sensitive" },
    ],
  },
  { ...msg, id: "13", content: "Wdrożenie", embeds: [{ title: "Plan wydania" }] },
];

test("Polish phrases, mixed quoted words, any, prefix, substring, literal punctuation", () => {
  const c = new Cache(storage(temp()));
  c.set("p", rows, 30000);
  expect(c.find({ query: "zazolc gesla jazn" }).total_results).toBe(1);
  expect(c.find({ query: "blekitna lodz", mode: "phrase" }).total_results).toBe(1);
  expect(c.find({ query: '"blekitna lodz" ply*' }).total_results).toBe(1);
  expect(c.find({ query: "blek lod", mode: "prefix" }).total_results).toBe(2);
  expect(c.find({ query: "plan adam", mode: "any" }).total_results).toBe(2);
  expect(c.find({ query: "_lodz_20", mode: "contains", has: "file" }).total_results).toBe(1);
  expect(c.find({ query: "ure-40", mode: "contains", has: "link" }).total_results).toBe(1);
  expect(c.find({ query: "sensitive" }).total_results).toBe(0);
  expect(c.find({ query: "plan", has: "embed" }).total_results).toBe(1);
  expect(c.find({ query: 'NEAR((plan OR "a":*)' }).total_results).toBe(0);
  expect(() => c.find({ query: "ab", mode: "contains" })).toThrow();
  expect(() => c.find({ query: "lodz", before: "2025-02-01", after: "2025-02-02" })).toThrow();
  c.verifyIntegrity();
  c.close();
});

test("relevance, filtered counts, original spelling in excerpts, date boundaries and stable page order", () => {
  const c = new Cache(storage(temp()));
  c.set("p", rows, 30000);
  expect(c.find({ query: "lodz", author_id: "22" }).total_results).toBe(1);
  expect(c.find({ query: "lodz", channel_id: "777" }).total_results).toBe(1);
  expect(c.find({ query: "lodz", after: "2025-01-01", before: "2025-01-02" }).total_results).toBe(1);
  expect(c.find({ query: "lodz", compact: true, sort: "newest", limit: 1 })).toMatchObject({
    total_results: 3,
    indexed_messages: 4,
    next_offset: 1,
    messages: [{ id: "10", excerpt: rows[0].content }],
  });
  expect(c.find({ query: "lodz", sort: "newest", limit: 1, offset: 1 }).messages).toMatchObject([
    { id: "11" },
  ]);
  expect(c.find({ query: "lodz", sort: "oldest", limit: 1 }).messages).toMatchObject([{ id: "12" }]);
  c.set(
    "ranking",
    [
      { ...msg, id: "55", content: "needle" },
      { ...msg, id: "56", author: { id: "11", username: "needle" }, content: "text" },
    ],
    30000,
  );
  expect(c.find({ query: "needle", limit: 1 }).messages).toMatchObject([{ id: "55" }]);
  c.close();
});

test("concurrent processes see edits, duplicate hits are replaced, no plaintext on disk", () => {
  const dir = temp(),
    key = storage(dir);
  const a = new Cache(key),
    b = new Cache(key);
  a.set("p", rows, 0);
  expect(b.find({ query: "gesla" }).total_results).toBe(1);
  b.set("edit", [{ ...rows[0], content: "Zmiana treści" }], 0);
  expect(a.find({ query: "gesla" }).total_results).toBe(0);
  expect(a.find({ query: "zmiana" }).total_results).toBe(1);
  expect(a.find({ query: "mian", mode: "contains" }).total_results).toBe(1);
  expect(a.find({ query: "ges", mode: "contains" }).total_results).toBe(0);
  a.verifyIntegrity();
  for (const marker of ["Zażółć", "zazolc", "blekitna", "zmiana", "terms_fts"])
    expect(files(dir).includes(marker)).toBeFalse();
  a.close();
  b.close();
});

test.if(hasCipher)("migrate complete v2 snapshot once, keep source unchanged, never fall back", () => {
  const dir = temp(),
    key = storage(dir);
  const old = new Cache(key, false);
  old.set("original", rows, 60000);
  old.set("legacy:attachment", "sensitiveAttachment", 0);
  old.close();
  const original = readFileSync(key.path);
  const next = new Cache(key);
  expect(next.encrypted).toBeTrue();
  expect(next.get("original")).toEqual(rows);
  next.verify("legacy:attachment", "sensitiveAttachment");
  expect(next.verifyIntegrity()).toEqual({ encrypted: true, messages: 4, records: 3 });
  expect(next.find({ query: "blekitna" }).total_results).toBe(2);
  next.set("additional", [{ ...msg, id: "50" }], 500);
  next.close();
  expect(readFileSync(key.path).equals(original)).toBeTrue();
  expect(readFileSync(next.path).includes("SQLite format 3")).toBeFalse();
  const unkeyed = new Database(next.path, { readonly: true });
  expect(() => unkeyed.query("SELECT name FROM sqlite_master").all()).toThrow();
  unkeyed.close();
  expect(() => new Cache({ ...key, cipher: Buffer.alloc(32) })).toThrow("unlock");
  expect(() => new Cache(key, false)).toThrow("required");
  const reopened = new Cache(key);
  expect(reopened.messageCount()).toBe(5);
  reopened.close();
});

test.if(hasCipher)("failed migration keeps source and can retry", () => {
  const key = storage(temp());
  const legacy = new Cache(key, false);
  legacy.set("p", rows, 6000);
  legacy.close();
  expect(() => new Cache({ ...key, encryption: Buffer.alloc(32) })).toThrow("unlock");
  expect(existsSync(key.path)).toBeTrue();
  expect(existsSync(cipherPath(key.path))).toBeFalse();
  const retry = new Cache(key);
  expect(retry.messageCount()).toBe(4);
  retry.close();
});

test("updates a warm in-memory index after message edits", () => {
  const key = storage(temp());
  const c = new Cache(key, false);
  c.set("p", rows, 30000);
  expect(c.find({ query: "zazolc" }).total_results).toBe(1);
  c.set("p", [{ ...rows[0], content: "Replacement" }], 30000);
  expect(c.find({ query: "zazolc" }).total_results).toBe(0);
  expect(c.find({ query: "replacement" }).total_results).toBe(1);
  c.close();
});
