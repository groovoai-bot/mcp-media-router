import OpenAI from "openai";

/**
 * OpenRouter wrappers for image and video generation.
 *
 * Images go through /api/v1/chat/completions with the `modalities` field —
 * the OpenAI SDK is wire-compatible with OpenRouter, so we reuse it.
 *
 * Videos go through OpenRouter's dedicated /api/v1/videos endpoint, which
 * returns an async job ID + polling URL. We poll until the job completes.
 */

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
if (!OPENROUTER_API_KEY) {
  console.error("FATAL: OPENROUTER_API_KEY is not set");
  process.exit(1);
}

const REFERER = process.env.OPENROUTER_REFERER ?? "https://github.com/local/mcp-media-router";
const TITLE = process.env.OPENROUTER_TITLE ?? "mcp-media-router";

const openrouter = new OpenAI({
  apiKey: OPENROUTER_API_KEY,
  baseURL: "https://openrouter.ai/api/v1",
  defaultHeaders: {
    "HTTP-Referer": REFERER,
    "X-Title": TITLE,
  },
});

// --- Pricing tables for cost estimation when OpenRouter doesn't return cost ---

// Image models: token-based pricing, dollars per 1M tokens.
export const IMAGE_MODEL_PRICING: Record<
  string,
  { in: number; out: number; image_out?: number }
> = {
  "openai/gpt-5.4-image-2": { in: 8, out: 15, image_out: 30 },
  "google/gemini-3-pro-image-preview": { in: 2, out: 12 },
  "google/gemini-3.1-flash-image-preview": { in: 0.5, out: 3 },
};

// Video models: per-second pricing keyed by [resolution][audio].
type VideoTierPricing = {
  withAudio: Record<string, number>; // resolution → $/sec
  noAudio: Record<string, number>;
};

export const VIDEO_MODEL_PRICING: Record<string, VideoTierPricing> = {
  "kwaivgi/kling-v3.0-pro": {
    withAudio: { default: 0.168 },
    noAudio: { default: 0.112 },
  },
  "kwaivgi/kling-v3.0-std": {
    withAudio: { default: 0.126 },
    noAudio: { default: 0.084 },
  },
  "bytedance/seedance-2.0": {
    withAudio: { "480p": 0.06726, "720p": 0.1512, "1080p": 0.3402 },
    noAudio: { "480p": 0.06726, "720p": 0.1512, "1080p": 0.3402 },
  },
  "google/veo-3.1": {
    withAudio: { "720p": 0.4, "1080p": 0.4 },
    noAudio: { "720p": 0.3, "1080p": 0.3 },
  },
  "google/veo-3.1-fast": {
    withAudio: { "720p": 0.1, "1080p": 0.12, "4k": 0.3 },
    noAudio: { "720p": 0.08, "1080p": 0.1, "4k": 0.25 },
  },
  "google/veo-3.1-lite": {
    withAudio: { "720p": 0.05, "1080p": 0.08 },
    noAudio: { "720p": 0.03, "1080p": 0.05 },
  },
};

export interface ImageGenResult {
  b64: string;
  mimeType: string;
  cost_usd: number;
  prompt_tokens: number;
  completion_tokens: number;
  image_tokens: number;
  raw_usage?: unknown;
}

export async function generateImage(params: {
  model: string;
  prompt: string;
  size?: string;
}): Promise<ImageGenResult> {
  const { model, prompt, size } = params;

  // OpenRouter expects modalities=["image","text"] for image-producing chat
  // completion models. These fields aren't typed in the OpenAI SDK, so we
  // assemble the request object as `any` and cast the response shape ourselves.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const requestParams: any = {
    model,
    messages: [{ role: "user", content: prompt }],
    modalities: ["image", "text"],
  };
  if (size) {
    requestParams.image_config = { aspect_ratio: aspectRatioForSize(size) };
  }
  const response = (await openrouter.chat.completions.create(
    requestParams
  )) as unknown as OpenRouterChatResponse;

  const message = response.choices?.[0]?.message;
  const imgs = (message?.images ?? []) as Array<{
    type?: string;
    image_url?: { url?: string };
  }>;

  // Image data can come as a data URL in image_url.url or as a top-level b64
  let b64 = "";
  let mimeType = "image/png";
  if (imgs[0]?.image_url?.url) {
    const url = imgs[0].image_url.url;
    const match = url.match(/^data:([^;]+);base64,(.+)$/);
    if (match) {
      mimeType = match[1];
      b64 = match[2];
    } else {
      // Remote URL — fetch and convert to base64
      const r = await fetch(url);
      const buf = Buffer.from(await r.arrayBuffer());
      b64 = buf.toString("base64");
      mimeType = r.headers.get("content-type") ?? "image/png";
    }
  }

  if (!b64) {
    throw new Error(
      `No image returned from ${model}. Provider may have refused the prompt.`
    );
  }

  const usage = response.usage ?? {};
  const prompt_tokens = usage.prompt_tokens ?? 0;
  const completion_tokens = usage.completion_tokens ?? 0;
  const image_tokens =
    usage.completion_tokens_details?.image_tokens ??
    usage.image_tokens ??
    0;

  const cost_usd =
    typeof usage.cost === "number"
      ? usage.cost
      : estimateImageCost(model, prompt_tokens, completion_tokens, image_tokens);

  return {
    b64,
    mimeType,
    cost_usd,
    prompt_tokens,
    completion_tokens,
    image_tokens,
    raw_usage: usage,
  };
}

export interface VideoGenResult {
  b64: string;
  mimeType: string;
  cost_usd: number;
  duration_seconds: number;
  raw_response?: unknown;
}

export async function generateVideo(params: {
  model: string;
  prompt: string;
  duration_seconds?: number;
  resolution?: "480p" | "720p" | "1080p" | "4k";
  audio?: boolean;
  aspect_ratio?: "16:9" | "9:16";
  max_wait_seconds?: number;
}): Promise<VideoGenResult> {
  const {
    model,
    prompt,
    duration_seconds = 5,
    resolution,
    audio = true,
    aspect_ratio,
    max_wait_seconds = 600,
  } = params;

  // 1. Submit the job
  const submitBody: Record<string, unknown> = {
    model,
    prompt,
    duration_seconds,
  };
  if (resolution) submitBody.resolution = resolution;
  if (aspect_ratio) submitBody.aspect_ratio = aspect_ratio;
  // Some Google models accept a `with_audio` flag; we always pass it.
  submitBody.with_audio = audio;

  const submitRes = await fetch("https://openrouter.ai/api/v1/videos", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": REFERER,
      "X-Title": TITLE,
    },
    body: JSON.stringify(submitBody),
  });

  if (!submitRes.ok) {
    const text = await submitRes.text();
    throw new Error(`Video submit failed (${submitRes.status}): ${text}`);
  }

  const submitJson = (await submitRes.json()) as {
    id?: string;
    polling_url?: string;
  };
  const pollingUrl = submitJson.polling_url;
  if (!pollingUrl) {
    throw new Error("OpenRouter did not return a polling_url");
  }

  // 2. Poll for completion
  const deadline = Date.now() + max_wait_seconds * 1000;
  let statusJson: PollResponse | undefined;
  while (Date.now() < deadline) {
    await sleep(5000);
    const pollRes = await fetch(pollingUrl, {
      headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}` },
    });
    statusJson = (await pollRes.json()) as PollResponse;
    if (statusJson.status === "completed") break;
    if (statusJson.status === "failed") {
      throw new Error(`Video generation failed: ${statusJson.error ?? "unknown"}`);
    }
  }

  if (!statusJson || statusJson.status !== "completed") {
    throw new Error(`Video generation timed out after ${max_wait_seconds}s`);
  }

  const videoUrl =
    statusJson.unsigned_urls?.[0] ??
    statusJson.signed_urls?.[0] ??
    statusJson.video?.url;
  if (!videoUrl) {
    throw new Error("Completed job has no video URL");
  }

  const videoRes = await fetch(videoUrl);
  const videoBuf = Buffer.from(await videoRes.arrayBuffer());
  const b64 = videoBuf.toString("base64");
  const mimeType = videoRes.headers.get("content-type") ?? "video/mp4";

  // 3. Cost — prefer the value the polling response includes; otherwise estimate
  const cost_usd =
    typeof statusJson.cost === "number"
      ? statusJson.cost
      : estimateVideoCost(model, duration_seconds, resolution ?? "1080p", audio);

  return {
    b64,
    mimeType,
    cost_usd,
    duration_seconds,
    raw_response: statusJson,
  };
}

// ---------- Helpers ----------

function aspectRatioForSize(size: string): string {
  // Map common size strings to aspect ratios accepted by image models.
  if (size.includes("x")) {
    const [w, h] = size.split("x").map((n) => Number(n));
    if (w && h) return ratio(w, h);
  }
  return size;
}

function ratio(w: number, h: number): string {
  const g = gcd(w, h);
  return `${w / g}:${h / g}`;
}

function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a;
}

export function estimateImageCost(
  model: string,
  prompt_tokens: number,
  completion_tokens: number,
  image_tokens: number
): number {
  const p = IMAGE_MODEL_PRICING[model];
  if (!p) return 0;
  const inCost = (prompt_tokens / 1_000_000) * p.in;
  const outCost = (completion_tokens / 1_000_000) * p.out;
  const imgCost = ((image_tokens || 0) / 1_000_000) * (p.image_out ?? p.out);
  return roundCents(inCost + outCost + imgCost);
}

export function estimateVideoCost(
  model: string,
  duration_seconds: number,
  resolution: string,
  audio: boolean
): number {
  const p = VIDEO_MODEL_PRICING[model];
  if (!p) return 0;
  const table = audio ? p.withAudio : p.noAudio;
  const rate =
    table[resolution.toLowerCase()] ??
    table["1080p"] ??
    table["default"] ??
    Object.values(table)[0] ??
    0;
  return roundCents(rate * duration_seconds);
}

function roundCents(x: number): number {
  return Math.round(x * 10_000) / 10_000;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------- Types ----------

interface OpenRouterChatResponse {
  choices?: Array<{
    message?: {
      content?: string;
      images?: Array<{ type?: string; image_url?: { url?: string } }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cost?: number;
    image_tokens?: number;
    completion_tokens_details?: { image_tokens?: number };
  };
}

interface PollResponse {
  status: "queued" | "processing" | "completed" | "failed" | string;
  cost?: number;
  unsigned_urls?: string[];
  signed_urls?: string[];
  video?: { url?: string };
  error?: string;
}
