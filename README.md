# mcp-media-router

Remote MCP server that routes image and video generation through **OpenRouter**
and tracks usage (tokens and dollars) in a local SQLite database. Designed to
run on Railway and connect to Claude Desktop / Cowork / Claude.ai over
Streamable HTTP.

## Tools exposed

| Tool                | What it does                                                   |
| ------------------- | -------------------------------------------------------------- |
| `generate_image`    | Image from text via OpenRouter (GPT-5.4, Nano Banana 2/Pro)    |
| `generate_video`    | Video from text via OpenRouter (Kling 3.0, Seedance 2.0, Veo 3.1 family) |
| `get_usage_stats`   | Cumulative tokens + USD spend, optionally filtered/grouped     |

## Models available

### Image (token-based pricing)

| Slug                                          | Notes                                |
| --------------------------------------------- | ------------------------------------ |
| `openai/gpt-5.4-image-2`                      | Top quality, $8/M in + $15/M out + $30/M image-out |
| `google/gemini-3-pro-image-preview`           | Nano Banana Pro, $2/M + $12/M       |
| `google/gemini-3.1-flash-image-preview`       | Nano Banana 2, $0.50/M + $3/M — cheapest |

### Video (per-second pricing)

| Slug                            | With audio              | Without audio           |
| ------------------------------- | ----------------------- | ----------------------- |
| `google/veo-3.1`                | from $0.40/sec          | from $0.30/sec          |
| `google/veo-3.1-fast`           | 720p $0.10 / 1080p $0.12 / 4K $0.30 | $0.08 / $0.10 / $0.25 |
| `google/veo-3.1-lite`           | 720p $0.05 / 1080p $0.08 | 720p $0.03 / 1080p $0.05 |
| `kwaivgi/kling-v3.0-pro`        | $0.168/sec              | $0.112/sec              |
| `kwaivgi/kling-v3.0-std`        | $0.126/sec              | $0.084/sec              |
| `bytedance/seedance-2.0`        | 480p $0.067 / 720p $0.151 / 1080p $0.340 | same |

5-second 1080p Kling 3.0 Pro = ~$0.84. 5-second 1080p Veo 3.1 Lite = ~$0.40.

## Local run

```bash
cd mcp-openai-images
npm install
cp .env.example .env       # then fill in OPENROUTER_API_KEY + MCP_AUTH_TOKEN
npm run dev
```

Strong bearer token:

```bash
openssl rand -hex 32
```

Health check:

```bash
curl http://localhost:3000/healthz
```

## Deploy to Railway

1. Push the project to GitHub.
2. Railway dashboard → **New Project** → **Deploy from GitHub repo** → pick the repo.
3. In **Variables**, set:
   - `OPENROUTER_API_KEY` — from <https://openrouter.ai/settings/keys>
   - `MCP_AUTH_TOKEN` — output of `openssl rand -hex 32`
   - (optional) `DEFAULT_IMAGE_MODEL`, `DEFAULT_VIDEO_MODEL`
   - (optional) `USAGE_DB_PATH=/data/usage.db`
4. **Settings → Networking → Generate Domain** to expose `https://<your>.up.railway.app`.
5. **Settings → Volumes → New Volume** — mount at `/data` so the usage DB persists across redeploys (~$1/month). If you skip this, stats reset on every deploy.
6. Verify: `curl https://<your>.up.railway.app/healthz`.

The MCP endpoint is then `https://<your>.up.railway.app/mcp`.

## Connect from Claude / Cowork

For Claude Desktop, bridge with [`mcp-remote`](https://www.npmjs.com/package/mcp-remote):

```json
{
  "mcpServers": {
    "media-router": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://<your-domain>/mcp",
        "--header",
        "Authorization:Bearer ${MCP_AUTH_TOKEN}"
      ],
      "env": { "MCP_AUTH_TOKEN": "paste-your-token-here" }
    }
  }
}
```

For Claude.ai / Cowork Custom Connectors: paste the URL and bearer token directly.

## Usage examples

> Generate a hyperrealistic image of a cat astronaut floating above the moon.

Claude picks the cheapest suitable model (likely Nano Banana 2 — $0.04 per
image) and `generate_image` returns the PNG inline.

> Make a cinematic 5-second clip of waves crashing on a black-sand beach,
> Kling Pro quality.

Claude calls `generate_video` with `kwaivgi/kling-v3.0-pro`; the tool polls the
async job (~1–6 minutes) and returns the MP4.

> How much have I spent this month?

`get_usage_stats` returns a per-model breakdown of tokens and dollars.

## Cost transparency

Every call writes a row to `usage.db` with: timestamp, tool, model, token
counts, USD cost, duration, status. When OpenRouter's response includes a
`usage.cost` field (most models do) the server stores that exact value;
otherwise it estimates from the pricing tables in `src/openrouter.ts`.

To inspect raw history with the SQLite CLI:

```bash
sqlite3 /data/usage.db
> SELECT timestamp, model, total_tokens, cost_usd FROM usage ORDER BY id DESC LIMIT 20;
```

## Going from static token → OAuth later

Discovery stubs are in `src/auth.ts`. To switch:

1. Pick an IdP (Clerk, WorkOS, Auth0) or implement OAuth 2.1 yourself.
2. Set `ENABLE_OAUTH=true`.
3. Edit `authorization_endpoint` / `token_endpoint` in `mountOAuthMetadata`.
4. Fill in token validation in `authMiddleware`.
