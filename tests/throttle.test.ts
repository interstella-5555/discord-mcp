import { test, expect } from "bun:test";
import { join } from "node:path";
import { Throttle } from "../src/throttle.js";
import { temp } from "./helpers.js";
const signal = new AbortController().signal;

test("another process can defer a waiter after the initial reservation", async () => {
  const path = join(temp(), "limits.db"),
    a = new Throttle(path, 30),
    b = new Throttle(path, 30);
  await a.wait("/users/@me", signal);
  const wait = b.wait("/guilds/1", signal);
  a.observe("/users/@me", new Headers(), 429, 0.12, true);
  expect(await wait).toBeGreaterThanOrEqual(110);
  a.close();
  b.close();
});

test("buckets sharing a major resource respect reset-after", async () => {
  const a = new Throttle(join(temp(), "limits.db"), 0);
  const headers = new Headers({ "X-RateLimit-Bucket": "b" });
  a.observe("/channels/2/pins", headers, 200);
  headers.set("X-RateLimit-Remaining", "0");
  headers.set("X-RateLimit-Reset-After", "0.1");
  a.observe("/channels/2/messages", headers, 200);
  await a.wait("/channels/3/messages", signal);
  expect(await a.wait("/channels/2/pins", signal)).toBeGreaterThan(50);
  a.close();
});

test("four processes complete 800 concurrent transactions", async () => {
  const path = join(temp(), "limits.db");
  const children = Array.from({ length: 4 }, () =>
    Bun.spawn(
      [
        process.execPath,
        "-e",
        `
    import {Throttle} from "./src/throttle.ts";
    const t=new Throttle(process.argv.at(-1),0);
    for(let i=0;i<200;i++) await t.wait("/users/@me",new AbortController().signal);
    t.close();`,
        path,
      ],
      { stderr: "inherit" },
    ),
  );
  expect(await Promise.all(children.map((p) => p.exited))).toEqual([0, 0, 0, 0]);
});
