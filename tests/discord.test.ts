import { afterEach, beforeEach, test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { DiscordClient, configuration } from "../src/discord.js";
import { temp, files, msg } from "./helpers.js";
import { user } from "../src/types.js";
import { z } from "zod";
const initial = process.env.DISCORD_STORAGE_KEY;
beforeEach(() => {
  process.env.DISCORD_STORAGE_KEY = randomBytes(32).toString("hex");
});
afterEach(() => {
  if (initial === undefined) delete process.env.DISCORD_STORAGE_KEY;
  else process.env.DISCORD_STORAGE_KEY = initial;
});
const signal = new AbortController().signal;
const me = { username: "privateName", id: "111" };
const profile = (id: string) => Response.json({ ...me, id });

test("existing personal installations keep working and bot credentials take priority", () => {
  expect(configuration({ DISCORD_TOKEN: "old" })).toMatchObject({ mode: "user", legacy: true });
  expect(configuration({ DISCORD_TOKEN: "old", DISCORD_BOT_TOKEN: "new" })).toMatchObject({
    mode: "bot",
    token: "new",
    legacy: false,
  });
  expect(() => configuration({ DISCORD_AUTH_MODE: "bot", DISCORD_TOKEN: "old" })).toThrow(
    "DISCORD_BOT_TOKEN",
  );
  expect(configuration({ DISCORD_AUTH_MODE: "user", DISCORD_TOKEN: "old" }).mode).toBe("user");
  expect(() => configuration({ DISCORD_AUTH_MODE: "wrong" })).toThrow();
});

test("rotated tokens share verified history, other accounts and invalid tokens cannot read it", async () => {
  const dir = temp();
  for (const [token, id, n] of [
    ["one", "111", 0],
    ["another", "222", 0],
    ["rotated", "111", 1],
  ] as const) {
    const c = new DiscordClient("user", token, async () => profile(id), dir, 0);
    const cache = await c.archive(signal);
    expect(cache.messageCount()).toBe(n);
    if (token === "one") cache.set("/messages", [msg], 50000);
    c.close();
  }
  const rejected = new DiscordClient("user", "bad", async () => new Response(null, { status: 401 }), dir, 0);
  await expect(rejected.archive(signal)).rejects.toThrow("401");
  rejected.close();
  expect(files(dir).includes("privateName")).toBeFalse();
});

test("same numeric ID has a separate bot archive", async () => {
  const dir = temp();
  const c = new DiscordClient("user", "test", async () => profile("111"), dir, 0);
  (await c.archive(signal)).set("/messages", [msg], 50000);
  c.close();
  const b = new DiscordClient(
    "bot",
    "test",
    async (_, opts) => {
      expect(new Headers(opts.headers).get("authorization")).toBe("Bot test");
      return Response.json({ ...me, bot: true });
    },
    dir,
    0,
  );
  expect((await b.archive(signal)).messageCount()).toBe(0);
  b.close();
});

test("one request for concurrent identical reads and subsequent cache hits", async () => {
  let calls = 0;
  const c = new DiscordClient(
    "user",
    "test",
    async () => {
      calls++;
      return profile("111");
    },
    temp(),
    0,
  );
  await Promise.all([1, 2, 3].map(() => c.get("/users/111", user, signal)));
  await c.get("/users/111", user, signal);
  expect(calls).toBe(2);
  c.close();
});

test("429 respects retry-after even without JSON and succeeds", async () => {
  let calls = 0;
  const c = new DiscordClient(
    "user",
    "test",
    async () =>
      ++calls === 1
        ? new Response("slow", { status: 429, headers: { "retry-after": "0.05" } })
        : profile("111"),
    temp(),
    0,
  );
  const start = Date.now();
  await c.archive(signal);
  expect(Date.now() - start).toBeGreaterThanOrEqual(45);
  expect(calls).toBe(2);
  c.close();
});

test("three rate-limited attempts produce a sanitized error", async () => {
  let calls = 0;
  const c = new DiscordClient(
    "user",
    "test",
    async () => {
      calls++;
      return Response.json({ message: "private", retry_after: 0.001 }, { status: 429 });
    },
    temp(),
    0,
  );
  await expect(c.archive(signal)).rejects.toThrow(/^Discord HTTP 429$/);
  expect(calls).toBe(3);
  c.close();
});

test("unexpected HTTP body and malformed JSON never become cache hits", async () => {
  const responses = [
    profile("111"),
    new Response("private"),
    Response.json({ private: true }),
    profile("111"),
  ];
  const c = new DiscordClient("user", "test", async () => responses.shift()!, temp(), 0);
  for (let i = 0; i < 2; i++)
    await expect(c.get("/users/111", user, signal)).rejects.toThrow("Invalid Discord");
  expect(await c.get("/users/111", user, signal)).toEqual(me);
  c.close();
});

test("queued cancellation stops fetch", async () => {
  let calls = 0;
  const c = new DiscordClient(
    "user",
    "test",
    async () => {
      calls++;
      return profile("111");
    },
    temp(),
    80,
  );
  await c.archive(signal);
  const ctrl = new AbortController();
  const pending = c.get("/users/111", user, ctrl.signal);
  await Bun.sleep(5);
  ctrl.abort();
  await expect(pending).rejects.toThrow();
  await Bun.sleep(90);
  expect(calls).toBe(1);
  c.close();
});

test("single caller cancellation leaves the second caller active", async () => {
  const c = new DiscordClient(
    "user",
    "test",
    async () => {
      await Bun.sleep(20);
      return profile("111");
    },
    temp(),
    0,
  );
  const ctrl = new AbortController();
  const a = c.get("/a", z.object({ id: z.string() }), ctrl.signal);
  const b = c.get("/a", z.object({ id: z.string() }), signal);
  ctrl.abort();
  await expect(a).rejects.toThrow();
  expect(await b).toEqual({ id: "111" });
  c.close();
});
