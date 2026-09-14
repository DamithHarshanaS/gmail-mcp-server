# gmail-mcp-server

An [MCP](https://modelcontextprotocol.io) server that gives Claude Code (or any MCP client) access to a
Gmail mailbox over stdio. Node.js + TypeScript. Credentials stay on your machine — nothing is sent
anywhere except Google's own API.

Each person runs this with **their own** Google Cloud OAuth client and **their own** mailbox. There is
no shared account and no server to deploy.

---

## Tools

| Tool | What it does |
| --- | --- |
| `gmail_search` | Search using Gmail query syntax (`from:`, `subject:`, `after:`, `is:unread`, `label:`). 1–50 results, optional message body. |
| `gmail_get_message` | Full content of one message by ID |
| `gmail_get_thread` | Every message in a thread |
| `gmail_list_recent` | Most recent messages, filtered by label (defaults to `INBOX`) |
| `gmail_list_labels` | All label IDs and names — needed for `gmail_modify_labels` |
| `gmail_send_message` | Send mail. Pass `replyToMessageId` and the `In-Reply-To`/`References` headers are derived so the reply threads correctly. |
| `gmail_create_draft` | Same as send, but leaves it in Drafts |
| `gmail_modify_labels` | Add/remove labels: archive (remove `INBOX`), mark read (remove `UNREAD`), star (add `STARRED`) |
| `gmail_trash_message` | Move to Trash |
| `gmail_untrash_message` | Restore from Trash |

---

## Permissions

The server requests exactly one OAuth scope:

```
https://www.googleapis.com/auth/gmail.modify
```

That covers reading, sending, labelling, archiving and moving to Trash. It deliberately stops short of
`https://mail.google.com/`, so **permanent deletion that bypasses Trash is not possible** — anything the
server trashes stays recoverable until Gmail's usual 30-day purge.

Google's consent screen describes this scope as *"Read, compose, send and permanently delete all your
email"*. That is Google's generic wording for the scope family; the permanent-delete part requires the
broader scope this server does not request.

---

## Setup

### Prerequisites

- Node.js 18 or newer
- A Google account
- A Google Cloud project (free; no billing required for the Gmail API at personal volumes)

### Step 1 — Create a Google Cloud project

1. Go to <https://console.cloud.google.com>.
2. Click the project picker in the top bar → **New Project**.
3. Name it (e.g. `gmail-mcp`) and create it.
4. Make sure the project picker shows your new project before continuing — every step below applies to
   the selected project.

### Step 2 — Enable the Gmail API

Open <https://console.cloud.google.com/apis/library/gmail.googleapis.com> and click **Enable**.

> This is separate from the OAuth consent setup below and is the step people most often miss.
> If you skip it, authorization still succeeds and every tool call then fails with
> `Gmail API has not been used in project … before or it is disabled`.

### Step 3 — Configure the consent screen (Audience)

Go to **Google Auth Platform → Audience**.

1. Set **User type** to **External**.
2. Under **Test users**, click **Add users** and add the Google address of the mailbox you want to access.

Only addresses listed as test users can authorize the app while it is in *Testing*.

> **The 7-day catch:** while the app stays in *Testing*, Google expires refresh tokens after 7 days.
> When tools start failing with `invalid_grant`, re-run `npm run setup-auth`. Clicking **Publish app**
> on the Audience page removes the expiry. Publishing an app that requests a restricted scope normally
> triggers Google's verification process, but that only gates access for people other than you — your
> own account continues to work.

### Step 4 — Register the scope (Data Access)

Go to **Google Auth Platform → Data Access** → **Add or remove scopes**, filter for `gmail.modify`,
tick `https://www.googleapis.com/auth/gmail.modify`, and **Update**.

Google flags it as a *restricted* scope and warns about verification. That warning applies to
distributing the app to other users, not to your own test-user account.

### Step 5 — Create the OAuth client

Go to **Google Auth Platform → Clients → Create OAuth client**.

- **Application type:** `Desktop app`
- **Name:** anything (`gmail-mcp`)

Click **Create** and copy the **Client ID** and **Client secret**.

> Leave the redirect URI section alone. Desktop clients may use any `127.0.0.1` port, which is what the
> loopback flow in Step 7 relies on. Nothing needs registering.

> On older Cloud Console projects these screens live under **APIs & Services → OAuth consent screen**
> and **APIs & Services → Credentials** instead of **Google Auth Platform**.

### Step 6 — Install and configure

```bash
git clone https://github.com/DamithHarshanaS/gmail-mcp-server.git
cd gmail-mcp-server
npm install
cp config.json.example config.json
```

Put your client ID and secret into `config.json`:

```json
{
  "google": {
    "client_id": "YOUR_CLIENT_ID.apps.googleusercontent.com",
    "client_secret": "YOUR_CLIENT_SECRET",
    "redirect_uri": "",
    "access_token": "",
    "refresh_token": "",
    "token_expiry": ""
  },
  "logging": {
    "level": "info",
    "enable_request_log": false,
    "request_log_dir": "./logs"
  }
}
```

Leave `redirect_uri` and the three token fields empty — Step 7 fills them in.

> `config.json` holds your client secret and OAuth tokens. It is gitignored; keep it that way.
> To store it outside the repo, set `GOOGLE_WORKSPACE_CONFIG` to an absolute path.

### Step 7 — Authorize

```bash
npm run setup-auth
```

This starts a throwaway listener on a random `127.0.0.1` port, opens Google's consent screen, catches
the redirect and writes the tokens back into `config.json`.

On the consent screen you will see **"Google hasn't verified this app"** — expected for an unverified
test app. Click **Advanced → Go to … (unsafe)**, then **Continue**. The browser tab will say
"Authorization complete" and the command exits.

> Google retired the old out-of-band "paste this code" flow (`urn:ietf:wg:oauth:2.0:oob`) in 2022,
> which is why a loopback listener is used instead.

### Step 8 — Build

```bash
npm run build
```

### Step 9 — Register with your MCP client

**Claude Code** — the simplest way is the CLI:

```bash
claude mcp add gmail -s user -- node /absolute/path/to/gmail-mcp-server/dist/index.js
```

Restart Claude Code, approve the server when prompted, then check `/mcp` — `gmail` should show as
connected with 10 tools.

Two things that matter:

- **The path must be absolute and must point at `dist/index.js`**, so Step 8 has to have run first.
- **`-s user` puts it in your personal config**, making it available in every project. See below for why
  that is usually the right scope.

Equivalent manual config, if you prefer editing files — `~/.claude.json` for user scope, or `.mcp.json`
in a project for project scope:

```json
{
  "mcpServers": {
    "gmail": {
      "command": "node",
      "args": ["/absolute/path/to/gmail-mcp-server/dist/index.js"]
    }
  }
}
```

**Claude Desktop** — same JSON block in `claude_desktop_config.json`.

### Using this alongside an existing project

This server is self-contained. It shares nothing with any other project, needs no particular directory
to run from, and works with any codebase you happen to have open.

If you already have another repository cloned and want Gmail tools available while working in it:

1. **Clone this repo somewhere separate — not inside the other project.** Nesting it inside another
   repository risks it being picked up by that project's npm workspaces, which can install a second,
   conflicting copy of shared dependencies. A sibling directory or `~/gmail-mcp-server` is fine.
2. Complete Steps 6–8 in that clone (install, configure, authorize, build).
3. Register at **user scope** with the `claude mcp add … -s user` command above.

User scope is preferred over adding the server to the other project's `.mcp.json`, because that file is
usually tracked by its repository — editing it shows up as a local modification and can conflict the
next time you pull or upgrade. User scope leaves the other project untouched while still giving you the
Gmail tools inside it.

If a project you work in ever registers its own server also named `gmail`, give one of them a different
name (for example `gmail-personal`) so the two are unambiguous.

---

## Verifying it works

```
> what are my 5 most recent emails?
> search my gmail for unread mail from last week
> draft a reply to the latest message from <someone>
```

To test the server directly without an MCP client:

```bash
{
  echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"1.0"}}}'
  echo '{"jsonrpc":"2.0","method":"notifications/initialized"}'
  echo '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
  sleep 2
} | node dist/index.js
```

You should see the handshake and all 10 tools listed.

---

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `Gmail API has not been used in project … or it is disabled` | Step 2 was skipped. Enable the Gmail API, wait a minute, retry. |
| `invalid_grant` after about a week | Testing-mode refresh tokens expire after 7 days. Re-run `npm run setup-auth`, or publish the app (Step 3). |
| `access_denied` on the consent screen | The account is not in **Test users** (Step 3), or you signed in with a different account. |
| `No tokens found in config.json` | Step 7 has not been run, or `config.json` is somewhere the server does not look. |
| `Failed to load config.json at …` | The path in the message is where it looked. Copy `config.json.example` there, or set `GOOGLE_WORKSPACE_CONFIG`. |
| Server absent from `/mcp` | Path in `.mcp.json` is not absolute, `npm run build` was not run, or the approval prompt was dismissed. |
| `redirect_uri_mismatch` | The OAuth client is not type **Desktop app**. Recreate it (Step 5). |

---

## How it works

```
Claude Code  ──stdio/JSON-RPC──▶  src/index.ts
                                        │  registers 10 tools
                                        ▼
                                  src/auth.ts
                          OAuth2 client, refreshes and
                          persists tokens to config.json
                                        │
                                        ▼
                                 Gmail REST API
```

- `src/config.ts` — loads and validates `config.json` with zod. Paths resolve relative to the package,
  not the working directory the MCP client happens to launch from.
- `src/auth.ts` — builds the OAuth2 client; refreshed access tokens are written back to `config.json`
  automatically, so Step 7 is a one-time action (subject to the 7-day Testing limit).
- `src/tools/gmail.ts` — the tools. Outgoing mail is assembled as RFC 2822, base64url encoded; header
  values are CRLF-stripped to prevent header injection and RFC 2047 encoded when non-ASCII.
- `src/utils/toolWrapper.ts` — shared timing, structured logging and error normalisation. Fields whose
  names look like tokens or secrets are redacted before anything is logged.

### Logging

Off by default. Set `logging.enable_request_log` to `true` in `config.json` for rotated NDJSON under
`logs/` (14 days, 20 MB per file). `logging.level` accepts the usual `error` / `warn` / `info` / `debug`.

---

## Security notes

- `config.json` is the sensitive file: it holds your client secret and a refresh token that grants
  ongoing mailbox access. It is gitignored — never commit it, and `chmod 600` it if you share the machine.
- Every collaborator uses their own OAuth client and their own mailbox. Do not share a `config.json`.
- To revoke access at any time: <https://myaccount.google.com/permissions> → find the app → **Remove access**.
  Then delete the token fields in `config.json` and re-run `npm run setup-auth` if you want it back.
- If a client secret leaks, reset it under **Google Auth Platform → Clients → your client → Reset secret**,
  update `config.json` and re-run `npm run setup-auth`.

---

## Contributing

```bash
npm run lint     # typecheck without emitting
npm run build    # compile to dist/
npm run dev      # run from source via tsx
```

`scripts/` is not part of the `tsc` build (`tsconfig.json` includes `src/**/*` only); `setup-auth` runs
through `tsx` directly.

## License

MIT — see [LICENSE](LICENSE).
