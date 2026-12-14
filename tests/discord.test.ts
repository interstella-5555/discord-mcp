import { test, expect } from "bun:test";
import { DiscordClient, configuration } from "../src/discord.js";
import { temp, files, msg } from "./helpers.js";
import { user } from "../src/types.js";
import { z } from "zod";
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

test("cache reuse requires a verified matching account and the same token", async () => {
  const dir = temp();
  for (const [token, id, n] of [
    ["one", "111", 2],
    ["one", "111", 1],
    ["one", "222", 2],
    ["rotated", "111", 2],
    ["rotated", "111", 1],
  ] as const) {
    let calls = 0;
    const c = new DiscordClient(
      "user",
      token,
      async (url) => {
        calls++;
        return url.endsWith("/users/@me") ? profile(id) : Response.json([msg]);
      },
      dir,
      0,
    );
    expect(await c.get("/messages", z.array(z.unknown()), signal)).toEqual([msg]);
    expect(calls).toBe(n);
    c.close();
  }
  const rejected = new DiscordClient("user", "one", async () => new Response(null, { status: 401 }), dir, 0);
  await expect(rejected.get("/messages", z.array(z.unknown()), signal)).rejects.toThrow("401");
  rejected.close();
  expect(files(dir).includes("privateName")).toBeFalse();
});

test("same numeric ID has a separate bot cache", async () => {
  const dir = temp();
  for (const mode of ["user", "bot"] as const) {
    const c = new DiscordClient(
      mode,
      "test",
      async (url, opts) => {
        expect(new Headers(opts.headers).get("authorization")).toBe(mode === "bot" ? "Bot test" : "test");
        return Response.json(url.endsWith("/users/@me") ? { ...me, bot: mode === "bot" } : { mode });
      },
      dir,
      0,
    );
    expect(await c.get("/test", z.object({ mode: z.string() }), signal)).toEqual({ mode });
    c.close();
  }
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
  await c.get("/users/@me", user, signal);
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
  await expect(c.get("/users/@me", user, signal)).rejects.toThrow(/^Discord HTTP 429$/);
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
  await c.get("/users/@me", user, signal);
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
