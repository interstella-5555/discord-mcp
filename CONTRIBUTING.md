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

Use a separate temporary HOME and a test-only DISCORD_STORAGE_KEY for manual storage tests. Do not use real credentials in fixtures, screenshots, pull requests or logs.

On macOS, run `brew install sqlcipher` to exercise encrypted migration and persistent search. Run `DISCORD_SQLCIPHER=off bun test` to exercise the portable format in isolated tests. CI tests both macOS with SQLCipher and Linux. The search tests check phrases, rank, dates, Polish text, substring matching, concurrent edits, migration and tampering.
