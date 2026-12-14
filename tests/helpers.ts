import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "bun:test";
import { randomBytes } from "node:crypto";

export function temp() {
  const dir = mkdtempSync(join(tmpdir(), "discord-mcp-"));
  afterEachOnce.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const afterEachOnce: (() => void)[] = [];
afterEach(() => {
  while (afterEachOnce.length) afterEachOnce.pop()!();
});
export function files(dir: string) {
  return Buffer.concat(readdirSync(dir).map((name) => readFileSync(join(dir, name))));
}
export const storage = (dir: string) => ({
  path: join(dir, "test.db"),
  encryption: randomBytes(32),
  cipher: randomBytes(32),
  index: randomBytes(32),
});
export const msg = {
  id: "1234",
  channel_id: "2345",
  author: { id: "11", username: "synthetic" },
  type: 0,
  content: "Zażółć hiddenMarker",
  timestamp: "2025-01-01T00:00:00Z",
};
