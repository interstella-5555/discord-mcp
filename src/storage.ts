import { Database } from "bun:sqlite";
import { createHash, randomBytes, hkdfSync } from "node:crypto";
import { mkdirSync, chmodSync, lstatSync, existsSync, writeFileSync, unlinkSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { homedir } from "node:os";

function loadCipher() {
  if (process.platform !== "darwin" || process.env.DISCORD_SQLCIPHER === "off") return false;
  const path = [
    "/opt/homebrew/opt/sqlcipher/lib/libsqlcipher.dylib",
    "/usr/local/opt/sqlcipher/lib/libsqlcipher.dylib",
  ].find((p) => existsSync(p));
  if (!path) return false;
  if (!Database.setCustomSQLite(path)) throw new Error("Cannot load SQLCipher");
  const probe = new Database(":memory:");
  try {
    if (!probe.query("PRAGMA cipher_version").get()) throw new Error("SQLCipher unavailable");
    probe.exec("CREATE VIRTUAL TABLE probe USING fts5(body,tokenize=trigram)");
    return true;
  } finally {
    probe.close();
  }
}

export const hasCipher = loadCipher();
export const cipherPath = (path: string) => path + ".cipher";

export type Mode = "bot" | "user";

export function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error("Unsafe directory");
  chmodSync(path, 0o700);
  return path;
}

export function database(path: string, key?: Buffer) {
  if (key && (!hasCipher || key.length !== 32)) throw new Error("SQLCipher unavailable");
  if (existsSync(path) && !lstatSync(path).isFile()) throw new Error("Unsafe database");
  const db = new Database(path);
  if (path !== ":memory:") chmodSync(path, 0o600);
  try {
    if (key) {
      db.exec(`PRAGMA key = "x'${key.toString("hex")}'"`);
      if (!db.query("PRAGMA cipher_version").get()) throw new Error("SQLCipher unavailable");
    }
    db.exec("PRAGMA busy_timeout=5000; PRAGMA temp_store=MEMORY");
    if (key) {
      db.query("SELECT count(*) FROM sqlite_master").get();
      db.exec("PRAGMA cache_size=-32768");
    }
  } catch {
    db.close();
    throw new Error("Cannot unlock archive");
  }
  for (let i = 0; ; i++) {
    try {
      db.exec("PRAGMA journal_mode=WAL");
      return db;
    } catch (e) {
      if (i >= 6 || !(e instanceof Error && "code" in e && e.code === "SQLITE_BUSY")) {
        db.close();
        throw e;
      }
      Bun.sleepSync(5 * 2 ** i);
    }
  }
}

export function storageDir() {
  return privateDir(join(homedir(), ".discord-mcp", "v2"));
}

export async function accountStorage(
  mode: Mode,
  id: string,
  dir = storageDir(),
  allowTransient = false,
  secrets: Pick<typeof Bun.secrets, "get" | "set"> = Bun.secrets,
) {
  const account = createHash("sha256")
    .update(mode + ":" + id)
    .digest("hex");
  const path = join(dir, account + ".db");
  const options = { service: "discord-mcp.v2", name: account };
  try {
    let key = process.env.DISCORD_STORAGE_KEY ?? (await secrets.get(options));
    if (key == null) {
      const lock = path + ".creating";
      for (let i = 0; ; i++) {
        try {
          writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
          break;
        } catch (e) {
          if (i >= 100 || !(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
          await sleep(50);
        }
      }
      try {
        key = await secrets.get(options);
        if (key == null) {
          if (existsSync(path) || existsSync(cipherPath(path))) throw new Error("Missing storage key");
          key = randomBytes(32).toString("hex");
          await secrets.set({ ...options, value: key });
          if ((await secrets.get(options)) !== key) throw new Error("Cannot verify storage key");
        }
      } finally {
        unlinkSync(lock);
      }
    }
    if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error("Invalid storage key");
    const derive = (purpose: string) =>
      Buffer.from(hkdfSync("sha256", Buffer.from(key, "hex"), account, purpose, 32));
    return { path, cipher: derive("sqlcipher-v1"), encryption: derive("payload"), index: derive("index") };
  } catch (error) {
    if (
      !allowTransient ||
      existsSync(path) ||
      existsSync(cipherPath(path)) ||
      process.env.DISCORD_STORAGE_KEY !== undefined
    )
      throw error;
    console.error(
      JSON.stringify({
        event: "storage_unavailable",
        mode: "memory",
        hint: "Unlock the system keychain or set DISCORD_STORAGE_KEY to enable persistence.",
      }),
    );
    return { path: ":memory:", cipher: randomBytes(32), encryption: randomBytes(32), index: randomBytes(32) };
  }
}
