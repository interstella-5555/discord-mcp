# discord-mcp

A read-only Discord MCP server for Bun. Read channels, threads, messages, pins, guilds and reactions, search Discord, and search an encrypted archive of previously fetched messages.

## Upgrading from 2.0 or 2.1

Version 2.2 has one search tool. Existing Discord searches work unchanged. Replace calls to `search_local_messages` with `search_messages` and add `"source":"local"` to the arguments. Restart the MCP client to refresh its tool list. The archive and key are unchanged.

## Upgrading from 1.x

Existing installations with only `DISCORD_TOKEN` continue in compatibility mode. Keep your existing MCP command and restart the client after updating. A cached GitHub package may keep running an older revision. Check the server version in MCP Inspector.

- Compatibility mode keeps the original 11 tools and their text result shapes. New clients can read the structured results, including pagination cursors. Setting an explicit mode switches text results to the structured format.
- Previously stored data is left in place. The server never reads the old shared cache during normal operation. Existing files may still contain plaintext. See [migration](#migrating-a-single-account).
- Discord [prohibits automation of regular user accounts](https://support.discord.com/hc/en-us/articles/115002192352-Automated-User-Accounts-Self-Bots) and may terminate the account. Use a bot for new installations. Read-only operations still count as automation.

## Setup

Use Bun 1.4.5 or a compatible later version. Install a Discord application bot with access to the intended channels. Grant only the permissions the bot needs, including View Channel and Read Message History. Check the [Message Content intent](https://docs.discord.com/developers/events/gateway#message-content-intent) if content or search results are unavailable.

Provide `DISCORD_BOT_TOKEN` without the Bot prefix through the launching process's environment or a secret manager. Keep secrets out of shell history, tracked files and MCP arguments. Install from a reviewed revision for reproducible behavior.

```sh
git clone https://github.com/interstella-5555/discord-mcp.git
cd discord-mcp
bun install --frozen-lockfile --ignore-scripts
claude mcp add discord -s user -- bun --no-env-file "$PWD/src/index.ts"
```

Existing users of the GitHub launcher can keep using `bunx --bun github:interstella-5555/discord-mcp`. That command follows the repository rather than pinning a specific revision. Use the local checkout above to control updates.

| Environment | Behavior |
|---|---|
| `DISCORD_BOT_TOKEN` | Default bot account, including when both tokens exist. No access to personal DM lists. |
| `DISCORD_AUTH_MODE=bot` | Require the bot token even if a personal token is present. |
| Only `DISCORD_TOKEN` | Legacy 1.x compatibility mode. |
| `DISCORD_AUTH_MODE=user` | Explicit legacy user authorization with structured text responses. Requires `DISCORD_TOKEN`. |
| `DISCORD_STORAGE_KEY` | Optional 64 hexadecimal characters encoding 32 random bytes, supplied through a secret manager in place of OS key storage. |

## Searching messages

Call `search_messages` with `{"guild_id":"123456789012345678","query":"release"}` to search Discord. Omitting `source` is equivalent to `"source":"discord"`. Discord searches the history available to the account and returns one page at a time. Identical searches can reuse a response for 60 seconds. The server does not mirror channels, fetch additional pages automatically or run a background sync.

Call `search_messages` with `{"source":"local","query":"release"}` to search previously fetched messages. Local search requires a query and accepts a channel ID. It does not accept `guild_id` or `in_thread`. A local miss does not imply a Discord miss. The server checks identity on first use and after five minutes, even for local searches. The local search text never goes to Discord. Each connection owns a Bun process which exits when its client closes.

The response identifies the selected `source`. Discord returns groups of messages. Local search returns a flat list. Neither mode falls back to the other on empty results or errors.

Local mode uses SQLite FTS5 with weighted relevance, Unicode normalization and a separate trigram index. It searches message text, author names, filenames, embeds, forwarded content and components. It does not read attachment bodies. Page with `limit` and `offset`. The output includes `scope`, `indexed_messages` for the account and `total_results` for the query.

| Input | Effect |
|---|---|
| `{"source":"local","query":"lodz faktura"}` | Both words, including Polish spellings such as Łódź |
| `{"source":"local","query":"plan wydania","mode":"phrase"}` | Consecutive words in order |
| `{"source":"local","query":"\"plan wydania\" grud*"}` | Phrase plus a word starting with grud |
| `{"source":"local","query":"projekt sprzed","mode":"prefix"}` | Both word prefixes |
| `{"source":"local","query":"oferta kosztorys","mode":"any"}` | Either word |
| `{"source":"local","query":"-408","mode":"contains"}` | Literal fragment of at least three characters |
| `{"source":"local","query":"umowa","has":"file","after":"2026-01-01","sort":"newest","compact":true}` | Short excerpts from messages with attachments, newest first |

Additional filters include `channel_id`, `author_id`, `before` and `has` values `link` and `embed`. Dates are UTC, inclusive for after and exclusive for before. Sort by relevance, newest or oldest.

## Storage and recovery

The first tool call checks the account with Discord. The server rechecks after five minutes. Each account ID and mode gets a separate SQLite archive under `~/.discord-mcp/v2/`. Replacing a Discord token for the same account works with the same archive and storage key. Changing accounts selects another archive.

On macOS, install SQLCipher with `brew install sqlcipher` and restart the MCP client. Bun loads the Homebrew library from the standard Apple Silicon or Intel location. The first call creates an account-specific `.db.cipher` file with encrypted database pages, schema, persistent FTS5 indexes and WAL page data. SQLCipher uses a separate derived key. SQLite caches pages on demand. File sizes and access times remain visible.

When upgrading from 2.0, stop other server instances first. The initial import copies the existing encrypted records and messages in a transaction and builds the indexes. The original `.db` stays in place. Old versions write to that separate file and changes made there after migration are not synchronized. If an encrypted archive already exists, opening it requires SQLCipher. Set `DISCORD_SQLCIPHER=required` to require full database encryption even for new archives.

On other systems or Macs without SQLCipher, the 2.0 storage format remains available. It protects responses and messages with AES-256-GCM and uses HMAC identifiers. The schema, dates and equality of terms remain visible. FTS5 uses memory-only temporary tables built on the first local search in each process. The separate `limits.db` scheduler stores timing and hashed routing information. It contains no messages. Aggregate diagnostics go to stderr. MCP clients receive readable results and may keep their own logs.

Keys are generated in the [OS credential store](https://bun.com/docs/runtime/secrets) under service `discord-mcp.v2`, with the account hash before the .db suffix as the account name. On Linux this requires a working Secret Service. For a new 1.x installation without a usable credential store, compatibility mode warns on stderr and keeps data in memory for that session. An existing encrypted database with a missing key fails closed. Explicit modes and migration require persistent storage.

To back up, close every server process, copy the entire v2 directory and save the matching credential separately in a secure password manager. On macOS, locate the service and matching account in Keychain Access. For recovery, restore the directory and matching keychain entry or supply the same secret through `DISCORD_STORAGE_KEY`. A new key cannot unlock an existing archive. Keep the key and database separate. Encryption protects stored content from someone with only a copy of the files. A process with access to the unlocked keychain can still read it.

Freshness limits control reuse of live responses. Local history persists until removed and can include messages since edited, deleted or made inaccessible. The archive grows as you fetch new data. No background crawl runs. Attachments are represented by their metadata and URLs. The server never follows URLs from messages.

### Migrating a single account

Only migrate when the old data belongs to one known account. Stop old server processes, back up the directory and ensure the original account's credentials are present. The old database does not reliably identify accounts. Skip the import if several people or accounts shared that directory.

```sh
DISCORD_AUTH_MODE=user bun run migrate
```

The importer verifies the current Discord identity before opening the archive. It restricts the old directory and files to the owner, copies legacy cached responses, logs and local attachments into encrypted records, checks them by decrypting and comparing, and indexes recognizable messages. Repeated imports replace the same keys. Importing files does not make arbitrary log text or attachment contents searchable. Original files remain in place and may contain plaintext. Review them separately after verifying the archive. Do not remove the v2 directory or its key.

## Tools

| Tool | Purpose |
|---|---|
| `get_me` | Verified profile |
| `list_guilds` | Servers and optional member and presence counts |
| `list_channels` | Channels grouped by category in structured output |
| `read_messages` | Messages with a single before, after or around cursor |
| `list_dms` | Conversation list in user mode only |
| `search_messages` | Discord guild search by default, ranked FTS5 archive search with `source: "local"` |
| `list_threads` | Active threads by guild and parent channel, or public archived threads |
| `list_pinned_messages` | Pins and pin timestamps |
| `get_user_info` | User profile with optional server membership |
| `get_thread_participants` | Thread members |
| `list_reactions` | Users by Unicode or custom emoji, including burst reactions |

Pass IDs as decimal strings. Follow next_after, next_before or next_offset using the corresponding input field. A full ID-based page can require one final empty request. Search dates use UTC midnight, inclusive for after and exclusive for before. Snowflake boundaries are exclusive. The in_thread filter keeps hits from threads listed in each Discord response. Total counts and cursors refer to the unfiltered search, so a page may be empty even when another page is available.

Requests have a 45-second deadline, 8 MiB HTTP response limit and 256 KiB tool result limit. Reduce the page size when needed. The server spaces outgoing requests across processes, honors rate-limit cooldowns and retries HTTP 429 or indexing responses at most twice. Treat messages, filenames and channel topics as untrusted text. Review access before granting a client permission to read the archive.
