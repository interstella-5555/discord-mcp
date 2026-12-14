import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { temp, files } from "./helpers.js";

test("stdio initializes in bot mode, omits personal DMs, and keeps content off stderr", async () => {
  const home = temp();
  const preload = join(home, "fixture.js");
  writeFileSync(
    preload,
    `
    globalThis.fetch=async (url,options)=>{
      if(options.headers.Authorization!=="Bot example" || !url.endsWith("/users/@me")) throw Error("bad request");
      return Response.json({id:"101",username:"sensitiveName",bot:true,email:"sensitiveMail"});
    };
  `,
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--no-env-file", "--preload", preload, process.env.TEST_BUILD ? "build/index.js" : "src/index.ts"],
    env: { HOME: home, DISCORD_BOT_TOKEN: "example" },
    stderr: "pipe",
  });
  const client = new Client({ name: "stdio-test", version: "1" });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr += chunk;
  });
  try {
    await client.connect(transport);
    const list = await client.listTools();
    expect(list.tools).toHaveLength(10);
    expect(list.tools.some((t) => t.name === "list_dms")).toBeFalse();
    const result = await client.callTool({ name: "get_me", arguments: {} });
    expect(result.structuredContent).toEqual({ id: "101", username: "sensitiveName", bot: true });
    const local = await client.callTool({
      name: "search_messages",
      arguments: { source: "local", guild_id: "1", query: "absent" },
    });
    expect(local.isError).toBeTrue();
    const bytes = files(join(home, ".discord-mcp", "v2"));
    expect(bytes.includes("sensitive")).toBeFalse();
    expect(bytes.includes("example")).toBeFalse();
  } finally {
    await client.close();
  }
  expect(stderr).not.toContain("sensitive");
  expect(stderr).not.toContain("example");
});

test("no credentials creates no cache", async () => {
  const home = temp();
  const proc = Bun.spawn([process.execPath, "--no-env-file", "src/index.ts"], {
    env: { HOME: home },
    stderr: "pipe",
  });
  expect(await proc.exited).toBe(1);
  expect(readdirSync(home)).not.toContain(".discord-mcp");
});

test("original DISCORD_TOKEN installation reads the existing text format and supports cursors", async () => {
  const home = temp();
  const preload = join(home, "legacy.js");
  writeFileSync(
    preload,
    `
    globalThis.fetch=async (url,options)=>{
      if(options.headers.Authorization!=="legacy") throw Error("bad auth");
      if(url.endsWith("/users/@me")) return Response.json({id:"11",username:"a"});
      if(url.endsWith("/users/@me/channels")) return Response.json([{id:"22",type:1,recipients:[]}]);
      if(url.includes("/channels/22/messages?")) return Response.json([{id:"33",type:0,channel_id:"22",timestamp:"2025-01-01T00:00:00Z",author:{id:"11",username:"a"},content:"synthetic"}]);
      throw Error("unexpected route");
    };
  `,
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--no-env-file", "--preload", preload, process.env.TEST_BUILD ? "build/index.js" : "src/index.ts"],
    env: { HOME: home, DISCORD_TOKEN: "legacy" },
    stderr: "pipe",
  });
  const client = new Client({ name: "upgrade-test", version: "1" });
  try {
    await client.connect(transport);
    const list = await client.listTools();
    expect(list.tools).toHaveLength(11);
    for (const [name, args, id] of [
      ["list_dms", {}, "22"],
      ["read_messages", { channel_id: "22" }, "33"],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      const data = JSON.parse((result.content as { text: string }[])[0].text);
      expect(data[0].id).toBe(id);
      expect(result.structuredContent).toBeDefined();
    }
    const local = await client.callTool({
      name: "search_messages",
      arguments: { source: "local", guild_id: "1", query: "synthetic" },
    });
    expect(local.isError).toBeTrue();
  } finally {
    await client.close();
  }
}, 15000);

test("search reuses only a matching encrypted response across process restarts", async () => {
  const home = temp();
  const preload = join(home, "search.js");
  writeFileSync(
    preload,
    `
    globalThis.fetch=async (url,options)=>{
      if(options.headers.Authorization!=="Bot example") throw Error("bad auth");
      if(url.endsWith("/users/@me")) return Response.json({id:"101",username:"test",bot:true});
      const u=new URL(url);
      if(u.pathname!=="/api/v10/guilds/123/messages/search") throw Error("bad route");
      const content=u.searchParams.get("content");
      if(content==="firstQuery" && process.env.RESTARTED) throw Error("duplicate search");
      return Response.json({total_results:content==="firstQuery"?1:2,messages:[]});
    };
  `,
  );
  for (const restarted of ["", "yes"]) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        "--no-env-file",
        "--preload",
        preload,
        process.env.TEST_BUILD ? "build/index.js" : "src/index.ts",
      ],
      env: { HOME: home, DISCORD_BOT_TOKEN: "example", RESTARTED: restarted },
      stderr: "pipe",
    });
    const client = new Client({ name: "search-test", version: "1" });
    try {
      await client.connect(transport);
      const search = async (query: string) =>
        (await client.callTool({ name: "search_messages", arguments: { guild_id: "123", query } }))
          .structuredContent;
      expect(await search("firstQuery")).toMatchObject({ total_results: 1, source: "discord" });
      if (restarted)
        expect(await search("differentQuery")).toMatchObject({ total_results: 2, source: "discord" });
    } finally {
      await client.close();
    }
  }
  const bytes = files(join(home, ".discord-mcp", "v2"));
  for (const text of ["firstQuery", "differentQuery", "example", "/guilds/123"])
    expect(bytes.includes(text)).toBeFalse();
}, 25000);
