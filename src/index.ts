import express, { type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { authMiddleware } from "./auth.js";
import { mountOAuth } from "./oauth.js";
import {
  generateImage,
  generateVideo,
  IMAGE_MODEL_PRICING,
  VIDEO_MODEL_PRICING,
} from "./openrouter.js";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { listRecentGenerations, queryStats, recordUsage } from "./stats.js";
import { MEDIA_DIR, isSafeMediaFilename, saveMediaFromBase64 } from "./media.js";

// ---------- Config ----------
const PORT = Number(process.env.PORT ?? 3000);
const DEFAULT_IMAGE_MODEL =
  process.env.DEFAULT_IMAGE_MODEL ?? "google/gemini-3.1-flash-image-preview";
const DEFAULT_VIDEO_MODEL =
  process.env.DEFAULT_VIDEO_MODEL ?? "kwaivgi/kling-v3.0-pro";

const IMAGE_MODELS = Object.keys(IMAGE_MODEL_PRICING) as [string, ...string[]];
const VIDEO_MODELS = Object.keys(VIDEO_MODEL_PRICING) as [string, ...string[]];

// ---------- MCP server factory ----------
function buildMcpServer(): McpServer {
  const server = new McpServer(
    { name: "mcp-media-router", version: "0.2.0" },
    { capabilities: { tools: {} } }
  );

  // ----- generate_image -----
  server.registerTool(
    "generate_image",
    {
      title: "Generate image via OpenRouter",
      description:
        "Generate an image from a text prompt using a top-tier model via OpenRouter. " +
        "Pick the model based on the task: " +
        "openai/gpt-5.4-image-2 (highest quality, ~$0.04 per image), " +
        "google/gemini-3-pro-image-preview (Nano Banana Pro, best for text-in-image), " +
        "google/gemini-3.1-flash-image-preview (Nano Banana 2, fastest & cheapest). " +
        "Returns base64 PNG plus a short text note with the cost.",
      inputSchema: {
        prompt: z.string().min(1).max(8000).describe("Description of the image to generate."),
        model: z
          .enum(IMAGE_MODELS)
          .optional()
          .describe(`Model slug. Default: ${DEFAULT_IMAGE_MODEL}.`),
        size: z
          .enum(["1024x1024", "1024x1536", "1536x1024", "16:9", "9:16", "1:1", "4:3", "3:4"])
          .optional()
          .describe("Pixel size or aspect ratio. Default: model's default."),
      },
    },
    async ({ prompt, model, size }) => {
      const chosen = model ?? DEFAULT_IMAGE_MODEL;
      const startedAt = Date.now();
      try {
        const result = await generateImage({ model: chosen, prompt, size });
        const saved = saveMediaFromBase64(result.b64, result.mimeType);
        recordUsage({
          tool: "generate_image",
          model: chosen,
          prompt,
          prompt_tokens: result.prompt_tokens,
          completion_tokens: result.completion_tokens,
          image_tokens: result.image_tokens,
          cost_usd: result.cost_usd,
          duration_ms: Date.now() - startedAt,
          status: "ok",
          media_path: saved.filename,
          media_mime: result.mimeType,
          metadata: { size, size_bytes: saved.size },
        });
        return {
          content: [
            { type: "image", data: result.b64, mimeType: result.mimeType },
            {
              type: "text",
              text:
                `Generated with ${chosen}` +
                (size ? ` (${size})` : "") +
                ` — cost ~$${result.cost_usd.toFixed(4)} ` +
                `(${result.prompt_tokens} in + ${result.completion_tokens + result.image_tokens} out tokens).`,
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        recordUsage({
          tool: "generate_image",
          model: chosen,
          cost_usd: 0,
          duration_ms: Date.now() - startedAt,
          status: "error",
          metadata: { error: message, size },
        });
        return {
          isError: true,
          content: [{ type: "text", text: `Image generation failed: ${message}` }],
        };
      }
    }
  );

  // ----- generate_video -----
  server.registerTool(
    "generate_video",
    {
      title: "Generate video via OpenRouter",
      description:
        "Generate a short video (5–8s) from a text prompt. Top models, all via OpenRouter:\n" +
        " - google/veo-3.1            highest quality (from $0.40/sec)\n" +
        " - google/veo-3.1-fast       balanced ($0.10–0.30/sec)\n" +
        " - google/veo-3.1-lite       cheapest with audio ($0.05/sec)\n" +
        " - kwaivgi/kling-v3.0-pro    cinematic motion ($0.168/sec)\n" +
        " - kwaivgi/kling-v3.0-std    cheaper Kling ($0.126/sec)\n" +
        " - bytedance/seedance-2.0    strong physics ($0.06–0.34/sec)\n" +
        "Tool blocks while polling the async job (typically 1–6 min). " +
        "Returns MP4 as an embedded base64 resource.",
      inputSchema: {
        prompt: z.string().min(1).max(8000).describe("Description of the video to generate."),
        model: z
          .enum(VIDEO_MODELS)
          .optional()
          .describe(`Model slug. Default: ${DEFAULT_VIDEO_MODEL}.`),
        duration_seconds: z
          .number()
          .int()
          .min(4)
          .max(20)
          .optional()
          .describe("Clip length in seconds. Default: 5."),
        resolution: z
          .enum(["480p", "720p", "1080p", "4k"])
          .optional()
          .describe("Output resolution. Defaults vary by model."),
        audio: z
          .boolean()
          .optional()
          .describe("Include synchronized audio (cheaper without). Default: true."),
        aspect_ratio: z
          .enum(["16:9", "9:16"])
          .optional()
          .describe("Aspect ratio. Default: 16:9."),
      },
    },
    async ({ prompt, model, duration_seconds, resolution, audio, aspect_ratio }) => {
      const chosen = model ?? DEFAULT_VIDEO_MODEL;
      const startedAt = Date.now();
      try {
        const result = await generateVideo({
          model: chosen,
          prompt,
          duration_seconds,
          resolution,
          audio,
          aspect_ratio,
        });
        const sizeMb = (Buffer.byteLength(result.b64, "base64") / (1024 * 1024)).toFixed(2);
        const saved = saveMediaFromBase64(result.b64, result.mimeType);
        recordUsage({
          tool: "generate_video",
          model: chosen,
          prompt,
          cost_usd: result.cost_usd,
          duration_ms: Date.now() - startedAt,
          status: "ok",
          media_path: saved.filename,
          media_mime: result.mimeType,
          metadata: {
            duration_seconds: result.duration_seconds,
            resolution,
            audio,
            size_mb: sizeMb,
          },
        });
        return {
          content: [
            {
              type: "text",
              text:
                `Generated with ${chosen} ` +
                `(${result.duration_seconds}s, ${resolution ?? "default"}, ` +
                `audio=${audio ?? true}) — ${sizeMb} MB, ~$${result.cost_usd.toFixed(4)}.`,
            },
            {
              type: "resource",
              resource: {
                uri: `openrouter-video://${chosen}/${Date.now()}.mp4`,
                mimeType: result.mimeType,
                blob: result.b64,
              },
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        recordUsage({
          tool: "generate_video",
          model: chosen,
          cost_usd: 0,
          duration_ms: Date.now() - startedAt,
          status: "error",
          metadata: { error: message, duration_seconds, resolution, audio },
        });
        return {
          isError: true,
          content: [{ type: "text", text: `Video generation failed: ${message}` }],
        };
      }
    }
  );

  // ----- list_recent_generations -----
  server.registerTool(
    "list_recent_generations",
    {
      title: "List recent generations",
      description:
        "Return the most recent image and video generations with public URLs " +
        "so they can be embedded into a gallery widget. Each item includes the " +
        "prompt, model, cost, timestamp, and a direct URL to the media file.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of items. Default: 30."),
      },
    },
    async ({ limit }) => {
      const baseUrl =
        (process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "") ||
        (process.env.RAILWAY_PUBLIC_DOMAIN
          ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
          : "");

      // Cowork artifacts can't fetch external URLs (their sandbox blocks all
      // network except whitelisted CDNs). So we inline media as base64 so the
      // artifact can render via data: URLs. Generous caps so even 2K/4K outputs
      // from Nano Banana Pro / GPT-5.4 Image 2 pass through. Base64 inflates
      // the byte count by ~33%, so a 50 MB image becomes a ~67 MB JSON string —
      // heavy but well within JSON-RPC transport limits.
      const MAX_INLINE_IMAGE_BYTES = 50 * 1024 * 1024;
      const MAX_INLINE_VIDEO_BYTES = 50 * 1024 * 1024;

      const rows = listRecentGenerations(limit ?? 20).map((r) => {
        let media_b64: string | null = null;
        let file_size: number | null = null;
        let file_missing = false;

        if (r.media_path) {
          try {
            const full = join(MEDIA_DIR, r.media_path);
            const st = statSync(full);
            file_size = st.size;
            const cap =
              r.tool === "generate_video"
                ? MAX_INLINE_VIDEO_BYTES
                : MAX_INLINE_IMAGE_BYTES;
            if (st.size <= cap) {
              media_b64 = readFileSync(full).toString("base64");
            }
          } catch {
            file_missing = true;
          }
        }

        return {
          id: r.id,
          timestamp: r.timestamp,
          tool: r.tool,
          model: r.model,
          prompt: r.prompt,
          cost_usd: r.cost_usd,
          duration_ms: r.duration_ms,
          media_url: r.media_path ? `${baseUrl}/media/${r.media_path}` : null,
          media_mime: r.media_mime,
          media_b64,
          media_size_bytes: file_size,
          file_missing,
        };
      });

      const totals = queryStats({ group_by: "none" }).totals;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                generations: rows,
                summary: {
                  total_calls: totals.calls,
                  total_cost_usd: totals.cost_usd,
                  total_tokens: totals.total_tokens,
                },
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ----- get_usage_stats -----
  server.registerTool(
    "get_usage_stats",
    {
      title: "Get usage statistics",
      description:
        "Return cumulative usage stats — total tokens spent and total cost in USD. " +
        "Can be filtered by date range and grouped by model, tool, or day.",
      inputSchema: {
        since: z
          .string()
          .optional()
          .describe("Lower bound (ISO 8601, e.g. '2026-05-01T00:00:00Z')."),
        until: z
          .string()
          .optional()
          .describe("Upper bound (ISO 8601)."),
        group_by: z
          .enum(["model", "tool", "day", "none"])
          .optional()
          .describe("How to bucket rows. Default: model."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe("Max rows to return. Default: 200."),
      },
    },
    async ({ since, until, group_by, limit }) => {
      const result = queryStats({ since, until, group_by, limit });
      const fmt = (n: number) => `$${n.toFixed(4)}`;
      const tbl =
        result.rows.length === 0
          ? "(no usage recorded in this range)"
          : result.rows
              .map(
                (r) =>
                  `  ${r.bucket.padEnd(40)} ${r.calls.toString().padStart(5)} calls   ` +
                  `${r.total_tokens.toString().padStart(10)} tok   ${fmt(r.cost_usd)}`
              )
              .join("\n");
      const summary =
        `Total: ${result.totals.calls} calls, ${result.totals.total_tokens} tokens, ` +
        `${fmt(result.totals.cost_usd)}`;
      const text =
        `Usage stats (group_by=${group_by ?? "model"})\n` +
        (since || until ? `Range: ${since ?? "-∞"} → ${until ?? "now"}\n` : "") +
        `\n${tbl}\n\n${summary}`;

      return {
        content: [
          { type: "text", text },
          // Structured payload so MCP clients can render it themselves
          {
            type: "text",
            text:
              "```json\n" +
              JSON.stringify(result, null, 2) +
              "\n```",
          },
        ],
      };
    }
  );

  return server;
}

// ---------- HTTP layer ----------
const app = express();

// CORS — required so browser-based MCP clients (Claude.ai connector UI)
// can talk to us cross-origin. Permissive on purpose; the actual security
// gate is the OAuth/Bearer auth on /mcp itself.
app.use((req, res, next) => {
  res.set("Access-Control-Allow-Origin", req.header("origin") ?? "*");
  res.set("Access-Control-Allow-Credentials", "true");
  res.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.set(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-Id"
  );
  // Browser-side fetch() can't read these headers unless we expose them
  res.set(
    "Access-Control-Expose-Headers",
    "WWW-Authenticate, Mcp-Session-Id"
  );
  res.set("Access-Control-Max-Age", "86400");
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
});

// Request logger for endpoints involved in MCP / OAuth handshake.
// Helps debug what Claude.ai's connector is actually probing.
app.use((req, _res, next) => {
  const interesting =
    req.path === "/mcp" ||
    req.path === "/register" ||
    req.path === "/authorize" ||
    req.path === "/token" ||
    req.path.startsWith("/.well-known") ||
    req.path.startsWith("/mcp/.well-known");
  if (interesting) {
    console.log(
      `[req] ${req.method} ${req.path} ` +
        `origin=${req.header("origin") ?? "-"} ` +
        `ua=${(req.header("user-agent") ?? "-").slice(0, 60)}`
    );
  }
  next();
});

app.use(express.json({ limit: "2mb" }));

app.get("/healthz", (_req, res) => {
  res.json({ ok: true, service: "mcp-media-router" });
});

// Public media route — UUID-keyed files saved during generation.
// Access is by unguessable filename; this matches what Claude.ai already does
// with its hosted artifact previews. If you ever generate sensitive media,
// upgrade this to a signed URL scheme.
app.get("/media/:filename", (req, res) => {
  const filename = req.params.filename;
  if (!isSafeMediaFilename(filename)) {
    res.status(400).type("text/plain").send("Invalid filename");
    return;
  }
  const full = `${MEDIA_DIR}/${filename}`;
  res.sendFile(full, (err) => {
    if (err) {
      res.status(404).type("text/plain").send("Not found");
    }
  });
});

// Friendly landing page so people who paste the bare URL into a browser
// understand what this server is and where the MCP endpoint lives.
app.get("/", (_req, res) => {
  res.type("text/html").send(`<!DOCTYPE html>
<html><head><title>mcp-media-router</title>
<style>body{font-family:system-ui;background:#0d1117;color:#e6edf3;max-width:560px;margin:60px auto;padding:24px;line-height:1.5}
code{background:#161b22;padding:2px 6px;border-radius:4px;font-size:13px}</style></head>
<body><h1>mcp-media-router</h1>
<p>This is an MCP server. The endpoint for clients is:</p>
<p><code>${process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/mcp` : "/mcp"}</code></p>
<p>Add it as a Custom Connector in Claude.ai / Cowork.</p>
</body></html>`);
});

mountOAuth(app);

const transports: Record<string, StreamableHTTPServerTransport> = {};

app.use("/mcp", authMiddleware);

app.post("/mcp", async (req: Request, res: Response) => {
  const sessionId = req.header("mcp-session-id");
  let transport: StreamableHTTPServerTransport | undefined;

  if (sessionId && transports[sessionId]) {
    transport = transports[sessionId];
  } else if (!sessionId && isInitializeRequest(req.body)) {
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        transports[id] = transport!;
      },
    });

    transport.onclose = () => {
      if (transport?.sessionId) delete transports[transport.sessionId];
    };

    const server = buildMcpServer();
    await server.connect(transport);
  } else {
    res.status(400).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Bad Request: no valid session" },
      id: null,
    });
    return;
  }

  await transport.handleRequest(req, res, req.body);
});

const handleSessionRequest = async (req: Request, res: Response) => {
  const sessionId = req.header("mcp-session-id");
  if (!sessionId || !transports[sessionId]) {
    res.status(400).send("Invalid or missing session ID");
    return;
  }
  await transports[sessionId].handleRequest(req, res);
};

app.get("/mcp", handleSessionRequest);
app.delete("/mcp", handleSessionRequest);

app.listen(PORT, () => {
  console.log(`mcp-media-router listening on :${PORT}`);
  console.log(`  POST   /mcp        — MCP JSON-RPC entry point`);
  console.log(`  GET    /mcp        — SSE stream (existing session)`);
  console.log(`  DELETE /mcp        — close session`);
  console.log(`  GET    /healthz    — health check`);
  console.log(`Tools: generate_image, generate_video, get_usage_stats`);
  console.log(`Default image model: ${DEFAULT_IMAGE_MODEL}`);
  console.log(`Default video model: ${DEFAULT_VIDEO_MODEL}`);
});
