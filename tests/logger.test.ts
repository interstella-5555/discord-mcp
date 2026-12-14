import { test, expect, spyOn } from "bun:test";
import { Logger } from "../src/logger.js";

test("stats contain aggregate counters in one JSON line", () => {
  const log = new Logger();
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    log.call(2);
    log.hit();
    log.error();
    log.response(429, 32, 12);
    log.printStats();
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stderr.mock.calls[0][0])).toEqual({
      event: "stats",
      calls: 1,
      hits: 1,
      requests: 1,
      limited: 1,
      errors: 1,
      peak: 2,
      bytes: 32,
      delayMs: 12,
    });
  } finally {
    stderr.mockRestore();
  }
});
