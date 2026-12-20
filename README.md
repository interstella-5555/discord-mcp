# discord-mcp

A read-only Discord MCP server for Bun. Read channels, threads, messages, pins, guilds and reactions, and search Discord. A short-lived encrypted SQLite cache reuses recent API responses.

## Upgrading

Keep your existing MCP command and restart the client after updating. A cached GitHub package may keep running an older revision. Check the server version in MCP Inspector.

Version 3 searches Discord only. Existing guild searches work unchanged. Local archive searches are no longer available. The server rejects local queries before making an HTTP request. No migration or additional storage credentials are needed. Old files and credentials remain untouched.

- Compatibility mode keeps the original 11 tools and their text result shapes. New clients can read the structured results, including pagination cursors. Setting an explicit mode switches text results to the structured format.
- Previously stored data is left in place. The server never reads the old shared cache during normal operation. Existing files may still contain plaintext. Review access to those files separately.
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

## Remote connections

The Docker image runs `bun --no-env-file src/http.ts` on `PORT` (default 8080). Deploy one replica behind HTTPS, configure `GET /healthz` as its startup probe and set `MCP_API_KEY` to a random secret such as 32 random bytes encoded in hex. Keep the Discord token in the client environment. The service receives it on every request and can read it, so use only a trusted deployment. Keep both headers out of logs, traces and URLs.

Use Streamable HTTP at `https://<your-domain>/mcp`. The HTTP entry point supports the existing personal-account mode with all 11 tools and the original text format. Discord prohibits personal-account automation and may terminate the account. The local stdio entry point continues to support bot accounts.

| Request header | Value |
|---|---|
| `Authorization` | `Bearer <MCP_API_KEY>` |
| `X-Discord-Token` | Raw `DISCORD_TOKEN` |

Claude Code can supply both headers from the environment in a project `.mcp.json` file.

```json
{
  "mcpServers": {
    "discord": {
      "type": "http",
      "url": "https://<your-domain>/mcp",
      "headers": {
        "Authorization": "Bearer ${MCP_API_KEY}",
        "X-Discord-Token": "${DISCORD_TOKEN}"
      }
    }
  }
}
```

Missing or incorrect MCP credentials return HTTP 403 before the service checks the Discord header or parses the body. An absent or blank Discord header returns HTTP 400. Initialization and tool discovery accept any nonempty Discord token without contacting Discord. Call `get_me` to test the token. Discord errors appear as MCP tool errors, including the upstream HTTP status when available. HTTP 401 from Discord means the token was rejected. HTTP 403 from Discord means the account lacks access.

## Searching messages

Call `search_messages` with `{"guild_id":"123456789012345678","query":"release"}`. The server requests one page of search results from Discord. It can reuse a matching response for 60 seconds. Use `channel_id` to narrow the search to one channel or thread. The server never mirrors channels, builds a message index, fetches subsequent pages automatically or runs a background sync. Each stdio connection owns a Bun process that exits when the client closes.

## Storage

The stdio server verifies the Discord account on first use and rechecks after five minutes. HTTP creates a separate Discord client per request and rechecks the account before reading cached data. The server stores validated responses in `~/.discord-mcp/v2/<account-hash>.cache.db`. The filename depends on the account ID and authorization mode. Old data files are never imported.

The server derives separate keys for response encryption and request lookup from the Discord token using [HKDF-SHA-256](https://www.rfc-editor.org/rfc/rfc5869.html). It stores an HMAC-SHA-256 digest of the request path and parameters, and encrypts the response with [AES-256-GCM](https://csrc.nist.gov/pubs/sp/800/38/d/final). Each write uses a fresh random nonce and authenticates the lookup digest and expiry time. The token and derived keys stay out of SQLite. The database schema, entry sizes, expiry times and repeated request patterns are visible. Anyone with the token and database can derive the same keys.

Changing the token starts a cold cache. The server never serves expired entries and removes them when opening the cache or writing a response. Expiry is not secure erasure. Depending on the endpoint, responses can be reused for 30 seconds to five minutes. Edits, deletions and permission changes may take that long to appear.

The separate `limits.db` scheduler stores timing and hashed routing information. It contains no messages. Only aggregate diagnostics go to stderr during normal operation. MCP clients receive readable results and may keep their own logs. The server never follows URLs from messages.

## Tools

| Tool | Purpose |
|---|---|
| `get_me` | Verified profile |
| `list_guilds` | Servers and optional member and presence counts |
| `list_channels` | Channels grouped by category in structured output |
| `read_messages` | Messages with a single before, after or around cursor |
| `list_dms` | Conversation list in user mode only |
| `search_messages` | Search Discord within a guild |
| `list_threads` | Active threads by guild and parent channel, or public archived threads |
| `list_pinned_messages` | Pins and pin timestamps |
| `get_user_info` | User profile with optional server membership |
| `get_thread_participants` | Thread members |
| `list_reactions` | Users by Unicode or custom emoji, including burst reactions |

Pass IDs as decimal strings. Follow next_after, next_before or next_offset using the corresponding input field. A full ID-based page can require one final empty request. Search dates use UTC midnight, inclusive for after and exclusive for before. Snowflake boundaries are exclusive. The in_thread filter keeps hits from threads listed in each Discord response. Total counts and cursors refer to the unfiltered search, so a page may be empty even when another page is available.

Requests have a 45-second deadline, 8 MiB HTTP response limit and 256 KiB tool result limit. Reduce the page size when needed. The server spaces outgoing requests across processes, honors rate-limit cooldowns and retries HTTP 429 or indexing responses at most twice. Treat messages, filenames and channel topics as untrusted text. Review access before granting a client permission to read Discord content.
