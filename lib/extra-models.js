// Extra panel members ranked by the Artificial Analysis Intelligence Index (via OpenRouter).
//
// Once every 14 days, fetch model scores from OpenRouter (no auth), list available free
// candidates from NVIDIA NIM (/v1/models, only when a NIM key exists) and OpenCode
// (`opencode models`, `opencode/<name>-free` only), filter out non-LLM ids and families
// already represented in the panel, probe eligible candidates with at most 8 in flight
// (timeout = CONSULT_EXTRA_TIMEOUT, default 180 s), and store scored candidates plus any
// unscored candidates whose refresh probe returned HTTP 200 with a non-empty text answer,
// along with per-model health. Picks are chosen at read time (default 8; env
// CONSULT_EXTRA_MODELS, 0 = off): exclude only models with the same normalised name as
// one already in the panel (engine defaults and chains), drop gone models, then fill slots
// with families not yet in the panel or picks first (scored by score, then unscored), then fill
// remaining free slots with same-family models in the same order. A model that timed out is
// skipped for 7 days. Nothing here ever blocks a consult or throws.
//
// Cache: <CLAUDE_BRIDGES_CACHE_DIR || ~/.cache/claude-bridges>/extra-models.json
//   { "checkedAt": <ms>,                               // last SUCCESSFUL refresh; 0 = never
//     "attemptAt": <ms>,                               // last attempt, stamped before network work
//     "candidates": [{ "spec", "score", "vendor", "stem" }],  // score is number or null
//     "health": { "<spec>": { "timeoutAt"?, "goneAt"? } },
//     "error": null|"string" }                         // last refresh failure, redacted
// No key material is ever stored.
//
// Stale = checkedAt is older than 14 days AND attemptAt is older than 1 day, so a failing
// refresh is retried daily instead of silencing refreshes for the full TTL.
// Scores come from artificialanalysis.ai via OpenRouter.

import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { spawn } from "node:child_process";
import {
  NIM_CHAIN,
  OPENROUTER_CHAIN,
  OPENCODE_CHAIN,
  OPENCODE_FAMILY,
  GEMINI_CHAIN,
  DEFAULT_NIM_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  DEFAULT_OPENCODE_MODEL,
  DEFAULT_AGY_MODEL,
  DEFAULT_AGY_FALLBACK_MODEL,
  DEFAULT_GEMAPP_MODEL,
  DEFAULT_AZURE_MODEL,
  DEFAULT_VERTEX_MODEL,
  DEFAULT_DSAPI_MODEL,
  DSAPI_OR_MODEL,
  DEFAULT_KAGGLE_MODEL,
  nimChain,
  openRouterChain,
  opencodeChain,
  geminiChain,
  agyFallbackModel,
  panelModels,
  parseOpenCodeJson,
  parseSpec,
  resolveNimKey,
  redact,
  nimBase,
  opencodeArgs,
} from "./engines.js";
import { resolveOpenCode, runCli, NotInstalledError } from "./common.js";
import { cliSerialEnabled } from "./panel.js";
import { NIM_NON_CHAT_RE } from "./nim-models.js";
import { cacheFilePath, isFresh, REPO_DIR } from "./updates.js";

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
export const DEFAULT_EXTRA_MODELS = 8;
export const DEFAULT_EXTRA_TIMEOUT_SEC = 180;
export const MAX_PROBE_CONCURRENCY = 8;
export const EXTRA_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const TIMEOUT_SKIP_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_AFTER_ATTEMPT_MS = 24 * 60 * 60 * 1000;
const LIST_TIMEOUT_SEC = 30;
const LOCK_TIMEOUT_MS = 2000;
const LOCK_STALE_MS = 30 * 1000;
const NIM_MODEL_ID_RE = /^[A-Za-z0-9._\-/:]+$/;

/** Allowlist check for NIM model ids from the network (letters, digits, . _ - / :, no API key). */
export function isValidNimModelId(id, key) {
  if (typeof id !== "string" || !id || id.length > 200) return false;
  if (!NIM_MODEL_ID_RE.test(id)) return false;
  if (key && id.includes(key)) return false;
  return true;
}

export const NON_LLM_SUBSTRINGS = [
  "embed", "rerank", "guard", "safety", "reward", "parse", "ocr", "tts", "asr",
  "whisper", "translate", "video", "detector", "decision", "decider", "pii",
  "gliner", "calibration", "vision", "vlm", "vila", "neva", "fuyu", "deplot",
  "kosmos", "clip",
];
export const EXTRA_NON_LLM_RE = new RegExp(NON_LLM_SUBSTRINGS.join("|"), "i");

export function isNonLlmId(id) {
  const s = String(id || "");
  return NIM_NON_CHAT_RE.test(s) || EXTRA_NON_LLM_RE.test(s);
}

const VENDOR_ALIASES = {
  "stepfun-ai": "stepfun",
  "x-ai": "xai",
  "meta-llama": "meta",
};

const STEM_TO_VENDOR = {
  grok: "xai",
  gpt: "openai",
  o1: "openai",
  o3: "openai",
  o4: "openai",
  gemini: "google",
  gemma: "google",
  helium: "google",
  deepseek: "deepseek",
  claude: "anthropic",
  llama: "meta",
  nemotron: "nvidia",
  minimax: "minimaxai",
  glm: "z-ai",
  qwen: "qwen",
  kimi: "moonshotai",
  mimo: "xiaomi",
  step: "stepfun",
  mistral: "mistralai",
  ling: "inclusionai",
  hy: "tencent",
};

const ENGINE_PREFIX_RE = /^(?:copilot|codex|deepseek|agy|gemapp|nim|openrouter|opencode|dsapi|gemini|azure|vertex|kaggle):/i;

export function canonicalVendor(vendor) {
  const v = String(vendor || "").trim().toLowerCase();
  if (!v) return "";
  return VENDOR_ALIASES[v] || v;
}

const UNAVAILABLE_RE = /model (?:is )?unavailable/i;
const GONE_REASON_RE = /\b(?:HTTP\s+)?(?:404|410)\b/i;
const TIMEOUT_REASON_RE =
  /timed out|timeout|no response headers|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|stream stalled|rate limited|\b(?:HTTP\s+)?429\b/i;

const writeQueues = new Map();
let writeSeq = 0;

export const extraCachePath = (env = process.env, home = os.homedir()) =>
  path.join(path.dirname(cacheFilePath(env, home)), "extra-models.json");

/** Number of extra models to pick: CONSULT_EXTRA_MODELS (non-negative int), default 8, 0 = off. */
export function extraModelsLimit(env = process.env) {
  const raw = env.CONSULT_EXTRA_MODELS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_EXTRA_MODELS;
  const n = Number(String(raw).trim());
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_EXTRA_MODELS;
}

/** Timeout (seconds) for extra panel members and refresh probes: CONSULT_EXTRA_TIMEOUT, default 180. */
export function extraTimeoutSec(env = process.env) {
  const raw = env.CONSULT_EXTRA_TIMEOUT;
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_EXTRA_TIMEOUT_SEC;
  const n = Number(String(raw).trim());
  return n > 0 && Number.isFinite(n) ? n : DEFAULT_EXTRA_TIMEOUT_SEC;
}

/**
 * Normalise a model id/name for cross-provider matching:
 * lower case; drop "vendor/" prefix, ":..." suffix, "-free" suffix;
 * drop size tokens (-35b, -1t, -a3b, -e4b, ...); drop -instruct, -it, -preview, -reasoning.
 */
export function normalizeModelName(raw) {
  let s = String(raw || "").trim().toLowerCase();
  if (s.includes("/")) s = s.slice(s.lastIndexOf("/") + 1);
  s = s.replace(/:.*$/, "");
  s = s.replace(/-free$/, "");
  s = s.replace(/-(?:[ae]?\d+(?:\.\d+)?[bmt])(?=-|$)/g, "");
  s = s.replace(/-(?:instruct|it|preview|reasoning)(?=-|$)/g, "");
  return s;
}

/** "nvidia/nemotron-3-ultra-550b-a55b:free" -> { vendor: "nvidia", stem: "nemotron" }. */
export function family(id) {
  const s = String(id || "").replace(/:.*$/, "");
  const parts = s.split("/");
  if (parts.length > 1) {
    const vendor = parts[0].toLowerCase();
    const rest = parts.slice(1).join("/");
    const stem = (rest.toLowerCase().match(/^[a-z]+/) ?? [rest.toLowerCase()])[0];
    return { vendor, stem };
  }
  const lower = s.toLowerCase();
  const stem = (lower.match(/^[a-z]+/) ?? [lower])[0];
  return { vendor: "", stem };
}

/** Canonical family from a model id (vendor prefix or name stem). */
export function familyFromModelId(id) {
  const s = String(id || "").trim();
  if (!s || s.toLowerCase() === "auto") return "unknown";
  const { vendor, stem } = family(s);
  const v = canonicalVendor(vendor);
  if (v && v !== "opencode") return v;
  if (stem && STEM_TO_VENDOR[stem]) return STEM_TO_VENDOR[stem];
  if (stem) return stem;
  return "unknown";
}

/**
 * Canonical vendor/family for any panel engine label.
 * - codex, azure -> openai
 * - agy, gemapp, gemini, vertex -> google
 * - deepseek, dsapi -> deepseek
 * - grok -> xai
 * - nim / openrouter / opencode -> from model id (with stepfun-ai/x-ai/meta-llama aliases)
 * - copilot:auto -> unknown (never grouped)
 */
export function engineFamily(label, models = {}) {
  const { engine, model } = parseSpec(String(label || "").trim());
  const eng = engine.toLowerCase();
  const mod = model ? model.trim() : null;
  if (eng === "copilot") {
    if (!mod || mod.toLowerCase() === "auto") return "unknown";
    return familyFromModelId(mod);
  }
  if (eng === "codex" || eng === "azure") return "openai";
  if (eng === "agy" || eng === "gemapp" || eng === "gemini" || eng === "vertex") return "google";
  if (eng === "deepseek" || eng === "dsapi") return "deepseek";
  if (eng === "grok") return "xai";
  if (eng === "opencode") {
    const name = mod || models.opencode || DEFAULT_OPENCODE_MODEL;
    return familyFromModelId(OPENCODE_FAMILY[name] || name);
  }
  if (eng === "nim") return familyFromModelId(mod || models.nim || DEFAULT_NIM_MODEL);
  if (eng === "openrouter") return familyFromModelId(mod || models.openrouter || DEFAULT_OPENROUTER_MODEL);
  if (eng === "kaggle") return familyFromModelId(mod || models.kaggle || DEFAULT_KAGGLE_MODEL);
  return mod ? familyFromModelId(mod) : "unknown";
}

/** Group successful engine results by canonical family, keeping only families with 2+ answers. */
export function sameFamilyGroups(results, models = {}) {
  const byFamily = new Map();
  for (const r of Array.isArray(results) ? results : []) {
    if (!r?.ok || !r?.engine) continue;
    const fam = engineFamily(r.engine, models);
    if (!fam || fam === "unknown") continue;
    let list = byFamily.get(fam);
    if (!list) {
      list = [];
      byFamily.set(fam, list);
    }
    list.push(r.engine);
  }
  const groups = [];
  for (const [fam, engines] of byFamily.entries()) {
    if (engines.length >= 2) groups.push({ family: fam, engines });
  }
  return groups;
}

/**
 * One line per family with 2+ successful answers. The family has one vote and its answering members
 * share it: "[consult] same family, 1 vote shared: <label> (0.5), <label> (0.5)".
 */
export function sameFamilyLines(results, models = {}) {
  return sameFamilyGroups(results, models).map((g) => {
    const share = Number((1 / g.engines.length).toFixed(2));
    return `[consult] same family, 1 vote shared: ${g.engines.map((e) => `${e} (${share})`).join(", ")}`;
  });
}

/** Normalised model names of all panel defaults, chains, env overrides, CLI overrides, and explicit order specs. */
export function buildPanelModelSet(opts = {}, env = process.env, order = []) {
  const models = new Set();
  const add = (id) => {
    if (!id) return;
    const raw = String(id).trim();
    if (!raw || raw.toLowerCase() === "auto" || raw.toLowerCase() === "default") return;
    const norm = normalizeModelName(raw);
    if (norm) models.add(norm);
  };
  for (const id of NIM_CHAIN) add(id);
  for (const id of nimChain(env)) add(id);
  for (const id of OPENROUTER_CHAIN) add(id);
  for (const id of openRouterChain(env)) add(id);
  for (const name of OPENCODE_CHAIN) {
    add(name);
    if (OPENCODE_FAMILY[name]) add(OPENCODE_FAMILY[name]);
  }
  for (const name of opencodeChain(env)) {
    add(name);
    if (OPENCODE_FAMILY[name]) add(OPENCODE_FAMILY[name]);
  }
  for (const id of GEMINI_CHAIN) add(id);
  for (const id of geminiChain(env)) add(id);
  add(DEFAULT_AGY_MODEL);
  if (DEFAULT_AGY_FALLBACK_MODEL) add(DEFAULT_AGY_FALLBACK_MODEL);
  if (agyFallbackModel(env)) add(agyFallbackModel(env));
  add(DEFAULT_GEMAPP_MODEL);
  add(DEFAULT_AZURE_MODEL);
  add(DEFAULT_VERTEX_MODEL);
  add(DEFAULT_DSAPI_MODEL);
  add(DSAPI_OR_MODEL); // the model behind the deepseek / dsapi engines
  add(DEFAULT_KAGGLE_MODEL);
  for (const [eng, model] of Object.entries(panelModels(opts, env))) {
    add(model);
    if (eng === "opencode" && OPENCODE_FAMILY[model]) add(OPENCODE_FAMILY[model]);
  }
  for (const [eng, model] of Object.entries(panelModels({}, env))) {
    add(model);
    if (eng === "opencode" && OPENCODE_FAMILY[model]) add(OPENCODE_FAMILY[model]);
  }
  for (const spec of Array.isArray(order) ? order : []) {
    const { model } = parseSpec(spec);
    if (model) {
      add(model);
      if (OPENCODE_FAMILY[model]) add(OPENCODE_FAMILY[model]);
    }
  }
  return models;
}

export const EXCLUDED_MODELS = buildPanelModelSet();

/** True when `idOrSpec` matches a model already in the panel (normalised name). */
export function isSamePanelModel(idOrSpec, excluded = EXCLUDED_MODELS) {
  const raw = String(idOrSpec || "").trim().replace(ENGINE_PREFIX_RE, "");
  const norm = normalizeModelName(raw);
  return Boolean(norm && excluded.has(norm));
}

function buildPanelFamilies() {
  const vendors = new Set(["openai", "google", "deepseek", "xai"]);
  const stems = new Set(["deepseek", "grok"]);
  const addId = (id, skipGatewayVendor = false) => {
    if (!id) return;
    const f = family(id);
    const v = canonicalVendor(f.vendor);
    if (v && !(skipGatewayVendor && v === "opencode")) vendors.add(v);
    if (f.stem) stems.add(f.stem);
  };
  for (const id of NIM_CHAIN) addId(id);
  for (const id of OPENROUTER_CHAIN) addId(id);
  for (const name of OPENCODE_CHAIN) addId(OPENCODE_FAMILY[name] || name, true);
  for (const id of GEMINI_CHAIN) addId(id);
  addId(DEFAULT_AGY_MODEL);
  if (DEFAULT_AGY_FALLBACK_MODEL) addId(DEFAULT_AGY_FALLBACK_MODEL);
  addId(DEFAULT_GEMAPP_MODEL);
  addId(DEFAULT_AZURE_MODEL);
  addId(DEFAULT_VERTEX_MODEL);
  addId(DEFAULT_DSAPI_MODEL);
  addId(DEFAULT_KAGGLE_MODEL);
  return { vendors, stems };
}

export const PANEL_FAMILIES = buildPanelFamilies();

function sanitizeHealth(raw) {
  const health = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return health;
  for (const [spec, entry] of Object.entries(raw)) {
    if (!spec || !entry || typeof entry !== "object") continue;
    const clean = {};
    if (Number.isFinite(entry.timeoutAt)) clean.timeoutAt = entry.timeoutAt;
    if (Number.isFinite(entry.goneAt)) clean.goneAt = entry.goneAt;
    if (Object.keys(clean).length) health[spec] = clean;
  }
  return health;
}

function isValidScore(score) {
  return typeof score === "number" && Number.isFinite(score);
}

function sanitizeCandidates(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const c of raw) {
    if (!c || typeof c.spec !== "string" || !c.spec) continue;
    const score = isValidScore(c.score) ? c.score : c.score === null ? null : undefined;
    if (score === undefined) continue;
    out.push({
      spec: c.spec,
      score,
      vendor: typeof c.vendor === "string" ? c.vendor : "",
      stem: typeof c.stem === "string" ? c.stem : "",
    });
  }
  return out;
}

function writeExtraCacheAtomic(file, cache) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${++writeSeq}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, file);
  } catch {
    /* cache is best effort */
  }
}

function isPidDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return e?.code === "ESRCH";
  }
}

function isLockStale(lockFile, staleMs) {
  try {
    const stat = fs.statSync(lockFile);
    if (Date.now() - stat.mtimeMs > staleMs) return true;
    try {
      const meta = JSON.parse(fs.readFileSync(lockFile, "utf8"));
      if (meta && Number.isInteger(meta.pid) && meta.pid !== process.pid && isPidDead(meta.pid)) return true;
    } catch {
      /* ignore corrupt/partial lock metadata; mtime check still recovers it */
    }
    return false;
  } catch {
    return false;
  }
}

async function acquireCacheLock(lockFile, { timeoutMs = LOCK_TIMEOUT_MS, staleMs = LOCK_STALE_MS } = {}) {
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  } catch {
    return false;
  }
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      try {
        fs.writeFileSync(fd, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (e) {
      if (e?.code !== "EEXIST") return false;
      if (isLockStale(lockFile, staleMs)) {
        try {
          fs.unlinkSync(lockFile);
          continue;
        } catch (err) {
          // ENOENT: another process removed it first, so retry. Anything else (read-only cache
          // directory, permissions) never goes away: give up instead of spinning on it.
          if (err?.code === "ENOENT") continue;
          return false;
        }
      }
      if (Date.now() >= deadline) return false;
      const delay = 10 + Math.floor(Math.random() * 15);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

function releaseCacheLock(lockFile) {
  try {
    fs.unlinkSync(lockFile);
  } catch {
    /* best effort */
  }
}

/** Serialize read-modify-write in-process and across processes using a best-effort lock file. Never throws. */
export function withCacheLock(file, fn, lockOpts = {}) {
  const lockFile = `${file}.lock`;
  return serializeWrite(file, async () => {
    const acquired = await acquireCacheLock(lockFile, lockOpts);
    try {
      return await fn();
    } finally {
      if (acquired) releaseCacheLock(lockFile);
    }
  });
}

function serializeWrite(file, fn) {
  const key = path.resolve(file);
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  writeQueues.set(key, next);
  next.finally(() => {
    if (writeQueues.get(key) === next) writeQueues.delete(key);
  });
  return next;
}

/** Wait for all queued in-process extra-model cache writes to finish. */
export async function flushExtraHealth() {
  while (writeQueues.size) {
    await Promise.allSettled([...writeQueues.values()]);
  }
}

export function readExtraCache(file) {
  try {
    const c = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Number.isFinite(c.checkedAt) || !Array.isArray(c.candidates)) return null;
    const attemptAt = Number.isFinite(c.attemptAt) ? c.attemptAt : c.checkedAt;
    return {
      checkedAt: c.checkedAt,
      attemptAt,
      candidates: sanitizeCandidates(c.candidates),
      health: sanitizeHealth(c.health),
      error: typeof c.error === "string" ? c.error : null,
    };
  } catch {
    return null;
  }
}

/** Due for a refresh: last success older than 14 days and last attempt older than 1 day. */
export function isStale(cache, now = Date.now()) {
  if (!cache) return true;
  return !isFresh(cache, now, EXTRA_TTL_MS) && !isFresh({ checkedAt: cache.attemptAt }, now, RETRY_AFTER_ATTEMPT_MS);
}

/**
 * Classify a run result or probe outcome for health tracking.
 * -> "ok" | "timeout" | "gone" | null (no health change).
 */
export function classifyHealthOutcome(outcome) {
  if (typeof outcome === "string") {
    return outcome === "ok" || outcome === "timeout" || outcome === "gone" ? outcome : null;
  }
  if (!outcome || typeof outcome !== "object") return null;
  if (outcome.ok === true) return "ok";
  const status = Number(outcome.status);
  const reason = String(outcome.reason || "");
  if (status === 404 || status === 410 || UNAVAILABLE_RE.test(reason) || GONE_REASON_RE.test(reason)) {
    return "gone";
  }
  if (outcome.cut === true || outcome.timedOut === true || status === 429 || TIMEOUT_REASON_RE.test(reason)) {
    return "timeout";
  }
  return null;
}

function healthEntryTimestamp(entry) {
  if (!entry || typeof entry !== "object") return -Infinity;
  return Math.max(
    Number.isFinite(entry.timeoutAt) ? entry.timeoutAt : -Infinity,
    Number.isFinite(entry.goneAt) ? entry.goneAt : -Infinity,
  );
}

function applyHealthUpdate(health, spec, kind, now, { clearTimeout = true } = {}) {
  if (!spec || !kind) return health;
  const entry = { ...(health[spec] || {}) };
  if (kind === "ok") {
    if (clearTimeout) delete entry.timeoutAt;
  } else if (kind === "timeout") entry.timeoutAt = now;
  else if (kind === "gone") entry.goneAt = now;
  else return health;
  if (Object.keys(entry).length) health[spec] = entry;
  else delete health[spec];
  return health;
}

/**
 * Record one extra member's health outcome into the cache.
 * Writes are serialised in-process and across processes via lock file, re-read before each write,
 * and committed via temp file + rename. Never throws.
 */
export function recordExtraHealth(
  spec,
  outcome,
  {
    env = process.env,
    home = os.homedir(),
    file = extraCachePath(env, home),
    now = Date.now(),
    lockOpts,
  } = {},
) {
  const kind = classifyHealthOutcome(outcome);
  if (!spec || !kind) return Promise.resolve(null);
  return withCacheLock(file, () => {
    const current = readExtraCache(file) ?? {
      checkedAt: 0,
      attemptAt: 0,
      candidates: [],
      health: {},
      error: null,
    };
    const health = applyHealthUpdate({ ...current.health }, spec, kind, now, { clearTimeout: true });
    const updated = { ...current, health };
    writeExtraCacheAtomic(file, updated);
    return updated;
  }, lockOpts).catch(() => null);
}

/** Build normName -> { score, vendor, stem, id } from OpenRouter /api/v1/models JSON, keeping highest score on collision. */
export function buildScoreIndex(data) {
  const index = new Map();
  for (const m of Array.isArray(data) ? data : []) {
    const id = m?.id;
    const score = m?.benchmarks?.artificial_analysis?.intelligence_index;
    if (typeof id !== "string" || !id || typeof score !== "number" || !Number.isFinite(score)) continue;
    const norm = normalizeModelName(id);
    if (!norm) continue;
    const prev = index.get(norm);
    if (!prev || score > prev.score) {
      index.set(norm, { score, vendor: family(id).vendor, stem: family(id).stem, id });
    }
  }
  return index;
}

async function fetchScores(fetchImpl) {
  const res = await fetchImpl(OPENROUTER_MODELS_URL, {
    signal: AbortSignal.timeout(LIST_TIMEOUT_SEC * 1000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}${detail ? `: ${detail.trim().slice(0, 200)}` : ""}`);
  }
  const body = await res.json();
  if (!Array.isArray(body?.data)) throw new Error("unexpected OpenRouter /api/v1/models response");
  return buildScoreIndex(body.data);
}

async function withTempOpenCodeDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "consult-opencode-"));
  try {
    return await fn(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

async function listNimCandidates({ base, key, fetchImpl }) {
  const res = await fetchImpl(`${base}/v1/models`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(LIST_TIMEOUT_SEC * 1000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    return { status: "error", error: `HTTP ${res.status}${detail ? `: ${detail.trim().slice(0, 200)}` : ""}`, candidates: [] };
  }
  const body = await res.json();
  const data = body?.data;
  if (!Array.isArray(data)) return { status: "error", error: "unexpected NIM /v1/models response", candidates: [] };
  const ids = [...new Set(data.map((m) => m?.id).filter((id) => isValidNimModelId(id, key)))];
  return { status: "ok", candidates: ids.map((id) => ({ spec: `nim:${id}`, source: "nim", id, name: id })) };
}

export async function defaultListOpenCode({ env, exists, run = runCli } = {}) {
  let resolved;
  try {
    resolved = resolveOpenCode({ env, exists });
  } catch (e) {
    if (e instanceof NotInstalledError) return { status: "skip", names: [] };
    return { status: "error", error: e?.message || String(e), names: [] };
  }
  try {
    const r = await withTempOpenCodeDir((dir) =>
      run({ cmd: resolved.cmd, args: [...resolved.pre, "models"], cwd: dir, timeoutSec: LIST_TIMEOUT_SEC }),
    );
    if (r.timedOut) return { status: "error", error: `timed out after ${LIST_TIMEOUT_SEC}s`, names: [] };
    if (r.code !== 0) {
      const detail = String(r.stderr || r.stdout || "").trim().slice(0, 200);
      return { status: "error", error: `exit ${r.code}${detail ? `: ${detail}` : ""}`, names: [] };
    }
    const names = [];
    for (const raw of String(r.stdout || "").split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("opencode/") && line.endsWith("-free")) {
        names.push(line.slice("opencode/".length));
      }
    }
    return { status: "ok", names: [...new Set(names)] };
  } catch (e) {
    return { status: "error", error: e?.message || String(e), names: [] };
  }
}

function hasNonEmptyProbeText(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const json = JSON.parse(trimmed);
      if (json && typeof json === "object" && !Array.isArray(json)) {
        if (Array.isArray(json.choices)) {
          const content = json.choices[0]?.message?.content ?? json.choices[0]?.text;
          return typeof content === "string" && content.trim().length > 0;
        }
        if (typeof json.text === "string") return json.text.trim().length > 0;
        return false;
      }
      return false;
    } catch {
      return true;
    }
  }
  return true;
}

async function defaultProbeNim({ id, base, key, fetchImpl, timeoutSec = DEFAULT_EXTRA_TIMEOUT_SEC }) {
  try {
    const res = await fetchImpl(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: id, messages: [{ role: "user", content: "Reply OK" }], max_tokens: 16 }),
      signal: AbortSignal.timeout(timeoutSec * 1000),
    });
    if (res.status === 429) return { outcome: "timeout", status: res.status, hasText: false };
    if (res.status >= 400 && res.status < 500) {
      return { outcome: "gone", status: res.status, hasText: false };
    }
    if (res.status >= 500) {
      return { outcome: "other", status: res.status, hasText: false };
    }
    const text = await res.text().catch(() => "");
    if (UNAVAILABLE_RE.test(text)) return { outcome: "gone", status: res.status, hasText: false };
    const hasText = res.status === 200 && hasNonEmptyProbeText(text);
    return { outcome: res.ok ? "ok" : "other", status: res.status, hasText };
  } catch (e) {
    if (
      e?.name === "TimeoutError" ||
      e?.name === "AbortError" ||
      TIMEOUT_REASON_RE.test(e?.message || "") ||
      TIMEOUT_REASON_RE.test(e?.cause?.code || "")
    ) {
      return { outcome: "timeout", hasText: false };
    }
    return { outcome: "other", hasText: false };
  }
}

export async function defaultProbeOpenCode({ name, env, exists, run = runCli, timeoutSec = DEFAULT_EXTRA_TIMEOUT_SEC } = {}) {
  let resolved;
  try {
    resolved = resolveOpenCode({ env, exists });
  } catch {
    return { outcome: "other", hasText: false };
  }
  try {
    const r = await withTempOpenCodeDir((dir) =>
      run({
        cmd: resolved.cmd,
        args: [...resolved.pre, ...opencodeArgs(name)],
        cwd: dir,
        input: "Reply OK",
        timeoutSec,
      }),
    );
    if (r.timedOut) return { outcome: "timeout", timedOut: true, hasText: false };
    const parsed = parseOpenCodeJson(r.stdout || "");
    const out = `${parsed.text}\n${parsed.errors.join("\n")}\n${r.stderr || ""}`;
    if (UNAVAILABLE_RE.test(out)) return { outcome: "gone", hasText: false };
    const statusMatch = out.match(/\bHTTP\s+(4\d\d)\b/i);
    if (statusMatch) {
      const code = Number(statusMatch[1]);
      if (code === 429) return { outcome: "timeout", status: code, hasText: false };
      if (code >= 400 && code < 500) return { outcome: "gone", status: code, hasText: false };
    }
    if (r.code !== 0 && GONE_REASON_RE.test(out)) return { outcome: "gone", hasText: false };
    if (r.code !== 0 && TIMEOUT_REASON_RE.test(out)) return { outcome: "timeout", hasText: false };
    const hasText = r.code === 0 && parsed.text.length > 0;
    if (r.code === 0 && !hasText) return { outcome: "other", status: 200, hasText: false };
    return { outcome: r.code === 0 ? "ok" : "other", status: r.code === 0 ? 200 : undefined, hasText };
  } catch (e) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError" || TIMEOUT_REASON_RE.test(e?.message || "")) {
      return { outcome: "timeout", hasText: false };
    }
    return { outcome: "other", hasText: false };
  }
}

function normalizeProbeOutcome(raw) {
  if (raw === true) return "ok";
  if (raw === false) return "gone";
  if (raw && typeof raw === "object") {
    const status = Number(raw.status);
    if (status === 429) return "timeout";
    if (status >= 400 && status < 500) return "gone";
    if (typeof raw.outcome === "string") return classifyHealthOutcome(raw.outcome);
  }
  return classifyHealthOutcome(raw);
}

function isUnscoredProbeQualified(raw) {
  if (raw === "ok" || raw === true) return true;
  if (!raw || typeof raw !== "object") return false;
  if (raw.timedOut === true || raw.cut === true) return false;
  if (raw.ok === false) return false;
  if (raw.outcome && raw.outcome !== "ok") return false;
  if (raw.status !== undefined && Number(raw.status) !== 200) return false;
  if (typeof raw.hasText === "boolean") return raw.hasText;
  if (typeof raw.text === "string") return raw.text.trim().length > 0;
  if (typeof raw.body === "string") return raw.body.trim().length > 0;
  return false;
}

async function mapWithConcurrency(items, limit, fn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  const workers = Math.max(1, Math.min(limit, items.length));
  let next = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    }),
  );
  return results;
}

/**
 * Filter and score all eligible candidates (scored and unscored), keeping { spec, score, vendor, stem } plus metadata.
 * Non-LLM ids and exact same-model matches (normalised name) with the panel are dropped before probing.
 */
export function buildEligibleCandidates({ scoreIndex, candidates, excluded = EXCLUDED_MODELS }) {
  const eligible = [];
  for (const c of candidates) {
    if (!c?.spec || !c?.id) continue;
    if (isNonLlmId(c.id) || isNonLlmId(c.name || "")) continue;
    if (isSamePanelModel(c.name || c.id, excluded)) continue;
    const match = scoreIndex.get(normalizeModelName(c.name || c.id));
    const candFam = c.source === "opencode" ? { vendor: "", stem: family(c.name || c.id).stem } : family(c.id);
    if (match) {
      if (isSamePanelModel(match.id, excluded)) continue;
      const orFam = { vendor: match.vendor, stem: match.stem };
      const stem = candFam.stem || orFam.stem;
      eligible.push({
        ...c,
        score: match.score,
        vendor: canonicalVendor(candFam.vendor || orFam.vendor) || STEM_TO_VENDOR[stem] || "",
        stem,
      });
    } else {
      const stem = candFam.stem;
      eligible.push({
        ...c,
        score: null,
        vendor: canonicalVendor(candFam.vendor) || STEM_TO_VENDOR[stem] || "",
        stem,
      });
    }
  }
  eligible.sort((a, b) => {
    const aScored = isValidScore(a.score);
    const bScored = isValidScore(b.score);
    if (aScored !== bScored) return aScored ? -1 : 1;
    if (aScored && b.score !== a.score) return b.score - a.score;
    return a.spec < b.spec ? -1 : a.spec > b.spec ? 1 : 0;
  });
  return eligible;
}

/**
 * Choose up to `limit` picks from cached candidates and health:
 * exclude same-model matches (normalised name) with the panel, gone entries, and entries that
 * timed out less than TIMEOUT_SKIP_MS ago;
 * keep picks unique by normalizeModelName; cap `opencode:` picks when `maxOpenCode` is set;
 * rank new families ahead of same families (within each group scored desc then unscored).
 */
export function pickExtraModels(
  cache,
  limit = DEFAULT_EXTRA_MODELS,
  now = Date.now(),
  excluded = EXCLUDED_MODELS,
  panelFamilies = PANEL_FAMILIES,
  { maxOpenCode = Infinity } = {},
) {
  if (!cache || !limit || limit <= 0) return [];
  const candidates = Array.isArray(cache.candidates) ? cache.candidates : [];
  const health = sanitizeHealth(cache.health);

  const ranked = [];
  for (const c of candidates) {
    if (!c?.spec) continue;
    const scored = isValidScore(c.score);
    if (!scored && c.score !== null) continue;
    if (isSamePanelModel(c.spec, excluded)) continue;
    const h = health[c.spec];
    if (h && Number.isFinite(h.goneAt)) continue;
    if (h && Number.isFinite(h.timeoutAt) && now - h.timeoutAt < TIMEOUT_SKIP_MS) continue;
    const stem = String(c.stem || "").toLowerCase();
    ranked.push({
      ...c,
      vendor: canonicalVendor(c.vendor) || STEM_TO_VENDOR[stem] || "",
      stem,
      norm: normalizeModelName(c.spec.replace(ENGINE_PREFIX_RE, "")),
      engine: parseSpec(c.spec).engine.toLowerCase(),
      scored,
    });
  }
  ranked.sort((a, b) => {
    if (a.scored !== b.scored) return a.scored ? -1 : 1;
    if (a.scored && b.score !== a.score) return b.score - a.score;
    return a.spec < b.spec ? -1 : a.spec > b.spec ? 1 : 0;
  });

  const picks = [];
  const pickedSpecs = new Set();
  const pickedNorms = new Set();
  let ocPicked = 0;
  const usedVendors = new Set([...(panelFamilies?.vendors ?? [])].map((v) => canonicalVendor(v)).filter(Boolean));
  const usedStems = new Set([...(panelFamilies?.stems ?? [])].map((s) => String(s || "").toLowerCase()).filter(Boolean));

  const canPick = (cand) => {
    if (pickedSpecs.has(cand.spec)) return false;
    if (cand.norm && pickedNorms.has(cand.norm)) return false;
    if (cand.engine === "opencode" && ocPicked >= maxOpenCode) return false;
    return true;
  };
  const take = (cand) => {
    pickedSpecs.add(cand.spec);
    if (cand.norm) pickedNorms.add(cand.norm);
    if (cand.engine === "opencode") ocPicked++;
    picks.push({ spec: cand.spec, score: cand.score });
  };
  const fill = (list) => {
    for (const cand of list) {
      if (picks.length >= limit) break;
      if (!canPick(cand)) continue;
      const v = cand.vendor;
      const s = cand.stem;
      if ((v && usedVendors.has(v)) || (s && usedStems.has(s))) continue;
      if (v) usedVendors.add(v);
      if (s) usedStems.add(s);
      take(cand);
    }
    for (const cand of list) {
      if (picks.length >= limit) break;
      if (!canPick(cand)) continue;
      take(cand);
    }
  };

  fill(ranked);
  return picks;
}

/** Candidates left out of the picks only because they timed out, with the time each one returns. */
export function timedOutSkips(cache, now = Date.now(), excluded = EXCLUDED_MODELS) {
  const health = sanitizeHealth(cache?.health);
  const out = [];
  for (const c of Array.isArray(cache?.candidates) ? cache.candidates : []) {
    if (!c?.spec || isSamePanelModel(c.spec, excluded)) continue;
    const h = health[c.spec];
    if (!h || Number.isFinite(h.goneAt) || !Number.isFinite(h.timeoutAt)) continue;
    if (now - h.timeoutAt < TIMEOUT_SKIP_MS) out.push({ spec: c.spec, until: h.timeoutAt + TIMEOUT_SKIP_MS });
  }
  return out;
}

/**
 * Lines that tell the caller the extra pool is short, before it runs empty without notice.
 * Empty when extras are off, no refresh has run yet, or the pool is not short because of skips or gone models.
 */
export function extraWarningLines({ cache, picks, limit, now = Date.now(), excluded = EXCLUDED_MODELS, file }) {
  const candidates = Array.isArray(cache?.candidates) ? cache.candidates : [];
  // A refresh with one failed source leaves checkedAt at 0 but still stores candidates.
  if (!limit || !cache || (!cache.checkedAt && !candidates.length && !cache.error)) return [];
  const skipped = timedOutSkips(cache, now, excluded);
  const health = sanitizeHealth(cache.health);
  const gone = candidates.filter(
    (c) => c?.spec && !isSamePanelModel(c.spec, excluded) && Number.isFinite(health[c.spec]?.goneAt),
  ).length;
  const lines = [];
  if (!picks.length) {
    lines.push(
      `[consult] WARNING: no extra model is available (0 of ${limit}); only the other panel members run.` +
        // A refresh cannot lift a timeout skip, and a failed probe restarts its 7 days.
        (skipped.length ? "" : " Refresh the list: node consult-cli.js --check-extra-models"),
    );
  } else if (picks.length < limit && (skipped.length || gone)) {
    const why = [
      skipped.length ? `${skipped.length} skipped after a timeout or HTTP 429` : "",
      gone ? `${gone} gone (404/410 or unavailable)` : "",
    ].filter(Boolean);
    lines.push(`[consult] WARNING: only ${picks.length} of ${limit} extra models are available; ${why.join(", ")}.`);
  }
  if (skipped.length) {
    const list = skipped.map((s) => `${s.spec} (back in ${Math.ceil((s.until - now) / 86_400_000)}d)`).join(", ");
    lines.push(`[consult] extra models skipped: ${list}. To bring one back now, delete its "timeoutAt" under "health" in ${file}`);
  }
  return lines;
}

/**
 * Filter, rank, probe eligible candidates (at most MAX_PROBE_CONCURRENCY in flight),
 * and return up to `limit` picks. Unscored models qualify only when their probe returns
 * HTTP 200 with a non-empty text answer.
 */
export async function selectExtraModels({
  scoreIndex,
  candidates,
  limit = DEFAULT_EXTRA_MODELS,
  probe,
  health = {},
  now = Date.now(),
  excluded = EXCLUDED_MODELS,
  panelFamilies = PANEL_FAMILIES,
  maxOpenCode = Infinity,
}) {
  if (!limit || limit <= 0) return [];
  const eligible = buildEligibleCandidates({ scoreIndex, candidates, excluded });
  const nextHealth = { ...sanitizeHealth(health) };
  let kept = eligible;
  if (probe) {
    const rawResults = await mapWithConcurrency(eligible, MAX_PROBE_CONCURRENCY, (cand) => probe(cand));
    kept = [];
    for (let i = 0; i < eligible.length; i++) {
      const cand = eligible[i];
      const raw = rawResults[i];
      if (!isValidScore(cand.score) && !isUnscoredProbeQualified(raw)) continue;
      kept.push(cand);
      applyHealthUpdate(nextHealth, cand.spec, normalizeProbeOutcome(raw), now, { clearTimeout: false });
    }
  } else {
    kept = eligible.filter((cand) => isValidScore(cand.score));
  }
  return pickExtraModels({ candidates: kept, health: nextHealth }, limit, now, excluded, panelFamilies, { maxOpenCode });
}

/**
 * Run (or skip) one refresh in-process. Throttled unless `force` (checked & stamped under lock).
 * Probes eligible candidates with at most MAX_PROBE_CONCURRENCY in flight and timeout = CONSULT_EXTRA_TIMEOUT.
 * Unscored candidates are kept only if their probe returns HTTP 200 with a non-empty text answer.
 * A failed model listing keeps that source's old candidates, records the error, and does not advance checkedAt.
 * A refresh probe success never clears timeoutAt; goneAt is cleared on a successful refresh unless newer.
 * Never throws. -> { skipped: "disabled"|"fresh"|null, cache }.
 */
export async function refreshExtraModels(opts = {}) {
  const {
    force = false,
    env = process.env,
    home = os.homedir(),
    file = extraCachePath(env, home),
    fetchImpl = fetch,
    readFile,
    exists,
    listOpenCode = () => defaultListOpenCode({ env, exists }),
    probe,
    excluded = buildPanelModelSet({}, env),
    lockOpts,
  } = opts;
  const nowExplicit = opts.now !== undefined;
  const now = nowExplicit ? opts.now : Date.now();
  const clock = opts.clock || (nowExplicit ? () => now : () => Date.now());

  const limit = extraModelsLimit(env);
  if (limit === 0) return { skipped: "disabled", cache: readExtraCache(file) };

  const key = resolveNimKey({ env, home, readFile });
  const claim = await withCacheLock(file, () => {
    const current = readExtraCache(file);
    if (!force && !isStale(current, now)) return { skip: true, cache: current };
    const base = current ?? { checkedAt: 0, attemptAt: now, candidates: [], health: {}, error: null };
    const claimed = { ...base, attemptAt: now };
    writeExtraCacheAtomic(file, claimed);
    return { skip: false, cache: claimed };
  }, lockOpts);
  if (claim.skip) return { skipped: "fresh", cache: claim.cache };

  const timeoutSec = extraTimeoutSec(env);
  let scoreIndex;
  try {
    scoreIndex = await fetchScores(fetchImpl);
  } catch (e) {
    const why = e?.name === "TimeoutError" ? `timed out after ${LIST_TIMEOUT_SEC}s` : e?.message || String(e);
    const cache = await withCacheLock(file, () => {
      const current = readExtraCache(file) ?? { checkedAt: 0, attemptAt: now, candidates: [], health: {}, error: null };
      const next = { ...current, attemptAt: now, error: redact(`score fetch failed: ${why}`, key) };
      writeExtraCacheAtomic(file, next);
      return next;
    }, lockOpts);
    return { skipped: null, cache };
  }

  const rawCandidates = [];
  const failedSources = new Set();
  const sourceErrors = [];

  if (key) {
    try {
      const nimRes = await listNimCandidates({ base: nimBase(env), key, fetchImpl });
      if (nimRes.status === "ok") rawCandidates.push(...nimRes.candidates);
      else {
        failedSources.add("nim");
        sourceErrors.push(`NIM list failed: ${nimRes.error}`);
      }
    } catch (e) {
      failedSources.add("nim");
      const why = e?.name === "TimeoutError" ? `timed out after ${LIST_TIMEOUT_SEC}s` : e?.message || String(e);
      sourceErrors.push(`NIM list failed: ${why}`);
    }
  }

  try {
    const ocRes = await listOpenCode();
    if (Array.isArray(ocRes)) {
      for (const raw of ocRes) {
        const line = String(raw || "").trim();
        const name = line.startsWith("opencode/") ? line.slice("opencode/".length) : line;
        if (name && name.endsWith("-free")) {
          rawCandidates.push({ spec: `opencode:${name}`, source: "opencode", id: `opencode/${name}`, name });
        }
      }
    } else if (ocRes && typeof ocRes === "object") {
      if (ocRes.status === "error" || ocRes.ok === false) {
        failedSources.add("opencode");
        sourceErrors.push(`opencode list failed: ${ocRes.error || "unknown error"}`);
      } else if (ocRes.status !== "skip" && ocRes.skipped !== true) {
        for (const raw of Array.isArray(ocRes.names) ? ocRes.names : []) {
          const line = String(raw || "").trim();
          const name = line.startsWith("opencode/") ? line.slice("opencode/".length) : line;
          if (name && name.endsWith("-free")) {
            rawCandidates.push({ spec: `opencode:${name}`, source: "opencode", id: `opencode/${name}`, name });
          }
        }
      }
    }
  } catch (e) {
    failedSources.add("opencode");
    const why = e?.name === "TimeoutError" ? `timed out after ${LIST_TIMEOUT_SEC}s` : e?.message || String(e);
    sourceErrors.push(`opencode list failed: ${why}`);
  }

  const eligible = buildEligibleCandidates({ scoreIndex, candidates: rawCandidates, excluded });
  const probeFn = probe || (async (cand) => {
    if (cand.source === "nim") {
      return defaultProbeNim({ id: cand.id, base: nimBase(env), key, fetchImpl, timeoutSec });
    }
    return defaultProbeOpenCode({ name: cand.name, env, exists, timeoutSec });
  });

  const probeResults = await mapWithConcurrency(eligible, MAX_PROBE_CONCURRENCY, async (cand) => {
    let raw;
    try {
      raw = await probeFn(cand);
    } catch (e) {
      if (e?.name === "TimeoutError" || e?.name === "AbortError" || TIMEOUT_REASON_RE.test(e?.message || "")) {
        raw = { outcome: "timeout", hasText: false };
      } else {
        raw = { outcome: "other", hasText: false };
      }
    }
    return { raw, endedAt: clock() };
  });

  const storedCandidates = [];
  const storedProbes = [];
  for (let i = 0; i < eligible.length; i++) {
    const cand = eligible[i];
    const { raw, endedAt } = probeResults[i];
    if (!isValidScore(cand.score) && !isUnscoredProbeQualified(raw)) continue;
    storedCandidates.push({ spec: cand.spec, score: cand.score, vendor: cand.vendor, stem: cand.stem });
    storedProbes.push({ spec: cand.spec, outcome: normalizeProbeOutcome(raw), endedAt });
  }

  const cache = await withCacheLock(file, () => {
    const current = readExtraCache(file);
    const allSucceeded = failedSources.size === 0;
    const nextCandidates = [...storedCandidates];
    if (failedSources.size) {
      for (const old of current?.candidates ?? []) {
        const src = parseSpec(old.spec).engine.toLowerCase();
        if (failedSources.has(src)) nextCandidates.push(old);
      }
    }

    const nextHealth = {};
    for (const [spec, entry] of Object.entries(current?.health ?? {})) {
      const src = parseSpec(spec).engine.toLowerCase();
      if (failedSources.has(src)) {
        nextHealth[spec] = { ...entry };
      } else if (Number.isFinite(entry?.timeoutAt)) {
        // Successful refresh clears old goneAt flags while preserving timeoutAt.
        nextHealth[spec] = { timeoutAt: entry.timeoutAt };
      }
    }
    for (const { spec, outcome, endedAt } of storedProbes) {
      const existing = current?.health?.[spec];
      if (existing && healthEntryTimestamp(existing) > endedAt) {
        nextHealth[spec] = { ...existing };
        continue;
      }
      applyHealthUpdate(nextHealth, spec, outcome, endedAt, { clearTimeout: false });
    }

    const next = {
      checkedAt: allSucceeded ? now : (current?.checkedAt ?? 0),
      attemptAt: now,
      candidates: nextCandidates,
      health: nextHealth,
      error: sourceErrors.length ? redact(sourceErrors.join("; "), key) : null,
    };
    writeExtraCacheAtomic(file, next);
    return next;
  }, lockOpts);

  return { skipped: null, cache };
}

/** Spawn `consult-cli.js --refresh-extra-models` detached. */
export function spawnExtraRefresh() {
  try {
    const child = spawn(process.execPath, [path.join(REPO_DIR, "consult-cli.js"), "--refresh-extra-models"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* best effort */
  }
}

/**
 * Cheap, synchronous view for short-lived callers: picks computed at read time from the cache
 * (capped at CONSULT_EXTRA_MODELS), plus a detached refresh when the cache is stale. Never touches the network.
 */
export function peekExtraModels({
  env = process.env,
  home = os.homedir(),
  file = extraCachePath(env, home),
  now = Date.now(),
  detach = spawnExtraRefresh,
  excluded = buildPanelModelSet({}, env),
  panelFamilies = PANEL_FAMILIES,
  maxOpenCode = cliSerialEnabled(env) ? 1 : Infinity,
  warn,
} = {}) {
  const limit = extraModelsLimit(env);
  if (limit === 0) return [];
  const cache = readExtraCache(file);
  if (isStale(cache, now)) detach?.();
  const picks = pickExtraModels(cache, limit, now, excluded, panelFamilies, { maxOpenCode });
  if (warn) for (const line of extraWarningLines({ cache, picks, limit, now, excluded, file })) warn(line);
  return picks;
}
