# Development

Use Bun 1.4.5. Run checks from the repository root.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun test
bun run build
TEST_BUILD=1 bun test
bun audit
```

The tests use synthetic Discord data and temporary databases. The stdio test launches the compiled entry point when TEST_BUILD is set. Both test runs discover files under tests only.

For manual checks, provide DISCORD_BOT_TOKEN via the environment and run `bun run inspector`. The Inspector starts the server with Bun. Choose a test guild where the bot can read message history. Check an empty channel, a channel with multiple pages of pins and a channel the bot cannot read. Inspect structured results and verify that failures do not contain raw HTTP response bodies.

Use a separate temporary HOME for manual storage tests. Do not use real credentials in fixtures, screenshots, pull requests or logs.

CI runs on macOS and Linux. Cache tests cover encrypted SQLite and WAL content, expiration, tampering, concurrent clients and token rotation. Search tests check Discord pagination, parameter validation, cache reuse and permission errors.
