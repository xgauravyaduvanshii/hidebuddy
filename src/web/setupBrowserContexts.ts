import { Buffer } from "buffer";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { fromCognitoIdentityPool } from "@aws-sdk/credential-providers";
import { GoogleGenAI } from "@google/genai";
import type { AnalyticsPreferences } from "@/core/analytics/preferences";
import {
  ANALYTICS_POLICY_VERSION,
  DEFAULT_ANALYTICS_PREFERENCES,
  isTrackingAllowed,
  mergePreferences,
  normalizePreferences,
} from "@/core/analytics/preferences";
import type { CleanupDraftsRequest, DraftDetail, DraftRecord, MarkDraftPromotedRequest, SaveDraftRequest } from "@/core/drafts/types";
import { ensureAssetFileMetadata, reserveAssetPath } from "@/core/pak/assetPaths";
import { guessMimeType } from "@/core/pak/mimeTypes";
import type { CanvasSnapshot, PakManifest, PakOperationResult } from "@/core/pak/types";
import type { AiGateway, AiProvider } from "@/core/llm/aiModels";
import type {
  LlmChunkPayload,
  LlmCompletePayload,
  LlmErrorPayload,
  LlmStartPayload,
  LlmStreamRequestPayload,
} from "@/core/llm/llmStreamTypes";

type ProviderSettingsValue = { apiKey: string };
type GatewaySettingsValue = { apiKey: string; useForAllModels: boolean; headers?: { referer?: string; title?: string } };
type ProviderStore = Partial<Record<AiProvider, ProviderSettingsValue>>;
type GatewayStore = Partial<Record<AiGateway, GatewaySettingsValue>>;
type DraftIndex = Record<string, DraftRecord>;

type PersistedState = {
  manifest: PakManifest;
  canvas: CanvasSnapshot;
  files: Record<string, string>;
};

type ActiveState = {
  filePath: string;
  manifest: PakManifest;
  canvas: CanvasSnapshot;
  files: Map<string, Uint8Array>;
  urls: Map<string, string>;
  reverseUrls: Map<string, string>;
};

const SETTINGS_PROVIDER_KEY = "hidebuddy:web:providers";
const SETTINGS_GATEWAY_KEY = "hidebuddy:web:gateways";
const SETTINGS_PREPROMPT_KEY = "hidebuddy:web:preprompt";
const DRAWER_PREFERENCES_KEY = "hidebuddy:web:drawers";
const ANALYTICS_KEY = "hidebuddy:web:analytics";
const LOCAL_PROJECT_PREFIX = "hidebuddy:web:project:";
const LOCAL_DRAFT_PREFIX = "hidebuddy:web:draft:";
const LOCAL_DRAFT_INDEX_KEY = "hidebuddy:web:draft:index";

const DEFAULT_PREPROMPT = "You are an AI collaborator in Hidebuddy. Give short, practical responses.";

const safeParse = <T>(value: string | null, fallback: T): T => {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
};

const readJson = <T>(key: string, fallback: T): T => safeParse(window.localStorage.getItem(key), fallback);
const writeJson = (key: string, value: unknown) => window.localStorage.setItem(key, JSON.stringify(value));

const toBytes = (value: unknown): Uint8Array => {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value && typeof value === "object" && "buffer" in value && "byteLength" in value) {
    const view = value as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  return new Uint8Array();
};

const bytesToBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const base64ToBytes = (value: string) => new Uint8Array(Buffer.from(value, "base64"));

const sanitizeCanvas = (canvas: unknown): CanvasSnapshot => {
  const value = canvas as { nodes?: unknown[]; edges?: unknown[] };
  return {
    nodes: Array.isArray(value?.nodes) ? value.nodes : [],
    edges: Array.isArray(value?.edges) ? value.edges : [],
  };
};

const normalizeAssetPath = (assetPath: string) => assetPath.replace(/^pak:\/\//, "").replace(/\\/g, "/").replace(/^\/+/, "");
const ensurePakName = (name: string) => (name.toLowerCase().endsWith(".pak") ? name : `${name}.pak`);
const pathKey = (value: string) => value.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").replace(/\.\./g, "");

const makeManifest = (filePath: string, extras?: Record<string, unknown>): PakManifest => {
  const name = filePath.split("/").pop()?.replace(/\.pak$/i, "") || "untitled";
  return { name, savedAt: new Date().toISOString(), version: 1, ...(extras ?? {}) };
};

const emptyState = (): ActiveState => ({
  filePath: "",
  manifest: makeManifest("untitled.pak"),
  canvas: { nodes: [], edges: [] },
  files: new Map(),
  urls: new Map(),
  reverseUrls: new Map(),
});

let active = emptyState();
const selectedFiles = new Map<string, File>();

const resetUrls = () => {
  active.urls.forEach((url) => URL.revokeObjectURL(url));
  active.urls.clear();
  active.reverseUrls.clear();
};

const setActive = (next: ActiveState) => {
  resetUrls();
  active = next;
};

const toPersisted = (manifest: PakManifest, canvas: CanvasSnapshot, files: Map<string, Uint8Array>): PersistedState => {
  const data: Record<string, string> = {};
  files.forEach((bytes, key) => {
    data[key] = bytesToBase64(bytes);
  });
  return { manifest, canvas, files: data };
};

const fromPersisted = (value: PersistedState): ActiveState => {
  const files = new Map<string, Uint8Array>();
  Object.entries(value.files || {}).forEach(([key, base64]) => files.set(key, base64ToBytes(base64)));
  return {
    filePath: "",
    manifest: value.manifest,
    canvas: sanitizeCanvas(value.canvas),
    files,
    urls: new Map(),
    reverseUrls: new Map(),
  };
};

const getRenderableUrl = (src: string) => {
  if (!src || src.startsWith("blob:") || src.startsWith("data:") || src.startsWith("http")) return src;
  const key = normalizeAssetPath(src);
  const existing = active.urls.get(key);
  if (existing) return existing;
  const bytes = active.files.get(key);
  if (!bytes) return src;
  const url = URL.createObjectURL(new Blob([bytes], { type: guessMimeType(key) }));
  active.urls.set(key, url);
  active.reverseUrls.set(url, key);
  return url;
};

const awsRegion = (import.meta.env.VITE_AWS_REGION as string | undefined)?.trim() || "";
const awsBucket = ((import.meta.env.VITE_AWS_S3_BUCKET as string | undefined) ?? (import.meta.env.VITE_AWS_BUCKET as string | undefined) ?? "").trim();
const awsPrefix = ((import.meta.env.VITE_AWS_S3_PREFIX as string | undefined) ?? "hidebuddy").trim() || "hidebuddy";
const awsIdentityPool = (import.meta.env.VITE_AWS_IDENTITY_POOL_ID as string | undefined)?.trim() || "";
const awsAccessKeyId = (import.meta.env.VITE_AWS_ACCESS_KEY_ID as string | undefined)?.trim() || "";
const awsSecretAccessKey = (import.meta.env.VITE_AWS_SECRET_ACCESS_KEY as string | undefined)?.trim() || "";
const awsSessionToken = (import.meta.env.VITE_AWS_SESSION_TOKEN as string | undefined)?.trim() || "";

const awsEnabled = Boolean(awsRegion && awsBucket);
const awsClient = awsEnabled
  ? new S3Client({
      region: awsRegion,
      ...(awsAccessKeyId && awsSecretAccessKey
        ? {
            credentials: {
              accessKeyId: awsAccessKeyId,
              secretAccessKey: awsSecretAccessKey,
              ...(awsSessionToken ? { sessionToken: awsSessionToken } : {}),
            },
          }
        : awsIdentityPool
          ? { credentials: fromCognitoIdentityPool({ clientConfig: { region: awsRegion }, identityPoolId: awsIdentityPool }) }
          : {}),
    })
  : null;

const awsKey = (key: string) => pathKey(`${awsPrefix}/${key}`);
const s3Uri = (key: string) => `s3://${awsBucket}/${awsKey(key)}`;
const parseS3 = (uri: string) => {
  if (!uri.startsWith("s3://")) return null;
  const rest = uri.slice(5);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  return { bucket: rest.slice(0, slash), key: rest.slice(slash + 1) };
};
const bodyToBytes = async (body: unknown): Promise<Uint8Array> => {
  if (!body) return new Uint8Array();
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (typeof body === "object" && body !== null && "transformToByteArray" in body) {
    const fn = (body as { transformToByteArray?: () => Promise<Uint8Array> }).transformToByteArray;
    if (typeof fn === "function") return await fn();
  }
  return new Uint8Array();
};

const putAws = async (key: string, value: PersistedState) => {
  if (!awsClient || !awsEnabled) return false;
  try {
    await awsClient.send(
      new PutObjectCommand({
        Bucket: awsBucket,
        Key: awsKey(key),
        Body: new TextEncoder().encode(JSON.stringify(value)),
        ContentType: "application/json",
      }),
    );
    return true;
  } catch {
    return false;
  }
};

const getAws = async (key: string): Promise<PersistedState | null> => {
  if (!awsClient || !awsEnabled) return null;
  try {
    const response = await awsClient.send(
      new GetObjectCommand({ Bucket: awsBucket, Key: awsKey(key) }),
    );
    const bytes = await bodyToBytes(response.Body);
    if (!bytes.length) return null;
    return safeParse<PersistedState>(new TextDecoder().decode(bytes), null);
  } catch {
    return null;
  }
};

const delAws = async (key: string) => {
  if (!awsClient || !awsEnabled) return;
  try {
    await awsClient.send(new DeleteObjectCommand({ Bucket: awsBucket, Key: awsKey(key) }));
  } catch {
    // no-op
  }
};

const saveProject = async (key: string, state: PersistedState) => {
  const storedAws = await putAws(key, state);
  if (!storedAws) {
    writeJson(`${LOCAL_PROJECT_PREFIX}${key}`, state);
    return `local://${key}`;
  }
  return s3Uri(key);
};

const loadProject = async (filePath: string): Promise<{ path: string; state: PersistedState } | null> => {
  const picked = selectedFiles.get(filePath);
  if (picked) {
    const text = new TextDecoder().decode(new Uint8Array(await picked.arrayBuffer()));
    const parsed = safeParse<PersistedState>(text, null);
    return parsed ? { path: `local://imports/${ensurePakName(picked.name)}`, state: parsed } : null;
  }

  if (filePath.startsWith("s3://")) {
    const parsed = parseS3(filePath);
    if (parsed && parsed.bucket === awsBucket) {
      const prefix = `${pathKey(awsPrefix)}/`;
      const rawKey = parsed.key.startsWith(prefix) ? parsed.key.slice(prefix.length) : parsed.key;
      const state = await getAws(rawKey);
      if (state) return { path: s3Uri(rawKey), state };
    }
  }

  if (filePath.startsWith("local://")) {
    const key = pathKey(filePath.replace("local://", ""));
    const state = readJson<PersistedState | null>(`${LOCAL_PROJECT_PREFIX}${key}`, null);
    if (state) return { path: `local://${key}`, state };
  }

  const fallbackKey = pathKey(filePath);
  const local = readJson<PersistedState | null>(`${LOCAL_PROJECT_PREFIX}${fallbackKey}`, null);
  if (local) return { path: `local://${fallbackKey}`, state: local };

  const aws = await getAws(fallbackKey);
  if (aws) return { path: s3Uri(fallbackKey), state: aws };

  return null;
};

const readDraftIndex = async () => {
  const aws = await getAws("drafts/index.json");
  if (aws && aws.files && "__index" in aws.files) {
    const raw = aws.files.__index;
    return safeParse<DraftIndex>(new TextDecoder().decode(base64ToBytes(raw)), {});
  }

  return readJson<DraftIndex>(LOCAL_DRAFT_INDEX_KEY, {});
};

const writeDraftIndex = async (index: DraftIndex) => {
  const payload: PersistedState = {
    manifest: makeManifest("draft-index"),
    canvas: { nodes: [], edges: [] },
    files: { __index: bytesToBase64(new TextEncoder().encode(JSON.stringify(index))) },
  };

  const uploaded = await putAws("drafts/index.json", payload);
  if (!uploaded) writeJson(LOCAL_DRAFT_INDEX_KEY, index);
};

const readDraftState = async (id: string) => {
  const aws = await getAws(`drafts/${id}.json`);
  if (aws) return aws;
  return readJson<PersistedState | null>(`${LOCAL_DRAFT_PREFIX}${id}`, null);
};

const writeDraftState = async (id: string, state: PersistedState) => {
  const uploaded = await putAws(`drafts/${id}.json`, state);
  if (!uploaded) writeJson(`${LOCAL_DRAFT_PREFIX}${id}`, state);
};

const deleteDraftState = async (id: string) => {
  await delAws(`drafts/${id}.json`);
  window.localStorage.removeItem(`${LOCAL_DRAFT_PREFIX}${id}`);
};

const collectAssets = (extra?: { path: string; data: unknown }[]) => {
  const assets = new Map<string, Uint8Array>();

  active.files.forEach((bytes, path) => {
    if (path.startsWith("assets/")) assets.set(path, bytes);
  });

  (extra ?? []).forEach((asset) => {
    assets.set(normalizeAssetPath(asset.path), toBytes(asset.data));
  });

  return assets;
};

const normalizeCanvasSources = (canvas: CanvasSnapshot, assets: Map<string, Uint8Array>) => {
  const cloned = JSON.parse(JSON.stringify(sanitizeCanvas(canvas))) as CanvasSnapshot;
  const used = new Set<string>(assets.keys());

  cloned.nodes.forEach((node) => {
    const typed = node as { type?: string; data?: { src?: unknown; fileName?: unknown } };
    if (typed.type !== "image-node" || typeof typed.data?.src !== "string") return;
    const src = typed.data.src;

    if (src.startsWith("pak://")) return;

    if (src.startsWith("blob:")) {
      const mapped = active.reverseUrls.get(src);
      if (mapped) typed.data!.src = `pak://${mapped}`;
      return;
    }

    if (!src.startsWith("data:image/")) return;

    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/u.exec(src);
    if (!match) return;

    const extension = match[1]?.split("/")[1]?.split("+")[0];
    const nameHint = typeof typed.data?.fileName === "string" ? typed.data.fileName : undefined;
    const meta = ensureAssetFileMetadata(nameHint, extension);
    const reserved = reserveAssetPath(used, meta.assetFileName);
    assets.set(reserved, base64ToBytes(match[2] ?? ""));
    typed.data!.src = `pak://${reserved}`;
  });

  return cloned;
};

type OpenAiCompatibleProvider = "openai" | "deepseek" | "openrouter" | "grok";
const OPENAI_COMPATIBLE_PROVIDERS = new Set<OpenAiCompatibleProvider>([
  "openai",
  "deepseek",
  "openrouter",
  "grok",
]);

const toDataUrl = (mimeType: string, bytes: Uint8Array) =>
  `data:${mimeType};base64,${bytesToBase64(bytes)}`;

const getAssetDataUrl = async (assetPath: string): Promise<string | null> => {
  if (!assetPath) return null;

  if (assetPath.startsWith("data:")) return assetPath;
  if (assetPath.startsWith("http://") || assetPath.startsWith("https://") || assetPath.startsWith("blob:")) {
    return assetPath;
  }

  const normalized = normalizeAssetPath(assetPath);
  const candidates = Array.from(
    new Set([assetPath, normalized, `pak://${normalized}`]),
  );

  for (const candidate of candidates) {
    const asset = await window.projectPak.getAssetData(candidate);
    if (!asset) continue;
    return toDataUrl(asset.mimeType, new Uint8Array(asset.data));
  }

  return null;
};

const getAssetInlineData = async (
  assetPath: string,
): Promise<{ mimeType: string; base64: string } | null> => {
  if (!assetPath) return null;

  const dataMatch = /^data:(.+?);base64,(.+)$/u.exec(assetPath);
  if (dataMatch) {
    return {
      mimeType: dataMatch[1],
      base64: dataMatch[2],
    };
  }

  const normalized = normalizeAssetPath(assetPath);
  const candidates = Array.from(
    new Set([assetPath, normalized, `pak://${normalized}`]),
  );

  for (const candidate of candidates) {
    const asset = await window.projectPak.getAssetData(candidate);
    if (!asset) continue;
    return {
      mimeType: asset.mimeType,
      base64: bytesToBase64(new Uint8Array(asset.data)),
    };
  }

  return null;
};

type OpenAiChatMessage = {
  role: "user" | "assistant" | "system";
  content:
    | string
    | Array<
        | { type: "text"; text: string }
        | { type: "image_url"; image_url: { url: string } }
      >;
};

const toOpenAiChatMessages = async (
  messages: LlmStreamRequestPayload["messages"],
): Promise<OpenAiChatMessage[]> => {
  const mapped: OpenAiChatMessage[] = [];

  for (const message of messages) {
    const hasImageInput = message.content.some((part) => part.type === "image");

    if (!hasImageInput) {
      const text = message.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n\n")
        .trim();

      if (!text) continue;
      mapped.push({ role: message.role, content: text });
      continue;
    }

    const structured: Array<
      | { type: "text"; text: string }
      | { type: "image_url"; image_url: { url: string } }
    > = [];

    for (const part of message.content) {
      if (part.type === "text") {
        if (!part.text.trim()) continue;
        structured.push({ type: "text", text: part.text });
        continue;
      }

      const url = await getAssetDataUrl(part.assetPath);
      if (!url) continue;

      structured.push({
        type: "image_url",
        image_url: { url },
      });
    }

    if (structured.length === 0) continue;
    mapped.push({
      role: message.role,
      content: structured,
    });
  }

  return mapped;
};

type GeminiPart = { text: string } | { inlineData: { mimeType: string; data: string } };
type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

const toGeminiRequest = async (
  messages: LlmStreamRequestPayload["messages"],
) => {
  const contents: GeminiContent[] = [];
  const systemParts: { text: string }[] = [];

  for (const message of messages) {
    if (message.role === "system") {
      for (const part of message.content) {
        if (part.type !== "text" || !part.text.trim()) continue;
        systemParts.push({ text: part.text });
      }
      continue;
    }

    const parts: GeminiPart[] = [];

    for (const part of message.content) {
      if (part.type === "text") {
        if (!part.text.trim()) continue;
        parts.push({ text: part.text });
        continue;
      }

      const inline = await getAssetInlineData(part.assetPath);
      if (!inline) continue;

      parts.push({
        inlineData: {
          mimeType: inline.mimeType,
          data: inline.base64,
        },
      });
    }

    if (parts.length === 0) continue;

    contents.push({
      role: message.role === "user" ? "user" : "model",
      parts,
    });
  }

  const systemInstruction =
    systemParts.length > 0
      ? { role: "system" as const, parts: systemParts }
      : undefined;

  return { contents, systemInstruction };
};

const llmStartListeners = new Set<(payload: LlmStartPayload) => void>();
const llmChunkListeners = new Set<(payload: LlmChunkPayload) => void>();
const llmErrorListeners = new Set<(payload: LlmErrorPayload) => void>();
const llmCompleteListeners = new Set<(payload: LlmCompletePayload) => void>();

const subscribe = <T>(set: Set<(payload: T) => void>, cb: (payload: T) => void) => {
  set.add(cb);
  return () => set.delete(cb);
};

const emit = <T>(set: Set<(payload: T) => void>, payload: T) => {
  set.forEach((fn) => fn(payload));
};

let clipboardFallback = "";
let initialized = false;

export const setupBrowserContexts = () => {
  if (initialized) return;
  initialized = true;

  (window as Window & { Buffer?: typeof Buffer }).Buffer = Buffer;

  window.appWindow = {
    minimize: async () => {},
    maximize: async () => {},
    close: async () => {},
  };

  window.settingsStore = {
    getProvider: (key: AiProvider) => readJson<ProviderStore>(SETTINGS_PROVIDER_KEY, {})[key],
    setProvider: (key: AiProvider, value: ProviderSettingsValue) => {
      const store = readJson<ProviderStore>(SETTINGS_PROVIDER_KEY, {});
      store[key] = value;
      writeJson(SETTINGS_PROVIDER_KEY, store);
    },
    getGateway: (key: AiGateway) => readJson<GatewayStore>(SETTINGS_GATEWAY_KEY, {})[key],
    setGateway: (key: AiGateway, value: GatewaySettingsValue) => {
      const store = readJson<GatewayStore>(SETTINGS_GATEWAY_KEY, {});
      store[key] = value;
      writeJson(SETTINGS_GATEWAY_KEY, store);
    },
    getPreprompt: () => window.localStorage.getItem(SETTINGS_PREPROMPT_KEY) ?? DEFAULT_PREPROMPT,
    setPreprompt: (value: string) => window.localStorage.setItem(SETTINGS_PREPROMPT_KEY, value),
  };

  const projectPak = {
    save: async (payload: { fileName: string; directory?: string; canvas: CanvasSnapshot; assets?: { path: string; data: unknown }[] }): Promise<PakOperationResult> => {
      const fileName = ensurePakName(payload.fileName.trim() || "untitled.pak");
      const dir = pathKey(payload.directory ?? "projects");
      const key = pathKey(`${dir}/${fileName}`);

      const assets = collectAssets(payload.assets);
      const canvas = normalizeCanvasSources(payload.canvas, assets);
      const manifest = makeManifest(key);
      const state = toPersisted(manifest, canvas, assets);
      const filePath = await saveProject(key, state);

      const next = fromPersisted(state);
      next.filePath = filePath;
      setActive(next);

      return { manifest: next.manifest, canvas: next.canvas, filePath };
    },
    load: async (filePath: string): Promise<PakOperationResult> => {
      const loaded = await loadProject(filePath);
      if (!loaded) throw new Error(`Unable to load project: ${filePath}`);

      const next = fromPersisted(loaded.state);
      next.filePath = loaded.path;
      setActive(next);

      return { manifest: next.manifest, canvas: next.canvas, filePath: loaded.path };
    },
    addAsset: async (asset: { path: string; data: unknown }) => {
      const key = normalizeAssetPath(asset.path);
      const bytes = toBytes(asset.data);
      const existing = active.urls.get(key);
      if (existing) {
        URL.revokeObjectURL(existing);
        active.urls.delete(key);
        active.reverseUrls.delete(existing);
      }
      active.files.set(key, bytes);
      return { path: key, size: bytes.byteLength };
    },
    removeAsset: async (assetPath: string) => {
      const key = normalizeAssetPath(assetPath);
      const ok = active.files.delete(key);
      const existing = active.urls.get(key);
      if (existing) {
        URL.revokeObjectURL(existing);
        active.urls.delete(key);
        active.reverseUrls.delete(existing);
      }
      return ok;
    },
    listAssets: async () =>
      Array.from(active.files.entries())
        .filter(([key]) => key.startsWith("assets/"))
        .map(([key, bytes]) => ({ path: key, size: bytes.byteLength })),
    getAssetData: async (assetPath: string) => {
      const key = normalizeAssetPath(assetPath);
      const bytes = active.files.get(key);
      if (!bytes) return null;
      return {
        path: key,
        data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        mimeType: guessMimeType(key),
      };
    },
    hasAsset: async (assetPath: string) => active.files.has(normalizeAssetPath(assetPath)),
    resolveAssetUrl: (src: string) => getRenderableUrl(src),
  };

  window.projectPak = projectPak as unknown as Window["projectPak"];

  window.fileSystem = {
    readFileAsDataUrl: async (filePath: string) => {
      const file = selectedFiles.get(filePath);
      if (!file) throw new Error("File token expired");
      return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
    },
    openFile: async (options?: { filters?: { name: string; extensions: string[] }[] }) =>
      await new Promise<string | null>((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        const extensions = options?.filters?.flatMap((f) => f.extensions) ?? [];
        if (extensions.length) input.accept = extensions.map((e) => (e.startsWith(".") ? e : `.${e}`)).join(",");
        input.onchange = () => {
          const file = input.files?.[0];
          if (!file) return resolve(null);
          const token = `browser-file://${crypto.randomUUID()}/${encodeURIComponent(file.name)}`;
          selectedFiles.set(token, file);
          resolve(token);
        };
        input.oncancel = () => resolve(null);
        input.click();
      }),
    openDirectory: async () => {
      const value = window.prompt(
        "Enter save path/prefix (example: projects/team-a or s3://your-bucket/projects)",
        awsEnabled ? "projects" : "local://projects",
      );
      return value?.trim() || null;
    },
    saveClipboardImage: async (_base64Data: string, extension: string) =>
      `clipboard-${Date.now()}.${extension.replace(/^\./, "") || "png"}`,
    saveFile: async (buffer: ArrayBuffer | Uint8Array, options?: { defaultPath?: string }) => {
      const bytes = toBytes(buffer);
      const fileName = (options?.defaultPath?.trim() || "download.bin").replace(/[\\/]/g, "_");
      const url = URL.createObjectURL(new Blob([bytes]));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = fileName;
      anchor.click();
      URL.revokeObjectURL(url);
      return `downloads/${fileName}`;
    },
  };

  window.clipboard = {
    writeText: async (text: string) => {
      clipboardFallback = text;
      try {
        await navigator.clipboard?.writeText?.(text);
      } catch {
        // no-op
      }
    },
    readText: async () => {
      try {
        const text = await navigator.clipboard?.readText?.();
        if (text) {
          clipboardFallback = text;
          return text;
        }
      } catch {
        // no-op
      }
      return clipboardFallback;
    },
  };

  window.drafts = {
    save: async (payload: SaveDraftRequest): Promise<DraftDetail> => {
      const id = payload.draftId ?? crypto.randomUUID();
      const index = await readDraftIndex();
      const existing = index[id];
      const now = new Date().toISOString();

      const record: DraftRecord = {
        id,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        projectName: payload.projectName ?? existing?.projectName ?? null,
        filePath: payload.filePath ?? existing?.filePath ?? null,
        promotedAt: payload.promotedAt ?? existing?.promotedAt ?? null,
      };

      const assets = collectAssets(payload.assets as { path: string; data: unknown }[] | undefined);
      const canvas = normalizeCanvasSources(payload.canvas, assets);
      const manifest = makeManifest(`${id}.pak`, {
        draftId: id,
        draftCreatedAt: record.createdAt,
        draftUpdatedAt: record.updatedAt,
        draftProjectName: record.projectName,
        draftLinkedFilePath: record.filePath,
        draftPromotedAt: record.promotedAt,
      });
      const state = toPersisted(manifest, canvas, assets);

      await writeDraftState(id, state);
      index[id] = record;
      await writeDraftIndex(index);

      const next = fromPersisted(state);
      next.filePath = `draft://${id}`;
      setActive(next);

      return { ...record, canvas: next.canvas };
    },
    load: async (draftId: string) => {
      const state = await readDraftState(draftId);
      if (!state) return null;
      const next = fromPersisted(state);
      next.filePath = `draft://${draftId}`;
      setActive(next);
      const record = (await readDraftIndex())[draftId] ?? {
        id: draftId,
        createdAt: String(state.manifest.draftCreatedAt ?? state.manifest.savedAt ?? new Date().toISOString()),
        updatedAt: String(state.manifest.draftUpdatedAt ?? state.manifest.savedAt ?? new Date().toISOString()),
        projectName: (state.manifest.draftProjectName as string | null) ?? null,
        filePath: (state.manifest.draftLinkedFilePath as string | null) ?? null,
        promotedAt: (state.manifest.draftPromotedAt as string | null) ?? null,
      };
      return { ...record, canvas: next.canvas };
    },
    list: async () => Object.values(await readDraftIndex()).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)),
    delete: async (draftId: string) => {
      const index = await readDraftIndex();
      delete index[draftId];
      await writeDraftIndex(index);
      await deleteDraftState(draftId);
    },
    markPromoted: async ({ draftId, promotedAt = new Date().toISOString(), filePath }: MarkDraftPromotedRequest) => {
      const index = await readDraftIndex();
      if (!index[draftId]) return;
      index[draftId] = { ...index[draftId], promotedAt, filePath: filePath ?? index[draftId].filePath };
      await writeDraftIndex(index);
    },
    cleanup: async ({ maxAgeMs = 1000 * 60 * 60 * 24 * 30, maxFiles = 50 }: CleanupDraftsRequest = {}) => {
      const drafts = Object.values(await readDraftIndex()).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
      const now = Date.now();
      for (let i = 0; i < drafts.length; i += 1) {
        const draft = drafts[i];
        const age = now - Date.parse(draft.updatedAt);
        if ((Number.isFinite(age) && age > maxAgeMs) || Boolean(draft.promotedAt) || i >= maxFiles) {
          await window.drafts.delete(draft.id);
        }
      }
    },
  };

  window.llm = {
    stream: (payload: LlmStreamRequestPayload) => {
      const emitText = (delta: string) => {
        if (!delta) return;
        emit(llmChunkListeners, {
          requestId: payload.requestId,
          type: "text",
          delta,
        });
      };

      const streamOpenAiCompatible = async () => {
        const messages = await toOpenAiChatMessages(payload.messages);
        if (messages.length === 0) {
          throw new Error("No valid prompt content to send.");
        }

        const baseUrl = (payload.baseURL ?? "").trim() || "https://api.openai.com/v1";
        const endpoint = `${baseUrl.replace(/\/+$/u, "")}/chat/completions`;

        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${payload.apiKey}`,
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            ...(payload.headers ?? {}),
          },
          body: JSON.stringify({
            model: payload.modelName,
            messages,
            stream: true,
          }),
        });

        if (!response.ok) {
          const details = await response.text().catch(() => "");
          throw new Error(
            `LLM request failed (${response.status}): ${details || response.statusText}`,
          );
        }

        if (!response.body) {
          throw new Error("Model response stream was empty.");
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        const processEventBlock = (eventBlock: string): boolean => {
          if (!eventBlock.trim()) return false;

          const data = eventBlock
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n")
            .trim();

          if (!data) return false;
          if (data === "[DONE]") return true;

          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            return false;
          }

          if (
            parsed &&
            typeof parsed === "object" &&
            "error" in parsed &&
            parsed.error &&
            typeof parsed.error === "object" &&
            "message" in parsed.error &&
            typeof parsed.error.message === "string"
          ) {
            throw new Error(parsed.error.message);
          }

          const delta = (parsed as { choices?: Array<{ delta?: { content?: unknown } }> })?.choices?.[0]?.delta?.content;

          if (typeof delta === "string") {
            emitText(delta);
            return false;
          }

          if (Array.isArray(delta)) {
            for (const part of delta) {
              if (typeof part === "string") {
                emitText(part);
                continue;
              }

              if (!part || typeof part !== "object") continue;

              const maybeText = (part as { text?: unknown }).text;
              if (typeof maybeText === "string") {
                emitText(maybeText);
              }
            }
          }

          return false;
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode();
          } else {
            buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
          }

          let boundaryIndex = buffer.indexOf("\n\n");
          while (boundaryIndex !== -1) {
            const rawBlock = buffer.slice(0, boundaryIndex);
            buffer = buffer.slice(boundaryIndex + 2);
            const shouldStop = processEventBlock(rawBlock);
            if (shouldStop) return;
            boundaryIndex = buffer.indexOf("\n\n");
          }

          if (done) {
            const trailing = buffer.trim();
            if (trailing) {
              processEventBlock(trailing);
            }
            return;
          }
        }
      };

      const streamGoogle = async () => {
        const genAI = new GoogleGenAI({ apiKey: payload.apiKey });
        const { contents, systemInstruction } = await toGeminiRequest(payload.messages);

        if (contents.length === 0) {
          throw new Error("No valid prompt content to send.");
        }

        const response = await genAI.models.generateContentStream({
          model: payload.modelName,
          contents,
          ...(systemInstruction ? { systemInstruction } : {}),
        });

        for await (const chunk of response) {
          if (typeof chunk.text === "string" && chunk.text.length > 0) {
            emitText(chunk.text);
          }
        }
      };

      const streamAnthropic = async () => {
        const systemText = payload.messages
          .filter((message) => message.role === "system")
          .flatMap((message) =>
            message.content
              .filter(
                (part): part is { type: "text"; text: string } =>
                  part.type === "text",
              )
              .map((part) => part.text.trim())
              .filter(Boolean),
          )
          .join("\n\n")
          .trim();

        const messages: Array<{
          role: "user" | "assistant";
          content: Array<
            | { type: "text"; text: string }
            | {
                type: "image";
                source: {
                  type: "base64";
                  media_type: string;
                  data: string;
                };
              }
          >;
        }> = [];

        for (const message of payload.messages) {
          if (message.role === "system") continue;

          const content: Array<
            | { type: "text"; text: string }
            | {
                type: "image";
                source: {
                  type: "base64";
                  media_type: string;
                  data: string;
                };
              }
          > = [];

          for (const part of message.content) {
            if (part.type === "text") {
              if (!part.text.trim()) continue;
              content.push({ type: "text", text: part.text });
              continue;
            }

            const inline = await getAssetInlineData(part.assetPath);
            if (!inline) continue;

            content.push({
              type: "image",
              source: {
                type: "base64",
                media_type: inline.mimeType,
                data: inline.base64,
              },
            });
          }

          if (content.length === 0) continue;

          messages.push({
            role: message.role,
            content,
          });
        }

        if (messages.length === 0) {
          throw new Error("No valid prompt content to send.");
        }

        const baseUrl = (payload.baseURL ?? "").trim() || "https://api.anthropic.com/v1";
        const endpoint = `${baseUrl.replace(/\/+$/u, "")}/messages`;

        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "x-api-key": payload.apiKey,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
            accept: "text/event-stream",
            ...(payload.headers ?? {}),
          },
          body: JSON.stringify({
            model: payload.modelName,
            max_tokens: 4096,
            stream: true,
            messages,
            ...(systemText ? { system: systemText } : {}),
          }),
        });

        if (!response.ok) {
          const details = await response.text().catch(() => "");
          throw new Error(
            `LLM request failed (${response.status}): ${details || response.statusText}`,
          );
        }

        if (!response.body) {
          throw new Error("Model response stream was empty.");
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        const processEventBlock = (eventBlock: string): boolean => {
          if (!eventBlock.trim()) return false;

          const data = eventBlock
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n")
            .trim();

          if (!data) return false;

          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            return false;
          }

          const eventType =
            (parsed as { type?: unknown })?.type;

          if (eventType === "error") {
            const message =
              (parsed as {
                error?: { message?: string };
              })?.error?.message ?? "Anthropic request failed.";
            throw new Error(message);
          }

          if (eventType === "content_block_delta") {
            const text =
              (parsed as {
                delta?: { type?: string; text?: string };
              })?.delta?.type === "text_delta"
                ? (parsed as { delta?: { text?: string } })?.delta?.text
                : undefined;

            if (typeof text === "string" && text.length > 0) {
              emitText(text);
            }
          }

          return eventType === "message_stop";
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode();
          } else {
            buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
          }

          let boundaryIndex = buffer.indexOf("\n\n");
          while (boundaryIndex !== -1) {
            const rawBlock = buffer.slice(0, boundaryIndex);
            buffer = buffer.slice(boundaryIndex + 2);
            const shouldStop = processEventBlock(rawBlock);
            if (shouldStop) return;
            boundaryIndex = buffer.indexOf("\n\n");
          }

          if (done) {
            const trailing = buffer.trim();
            if (trailing) {
              processEventBlock(trailing);
            }
            return;
          }
        }
      };

      void (async () => {
        emit(llmStartListeners, { requestId: payload.requestId });

        try {
          if (!payload.apiKey?.trim()) {
            throw new Error(`Missing API key for provider ${payload.provider}.`);
          }

          if (payload.provider === "google") {
            await streamGoogle();
          } else if (payload.provider === "anthropic") {
            await streamAnthropic();
          } else if (OPENAI_COMPATIBLE_PROVIDERS.has(payload.provider as OpenAiCompatibleProvider)) {
            await streamOpenAiCompatible();
          } else {
            throw new Error(
              `Provider ${payload.provider} is not supported in web mode yet.`,
            );
          }

          emit(llmCompleteListeners, { requestId: payload.requestId });
        } catch (error) {
          emit(llmErrorListeners, {
            requestId: payload.requestId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })();
    },
    onChunk: (callback: (payload: LlmChunkPayload) => void) => subscribe(llmChunkListeners, callback),
    onError: (callback: (payload: LlmErrorPayload) => void) => subscribe(llmErrorListeners, callback),
    onComplete: (callback: (payload: LlmCompletePayload) => void) => subscribe(llmCompleteListeners, callback),
    onStart: (callback: (payload: LlmStartPayload) => void) => subscribe(llmStartListeners, callback),
  };

  window.appInfo = {
    get: async () => ({ version: (import.meta.env.VITE_APP_VERSION as string | undefined) ?? "web" }),
  };

  window.drawerPreferences = {
    getSize: (id: string) => readJson<Record<string, number>>(DRAWER_PREFERENCES_KEY, {})[id],
    setSize: (id: string, size: number) => {
      const store = readJson<Record<string, number>>(DRAWER_PREFERENCES_KEY, {});
      store[id] = size;
      writeJson(DRAWER_PREFERENCES_KEY, store);
    },
    deleteSize: (id: string) => {
      const store = readJson<Record<string, number>>(DRAWER_PREFERENCES_KEY, {});
      delete store[id];
      writeJson(DRAWER_PREFERENCES_KEY, store);
    },
    getAll: () => readJson<Record<string, number>>(DRAWER_PREFERENCES_KEY, {}),
  };

  window.analyticsGuard = {
    configPath: "localStorage://hidebuddy:web:analytics",
    policyVersion: ANALYTICS_POLICY_VERSION,
    shouldTrack: () => isTrackingAllowed(normalizePreferences(readJson<AnalyticsPreferences>(ANALYTICS_KEY, DEFAULT_ANALYTICS_PREFERENCES))),
    getPreferences: () => normalizePreferences(readJson<AnalyticsPreferences>(ANALYTICS_KEY, DEFAULT_ANALYTICS_PREFERENCES)),
    setPreferences: (updates: Partial<AnalyticsPreferences>) => {
      const current = normalizePreferences(readJson<AnalyticsPreferences>(ANALYTICS_KEY, DEFAULT_ANALYTICS_PREFERENCES));
      const next = mergePreferences(current, updates);
      writeJson(ANALYTICS_KEY, next);
      return next;
    },
    reloadPreferences: () => normalizePreferences(readJson<AnalyticsPreferences>(ANALYTICS_KEY, DEFAULT_ANALYTICS_PREFERENCES)),
  };

};
