# 設定（環境變數）

bridge 會讀取的每一個環境變數與其預設值。

## 通用設定

| 變數 | 預設值 | 說明 |
|---|---|---|
| `*_TIMEOUT` | `600` | 各引擎逾時時間（秒） |
| `*_MAX_OUTPUT_CHARS` | `50000` | 輸出超過這個字數就截斷 |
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
| `CONSULT_QUORUM` | `0.67` | 平行 panel（`all` 模式、第二輪、辯論各輪）截掉慢引擎的門檻：有這個比例的引擎回答之後（0.67 × 引擎數先四捨五入到小數一位再無條件進位，9 個引擎要 6 個），還沒回的引擎再多給 `CONSULT_STRAGGLER_SEC` 秒。設成 `0` 就不截止 |
| `CONSULT_STRAGGLER_SEC` | `0`（關閉） | 預設關閉，panel 會等每個引擎回覆；要開就設一個秒數（例如 `60`）。湊到 quorum 之後，還沒回的引擎可以再多跑這麼多秒，時間到就截斷：砍掉它的子行程，在結果裡標成失敗（理由 `cut: quorum reached, no answer within +60s`，執行狀態檔也會記），用已經回來的答案出結果。如果一直沒湊到 quorum，就不截斷，照各引擎自己的逾時處理 |
| `CONSULT_MAX_OUTPUT_CHARS` | `50000` | 總輸出超過這個字數就截斷 |
| `CONSULT_PER_ENGINE_CHARS` | `20000` | `all` 模式下各引擎截斷字數 |
| `CONSULT_ORDER` | `copilot,codex,deepseek,agy,gemapp,nim,openrouter,opencode,azure,gemini,kaggle` | `consult-cli` 的預設引擎順序。MCP 伺服器的預設不同，見 [engines.zh-TW.md](engines.zh-TW.md) |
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
| `DEEPSEEKER_API_KEY` | （從 proxy `.env` 讀取） | Proxy API key，沒設就改從 `DEEPSEEKER_ENV_PATH` 讀 |
| `DEEPSEEKER_ENV_PATH` | `~/Claude/deeperseeker/.env` | 環境變數未設時，從何處讀取金鑰 |
| `NIM_API_KEY` | （未設定） | NVIDIA NIM 金鑰，優先於金鑰檔案 |
| `NIM_KEY_PATH` | `~/.secrets/nvidia-nim-key`（備援：`~/.nvidia-nim-key`） | 未設 `NIM_API_KEY` 時可指定金鑰檔案 |
| `NIM_MODEL` | `nvidia/nemotron-3-ultra-550b-a55b` | 順序項目與 `--nim-model` 都未指定時的預設 NIM 模型（備援鏈第一步） |
| `NIM_CHAIN` | `nvidia/nemotron-3-ultra-550b-a55b,minimaxai/minimax-m3.1-flash,nvidia/nemotron-3.5-super-vl-120b-a12b,z-ai/glm-5.3-flash` | 備援鏈在指定模型之後依序嘗試的模型（逗號分隔；最多 4 次，每步最多 120 秒，整條鏈受 `NIM_TIMEOUT` 限制） |
| `NIM_BASE` | `https://integrate.api.nvidia.com` | NIM API 基底 URL |
| `NIM_MAX_TOKENS` | `8192` | 傳給 NIM 的 `max_tokens` |
| `NIM_TIMEOUT` | `600` | NIM 逾時時間（正數，單位為秒），上限 600，不受 `CONSULT_TIMEOUT` 影響。MCP 註冊需設定 `"timeout": 660000` 或更大才能用滿 |
| `NIM_MODELS_CHECK_DAYS` | `14` | NIM 新模型檢查的間隔（正數，單位為天） |
| `CONSULT_EXTRA_MODELS` | `8` | 預設順序後面最多再加幾個免費 LLM 成員（設 `0` 就不加）。跟小組裡原有模型同名的不加（名稱先正規化，再比對預設值、備援鏈、環境變數、命令列覆寫和 `--order`）；額外成員之間同名的，也只留一個；CLI 依序執行時，`opencode:` 最多挑 1 個。依 Artificial Analysis Intelligence Index（artificialanalysis.ai，經由 OpenRouter 取得）排序，小組裡還沒有的家族排前面。沒有分數的模型，更新時的探測要回傳 HTTP 200 且有文字內容才列入；名稱看得出不是 LLM 的，探測前就排除。更新探測時回 4xx（429 除外）的模型會先做記號，之後跳過；模型清單抓不到時沿用舊的候選名單，`checkedAt` 也不更新。模型連續 3 次逾時（含 HTTP 429）就停用 7 天，不到 3 次照常使用。探測成功不會把次數歸零，只有實際 consult 成功才會。每 14 天更新一次（最多同時 8 個探測） |
| `CONSULT_EXTRA_TIMEOUT` | `180` | 額外 `nim:` / `opencode:` 小組成員與背景平行探測的逾時秒數；一般 `nim` 與 `openrouter` 項目維持各自原本的逾時設定 |
| `OPENROUTER_API_KEY` | （未設定） | OpenRouter 金鑰，優先於金鑰檔案 |
| `OPENROUTER_KEY_PATH` | `~/.secrets/openrouter-key`（備援：`~/.openrouter-key`） | 未設 `OPENROUTER_API_KEY` 時可指定金鑰檔案（取第一個 `sk-or-...` 字串） |
| `OPENROUTER_MODEL` | `meta/muse-ember-1.1:free` | 順序項目與 `--openrouter-model` 都未指定時的預設 OpenRouter 模型（備援鏈第一步） |
| `OPENROUTER_CHAIN` | `meta/muse-ember-1.1:free,recursive/flint-v1.1:free,liquid/lfm-3-1.7b:free` | 備援鏈在指定模型之後依序嘗試的模型（逗號分隔；最多 5 次，每步最多 60 秒，整條鏈受 `OPENROUTER_TIMEOUT` 限制） |
| `OPENROUTER_TIMEOUT` | `120` | openrouter 整條備援鏈的逾時秒數（正數）；上限 600，不受 `CONSULT_TIMEOUT` 影響 |
| `DEEPSEEK_API_KEY` | （未設定） | `dsapi` 使用的 DeepSeek 官方 API 金鑰，優先於金鑰檔案 |
| `DSAPI_KEY_PATH` | `~/.secrets/deepseek-api.txt`（備援：`~/.deepseek-api-key`） | 未設 `DEEPSEEK_API_KEY` 時可指定金鑰檔案（取第一個 `sk-...` 字串） |
| `DSAPI_MODEL` | `deepseek-flash` | 順序項目與 `--dsapi-model` 都未指定時的預設 `dsapi` 模型；必須是 flash ID（不含 `pro`/`reasoner`） |
| `AZURE_OPENAI_KEY` | （未設定） | Azure OpenAI 金鑰，優先於 `~/.secrets/azure-openai-key`（備援：`~/.azure-openai-key`） |
| `AZURE_OPENAI_ENDPOINT` | （未設定） | Azure OpenAI 資源端點，優先於 `~/.azure-openai-endpoint` |
| `AZURE_OPENAI_MODEL` | `gpt-6.2-astra` | 順序項目與 `--azure-model` 都未指定時的預設 Azure 模型 |
| `AZURE_MAX_TOKENS` | `16000` | 傳給 Azure 的 `max_completion_tokens` |
| `AZURE_TIMEOUT` | `300` | Azure 逾時秒數（正數）；上限 600，忽略 `CONSULT_TIMEOUT` |
| `AZURE_REASONING_EFFORT` | `high` | 傳給 Azure 的 `reasoning_effort`（`none\|minimal\|low\|medium\|high\|xhigh\|max`；設為 `none` 時省略此欄位） |
| `KAGGLE_PANEL_MODEL` | `grok-4.7` | 只寫 `kaggle` 又沒給 `--kaggle-model` 時用的模型。CLI 預設順序只寫 `kaggle`，所以這兩個設定都能換掉它的模型 |
| `KAGGLE_TIMEOUT_SEC` | `420` | 整個 Kaggle 呼叫的逾時秒數（正數），不看 `CONSULT_TIMEOUT` |
| `KAGGLE_CLI_JSON` | （未設定） | 用 JSON 陣列換掉 `uvx ... kaggle benchmarks` 這串指令 |
| `VERTEX_KEY_FILE` | `~/.secrets/gcp-vertex-key.json`（備援：`~/.gcp-vertex-key.json`） | 可覆寫 GCP 服務帳號 JSON 金鑰檔案路徑 |
| `VERTEX_PROJECT` | （金鑰檔中的 `project_id`） | GCP 專案 ID；設定時優先於金鑰檔中的 `project_id` |
| `VERTEX_MODEL` | `google/gemini-helium` | 順序項目與 `--vertex-model` 都未指定時的預設 Vertex AI 模型 |
| `VERTEX_TIMEOUT` | `300` | Vertex AI 逾時秒數（正數）；上限 600，忽略 `CONSULT_TIMEOUT` |
| `VERTEX_MAX_TOKENS` | `16000` | 傳給 Vertex AI 的 `max_tokens`（正整數） |
| `GEMINI_API_KEY` / `GEMINI_API_KEY_2` | (未設定) | Gemini 金鑰與選用的第二把；優先於金鑰檔 |
| `GEMINI_KEY_PATH` / `GEMINI_KEY2_PATH` | `~/.secrets/gemini-api-key`（備援 `~/.gemini-api-key`） / `~/.secrets/gemini-api-key-2` | 覆寫金鑰檔位置 |
| `GEMINI_MODEL` | `gemini-helium` | gemini 備援鏈的第一步 |
| `GEMINI_CHAIN` | `gemini-helium,gemini-4-hydrogen,gemini-3.8-flash,gemini-3.6-flash,gemini-3.5-flash-lite` | gemini 引擎的備援鏈 |
| `GEMINI_TIMEOUT` | `150` | 整條 gemini 鏈的秒數預算，上限 600 |
| `GEMINI_MAX_TOKENS` | `16000` | 送給 Gemini 的 `max_tokens` |
| `GEMINI_BASE` | `https://generativelanguage.googleapis.com/v1beta/openai` | Gemini API 的 base URL |
| `OPENCODE_CHAIN` | `big-pickle,mimo-v2.6-flash-free,nemotron-3.5-super-vl-free` | opencode 引擎的備援鏈 |
| `OPENCODE_TIMEOUT` | `120` | 整條 opencode 鏈的秒數預算，上限 600 |
| `OPENCODE_PATH` | (PATH) | 覆寫 `opencode` 執行檔 |
| `DS_UPSTREAM` | (未設定) | 設成 `deepseek` 時，即使有 OpenRouter 金鑰，`dsapi` 也直接走官方 API |
| `OR_FREE_RESERVE` | `0` | OpenRouter `:free` 當日剩餘請求數低於等於此值時跳過 |
| `CONSULT_CLI_SERIAL` | 自動（總記憶體 <= 12 GiB 時為 `1`） | CLI 引擎一次只跑一個 |
| `CONSULT_LOCKS_FILE` | `~/.claude/state/consult-locks.json` | 配額鎖檔案 |
| `CONSULT_RUNS_DIR` / `CONSULT_RUN_STATUS` | `~/.claude/state/consult-runs` / 開啟 | 即時執行狀態檔；`CONSULT_RUN_STATUS=0` 關閉 |
| `CONSULT_SCORE_DECIDE_PY` / `CONSULT_SCORE_PYTHON` | `~/.claude/bin/decide.py` / `python` | 小組評分腳本與直譯器 |
