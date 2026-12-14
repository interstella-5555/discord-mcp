import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DiscordClient } from "../src/discord.js";
import { createServer } from "../src/tools.js";
import { temp, msg } from "./helpers.js";

const original = process.env.DISCORD_STORAGE_KEY;
let api: DiscordClient, client: Client, requests: URL[];
const thread = {
  id: "55",
  type: 11,
  parent_id: "22",
  thread_metadata: { archived: true, archive_timestamp: msg.timestamp },
};
const content = {
  ...msg,
  content: "",
  components: [{ type: 17, components: [{ type: 10, content: "nestedSecret" }] }],
  message_snapshots: [{ message: { type: 0, content: "forwardedText", timestamp: msg.timestamp } }],
  embeds: [{ fields: [{ name: "a", value: "embedded" }] }],
};
beforeEach(async () => {
  process.env.DISCORD_STORAGE_KEY = "11".repeat(32);
  requests = [];
  api = new DiscordClient(
    "user",
    "test",
    async (url, options) => {
      expect(options.method).toBe("GET");
      const u = new URL(url);
      requests.push(u);
      const path = u.pathname.slice(8);
      if (path === "/users/@me") return Response.json(msg.author);
      if (path === "/users/@me/guilds")
        return Response.json([
          { id: "1", name: "server", approximate_member_count: 0, approximate_presence_count: 0 },
        ]);
      if (path === "/users/@me/channels")
        return Response.json([{ id: "1", type: 1, recipients: [msg.author], hidden: "private" }]);
      if (path.endsWith("/channels"))
        return Response.json([
          { id: "1", type: 4 },
          { id: "2", type: 0, parent_id: "1", permission_overwrites: ["private"] },
        ]);
      if (path.endsWith("/messages")) return Response.json([content]);
      if (path.endsWith("/messages/search")) {
        if (path.startsWith("/guilds/403/")) return Response.json({ code: 50001 }, { status: 403 });
        if (requests.filter((r) => r.pathname === u.pathname).length === 1)
          return Response.json({ retry_after: 0 }, { status: 202 });
        return Response.json({
          messages: [[msg]],
          threads: [{ id: msg.channel_id }],
          total_results: 3,
          doing_deep_historical_index: true,
        });
      }
      if (path.endsWith("/messages/pins"))
        return Response.json({ items: [{ message: msg, pinned_at: msg.timestamp }], has_more: true });
      if (path.includes("/threads/")) return Response.json({ threads: [thread], has_more: true });
      if (path.endsWith("/members/11")) return Response.json({ user: msg.author, roles: [], nick: "nick" });
      if (path.endsWith("/members/12")) return Response.json({ message: "private" }, { status: 403 });
      if (path.endsWith("/members/13")) return Response.json({ code: 10007 }, { status: 404 });
      if (path.startsWith("/users/")) return Response.json(msg.author);
      if (path.endsWith("/thread-members"))
        return Response.json([{ user_id: "11", join_timestamp: msg.timestamp }]);
      if (path.includes("/reactions/")) return Response.json([{ ...msg.author, email: "private" }]);
      throw new Error("Unmatched path");
    },
    temp(),
    0,
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer(api);
  client = new Client({ name: "test", version: "1" });
  await server.connect(a);
  await client.connect(b);
});
afterEach(async () => {
  await client.close();
  api.close();
  if (original === undefined) delete process.env.DISCORD_STORAGE_KEY;
  else process.env.DISCORD_STORAGE_KEY = original;
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(JSON.stringify(result.content));
  expect(result.structuredContent).toEqual(JSON.parse((result.content as { text: string }[])[0].text));
  return result.structuredContent as Record<string, unknown>;
}

test("all tools advertise read-only typed results", async () => {
  const { tools } = await client.listTools();
  expect(tools).toHaveLength(11);
  expect(tools.filter((t) => t.name.startsWith("search")).map((t) => t.name)).toEqual(["search_messages"]);
  for (const tool of tools) {
    expect(tool.annotations?.readOnlyHint).toBeTrue();
    expect(tool.outputSchema?.type).toBe("object");
  }
  expect(await call("get_me")).toEqual(msg.author);
  expect(await call("list_guilds", { with_counts: true })).toMatchObject({
    guilds: [{ approximate_presence_count: 0, approximate_member_count: 0 }],
  });
  expect(await call("list_channels", { guild_id: "1" })).toMatchObject({
    categories: [{ category: { id: "1" }, channels: [{ id: "2" }] }],
  });
  expect(JSON.stringify(await call("list_dms"))).not.toContain("private");
});

test("empty Discord content still returns components, embeds and snapshots, searchable locally", async () => {
  const result = await call("read_messages", { channel_id: "2345" });
  const text = JSON.stringify(result);
  for (const word of ["nestedSecret", "embedded", "forwardedText"]) expect(text).toContain(word);
  const count = requests.length;
  const local = await call("search_messages", { source: "local", query: "nestedSecret forwardedText" });
  expect(local).toMatchObject({ source: "local", scope: "local_archive" });
  expect(local.messages).toHaveLength(1);
  expect(local.indexed_messages).toBe(1);
  const excerpt = await call("search_messages", {
    source: "local",
    query: "stedsec",
    mode: "contains",
    author_id: "11",
    compact: true,
  });
  expect(excerpt.total_results).toBe(1);
  const absent = await call("search_messages", { source: "local", query: "absent" });
  expect(absent.total_results).toBe(0);
  expect(requests.length).toBe(count);
});

test("validates inputs before HTTP", async () => {
  for (const [name, args] of [
    ["list_channels", {}],
    ["get_user_info", { user_id: "../invalid" }],
    ["read_messages", { channel_id: "1", before: "2", after: "3" }],
    ["read_messages", { channel_id: "1", limit: 2.5 }],
    ["search_messages", { guild_id: "1", before: "2025-02-30" }],
    ["search_messages", { guild_id: "1", in_thread: 42 }],
    ["search_messages", { query: "missing guild" }],
    ["search_messages", { source: "other", guild_id: "1" }],
    ["search_messages", { guild_id: "1", mode: "prefix", query: "private" }],
    ["search_messages", { guild_id: "1", offset: 9976 }],
    ["search_messages", { source: "local" }],
    ["search_messages", { source: "local", guild_id: "1", query: "private" }],
    ["search_messages", { source: "local", in_thread: true, query: "private" }],
    ["search_messages", { source: "local", query: "private", has: "video" }],
    ["search_messages", { source: "local", query: "private", before: "12345" }],
    ["search_messages", { source: "local", query: "ab", mode: "contains" }],
    ["list_threads", { channel_id: "1" }],
    ["list_reactions", { channel_id: "1", message_id: "1", emoji: "bad/path" }],
  ] as const) {
    await expect(call(name, args)).rejects.toThrow();
  }
  expect(requests).toHaveLength(0);
});

test("202 retries, UTC snowflakes, search pagination and index state", async () => {
  const args = { guild_id: "1", before: "2026-03-01", after: "2026-02-01", query: "example", limit: 1 };
  const page = await call("search_messages", args);
  expect(page.source).toBe("discord");
  expect(page.next_offset).toBe(1);
  expect(requests.at(-1)?.searchParams.has("source")).toBeFalse();
  expect(await call("search_messages", { ...args, source: "discord" })).toEqual(page);
  expect(page.doing_deep_historical_index).toBeTrue();
  expect(requests).toHaveLength(3);
  const toId = (d: string) => BigInt(Date.parse(d) - 1420070400000) * 4194304n;
  expect(requests.at(-1)?.searchParams.get("max_id")).toBe(String(toId(args.before)));
  expect(requests.at(-1)?.searchParams.get("min_id")).toBe(String(toId(args.after) - 1n));
  await call("search_messages", args);
  expect(requests).toHaveLength(3);
  await call("search_messages", { ...args, offset: page.next_offset });
  expect(requests.at(-1)?.searchParams.get("offset")).toBe("1");
  expect((await call("search_messages", { ...args, in_thread: true })).messages).toHaveLength(1);
  expect(requests.at(-1)?.searchParams.has("channel_type")).toBeFalse();
});

test("pins, archive, active threads, members, emoji and second pages", async () => {
  for (const [name, args] of [
    ["list_pinned_messages", { channel_id: "22" }],
    ["list_threads", { channel_id: "22", archived: true }],
  ] as const) {
    const page = await call(name, args);
    expect(page.next_before).toBe(msg.timestamp);
    await call(name, { ...args, before: page.next_before });
    expect(requests.at(-1)?.searchParams.get("before")).toBe(msg.timestamp);
  }
  expect((await call("list_threads", { channel_id: "22", guild_id: "1" })).threads).toHaveLength(1);
  for (const [name, args] of [
    ["get_thread_participants", { channel_id: "55", limit: 1 }],
    ["list_reactions", { channel_id: "22", message_id: "3", emoji: "👍", limit: 1 }],
  ] as const) {
    const page = await call(name, args);
    expect(page.next_after).toBe("11");
    expect(JSON.stringify(page)).not.toContain("private");
    await call(name, { ...args, after: page.next_after });
    expect(requests.at(-1)?.searchParams.get("after")).toBe("11");
  }
  expect(requests.at(-1)?.pathname).toContain(encodeURIComponent("👍"));
});

test("member details are optional, only unknown membership falls back", async () => {
  expect(await call("get_user_info", { user_id: "11" })).toEqual(msg.author);
  expect(await call("get_user_info", { user_id: "11", guild_id: "1" })).toMatchObject({
    member: { nick: "nick" },
  });
  await expect(call("get_user_info", { user_id: "12", guild_id: "1" })).rejects.toThrow("HTTP 403");
  expect(requests.at(-1)?.pathname).toEndWith("/members/12");
  expect(await call("get_user_info", { user_id: "13", guild_id: "1" })).toEqual(msg.author);
});

test("local searches only check identity and never substitute archive hits for a Discord error", async () => {
  const args = { query: "privateSearch" };
  const result = await call("search_messages", { ...args, source: "local" });
  expect(result.total_results).toBe(0);
  expect(requests.map((r) => r.pathname + r.search)).toEqual(["/api/v10/users/@me"]);
  await call("read_messages", { channel_id: "2345" });
  await expect(call("search_messages", { query: "nestedSecret", guild_id: "403" })).rejects.toThrow(
    "HTTP 403",
  );
  expect(requests.at(-1)?.pathname).toBe("/api/v10/guilds/403/messages/search");
  const cached = await call("search_messages", { query: "nestedSecret", source: "local" });
  expect(cached.total_results).toBe(1);
  expect(requests).toHaveLength(3);
});

test("Discord responses expire after one minute and stay searchable locally", async () => {
  const args = { guild_id: "1", query: "hiddenMarker" };
  const initial = await call("search_messages", args);
  const start = Date.now();
  const clock = spyOn(Date, "now");
  try {
    clock.mockReturnValue(start + 55000);
    expect(await call("search_messages", { ...args, source: "discord" })).toEqual(initial);
    expect(requests).toHaveLength(3);
    clock.mockReturnValue(start + 61000);
    const local = await call("search_messages", { source: "local", query: args.query });
    expect(local.total_results).toBe(1);
    expect(requests).toHaveLength(3);
    expect(await call("search_messages", args)).toEqual(initial);
    expect(requests).toHaveLength(4);
  } finally {
    clock.mockRestore();
  }
});
