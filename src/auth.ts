import type { NextFunction, Request, Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { isValidOAuthToken } from "./oauth.js";

/**
 * Auth strategy for /mcp:
 *   1) Static Bearer token (MCP_AUTH_TOKEN env var) — handy for curl / mcp-remote / scripts.
 *   2) OAuth-issued Bearer tokens — minted by src/oauth.ts after the user
 *      pasted MCP_AUTH_TOKEN into the /authorize form. This is the path
 *      Claude.ai / Cowork's Custom Connector uses.
 *
 * On 401 we always advertise the OAuth discovery endpoint via the
 * `WWW-Authenticate: Bearer ... resource_metadata="..."` header (RFC 9728),
 * so MCP clients know where to go for OAuth without prior knowledge.
 */

const STATIC_TOKEN = process.env.MCP_AUTH_TOKEN;

if (!STATIC_TOKEN) {
  console.error(
    "FATAL: MCP_AUTH_TOKEN is not set — refusing to start an unprotected server."
  );
  process.exit(1);
}

function publicBaseUrl(req: Request): string {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/$/, "");
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0] ?? req.protocol;
  return `${proto}://${req.get("host")}`;
}

export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  const header = req.header("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    sendUnauthorized(req, res, "missing_token", "Authorization: Bearer <token> required");
    return;
  }
  const token = match[1].trim();

  if (STATIC_TOKEN && safeEqual(token, STATIC_TOKEN)) {
    next();
    return;
  }
  if (isValidOAuthToken(token)) {
    next();
    return;
  }
  sendUnauthorized(req, res, "invalid_token", "Token is not valid");
}

function sendUnauthorized(req: Request, res: Response, error: string, description: string): void {
  const base = publicBaseUrl(req);
  const resourceMetadata = `${base}/.well-known/oauth-protected-resource`;
  res
    .status(401)
    .set(
      "WWW-Authenticate",
      `Bearer realm="mcp", error="${error}", error_description="${description}", resource_metadata="${resourceMetadata}"`
    )
    .json({
      error,
      error_description: description,
      resource_metadata: resourceMetadata,
    });
}

function safeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}
