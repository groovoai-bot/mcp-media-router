import type { Express, NextFunction, Request, Response } from "express";

/**
 * Auth strategy:
 *  1. Static Bearer token (MCP_AUTH_TOKEN env var). Sufficient for personal use.
 *  2. OAuth 2.1 stubs (ENABLE_OAUTH=true) — discovery endpoints respond with
 *     skeleton metadata so you can wire up a real authorization server later
 *     (Clerk, WorkOS, Auth0, or a custom one). Until you do, treat OAuth as
 *     "not yet implemented" — the static token is what actually protects /mcp.
 *
 * Why two layers: MCP clients increasingly prefer OAuth, but a single secret
 * gets you running today without standing up an IdP.
 */

const STATIC_TOKEN = process.env.MCP_AUTH_TOKEN;
const OAUTH_ENABLED = process.env.ENABLE_OAUTH === "true";

if (!STATIC_TOKEN && !OAUTH_ENABLED) {
  console.error(
    "FATAL: neither MCP_AUTH_TOKEN nor ENABLE_OAUTH is set — refusing to start an unprotected server."
  );
  process.exit(1);
}

export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  const header = req.header("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    sendUnauthorized(res, "missing_token", "Authorization: Bearer <token> required");
    return;
  }
  const token = match[1].trim();

  // 1) Static bearer
  if (STATIC_TOKEN && timingSafeEqual(token, STATIC_TOKEN)) {
    next();
    return;
  }

  // 2) OAuth path — not yet implemented. Plug in a JWT/introspection check here.
  if (OAUTH_ENABLED) {
    // TODO: validate `token` against your OAuth authorization server
    // (e.g. verify JWT signature against JWKS, or call /introspect).
    // For now we explicitly reject so nobody slips through.
    sendUnauthorized(res, "oauth_not_configured", "OAuth validation not wired up yet");
    return;
  }

  sendUnauthorized(res, "invalid_token", "Token is not valid");
}

/**
 * Mount OAuth 2.1 discovery endpoints. These are no-ops unless ENABLE_OAUTH=true.
 * When you do enable OAuth, fill in `authorization_endpoint` and `token_endpoint`
 * with your IdP's URLs (or your own implementation).
 */
export function mountOAuthMetadata(app: Express): void {
  if (!OAUTH_ENABLED) return;

  const baseUrl = publicBaseUrl();

  // Protected resource metadata — RFC 9728
  app.get("/.well-known/oauth-protected-resource", (_req, res) => {
    res.json({
      resource: `${baseUrl}/mcp`,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ["header"],
      resource_documentation: `${baseUrl}/`,
    });
  });

  // Authorization server metadata — RFC 8414
  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.json({
      issuer: baseUrl,
      // TODO: replace these with real endpoints once you pick an IdP.
      authorization_endpoint: `${baseUrl}/oauth/authorize`,
      token_endpoint: `${baseUrl}/oauth/token`,
      registration_endpoint: `${baseUrl}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
    });
  });
}

function publicBaseUrl(): string {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/$/, "");
  // Railway exposes RAILWAY_PUBLIC_DOMAIN like "myservice.up.railway.app"
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return `http://localhost:${process.env.PORT ?? 3000}`;
}

function sendUnauthorized(res: Response, error: string, description: string): void {
  res
    .status(401)
    .set(
      "WWW-Authenticate",
      `Bearer error="${error}", error_description="${description}"`
    )
    .json({ error, error_description: description });
}

// Constant-time comparison to avoid token-length leaks via timing.
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
