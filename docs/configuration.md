# Configuration (env vars)

Every environment variable the bridges read, with its default.

## Common

| Variable | Default | Description |
|---|---|---|
| `*_TIMEOUT` | `600` | Per-engine timeout in seconds |
| `*_MAX_OUTPUT_CHARS` | `50000` | Truncation cap for output |
| `*_MODEL` | (engine default) | Override the model |
| `*_BIN` | (auto-resolved) | Override the CLI executable path |

Overrides for the consult panel: `COPILOT_BRIDGE_BIN`, `CODEX_BRIDGE_BIN`, `AGY_PATH`, `GROK_PATH`.

## copilot-bridge

| Variable | Default | Description |
|---|---|---|
| `COPILOT_BRIDGE_PERM_ARGS` | (restrictive defaults) | Replace permission flags wholesale. JSON array or whitespace-separated string. Deny rules always beat allow rules in Copilot. |

## codex-bridge

| Variable | Default | Description |
|---|---|---|
| `CODEX_BRIDGE_SANDBOX` | `read-only` | `read-only`, `workspace-write`, or `danger-full-access`. Also overridable per call via the `sandbox` argument. |

## consult-bridge

| Variable | Default | Description |
|---|---|---|
| `CONSULT_TIMEOUT` | `300` | Per-engine timeout in seconds (not used by `nim`, see `NIM_TIMEOUT`) |
| `CONSULT_QUORUM` | `0.67` | Straggler cutoff for parallel panels (`all` mode, round 2, debate rounds): once this share of the engines (rounded up, to one decimal; 9 engines need 6) has answered, the engines still running get `CONSULT_STRAGGLER_SEC` more seconds. `0` turns the cutoff off |
| `CONSULT_STRAGGLER_SEC` | `0` (off) | Off by default: the panel waits for every engine. Set it (for example `60`) to turn the cutoff on. Extra seconds a still-running engine gets after the quorum is reached. Then it is cut: its child process is killed, it is listed as failed with `cut: quorum reached, no answer within +60s` (also in the run status file), and the result is built from the answers that came back. `0` turns the cutoff off. Without a quorum nothing is cut and the per-engine timeouts apply |
| `CONSULT_MAX_OUTPUT_CHARS` | `50000` | Total output truncation cap |
| `CONSULT_PER_ENGINE_CHARS` | `20000` | Per-engine truncation in `all` mode |
| `CONSULT_ORDER` | `copilot,codex,deepseek,agy,gemapp,nim,openrouter,opencode,azure,gemini,kaggle` | Default engine order of `consult-cli`. The MCP server's default differs: see [engines.md](engines.md) |
| `CONSULT_MODE` | `all` | Default mode (`all` or `first`) |
| `COPILOT_MODEL` | (unset = auto) | Passed as `--model` only when set. If Copilot rejects it (auto-only plans such as Student), retried once on auto and labelled `copilot (auto; <model> unavailable on this plan)` |
| `COPILOT_EFFORT` | (unset) | `--reasoning-effort none\|minimal\|low\|medium\|high\|xhigh\|max` |
| `CODEX_MODEL` | (unset) | Passed as `-m` only when set |
| `CODEX_EFFORT` | (unset) | Passed as `-c model_reasoning_effort="..."` |
| `AGY_CONSULT_MODEL` | `gemini-helium-xhigh` | Primary `agy` model (agy "Gemini Models" quota bucket); `""` lets `agy` pick its own default |
| `AGY_FALLBACK_MODEL` | `""` (none) | Fallback `agy` model used once in the same call when the primary hits a usage/quota limit; set it only to a model in another agy quota bucket (all agy Gemini models share one) |
| `CLAUDE_BRIDGES_CACHE_DIR` | `~/.cache/claude-bridges` | Update-check cache location |
| `DEEPSEEKER_BASE` | `http://127.0.0.1:4000` | deeperseeker proxy base URL |
| `DEEPSEEKER_MODEL` | `v4.1flash` | Model id passed to the proxy |
| `DEEPSEEKER_API_KEY` | (read from proxy `.env`) | Proxy API key; falls back to `DEEPSEEKER_ENV_PATH` |
| `DEEPSEEKER_ENV_PATH` | `~/Claude/deeperseeker/.env` | Where to read the key from when the env var is unset |
| `NIM_API_KEY` | (unset) | NVIDIA NIM key; takes precedence over the key file |
| `NIM_KEY_PATH` | `~/.secrets/nvidia-nim-key` (fallback: `~/.nvidia-nim-key`) | Key file override when `NIM_API_KEY` is unset |
| `NIM_MODEL` | `nvidia/nemotron-3-ultra-550b-a55b` | Default NIM model when neither the order entry nor `--nim-model` sets one (first step of the fallback chain) |
| `NIM_CHAIN` | `nvidia/nemotron-3-ultra-550b-a55b,minimaxai/minimax-m3.1-flash,nvidia/nemotron-3.5-super-vl-120b-a12b,z-ai/glm-5.3-flash` | Comma list of models the fallback chain walks after the requested one (4 attempts at most; each step 120 s at most, whole chain within `NIM_TIMEOUT`) |
| `NIM_BASE` | `https://integrate.api.nvidia.com` | NIM API base URL |
| `NIM_MAX_TOKENS` | `8192` | `max_tokens` sent to NIM |
| `NIM_TIMEOUT` | `600` | NIM timeout in seconds (positive number); capped at 600, ignores `CONSULT_TIMEOUT`. MCP registrations need `"timeout": 660000` or more to use all of it |
| `NIM_MODELS_CHECK_DAYS` | `14` | Interval of the NIM new-model check (positive number of days) |
| `CONSULT_EXTRA_MODELS` | `8` | Number of extra free LLM panel members appended to the default order (`0` disables); excludes models with the same normalised name as the panel (defaults, chains, env/CLI overrides, and `--order` specs), caps `opencode:` extras at 1 when CLI engines run serially, and deduplicates picks by normalised name; ranked by the Artificial Analysis Intelligence Index (artificialanalysis.ai via OpenRouter), new families ahead of same families (unscored models qualify when their refresh probe returns HTTP 200 with non-empty text; non-LLM ids excluded before probing); refresh probes returning 4xx (not 429) mark candidates gone, failed listings keep old candidates without advancing `checkedAt`, a model is skipped for 7 days after 3 timeouts or HTTP 429 in a row (fewer change nothing), and probe success does not reset that count (only a consult answer does); refreshed every 14 days (at most 8 probes in flight) |
| `CONSULT_EXTRA_TIMEOUT` | `180` | Per-member timeout in seconds for extra `nim:` / `opencode:` panel members and parallel refresh probes; normal `nim` and `openrouter` entries keep their own timeouts |
| `OPENROUTER_API_KEY` | (unset) | OpenRouter key; takes precedence over the key file |
| `OPENROUTER_KEY_PATH` | `~/.secrets/openrouter-key` (fallback: `~/.openrouter-key`) | Key file override when `OPENROUTER_API_KEY` is unset (the first `sk-or-...` token is used) |
| `OPENROUTER_MODEL` | `meta/muse-ember-1.1:free` | Default OpenRouter model when neither the order entry nor `--openrouter-model` sets one (first step of the fallback chain) |
| `OPENROUTER_CHAIN` | `meta/muse-ember-1.1:free,recursive/flint-v1.1:free,liquid/lfm-3-1.7b:free` | Comma list of models the fallback chain walks after the requested one (5 attempts at most; each step 60 s at most, whole chain within `OPENROUTER_TIMEOUT`) |
| `OPENROUTER_TIMEOUT` | `120` | Whole openrouter chain budget in seconds (positive number); capped at 600, ignores `CONSULT_TIMEOUT` |
| `DEEPSEEK_API_KEY` | (unset) | Official DeepSeek API key for `dsapi`; takes precedence over the key file |
| `DSAPI_KEY_PATH` | `~/.secrets/deepseek-api.txt` (fallback: `~/.deepseek-api-key`) | Key file override when `DEEPSEEK_API_KEY` is unset (the first `sk-...` token is used) |
| `DSAPI_MODEL` | `deepseek-flash` | Default `dsapi` model when neither the order entry nor `--dsapi-model` sets one; must be a flash id (no `pro`/`reasoner`) |
| `AZURE_OPENAI_KEY` | (unset) | Azure OpenAI key; takes precedence over `~/.secrets/azure-openai-key` (fallback: `~/.azure-openai-key`) |
| `AZURE_OPENAI_ENDPOINT` | (unset) | Azure OpenAI resource endpoint; takes precedence over `~/.azure-openai-endpoint` |
| `AZURE_OPENAI_MODEL` | `gpt-6.2-astra` | Default Azure model when neither the order entry nor `--azure-model` sets one |
| `AZURE_MAX_TOKENS` | `16000` | `max_completion_tokens` sent to Azure |
| `AZURE_TIMEOUT` | `300` | Azure timeout in seconds (positive number); capped at 600, ignores `CONSULT_TIMEOUT` |
| `AZURE_REASONING_EFFORT` | `high` | `reasoning_effort` sent to Azure (`none\|minimal\|low\|medium\|high\|xhigh\|max`; `none` omits the field) |
| `KAGGLE_PANEL_MODEL` | `grok-4.7` | Model of a bare `kaggle` entry when `--kaggle-model` is not set. The default CLI order has one bare `kaggle` entry, so both settings change it |
| `KAGGLE_TIMEOUT_SEC` | `420` | Whole Kaggle call in seconds (positive number); ignores `CONSULT_TIMEOUT` |
| `KAGGLE_CLI_JSON` | (unset) | JSON array that replaces the command `uvx ... kaggle benchmarks` |
| `VERTEX_KEY_FILE` | `~/.secrets/gcp-vertex-key.json` (fallback: `~/.gcp-vertex-key.json`) | GCP service-account JSON key file override |
| `VERTEX_PROJECT` | (project_id from key file) | GCP project id; overrides `project_id` from the key file |
| `VERTEX_MODEL` | `google/gemini-helium` | Default Vertex AI model when neither the order entry nor `--vertex-model` sets one |
| `VERTEX_TIMEOUT` | `300` | Vertex AI timeout in seconds (positive number); capped at 600, ignores `CONSULT_TIMEOUT` |
| `VERTEX_MAX_TOKENS` | `16000` | `max_tokens` sent to Vertex AI (positive integer) |
| `GEMINI_API_KEY` / `GEMINI_API_KEY_2` | (unset) | Gemini key and optional second key; take precedence over the key files |
| `GEMINI_KEY_PATH` / `GEMINI_KEY2_PATH` | `~/.secrets/gemini-api-key` (fallback: `~/.gemini-api-key`) / `~/.secrets/gemini-api-key-2` | Key file overrides |
| `GEMINI_MODEL` | `gemini-helium` | First step of the gemini chain |
| `GEMINI_CHAIN` | `gemini-helium,gemini-4-hydrogen,gemini-3.8-flash,gemini-3.6-flash,gemini-3.5-flash-lite` | Fallback chain of the gemini engine |
| `GEMINI_TIMEOUT` | `150` | Whole gemini chain budget in seconds; capped at 600 |
| `GEMINI_MAX_TOKENS` | `16000` | `max_tokens` sent to Gemini |
| `GEMINI_BASE` | `https://generativelanguage.googleapis.com/v1beta/openai` | Gemini API base URL |
| `OPENCODE_CHAIN` | `big-pickle,mimo-v2.6-flash-free,nemotron-3.5-super-vl-free` | Fallback chain of the opencode engine |
| `OPENCODE_TIMEOUT` | `120` | Whole opencode chain budget in seconds; capped at 600 |
| `OPENCODE_PATH` | (PATH) | Override the `opencode` executable |
| `DS_UPSTREAM` | (unset) | `deepseek` forces the official API for `dsapi` even when an OpenRouter key exists |
| `OR_FREE_RESERVE` | `0` | Skip OpenRouter `:free` models once this many requests or fewer are left today |
| `CONSULT_CLI_SERIAL` | auto (`1` when total RAM is <= 12 GiB) | Run the CLI engines one at a time |
| `CONSULT_LOCKS_FILE` | `~/.claude/state/consult-locks.json` | Quota lock file |
| `CONSULT_RUNS_DIR` / `CONSULT_RUN_STATUS` | `~/.claude/state/consult-runs` / on | Live run status files; `CONSULT_RUN_STATUS=0` disables |
| `CONSULT_SCORE_DECIDE_PY` / `CONSULT_SCORE_PYTHON` | `~/.claude/bin/decide.py` / `python` | Panel scorer script and interpreter |
