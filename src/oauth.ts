import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";

/**
 * Minimal OAuth 2.1 + PKCE for MCP clients (Claude.ai, Cowork, mcp-remote).
 *
 * The "user" of this auth flow is whoever holds the static MCP_AUTH_TOKEN.
 * GET /authorize shows a tiny HTML form; the user pastes the token there.
 * The server then issues a one-time authorization code, which the MCP client
 * exchanges at /token for a Bearer access token (valid 30 days).
 *
 * Issued access tokens live in memory only — a redeploy resets the set and
 * MCP clients will have to re-authorize. Good enough for a personal server;
 * upgrade to SQLite/Redis if you need horizontal scale or zero-friction
 * redeploys.
 */

const STATIC_TOKEN = process.env.MCP_AUTH_TOKEN ?? "";
const ACCESS_TOKEN_TTL_SEC = 60 * 60 * 24 * 30; // 30 days
const CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes

interface PendingCode {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  expires_at: number;
}

const pendingCodes = new Map<string, PendingCode>();
const accessTokens = new Map<string, { expires_at: number }>();

// Reap expired entries every minute
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of pendingCodes) if (v.expires_at < now) pendingCodes.delete(k);
  for (const [k, v] of accessTokens) if (v.expires_at < now) accessTokens.delete(k);
}, 60_000).unref();

export function isValidOAuthToken(token: string): boolean {
  const entry = accessTokens.get(token);
  if (!entry) return false;
  if (entry.expires_at < Date.now()) {
    accessTokens.delete(token);
    return false;
  }
  return true;
}

function publicBaseUrl(req: Request): string {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/$/, "");
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  // Honour x-forwarded-proto when running behind a proxy
  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0] ?? req.protocol;
  return `${proto}://${req.get("host")}`;
}

export function mountOAuth(app: Express): void {
  // Form body parsing for OAuth POSTs only
  const form = express.urlencoded({ extended: true });

  // ---- Discovery ----
  // RFC 9728 says clients SHOULD use the `resource_metadata` parameter from
  // WWW-Authenticate, but some clients construct the path by convention
  // (resource + /.well-known/oauth-protected-resource). We serve it at both
  // root AND under /mcp/ to satisfy either approach.
  const protectedResource = (req: Request, res: Response) => {
    const base = publicBaseUrl(req);
    res.json({
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ["header"],
      resource_documentation: `${base}/`,
      scopes_supported: ["mcp"],
    });
  };
  app.get("/.well-known/oauth-protected-resource", protectedResource);
  app.get("/mcp/.well-known/oauth-protected-resource", protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

  const authorizationServer = (req: Request, res: Response) => {
    const base = publicBaseUrl(req);
    res.json({
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: ["mcp"],
      service_documentation: `${base}/`,
    });
  };
  app.get("/.well-known/oauth-authorization-server", authorizationServer);
  app.get("/.well-known/openid-configuration", authorizationServer);

  // ---- Dynamic Client Registration (RFC 7591) ----
  // We're a public registration endpoint: anyone may register, and we issue
  // a fresh client_id. The response MUST echo the client's submitted metadata
  // back per RFC 7591 §3.2.1 — otherwise some clients (Claude.ai) treat the
  // registration as failed and bail out of the OAuth flow.
  app.post("/register", express.json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const clientId = `mcp-${randomBytes(8).toString("hex")}`;
    const issuedAt = Math.floor(Date.now() / 1000);

    console.log(`[register] payload=${JSON.stringify(body).slice(0, 300)}`);

    res.json({
      // Required identity
      client_id: clientId,
      client_id_issued_at: issuedAt,
      // Public client — no secret. RFC 7591 says omit client_secret, but
      // some implementations want client_secret_expires_at: 0 to confirm.
      client_secret_expires_at: 0,
      // Echo client-supplied metadata, with safe fallbacks
      redirect_uris: body.redirect_uris ?? [],
      client_name: body.client_name ?? "MCP Client",
      grant_types: body.grant_types ?? ["authorization_code", "refresh_token"],
      response_types: body.response_types ?? ["code"],
      token_endpoint_auth_method: body.token_endpoint_auth_method ?? "none",
      scope: body.scope ?? "mcp",
      // Software metadata (optional but harmless)
      software_id: body.software_id,
      software_version: body.software_version,
    });
  });

  // ---- Authorization endpoint ----
  app.get("/authorize", (req, res) => {
    const q = req.query;
    if (q.response_type !== "code") {
      return res.status(400).type("text/plain").send("Only response_type=code is supported");
    }
    if (!q.redirect_uri || !q.code_challenge || q.code_challenge_method !== "S256") {
      return res
        .status(400)
        .type("text/plain")
        .send("Missing or invalid PKCE params (need redirect_uri, code_challenge, code_challenge_method=S256)");
    }
    res.type("text/html").send(authorizeFormHtml(q));
  });

  app.post("/authorize", form, (req, res) => {
    const b = req.body as Record<string, string | undefined>;
    if (!b.token || !STATIC_TOKEN || !constantTimeEqual(b.token, STATIC_TOKEN)) {
      return res.status(403).type("text/html").send(errorHtml("Invalid token", b));
    }
    if (!b.redirect_uri || !b.code_challenge) {
      return res.status(400).type("text/plain").send("Missing PKCE params");
    }

    const code = randomBytes(24).toString("base64url");
    pendingCodes.set(code, {
      client_id: b.client_id ?? "",
      redirect_uri: b.redirect_uri,
      code_challenge: b.code_challenge,
      code_challenge_method: b.code_challenge_method ?? "S256",
      expires_at: Date.now() + CODE_TTL_MS,
    });

    const url = new URL(b.redirect_uri);
    url.searchParams.set("code", code);
    if (b.state) url.searchParams.set("state", b.state);
    res.redirect(url.toString());
  });

  // ---- Token endpoint ----
  app.post("/token", form, (req, res) => {
    const b = req.body as Record<string, string | undefined>;
    if (b.grant_type !== "authorization_code") {
      return res.status(400).json({ error: "unsupported_grant_type" });
    }
    if (!b.code || !b.code_verifier || !b.redirect_uri) {
      return res.status(400).json({
        error: "invalid_request",
        error_description: "code, code_verifier and redirect_uri are required",
      });
    }
    const pending = pendingCodes.get(b.code);
    if (!pending) {
      return res.status(400).json({ error: "invalid_grant", error_description: "Unknown code" });
    }
    pendingCodes.delete(b.code); // single-use regardless of outcome
    if (pending.expires_at < Date.now()) {
      return res.status(400).json({ error: "invalid_grant", error_description: "Code expired" });
    }
    if (pending.redirect_uri !== b.redirect_uri) {
      return res.status(400).json({ error: "invalid_grant", error_description: "redirect_uri mismatch" });
    }

    // PKCE: SHA-256(code_verifier) base64url-encoded must equal stored code_challenge
    const expectedChallenge = createHash("sha256").update(b.code_verifier).digest("base64url");
    if (expectedChallenge !== pending.code_challenge) {
      return res.status(400).json({ error: "invalid_grant", error_description: "PKCE verifier mismatch" });
    }

    const accessToken = randomBytes(32).toString("base64url");
    accessTokens.set(accessToken, {
      expires_at: Date.now() + ACCESS_TOKEN_TTL_SEC * 1000,
    });

    res.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      scope: "mcp",
    });
  });
}

// ---- HTML helpers ----

function authorizeFormHtml(q: Record<string, unknown>): string {
  const h = (k: string) => esc(String(q[k] ?? ""));
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Authorize · mcp-media-router</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
         background: #0d1117; color: #e6edf3; min-height: 100vh;
         display: flex; align-items: center; justify-content: center; padding: 24px; margin: 0; }
  .card { background: #161b22; border: 1px solid #30363d; border-radius: 10px;
          padding: 28px; max-width: 440px; width: 100%; }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { color: #8b949e; line-height: 1.5; margin: 0 0 20px; font-size: 14px; }
  label { display: block; font-size: 12px; color: #c9d1d9; margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.5px; }
  input[type="password"] { width: 100%; padding: 10px 12px; background: #0d1117;
         border: 1px solid #30363d; border-radius: 6px; color: #e6edf3;
         font-family: ui-monospace, SFMono-Regular, monospace; font-size: 13px; }
  input[type="password"]:focus { border-color: #58a6ff; outline: none; }
  button { width: 100%; margin-top: 16px; padding: 10px; background: #238636;
           color: white; border: none; border-radius: 6px; cursor: pointer;
           font-size: 14px; font-weight: 600; }
  button:hover { background: #2ea043; }
  .meta { font-size: 11px; color: #6e7681; margin-top: 20px; line-height: 1.5; }
  .client { background: #0d1117; padding: 8px 10px; border-radius: 6px; word-break: break-all; }
</style>
</head>
<body>
<div class="card">
  <h1>Authorize MCP Media Router</h1>
  <p>An MCP client wants to connect. Paste your <code>MCP_AUTH_TOKEN</code> to grant access.</p>
  <form method="POST" action="/authorize" autocomplete="off">
    <label for="token">Auth Token</label>
    <input type="password" id="token" name="token" autofocus required />
    <input type="hidden" name="response_type" value="${h("response_type")}" />
    <input type="hidden" name="client_id" value="${h("client_id")}" />
    <input type="hidden" name="redirect_uri" value="${h("redirect_uri")}" />
    <input type="hidden" name="code_challenge" value="${h("code_challenge")}" />
    <input type="hidden" name="code_challenge_method" value="${h("code_challenge_method")}" />
    <input type="hidden" name="state" value="${h("state")}" />
    <button type="submit">Authorize</button>
  </form>
  <div class="meta">
    Redirecting to:<br />
    <span class="client">${h("redirect_uri")}</span>
  </div>
</div>
</body>
</html>`;
}

function errorHtml(message: string, b: Record<string, string | undefined>): string {
  return `<!DOCTYPE html>
<html><head><title>Authorization failed</title>
<style>body{font-family:system-ui;background:#0d1117;color:#e6edf3;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;}
.box{background:#161b22;border:1px solid #f85149;padding:24px;border-radius:8px;max-width:400px;}
a{color:#58a6ff;}</style>
</head><body><div class="box">
<h2 style="margin-top:0">${esc(message)}</h2>
<p>The token you entered doesn't match the server's MCP_AUTH_TOKEN.</p>
<p><a href="javascript:history.back()">← Try again</a></p>
</div></body></html>`;
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function constantTimeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}
