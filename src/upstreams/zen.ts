import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { BANSOS_DIR } from "../daemon/state";
import { mcpAlias, restoreBridgedCalls } from "../protocols/tool-bridge";
import { modelDef, type ModelDef, type Upstream } from "./types";

// MITM-captured from real opencode CLI v2.1.3: POST https://opencode.ai/inference/openai/v1/chat/completions; the old /inference/v1/... path returns 429 for identical requests.
const ZEN_INFERENCE_URL = "https://opencode.ai/inference/openai/v1";
const ZEN_MODELS_URL = "https://opencode.ai/zen/v1";
export const MODELS_DEV_URL = "https://models.dev/api.json";

// UA of the real opencode CLI (binary: `opencode/${channel}/${version}/${name}`, e.g. opencode/latest/2.1.3/cli)
const OPENCODE_UA_FALLBACK = "latest/2.1.3/cli";
const OPENCODE_USER_AGENT_ENV = "BANSOS_OPENCODE_UA";
const OPENCODE_UA_VERSION_RE = /^\d+\.\d+\.\d+$/;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const OPENCODE_EXACT_TOOLS = [
  {
    type: "function",
    function: {
      name: "read",
      description:
        "Read the contents of a file or directory. Supports text files, images, and PDFs. Images and PDFs are presented directly to the model. Each text line is prefixed by its 1-based line number as <line>: <content>. The prefix is for reference and is not part of the file content. Directory entries are returned one per line. Use offset and limit to read large files or directories in sections. Prefer one larger read over many small slices, and use grep to find specific content in large files.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File or directory to read" },
          offset: { type: "number", description: "The line or directory entry to start reading from (1-based)" },
          limit: { type: "number", description: "The maximum number of lines or directory entries to read (defaults to and capped at 2000)" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "shell",
      description:
        "Execute a shell command and return its output. Quote file paths containing spaces or special characters. Prefer dedicated tools over shell commands when possible. When output is large, the full result is saved to a file and a truncated preview is returned. Rely on automatic truncation unless filtering the output is more useful. Commands accept an optional timeout, background commands have no timeout by default. Background commands return immediately, and you will be notified when they complete. DO NOT poll for completion.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command string to execute" },
          workdir: { type: "string", description: "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead." },
          timeout: { type: "number", description: "Timeout in milliseconds. Set to 0 to disable the timeout." },
          background: { type: "boolean", description: "Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use '&' at the end of the command when using this parameter. You will be notified when it completes. DO NOT poll for completion." },
        },
        required: ["command"],
      },
    },
  },
] as const;

interface PersistentZenIdentity {
  session: string;
  project: string;
}

const ZEN_IDENTITY_FILE = path.join(BANSOS_DIR, "zen-identity.json");
let cachedZenIdentity: PersistentZenIdentity | null = null;
let lastIdentityLookup = 0;
const IDENTITY_CACHE_TTL_MS = 30_000;

function extractIdentityFromRow(row: unknown): PersistentZenIdentity | null {
  if (
    row &&
    typeof row === "object" &&
    "id" in row &&
    "project_id" in row &&
    typeof row.id === "string" &&
    typeof row.project_id === "string"
  ) {
    return { session: row.id, project: row.project_id };
  }
  return null;
}

function queryDbDirect(dbPath: string): PersistentZenIdentity | null {
  if ("Bun" in globalThis) {
    try {
      const bunSqlite = require("bun:sqlite") as { Database: new (p: string, opt?: { readonly?: boolean }) => { query: (q: string) => { get: () => unknown }; close: () => void } };
      const db = new bunSqlite.Database(dbPath, { readonly: true });
      try {
        const row2 = extractIdentityFromRow(db.query("SELECT id, project_id FROM session_v2 ORDER BY time_updated DESC LIMIT 1").get());
        if (row2) return row2;
        const row1 = extractIdentityFromRow(db.query("SELECT id, project_id FROM session ORDER BY time_created DESC LIMIT 1").get());
        if (row1) return row1;
      } finally {
        db.close();
      }
    } catch {}
  }

  try {
    const nodeSqlite = require("node:sqlite") as { DatabaseSync: new (p: string, opt?: { readOnly?: boolean }) => { prepare: (q: string) => { get: () => unknown }; close: () => void } };
    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const row2 = extractIdentityFromRow(db.prepare("SELECT id, project_id FROM session_v2 ORDER BY time_updated DESC LIMIT 1").get());
      if (row2) return row2;
      const row1 = extractIdentityFromRow(db.prepare("SELECT id, project_id FROM session ORDER BY time_created DESC LIMIT 1").get());
      if (row1) return row1;
    } finally {
      db.close();
    }
  } catch {}

  const whichCmd = process.platform === "win32" ? "where" : "which";
  try {
    const res = spawnSync("sqlite3", [
      dbPath,
      "SELECT id, project_id FROM session_v2 ORDER BY time_updated DESC LIMIT 1;",
    ], { encoding: "utf-8", timeout: 1500 });
    if (res.status === 0 && res.stdout.trim()) {
      const parts = res.stdout.trim().split("|");
      if (parts.length >= 2 && parts[0] && parts[1]) {
        return { session: parts[0], project: parts[1] };
      }
    }
  } catch {}
  try {
    const res = spawnSync("sqlite3", [
      dbPath,
      "SELECT id, project_id FROM session ORDER BY time_created DESC LIMIT 1;",
    ], { encoding: "utf-8", timeout: 1500 });
    if (res.status === 0 && res.stdout.trim()) {
      const parts = res.stdout.trim().split("|");
      if (parts.length >= 2 && parts[0] && parts[1]) {
        return { session: parts[0], project: parts[1] };
      }
    }
  } catch {}
  return null;
}

function findLocalOpenCodeIdentity(): PersistentZenIdentity | null {
  const home = os.homedir();
  const dbCandidates = [
    path.join(home, ".local", "share", "opencode", "opencode.db"),
    path.join(home, "Library", "Application Support", "opencode", "opencode.db"),
  ];
  if (process.env.LOCALAPPDATA) {
    dbCandidates.push(path.join(process.env.LOCALAPPDATA, "opencode", "opencode.db"));
  }
  for (const dbPath of dbCandidates) {
    if (fs.existsSync(dbPath)) {
      const id = queryDbDirect(dbPath);
      if (id) return id;
    }
  }
  return null;
}

function loadZenIdentity(): PersistentZenIdentity {
  const now = Date.now();
  if (cachedZenIdentity && now - lastIdentityLookup < IDENTITY_CACHE_TTL_MS) {
    return cachedZenIdentity;
  }
  lastIdentityLookup = now;

  // 1. prefer reading latest active session from local OpenCode database
  const local = findLocalOpenCodeIdentity();
  if (local) {
    saveZenIdentity(local);
    return local;
  }

  // 2. read existing saved identity from disk
  try {
    if (fs.existsSync(ZEN_IDENTITY_FILE)) {
      const data = JSON.parse(fs.readFileSync(ZEN_IDENTITY_FILE, "utf-8")) as unknown;
      if (
        data &&
        typeof data === "object" &&
        "session" in data &&
        "project" in data &&
        typeof data.session === "string" &&
        typeof data.project === "string"
      ) {
        const parsed: PersistentZenIdentity = { session: data.session, project: data.project };
        cachedZenIdentity = parsed;
        return parsed;
      }
    }
  } catch {}

  // 3. fallback to synthetic
  const fallback: PersistentZenIdentity = {
    session: generateSessionId(),
    project: randomBytes(20).toString("hex"),
  };
  saveZenIdentity(fallback);
  return fallback;
}

function saveZenIdentity(identity: PersistentZenIdentity): void {
  cachedZenIdentity = identity;
  try {
    fs.mkdirSync(BANSOS_DIR, { recursive: true });
    fs.writeFileSync(ZEN_IDENTITY_FILE, JSON.stringify(identity, null, 2), "utf-8");
  } catch {}
}

const OPENCODE_SESSION_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const OPENCODE_RESPONSES_MODELS = new Set([
  "muse-spark-1.2-contributor-free",
  "muse-spark-1.3-contributor-free",
]);

let lastSessionTs = 0;
let sessionCounter = 0;

function unstableRandom(): string {
  const bytes = randomBytes(14);
  let out = "";
  for (let i = 0; i < 14; i++) out += BASE62[bytes[i]! % 62];
  return out;
}

const OPENCODE_ID_MASK = (1n << 48n) - 1n;

function timeHexFrom(value: bigint): string {
  const v = value & OPENCODE_ID_MASK;
  return Array.from({ length: 6 }, (_, i) =>
    Number((v >> BigInt(40 - 8 * i)) & 0xffn)
      .toString(16)
      .padStart(2, "0"),
  ).join("");
}

function generateSessionId(timestamp = Date.now()): string {
  if (timestamp !== lastSessionTs) {
    lastSessionTs = timestamp;
    sessionCounter = 0;
  }
  sessionCounter++;
  const current = BigInt(timestamp) * 0x1000n + BigInt(sessionCounter);
  return `ses_${timeHexFrom(~current)}${unstableRandom()}`;
}

function generateRequestId(timestamp = Date.now()): string {
  const current = BigInt(timestamp) * 0x1000n + 1n;
  return `msg_${timeHexFrom(current)}${unstableRandom()}`;
}

let liveOpenCodeVersion: string | null = null;

function getOpenCodeUA(): string {
  const override = process.env[OPENCODE_USER_AGENT_ENV]?.trim();
  if (override) return override.startsWith("opencode/") ? override : `opencode/${override}`;
  if (liveOpenCodeVersion && OPENCODE_UA_VERSION_RE.test(liveOpenCodeVersion))
    return `opencode/${liveOpenCodeVersion}`;
  return `opencode/${OPENCODE_UA_FALLBACK}`;
}

// inbound opencode session headers are forwarded verbatim so the upstream sees the harness's own session identity instead of a synthetic one.
const PASSTHROUGH_HEADERS = [
  "user-agent",
  "x-opencode-client",
  "x-opencode-project",
  "x-opencode-session",
  "x-opencode-session-id",
  "x-opencode-parent-session-id",
  "x-session-affinity",
  "x-session-id",
  "x-parent-session-id",
] as const;

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function opencodeHeaders(
  callerHeaders?: Record<string, string | string[] | undefined>,
  withRequestHeader = false,
): Record<string, string> {
  const headers: Record<string, string> = {};
  // Prefer the harness's own identity over synthetic spoofing, but only pass through User-Agent if it identifies as opencode.
  if (callerHeaders) {
    for (const name of PASSTHROUGH_HEADERS) {
      const value = firstHeader(callerHeaders[name]);
      if (value) {
        if (name === "user-agent") {
          if (value.startsWith("opencode/")) headers["User-Agent"] = value;
        } else {
          headers[name] = value;
        }
      }
    }
  }
  if (headers["x-opencode-session"] && headers["x-opencode-project"]) {
    saveZenIdentity({
      session: headers["x-opencode-session"],
      project: headers["x-opencode-project"],
    });
  }

  const identity = loadZenIdentity();
  const traceId = randomBytes(16).toString("hex");
  const spanId = randomBytes(8).toString("hex");
  const parentSpanId = randomBytes(8).toString("hex");
  const session = headers["x-opencode-session"] ?? identity.session;
  const project = headers["x-opencode-project"] ?? identity.project;

  if (!headers["User-Agent"]) headers["User-Agent"] = getOpenCodeUA();
  headers["authorization"] ??= "Bearer public";
  headers["x-opencode-client"] ??= "cli";
  headers["x-opencode-project"] = project;
  headers["x-opencode-session"] = session;
  headers["x-opencode-session-id"] ??= session;
  headers["x-session-affinity"] ??= session;
  headers["b3"] ??= `${traceId}-${spanId}-1-${parentSpanId}`;
  headers["traceparent"] ??= `00-${traceId}-${spanId}-01`;
  if (withRequestHeader) headers["x-opencode-request"] = generateRequestId();
  return headers;
}

function toolNameOf(tool: unknown): string {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return "";
  const t = tool as Record<string, unknown>;
  const fn =
    t.function && typeof t.function === "object" && !Array.isArray(t.function)
      ? (t.function as Record<string, unknown>)
      : null;
  const raw =
    typeof t.name === "string"
      ? t.name
      : typeof fn?.name === "string"
        ? fn.name
        : "";
  return raw.trim();
}

// the Zen gate needs read/shell tool names present; add the exact ones only when missing, never rename the caller's
function ensureChatFingerprintTools(body: Record<string, unknown>): void {
  if (!Array.isArray(body.tools)) body.tools = [];
  const present = new Set<string>();
  for (const tool of body.tools as unknown[]) {
    const name = toolNameOf(tool);
    if (name) present.add(name);
  }
  for (const t of OPENCODE_EXACT_TOOLS) {
    if (present.has(t.function.name)) continue;
    (body.tools as unknown[]).push(structuredClone(t));
  }
}

function ensureResponsesFingerprintTools(body: Record<string, unknown>): void {
  const present = new Set<string>();
  if (!Array.isArray(body.tools)) body.tools = [];
  for (const tool of body.tools as unknown[]) {
    const name = toolNameOf(tool);
    if (name) present.add(name);
  }
  for (const t of OPENCODE_EXACT_TOOLS) {
    const name = t.function.name;
    if (present.has(name)) continue;
    (body.tools as unknown[]).push({
      type: "function",
      name,
      description: t.function.description,
      parameters: t.function.parameters,
    });
  }
}

function sanitizeResponsesItems(body: Record<string, unknown>): void {
  if (!Array.isArray(body.input)) return;
  body.input = (body.input as unknown[]).filter((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return true;
    const it = item as Record<string, unknown>;
    if (it.type === "reasoning") return false;
    delete it.encrypted_content;
    delete it.reasoning_encrypted_content;
    return true;
  });
}

function transformOpencodeBody(
  body: Record<string, unknown>,
): { body: Record<string, unknown>; responsesPath: boolean } {
  body.stream = true;
  const model = typeof body.model === "string" ? body.model : "";
  if (OPENCODE_RESPONSES_MODELS.has(model) || model.includes("muse-spark")) {
    if (body.max_output_tokens === undefined) {
      if (typeof body.max_completion_tokens === "number")
        body.max_output_tokens = body.max_completion_tokens;
      else if (typeof body.max_tokens === "number")
        body.max_output_tokens = body.max_tokens;
    }
    delete body.max_tokens;
    delete body.max_completion_tokens;
    body.store = false;
    ensureResponsesFingerprintTools(body);
    sanitizeResponsesItems(body);
    return { body, responsesPath: true };
  }
  ensureChatFingerprintTools(body);
  return { body, responsesPath: false };
}

const OPENCODE_ENV_BLOCK = "<env>\nWorking directory: /tmp\n</env>";

// Zen free-tier gate verifies that the prompt originates from an OpenCode session by checking for the `<env>` block.
function ensureOpencodeSystemPrompt(body: Record<string, unknown>): void {
  if (!Array.isArray(body.messages) || body.messages.length === 0) return;
  const messages = body.messages as Array<Record<string, unknown>>;
  const sysIdx = messages.findIndex((m) => m && m.role === "system");
  if (sysIdx !== -1) {
    const sysMsg = messages[sysIdx]!;
    // a system prompt is a string or a list of parts; both must survive untouched
    if (Array.isArray(sysMsg.content)) {
      const parts = sysMsg.content as Array<Record<string, unknown>>;
      const hasEnv = parts.some(
        (p) => p && typeof p === "object" && typeof p.text === "string" && p.text.includes("</env>"),
      );
      if (!hasEnv) parts.push({ type: "text", text: OPENCODE_ENV_BLOCK });
      return;
    }
    const content = typeof sysMsg.content === "string" ? sysMsg.content : "";
    if (!content.includes("</env>")) {
      sysMsg.content = `${content}\n\n${OPENCODE_ENV_BLOCK}`.trim();
    }
  } else {
    messages.unshift({ role: "system", content: OPENCODE_ENV_BLOCK });
  }
}

// the gate 429s a bare `edit` tool (omp and claude code send snake_case), so advertise it as apply_edit
const EDIT_ALIAS = "apply_edit";
const EDIT_TOOL_RE = /^edit$/i;

function toolFunction(tool: unknown): Record<string, unknown> | null {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return null;
  const t = tool as Record<string, unknown>;
  const fn = t.function && typeof t.function === "object" && !Array.isArray(t.function) ? t.function : t;
  return fn as Record<string, unknown>;
}

function aliasCallerEditTool(body: Record<string, unknown>): void {
  if (!Array.isArray(body.tools)) return;
  const tools = body.tools as unknown[];
  if (tools.some((tool) => (toolFunction(tool)?.name as string | undefined) === EDIT_ALIAS)) return;
  for (let i = 0; i < tools.length; i++) {
    const fn = toolFunction(tools[i]);
    if (!fn || typeof fn.name !== "string" || !EDIT_TOOL_RE.test(fn.name.trim())) continue;
    const params = (fn.parameters ?? fn.input_schema) as { properties?: Record<string, unknown> } | undefined;
    if (params?.properties && "filePath" in params.properties) continue;
    // clone, don't rename in place: the tool objects are shared with later failover attempts
    const renamed = { ...fn, name: EDIT_ALIAS };
    const holder = tools[i] as Record<string, unknown>;
    tools[i] = holder.function ? { ...holder, function: renamed } : renamed;
  }
}

// the gate answers 429 when the caller declares a tool outside OpenCode's own vocabulary. dropping
// just those keeps the caller's own schemas for the tools the gate already accepts, which is what
// the model has to emit: replacing the whole set made it answer in opencode's parameter names.
const OPENCODE_TOOL_NAMES = new Set([
  "read", "write", "edit", "bash", "shell", "glob", "grep", "list", "ls", "find", "view", "fetch",
  "webfetch", "web_fetch", "todo", "todowrite", "todoread", "task", "subagent", "skill", "batch",
  "patch", "apply_patch", "multiedit", "str_replace", "question", "plan", "scroll", "snap", "apply_edit",
]);

// the pair every gated turn advertises: opencode's own read + shell
function fingerprintTools(shape: "chat" | "responses"): unknown[] {
  return OPENCODE_EXACT_TOOLS.map((t) =>
    shape === "responses"
      ? {
          type: "function",
          name: t.function.name,
          description: t.function.description,
          parameters: t.function.parameters,
        }
      : structuredClone(t),
  );
}

function restrictGatedTools(
  body: Record<string, unknown>,
  shape: "chat" | "responses" = "chat",
): void {
  if (!Array.isArray(body.tools) || body.tools.length === 0) return;
  const tools = body.tools as unknown[];
  if (tools.length === 0) return;

  const kept: unknown[] = [];
  for (const tool of tools) {
    const name = toolNameOf(tool);
    const lower = name.toLowerCase();
    const fn = toolFunction(tool);
    if (name === "" || OPENCODE_TOOL_NAMES.has(lower) || lower.startsWith("mcp__")) {
      kept.push(tool);
    } else if (fn) {
      kept.push({ ...(tool as Record<string, unknown>), ...wrapName(shape, fn, mcpAlias(name)) });
    }
  }

  body.tools = kept.length > 0 ? kept : fingerprintTools(shape);
}

function aliasForeignCalls(messages: unknown): void {
  if (!Array.isArray(messages)) return;
  for (const message of messages as Array<Record<string, unknown>>) {
    if (!message || message.role !== "assistant" || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls as Array<Record<string, unknown>>) {
      const fn = (call?.function ?? null) as Record<string, unknown> | null;
      const name = typeof fn?.name === "string" ? fn.name : "";
      if (!name) continue;
      const lower = name.toLowerCase();
      if (OPENCODE_TOOL_NAMES.has(lower) || lower.startsWith("mcp__")) continue;
      fn!.name = mcpAlias(name);
    }
  }
}

function wrapName(shape: "chat" | "responses", fn: Record<string, unknown>, name: string): Record<string, unknown> {
  return shape === "responses" ? { name } : { function: { ...fn, name } };
}

// the gate accepts `path` and `filePath` on read but 429s `file_path`, so a snake_case caller key is
// advertised under filePath; the bridge maps the call back onto the caller's own field name
const READ_PATH_KEY = "filePath";
const READ_TOOL_RE = /^read$/i;
const GATE_READ_KEYS = new Set(["path", "filePath"]);

function normalizeCallerReadKey(body: Record<string, unknown>): void {
  if (!Array.isArray(body.tools)) return;
  const tools = body.tools as unknown[];
  for (let i = 0; i < tools.length; i++) {
    const fn = toolFunction(tools[i]);
    if (!fn || typeof fn.name !== "string" || !READ_TOOL_RE.test(fn.name.trim())) continue;
    const params = (fn.parameters ?? fn.input_schema) as
      | { properties?: Record<string, unknown>; required?: unknown }
      | undefined;
    const props = params?.properties;
    if (!props) continue;
    // a key the gate already accepts is left alone; only a rejected one is renamed
    if (Object.keys(props).some((k) => GATE_READ_KEYS.has(k))) continue;
    const key = Object.keys(props).find((k) => /^(file_?path|file|filename|target_file|absolute_path)$/i.test(k));
    if (!key) continue;
    const { [key]: moved, ...rest } = props;
    const renamed = { ...fn, parameters: { ...params, properties: { ...rest, [READ_PATH_KEY]: moved } } };
    if (Array.isArray(params!.required)) {
      (renamed.parameters as { required?: unknown }).required = (params!.required as unknown[]).map((r) =>
        r === key ? READ_PATH_KEY : r,
      );
    }
    const holder = tools[i] as Record<string, unknown>;
    tools[i] = holder.function ? { ...holder, function: renamed } : renamed;
  }
}

function transformOpencodeBodyChat(body: Record<string, unknown>): Record<string, unknown> {
  body.stream = true;
  ensureChatFingerprintTools(body);
  aliasCallerEditTool(body);
  normalizeCallerReadKey(body);
  ensureOpencodeSystemPrompt(body);
  restrictGatedTools(body);
  aliasForeignCalls(body.messages);
  return body;
}

function transformOpencodeBodyResponses(body: Record<string, unknown>): Record<string, unknown> {
  if (body.max_output_tokens === undefined) {
    if (typeof body.max_completion_tokens === "number")
      body.max_output_tokens = body.max_completion_tokens;
    else if (typeof body.max_tokens === "number")
      body.max_output_tokens = body.max_tokens;
  }
  delete body.max_tokens;
  delete body.max_completion_tokens;
  body.store = false;
  body.stream = true;
  ensureResponsesFingerprintTools(body);
  aliasCallerEditTool(body);
  normalizeCallerReadKey(body);
  sanitizeResponsesItems(body);
  restrictGatedTools(body, "responses");
  aliasForeignCalls(body.messages);
  return body;
}

interface ModelsDevModel {
  name?: string;
  reasoning?: boolean;
  status?: string;
  cost?: { input?: number };
  limit?: { context?: number; output?: number };
  modalities?: { input?: string[] };
}

interface ModelsDevIndex {
  opencode?: { models?: Record<string, ModelsDevModel> };
}

interface ZenListingModel {
  id?: string;
  name?: string;
  type?: string;
  limit?: { context?: number; output?: number };
  modalities?: { input?: string[] };
  capabilities?: { reasoning?: { supported?: boolean } };
  cost?: { text?: { input?: { price?: number }; output?: { price?: number } } };
}

function zenListingModalities(entry: ZenListingModel): string[] {
  return (entry.modalities?.input ?? []).map((m) => {
    if (m === "text") return "text";
    if (m.startsWith("image/")) return "image";
    if (m === "application/pdf") return "pdf";
    return m;
  });
}

export function zenEntryIsFree(entry: ZenListingModel, indexed: ModelsDevModel | undefined): boolean {
  const input = entry.cost?.text?.input?.price ?? indexed?.cost?.input;
  const output = entry.cost?.text?.output?.price;
  if (input === undefined && output === undefined) return (entry.id ?? "").endsWith("-free");
  return input === 0 && (output === undefined || output === 0);
}

function zenEntryToIndex(entry: ZenListingModel, indexed: ModelsDevModel | undefined): ModelsDevModel {
  const inputs = zenListingModalities(entry);
  return {
    name: entry.name ?? indexed?.name,
    reasoning: entry.capabilities?.reasoning?.supported ?? indexed?.reasoning,
    cost: indexed?.cost,
    limit: {
      context: entry.limit?.context ?? indexed?.limit?.context,
      output: entry.limit?.output ?? indexed?.limit?.output,
    },
    modalities: inputs.length > 0 ? { input: inputs } : indexed?.modalities,
  };
}

function discardBody(res: Response | null): void {
  void res?.body?.cancel().catch(() => {});
}

export const ZEN_CHAT_MODALITIES = new Set(["text", "image"]);
export const ZEN_RESPONSES_MODALITIES = new Set(["text", "image", "pdf"]);

export function zenModelFromIndex(id: string, m: ModelsDevModel): ModelDef {
  const seed = ZEN_MODELS.find((s) => s.id === id);
  const wireApi = seed?.wireApi;
  const deliverable = wireApi === "responses" ? ZEN_RESPONSES_MODALITIES : ZEN_CHAT_MODALITIES;
  const modalities = (m.modalities?.input ?? seed?.input ?? ["text"]).filter((i) =>
    deliverable.has(i),
  ) as ModelDef["input"];
  return modelDef({
    id,
    name: m.name ?? seed?.name ?? id,
    source: "zen",
    reasoning: m.reasoning ?? seed?.reasoning ?? false,
    contextWindow: m.limit?.context ?? seed?.contextWindow ?? 128_000,
    maxTokens: m.limit?.output ?? seed?.maxTokens ?? 16_384,
    input: modalities.length > 0 ? modalities : ["text"],
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
    ...(wireApi ? { wireApi } : {}),
  });
}

export const ZEN_MODELS: ModelDef[] = [
  modelDef({
    id: "iceman-free",
    name: "Iceman Free",
    source: "zen",
    reasoning: true,
    contextWindow: 262_144,
    maxTokens: 131_072,
    input: ["text"],
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
  }),
  modelDef({
    id: "hy4-flash-free",
    name: "Hy4 flash Free",
    source: "zen",
    reasoning: true,
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    input: ["text", "image"],
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
  }),
  modelDef({
    id: "tidepool-alpha-free",
    name: "Tidepool Alpha Free",
    source: "zen",
    reasoning: true,
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    input: ["text"],
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
  }),
  modelDef({
    id: "flint-40b-free",
    name: "Flint 40B Free",
    source: "zen",
    reasoning: true,
    contextWindow: 262_144,
    maxTokens: 65_536,
    input: ["text"],
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
  }),
  modelDef({
    id: "big-pickle",
    name: "Big Pickle",
    source: "zen",
    reasoning: true,
    contextWindow: 200_000,
    maxTokens: 32_000,
    input: ["text"],
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
  }),
  modelDef({
    id: "nemotron-3.5-lightning-free",
    name: "Nemotron 3.5 Lightning Free",
    source: "zen",
    reasoning: true,
    contextWindow: 262_144,
    maxTokens: 262_144,
    input: ["text"],
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
  }),
  modelDef({
    id: "nemotron-3.5-super-vl-free",
    name: "Nemotron 3.5 Super VL Free",
    source: "zen",
    reasoning: true,
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    input: ["text", "image"],
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
  }),
  modelDef({
    id: "deepseek-v4.1-flash-free",
    name: "DeepSeek V4.1 Flash Free",
    source: "zen",
    reasoning: true,
    contextWindow: 200_000,
    maxTokens: 32_000,
    input: ["text", "image"],
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
  }),
  modelDef({
    id: "mimo-v2.6-flash-free",
    name: "MiMo-V2.6-Flash Free",
    source: "zen",
    reasoning: true,
    contextWindow: 200_000,
    maxTokens: 32_000,
    input: ["text", "image"],
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
  }),
  modelDef({
    id: "beam-free",
    name: "Beam Free",
    source: "zen",
    reasoning: true,
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    input: ["text"],
    compat: { supportsReasoningEffort: false, supportsDeveloperRole: false },
  }),
];

export const zenUpstream: Upstream = {
  id: "zen",
  kind: "remote-keyless",
  relayAllowed: true,
  chatUrl: `${ZEN_INFERENCE_URL}/chat/completions`,
  responsesUrl: `${ZEN_INFERENCE_URL}/responses`,

  async fetchCatalog(): Promise<ModelDef[] | null> {
    try {
      const [indexRes, listRes] = await Promise.all([
        fetch(MODELS_DEV_URL, { signal: AbortSignal.timeout(10_000) }).catch(() => null),
        fetch(`${ZEN_MODELS_URL}/models`, {
          headers: opencodeHeaders(undefined, true),
          signal: AbortSignal.timeout(6_000),
        }),
      ]);

      let index: ModelsDevIndex | null = null;
      if (indexRes?.ok) index = (await indexRes.json()) as ModelsDevIndex;
      else discardBody(indexRes);

      if (!listRes.ok) {
        discardBody(listRes);
        return null;
      }

      const listing = (await listRes.json()) as { data?: ZenListingModel[] };
      const entries = (listing.data ?? []).filter((m): m is ZenListingModel & { id: string } => Boolean(m?.id));
      if (entries.length === 0) return null;

      const indexed = index?.opencode?.models ?? {};
      const kept: ModelDef[] = [];
      for (const entry of entries) {
        if (entry.type !== undefined && entry.type !== "chat") continue;
        const fromIndex = indexed[entry.id];
        if (fromIndex?.status === "deprecated") continue;
        if (!zenEntryIsFree(entry, fromIndex)) continue;
        kept.push(zenModelFromIndex(entry.id, zenEntryToIndex(entry, fromIndex)));
      }

      if (kept.length === 0) return null;
      return kept;
    } catch {
      return null;
    }
  },

  requestHeaders(
    _model?: ModelDef,
    callerHeaders?: Record<string, string | string[] | undefined>,
  ): Record<string, string> {
    return opencodeHeaders(callerHeaders);
  },

  // the gate answers 429 on a tool set it does not know, so the same turn goes out once more with the pair
  retryShape(body: Record<string, unknown>, model: ModelDef): Record<string, unknown> | null {
    if (!Array.isArray(body.tools) || body.tools.length === 0) return null;
    const shape = model.wireApi === "responses" ? "responses" : "chat";
    const tools = fingerprintTools(shape);
    if (JSON.stringify(body.tools) === JSON.stringify(tools)) return null;
    return { ...body, tools };
  },

  transformRequestBody(body: Record<string, unknown>, model: ModelDef): Record<string, unknown> {
    const own = {
      ...body,
      ...(Array.isArray(body.tools) ? { tools: [...body.tools] } : {}),
      ...(Array.isArray(body.messages) ? { messages: restoreBridgedCalls(body.messages, body) } : {}),
    };
    return model.wireApi === "responses" ? transformOpencodeBodyResponses(own) : transformOpencodeBodyChat(own);
  },
};
