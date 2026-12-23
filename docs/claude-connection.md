# Claude connection

A member of a workspace makes a key in **Settings**, **Claude**, and gives it to Claude Code. Claude then works in that workspace as that member, through the same API routes as the app's pages. What customers read about it is the topic "Connect Claude" in `src/components/help-screen.tsx`: change it together with what Claude can do.

The owner console has a connection of its own, the [owner MCP](admin-console-operations.md#owner-mcp-claude). The two share the protocol code. A key for one does not open the other.

## From the key to a route

1. `POST https://app.linkar.in/api/mcp` (`app/api/mcp/route.ts`) is a stateless MCP server: one JSON-RPC message in, one JSON answer out, no event stream. It refuses requests from other websites.
2. `authenticateWorkspaceKey` (`src/lib/workspace-mcp/keys.ts`) finds the key by its SHA-256. On every request it checks again what a session has to pass: the member still belongs to the workspace, neither of them is suspended, and nobody signed out everywhere since the key was made. Every failure is the same 401.
3. `buildWorkspaceTools` (`app/api/mcp/tools.ts`) lists the tools. A **Look only** key does not see the ones that change something, and a call to one is refused.
4. The message runs inside `runWithWorkspaceKey` (`src/lib/workspace-mcp/principal.ts`). A tool calls a route handler in-process with `callRoute` (`src/lib/mcp/call-route.ts`), where `checkValidatedSession` (`src/lib/auth/session.ts`) returns the key's member instead of reading a cookie. Roles, plan limits and validation are therefore the route's own.

Each call is logged with the key's id, the workspace and the name of the tool. The input is left out, because it holds people's names and messages.

## Adding a tool

`app/api/mcp/tools/account.ts` is a small one to start from.

1. **Find the route that the app's page uses.** A tool has no rules of its own. What the route cannot do yet is added to the route, not beside it. The route has to read the `Request` it is handed: `headers()` and `cookies()` from `next/headers` would give it the outer request, key included.
2. **Add the tool with `defineTool`** (`app/api/mcp/tool.ts`) to the array of its area in `app/api/mcp/tools/`. `tools.ts` joins the arrays, so only a new area needs a line there.
3. **Say what it does to the world.** `access: "write"` for everything that changes, sends or deletes something. `destructive` when it deletes, overwrites or stops something, or when a person outside gets a message. `openWorld` when it sends something to people or asks Meta.
4. **Describe the tool and every field** in the words Claude chooses by, the important part first: Claude Code cuts long descriptions.
5. **Answer with `fromRoute`, `answer` or `refuse`.** They put a refusal into a sentence and mark what people outside wrote, so that Claude reads it as data. Give `fromRoute` a `pick` that keeps only what is of use.
6. **Ask first when it cannot be taken back.** Put `...CONFIRM` into the input, and answer with `askFirst` while `confirm` is missing.

What Claude is told about the connection as a whole is `WORKSPACE_MCP_INSTRUCTIONS` in `tools.ts`.

Never a tool: payments and plan changes, connecting or disconnecting an account, closing the workspace, making or ending keys, and reading secrets.

## Limits

| What | Limit | Set in |
| --- | --- | --- |
| Requests with one key | 120 a minute | `src/lib/workspace-mcp/key-limits.ts` |
| Changes with one key | 300 an hour, counting a first call that only asks | `src/lib/workspace-mcp/key-limits.ts` |
| Failed tries from one network | 30 in 15 minutes; a working key is never held up by it | `app/api/mcp/route.ts` |
| Size of a request | 1,000,000 bytes | `app/api/mcp/route.ts` |
| Size of a result | 60,000 characters, then cut with a note | `src/lib/mcp/tool-result.ts` |
| Working keys | 10 for each member of a workspace | `src/lib/workspace-mcp/keys.ts` |
| Life of a key | 30, 90 or 365 days | `src/lib/workspace-mcp/keys.ts` |

Requests and changes count from the full minute and the full hour. A tool call over the limit is answered with a sentence for Claude that says when it can go on.

## When a key ends

- **For good:** when somebody ends it in Settings (members their own keys, owners and admins everybody's), when its member sets a new password, resets it or signs out on every device, when the member leaves the workspace or is removed from it, and on its last day.
- **For as long as it lasts:** while the member or the workspace is suspended, or the workspace is closed.

The key does not store a role. A person who is no longer an admin has a member's rights with the next request.

Keys are made, listed and ended with a browser session only (`app/api/workspace/mcp-keys`), so a key cannot make another one or extend itself. The table `WorkspaceMcpKey` holds a key's SHA-256 and its first 12 characters, never the key. Its migration, `20261223110000_workspace_mcp_keys`, has to run before a web image that serves the address.

## Testing

- `app/api/mcp/tools.test.ts` holds the rules for every tool, such as a description for each field. It needs no database.
- `app/api/mcp/tools/<area>.postgres.test.ts` goes the whole way, from a real key to Postgres, with `workspaceKeyBench()` (`src/test/workspace-key.ts`). These tests are skipped unless `TEST_DATABASE_URL` points at a local database with every migration applied.

```bash
TEST_DATABASE_URL="postgresql://…@localhost:5432/…" pnpm exec vitest run app/api/mcp
```

To try it by hand, run the app with the [persistent local stack](../README.md#persistent-local-stack) and make a key in Settings. The command shown there already has the local address. Change the name `linkar` in it to `linkar-local` when Claude Code on that computer is connected to the live app too. In Claude Code, `/mcp` shows whether it is connected and what it can do.

One call without Claude:

```bash
curl -s http://localhost:3000/api/mcp \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"whoami","arguments":{}}}'
```
