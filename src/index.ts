#!/usr/bin/env bun
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { configuration, DiscordClient, PublicError } from "./discord.js";
import { createServer } from "./tools.js";

async function main() {
  const { mode, token, legacy } = configuration();
  process.umask(0o077);
  const client = new DiscordClient(mode, token, fetch, undefined, 3000, legacy);
  const server = createServer(client);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    client.close();
  };
  process.once("exit", close);
  for (const event of ["SIGINT", "SIGTERM"] as const)
    process.once(event, () => {
      close();
      process.exit(0);
    });
  process.stdin.once("end", () => {
    close();
    process.exit(0);
  });
  await server.connect(new StdioServerTransport());
}

main().catch((e) => {
  console.error(e instanceof PublicError ? e.message : "Unable to start Discord MCP");
  process.exit(1);
});
