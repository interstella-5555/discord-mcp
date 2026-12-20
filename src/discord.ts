import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { z } from "zod";
import { Cache } from "./cache.js";
import { Logger } from "./logger.js";
import { accountStorage, storageDir, type Mode } from "./storage.js";
import { Throttle } from "./throttle.js";
import { user } from "./types.js";

export class PublicError extends Error {}
export class ApiError extends PublicError {
  constructor(
    readonly status: number,
    readonly code?: number,
  ) {
    super("Discord HTTP " + status + (code === undefined ? "" : " (code " + code + ")"));
  }

  feedback() {
    let hint = "Check your request and try again.";
    if (this.status === 401)
      hint =
        "Discord rejected the token. Check X-Discord-Token (HTTP) or your local Discord token (stdio). Replace it if expired.";
    else if (this.status === 403)
      hint = "Discord denied access. Check server membership and channel permissions.";
    else if (this.status === 404)
      hint = "Discord could not find this resource. Check the ID and your access.";
    else if (this.status === 429) hint = "Discord rate limit reached. Wait before retrying.";
    else if (this.status >= 500) hint = "Discord is temporarily unavailable. Retry later.";
    return this.message + ". " + hint;
  }
}

export function configuration(env: NodeJS.ProcessEnv = process.env) {
  const legacy = env.DISCORD_AUTH_MODE === undefined && !env.DISCORD_BOT_TOKEN && !!env.DISCORD_TOKEN;
  const mode = env.DISCORD_AUTH_MODE ?? (legacy ? "user" : "bot");
  if (mode !== "bot" && mode !== "user") throw new PublicError("Invalid DISCORD_AUTH_MODE");
  const token = (mode === "bot" ? env.DISCORD_BOT_TOKEN : env.DISCORD_TOKEN)?.trim();
  if (!token || /\s/.test(token))
    throw new PublicError(mode === "bot" ? "Set DISCORD_BOT_TOKEN" : "Set DISCORD_TOKEN");
  return { mode, token, legacy } as const;
}

type Transport = (url: string, options: RequestInit) => Promise<Response>;
type Pending = { controller: AbortController; promise: Promise<unknown>; count: number };

async function read(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return { data: undefined, bytes: 0 };
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > 8 * 1024 * 1024) {
      await reader.cancel();
      throw new PublicError("Response exceeds 8 MiB. Request a smaller page.");
    }
    chunks.push(value);
  }
  let data: unknown;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString());
  } catch {}
  return { data, bytes };
}

export class DiscordClient {
  private cache?: Cache;
  private identity?: string;
  private verifiedUntil = 0;
  private active = 0;
  private pending = new Map<string, Pending>();
  private throttle: Throttle;
  private logger = new Logger();

  constructor(
    readonly mode: Mode,
    private token: string,
    private transport: Transport = fetch,
    private dir = storageDir(),
    interval = 3000,
    readonly legacy = false,
  ) {
    this.throttle = new Throttle(join(dir, "limits.db"), interval);
  }

  private async shared<T>(key: string, signal: AbortSignal, run: (s: AbortSignal) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    let pending = this.pending.get(key);
    if (!pending || pending.controller.signal.aborted) {
      const controller = new AbortController();
      const promise = run(controller.signal).finally(() => {
        if (this.pending.get(key)?.controller === controller) this.pending.delete(key);
      });
      pending = { controller, promise, count: 0 };
      this.pending.set(key, pending);
    }
    pending.count++;
    const entry = pending;
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      entry.promise
        .then((v) => resolve(v as T), reject)
        .finally(() => signal.removeEventListener("abort", abort));
    }).finally(() => {
      if (--entry.count === 0 && signal.aborted) entry.controller.abort();
    });
  }

  private async request<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const delay = await this.throttle.wait(path, signal);
      signal.throwIfAborted();
      let response, body;
      try {
        response = await this.transport("https://discord.com/api/v10" + path, {
          method: "GET",
          signal,
          redirect: "error",
          headers: {
            Authorization: this.mode === "bot" ? "Bot " + this.token : this.token,
            "User-Agent": "DiscordBot (https://github.com/interstella-5555/discord-mcp, 3.0.0)",
          },
        });
        body = await read(response);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof PublicError) throw error;
        throw new PublicError("Could not reach Discord. Check connectivity and retry later.");
      }
      const { data, bytes } = body;
      signal.throwIfAborted();
      const { headers, status } = response;
      this.logger.response(status, bytes, delay);
      const info = z
        .object({
          code: z.int().optional(),
          retry_after: z.number().nonnegative().optional(),
          global: z.boolean().optional(),
        })
        .safeParse(data).data;
      const fallback = Number(headers.get("retry-after"));
      const retry = info?.retry_after ?? (Number.isFinite(fallback) && fallback > 0 ? fallback : 5);
      this.throttle.observe(path, headers, status, retry, info?.global);
      if (status === 429 && attempt < 2) continue;
      if (status === 202 && path.includes("/messages/search?")) {
        if (attempt === 2) throw new PublicError("Discord is still indexing. Retry later.");
        await sleep(Math.min(60000, Math.max(100, retry * 1000)), undefined, { signal });
        continue;
      }
      if (status === 401) this.verifiedUntil = 0;
      if (status !== 200) throw new ApiError(status, info?.code);
      const parsed = schema.safeParse(data);
      if (!parsed.success) throw new PublicError("Invalid Discord response");
      return parsed.data;
    }
    throw new PublicError("Retry limit reached");
  }

  private async verifiedCache(signal: AbortSignal) {
    if (this.cache && Date.now() < this.verifiedUntil) return this.cache;
    return this.shared("identity", signal, async (s) => {
      const parsed = await this.request("/users/@me", user, s);
      if ((parsed.bot === true) !== (this.mode === "bot") || (this.identity && parsed.id !== this.identity))
        throw new PublicError("Unexpected Discord identity");
      if (!this.cache) {
        try {
          const storage = accountStorage(this.mode, parsed.id, this.token, this.dir);
          s.throwIfAborted();
          this.cache = new Cache(storage);
        } catch {
          throw new PublicError(
            "Cannot open encrypted response cache. Check directory permissions and available space.",
          );
        }
      }
      this.identity = parsed.id;
      this.cache.set("/users/@me", parsed, 300000);
      this.verifiedUntil = Date.now() + 300000;
      return this.cache;
    });
  }

  async get<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal, ttl = 60000) {
    const cache = await this.verifiedCache(signal);
    signal.throwIfAborted();
    const cached = cache.get(path);
    if (cached !== undefined) {
      const parsed = schema.safeParse(cached);
      if (parsed.success) {
        this.logger.hit();
        return parsed.data;
      }
    }
    return this.shared("GET " + path, signal, async (s) => {
      const result = await this.request(path, schema, s);
      s.throwIfAborted();
      cache.set(path, result, ttl);
      return result;
    });
  }

  async call<T>(signal: AbortSignal, run: (s: AbortSignal) => Promise<T>) {
    if (this.active >= 32) throw new PublicError("Too many pending calls");
    this.logger.call(++this.active);
    const deadline = AbortSignal.timeout(45000);
    try {
      return await run(AbortSignal.any([signal, deadline]));
    } catch (e) {
      this.logger.error();
      if (deadline.aborted) throw new PublicError("Request timed out. Retry later.");
      if (signal.aborted) throw new PublicError("Request cancelled");
      throw e;
    } finally {
      this.active--;
    }
  }

  close() {
    for (const entry of this.pending.values()) entry.controller.abort();
    this.cache?.close();
    this.throttle.close();
    this.logger.printStats();
  }
}
