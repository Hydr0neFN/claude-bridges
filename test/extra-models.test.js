import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_EXTRA_MODELS,
  DEFAULT_EXTRA_TIMEOUT_SEC,
  MAX_PROBE_CONCURRENCY,
  NON_LLM_SUBSTRINGS,
  TIMEOUT_SKIP_MS,
  extraWarningLines,
  timedOutSkips,
  normalizeModelName,
  family,
  buildScoreIndex,
  buildPanelModelSet,
  isSamePanelModel,
  isValidNimModelId,
  canonicalVendor,
  familyFromModelId,
  engineFamily,
  sameFamilyGroups,
  sameFamilyLines,
  isNonLlmId,
  pickExtraModels,
  selectExtraModels,
  refreshExtraModels,
  peekExtraModels,
  readExtraCache,
  defaultListOpenCode,
  defaultProbeOpenCode,
  withCacheLock,
  isStale,
  extraModelsLimit,
  extraTimeoutSec,
  extraCachePath,
  classifyHealthOutcome,
  recordExtraHealth,
  flushExtraHealth,
  OPENROUTER_MODELS_URL,
} from "../lib/extra-models.js";
import { parseArgs } from "../lib/args.js";
import { reserveBlocked, nimTimeoutSec, openRouterTimeoutSec, runSpec } from "../lib/engines.js";
import { executeModeAll, executeRound2, optsForSpec } from "../consult-cli.js";
import { readRound1Extras, writeRound1Extras } from "../lib/round2.js";
import { runEnvelope } from "../lib/cli-json.js";

// Built at runtime so no key-shaped literal lands in the repo.
const FAKE_KEY = "nv" + "api-" + "y".repeat(20);
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 1);

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "consult-cli.js");

function ctx(extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-extra-"));
  return {
    dir,
    file: path.join(dir, "extra-models.json"),
    env: { NIM_API_KEY: FAKE_KEY, CLAUDE_BRIDGES_CACHE_DIR: dir, ...extraEnv },
    home: dir,
  };
}

const noKeyFile = () => {
  throw new Error("no key file");
};

const orRes = (items) =>
  new Response(
    JSON.stringify({
      data: items.map(({ id, score }) => ({
        id,
        ...(score !== undefined
          ? { benchmarks: { artificial_analysis: { intelligence_index: score } } }
          : {}),
      })),
    }),
    { status: 200 },
  );

const nimListRes = (ids) =>
  new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 });

test("defaults: N = 8 and CONSULT_EXTRA_TIMEOUT = 180", () => {
  assert.equal(DEFAULT_EXTRA_MODELS, 8);
  assert.equal(extraModelsLimit({}), 8);
  assert.equal(extraModelsLimit({ CONSULT_EXTRA_MODELS: "" }), 8);
  assert.equal(extraModelsLimit({ CONSULT_EXTRA_MODELS: "0" }), 0);
  assert.equal(extraModelsLimit({ CONSULT_EXTRA_MODELS: "3" }), 3);
  assert.equal(DEFAULT_EXTRA_TIMEOUT_SEC, 180);
  assert.equal(extraTimeoutSec({}), 180);
  assert.equal(extraTimeoutSec({ CONSULT_EXTRA_TIMEOUT: "" }), 180);
  assert.equal(extraTimeoutSec({ CONSULT_EXTRA_TIMEOUT: "90" }), 90);
  assert.equal(extraTimeoutSec({ CONSULT_EXTRA_TIMEOUT: "bad" }), 180);
  assert.equal(MAX_PROBE_CONCURRENCY, 8);
});

test("normalizeModelName: required matching pairs", () => {
  assert.equal(normalizeModelName("stepfun-ai/step-5-preview"), normalizeModelName("stepfun/step-5"));
  assert.equal(normalizeModelName("qwen/qwen4-35b-a3b"), normalizeModelName("qwen/qwen4-35b-a3b"));
  assert.equal(normalizeModelName("nemotron-3.5-super-vl-free"), normalizeModelName("nvidia/nemotron-3.5-super-vl"));
});

test("normalizeModelName: drops vendor, :suffix, -free, sizes, and style tags", () => {
  assert.equal(normalizeModelName("Vendor/Model-35B-A3B-Instruct:free"), "model");
  assert.equal(normalizeModelName("acme/foo-1t-e4b-it-preview-reasoning-free"), "foo");
});

test("buildScoreIndex: keeps highest score on collision and skips missing/non-numeric scores", () => {
  const idx = buildScoreIndex([
    { id: "stepfun/step-5", benchmarks: { artificial_analysis: { intelligence_index: 40 } } },
    { id: "stepfun-ai/step-5-preview", benchmarks: { artificial_analysis: { intelligence_index: 45.5 } } },
    { id: "acme/no-score" },
    { id: "acme/null-score", benchmarks: { artificial_analysis: { intelligence_index: null } } },
  ]);
  assert.equal(idx.get("step-5").score, 45.5);
  assert.equal(idx.get("step-5").vendor, "stepfun-ai");
  assert.equal(idx.has("no-score"), false);
  assert.equal(idx.has("null-score"), false);
});

test("same-model exclusion: only normalised matches to panel defaults and chains are excluded", () => {
  const cases = [
    // Exact panel models (normalised across vendor/suffix/size/style):
    ["nvidia/nemotron-3-ultra-550b-a55b", true],
    ["nim:nvidia/nemotron-3-ultra-550b-a55b:free", true],
    ["minimaxai/minimax-m3.1-flash", true],
    ["z-ai/glm-5.3-flash", true],
    ["meta/muse-ember-1.1:free", true],
    ["recursive/flint-v1.1:free", true],
    ["liquid/lfm-3-1.7b:free", true],
    ["opencode:big-pickle", true],
    ["xiaomi/mimo-v2.6-flash", true],
    ["nemotron-3.5-super-vl-free", true],
    ["gemini-helium", true],
    ["gemini-helium-xhigh", true],
    ["gpt-6.2-astra", true],
    ["deepseek-flash", true],
    // the deepseek engine serves deepseek-v4.1-flash:
    ["opencode:deepseek-v4.1-flash-free", true],
    ["nim:deepseek-ai/deepseek-v4.1-flash", true],
    ["grok-4.7", true],
    // Same family, DIFFERENT model -> NOT excluded under Addendum 3:
    ["nvidia/nemotron-9", false],
    ["minimaxai/other", false],
    ["z-ai/other", false],
    ["meta/other", false],
    ["recursive/other", false],
    ["liquid/other", false],
    ["xiaomi/other", false],
    ["vendor/big-model", false],
    ["openai/anything", false],
    ["vendor/gpt-9", false],
    ["google/anything", false],
    ["vendor/gemini-9", false],
    ["vendor/gemma-9", false],
    ["deepseek/v9", false],
    ["xai/anything", false],
    ["x-ai/anything", false],
    ["vendor/grok-9", false],
    ["anthropic/anything", false],
    ["vendor/claude-9", false],
    ["stepfun-ai/step-5-preview", false],
    ["moonshotai/kimi-k3", false],
    ["qwen/qwen4-35b-a3b", false],
  ];
  for (const [id, expected] of cases) {
    assert.equal(isSamePanelModel(id), expected, `expected ${id} excluded=${expected}`);
  }
});

test("selectExtraModels: ranks by score, fills new families first then same-family, filters non-chat and exact panel matches", async () => {
  const scoreIndex = buildScoreIndex([
    { id: "stepfun/step-5", benchmarks: { artificial_analysis: { intelligence_index: 50 } } },
    { id: "stepfun-ai/step-5-turbo", benchmarks: { artificial_analysis: { intelligence_index: 48 } } },
    { id: "qwen/qwen4-35b-a3b", benchmarks: { artificial_analysis: { intelligence_index: 47 } } },
    { id: "moonshotai/kimi-k3", benchmarks: { artificial_analysis: { intelligence_index: 46 } } },
    { id: "acme/alpha-chat", benchmarks: { artificial_analysis: { intelligence_index: 44 } } },
    { id: "nvidia/nemotron-3.5-super-vl", benchmarks: { artificial_analysis: { intelligence_index: 99 } } },
    { id: "acme/embed-v2", benchmarks: { artificial_analysis: { intelligence_index: 99 } } },
  ]);
  const candidates = [
    // Exact panel match (nemotron-3.5-super-vl is in OPENCODE_RESERVE / OPENCODE_FAMILY), must be excluded:
    { spec: "opencode:nemotron-3.5-super-vl-free", source: "opencode", id: "opencode/nemotron-3.5-super-vl-free", name: "nemotron-3.5-super-vl-free" },
    // Excluded by NIM_NON_CHAT_RE:
    { spec: "nim:acme/embed-v2", source: "nim", id: "acme/embed-v2", name: "acme/embed-v2" },
    // Top pick:
    { spec: "nim:stepfun-ai/step-5-preview", source: "nim", id: "stepfun-ai/step-5-preview", name: "stepfun-ai/step-5-preview" },
    // Shares vendor/stem with step-5, deferred behind new families:
    { spec: "nim:stepfun-ai/step-5-turbo", source: "nim", id: "stepfun-ai/step-5-turbo", name: "stepfun-ai/step-5-turbo" },
    { spec: "nim:qwen/qwen4-35b-a3b", source: "nim", id: "qwen/qwen4-35b-a3b", name: "qwen/qwen4-35b-a3b" },
    { spec: "opencode:kimi-k3-free", source: "opencode", id: "opencode/kimi-k3-free", name: "kimi-k3-free" },
    { spec: "nim:acme/alpha-chat", source: "nim", id: "acme/alpha-chat", name: "acme/alpha-chat" },
  ];
  const picks = await selectExtraModels({ scoreIndex, candidates, limit: 3 });
  assert.deepEqual(picks, [
    { spec: "nim:stepfun-ai/step-5-preview", score: 50 },
    { spec: "nim:qwen/qwen4-35b-a3b", score: 47 },
    { spec: "opencode:kimi-k3-free", score: 46 },
  ]);
  // With 5 slots, the same-family step-5-turbo fills the remaining slot after all new families.
  const picks5 = await selectExtraModels({ scoreIndex, candidates, limit: 5 });
  assert.deepEqual(picks5, [
    { spec: "nim:stepfun-ai/step-5-preview", score: 50 },
    { spec: "nim:qwen/qwen4-35b-a3b", score: 47 },
    { spec: "opencode:kimi-k3-free", score: 46 },
    { spec: "nim:acme/alpha-chat", score: 44 },
    { spec: "nim:stepfun-ai/step-5-turbo", score: 48 },
  ]);
});

test("refreshExtraModels: stores ALL eligible candidates with vendor/stem, records gone/timeout health, picks computed at read time", async () => {
  const c = ctx({ CONSULT_EXTRA_MODELS: "3" });
  const scores = [
    { id: "va/alpha", score: 60 },
    { id: "vb/beta", score: 55 },
    { id: "vc/gamma", score: 50 },
    { id: "vd/delta", score: 45 },
    { id: "ve/epsilon", score: 40 },
    { id: "vf/zeta", score: 35 },
  ];
  const nimIds = ["va/alpha", "vb/beta", "vc/gamma", "vd/delta", "ve/epsilon", "vf/zeta"];
  const fetchImpl = async (url, init) => {
    if (url === OPENROUTER_MODELS_URL) return orRes(scores);
    if (url.endsWith("/v1/models")) return nimListRes(nimIds);
    const body = JSON.parse(init.body);
    if (body.model === "va/alpha") return new Response("not found", { status: 404 });
    if (body.model === "vb/beta") return new Response("gone", { status: 410 });
    if (body.model === "vc/gamma") return new Response("Model is unavailable", { status: 400 });
    if (body.model === "vd/delta") return new Response("rate limited", { status: 429 });
    if (body.model === "ve/epsilon") {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    }
    return new Response("OK", { status: 200 });
  };
  const { skipped, cache } = await refreshExtraModels({
    ...c,
    now: T0,
    fetchImpl,
    readFile: noKeyFile,
    listOpenCode: async () => [],
  });
  assert.equal(skipped, null);
  assert.equal(cache.error, null);
  // All 6 eligible candidates are stored in full with {spec, score, vendor, stem}.
  assert.equal(cache.candidates.length, 6);
  assert.deepEqual(cache.candidates[0], { spec: "nim:va/alpha", score: 60, vendor: "va", stem: "alpha" });
  // Health records gone and timeoutAt.
  assert.equal(cache.health["nim:va/alpha"].goneAt, T0);
  assert.equal(cache.health["nim:vb/beta"].goneAt, T0);
  assert.equal(cache.health["nim:vc/gamma"].goneAt, T0);
  assert.equal(cache.health["nim:vd/delta"].timeoutAt, T0);
  assert.equal(cache.health["nim:ve/epsilon"].timeoutAt, T0);
  assert.equal(cache.health["nim:vf/zeta"], undefined);
  // Picks computed at read time: gone and timed-out dropped, so free slots stay empty.
  assert.deepEqual(pickExtraModels(cache, 3, T0), [{ spec: "nim:vf/zeta", score: 35 }]);
  // After 7 days, the timeout skip expires automatically without a refresh.
  assert.deepEqual(pickExtraModels(cache, 3, T0 + TIMEOUT_SKIP_MS), [
    { spec: "nim:vd/delta", score: 45 },
    { spec: "nim:ve/epsilon", score: 40 },
    { spec: "nim:vf/zeta", score: 35 },
  ]);
});

test("refreshExtraModels: probes run in parallel", async () => {
  const c = ctx({ CONSULT_EXTRA_MODELS: "3" });
  const scores = [
    { id: "va/alpha", score: 60 },
    { id: "vb/beta", score: 55 },
    { id: "vc/gamma", score: 50 },
  ];
  let inFlight = 0;
  let maxInFlight = 0;
  let releaseAll;
  const gate = new Promise((resolve) => { releaseAll = resolve; });

  const fetchImpl = async (url) => {
    if (url === OPENROUTER_MODELS_URL) return orRes(scores);
    if (url.endsWith("/v1/models")) return nimListRes(["va/alpha", "vb/beta", "vc/gamma"]);
    throw new Error("unexpected fetch");
  };

  await refreshExtraModels({
    ...c,
    now: T0,
    fetchImpl,
    readFile: noKeyFile,
    listOpenCode: async () => [],
    probe: async () => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      if (inFlight === 3) releaseAll();
      await gate;
      inFlight--;
      return "ok";
    },
  });
  assert.equal(maxInFlight, 3);
});

test("health ordering: gone and timed-out dropped; new families first, then same-family fill", () => {
  const cache = {
    checkedAt: T0,
    attemptAt: T0,
    candidates: [
      { spec: "nim:va/top-gone", score: 90, vendor: "va", stem: "top" },
      { spec: "nim:vb/high-timedout", score: 80, vendor: "vb", stem: "high" },
      { spec: "nim:vc/mid-healthy", score: 50, vendor: "vc", stem: "mid" },
      { spec: "nim:vc/mid-healthy-2", score: 49, vendor: "vc", stem: "other" }, // duplicate vendor
      { spec: "nim:vd/low-healthy", score: 40, vendor: "vd", stem: "low" },
      { spec: "nim:ve/low-healthy-dup-stem", score: 39, vendor: "ve", stem: "low" }, // duplicate stem
      { spec: "nim:vf/mid-timedout", score: 70, vendor: "vf", stem: "mid2" },
    ],
    health: {
      "nim:va/top-gone": { goneAt: T0 },
      "nim:vb/high-timedout": { timeoutAt: T0 },
      "nim:vf/mid-timedout": { timeoutAt: T0 },
    },
    error: null,
  };
  // Timed-out models are never picked, also when slots stay free: new family, then same family.
  assert.deepEqual(pickExtraModels(cache, 4, T0 + DAY), [
    { spec: "nim:vc/mid-healthy", score: 50 },
    { spec: "nim:vd/low-healthy", score: 40 },
    { spec: "nim:vc/mid-healthy-2", score: 49 },
    { spec: "nim:ve/low-healthy-dup-stem", score: 39 },
  ]);
  assert.deepEqual(pickExtraModels(cache, 6, T0 + DAY), [
    { spec: "nim:vc/mid-healthy", score: 50 },
    { spec: "nim:vd/low-healthy", score: 40 },
    { spec: "nim:vc/mid-healthy-2", score: 49 },
    { spec: "nim:ve/low-healthy-dup-stem", score: 39 },
  ]);
});

test("health classification & updates: timeout/no-headers/cut/429 skip, ok clears, 404/410/unavailable set gone, auth/5xx unchanged", async () => {
  const c = ctx();
  const initial = {
    checkedAt: T0,
    attemptAt: T0,
    candidates: [
      { spec: "nim:va/one", score: 60, vendor: "va", stem: "one" },
      { spec: "nim:vb/two", score: 50, vendor: "vb", stem: "two" },
      { spec: "nim:vc/three", score: 40, vendor: "vc", stem: "three" },
    ],
    health: {},
    error: null,
  };
  fs.writeFileSync(c.file, JSON.stringify(initial));

  // Classify checks
  assert.equal(classifyHealthOutcome({ ok: false, reason: "no response headers within ~300 s" }), "timeout");
  assert.equal(classifyHealthOutcome({ ok: false, cut: true, reason: "cut: quorum reached" }), "timeout");
  assert.equal(classifyHealthOutcome({ ok: false, reason: "rate limited (HTTP 429, after 1 retry)" }), "timeout");
  assert.equal(classifyHealthOutcome({ ok: false, reason: "HTTP 404: model not found" }), "gone");
  assert.equal(classifyHealthOutcome({ ok: false, reason: "HTTP 410: deprecated" }), "gone");
  assert.equal(classifyHealthOutcome({ ok: false, reason: "Model is unavailable" }), "gone");
  assert.equal(classifyHealthOutcome({ ok: false, reason: "HTTP 401: unauthorized" }), null);
  assert.equal(classifyHealthOutcome({ ok: false, reason: "HTTP 500: internal server error" }), null);
  assert.equal(classifyHealthOutcome({ ok: true, body: "hi" }), "ok");

  // Record timeout -> next read immediately skips va/one without refresh
  await recordExtraHealth("nim:va/one", { ok: false, reason: "no response headers" }, { ...c, now: T0 + DAY });
  assert.equal(peekExtraModels({ ...c, now: T0 + DAY, detach: () => {} })[0].spec, "nim:vb/two");

  // Auth / 5xx errors leave health unchanged
  await recordExtraHealth("nim:vb/two", { ok: false, reason: "HTTP 401: bad key" }, { ...c, now: T0 + DAY });
  await recordExtraHealth("nim:vb/two", { ok: false, reason: "HTTP 503: service unavailable" }, { ...c, now: T0 + DAY });
  assert.equal(readExtraCache(c.file).health["nim:vb/two"], undefined);

  // Success clears the skip
  await recordExtraHealth("nim:va/one", { ok: true, body: "ok" }, { ...c, now: T0 + 2 * DAY });
  assert.equal(readExtraCache(c.file).health["nim:va/one"], undefined);
  assert.equal(peekExtraModels({ ...c, now: T0 + 2 * DAY, detach: () => {} })[0].spec, "nim:va/one");

  // 404 sets gone; next successful refresh clears gone
  await recordExtraHealth("nim:va/one", { ok: false, reason: "HTTP 404" }, { ...c, now: T0 + 2 * DAY });
  assert.equal(readExtraCache(c.file).health["nim:va/one"].goneAt, T0 + 2 * DAY);
  assert.equal(peekExtraModels({ ...c, now: T0 + 2 * DAY, detach: () => {} })[0].spec, "nim:vb/two");

  const okFetch = async (url) => {
    if (url === OPENROUTER_MODELS_URL) return orRes([{ id: "va/one", score: 60 }, { id: "vb/two", score: 50 }]);
    if (url.endsWith("/v1/models")) return nimListRes(["va/one", "vb/two"]);
    return new Response("OK", { status: 200 });
  };
  await refreshExtraModels({
    ...c,
    force: true,
    now: T0 + 3 * DAY,
    fetchImpl: okFetch,
    readFile: noKeyFile,
    listOpenCode: async () => [],
  });
  assert.equal(readExtraCache(c.file).health["nim:va/one"], undefined);
  assert.equal(peekExtraModels({ ...c, now: T0 + 3 * DAY, detach: () => {} })[0].spec, "nim:va/one");
});

test("parallel writes from concurrent members keep both updates (serialised, re-read, atomic rename)", async () => {
  const c = ctx();
  fs.writeFileSync(
    c.file,
    JSON.stringify({
      checkedAt: T0,
      attemptAt: T0,
      candidates: [
        { spec: "nim:va/one", score: 60, vendor: "va", stem: "one" },
        { spec: "nim:vb/two", score: 50, vendor: "vb", stem: "two" },
      ],
      health: {},
      error: null,
    }),
  );
  await Promise.all([
    recordExtraHealth("nim:va/one", { ok: false, reason: "timed out after 180s" }, { ...c, now: T0 + 1000 }),
    recordExtraHealth("nim:vb/two", { ok: false, reason: "HTTP 404" }, { ...c, now: T0 + 2000 }),
  ]);
  await flushExtraHealth();
  const after = readExtraCache(c.file);
  assert.equal(after.health["nim:va/one"].timeoutAt, T0 + 1000);
  assert.equal(after.health["nim:vb/two"].goneAt, T0 + 2000);
});

test("executeModeAll: records extra health on straggler cut", async () => {
  const c = ctx();
  fs.writeFileSync(
    c.file,
    JSON.stringify({
      checkedAt: T0,
      attemptAt: T0,
      candidates: [{ spec: "nim:va/slow", score: 60, vendor: "va", stem: "slow" }],
      health: {},
      error: null,
    }),
  );
  const extraSet = new Set(["nim:va/slow"]);
  const recorded = [];
  await executeModeAll(
    {
      prompt: "hi",
      order: ["fast", "nim:va/slow"],
      scoreWanted: false,
      run: async (name) =>
        name === "fast"
          ? { engine: name, ok: true, body: "done" }
          : { engine: name, ok: false, cut: true, reason: "cut: quorum reached, no answer within +15s" },
    },
    {
      log: () => {},
      error: () => {},
      onExtraSettle: (name, r) => {
        if (extraSet.has(name)) {
          recorded.push({ name, cut: r.cut });
          return recordExtraHealth(name, r, { ...c, now: T0 + 5000 });
        }
      },
    },
  );
  await flushExtraHealth();
  assert.deepEqual(recorded, [{ name: "nim:va/slow", cut: true }]);
  assert.equal(readExtraCache(c.file).health["nim:va/slow"].timeoutAt, T0 + 5000);
});

test("optsForSpec: applies CONSULT_EXTRA_TIMEOUT to nim: and opencode: extras without changing normal entries", async () => {
  const baseOpts = { nim: { model: undefined }, opencode: { model: undefined } };
  const extraSet = new Set(["nim:va/extra", "opencode:extra-free"]);

  assert.equal(optsForSpec("nim", baseOpts, extraSet, 180), baseOpts);
  assert.equal(optsForSpec("openrouter", baseOpts, extraSet, 180), baseOpts);
  assert.equal(optsForSpec("opencode", baseOpts, extraSet, 180), baseOpts);

  const nimExtraOpts = optsForSpec("nim:va/extra", baseOpts, extraSet, 180);
  assert.equal(nimExtraOpts.nim.timeoutSec, 180);
  assert.equal(baseOpts.nim.timeoutSec, undefined);

  const ocExtraOpts = optsForSpec("opencode:extra-free", baseOpts, extraSet, 180);
  assert.equal(ocExtraOpts.opencode.timeoutSec, 180);
  assert.equal(baseOpts.opencode.timeoutSec, undefined);

  // Verify normal nim / openrouter timeouts remain untouched.
  assert.equal(nimTimeoutSec({}), 600);
  assert.equal(openRouterTimeoutSec({}), 120);

  // Verify runSpec passes the overridden timeoutSec through to ENGINES.nim (aborts via signal).
  const fetchSpy = async () => {
    const err = new Error("timed out");
    err.name = "TimeoutError";
    throw err;
  };
  const r = await runSpec(
    "nim:va/extra",
    { prompt: "hi", cwd: process.cwd(), timeoutSec: 300, env: { NIM_API_KEY: FAKE_KEY }, fetchImpl: fetchSpy, readFile: noKeyFile },
    nimExtraOpts,
  );
  assert.equal(r.ok, false);
  assert.match(r.reason, /180s/);
});

test("refreshExtraModels: N=0 disables refresh and peek returns empty without spawning", async () => {
  const c = ctx({ CONSULT_EXTRA_MODELS: "0" });
  let called = false;
  const r = await refreshExtraModels({
    ...c,
    now: T0,
    fetchImpl: async () => {
      called = true;
      throw new Error("should not fetch");
    },
  });
  assert.equal(r.skipped, "disabled");
  assert.equal(called, false);
  assert.equal(extraModelsLimit({ CONSULT_EXTRA_MODELS: "0" }), 0);
  let detached = false;
  const picks = peekExtraModels({ ...c, now: T0, detach: () => { detached = true; } });
  assert.deepEqual(picks, []);
  assert.equal(detached, false);
});

test("refreshExtraModels: stale TTL (14d), failed fetch keeps old candidates/health and retries after 1d, redacts key", async () => {
  const c = ctx();
  const okFetch = async (url) => {
    if (url === OPENROUTER_MODELS_URL) return orRes([{ id: "stepfun/step-5", score: 52 }]);
    if (url.endsWith("/v1/models")) return nimListRes(["stepfun-ai/step-5-preview"]);
    return new Response("OK", { status: 200 });
  };
  const first = await refreshExtraModels({ ...c, now: T0, fetchImpl: okFetch, readFile: noKeyFile, listOpenCode: async () => [] });
  assert.equal(first.cache.candidates.length, 1);
  assert.equal(isStale(first.cache, T0 + 13 * DAY), false);
  assert.equal(isStale(first.cache, T0 + 14 * DAY), true);

  const fresh = await refreshExtraModels({ ...c, now: T0 + 5 * DAY, fetchImpl: okFetch, readFile: noKeyFile, listOpenCode: async () => [] });
  assert.equal(fresh.skipped, "fresh");

  const failFetch = async () => new Response(`denied ${FAKE_KEY}`, { status: 500 });
  const failed = await refreshExtraModels({ ...c, now: T0 + 15 * DAY, fetchImpl: failFetch, readFile: noKeyFile, listOpenCode: async () => [] });
  assert.deepEqual(failed.cache.candidates, first.cache.candidates);
  assert.equal(failed.cache.checkedAt, T0);
  assert.equal(failed.cache.attemptAt, T0 + 15 * DAY);
  assert.ok(failed.cache.error.includes("score fetch failed: HTTP 500"));
  assert.ok(!failed.cache.error.includes(FAKE_KEY));
  assert.equal(isStale(failed.cache, T0 + 15 * DAY + DAY / 2), false);
  assert.equal(isStale(failed.cache, T0 + 16 * DAY), true);
  assert.deepEqual(readExtraCache(c.file).candidates, first.cache.candidates);
});

test("refreshExtraModels: skips NIM without key and only keeps opencode -free ids", async () => {
  const c = ctx({ NIM_API_KEY: "" });
  const fetchImpl = async (url) => {
    if (url === OPENROUTER_MODELS_URL) return orRes([
      { id: "stepfun/step-5", score: 50 },
      { id: "moonshotai/kimi-k3", score: 49 },
    ]);
    throw new Error(`unexpected fetch: ${url}`);
  };
  const { cache } = await refreshExtraModels({
    ...c,
    env: { CLAUDE_BRIDGES_CACHE_DIR: c.dir },
    readFile: noKeyFile,
    now: T0,
    fetchImpl,
    listOpenCode: async () => ["opencode/step-5-free", "opencode/kimi-k3"], // second is paid, must be ignored
    probe: async () => "ok",
  });
  assert.deepEqual(pickExtraModels(cache, 5, T0), [{ spec: "opencode:step-5-free", score: 50 }]);
});

test("peekExtraModels: returns cached picks up to N and detaches when stale", () => {
  const c = ctx({ CONSULT_EXTRA_MODELS: "2" });
  const file = extraCachePath(c.env, c.home);
  fs.writeFileSync(
    file,
    JSON.stringify({
      checkedAt: T0,
      attemptAt: T0,
      candidates: [
        { spec: "nim:a/one", score: 50, vendor: "a", stem: "one" },
        { spec: "nim:b/two", score: 45, vendor: "b", stem: "two" },
        { spec: "nim:c/three", score: 40, vendor: "c", stem: "three" },
      ],
      health: {},
      error: null,
    }),
  );
  let detached = 0;
  const fresh = peekExtraModels({ ...c, now: T0 + DAY, detach: () => { detached++; } });
  assert.equal(fresh.length, 2);
  assert.equal(detached, 0);
  const stale = peekExtraModels({ ...c, now: T0 + 15 * DAY, detach: () => { detached++; } });
  assert.equal(stale.length, 2);
  assert.equal(detached, 1);
});

test("parseArgs and consult-cli --help expose extra-models flags", () => {
  assert.equal(parseArgs(["--check-extra-models"]).checkExtraModels, true);
  assert.equal(parseArgs(["--refresh-extra-models"]).refreshExtraModels, true);
  const r = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /--check-extra-models/);
  assert.match(r.stdout, /--refresh-extra-models/);
});

test("consult-cli: default order appends extras only when --order and CONSULT_ORDER are absent", () => {
  const src = fs.readFileSync(CLI, "utf8");
  assert.match(src, /const isDefaultOrder = !args\.order && !process\.env\.CONSULT_ORDER;/);
  assert.match(src, /if \(isDefaultOrder && !args\.debate && !args\.round2\)/);
  assert.match(src, /peekExtraModels\(/);
});

test("reserveBlocked: unchanged for nim and openrouter even with extra models in panel.order", () => {
  const env = { NIM_API_KEY: FAKE_KEY };
  const panelRunning = {
    order: ["nim", "openrouter", "opencode", "nim:stepfun-ai/step-5-preview", "opencode:kimi-k3-free"],
    ran: [],
  };
  assert.equal(reserveBlocked("nemotron-3.5-super-vl-free", panelRunning, { env, readFile: noKeyFile }), true);

  const panelNimNemotronDone = {
    ...panelRunning,
    ran: [{ engine: "nim:nvidia/nemotron-3-ultra-550b-a55b", ok: true }],
  };
  assert.equal(reserveBlocked("nemotron-3.5-super-vl-free", panelNimNemotronDone, { env, readFile: noKeyFile }), true);

  const panelNimOtherDone = {
    ...panelRunning,
    ran: [{ engine: "nim:minimaxai/minimax-m3.1-flash", ok: true }],
  };
  assert.equal(reserveBlocked("nemotron-3.5-super-vl-free", panelNimOtherDone, { env, readFile: noKeyFile }), false);
});

test("unscored fill: ranks below every scored model; timed-out and gone models are not picked", () => {
  const cache = {
    checkedAt: T0,
    attemptAt: T0,
    candidates: [
      { spec: "nim:va/scored-high", score: 60, vendor: "va", stem: "high" },
      { spec: "nim:vb/scored-timedout", score: 80, vendor: "vb", stem: "timed" },
      { spec: "nim:vc/scored-low", score: 20, vendor: "vc", stem: "low" },
      { spec: "nim:vd/unscored-b", score: null, vendor: "vd", stem: "beta" },
      { spec: "nim:ve/unscored-a", score: null, vendor: "ve", stem: "alpha" },
      { spec: "nim:vf/unscored-gone", score: null, vendor: "vf", stem: "gamma" },
    ],
    health: {
      "nim:vb/scored-timedout": { timeoutAt: T0 },
      "nim:vf/unscored-gone": { goneAt: T0 },
    },
    error: null,
  };
  assert.deepEqual(pickExtraModels(cache, 8, T0 + DAY), [
    { spec: "nim:va/scored-high", score: 60 },
    { spec: "nim:vc/scored-low", score: 20 },
    { spec: "nim:vd/unscored-b", score: null },
    { spec: "nim:ve/unscored-a", score: null },
  ]);
});

test("unscored eligibility: requires HTTP 200 with non-empty text; timeout/429/empty do not qualify; scored keeps old rule", async () => {
  const c = ctx();
  const scores = [
    { id: "va/alpha-timeout", score: 50 },
    { id: "vb/beta-429", score: 45 },
  ];
  const nimIds = [
    "va/alpha-timeout",
    "vb/beta-429",
    "vc/gamma-json-ok",
    "vd/delta-plain-ok",
    "ve/epsilon-empty-content",
    "vf/zeta-empty-body",
    "vg/eta-timeout",
    "vh/theta-429",
    "vi/iota-201",
    "vj/kappa-reasoning-only",
  ];
  const fetchImpl = async (url, init) => {
    if (url === OPENROUTER_MODELS_URL) return orRes(scores);
    if (url.endsWith("/v1/models")) return nimListRes(nimIds);
    const { model } = JSON.parse(init.body);
    if (model === "va/alpha-timeout" || model === "vg/eta-timeout") {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    }
    if (model === "vb/beta-429" || model === "vh/theta-429") {
      return new Response("rate limited", { status: 429 });
    }
    if (model === "vc/gamma-json-ok") {
      return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), { status: 200 });
    }
    if (model === "vd/delta-plain-ok") {
      return new Response("OK", { status: 200 });
    }
    if (model === "ve/epsilon-empty-content") {
      return new Response(JSON.stringify({ choices: [{ message: { content: "   " } }] }), { status: 200 });
    }
    if (model === "vf/zeta-empty-body") {
      return new Response("", { status: 200 });
    }
    if (model === "vi/iota-201") {
      return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), { status: 201 });
    }
    if (model === "vj/kappa-reasoning-only") {
      return new Response(JSON.stringify({ choices: [{ message: { content: null, reasoning_content: "hmm" } }] }), { status: 200 });
    }
    return new Response("unknown", { status: 500 });
  };

  const { cache } = await refreshExtraModels({
    ...c,
    now: T0,
    fetchImpl,
    readFile: noKeyFile,
    listOpenCode: async () => [],
  });

  const specs = cache.candidates.map((x) => x.spec);
  assert.deepEqual(specs, [
    "nim:va/alpha-timeout",
    "nim:vb/beta-429",
    "nim:vc/gamma-json-ok",
    "nim:vd/delta-plain-ok",
  ]);
  assert.equal(cache.health["nim:va/alpha-timeout"].timeoutAt, T0);
  assert.equal(cache.health["nim:vb/beta-429"].timeoutAt, T0);
  assert.deepEqual(pickExtraModels(cache, 8, T0), [
    { spec: "nim:vc/gamma-json-ok", score: null },
    { spec: "nim:vd/delta-plain-ok", score: null },
  ]);
});

test("non-LLM id exclusion: all required substrings excluded case-insensitively before probing", async () => {
  const required = [
    "embed", "rerank", "guard", "safety", "reward", "parse", "ocr", "tts", "asr",
    "whisper", "translate", "video", "detector", "decision", "decider", "pii",
    "gliner", "calibration", "vision", "vlm", "vila", "neva", "fuyu", "deplot",
    "kosmos", "clip",
  ];
  assert.deepEqual([...NON_LLM_SUBSTRINGS].sort(), [...required].sort());
  for (const token of required) {
    assert.equal(isNonLlmId(`acme/Model-${token.toUpperCase()}-v1`), true, `expected ${token} excluded`);
  }

  const c = ctx();
  const excludedIds = required.map((t, i) => `v${i}/my-${t.toUpperCase()}-model`);
  const allowedId = "vz/plain-chat";
  const probed = [];
  const fetchImpl = async (url) => {
    if (url === OPENROUTER_MODELS_URL) return orRes([]);
    if (url.endsWith("/v1/models")) return nimListRes([...excludedIds, allowedId]);
    throw new Error("unexpected fetch");
  };
  await refreshExtraModels({
    ...c,
    now: T0,
    fetchImpl,
    readFile: noKeyFile,
    listOpenCode: async () => [],
    probe: async (cand) => {
      probed.push(cand.spec);
      return "ok";
    },
  });
  assert.deepEqual(probed, [`nim:${allowedId}`]);
});

test("refreshExtraModels: probe concurrency capped at 8 in flight", async () => {
  const c = ctx();
  const ids = Array.from({ length: 20 }, (_, i) => `vendor${i}/model${String.fromCharCode(97 + (i % 26))}${i}`);
  const scores = ids.map((id, i) => ({ id, score: 100 - i }));
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = async (url) => {
    if (url === OPENROUTER_MODELS_URL) return orRes(scores);
    if (url.endsWith("/v1/models")) return nimListRes(ids);
    throw new Error("unexpected fetch");
  };
  await refreshExtraModels({
    ...c,
    now: T0,
    fetchImpl,
    readFile: noKeyFile,
    listOpenCode: async () => [],
    probe: async () => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      return "ok";
    },
  });
  assert.ok(maxInFlight <= 8, `expected maxInFlight <= 8, got ${maxInFlight}`);
  assert.equal(maxInFlight, 8);
});

test("family-first fill applies to unscored models, then same-family models fill free slots", async () => {
  const scoreIndex = buildScoreIndex([
    { id: "va/alpha", benchmarks: { artificial_analysis: { intelligence_index: 50 } } },
  ]);
  const candidates = [
    { spec: "nim:va/alpha", source: "nim", id: "va/alpha", name: "va/alpha" },
    // Same vendor as scored va/alpha:
    { spec: "nim:va/other-unscored", source: "nim", id: "va/other-unscored", name: "va/other-unscored" },
    // Same stem as scored va/alpha:
    { spec: "nim:vb/alpha-unscored", source: "nim", id: "vb/alpha-unscored", name: "vb/alpha-unscored" },
    // Panel family vendor (nvidia), different model:
    { spec: "nim:nvidia/new-thing", source: "nim", id: "nvidia/new-thing", name: "nvidia/new-thing" },
    // Two unscored sharing vendor vc:
    { spec: "nim:vc/delta-two", source: "nim", id: "vc/delta-two", name: "vc/delta-two" },
    { spec: "nim:vc/gamma-one", source: "nim", id: "vc/gamma-one", name: "vc/gamma-one" },
    // Two unscored sharing stem epsilon:
    { spec: "nim:vd/epsilon-one", source: "nim", id: "vd/epsilon-one", name: "vd/epsilon-one" },
    { spec: "nim:ve/epsilon-two", source: "nim", id: "ve/epsilon-two", name: "ve/epsilon-two" },
  ];
  const picks = await selectExtraModels({
    scoreIndex,
    candidates,
    limit: 8,
    probe: async () => "ok",
  });
  assert.deepEqual(picks, [
    // Pass 1: new families first (scored, then unscored)
    { spec: "nim:va/alpha", score: 50 },
    { spec: "nim:vc/delta-two", score: null },
    { spec: "nim:vd/epsilon-one", score: null },
    // Pass 2: same-family models fill free slots (same health/score order)
    { spec: "nim:nvidia/new-thing", score: null },
    { spec: "nim:va/other-unscored", score: null },
    { spec: "nim:vb/alpha-unscored", score: null },
    { spec: "nim:vc/gamma-one", score: null },
    { spec: "nim:ve/epsilon-two", score: null },
  ]);
});

test("canonicalVendor, familyFromModelId, and engineFamily cover all engine families", () => {
  assert.equal(canonicalVendor("stepfun-ai"), "stepfun");
  assert.equal(canonicalVendor("x-ai"), "xai");
  assert.equal(canonicalVendor("meta-llama"), "meta");

  assert.equal(engineFamily("codex"), "openai");
  assert.equal(engineFamily("azure"), "openai");
  assert.equal(engineFamily("agy"), "google");
  assert.equal(engineFamily("gemapp"), "google");
  assert.equal(engineFamily("gemini"), "google");
  assert.equal(engineFamily("vertex"), "google");
  assert.equal(engineFamily("deepseek"), "deepseek");
  assert.equal(engineFamily("dsapi"), "deepseek");
  assert.equal(engineFamily("grok"), "xai");
  assert.equal(engineFamily("copilot:auto"), "unknown");
  assert.equal(engineFamily("copilot"), "unknown");

  assert.equal(engineFamily("nim:stepfun-ai/step-5-preview"), "stepfun");
  assert.equal(engineFamily("openrouter:x-ai/grok-4:free"), "xai");
  assert.equal(engineFamily("openrouter:meta-llama/llama-4:free"), "meta");
  assert.equal(engineFamily("opencode:mimo-v2.6-flash-free"), "xiaomi");
  assert.equal(engineFamily("opencode:nemotron-3.5-super-vl-free"), "nvidia");
  assert.equal(engineFamily("nim:nvidia/nemotron-3-ultra-550b-a55b"), "nvidia");
  assert.equal(familyFromModelId("grok-4.7"), "xai");
});

test("sameFamilyGroups/Lines: groups only 2+ successful answers and never groups copilot:auto", () => {
  const results = [
    { engine: "codex", ok: true, body: "a" },
    { engine: "azure", ok: true, body: "b" },
    { engine: "agy", ok: true, body: "c" },
    { engine: "gemini", ok: false, reason: "429" }, // failed -> not counted
    { engine: "copilot:auto", ok: true, body: "d" },
    { engine: "copilot:auto", ok: true, body: "e" }, // unknown -> never grouped
    { engine: "deepseek", ok: true, body: "f" },
    { engine: "dsapi", ok: true, body: "g" },
    { engine: "nim:stepfun-ai/step-5", ok: true, body: "h" },
    { engine: "openrouter:stepfun/step-5-turbo:free", ok: true, body: "i" },
  ];
  assert.deepEqual(sameFamilyGroups(results), [
    { family: "openai", engines: ["codex", "azure"] },
    { family: "deepseek", engines: ["deepseek", "dsapi"] },
    { family: "stepfun", engines: ["nim:stepfun-ai/step-5", "openrouter:stepfun/step-5-turbo:free"] },
  ]);
  assert.deepEqual(sameFamilyLines(results), [
    "[consult] same family, 1 vote shared: codex (0.5), azure (0.5)",
    "[consult] same family, 1 vote shared: deepseek (0.5), dsapi (0.5)",
    "[consult] same family, 1 vote shared: nim:stepfun-ai/step-5 (0.5), openrouter:stepfun/step-5-turbo:free (0.5)",
  ]);
});

test("executeModeAll & runEnvelope: include same-family lines in stdout, --out-dir _done, and --json", async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-same-fam-"));
  const results = [
    { engine: "codex", ok: true, body: "openai 1" },
    { engine: "azure", ok: true, body: "openai 2" },
    { engine: "agy", ok: true, body: "google 1" },
    { engine: "gemini", ok: false, reason: "timed out" },
    { engine: "copilot:auto", ok: true, body: "unknown 1" },
  ];

  // 1) Text mode with --out-dir (no score)
  const textLogs = [];
  await executeModeAll(
    { prompt: "hi", order: results.map((r) => r.engine), run: async () => ({}), outDir, json: false, scoreWanted: false },
    { runPanel: async () => results, log: (s) => textLogs.push(s), error: () => {} },
  );
  const textOut = textLogs.join("\n");
  const sameFamilyOut = textOut.split("\n").filter((l) => l.startsWith("[consult] same family, 1 vote shared:"));
  assert.deepEqual(sameFamilyOut, ["[consult] same family, 1 vote shared: codex (0.5), azure (0.5)"]);
  const doneContent = fs.readFileSync(path.join(outDir, "_done"), "utf8");
  assert.match(doneContent, /\[consult\] same family, 1 vote shared: codex \(0\.5\), azure \(0\.5\)/);

  // 2) Compact mode with --out-dir and scoring on
  const compactLogs = [];
  await executeModeAll(
    { prompt: "hi", order: results.map((r) => r.engine), run: async () => ({}), outDir, json: false, scoreWanted: true },
    {
      runPanel: async () => results,
      scorePanel: async () => ({ ok: true, rows: [], consensus: "ok" }),
      log: (s) => compactLogs.push(s),
      error: () => {},
    },
  );
  assert.match(compactLogs.join("\n"), /\[consult\] same family, 1 vote shared: codex \(0\.5\), azure \(0\.5\)/);

  // 3) JSON mode via executeModeAll and runEnvelope
  const jsonLogs = [];
  await executeModeAll(
    { prompt: "hi", order: results.map((r) => r.engine), run: async () => ({}), outDir, json: true, scoreWanted: false },
    { runPanel: async () => results, log: (s) => jsonLogs.push(s), error: () => {} },
  );
  const parsed = JSON.parse(jsonLogs[0]);
  assert.deepEqual(parsed.data.same_family, [{ family: "openai", engines: ["codex", "azure"] }]);

  const envNoGroup = runEnvelope({ mode: "all", results: [{ engine: "codex", ok: true, body: "a" }, { engine: "agy", ok: true, body: "b" }] });
  assert.equal(envNoGroup.data.same_family, undefined);
});

// --- Round 4 review fixes (1-16) ---

test("fix 1: failed NIM or OpenCode listing keeps old candidates, keeps checkedAt, records error; missing key/binary stays skip", async () => {
  const c = ctx();
  const initial = {
    checkedAt: T0,
    attemptAt: T0,
    candidates: [
      { spec: "nim:va/old-nim", score: 50, vendor: "va", stem: "old" },
      { spec: "opencode:old-oc-free", score: 45, vendor: "vb", stem: "oldoc" },
    ],
    health: { "nim:va/old-nim": { timeoutAt: T0 } },
    error: null,
  };
  fs.writeFileSync(c.file, JSON.stringify(initial));

  // NIM HTTP 500 + OpenCode exception -> both old candidates kept, checkedAt unchanged, error recorded.
  const { cache: failedBoth } = await refreshExtraModels({
    ...c,
    force: true,
    now: T0 + 2 * DAY,
    fetchImpl: async (url) => {
      if (url === OPENROUTER_MODELS_URL) return orRes([{ id: "vc/new", score: 60 }]);
      if (url.endsWith("/v1/models")) return new Response(`boom ${FAKE_KEY}`, { status: 500 });
      throw new Error("unexpected fetch");
    },
    readFile: noKeyFile,
    listOpenCode: async () => { throw new Error("opencode crashed"); },
    probe: async () => "ok",
  });
  assert.equal(failedBoth.checkedAt, T0);
  assert.equal(failedBoth.attemptAt, T0 + 2 * DAY);
  assert.deepEqual(failedBoth.candidates.map((x) => x.spec).sort(), ["nim:va/old-nim", "opencode:old-oc-free"]);
  assert.equal(failedBoth.health["nim:va/old-nim"].timeoutAt, T0);
  assert.match(failedBoth.error, /NIM list failed: HTTP 500/);
  assert.match(failedBoth.error, /opencode list failed: opencode crashed/);
  assert.ok(!failedBoth.error.includes(FAKE_KEY));

  // Missing NIM key + missing opencode binary -> normal skip (error null, checkedAt advances).
  const cSkip = ctx({ NIM_API_KEY: "" });
  const { cache: skipped } = await refreshExtraModels({
    ...cSkip,
    env: { CLAUDE_BRIDGES_CACHE_DIR: cSkip.dir, PATH: "" },
    now: T0 + 3 * DAY,
    fetchImpl: async (url) => {
      if (url === OPENROUTER_MODELS_URL) return orRes([]);
      throw new Error(`unexpected fetch: ${url}`);
    },
    readFile: noKeyFile,
    exists: () => false,
  });
  assert.equal(skipped.error, null);
  assert.equal(skipped.checkedAt, T0 + 3 * DAY);
});

test("fix 2: buildPanelModelSet excludes CLI/env model overrides, env chains, and --order specs", () => {
  const env = {
    NIM_MODEL: "vendorA/nim-override-7b",
    OPENROUTER_MODEL: "vendorB/or-override:free",
    KAGGLE_PANEL_MODEL: "vendorC/kaggle-override",
    GEMINI_MODEL: "gemini-override",
    AZURE_OPENAI_MODEL: "azure-override",
    VERTEX_MODEL: "vertex-override",
    DSAPI_MODEL: "dsapi-override",
    DEEPSEEKER_MODEL: "dsk-override",
    AGY_CONSULT_MODEL: "agy-override",
    AGY_FALLBACK_MODEL: "agy-fb-override",
    GEMAPP_MODEL: "gemapp-override",
    NIM_CHAIN: "vendorD/nim-chain-1,vendorE/nim-chain-2",
    OPENROUTER_CHAIN: "vendorF/or-chain-1:free",
    OPENCODE_CHAIN: "oc-chain-1-free",
    GEMINI_CHAIN: "gemini-chain-1",
  };
  const opts = {
    nimModel: "vendorG/cli-nim-model",
    openrouterModel: "vendorH/cli-or-model:free",
    opencodeModel: "cli-oc-model-free",
    copilotModel: "vendorI/cli-copilot-model",
    codexModel: "vendorJ/cli-codex-model",
  };
  const order = ["nim:vendorK/order-spec-model-8b-instruct"];
  const excluded = buildPanelModelSet(opts, env, order);
  for (const id of [
    "vendorA/nim-override-7b",
    "vendorB/or-override:free",
    "vendorC/kaggle-override",
    "gemini-override",
    "azure-override",
    "vertex-override",
    "dsapi-override",
    "dsk-override",
    "agy-override",
    "agy-fb-override",
    "gemapp-override",
    "vendorD/nim-chain-1",
    "vendorE/nim-chain-2",
    "vendorF/or-chain-1:free",
    "oc-chain-1-free",
    "gemini-chain-1",
    "vendorG/cli-nim-model",
    "vendorH/cli-or-model:free",
    "cli-oc-model-free",
    "vendorI/cli-copilot-model",
    "vendorJ/cli-codex-model",
    "vendorK/order-spec-model",
  ]) {
    assert.equal(isSamePanelModel(id, excluded), true, `expected ${id} excluded`);
  }
  const cache = {
    checkedAt: T0,
    attemptAt: T0,
    candidates: [
      { spec: "nim:vendorC/kaggle-override", score: 99, vendor: "vendorc", stem: "kaggle" },
      { spec: "nim:vendorK/order-spec-model", score: 95, vendor: "vendork", stem: "order" },
      { spec: "nim:vendorZ/fresh-model", score: 40, vendor: "vendorz", stem: "fresh" },
    ],
    health: {},
    error: null,
  };
  assert.deepEqual(pickExtraModels(cache, 5, T0, excluded), [{ spec: "nim:vendorZ/fresh-model", score: 40 }]);
});

test("fix 3: --round2 keeps CONSULT_EXTRA_TIMEOUT for round-1 extras, records health, and prints same-family lines", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-r2-extra-"));
  const dir2 = path.join(dir, "round2");
  writeRound1Extras(dir, new Set(["nim:stepfun-ai/step-5"]));
  assert.deepEqual(readRound1Extras(dir), ["nim:stepfun-ai/step-5"]);

  const seenOpts = {};
  const recordedHealth = [];
  const logs = [];
  const r1 = {
    prompt: "A or B?",
    answers: [
      { label: "codex", body: "A" },
      { label: "azure", body: "A too" },
      { label: "nim:stepfun-ai/step-5", body: "B" },
    ],
  };
  const code = await executeRound2(
    {
      r1,
      dir2,
      cwd: dir,
      timeoutSec: 300,
      extraTimeout: 123,
      opts: { nim: {}, codex: {}, azure: {} },
      extraSet: new Set(readRound1Extras(dir)),
      json: false,
      models: {},
    },
    {
      runLocked: async (name, _base, callOpts) => {
        seenOpts[name] = callOpts;
        if (name === "nim:stepfun-ai/step-5") return { engine: name, ok: false, reason: "timed out after 123s" };
        return { engine: name, ok: true, body: "REVISED: no\nPOSITION: A\nDISSENT: none" };
      },
      onExtraSettle: (name, r) => {
        if (name === "nim:stepfun-ai/step-5") recordedHealth.push({ name, outcome: classifyHealthOutcome(r) });
      },
      log: (s) => logs.push(s),
    },
  );
  assert.equal(code, 0);
  assert.equal(seenOpts["nim:stepfun-ai/step-5"].nim.timeoutSec, 123);
  assert.equal(seenOpts.codex.nim.timeoutSec, undefined);
  assert.deepEqual(recordedHealth, [{ name: "nim:stepfun-ai/step-5", outcome: "timeout" }]);
  const out = logs.join("\n");
  assert.match(out, /\[consult\] same family, 1 vote shared: codex \(0\.5\), azure \(0\.5\)/);
  assert.match(fs.readFileSync(path.join(dir2, "_done"), "utf8"), /\[consult\] same family, 1 vote shared: codex \(0\.5\), azure \(0\.5\)/);
});

test("fix 4: STEM_TO_VENDOR maps mistral/ling/hy to the same family as NIM vendors", () => {
  const pairs = [
    ["opencode:mistral-large-free", "nim:mistralai/mistral-large", "mistralai"],
    ["opencode:ling-1t-free", "nim:inclusionai/ling-1t", "inclusionai"],
    ["opencode:hy4-flash-free", "nim:tencent/hy4-flash", "tencent"],
  ];
  for (const [oc, nim, expected] of pairs) {
    assert.equal(engineFamily(oc), expected, `expected ${oc} -> ${expected}`);
    assert.equal(engineFamily(nim), expected, `expected ${nim} -> ${expected}`);
    assert.deepEqual(
      sameFamilyGroups([
        { engine: oc, ok: true, body: "a" },
        { engine: nim, ok: true, body: "b" },
      ]),
      [{ family: expected, engines: [oc, nim] }],
    );
  }
});

test("fix 5: serial CLI mode picks at most 1 opencode extra and fills remaining slots with other candidates", () => {
  const c = ctx({ CONSULT_CLI_SERIAL: "1", CONSULT_EXTRA_MODELS: "3" });
  fs.writeFileSync(
    c.file,
    JSON.stringify({
      checkedAt: T0,
      attemptAt: T0,
      candidates: [
        { spec: "opencode:alpha-free", score: 80, vendor: "va", stem: "alpha" },
        { spec: "opencode:beta-free", score: 75, vendor: "vb", stem: "beta" },
        { spec: "nim:vc/gamma", score: 50, vendor: "vc", stem: "gamma" },
        { spec: "nim:vd/delta", score: 45, vendor: "vd", stem: "delta" },
      ],
      health: {},
      error: null,
    }),
  );
  const picks = peekExtraModels({ ...c, now: T0 + DAY, detach: () => {} });
  assert.deepEqual(picks.map((p) => p.spec), ["opencode:alpha-free", "nim:vc/gamma", "nim:vd/delta"]);
  const parallel = peekExtraModels({
    env: { ...c.env, CONSULT_CLI_SERIAL: "0" },
    home: c.home,
    file: c.file,
    now: T0 + DAY,
    detach: () => {},
  });
  assert.deepEqual(parallel.map((p) => p.spec), ["opencode:alpha-free", "opencode:beta-free", "nim:vc/gamma"]);
});

test("fix 6: refresh probe returning 4xx (not 429) marks candidate gone (removed from picks); 5xx and network errors keep current behaviour", async () => {
  const c = ctx();
  const scores = [
    { id: "va/bad-400", score: 90 },
    { id: "vb/unauth-401", score: 85 },
    { id: "vc/forbid-403", score: 80 },
    { id: "vd/unproc-422", score: 75 },
    { id: "ve/limit-429", score: 70 },
    { id: "vf/srv-500", score: 65 },
    { id: "vg/net-err", score: 60 },
  ];
  const fetchImpl = async (url, init) => {
    if (url === OPENROUTER_MODELS_URL) return orRes(scores);
    if (url.endsWith("/v1/models")) return nimListRes(scores.map((s) => s.id));
    const { model } = JSON.parse(init.body);
    if (model === "va/bad-400") return new Response("bad request", { status: 400 });
    if (model === "vb/unauth-401") return new Response("unauthorized", { status: 401 });
    if (model === "vc/forbid-403") return new Response("forbidden", { status: 403 });
    if (model === "vd/unproc-422") return new Response("unprocessable", { status: 422 });
    if (model === "ve/limit-429") return new Response("rate limited", { status: 429 });
    if (model === "vf/srv-500") return new Response("server error", { status: 500 });
    throw new TypeError("fetch failed");
  };
  const { cache } = await refreshExtraModels({
    ...c,
    now: T0,
    fetchImpl,
    readFile: noKeyFile,
    listOpenCode: async () => [],
  });
  for (const spec of ["nim:va/bad-400", "nim:vb/unauth-401", "nim:vc/forbid-403", "nim:vd/unproc-422"]) {
    assert.equal(cache.health[spec].goneAt, T0, `expected ${spec} goneAt`);
  }
  assert.equal(cache.health["nim:ve/limit-429"].timeoutAt, T0);
  assert.equal(cache.health["nim:vf/srv-500"], undefined);
  assert.equal(cache.health["nim:vg/net-err"], undefined);
  assert.deepEqual(pickExtraModels(cache, 8, T0).map((p) => p.spec), [
    "nim:vf/srv-500",
    "nim:vg/net-err",
  ]);
});

test("fix 7: pickExtraModels keeps picks unique by normalizeModelName across NIM and OpenCode", () => {
  const cache = {
    checkedAt: T0,
    attemptAt: T0,
    candidates: [
      { spec: "nim:stepfun-ai/step-5-preview", score: 70, vendor: "stepfun", stem: "step" },
      { spec: "opencode:step-5-free", score: 69, vendor: "stepfun", stem: "step" },
      { spec: "nim:va/other", score: 40, vendor: "va", stem: "other" },
    ],
    health: {},
    error: null,
  };
  assert.deepEqual(pickExtraModels(cache, 5, T0).map((p) => p.spec), [
    "nim:stepfun-ai/step-5-preview",
    "nim:va/other",
  ]);
});

test("fix 8: pickExtraModels skips timed-out models and ranks new family before same family (including limit 1)", () => {
  const cache = {
    checkedAt: T0,
    attemptAt: T0,
    candidates: [
      { spec: "nim:va/demoted-new", score: 99, vendor: "va", stem: "demotednew" },
      { spec: "nim:nvidia/demoted-same", score: 98, vendor: "nvidia", stem: "demotedsame" },
      { spec: "nim:nvidia/healthy-same", score: 40, vendor: "nvidia", stem: "healthysame" },
      { spec: "nim:vb/healthy-new", score: 30, vendor: "vb", stem: "healthynew" },
    ],
    health: {
      "nim:va/demoted-new": { timeoutAt: T0 },
      "nim:nvidia/demoted-same": { timeoutAt: T0 },
    },
    error: null,
  };
  assert.deepEqual(pickExtraModels(cache, 4, T0 + DAY).map((p) => p.spec), [
    "nim:vb/healthy-new",
    "nim:nvidia/healthy-same",
  ]);
  // Even with limit 1, a healthy same-family model is picked over a timed-out new-family model.
  const onlySameAndDemoted = {
    ...cache,
    candidates: cache.candidates.filter((c) => c.spec !== "nim:vb/healthy-new"),
  };
  assert.deepEqual(pickExtraModels(onlySameAndDemoted, 1, T0 + DAY).map((p) => p.spec), [
    "nim:nvidia/healthy-same",
  ]);
});

test("fix 9: refresh probe success does not clear timeoutAt; consult ok clears it; 7-day expiry and goneAt stay", async () => {
  const c = ctx();
  fs.writeFileSync(
    c.file,
    JSON.stringify({
      checkedAt: T0,
      attemptAt: T0,
      candidates: [
        { spec: "nim:va/alpha", score: 60, vendor: "va", stem: "alpha" },
        { spec: "nim:vb/beta", score: 50, vendor: "vb", stem: "beta" },
      ],
      health: {
        "nim:va/alpha": { timeoutAt: T0 },
        "nim:vb/beta": { goneAt: T0 },
      },
      error: null,
    }),
  );
  const { cache } = await refreshExtraModels({
    ...c,
    force: true,
    now: T0 + DAY,
    fetchImpl: async (url) => {
      if (url === OPENROUTER_MODELS_URL) return orRes([{ id: "va/alpha", score: 60 }, { id: "vb/beta", score: 50 }]);
      if (url.endsWith("/v1/models")) return nimListRes(["va/alpha", "vb/beta"]);
      return new Response("OK", { status: 200 });
    },
    readFile: noKeyFile,
    listOpenCode: async () => [],
  });
  assert.equal(cache.health["nim:va/alpha"].timeoutAt, T0);
  assert.equal(cache.health["nim:vb/beta"], undefined);
  // Still skipped before 7 days, back at 7 days.
  assert.deepEqual(pickExtraModels(cache, 2, T0 + 6 * DAY).map((p) => p.spec), ["nim:vb/beta"]);
  assert.equal(pickExtraModels(cache, 2, T0 + TIMEOUT_SKIP_MS)[0].spec, "nim:va/alpha");
  // Successful consult answer clears timeoutAt.
  await recordExtraHealth("nim:va/alpha", { ok: true, body: "hi" }, { ...c, now: T0 + 2 * DAY });
  assert.equal(readExtraCache(c.file).health["nim:va/alpha"], undefined);
});

test("fix 10: defaultListOpenCode and defaultProbeOpenCode run in empty mkdtemp dir and remove it after", async () => {
  const env = { OPENCODE_PATH: "/fake/opencode" };
  const dirs = [];
  const runFake = async ({ cwd }) => {
    dirs.push(cwd);
    assert.notEqual(cwd, process.cwd());
    assert.equal(fs.existsSync(cwd), true);
    assert.deepEqual(fs.readdirSync(cwd), []);
    return { code: 0, stdout: 'opencode/foo-free\n{"type":"text","part":{"text":"OK"}}', stderr: "", timedOut: false };
  };
  const listRes = await defaultListOpenCode({ env, run: runFake });
  assert.equal(listRes.status, "ok");
  assert.equal(fs.existsSync(dirs[0]), false);

  const probeRes = await defaultProbeOpenCode({ name: "foo-free", env, run: runFake });
  assert.equal(probeRes.outcome, "ok");
  assert.equal(fs.existsSync(dirs[1]), false);
});

test("fix 11: lock file prevents lost updates across processes, recovers stale lock, and never throws or blocks past ~2 s", async () => {
  const c = ctx();
  fs.writeFileSync(
    c.file,
    JSON.stringify({ checkedAt: T0, attemptAt: T0, candidates: [], health: {}, error: null }),
  );
  const modUrl = new URL("../lib/extra-models.js", import.meta.url).href;
  const { spawn } = await import("node:child_process");
  const count = 6;
  await Promise.all(
    Array.from({ length: count }, (_, i) => new Promise((resolve, reject) => {
      const code = `import { recordExtraHealth, flushExtraHealth } from ${JSON.stringify(modUrl)};
        await recordExtraHealth("nim:v${i}/m${i}", { ok: false, reason: "timed out" }, { file: ${JSON.stringify(c.file)}, now: ${T0 + i} });
        await flushExtraHealth();`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "ignore" });
      child.on("error", reject);
      child.on("close", (status) => (status === 0 ? resolve() : reject(new Error(`exit ${status}`))));
    })),
  );
  const after = readExtraCache(c.file);
  for (let i = 0; i < count; i++) {
    assert.equal(after.health[`nim:v${i}/m${i}`]?.timeoutAt, T0 + i, `missing update from process ${i}`);
  }

  // Stale lock recovery (dead PID).
  const lockFile = `${c.file}.lock`;
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, at: T0 }));
  await recordExtraHealth("nim:vs/stale", { ok: false, reason: "HTTP 404" }, { ...c, now: T0 + 100 });
  assert.equal(readExtraCache(c.file).health["nim:vs/stale"]?.goneAt, T0 + 100);
  assert.equal(fs.existsSync(lockFile), false);

  // Active lock held by current PID: must not throw and must finish within ~2 s budget.
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }));
  const start = Date.now();
  const res = await withCacheLock(c.file, () => "done");
  const elapsed = Date.now() - start;
  assert.equal(res, "done");
  assert.ok(elapsed >= 1900 && elapsed < 3500, `expected ~2s lock wait, got ${elapsed}ms`);
  fs.unlinkSync(lockFile);
});

test("fix 12: refresh stamps each probe end time and preserves health entries newer than that model's probe", async () => {
  const c = ctx();
  fs.writeFileSync(
    c.file,
    JSON.stringify({
      checkedAt: T0,
      attemptAt: T0,
      candidates: [
        { spec: "nim:va/fast", score: 60, vendor: "va", stem: "fast" },
        { spec: "nim:vb/slow", score: 50, vendor: "vb", stem: "slow" },
      ],
      health: {},
      error: null,
    }),
  );
  let ticks = 0;
  await refreshExtraModels({
    ...c,
    force: true,
    now: T0 + DAY,
    clock: () => {
      ticks++;
      // fast ends at T0+1000, slow ends at T0+5000.
      return ticks === 1 ? T0 + 1000 : T0 + 5000;
    },
    fetchImpl: async (url) => {
      if (url === OPENROUTER_MODELS_URL) return orRes([{ id: "va/fast", score: 60 }, { id: "vb/slow", score: 50 }]);
      if (url.endsWith("/v1/models")) return nimListRes(["va/fast", "vb/slow"]);
      throw new Error("unexpected fetch");
    },
    readFile: noKeyFile,
    listOpenCode: async () => [],
    probe: async (cand) => {
      if (cand.spec === "nim:vb/slow") {
        // While slow is still probing, a live consult marks fast timed out at T0+2000 (> fast's T0+1000)
        // and slow gone at T0+3000 (< slow's T0+5000).
        await recordExtraHealth("nim:va/fast", { ok: false, reason: "timed out" }, { ...c, now: T0 + 2000 });
        await recordExtraHealth("nim:vb/slow", { ok: false, reason: "HTTP 404" }, { ...c, now: T0 + 3000 });
      }
      return "ok";
    },
  });
  const after = readExtraCache(c.file);
  assert.equal(after.health["nim:va/fast"]?.timeoutAt, T0 + 2000);
  assert.equal(after.health["nim:vb/slow"], undefined);
});

test("fix 13: two concurrent refreshExtraModels calls start only one refresh (checked and stamped under lock)", async () => {
  const c = ctx();
  let scoreFetches = 0;
  const fetchImpl = async (url) => {
    if (url === OPENROUTER_MODELS_URL) {
      scoreFetches++;
      await new Promise((r) => setTimeout(r, 40));
      return orRes([{ id: "va/one", score: 50 }]);
    }
    if (url.endsWith("/v1/models")) return nimListRes(["va/one"]);
    return new Response("OK", { status: 200 });
  };
  const [r1, r2] = await Promise.all([
    refreshExtraModels({ ...c, now: T0, fetchImpl, readFile: noKeyFile, listOpenCode: async () => [] }),
    refreshExtraModels({ ...c, now: T0, fetchImpl, readFile: noKeyFile, listOpenCode: async () => [] }),
  ]);
  assert.equal(scoreFetches, 1);
  assert.deepEqual([r1.skipped, r2.skipped].sort((a, b) => String(a).localeCompare(String(b))), ["fresh", null]);
});

test("fix 14: listNimCandidates validates NIM model ids with allowlist and drops ids containing the API key", async () => {
  const c = ctx();
  const validId = "org_1/model-2.0:free";
  const badIds = [
    "org/model with spaces",
    "org/model;rm -rf /",
    "org/model$(whoami)",
    `org/${FAKE_KEY}`,
    "org/model\nnewline",
  ];
  assert.equal(isValidNimModelId(validId, FAKE_KEY), true);
  for (const id of badIds) assert.equal(isValidNimModelId(id, FAKE_KEY), false, `expected invalid: ${id}`);
  const { cache } = await refreshExtraModels({
    ...c,
    now: T0,
    fetchImpl: async (url) => {
      if (url === OPENROUTER_MODELS_URL) return orRes([]);
      if (url.endsWith("/v1/models")) return nimListRes([validId, ...badIds]);
      return new Response("OK", { status: 200 });
    },
    readFile: noKeyFile,
    listOpenCode: async () => [],
  });
  assert.deepEqual(cache.candidates.map((x) => x.spec), [`nim:${validId}`]);
});

test("fix 15: defaultProbeOpenCode requires parseOpenCodeJson(stdout).text; error event alone fails", async () => {
  const env = { OPENCODE_PATH: "/fake/opencode" };
  const errOnly = await defaultProbeOpenCode({
    name: "foo-free",
    env,
    run: async () => ({
      code: 0,
      stdout: `${JSON.stringify({ type: "error", error: { message: "bad model" } })}\n`,
      stderr: "",
      timedOut: false,
    }),
  });
  assert.equal(errOnly.hasText, false);
  assert.equal(errOnly.outcome, "other");

  const withText = await defaultProbeOpenCode({
    name: "foo-free",
    env,
    run: async () => ({
      code: 0,
      stdout: `${JSON.stringify({ type: "text", part: { text: "OK" } })}\n`,
      stderr: "",
      timedOut: false,
    }),
  });
  assert.equal(withText.hasText, true);
  assert.equal(withText.outcome, "ok");
});

test("fix 16: reserveBlocked ignores extra nim:/opencode: members in panel.order and panel.ran", () => {
  const env = { NIM_API_KEY: FAKE_KEY };
  const extras = new Set(["nim:stepfun-ai/step-5-preview", "opencode:kimi-k3-free"]);

  // Only an extra nim: member in order -> does NOT block the opencode reserve.
  assert.equal(
    reserveBlocked(
      "nemotron-3.5-super-vl-free",
      { order: ["opencode", "nim:stepfun-ai/step-5-preview"], ran: [], extras },
      { env, readFile: noKeyFile },
    ),
    false,
  );

  // Bare nim still running, extra nim: finished first -> still blocked waiting for bare nim!
  assert.equal(
    reserveBlocked(
      "nemotron-3.5-super-vl-free",
      {
        order: ["nim", "opencode", "nim:stepfun-ai/step-5-preview"],
        ran: [{ engine: "nim:stepfun-ai/step-5-preview", ok: true }],
        extras,
      },
      { env, readFile: noKeyFile },
    ),
    true,
  );

  // Extra nim: returned nemotron, bare nim answered with minimax -> NOT blocked!
  assert.equal(
    reserveBlocked(
      "nemotron-3.5-super-vl-free",
      {
        order: ["nim", "opencode", "nim:nvidia/nemotron-9"],
        ran: [
          { engine: "nim:nvidia/nemotron-9", ok: true },
          { engine: "nim:minimaxai/minimax-m3.1-flash", ok: true },
        ],
        extras: new Set(["nim:nvidia/nemotron-9"]),
      },
      { env, readFile: noKeyFile },
    ),
    false,
  );
});

test("fix 1b: a failed OpenCode listing keeps only OpenCode health; a good NIM refresh still clears NIM goneAt", async () => {
  const c = ctx();
  fs.writeFileSync(c.file, JSON.stringify({
    checkedAt: T0,
    attemptAt: T0,
    candidates: [],
    health: { "nim:acme/zed-1": { goneAt: T0 }, "opencode:old-oc-free": { goneAt: T0 } },
    error: null,
  }));
  const { cache } = await refreshExtraModels({
    ...c,
    force: true,
    now: T0 + 2 * DAY,
    fetchImpl: async (url) => {
      if (url === OPENROUTER_MODELS_URL) return orRes([{ id: "acme/zed-1", score: 30 }]);
      if (url.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "acme/zed-1" }] }), { status: 200 });
      throw new Error(`unexpected fetch: ${url}`);
    },
    listOpenCode: async () => {
      throw new Error("opencode exit 1");
    },
    probe: async () => ({ ok: true, status: 200, text: "ok" }),
  });
  assert.equal(cache.health["nim:acme/zed-1"]?.goneAt, undefined);
  assert.equal(cache.health["opencode:old-oc-free"]?.goneAt, T0);
});

test("fix 11b: a stale lock that cannot be removed gives up instead of spinning", { timeout: 10000 }, async () => {
  const c = ctx();
  // A directory at the lock path: unlink fails on every platform, and the old mtime makes it stale.
  const lock = `${c.file}.lock`;
  fs.mkdirSync(lock, { recursive: true });
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  const started = Date.now();
  assert.equal(await withCacheLock(c.file, () => "done"), "done");
  assert.ok(Date.now() - started < 5000);
});

test("short pool warnings: partial, empty, full with skips, and nothing to say", () => {
  const cache = {
    checkedAt: T0,
    attemptAt: T0,
    candidates: [
      { spec: "nim:va/one", score: 60, vendor: "va", stem: "one" },
      { spec: "nim:vb/two", score: 50, vendor: "vb", stem: "two" },
      { spec: "nim:vc/gone", score: 40, vendor: "vc", stem: "gone" },
    ],
    health: { "nim:va/one": { timeoutAt: T0 }, "nim:vc/gone": { goneAt: T0, timeoutAt: T0 } },
    error: null,
  };
  const now = T0 + DAY;
  assert.deepEqual(timedOutSkips(cache, now), [{ spec: "nim:va/one", until: T0 + TIMEOUT_SKIP_MS }]);
  const lines = (c, limit) =>
    extraWarningLines({ cache: c, picks: pickExtraModels(c, limit, now), limit, now, file: "/tmp/extra-models.json" });

  const partial = lines(cache, 2);
  assert.match(partial[0], /WARNING: only 1 of 2 extra models are available; 1 skipped/);
  assert.match(partial[1], /nim:va\/one \(back in 6d\)/);
  assert.match(partial[1], /\/tmp\/extra-models\.json/);

  const full = lines(cache, 1);
  assert.equal(full.length, 1);
  assert.doesNotMatch(full[0], /WARNING/);

  const empty = lines({ ...cache, health: { ...cache.health, "nim:vb/two": { timeoutAt: T0 } } }, 2);
  assert.match(empty[0], /WARNING: no extra model is available \(0 of 2\)/);

  // A small pool with nothing skipped, extras off, and a cache that never refreshed say nothing.
  assert.deepEqual(lines({ ...cache, health: {} }, 8), []);
  assert.deepEqual(lines(cache, 0), []);
  assert.deepEqual(lines({ ...cache, checkedAt: 0, candidates: [], health: {} }, 2), []);
  // One failed source keeps checkedAt at 0; the stored candidates still count.
  assert.match(lines({ ...cache, checkedAt: 0 }, 2)[0], /WARNING: only 1 of 2/);
  // Gone models shrink the pool without any timeout skip.
  const goneOnly = lines({ ...cache, health: { "nim:vc/gone": { goneAt: T0 } } }, 8);
  assert.deepEqual(goneOnly, ["[consult] WARNING: only 2 of 8 extra models are available; 1 gone (404/410 or unavailable)."]);
  // A refresh cannot lift a skip, so the empty-pool line does not suggest it then.
  assert.doesNotMatch(empty[0], /check-extra-models/);
});

test("peekExtraModels sends the warnings to warn()", () => {
  const c = ctx({ CONSULT_EXTRA_MODELS: "2" });
  fs.writeFileSync(
    c.file,
    JSON.stringify({
      checkedAt: T0,
      attemptAt: T0,
      candidates: [{ spec: "nim:va/one", score: 60, vendor: "va", stem: "one" }],
      health: { "nim:va/one": { timeoutAt: T0 } },
      error: null,
    }),
  );
  const warned = [];
  const picks = peekExtraModels({ ...c, now: T0 + DAY, detach: () => {}, warn: (l) => warned.push(l) });
  assert.deepEqual(picks, []);
  assert.match(warned[0], /WARNING: no extra model is available/);
});

test("executeModeAll repeats a short-pool warning with the summary and in --json warnings", async () => {
  const notes = ["[consult] WARNING: only 1 of 8 extra models are available; 2 skipped after a timeout or HTTP 429."];
  const runPanelFake = async ({ onSettle }) => {
    const r = { engine: "nim:va/one", ok: true, body: "hi" };
    await onSettle(r.engine, r);
    return [r];
  };
  for (const json of [false, true]) {
    const out = [];
    const code = await executeModeAll(
      { prompt: "p", order: ["nim:va/one"], json, scoreWanted: false, notes },
      { runPanel: runPanelFake, log: (s) => out.push(s), error: () => {} },
    );
    assert.equal(code, 0);
    if (json) assert.deepEqual(JSON.parse(out.at(-1)).data.warnings, notes);
    else assert.ok(out.at(-1).includes(notes[0]));
  }
});
