import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { parseOrderDetailed, parseArgs, defaultOrder } from "../lib/args.js";
import { withLocks, readLocks, LOCKABLE } from "../lib/locks.js";
import { validateSpec } from "../lib/debate.js";
import {
  ENGINES,
  MODEL_ENGINES,
  DEFAULT_DATABRICKS_MODEL,
  DATABRICKS_CHAIN,
  databricksTimeoutSec,
  databricksBase,
  resolveDatabricksToken,
  extractDatabricksText,
  redact,
  runSpec,
} from "../lib/engines.js";

// Built at runtime so no key-shaped literal lands in the repo.
const TOKEN = "dapi" + "a".repeat(32);
const HOST = "https://dbc-example-1234.cloud.databricks.com";
const URL_OK = `${HOST}/ai-gateway/mlflow/v1/chat/completions`;

const reply = (message) => ({ choices: [{ message, finish_reason: "stop" }] });
const ok = (message) => () => new Response(JSON.stringify(reply(message)), { status: 200 });
const status = (code, body = "", headers = {}) => () => new Response(body, { status: code, headers });

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return responses[Math.min(calls.length, responses.length) - 1]();
  };
  fn.calls = calls;
  return fn;
}

const noFile = () => {
  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
};
const env = { DATABRICKS_TOKEN: TOKEN, DATABRICKS_HOST: HOST };
const run = (fetchImpl, extra = {}) =>
  ENGINES.databricks({ prompt: "hi", env, home: "/nohome", readFile: noFile, fetchImpl, ...extra });
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cb-dbx-")), "state", "locks.json");
const NOW = new Date(2026, 11, 29, 12, 0).getTime();

test("databricks: request shape, bearer header and answer", async () => {
  const f = fakeFetch([ok({ content: " 391 \n" })]);
  const r = await run(f, { env: { ...env, DATABRICKS_HOST: `${HOST}/?o=1234` } });
  assert.deepEqual(r, { engine: `databricks:${DEFAULT_DATABRICKS_MODEL}`, ok: true, body: "391" });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, URL_OK);
  assert.equal(f.calls[0].init.method, "POST");
  assert.equal(f.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(f.calls[0].body.model, DEFAULT_DATABRICKS_MODEL);
  assert.equal(f.calls[0].body.max_tokens, 8000);
});

test("databricks: extracts text blocks from reasoning array content (qwen35 shape)", async () => {
  const blocks = [
    { type: "reasoning", summary: [{ type: "summary_text", text: "thinking..." }] },
    { type: "text", text: "final " },
    { type: "text", text: "answer" },
  ];
  assert.equal(extractDatabricksText(blocks), "final answer");
  const f = fakeFetch([ok({ content: blocks })]);
  const r = await run(f, { model: "system.ai.qwen35-122b-a10b", explicit: true });
  assert.deepEqual(r, { engine: "databricks:system.ai.qwen35-122b-a10b", ok: true, body: "final answer" });
});

test("databricks: falls back across chain on 429, 500 and empty content; stops on 401/403", async () => {
  const f = fakeFetch([
    status(429, "QPS exceeded"),
    ok({ content: [{ type: "reasoning", summary: [] }] }),
    status(500, "boom"),
    ok({ content: "fallback ok" }),
  ]);
  const r = await run(f);
  assert.deepEqual(r, { engine: `databricks:${DATABRICKS_CHAIN[3]}`, ok: true, body: "fallback ok" });
  assert.deepEqual(f.calls.map((c) => c.body.model), DATABRICKS_CHAIN.slice(0, 4));

  for (const code of [401, 403]) {
    const fAuth = fakeFetch([status(code, "denied")]);
    const rAuth = await run(fAuth);
    assert.equal(rAuth.ok, false);
    assert.match(rAuth.reason, new RegExp(`HTTP ${code}`));
    assert.equal(fAuth.calls.length, 1);
  }
});

test("databricks: explicit model disables fallback chain", async () => {
  const f = fakeFetch([status(500, "err")]);
  const r = await runSpec("databricks:system.ai.gemma-3-12b", { prompt: "hi", env, home: "/nohome", readFile: noFile, fetchImpl: f });
  assert.equal(r.ok, false);
  assert.equal(r.engine, "databricks:system.ai.gemma-3-12b");
  assert.equal(f.calls.length, 1);
});

test("databricks: key and endpoint file precedence and URL normalization", () => {
  const home = "/h";
  const secrets = path.join(home, ".secrets", "databricks-token");
  const legacy = path.join(home, ".databricks-token");
  const ep = path.join(home, ".databricks-endpoint");
  const readFile = (p) => {
    if (p === secrets) return ` ${TOKEN} \nignored\n`;
    if (p === legacy) return "legacy-token";
    if (p === ep) return `${HOST}/?o=99#frag\n`;
    return noFile();
  };
  assert.equal(resolveDatabricksToken({ env: {}, home, readFile }), TOKEN);
  assert.equal(resolveDatabricksToken({ env: { DATABRICKS_TOKEN: "env-tok" }, home, readFile }), "env-tok");
  assert.equal(databricksBase({ env: {}, home, readFile }), HOST);
});

test("databricks: token is redacted from reasons and answers", async () => {
  assert.equal(redact(`leak ${TOKEN} here`), "leak dapi*** here");
  const r = await run(fakeFetch([status(401, `bad ${TOKEN}`)]));
  assert.equal(r.ok, false);
  assert.ok(!r.reason.includes(TOKEN));
  const a = await run(fakeFetch([ok({ content: `echo ${TOKEN}` })]));
  assert.ok(!a.body.includes(TOKEN));
});

test("databricks: lockable for quota text, not bare 429", async () => {
  assert.ok(LOCKABLE.includes("databricks"));
  const file = tmpFile();
  const f = fakeFetch([status(403, "Your trial credits exhausted. Please upgrade.")]);
  const r = await withLocks(runSpec, { file, now: () => NOW })("databricks", { prompt: "hi", env, home: "/nohome", readFile: noFile, fetchImpl: f }, {});
  assert.equal(r.ok, false);
  assert.ok(readLocks(file).databricks, "credit exhaustion locks");

  const file2 = tmpFile();
  const f2 = fakeFetch([status(429, "QPS rate limit")]);
  const r2 = await withLocks(runSpec, { file: file2, now: () => NOW })("databricks", { prompt: "hi", env, home: "/nohome", readFile: noFile, fetchImpl: f2 }, {});
  assert.equal(r2.ok, false);
  assert.equal(readLocks(file2).databricks, undefined, "bare 429 does not lock");
});

test("databricks: args, order, timeout and debate spec", () => {
  assert.ok(MODEL_ENGINES.includes("databricks"));
  assert.ok(defaultOrder("darwin", {}).split(",").includes("databricks"));
  assert.ok(defaultOrder("win32", {}).split(",").includes("databricks"));
  assert.equal(parseArgs(["--databricks-model", "system.ai.qwen35-122b-a10b", "hi"]).databricksModel, "system.ai.qwen35-122b-a10b");
  assert.deepEqual(parseOrderDetailed(`databricks:${DEFAULT_DATABRICKS_MODEL}`).order, ["databricks"]);
  assert.equal(databricksTimeoutSec({}), 300);
  assert.equal(databricksTimeoutSec({ DATABRICKS_TIMEOUT: "9999" }), 600);
  const s = validateSpec({ question: "q", stances: [{ engine: "databricks", stance: "A" }] });
  assert.deepEqual(s.stances.map((x) => x.engine), ["databricks"]);
});
