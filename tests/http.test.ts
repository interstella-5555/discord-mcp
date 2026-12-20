import { expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DiscordClient } from "../src/discord.js";
import { httpHandler } from "../src/http.js";
import { files, temp } from "./helpers.js";

const key = "a".repeat(64);
const authorization = "Bearer " + key;
const url = "https://example.test/mcp";
const token = "privateDiscordToken";

test("HTTP requires a strong MCP key at startup", () => {
  for (const value of [undefined, "", "short", " ".repeat(64)]) {
    expect(() => httpHandler(value)).toThrow("MCP_API_KEY");
  }
});

test("MCP authorization precedes Discord credentials, method and body parsing", async () => {
  let opened = 0;
  const handler = httpHandler(key, () => {
    opened++;
    throw new Error("not reached");
  });
  const post = (headers: Record<string, string>) =>
    handler(new Request(url, { method: "POST", headers, body: "bad JSON" }));
  for (const auth of ["", key, "Bearer " + "b".repeat(64)]) {
    for (const discord of ["", token]) {
      const result = await post({ authorization: auth, "X-Discord-Token": discord });
      expect(result.status).toBe(403);
      expect(await result.text()).not.toContain(token);
    }
  }
  expect((await handler(new Request(url))).status).toBe(403);
  expect((await handler(new Request(url + "?key=" + key))).status).toBe(403);
  for (const discord of ["", "  "]) {
    const result = await post({ authorization, "X-Discord-Token": discord });
    expect(result.status).toBe(400);
    expect(await result.text()).toContain("X-Discord-Token");
  }
  const headers = { authorization, "X-Discord-Token": token };
  expect((await post({ ...headers, origin: "https://other.example" })).status).toBe(403);
  expect((await handler(new Request(url, { headers }))).status).toBe(405);
  expect((await handler(new Request("https://example.test/healthz"))).status).toBe(200);
  expect(opened).toBe(0);
});

test("HTTP clients share no credentials and get safe, actionable Discord tool errors", async () => {
  const dir = temp();
  const log = spyOn(console, "error").mockImplementation(() => {});
  const received: string[] = [];
  const handler = httpHandler(
    key,
    (value) =>
      new DiscordClient(
        "user",
        value,
        async (path, opts) => {
          const auth = new Headers(opts.headers).get("authorization")!;
          received.push(auth);
          if (path !== "https://discord.com/api/v10/users/@me") throw Error("unexpected request");
          if (auth === "network") throw Error("sensitive network error");
          if (auth.startsWith("error"))
            return Response.json(
              { message: "sensitive upstream message", retry_after: 0.001 },
              { status: Number(auth.slice(5)) },
            );
          return Response.json({ id: auth === token ? "101" : "102", username: "test" });
        },
        dir,
        0,
        true,
      ),
  );
  const service = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  const clients: Client[] = [];
  async function connect(value: string) {
    const client = new Client({ name: "test", version: "1" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", service.url), {
        requestInit: { headers: { authorization, "X-Discord-Token": value } },
      }),
    );
    return client;
  }
  try {
    const a = await connect(token);
    const b = await connect("otherToken");
    const list = await a.listTools();
    expect(list.tools).toHaveLength(11);
    expect(list.tools.some((t) => t.name === "list_dms")).toBeTrue();
    expect(received).toEqual([]);
    const me = (client: Client) => client.callTool({ name: "get_me", arguments: {} });
    const results = await Promise.all([me(a), me(b)]);
    expect(results[0].structuredContent).toMatchObject({ id: "101" });
    expect(results[1].structuredContent).toMatchObject({ id: "102" });
    expect(received.sort()).toEqual(["otherToken", token]);
    for (const [value, hint] of [
      ["error401", "rejected the token"],
      ["error403", "permissions"],
      ["error404", "Check the ID"],
      ["error429", "rate limit"],
      ["error503", "unavailable"],
      ["network", "Could not reach Discord"],
    ]) {
      const result = await me(await connect(value));
      expect(result.isError).toBeTrue();
      const text = JSON.stringify(result.content);
      expect(text).toContain(hint);
      expect(text).not.toContain("sensitive");
      expect(text).not.toContain(value);
      expect(text).not.toContain(key);
    }
    const logs = JSON.stringify(log.mock.calls);
    for (const secret of [key, token, "otherToken", "sensitive"]) {
      expect(files(dir).includes(secret)).toBeFalse();
      expect(logs).not.toContain(secret);
    }
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await service.stop(true);
    log.mockRestore();
  }
});
