import { readFileSync, writeFileSync } from "node:fs";
import { google } from "googleapis";
import type { OAuth2Client } from "google-auth-library";
import type { AppConfig } from "./types.js";
import { getConfigPath } from "./config.js";
import { logger } from "./logger.js";

/**
 * Persist refreshed tokens back to config.json without exposing secrets in logs.
 * @param config Current in-memory config object.
 * @param authTokens Newly issued token payload.
 * @returns Void.
 */
function persistTokens(
  config: AppConfig,
  authTokens: {
    access_token?: string | null;
    refresh_token?: string | null;
    expiry_date?: number | null;
  }
): void {
  const configPath = getConfigPath();
  const rawConfig = readFileSync(configPath, "utf-8");
  const diskConfig = JSON.parse(rawConfig) as AppConfig;

  if (typeof authTokens.access_token === "string" && authTokens.access_token.length > 0) {
    diskConfig.google.access_token = authTokens.access_token;
    config.google.access_token = authTokens.access_token;
  }

  if (typeof authTokens.refresh_token === "string" && authTokens.refresh_token.length > 0) {
    diskConfig.google.refresh_token = authTokens.refresh_token;
    config.google.refresh_token = authTokens.refresh_token;
  }

  if (typeof authTokens.expiry_date === "number" && Number.isFinite(authTokens.expiry_date)) {
    const iso = new Date(authTokens.expiry_date).toISOString();
    diskConfig.google.token_expiry = iso;
    config.google.token_expiry = iso;
  }

  writeFileSync(configPath, `${JSON.stringify(diskConfig, null, 2)}\n`, "utf-8");
}

/**
 * Create an OAuth2 client and ensure usable credentials are available.
 * @param config Validated app configuration.
 * @returns Authenticated OAuth2 client.
 */
export async function getAuthClient(config: AppConfig): Promise<OAuth2Client> {
  const oauth2Client = new google.auth.OAuth2(
    config.google.client_id,
    config.google.client_secret,
    config.google.redirect_uri
  );

  const expiryDate = config.google.token_expiry ? Date.parse(config.google.token_expiry) : undefined;

  oauth2Client.setCredentials({
    access_token: config.google.access_token || undefined,
    refresh_token: config.google.refresh_token || undefined,
    expiry_date: Number.isFinite(expiryDate) ? expiryDate : undefined
  });

  oauth2Client.on("tokens", (tokens) => {
    try {
      persistTokens(config, {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expiry_date: tokens.expiry_date
      });
      logger.info("[AUTH] Token refreshed, saved to config.json");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`[AUTH] Failed to persist refreshed token: ${message}`);
    }
  });

  const accessTokenMissing = config.google.access_token.trim().length === 0;
  const refreshTokenMissing = config.google.refresh_token.trim().length === 0;

  if (accessTokenMissing && refreshTokenMissing) {
    throw new Error("No tokens found in config.json. Run 'npm run setup-auth' first.");
  }

  if (accessTokenMissing && !refreshTokenMissing) {
    await oauth2Client.getAccessToken();
  }

  return oauth2Client;
}
