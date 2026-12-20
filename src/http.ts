import { timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { DiscordClient } from "./discord.js";
import { createServer } from "./tools.js";

function failure(status: number, message: string) {
  return Response.json({ error: message }, { status, headers: { "Cache-Control": "no-store" } });
}

export function httpHandler(
  key: string | undefined,
  makeClient = (token: string) => new DiscordClient("user", token, fetch, undefined, 3000, true),
) {
  if (!key || !/^[A-Za-z0-9._~+\/-]{32,}=*$/.test(key))
    throw new Error("Set MCP_API_KEY to a random bearer token of at least 32 characters");
  const expected = Buffer.from("Bearer " + key);
  let active = 0;
  return async (req: Request) => {
    const url = new URL(req.url);
    if (url.pathname === "/healthz" && req.method === "GET") return new Response("ok");

    const auth = Buffer.from(req.headers.get("authorization") ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected))
      return failure(403, "Forbidden. Check the MCP API key in Authorization: Bearer <key>.");
    if (url.pathname !== "/mcp") return failure(404, "Not found");
    const origin = req.headers.get("origin");
    if (origin !== null && origin !== "https://" + req.headers.get("host"))
      return failure(403, "Forbidden origin");
    const token = req.headers.get("x-discord-token")?.trim();
    if (!token)
      return failure(400, "Missing X-Discord-Token header. Send your Discord token on every request.");
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    if (active >= 32) return failure(503, "Too many pending requests. Retry later.");

    let client, server;
    active++;
    try {
      client = makeClient(token);
      server = createServer(client);
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: 256 * 1024,
      });
      await server.connect(transport);
      const headers = new Headers(req.headers);
      headers.delete("authorization");
      headers.delete("x-discord-token");
      const response = await transport.handleRequest(new Request(req, { headers }));
      response.headers.set("Cache-Control", "no-store");
      return response;
    } finally {
      active--;
      client?.close();
      await server?.close();
    }
  };
}

if (import.meta.main) {
  process.umask(0o077);
  Bun.serve({
    hostname: "0.0.0.0",
    port: Number(process.env.PORT ?? 8080),
    idleTimeout: 60,
    development: false,
    fetch: httpHandler(process.env.MCP_API_KEY),
    error: () => failure(500, "Discord MCP could not process the request. Retry later."),
  });
}
