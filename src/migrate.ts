import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { homedir } from "node:os";
import { configuration, DiscordClient, PublicError } from "./discord.js";
import type { Cache } from "./cache.js";

function protect(path: string): string[] {
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    chmodSync(path, 0o700);
    return readdirSync(path).flatMap((name) => protect(join(path, name)));
  }
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe legacy entry");
  chmodSync(path, 0o600);
  return [path];
}

export function migrate(dir: string, cache: Cache) {
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid legacy directory");
  chmodSync(dir, 0o700);
  const old = join(dir, "cache.db");
  const files = ["logs", "attachments"]
    .map((name) => join(dir, name))
    .filter(existsSync)
    .flatMap(protect);
  for (const name of ["cache.db", "throttle.db", "last_request"]) {
    for (const suffix of ["", "-shm", "-wal", "-journal"]) {
      const path = join(dir, name + suffix);
      if (existsSync(path)) protect(path);
    }
  }
  let rows = 0;
  if (existsSync(old)) {
    const db = new Database(old, { readonly: true });
    try {
      const data = db
        .query<{ key: string; value: string; expires_at: number }, []>(
          "SELECT key,value,expires_at FROM cache ORDER BY expires_at",
        )
        .all();
      for (const row of data) {
        const path = "legacy:cache:" + row.key;
        const value = JSON.parse(row.value);
        cache.set(path, value, 0, Math.min(Date.now(), row.expires_at - 300000));
        cache.verify(path, value);
        rows++;
      }
    } finally {
      db.close();
    }
  }
  for (const file of files) {
    const path = "legacy:file:" + relative(dir, file);
    const bytes = readFileSync(file);
    const updated = lstatSync(file).mtime.getTime();
    const data = bytes.toString("base64");
    cache.set(path, data, 0, updated);
    cache.verify(path, data);
    if (file.startsWith(join(dir, "logs", "responses") + "/") && file.endsWith(".json")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(bytes.toString());
      } catch {
        continue;
      }
      cache.set("legacy:response:" + path, parsed, 0, updated);
    }
  }
  return { verifiedFiles: files.length, verifiedRows: rows, indexedMessages: cache.messageCount() };
}

async function main() {
  const { mode, token } = configuration();
  if (mode !== "user") throw new PublicError("Migration requires explicit user mode");
  process.umask(0o077);
  const client = new DiscordClient(mode, token);
  try {
    const archive = await client.archive(AbortSignal.timeout(30000));
    console.log(JSON.stringify(migrate(join(homedir(), ".discord-mcp"), archive)));
  } finally {
    client.close();
  }
}

if (import.meta.main)
  main().catch((e) => {
    console.error(e instanceof PublicError ? e.message : "Migration failed. Original files retained.");
    process.exitCode = 1;
  });
