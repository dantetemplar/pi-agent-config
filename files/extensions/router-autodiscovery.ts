/**
 * Auto-discovery for the `router` provider (CLIProxyAPI, OpenAI-compatible).
 *
 * models.json keeps only provider settings (baseUrl, apiKey, api); the model
 * list and its metadata come from the proxy:
 *
 *   GET <base>/models                     -> { data: [{ id, owned_by }] }      full catalog
 *   GET <base>/models?client_version=...  -> { models: [{ slug, display_name,
 *        context_window, max_tokens, input_modalities,
 *        supported_reasoning_levels, ... }] }                                 rich metadata
 *
 * The rich payload is a Codex-client catalog keyed by `slug`, which equals the
 * plain catalog's `id`. Fields the metadata omits fall back to family defaults.
 *
 * Media generators (`gpt-image-*`) are registered too, as `type: "image"`
 * models on the `router-images` API implemented below. They stay out of the
 * `/model` picker but reach the agent through `codemode`, where scripts call
 * `models.getAvailableOfType("image")` and `models.generateImages()`.
 *
 * Discovery is cached in <agent-dir>/router-models-cache.json so startup
 * without network still has a usable model list instead of an empty one.
 */
import { Buffer } from "node:buffer";
import { execSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AssistantImages,
  ImageApi,
  ImageModel,
  ImagesContext,
  ImagesOptions,
  Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

const PROVIDER_ID = "router";
const API = "openai-completions";
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const MODELS_FILE = join(AGENT_DIR, "models.json");
const AUTH_FILE = join(AGENT_DIR, "auth.json");
const CACHE_FILE = join(AGENT_DIR, "router-models-cache.json");
/** Codex client version the proxy switches to its rich catalog for. */
const CLIENT_VERSION = "0.163.0";
const FETCH_TIMEOUT_MS = 15000;

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Catalog entries that are media generators, not chat models. */
const IMAGE_ID = /(^|[-_.])image([-_.]|$)/i;
/** Image API served by `/images/generations` and `/images/edits` on the proxy. */
const IMAGE_API = "router-images";
/** Image generation takes minutes; only a hung request reaches this deadline. */
const IMAGE_TIMEOUT_MS = 300_000;

const PI_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type PiLevel = (typeof PI_LEVELS)[number];

/** Per-family wire protocol exposed by the proxy. */
const APIS = {
  completions: "openai-completions",
  responses: "openai-responses",
  anthropic: "anthropic-messages",
} as const;
type ProviderApi = (typeof APIS)[keyof typeof APIS];

interface Route {
  api: ProviderApi;
  baseUrl: string;
  /** `thinkingLevelMap` carries reasoning efforts; the Anthropic adapter uses budgets instead. */
  effortMap: boolean;
}

interface Spec {
  reasoning: boolean;
  input: Array<"text" | "image">;
  contextWindow: number;
  maxTokens: number;
}

/**
 * Fallback limits for when the rich catalog is unavailable or omits a field.
 * The catalog wins whenever it has a value.
 *
 * Sources:
 *  - deepseek: the proxy's cpa-deepseek plugin and the API itself, which
 *    rejects `max_tokens` above 393216 ("valid range is [1, 393216]").
 */
const FAMILIES: Array<{ match: RegExp; spec: Spec }> = [
  { match: /^deepseek/i, spec: { reasoning: true, input: ["text"], contextWindow: 1_048_576, maxTokens: 393_216 } },
];

/** Pi's own defaults for ids no family covers. */
const DEFAULT_SPEC: Spec = { reasoning: false, input: ["text"], contextWindow: 128_000, maxTokens: 16_384 };

/**
 * Context window for the GPT family.
 *
 * The rich catalog carries two numbers per model: `context_window` (the
 * conservative default the Codex client budgets) and `max_context_window`
 * (what the backend accepts). For every GPT model the second one is 872000:
 *
 *   gpt-6.2-sol / gpt-6.1-sol / gpt-6.1-terra          500000 -> 872000
 *   gpt-6.2-astra / gpt-6-astra|sol|luna / gpt-5.6-*  272000 -> 872000
 *   gpt-6.3-astra                               272000 -> 872000 (measured: 915K accepted)
 *
 * Budget the full window instead of the client default so long sessions do not
 * compact at 272K.
 */
const GPT_ID = /^(gpt|codex)[-.]/iu;
const GPT_CONTEXT_WINDOW = 872_000;

function familySpec(id: string): Spec | undefined {
  return FAMILIES.find((family) => family.match.test(id))?.spec;
}

/**
 * Protocol per family:
 *  - Claude serves `/v1/messages` natively, and that is the only wire format
 *    that keeps its thinking blocks (chat/completions drops them).
 *  - GPT / Codex models are Responses-native, so speak that protocol directly.
 *  - Chat-only variants (`*-chat-thinking`), deepseek and everything else stay
 *    on chat/completions.
 */
function routeFor(id: string, config: RouterConfig): Route {
  const root = config.baseUrl.replace(/\/v1$/u, "");
  if (/chat-thinking$/iu.test(id)) return { api: APIS.completions, baseUrl: config.baseUrl, effortMap: true };
  if (/^claude/iu.test(id)) return { api: APIS.anthropic, baseUrl: root, effortMap: false };
  if (/^(gpt|codex)[-.]/iu.test(id)) return { api: APIS.responses, baseUrl: config.baseUrl, effortMap: true };
  return { api: APIS.completions, baseUrl: config.baseUrl, effortMap: true };
}

interface RichModel {
  slug?: string;
  display_name?: string;
  context_window?: number | null;
  max_tokens?: number | null;
  input_modalities?: string[] | null;
  supported_reasoning_levels?: Array<{ effort?: string }> | null;
  /** Vendor ordering inside the GPT family (1 = the client's first pick). */
  priority?: number | null;
  visibility?: string | null;
}

/**
 * Display order in the `/model` picker: families alphabetically (claude,
 * deepseek, gpt, everything else), most capable first inside a family, and the
 * experimental entries at the very bottom.
 */
const GROUP_ORDER = ["claude", "deepseek", "gpt", "other"] as const;

const GROUP_PATTERNS: Array<{ group: (typeof GROUP_ORDER)[number]; match: RegExp }> = [
  { group: "claude", match: /^claude/iu },
  { group: "deepseek", match: /^deepseek/iu },
  { group: "gpt", match: /^(gpt|codex)/iu },
];

/** Capability tiers, strongest first, for the families without a vendor order. */
const TIERS: Record<string, readonly string[]> = {
  claude: ["opus", "fable", "sonnet", "haiku"],
  // flash is the newer, faster line; it leads the family.
  deepseek: ["flash", "pro"],
};

/** Proxy flags that mark a model as experimental / not meant for the main picker. */
const EXPERIMENTAL_ID = /(chat-thinking|auto-review|experimental|preview)/iu;

function groupOf(id: string): (typeof GROUP_ORDER)[number] {
  return GROUP_PATTERNS.find((pattern) => pattern.match.test(id))?.group ?? "other";
}

/**
 * `supported_in_api` is not a signal here: the proxy sets it to false for every
 * non-OpenAI model, which would sink all of Claude and DeepSeek below GPT.
 */
function isExperimental(id: string, rich?: RichModel): boolean {
  return EXPERIMENTAL_ID.test(id) || rich?.visibility === "hide";
}

/** Version numbers in an id, most significant first: `gpt-6.1-sol` -> [6, 1]. */
function versionOf(id: string): number[] {
  const match = /(\d+(?:[.\-]\d+)*)/u.exec(id.replace(/^\D*?(?:claude|deepseek|gpt)[-.]?/iu, ""));
  if (!match?.[1]) return [];
  return match[1]
    .split(/[.\-]/u)
    .map((part) => Number.parseInt(part, 10))
    // Drop release dates such as `20250929`; only versions order models.
    .filter((part) => !Number.isNaN(part) && part < 10000)
    .slice(0, 3);
}

function compareVersionsDesc(a: number[], b: number[]): number {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    if (left !== right) return right - left;
  }
  return 0;
}

interface Rank {
  experimental: number;
  group: number;
  tier: number;
  version: number[];
  id: string;
}

function rankOf(model: { id: string }, rich?: RichModel): Rank {
  const group = groupOf(model.id);
  const tiers = TIERS[group];
  const tierIndex = tiers ? tiers.findIndex((tier) => model.id.toLowerCase().includes(tier)) : -1;
  return {
    experimental: isExperimental(model.id, rich) ? 1 : 0,
    group: GROUP_ORDER.indexOf(group),
    // GPT ships its own preference order; elsewhere the tier table decides.
    tier: group === "gpt" && typeof rich?.priority === "number" ? rich.priority : tierIndex === -1 ? (tiers?.length ?? 0) : tierIndex,
    version: versionOf(model.id),
    id: model.id,
  };
}

function compareModels(a: Rank, b: Rank): number {
  return (
    a.experimental - b.experimental ||
    a.group - b.group ||
    a.tier - b.tier ||
    compareVersionsDesc(a.version, b.version) ||
    a.id.localeCompare(b.id)
  );
}

/** Rich-catalog lookup key: the plain `id` and the rich `slug` are the same name. */
function matchKey(id: string): string {
  return id.toLowerCase();
}

/** Map Pi thinking levels onto the efforts the model advertises. */
function thinkingLevelMap(levels: string[]): Record<string, string | null> | undefined {
  if (levels.length === 0) return undefined;
  const has = (...names: string[]) => names.find((name) => levels.includes(name));
  const map: Record<string, string | null> = { off: null };
  const assign = (level: PiLevel, effort: string | undefined) => {
    if (effort) map[level] = effort;
  };
  assign("minimal", has("minimal", "low"));
  assign("low", has("low", "minimal"));
  assign("medium", has("medium", "low"));
  assign("high", has("high", "medium"));
  assign("xhigh", has("xhigh", "high"));
  assign("max", has("max", "ultra", "xhigh", "high"));
  return map;
}

function modelFor(id: string, config: RouterConfig, rich?: RichModel): ProviderModelConfig {
  const family = familySpec(id);
  const route = routeFor(id, config);
  const levels = (rich?.supported_reasoning_levels ?? [])
    .map((entry) => entry?.effort)
    .filter((effort): effort is string => typeof effort === "string" && effort.length > 0);
  const modalities = (rich?.input_modalities ?? []).filter(
    (value): value is "text" | "image" => value === "text" || value === "image",
  );
  const contextWindow = GPT_ID.test(id)
    ? GPT_CONTEXT_WINDOW
    : (rich?.context_window ?? family?.contextWindow ?? DEFAULT_SPEC.contextWindow);
  const maxTokens = rich?.max_tokens ?? family?.maxTokens ?? DEFAULT_SPEC.maxTokens;
  const levelMap = route.effortMap ? thinkingLevelMap(levels) : undefined;
  return {
    id,
    name: rich?.display_name?.trim() || id,
    api: route.api,
    baseUrl: route.baseUrl,
    reasoning: levels.length > 0 || (family ?? DEFAULT_SPEC).reasoning,
    ...(levelMap ? { thinkingLevelMap: levelMap } : {}),
    input: modalities.length > 0 ? (modalities.includes("text") ? modalities : ["text", ...modalities]) : (family ?? DEFAULT_SPEC).input,
    cost: { ...ZERO_COST },
    contextWindow,
    maxTokens,
  };
}

/**
 * Image models share the proxy's `/images/*` endpoint, so they carry the
 * provider's baseUrl and a dedicated image API instead of a chat protocol.
 */
function imageModelFor(id: string, config: RouterConfig, rich?: RichModel): ProviderModelConfig {
  const modalities = (rich?.input_modalities ?? []).filter(
    (value): value is "text" | "image" => value === "text" || value === "image",
  );
  return {
    id,
    name: rich?.display_name?.trim() || id,
    type: "image",
    api: IMAGE_API,
    baseUrl: config.baseUrl,
    input: modalities.includes("text") ? modalities : ["text", ...modalities],
    output: ["image"],
    cost: { ...ZERO_COST },
  };
}

interface ImagePayload {
  error?: { message?: string } | string;
  data?: Array<{ b64_json?: string; url?: string }>;
  output_format?: string;
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
}

const MIME_BY_FORMAT: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const EXTENSION_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** Split the codemode input into the prompt and the image references edit mode needs. */
function imageRequest(context: ImagesContext): { prompt: string; images: Array<{ data: string; mimeType: string }> } {
  const prompt: string[] = [];
  const images: Array<{ data: string; mimeType: string }> = [];
  for (const item of context.input) {
    if (item.type === "text") prompt.push(item.text);
    else if (item.type === "image") images.push({ data: item.data, mimeType: item.mimeType });
  }
  return { prompt: prompt.join("\n\n").trim(), images };
}

function payloadError(payload: ImagePayload | undefined): string | undefined {
  if (!payload?.error) return undefined;
  return typeof payload.error === "string" ? payload.error : payload.error.message;
}

/** Some proxies answer with a URL instead of inline data; codemode needs the bytes. */
async function inlineImage(url: string): Promise<{ type: "image"; data: string; mimeType: string } | undefined> {
  const response = await fetch(url);
  if (!response.ok) return undefined;
  const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
  return { type: "image", data: Buffer.from(await response.arrayBuffer()).toString("base64"), mimeType };
}

function imageUsage(raw: ImagePayload["usage"], model: ImageModel<ImageApi>): Usage | undefined {
  if (!raw) return undefined;
  const input = raw.input_tokens ?? 0;
  const output = raw.output_tokens ?? 0;
  const cost = {
    input: (model.cost.input / 1_000_000) * input,
    output: (model.cost.output / 1_000_000) * output,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    totalFromProvider: false,
  };
  cost.total = cost.input + cost.output;
  return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: raw.total_tokens ?? input + output, cost };
}

/**
 * `openai-completions` has no image endpoint, so the provider registers this
 * handler under its own API id. Text-only prompts use `/images/generations`;
 * prompts that carry input images use the multipart `/images/edits` endpoint.
 */
async function generateImages(
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options?: ImagesOptions,
): Promise<AssistantImages> {
  const result: AssistantImages = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    output: [],
    stopReason: "stop",
    timestamp: Date.now(),
  };
  try {
    const { prompt, images } = imageRequest(context);
    if (!prompt) throw new Error("an image prompt is required");
    const root = model.baseUrl.replace(/\/+$/u, "");
    const url = `${root}/images/${images.length > 0 ? "edits" : "generations"}`;
    const headers: Record<string, string> = { "User-Agent": `pi/${CLIENT_VERSION}` };
    if (options?.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
    Object.assign(headers, options?.headers);
    const fields: Record<string, string> = { model: model.id, prompt, n: "1", response_format: "b64_json" };
    let body: BodyInit;
    if (images.length > 0) {
      const form = new FormData();
      for (const [name, value] of Object.entries(fields)) form.set(name, value);
      for (const image of images) {
        const extension = EXTENSION_BY_MIME[image.mimeType] ?? "png";
        form.append("image", new Blob([Buffer.from(image.data, "base64")], { type: image.mimeType }), `input.${extension}`);
      }
      body = form;
    } else {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(fields);
    }
    const timeout = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
    const response = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal: options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    const text = await response.text();
    let payload: ImagePayload | undefined;
    try {
      payload = text ? (JSON.parse(text) as ImagePayload) : undefined;
    } catch {
      payload = undefined;
    }
    if (!response.ok) {
      throw new Error(`${url}: ${response.status} ${payloadError(payload) ?? response.statusText}`);
    }
    const mimeType = MIME_BY_FORMAT[(payload?.output_format ?? "").toLowerCase()] ?? "image/png";
    for (const item of payload?.data ?? []) {
      if (item.b64_json) result.output.push({ type: "image", data: item.b64_json, mimeType });
      else if (item.url) {
        const inline = await inlineImage(item.url);
        if (inline) result.output.push(inline);
      }
    }
    if (!result.output.some((block) => block.type === "image")) {
      throw new Error(`${url}: the response contained no images`);
    }
    const usage = imageUsage(payload?.usage, model);
    if (usage) result.usage = usage;
  } catch (error) {
    result.stopReason = options?.signal?.aborted ? "aborted" : "error";
    result.errorMessage = error instanceof Error ? error.message : String(error);
  }
  return result;
}

/** Expand the subset of models.json value syntax discovery needs. */
function resolveValue(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.startsWith("$!") || value.startsWith("$$")) return value.slice(1);
  const env = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/u.exec(value);
  if (env) return process.env[env[1] ?? env[2] ?? ""] || undefined;
  if (value.startsWith("!")) return undefined;
  return value;
}

interface RouterConfig {
  baseUrl: string;
  apiKey?: string;
}

function providerEntry(): { baseUrl?: string; apiKey?: string } | undefined {
  try {
    return (JSON.parse(readFileSync(MODELS_FILE, "utf8")) as {
      providers?: Record<string, { baseUrl?: string; apiKey?: string }>;
    }).providers?.[PROVIDER_ID];
  } catch {
    return undefined;
  }
}

/** Same provider id, credential stored by `/login` in auth.json. */
function storedKey(): string | undefined {
  try {
    const credential = (JSON.parse(readFileSync(AUTH_FILE, "utf8")) as {
      [provider: string]: { type?: string; key?: string; env?: Record<string, string> } | undefined;
    })[PROVIDER_ID];
    if (!credential?.key) return undefined;
    if (!credential.key.startsWith("!")) return resolveValue(credential.key);
    // `!command` keys, as documented for auth.json.
    return execSync(credential.key.slice(1), { encoding: "utf8", timeout: 10000 }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function routerConfig(): RouterConfig | undefined {
  const provider = providerEntry();
  if (!provider?.baseUrl) return undefined;
  const base = provider.baseUrl.replace(/\/+$/u, "");
  return {
    baseUrl: /\/v1$/u.test(base) ? base : `${base}/v1`,
    apiKey: resolveValue(provider.apiKey) ?? storedKey(),
  };
}

async function getJson(url: string, config: RouterConfig, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const headers: Record<string, string> = {
    "User-Agent": `pi/${CLIENT_VERSION}`,
  };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  const response = await fetch(url, {
    headers,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error(`GET ${url}: ${response.status} ${response.statusText}`);
  return response.json();
}

/** Merge the plain catalog with the rich one; throws when the proxy returns nothing usable. */
async function discover(config: RouterConfig, signal?: AbortSignal): Promise<ProviderModelConfig[]> {
  const plain = (await getJson(`${config.baseUrl}/models`, config, signal)) as { data?: Array<{ id?: unknown }> };
  const ids = (plain.data ?? [])
    .map((entry) => entry?.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (ids.length === 0) throw new Error(`${config.baseUrl}/models returned no models`);

  // The rich catalog is a bonus: without it we still register the plain ids.
  const rich = new Map<string, RichModel>();
  try {
    const payload = (await getJson(`${config.baseUrl}/models?client_version=${CLIENT_VERSION}`, config, signal)) as {
      models?: RichModel[];
    };
    for (const entry of payload.models ?? []) {
      if (typeof entry?.slug === "string" && entry.slug.length > 0) rich.set(matchKey(entry.slug), entry);
    }
  } catch {
    // Keep going with family defaults.
  }

  const unique = [...new Set(ids)];
  // The picker keeps chat models only; image models ride along for codemode.
  const chat = unique
    .filter((id) => !IMAGE_ID.test(id))
    .map((id) => ({ model: modelFor(id, config, rich.get(matchKey(id))), rank: rankOf({ id }, rich.get(matchKey(id))) }))
    .sort((a, b) => compareModels(a.rank, b.rank))
    .map((entry) => entry.model);
  const images = unique
    .filter((id) => IMAGE_ID.test(id))
    .map((id) => imageModelFor(id, config, rich.get(matchKey(id))))
    .sort((a, b) => compareVersionsDesc(versionOf(a.id), versionOf(b.id)) || a.id.localeCompare(b.id));
  return [...chat, ...images];
}

type DiscoveredModel = Awaited<ReturnType<typeof discover>>[number];

/** Bumped when routing or metadata logic changes, so stale caches are ignored. */
const CACHE_VERSION = 11;

function readCache(baseUrl: string): DiscoveredModel[] {
  try {
    const cache = JSON.parse(readFileSync(CACHE_FILE, "utf8")) as {
      version?: number;
      baseUrl?: string;
      models?: DiscoveredModel[];
    };
    if (cache.version !== CACHE_VERSION || cache.baseUrl !== baseUrl || !Array.isArray(cache.models)) return [];
    return cache.models.filter((model) => typeof model?.id === "string" && model.id.length > 0);
  } catch {
    return [];
  }
}

function writeCache(baseUrl: string, models: DiscoveredModel[]): void {
  try {
    const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
    writeFileSync(
      tmp,
      `${JSON.stringify({ version: CACHE_VERSION, baseUrl, updatedAt: new Date().toISOString(), models }, null, 2)}\n`,
    );
    renameSync(tmp, CACHE_FILE);
  } catch {
    // A read-only agent dir only costs us the offline fallback.
  }
}

export default async function (pi: ExtensionAPI) {
  const config = routerConfig();
  if (!config) return; // No provider entry in models.json: nothing to discover.

  let models = readCache(config.baseUrl);
  try {
    models = await discover(config);
    writeCache(config.baseUrl, models);
  } catch {
    // Offline or endpoint down: fall back to the cached list.
  }

  pi.registerProvider(PROVIDER_ID, {
    baseUrl: config.baseUrl,
    api: API,
    models,
    // Image models use their own endpoint pair instead of a chat protocol.
    images: { [IMAGE_API]: { generateImages } },
    async refreshModels(context) {
      // On failure keep the models already registered instead of dropping them.
      try {
        const fresh = await discover(config, context.signal);
        if (fresh.length > 0) {
          models = fresh;
          writeCache(config.baseUrl, models);
        }
      } catch {
        // Best effort: discovery failures must not empty the picker.
      }
      return models;
    },
  });
}
