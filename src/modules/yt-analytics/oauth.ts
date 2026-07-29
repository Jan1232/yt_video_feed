import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { google } from "googleapis";
import { ProxyAgent, setGlobalDispatcher } from "undici";
import { getEnv, PROJECT_ROOT } from "../../config.js";
import { getLogger } from "../../logger.js";

const SCOPES = [
  "https://www.googleapis.com/auth/yt-analytics.readonly",
  "https://www.googleapis.com/auth/youtube.readonly",
];

export interface YoutubeOauthTokens {
  access_token?: string;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
  expiry_date?: number;
}

export interface YoutubeClientSecrets {
  client_id: string;
  client_secret: string;
  redirect_uri: string;
}

function ensureProxy(): void {
  const env = getEnv();
  const proxy = env.openclawProxyUrl || env.httpProxy;
  if (proxy) {
    setGlobalDispatcher(new ProxyAgent(proxy));
  }
}

export function getYoutubeClientSecrets(): YoutubeClientSecrets {
  const clientId = process.env.GOOGLE_CLIENT_ID ?? "";
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET ?? "";
  const redirectUri =
    process.env.GOOGLE_OAUTH_REDIRECT_URI ?? "http://127.0.0.1:8765/oauth2callback";
  if (!clientId || !clientSecret) {
    throw new Error(
      "Нужны GOOGLE_CLIENT_ID и GOOGLE_CLIENT_SECRET в .env (OAuth Desktop/Web client из Google Cloud).",
    );
  }
  return { client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri };
}

export function tokensPath(): string {
  return getEnv().youtubeOauthTokensPath;
}

export function loadTokens(): YoutubeOauthTokens | null {
  const path = tokensPath();
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as YoutubeOauthTokens;
}

export function saveTokens(tokens: YoutubeOauthTokens): void {
  const path = tokensPath();
  mkdirSync(dirname(path), { recursive: true });
  const prev = loadTokens() ?? {};
  const merged = { ...prev, ...tokens };
  // не затирать refresh_token если Google не прислал новый
  if (!merged.refresh_token && prev.refresh_token) {
    merged.refresh_token = prev.refresh_token;
  }
  writeFileSync(path, JSON.stringify(merged, null, 2), { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}

export function createOAuth2Client() {
  ensureProxy();
  const secrets = getYoutubeClientSecrets();
  return new google.auth.OAuth2(secrets.client_id, secrets.client_secret, secrets.redirect_uri);
}

export function getAuthUrl(): string {
  const client = createOAuth2Client();
  return client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: SCOPES,
  });
}

export async function exchangeAuthCode(code: string): Promise<YoutubeOauthTokens> {
  const log = getLogger("yt-oauth");
  const client = createOAuth2Client();
  const { tokens } = await client.getToken(code.trim());
  saveTokens(tokens as YoutubeOauthTokens);
  log.info({ hasRefresh: Boolean(tokens.refresh_token) }, "youtube oauth tokens saved");
  return tokens as YoutubeOauthTokens;
}

/** OAuth2 client с авто-refresh и сохранением токенов. */
export async function getAuthorizedClient() {
  const tokens = loadTokens();
  if (!tokens?.refresh_token && !tokens?.access_token) {
    throw new Error(
      "Нет YouTube OAuth токенов. Сначала: npx tsx src/cli.ts youtube-auth-url → youtube-auth-code <code>",
    );
  }
  const client = createOAuth2Client();
  client.setCredentials(tokens);
  client.on("tokens", (t) => {
    saveTokens(t as YoutubeOauthTokens);
  });
  return client;
}

export function oauthStatus(): {
  configured_secrets: boolean;
  tokens_file: string;
  tokens_exist: boolean;
  has_refresh_token: boolean;
  project_root: string;
} {
  return {
    configured_secrets: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    tokens_file: tokensPath(),
    tokens_exist: existsSync(tokensPath()),
    has_refresh_token: Boolean(loadTokens()?.refresh_token),
    project_root: PROJECT_ROOT,
  };
}
