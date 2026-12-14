export class Logger {
  private calls = 0;
  private requests = 0;
  private hits = 0;
  private limited = 0;
  private errors = 0;
  private peak = 0;
  private bytes = 0;
  private delayMs = 0;

  call(depth: number) {
    this.calls++;
    this.peak = Math.max(this.peak, depth);
  }

  hit() {
    this.hits++;
  }
  error() {
    this.errors++;
  }

  response(status: number, bytes: number, delayMs: number) {
    this.requests++;
    if (status === 429) this.limited++;
    this.bytes += bytes;
    this.delayMs += delayMs;
    if (this.requests % 50 === 0) this.printStats();
  }

  printStats() {
    console.error(JSON.stringify({ event: "stats", ...this }));
  }
}
