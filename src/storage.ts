import { Database } from "bun:sqlite";
import { createHash, hkdfSync } from "node:crypto";
import { mkdirSync, chmodSync, lstatSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export type Mode = "bot" | "user";

export function database(path: string) {
  if (existsSync(path) && !lstatSync(path).isFile()) throw new Error("Unsafe database");
  const db = new Database(path);
  try {
    chmodSync(path, 0o600);
    db.exec("PRAGMA busy_timeout=5000; PRAGMA temp_store=MEMORY");
    for (let i = 0; ; i++) {
      try {
        db.exec("PRAGMA journal_mode=WAL");
        return db;
      } catch (e) {
        if (i >= 6 || !(e instanceof Error && "code" in e && e.code === "SQLITE_BUSY")) throw e;
        Bun.sleepSync(5 * 2 ** i);
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
}

export function storageDir() {
  const path = join(homedir(), ".discord-mcp", "v2");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error("Unsafe directory");
  chmodSync(path, 0o700);
  return path;
}

export function accountStorage(mode: Mode, id: string, token: string, dir: string) {
  const account = createHash("sha256")
    .update(mode + ":" + id)
    .digest("hex");
  const derive = (purpose: string) =>
    Buffer.from(hkdfSync("sha256", Buffer.from(token), account, "discord-mcp/cache/v3/" + purpose, 32));
  return {
    path: join(dir, account + ".cache.db"),
    encryption: derive("payload"),
    index: derive("lookup"),
  };
}
