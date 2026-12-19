# 設定（環境變數）

bridge 會讀取的每一個環境變數與其預設值。

## 通用設定

| 變數 | 預設值 | 說明 |
|---|---|---|
| `*_TIMEOUT` | `600` | 各引擎逾時時間（秒） |
| `*_MAX_OUTPUT_CHARS` | `50000` | 輸出截斷上限字數 |
| `*_MODEL` | （引擎預設） | 覆寫所使用的模型 |
| `*_BIN` | （自動解析） | 覆寫 CLI 執行檔路徑 |

consult 小組的覆寫變數：`COPILOT_BRIDGE_BIN`、`CODEX_BRIDGE_BIN`、`AGY_PATH`、`GROK_PATH`。

## copilot-bridge

| 變數 | 預設值 | 說明 |
|---|---|---|
| `COPILOT_BRIDGE_PERM_ARGS` | （限制性預設值） | 整批替換權限旗標。JSON 陣列或以空白分隔的字串。在 Copilot 中拒絕規則（Deny）永遠優先於允許規則（Allow）。 |

## codex-bridge

| 變數 | 預設值 | 說明 |
|---|---|---|
| `CODEX_BRIDGE_SANDBOX` | `read-only` | `read-only`、`workspace-write` 或 `danger-full-access`。每次呼叫也可以用 `sandbox` 引數覆寫。 |

## consult-bridge

| 變數 | 預設值 | 說明 |
|---|---|---|
| `CONSULT_TIMEOUT` | `300` | 各引擎逾時時間（秒）（`nim` 不適用，請見 `NIM_TIMEOUT`） |
| `CONSULT_QUORUM` | `0.67` | 平行 panel（`all` 模式、第二輪、辯論各輪）的落後者截止比例：達到這個比例的引擎（無條件進位到小數一位，9 個引擎需 6 個）回答後，仍在跑的引擎再給 `CONSULT_STRAGGLER_SEC` 秒。設為 `0` 即關閉截止機制 |
| `CONSULT_STRAGGLER_SEC` | `0`（關閉） | 預設關閉，panel 會等每個引擎回覆。要開啟就設一個秒數（例如 `60`）。達到 quorum 後，仍在執行的引擎還能多等幾秒。超過就直接截斷：終止它的子行程，在結果中標示為失敗（理由 `cut: quorum reached, no answer within +60s`，執行狀態檔也會記錄），並以已回來的答案產出結果。設為 `0` 即關閉截止機制。若始終沒達到 quorum，則不截斷，仍以各引擎自己的逾時為準 |
| `CONSULT_MAX_OUTPUT_CHARS` | `50000` | 總輸出截斷上限字數 |
| `CONSULT_PER_ENGINE_CHARS` | `20000` | `all` 模式下各引擎截斷字數 |
| `CONSULT_ORDER` | `copilot,codex,deepseek,agy,nim,openrouter,opencode,azure,gemini` | 預設引擎順序 |
| `CONSULT_MODE` | `all` | 預設模式（`all` 或 `first`） |
| `COPILOT_MODEL` | （未設 = auto） | 僅在設定時以 `--model` 傳入。若 Copilot 拒絕（如 Student 方案僅支援 auto），會改用 auto 重試一次並標示為 `copilot (auto; <model> unavailable on this plan)` |
| `COPILOT_EFFORT` | （未設） | `--reasoning-effort none\|minimal\|low\|medium\|high\|xhigh\|max` |
| `CODEX_MODEL` | （未設） | 僅在設定時以 `-m` 傳入 |
| `CODEX_EFFORT` | （未設） | 以 `-c model_reasoning_effort="..."` 傳入 |
| `AGY_CONSULT_MODEL` | `gemini-helium-xhigh` | `agy` 主模型（agy「Gemini Models」配額池）；設為 `""` 則改用 `agy` 自身預設 |
| `AGY_FALLBACK_MODEL` | `""`（不設） | 主模型撞到用量／配額上限時，同一次呼叫改跑的備援模型。agy 的 Gemini 模型全用同一個配額池，所以只能設成別的配額池裡的模型 |
| `CLAUDE_BRIDGES_CACHE_DIR` | `~/.cache/claude-bridges` | 更新檢查的快取位置 |
| `DEEPSEEKER_BASE` | `http://127.0.0.1:4000` | deeperseeker proxy 的 base URL |
| `DEEPSEEKER_MODEL` | `v4.1flash` | 傳給 proxy 的 model id |
| `DEEPSEEKER_API_KEY` | （從 proxy `.env` 讀取） | Proxy API key，未設時回退至 `DEEPSEEKER_ENV_PATH` |
| `DEEPSEEKER_ENV_PATH` | `~/Claude/deeperseeker/.env` | 環境變數未設時，從何處讀取金鑰 |
| `NIM_API_KEY` | （未設定） | NVIDIA NIM 金鑰，優先於金鑰檔案 |
| `NIM_KEY_PATH` | `~/.secrets/nvidia-nim-key`（備援：`~/.nvidia-nim-key`） | 未設 `NIM_API_KEY` 時可指定金鑰檔案 |
| `NIM_MODEL` | `nvidia/nemotron-3-ultra-550b-a55b` | 順序項目與 `--nim-model` 都未指定時的預設 NIM 模型（備援鏈第一步） |
| `NIM_CHAIN` | `nvidia/nemotron-3-ultra-550b-a55b,minimaxai/minimax-m3.1-flash,nvidia/nemotron-3.5-super-vl-120b-a12b,z-ai/glm-5.3-flash` | 備援鏈在指定模型之後依序嘗試的模型（逗號分隔；最多 4 次，每步最多 120 秒，整條鏈受 `NIM_TIMEOUT` 限制） |
| `NIM_BASE` | `https://integrate.api.nvidia.com` | NIM API 基底 URL |
| `NIM_MAX_TOKENS` | `8192` | 傳給 NIM 的 `max_tokens` |
| `NIM_TIMEOUT` | `600` | NIM 逾時時間（正數，單位為秒），上限 600，不受 `CONSULT_TIMEOUT` 影響。MCP 註冊需設定 `"timeout": 660000` 或更大才能用滿 |
| `NIM_MODELS_CHECK_DAYS` | `14` | NIM 新模型檢查的間隔（正數，單位為天） |
| `OPENROUTER_API_KEY` | （未設定） | OpenRouter 金鑰，優先於金鑰檔案 |
| `OPENROUTER_KEY_PATH` | `~/.secrets/openrouter-key`（備援：`~/.openrouter-key`） | 未設 `OPENROUTER_API_KEY` 時可指定金鑰檔案（取第一個 `sk-or-...` 字串） |
| `OPENROUTER_MODEL` | `meta/muse-ember-1.1:free` | 順序項目與 `--openrouter-model` 都未指定時的預設 OpenRouter 模型（備援鏈第一步） |
| `OPENROUTER_CHAIN` | `meta/muse-ember-1.1:free,recursive/flint-v1.1:free,liquid/lfm-3-1.7b:free` | 備援鏈在指定模型之後依序嘗試的模型（逗號分隔；最多 5 次，每步最多 60 秒，整條鏈受 `OPENROUTER_TIMEOUT` 限制） |
| `OPENROUTER_TIMEOUT` | `300` | openrouter 整條備援鏈的逾時秒數（正數）；上限 600，忽略 `CONSULT_TIMEOUT` |
| `DEEPSEEK_API_KEY` | （未設定） | `dsapi` 使用的 DeepSeek 官方 API 金鑰，優先於金鑰檔案 |
| `DSAPI_KEY_PATH` | `~/.secrets/deepseek-api.txt`（備援：`~/.deepseek-api-key`） | 未設 `DEEPSEEK_API_KEY` 時可指定金鑰檔案（取第一個 `sk-...` 字串） |
| `DSAPI_MODEL` | `deepseek-flash` | 順序項目與 `--dsapi-model` 都未指定時的預設 `dsapi` 模型；必須是 flash ID（不含 `pro`/`reasoner`） |
| `AZURE_OPENAI_KEY` | （未設定） | Azure OpenAI 金鑰，優先於 `~/.secrets/azure-openai-key`（備援：`~/.azure-openai-key`） |
| `AZURE_OPENAI_ENDPOINT` | （未設定） | Azure OpenAI 資源端點，優先於 `~/.azure-openai-endpoint` |
| `AZURE_OPENAI_MODEL` | `gpt-6.2-astra` | 順序項目與 `--azure-model` 都未指定時的預設 Azure 模型 |
| `AZURE_MAX_TOKENS` | `16000` | 傳給 Azure 的 `max_completion_tokens` |
| `AZURE_TIMEOUT` | `300` | Azure 逾時秒數（正數）；上限 600，忽略 `CONSULT_TIMEOUT` |
| `AZURE_REASONING_EFFORT` | `high` | 傳給 Azure 的 `reasoning_effort`（`none\|minimal\|low\|medium\|high\|xhigh\|max`；設為 `none` 時省略此欄位） |
| `VERTEX_KEY_FILE` | `~/.secrets/gcp-vertex-key.json`（備援：`~/.gcp-vertex-key.json`） | 可覆寫 GCP 服務帳號 JSON 金鑰檔案路徑 |
| `VERTEX_PROJECT` | （金鑰檔中的 `project_id`） | GCP 專案 ID；設定時優先於金鑰檔中的 `project_id` |
| `VERTEX_MODEL` | `google/gemini-helium` | 順序項目與 `--vertex-model` 都未指定時的預設 Vertex AI 模型 |
| `VERTEX_TIMEOUT` | `300` | Vertex AI 逾時秒數（正數）；上限 600，忽略 `CONSULT_TIMEOUT` |
| `VERTEX_MAX_TOKENS` | `16000` | 傳給 Vertex AI 的 `max_tokens`（正整數） |
