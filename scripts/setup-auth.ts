import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { google } from "googleapis";
import { loadConfig, getConfigPath } from "../src/config.js";

/**
 * OAuth scope granted to the server.
 *
 * gmail.modify covers read, send, label changes, archive and move-to-trash.
 * It deliberately excludes permanent deletion that bypasses Trash — that would
 * require the far broader https://mail.google.com/ scope.
 */
const SCOPES = ["https://www.googleapis.com/auth/gmail.modify"];

interface AuthCallback {
  code: string;
  redirectUri: string;
}

/**
 * Persist OAuth tokens and the redirect URI actually used into config.json.
 * @param tokens Token values returned by Google.
 * @param redirectUri Loopback redirect URI used during the exchange.
 * @returns Void.
 */
function writeTokens(
  tokens: { accessToken: string; refreshToken: string; expiryDate?: number | null },
  redirectUri: string
): void {
  const configPath = getConfigPath();
  const config = JSON.parse(readFileSync(configPath, "utf-8")) as {
    google: {
      redirect_uri: string;
      access_token: string;
      refresh_token: string;
      token_expiry: string;
    };
  };

  config.google.redirect_uri = redirectUri;
  config.google.access_token = tokens.accessToken;
  config.google.refresh_token = tokens.refreshToken;
  config.google.token_expiry =
    typeof tokens.expiryDate === "number" && Number.isFinite(tokens.expiryDate)
      ? new Date(tokens.expiryDate).toISOString()
      : "";

  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
}

/**
 * Best-effort attempt to open the consent URL in the default browser.
 * @param url Authorization URL.
 * @returns Void.
 */
function tryOpenBrowser(url: string): void {
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";

  try {
    const child = spawn(opener, [url], { stdio: "ignore", detached: true, shell: process.platform === "win32" });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // Opening the browser is a convenience only; the URL is printed regardless.
  }
}

/**
 * Run a one-shot loopback HTTP server and wait for Google's OAuth redirect.
 *
 * Google retired the out-of-band (urn:ietf:wg:oauth:2.0:oob) flow, so an
 * installed/desktop client must receive the code on a loopback address. Desktop
 * client types accept any 127.0.0.1 port without pre-registering it.
 * @param buildAuthUrl Builds the consent URL once the port is known.
 * @param expectedState Opaque state value to verify against CSRF.
 * @returns The authorization code and the redirect URI that received it.
 */
async function awaitAuthorizationCode(
  buildAuthUrl: (redirectUri: string) => string,
  expectedState: string
): Promise<AuthCallback> {
  return new Promise<AuthCallback>((resolve, reject) => {
    let currentRedirectUri = "";

    /**
     * Close the listener and drop any keep-alive sockets still held open.
     * @returns Void.
     */
    const shutdown = (): void => {
      server.closeAllConnections();
      server.close();
    };

    const server = createServer((req, res) => {
      const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");

      if (requestUrl.pathname !== "/oauth2callback") {
        res.writeHead(404).end("Not found");
        return;
      }

      const error = requestUrl.searchParams.get("error");
      const code = requestUrl.searchParams.get("code");
      const state = requestUrl.searchParams.get("state");

      // Shut the listener down only once the browser response has flushed —
      // dropping the sockets earlier means the user never sees the result page.
      const finish = (status: number, message: string): void => {
        res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
        res.on("finish", shutdown);
        res.end(`<!doctype html><meta charset="utf-8"><body style="font:16px system-ui;padding:3rem">
<p>${message}</p><p>You can close this tab and return to the terminal.</p></body>`);
      };

      if (error !== null) {
        finish(400, `Authorization failed: ${error}`);
        reject(new Error(`Google returned an error: ${error}`));
        return;
      }

      if (state !== expectedState) {
        finish(400, "Authorization failed: state mismatch.");
        reject(new Error("State mismatch — the redirect did not come from the request we started."));
        return;
      }

      if (code === null || code.length === 0) {
        finish(400, "Authorization failed: no code returned.");
        reject(new Error("Google did not return an authorization code."));
        return;
      }

      finish(200, "Authorization complete.");
      resolve({ code, redirectUri: currentRedirectUri });
    });

    server.on("error", (err) => reject(err));

    // Port 0 lets the OS pick a free ephemeral port.
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      currentRedirectUri = `http://127.0.0.1:${port}/oauth2callback`;

      const authUrl = buildAuthUrl(currentRedirectUri);
      console.log("Opening your browser to authorize access.");
      console.log("If it does not open, paste this URL manually:\n");
      console.log(`${authUrl}\n`);
      console.log(`Waiting for the redirect on ${currentRedirectUri} ...`);
      tryOpenBrowser(authUrl);
    });
  });
}

/**
 * Execute the one-time OAuth flow and persist tokens.
 * @returns Promise resolving when setup is complete.
 */
async function main(): Promise<void> {
  const config = loadConfig();

  if (
    config.google.client_id.includes("YOUR_CLIENT_ID") ||
    config.google.client_secret.includes("YOUR_CLIENT_SECRET") ||
    config.google.client_id.trim().length === 0 ||
    config.google.client_secret.trim().length === 0
  ) {
    throw new Error(`Set client_id and client_secret in ${getConfigPath()} before running setup-auth.`);
  }

  const state = randomBytes(16).toString("hex");

  const { code, redirectUri } = await awaitAuthorizationCode((uri) => {
    const client = new google.auth.OAuth2(config.google.client_id, config.google.client_secret, uri);
    return client.generateAuthUrl({
      access_type: "offline",
      scope: SCOPES,
      prompt: "consent",
      state
    });
  }, state);

  const oauth2Client = new google.auth.OAuth2(config.google.client_id, config.google.client_secret, redirectUri);
  const tokenResponse = await oauth2Client.getToken(code);

  const accessToken = tokenResponse.tokens.access_token ?? "";
  const refreshToken = tokenResponse.tokens.refresh_token ?? config.google.refresh_token;

  if (accessToken.trim().length === 0 || refreshToken.trim().length === 0) {
    throw new Error(
      "Google did not return both an access and a refresh token. Revoke the app at " +
        "https://myaccount.google.com/permissions and retry so the consent screen reissues a refresh token."
    );
  }

  writeTokens({ accessToken, refreshToken, expiryDate: tokenResponse.tokens.expiry_date }, redirectUri);
  console.log(`\nTokens saved to ${getConfigPath()}`);
  console.log("Scope granted: gmail.modify (read, send, label, archive, trash).");
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`setup-auth failed: ${message}`);
  process.exit(1);
});
