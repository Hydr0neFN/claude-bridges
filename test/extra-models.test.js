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
  TIMEOUT_DEMOTE_MS,
  normalizeModelName,
  family,
  buildScoreIndex,
  isSamePanelModel,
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
import { executeModeAll, optsForSpec } from "../consult-cli.js";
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
  // Picks computed at read time: gone dropped; healthy (vf/zeta) first, then timed-out by score.
  assert.deepEqual(pickExtraModels(cache, 3, T0), [
    { spec: "nim:vf/zeta", score: 35 },
    { spec: "nim:vd/delta", score: 45 },
    { spec: "nim:ve/epsilon", score: 40 },
  ]);
  // After 7 days, timeout demotion expires automatically without a refresh.
  assert.deepEqual(pickExtraModels(cache, 3, T0 + TIMEOUT_DEMOTE_MS), [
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

test("health ordering: gone dropped; new families first (healthy then timed-out), then same-family fill", () => {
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
  assert.deepEqual(pickExtraModels(cache, 4, T0 + DAY), [
    { spec: "nim:vc/mid-healthy", score: 50 },
    { spec: "nim:vd/low-healthy", score: 40 },
    { spec: "nim:vb/high-timedout", score: 80 },
    { spec: "nim:vf/mid-timedout", score: 70 },
  ]);
  // Remaining slots fill with same-family healthy models (score desc).
  assert.deepEqual(pickExtraModels(cache, 6, T0 + DAY), [
    { spec: "nim:vc/mid-healthy", score: 50 },
    { spec: "nim:vd/low-healthy", score: 40 },
    { spec: "nim:vb/high-timedout", score: 80 },
    { spec: "nim:vf/mid-timedout", score: 70 },
    { spec: "nim:vc/mid-healthy-2", score: 49 },
    { spec: "nim:ve/low-healthy-dup-stem", score: 39 },
  ]);
});

test("health classification & updates: timeout/no-headers/cut/429 demote, ok clears, 404/410/unavailable set gone, auth/5xx unchanged", async () => {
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

  // Record timeout -> next read immediately demotes va/one without refresh
  await recordExtraHealth("nim:va/one", { ok: false, reason: "no response headers" }, { ...c, now: T0 + DAY });
  assert.equal(peekExtraModels({ ...c, now: T0 + DAY, detach: () => {} })[0].spec, "nim:vb/two");

  // Auth / 5xx errors leave health unchanged
  await recordExtraHealth("nim:vb/two", { ok: false, reason: "HTTP 401: bad key" }, { ...c, now: T0 + DAY });
  await recordExtraHealth("nim:vb/two", { ok: false, reason: "HTTP 503: service unavailable" }, { ...c, now: T0 + DAY });
  assert.equal(readExtraCache(c.file).health["nim:vb/two"], undefined);

  // Success clears demotion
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
  assert.match(src, /peekExtraModels\(\)/);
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

test("unscored fill: ranks below every healthy scored model and ahead of timed-out scored models", () => {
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
    { spec: "nim:vb/scored-timedout", score: 80 },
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
    { spec: "nim:va/alpha-timeout", score: 50 },
    { spec: "nim:vb/beta-429", score: 45 },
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
