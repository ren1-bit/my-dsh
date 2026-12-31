# my-dsh — 独立 Harness Bench Agent

`my-dsh` 是一个从零实现的独立 Agent，不导入、不启动、不依赖旧 `harness-bench` / `dsh-bench` 的包装器、gateway adapter、本地 proxy 临时目录、DSH 源码或 tsx loader。运行时是一个自包含 Windows 可执行文件，或一个已打包全部依赖的 ESM 文件。

当前版本遵循四条设计原则：通用工具优先（不再堆站点特化补丁与固定枚举）、减少试错轮次与无效 token、最大化 KV 前缀缓存命中（历史消息不原地改写）、通用代码执行 + Skill 渐进披露。

## 启动

在任意任务工作目录中（路径可替换为你的实际位置）：

```powershell
$env:NODE_OPTIONS = "--max-old-space-size=8192"
D:\agent1\agent\my-dsh.exe --baseurl "https://bench.ainami.tech/model/v1" --key "demo-key" prompt "求 19 与 23 的和并写入 answer.txt"
```

已编译 ESM 单入口（开发/调试也可用，运行零 tsx）：

```powershell
$env:NODE_OPTIONS = "--max-old-space-size=8192"
& "D:\agent1\agent\integrations\my-dsh\.runtime\node.exe" "D:\agent1\agent\integrations\my-dsh\dist\my-dsh.mjs" --baseurl "https://bench.ainami.tech/model/v1" --key "demo-key" prompt "求 19 与 23 的和并写入 answer.txt"
```

命令固定为 6 个位置参数：`--baseurl <address> --key <temporary-key> prompt "<full-prompt>"`。提示词作为最后一个 argv 原样进入模型消息，支持空格、引号、换行和附件链接；程序不读取 stdin、不弹 UI、不要求额外脚本或模型参数。

## 交付物

| 路径 | 说明 |
| --- | --- |
| `D:\agent1\agent\my-dsh.exe` | 根目录快捷入口，与 `dist-exe/my-dsh.exe` 相同；Node SEA 自包含 |
| `integrations/my-dsh/dist-exe/my-dsh.exe` | 构建输出 exe（约 91 MiB） |
| `integrations/my-dsh/dist/my-dsh.mjs` | 单文件 ESM 入口（约 1.4 MiB，已打入 undici） |
| `integrations/my-dsh/src/*.ts` | 独立源码；esbuild 编译后运行，不通过 tsx 加载 |
| `integrations/my-dsh/scripts/build.mjs` | 构建 ESM/CJS、SEA blob、注入 exe 并做 `--help` 冒烟检查 |
| `integrations/my-dsh/scripts/inject-sea.py` | 独立 Win32 `UpdateResource` + SEA fuse 注入脚本 |
| `integrations/my-dsh/tests/e2e.test.mjs` | 不依赖真实网络的本地回环验收测试（41 项） |
| `integrations/my-dsh/.runtime/node.exe` | 仅构建和源码运行的便携 Node 24.22.3；被 `.gitignore` 忽略，exe 运行不需要它 |

源码文件：`src/main.ts`、`src/agent.ts`、`src/config.ts`、`src/skills.ts`、`src/sandbox.ts`、`src/recipes.ts`、`src/tools.ts`、`src/search.ts`、`src/decode.ts`、`src/http.ts`、`src/trace.ts`、`src/redact.ts`、`src/lib.ts`。旧 `integrations/harness-bench` 和用户原有 `harness-bench.exe` 未改动。

## 平台协议

- **模型**：唯一模型请求为 `POST ${baseurl}/chat/completions`，`Authorization: Bearer <key>`、`Content-Type: application/json`、body `stream:false`。用 undici `request()` 按完整 JSON 响应解析，没有 SSE 分支。默认 `model` 为 `deepseek-chat`，仅允许可选环境变量 `MY_DSH_MODEL` 覆盖。
- **成功输出**：stdout 只有一组 `<hb_result>` / `</hb_result>`，内部一个 UTF-8 JSON 对象：`answer` 非空字符串、`outputs` 数组、`trace` 绝对 `.jsonl` 路径。成功退出码为 0。没有其他 stdout 日志。
- **超时与请求完整性**：Agent 不设置任务级限时器或硬 deadline，不在任务进行中清空 `tools`、不中止在途模型请求；模型网关请求不设置客户端超时或中止，等待完整响应以确保平台网关正确结算 Token 用量。外部 `web_fetch`、搜索、配方和缓存请求受 `FETCH_REQUEST_TIMEOUT_MS`（6s）/`SEARCH_REQUEST_TIMEOUT_MS`（6s）约束；Tavily 请求受 `TAVILY_REQUEST_TIMEOUT_MS`（8s）约束；并行回退候选在工具剩余预算内取最快有效结果，慢源不会把单次工具调用拖到几十秒。工具预算耗尽（如 `js_exec` 16 次、`web_search` 5 次、`web_fetch` 10 次、`tavily_search` 6 次、`tavily_extract` 6 次、总计 32 次）时从下一轮 `tools` 中移除该工具并注入 `[Tool budget]` 上下文，其余工具继续可用。外部 5xx/502/连接抖动最多退避重试 1 次（超时不重试）；403/412/429、验证码、登录墙、TLS 失败、空内容才计入 host 熔断，404/超时/5xx 不熔断整个 host。模型网关 HTTP 408/429/5xx 会按 `MODEL_GATEWAY_RETRY_DELAYS_MS` 退避重试；重试后仍不可用时生成非空兜底答案并正常 exit 0。模型返回空答案时下一轮禁用工具并注入严格最终答案提示（最多重试 1 次，有工具进展后清零），仍为空时生成兜底答案；`fallback_conclusion` 和 `gateway_unavailable_fallback` 提交前等待最多 `FALLBACK_SETTLEMENT_WAIT_MS` 让平台结算，并在 trace 中记录 `settlement_wait_ms`。参数、凭据、非可重试 HTTP/传输错误只写一行脱敏的 `my-dsh: ...` 到 stderr，非零退出，stdout 为空，绝不输出伪 `hb_result`。
- **outputs**：只有模型调用 `write_file` 才会记录产物（无文件时 `[]`）。模型文件工具的工作目录是每题隔离的 `.my-dsh/runs/<run>/workspace`，因此写文件不会污染 Runner 启动目录或 DSH 仓库；`outputs[].path` 按协议上报该文件的**绝对路径**，重复写同路径取最终文件。`content` 是“由 write_file 生成的…共 N 字符、M 字节”的非空简介，不复制文件正文/Base64。
- **trace**：位于启动 cwd 的 `.my-dsh/runs/<timestamp>-<pid>-<uuid>/trace.jsonl`（绝对路径）。每产生一条事件就同步追加一行完整 JSON；字段有 `seq`（从 0 递增）、`turn`、`time`、`role`、消息内容或 tool 的 `name`/`arguments`/`result`/`end_time`。`turn` 记录真实模型 assistant 轮次（首轮 user 与首轮 assistant 为 1，逐轮递增，不再写死 1）。tool 记录字段严格限制为平台允许的 `seq`、`turn`、`time`、`role`、`name`、`arguments`、`result`、`end_time`（失败分类保留在 `result` 的 JSON 错误对象中，不再输出额外顶层字段，避免平台 400 拒收）；`arguments` 保留完整 query 等参数。tool 的 `time` 是调用开始时刻、`end_time` 是完成时刻，写入器保证 `end_time >= time`。trace 还包含：开头的 `Deadline configured (advisory only; requests are never aborted): {...}`（`hard_deadline_at`、`task_limit_ms`、`safety_margin_ms`、`effective_budget_ms`、`time_reminder_thresholds_ms`、`reminders_enabled`、`source`）；注入给模型的时间上下文记录 `Time context injected to model: ...` 和最后一轮上下文记录；以及提交前的 `Finalization summary: {...}`（`answer_source`、`final_notice_injected`、`time_reminders_injected`、`unfinished_reason`、`rounds_used`、`max_rounds`、`model_responses`、`last_model_request_bytes`、`model_usage_prompt_tokens`/`model_usage_completion_tokens`/`model_usage_total_tokens`、各类预算已用/上限、`elapsed_ms`、`remaining_ms`、`deadline_at`、`task_limit_ms`、`safety_margin_ms`、`effective_budget_ms`、`deadline_source`、可选 `fatal_error`）。无空行、无内嵌数组；每条字符串先脱敏、再裁剪长度。即使模型失败，已有 user 记录与收尾摘要仍保留在 trace 中。
- **凭据**：key 只用于内存中的 Authorization 头。模型响应、工具结果、trace、stdout、stderr、文件简介在写出前都经 `Redactor`；key 及其 URL 编码形式替换为 `[REDACTED]`。trace 还把附件签名 URL 替换为附件标签，不记录 Base64 图像。
- **附件**：初始提示词里的 Markdown `附件 N` 图片经代理下载为 `image_url` data URL 内联；文本/JSON 等附件保存到本题 runDir/attachments 并把限长预览和本机路径加入同一 user 消息。附件失败只加简短说明，不把签名 URL 写进 trace。

## 单一预算配置源

所有预算与上限集中在 `src/config.ts`，不再在系统提示、工具描述、README 或代码中重复硬编码数字。系统提示中的预算句由 `budgetSummary()` 从同一组常量生成；工具描述不写次数/超时数字。

| 常量 | 默认值 | 含义 |
| --- | --- | --- |
| `COMPACT_AT_ROUND` | 5 | 模型轮次不设上限（由模型自行结束）；仅用于一次性历史压缩的固定轮次边界 |
| `MAX_TOTAL_TOOL_CALLS` | 32 | 整题工具调用上限 |
| `MAX_SEARCH_CALLS` | 5 | `web_search` 次数（重复 query 拒绝不消耗预算） |
| `MAX_FETCH_CALLS` | 10 | `web_fetch` 次数 |
| `MAX_JS_EXEC_CALLS` | 16 | `js_exec` 次数 |
| `MAX_LOAD_SKILL_CALLS` | 8 | `load_skill` 次数 |
| `MAX_TAVILY_SEARCH_CALLS` | 6 | `tavily_search` 次数（重复/近似重复 query 拒绝不消耗预算） |
| `MAX_TAVILY_EXTRACT_CALLS` | 6 | `tavily_extract` 次数 |
| `SEARCH_TARGET_RESULTS` | 6 | 多引擎聚合搜索达到该去重结果数后停止合并 |
| `HOST_FAILURE_THRESHOLD` | 2 | 同一 host 连续被拦截失败熔断阈值 |
| `QUERY_SIMILARITY_THRESHOLD` | 0.5 | 搜索 query 词项 Jaccard 相似度去重阈值 |
| `KEEP_FULL_TOOL_RESULTS` | 4 | 边界压缩时保留完整的最近 tool 结果数 |
| `COMPACT_AFTER_TOOL_RESULTS` | 8 | 一次性历史压缩的另一个固定边界（tool 结果数达到 8） |
| `JS_EXEC_TIMEOUT_MS` / `JS_EXEC_MAX_CODE_CHARS` / `JS_EXEC_MAX_OUTPUT_CHARS` | 2500 / 16384 / 12000 | JS 沙箱单次限制 |
| `MAX_MODEL_REQUEST_BYTES` / `MAX_INLINE_IMAGE_RAW_BYTES` | 11 MiB / 7.5 MB | 模型请求体与初始图片内联预算（响应读取不截断） |
| `MAX_SEARCH_RESULTS` / `MAX_FETCH_CHARS` / `MAX_READ_CHARS` / `MAX_TOOL_RESULT_CHARS` / `MAX_ANSWER_BYTES` | 10 / 8000 / 20000 / 8000 / 1 MiB | 结果与答案限长 |
| `PLATFORM_TASK_TIME_LIMIT_MS` / `DEFAULT_TASK_DEADLINE_MS` | 180000 | 平台单题限时与默认任务总预算（180 秒，仅用于计算提示模型的剩余时间） |
| `DEFAULT_SAFETY_MARGIN_MS` | 5000 | 提醒基准的提前量；提示基准时间 = 任务限时 − 安全裕量（最多扣限时的 20%） |
| `TIME_REMINDER_THRESHOLDS_MS` | [10000, 30000, 60000, 90000] | 剩余时间跨过 90s/60s/30s/10s 时向模型注入时间上下文（不中止任何请求） |
| `MAX_FINAL_RETRIES` | 1 | 模型连续返回空答案时的上下文重试次数；有工具调用/有效进展后清零 |
| `MAX_TOOL_USE_RETRIES` | 2 | 未获得有效证据就给出最终答案时的拒绝重试次数；超限后不再作为 `model_final`，research 任务标记 `unverified_no_search` |
| `MODEL_GATEWAY_RETRY_DELAYS_MS` | [300, 800, 1800] | 模型网关 HTTP 408/429/5xx 的退避重试间隔；重试后仍不可用则生成兜底答案并 exit 0 |
| `FETCH_REQUEST_TIMEOUT_MS` | 6000 | 单次外部网页/缓存/配方请求超时；模型网关请求不设客户端超时 |
| `SEARCH_REQUEST_TIMEOUT_MS` | 6000 | 单次搜索引擎请求超时，受工具时间预算裁剪 |
| `TAVILY_DEFAULT_BASE_URL` / `TAVILY_REQUEST_TIMEOUT_MS` | `https://api.tavily.com` / 8000 | 可选 Tavily 通路默认端点与单次请求超时（可用 `MY_DSH_TAVILY_BASE_URL` / `MY_DSH_TAVILY_TIMEOUT_MS` 覆盖） |
| `TAVILY_MAX_RESULTS` / `TAVILY_DEFAULT_RESULTS` / `TAVILY_MAX_EXTRACT_URLS` | 10 / 6 / 5 | Tavily 搜索返回上限、默认条数与单次抽取 URL 上限 |
| `FETCH_MAX_RETRIES` / `FETCH_RETRY_BACKOFF_MS` | 1 / [300] | 外部 5xx/502/连接抖动最多退避重试 1 次，超时不重试 |
| `FALLBACK_SETTLEMENT_WAIT_MS` | 2500 | fallback_conclusion / gateway_unavailable_fallback 提交前等待平台结算 Token 的上限（受硬截止约束） |

其它环境变量：`MY_DSH_MODEL`（模型名）、`MY_DSH_RECIPES`（内联 JSON 配方数组）、`MY_DSH_RECIPES_FILE`（配方 JSON 文件路径）、`TAVILY_API_KEY`（或 `MY_DSH_TAVILY_API_KEY`，设置后启用 Tavily 检索通路；也可直接填写 `src/config.ts` 的 `TAVILY_API_KEY` 常量后重新构建）、`MY_DSH_TAVILY_BASE_URL`（可选，默认 `https://api.tavily.com`）、`MY_DSH_TAVILY_TIMEOUT_MS`（可选，默认 8000，限制在 500–60000ms）。若设置了 `TAVILY_API_KEY` 环境变量但值为空，则显式禁用 Tavily（不回退到代码常量）。截止时间按优先级读取：`MY_DSH_DEADLINE_AT`（绝对 Unix ms）→ `MY_DSH_REMAINING_MS` / `HARNESS_BENCH_REMAINING_MS`（平台剩余时间）→ `MY_DSH_TIME_LIMIT_MS` / `HARNESS_BENCH_TIME_LIMIT_MS` / `MY_DSH_DEADLINE_MS`（任务限时）→ 未提供时按 180s 平台默认限时（`platform_default_180s`）并启用时间提醒；`MY_DSH_SAFETY_MARGIN_MS` 可覆盖提前量但最多为限时的 20%。这些值只影响注入给模型的时间上下文，不触发任何任务级超时或中止。配方配置非法会在任务开始时以 `INVALID_RECIPES` 明确失败。

## 工具、分组与渐进披露

工具不再 10 个全量常驻，而是按 `ToolGroup` 分组暴露：

| 分组 | 工具 |
| --- | --- |
| `meta`（始终） | `load_skill` |
| `plan`（始终） | `todo_write` |
| `files` | `read`、`read_image`、`glob`、`grep`、`write_file` |
| `web` | `web_search`、`web_fetch` |
| `code` | `js_exec`、`decode`、`decrypt` |

- **初始分组**：`src/skills.ts` 的 `selectInitialGroups(prompt, hasAttachments)` 根据提示词关键词与附件选择；无任何匹配时只额外启用 `files`（不会默认加载 `web`/`code`）。
- **Skill 自动注入**：匹配到的 skill 以 `[Loaded skill: <id>]` 文本追加在原 user 提示词**之后**的独立 user 消息里（不修改原提示词，静态前缀保持稳定）。可用 skill：`research`（检索策略、作者/姓名/分页规则、失败换源）、`ciphers`（编码/密码/沙箱示例）、`source-recipes`（外部配方用法）、`files`（工作区与路径边界）。
- **按需加载**：`load_skill({name})` 返回 skill 正文，并把它的工具组加入后续轮次的工具列表（只增不减，列表顺序稳定）。`load_skill` 描述里带简短 skill 目录。
- 模型调用未暴露的工具会收到 `UNKNOWN_TOOL` 并提示先 `load_skill`；工具执行仍在本进程内，不启动 shell 或外部子进程。

| 工具 | 有界行为 |
| --- | --- |
| `load_skill` | `{name}`；返回 skill 正文、启用组；未知 skill 返回 `UNKNOWN_SKILL` 与可用列表 |
| `js_exec` | 进程内 `node:vm` 纯计算沙箱：`{code, timeout_ms?}`；新上下文无宿主对象、禁用字符串代码生成与 wasm、拒绝 `import` 关键字；提供 `atob/btoa`、`utf8Encode/utf8Decode`、`hexEncode/hexDecode`、`base32Encode/base32Decode`、`base58Encode/base58Decode`、`morseEncode/morseDecode`、`inflateRaw/unzlib/gunzip`（纯 JS 实现）；输出与日志限长，超时返回 `JS_EXEC_TIMEOUT`；无文件/网络/进程/环境变量访问 |
| `decode` | 兼容入口，纯本地：base64、hex、URL decode/encode、ROT13、Caesar（可选 shift）；每次响应附带古典密码特征清单 `cipher_checklist` 与 `next_step`，提示模型用 `js_exec` 现场暴力枚举/自检；输入 ≤ 16,384 字符，输出 ≤ 32,768 字符；非法输入返回错误码并附带清单 |
| `decrypt` | 兼容入口，纯本地 repeating-key XOR，支持 utf8/hex/base64 输入；key ≤ 256 字节；可打印 UTF-8 返回文本，否则返回十六进制；响应同样附带 `cipher_checklist` 与 `next_step` |
| `read` | 只读 UTF-8 文本，按行号返回；`offset`/`limit` 可控，最多 500 行/20,000 字符；只能访问本题隔离 workspace 或附件目录；拒绝保留目录、符号链接、二进制、>2 MiB 文件 |
| `read_image` | 只读本地 PNG/JPEG/WebP/GIF（按魔数识别，≤12 MiB），下一轮作为 `image_url` data URL 进入模型上下文；trace 只记元数据 |
| `glob` | 只读本题隔离 workspace 内文件，支持 `*`、`**`、`?`，最多 200 个路径；`path` 参数不能越出 workspace |
| `grep` | 只读文本正则搜索（可选 `i`/`m`、glob 过滤），最多 50 条；单条/整体结果限长，跳过二进制和大文件；`path` 不能越出 workspace |
| `write_file` | 仅在题目要求生成结果文件时使用；`{path,content}`，路径限制在本题隔离 workspace 内，不能写 `.my-dsh` 或越界；登记为绝对 outputs 路径 |
| `todo_write` | 可选短计划，只在内存保存，不产生文件 |
| `web_search` | 通用多引擎聚合搜索：360 HTML → Bing RSS → Baidu HTML → DuckDuckGo HTML，按顺序合并去重直到达到 `SEARCH_TARGET_RESULTS`（6）或 10 条上限；通用标题/摘要词项评分与短语命中（长 query 至少命中 2 个实词或短语），不再含关键词定制阈值；同一 query 只搜 1 次，同义改写每个意图最多 2 次，超过返回 `DUPLICATE_QUERY` 且不消耗搜索预算；连续失败 2 次或连续 2 次无新来源后注入 `[Search context]` 提示并返回 `SEARCH_REPEATED_FAILURE`/`SEARCH_NO_NEW_INFO` 结构化停止提示；最多 10 条，每条保留 `{query,engine,title,url,snippet,date?}`，结果 JSON ≤ 8000 字符；RSS `pubDate` 与标题/摘要日期自动提取 |
| `tavily_search` | 仅在配置 `TAVILY_API_KEY` 时随 `web` 组暴露；调用 Tavily `POST /search`，返回 `provider:"tavily"`、`sources`（title/url/snippet/date）、可选 `answer` 与 `response_time`；支持 `max_results`、`search_depth`、`topic`、`days`、`include_answer`；重复或近似重复 query 拒绝且不消耗预算；6 次软预算用尽后从下一轮移除；单次请求受 `TAVILY_REQUEST_TIMEOUT_MS` 与工具剩余时间双重限制；旧 `web_search` 保持可用 |
| `tavily_extract` | 仅在配置 `TAVILY_API_KEY` 时随 `web` 组暴露；调用 Tavily `POST /extract`，一次最多 5 个 http(s) URL，返回每个 URL 的有界正文与 `failed_results`，明显乱码时附带 `encoding_warning`；6 次软预算用尽后从下一轮移除；单次请求受 `TAVILY_REQUEST_TIMEOUT_MS` 与工具剩余时间双重限制；旧 `web_fetch` 保持可用 |
| `web_fetch` | 可选 `user_agent`/`referer`/`accept`/`recipe`；默认 UA、`Accept-Language`、`Accept-Encoding: gzip, br, deflate`，自动解压 gzip/br/deflate，支持重定向；支持 `text/html`、`text/plain`、`application/json`、`application/xml`、`text/xml`、`application/rss+xml`、`application/atom+xml`、`text/csv`、`application/csv`、`text/markdown`；HTML 返回可读文本 + `title` + `links`（≤20）；JSON 返回 `json`（≤3000 字符时）+ `text`；XML/RSS/Atom 返回 `text` + `items`（≤15）；CSV/纯文本原样限长；整体 ≤ 8000 字符；成功结果保留 `requested_url`/`url`/`status`/`content_type`/`retrieval`；同一 URL 成功抓取后再次请求返回 `DUPLICATE_FETCH` 不触网；偶发 5xx/连接失败退避 300ms 重试 1 次，超时不重试；403/412/429、登录墙、验证码、TLS 失败、空内容会并行尝试外部配方、`www.`→`m.` 移动版、Wayback 缓存快照，取最快有效结果，全部失败才记一次 host 失败并返回明确原因与 `fallback attempts`，不带原始大页面；404/超时/5xx 不触发 host 熔断 |

### 路径安全边界（工具执行层强制）

- `read`/`read_image`：`allowedInputPath` 只允许本题 `workspace` 与 `attachments`；`.my-dsh`、`tool-results`、runDir 其他状态文件、符号链接一律 `PATH_NOT_ALLOWED`。
- `glob`/`grep`：`workspacePath` 只允许 workspace 内路径，拒绝 `.my-dsh`、越界路径、符号链接；`allowReserved` 旁路已移除。
- `write_file`：同样只允许 workspace 内且拒绝 `.my-dsh`。
- 这些校验在工具执行层完成，不依赖系统提示词劝阻。

### 同 host 熔断与搜索去重（工具层）

- `web_fetch`：同一 host 连续被拦截失败（403/412/429、验证码、登录墙、TLS 失败、空内容）计数；成功会清零。达到 `HOST_FAILURE_THRESHOLD`（2）后，后续请求直接返回 `HOST_CIRCUIT_OPEN`，不发起网络请求，并提示换来源或直接作答；404、超时、5xx 不计入熔断，避免误杀正常站点。
- `web_search`：`SearchClient` 记录已尝试 query（`normalizeQuery` 完全相同，或有效词项 Jaccard 相似度 ≥ 0.9）；命中直接返回 `DUPLICATE_QUERY`，不消耗 3 次搜索预算，消息提示更换策略。

### 可配置来源配方（替代站点硬编码）

`src/recipes.ts` 只实现通用模板引擎，不含任何站点分支。配方由外部环境变量提供：

```json
[
  {
    "id": "video-view",
    "hosts": ["videos.example"],
    "urlPattern": "/video/([A-Za-z0-9]+)",
    "api": "https://api.videos.example/view?id={1}&lang={q.lang}",
    "headers": { "referer": "https://videos.example/" },
    "fields": { "标题": "data.title", "作者": "data.owner.name", "简介": "data.desc" }
  }
]
```

- 支持占位符：`{url}`、`{hostname}`、`{pathname}`、`{search}`、`{1}`…（`urlPattern` 捕获组）、`{q.name}`（查询参数）。
- `fields` 使用点号与 `[n]` 路径读取 JSON；未配置 `fields` 时回退为 JSON 文本。
- `web_fetch` 在 `recipe` 参数显式指定、或直接抓取失败且自动匹配到配方时调用配方 API，返回 `retrieval: "recipe:<id>"`、`original_url`、`content_type` 与结构化文本；显式指定不存在的 recipe 返回 `UNKNOWN_RECIPE`。反爬/拦截时并行尝试配方、移动版与缓存快照，取最快有效结果，不串行死等慢源；全部失败才累计一次 host 失败；同一 host 连续 2 次失败后返回 `HOST_CIRCUIT_OPEN`。5xx/连接抖动先立即重试 1 次，避免偶发抖动误杀正常源；同一 URL 已成功抓取后再次抓取直接返回 `DUPLICATE_FETCH`。
- 旧版 Bilibili 412 自动回退已从代码中删除；需要类似行为时用上面的外部配方配置，不再改代码。

## JS 沙箱隔离说明

- 每次 `js_exec` 新建 `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })`，不向上下文注入任何宿主函数/对象；prelude 全部用上下文内纯 JS 定义。
- 用户代码包装在严格模式函数体中执行，返回值经上下文内 `JSON.stringify` 后以字符串跨边界；宿主只解析字符串并按上限裁剪。
- 拒绝 `import` 关键字（含模板字符串表达式中的动态 import），避免无 `--experimental-vm-modules` 时动态 import 回调异常退出进程。
- 无 `process`、`require`、`fetch`、`setTimeout`、`globalThis.process`；`globalThis.constructor.constructor` 与 `({}).constructor.constructor` 的逃逸尝试被字符串代码生成禁用拦截。
- 单次默认超时 2500 ms（`timeout_ms` 可调 50–5000），输出与日志总限长 12,000 字符，超大结果标记 `truncated: true`。
- 沙箱内置纯 JS 实现的 `TextDecoder`/`TextEncoder`（以及 `atob`/`btoa` 与各类编解码/压缩辅助函数），仍不暴露任何宿主对象。

## Skill 渐进披露流程

1. 任务开始时根据提示词关键词选择 skill，匹配到的 skill 正文作为独立 user 消息追加在原始提示词之后；原始 `messages[1]` 仍是原提示词。
2. 初始工具列表只含 `meta`、`plan` 与提示词/附件命中的组（无命中时加 `files`）。
3. 模型可调用 `load_skill` 获取更多指导；被加载 skill 的 `groups` 在下一轮加入工具列表（例如 `ciphers` → `code` 组）。
4. 工具列表顺序固定（meta → plan → files → web → code），组内顺序固定，配合静态系统提示与原始消息顺序最大化 KV 前缀复用。

## KV 前缀缓存与上下文管理

- **不原地改写历史消息**：`pruneOldToolResults(messages, resultFiles, options)` 与 `stripLargestInlineImage(messages)` 都是写时复制，返回新数组/新消息对象，输入数组保持不变；调用方只在固定边界或请求超限时替换为新数组。
- **一次性边界压缩**：Agent 只在第一次满足 `round >= COMPACT_AT_ROUND (5)` 或 tool 结果数 ≥ 8 时调用一次 `pruneOldToolResults`：最近 4 条 tool 结果保持完整，更早的替换为 `{"pruned":true,"summary":"...","full_result_path":"..."}`，完整结果仍在 `tool-results/` 可供 `read` 查阅；此后不再改写历史。压缩标记使用 `prunedIds: Set<string>` 结构化索引，不再用 `content.includes('"pruned":true')` 判断。
- **摘要保留元信息**：`web_search` 摘要保留 `query`、`engine`、`sources` 数量、`truncated` 与 top 标题；`web_fetch` 保留 content_type/url/文本前缀；`read` 保留 path/行号/内容前缀；`js_exec` 保留 value 与 logs 数量；错误保留 code/message。
- **图片省略写时复制**：请求体超过 11 MiB 时按 data URL 长度从最大开始替换为文本占位符，返回新的消息数组并替换历史引用；之后请求复用同一新数组，不再反复改动更早消息。触发情况写入 trace context。
- **`tool_choice` 稳定**：始终为 `auto`，不强制模型调用某个特定函数，也不因草稿或时间压力切换 `required`。
- **工具使用与有效检索门禁**：事实/时效/多跳/研究类问题在最终答案前必须在本轮至少有一次成功的非 meta 检索调用；有效检索只包括 `web_search`/`web_fetch`/`tavily_search`/`tavily_extract` 返回 `ok:true` 且正文或来源非空、且不含 `encoding_warning` 的结果。失败、超时、`DUPLICATE_QUERY`、空结果、乱码结果以及历史上下文里的旧结果都不算；`load_skill`、`todo_write`、`glob`、`grep`、`read` 不算检索。纯密码/数学/代码推理任务走 `js_exec`/`decode`/`decrypt`，不强制 web 检索；ciphers 任务不暴露 `glob`/`read`/`grep` 等文件工具。未满足时拒绝最终答案并注入 `[Tool use required]`，最多重试 `MAX_TOOL_USE_RETRIES` 次；超限或时间/检索预算耗尽后允许输出，但 research 任务标记 `answer_source=unverified_no_search` 并在答案末尾明确标注未验证，其他任务标记 `unverified_no_tool`。trace 的 Finalization summary 记录 `valid_search_calls`、`search_evidence_used`、`tool_use_gate_retries`、`answer_source`。该门禁不涉及限时器，也不会因时间清空工具。
- **收尾与时间提示**：Agent 不设置任务级硬截止定时器，不在任务进行中清空 `tools`，不中止在途模型或工具请求，也不限制模型轮次；模型决定何时停止调用工具。剩余时间跨过 90s/60s/30s/10s 时，以 user 上下文消息注入剩余时间提示（90s/60s 起提示开始收敛、最多再做 1–2 次必要调用），并在 ≤10s 时追加最终作答上下文提醒，由模型自行决定直接作答还是继续短工具调用。模型返回空答案时，下一轮禁用工具并注入严格最终答案提示（在 `MAX_FINAL_RETRIES` 内，有工具进展后清零），仍无答案时用已有证据生成非空兜底答案并正常 exit 0。请求始终运行到完整结束，平台网关可正常记录完整 Token 用量。只有参数、凭据、非超时传输/HTTP 等真正错误才非零退出。
- 其他输出限长：search ≤10 条且 JSON ≤8000；web_fetch ≤8000；grep ≤8000；read ≤20,000；answer ≤1 MiB UTF-8；trace 单字段约 12,000 字符并限制数组/对象深度。这些只限制送入模型/输出的文本，不截断网络或图片读取。

## 代理与网络

`src/http.ts` 中只有一个 `undici.EnvHttpProxyAgent`，模型 POST、web_search、web_fetch、配方 API、附件下载的所有请求都显式传同一个 `dispatcher`；没有使用全局 fetch、没有绕过代理的直连分支。`EnvHttpProxyAgent` 读取 `HTTP_PROXY`/`http_proxy`、`HTTPS_PROXY`/`https_proxy`、`NO_PROXY`/`no_proxy`，HTTP 通过代理绝对 URL 转发，HTTPS 通过 CONNECT 隧道。`NODE_EXTRA_CA_CERTS` 由 Node 启动时载入，undici TLS 使用其信任库；没有覆盖或清空这些变量。模型网关请求不设置客户端超时或中止，完整读取响应体；外部 web_fetch/搜索/缓存/配方请求按 `FETCH_REQUEST_TIMEOUT_MS`/`SEARCH_REQUEST_TIMEOUT_MS` 设置单次超时，响应大小不截断，非 2xx 响应体完整读取；重定向仅 web_fetch 最多 4 次并仍经同一代理组合 dispatcher。

## 新增工具 schema

### `load_skill`

```json
{
  "type": "function",
  "function": {
    "name": "load_skill",
    "description": "Load optional task guidance by name and enable its tool group. Skills: research | ciphers | source-recipes | files",
    "parameters": {
      "type": "object",
      "properties": { "name": { "type": "string", "description": "Skill id from the description." } },
      "required": ["name"],
      "additionalProperties": false
    }
  }
}
```

### `js_exec`

```json
{
  "type": "function",
  "function": {
    "name": "js_exec",
    "description": "Run pure JavaScript in an isolated in-process sandbox with no file, network, process, or environment access. Return a value with return; console output is captured. Helpers: atob/btoa, utf8Encode/utf8Decode, hexEncode/hexDecode, base32Encode/base32Decode, base58Encode/base58Decode, morseEncode/morseDecode, inflateRaw, unzlib, gunzip. Use for encodings, ciphers, parsing, or numeric tasks not covered by decode/decrypt.",
    "parameters": {
      "type": "object",
      "properties": {
        "code": { "type": "string", "description": "JavaScript function body; use return for the result." },
        "timeout_ms": { "type": "integer", "description": "Optional execution timeout in milliseconds." }
      },
      "required": ["code"],
      "additionalProperties": false
    }
  }
}
```

### `web_fetch` 新增 `recipe` 参数

```json
{ "type": "string", "description": "Optional configured source recipe id." }
```

完整工具定义见 `src/tools.ts` 的 `TOOL_DEFINITIONS` 与 `TOOL_GROUPS`。

## 迁移说明（旧版 → 本次重构）

| 方面 | 旧版 | 当前 |
| --- | --- | --- |
| 工具数量与暴露 | 固定 10 个全量常驻 | 12 个定义，按 `meta/plan/files/web/code` 分组按需暴露；新增 `load_skill`、`js_exec` |
| 古典密码/编码 | `decode`/`decrypt` 固定枚举，无通用执行 | 保留为兼容快捷入口并返回古典密码特征清单；新增进程内 JS 沙箱 `js_exec` 与 Base32/Base58/摩斯/压缩纯 JS 助手；`ciphers` skill 覆盖 Base64/32/58/85/Hex/URL、ROT13/Caesar、Vigenere、Morse、Bacon、Rail Fence/Columnar、Affine/Atbash、单字节/重复密钥 XOR 与嵌套解码，指导现场写 JS 暴力枚举与置信度自检 |
| 系统提示 | ~4.2KB，含 Bilibili/知乎/作者/音译/分页/时间 API 等专用规则 | 精简为通用规则 + `budgetSummary()` 单一预算句；专用规则移入按需 skill |
| 站点特化 | `bilibiliDescriptionFallback`、新浪访客/百度验证码等站点逻辑 | 全部删除；通用登录墙/验证码/空内容识别 + 外部可配置 `MY_DSH_RECIPES`/`MY_DSH_RECIPES_FILE` 配方模板；通用 `recipe` 参数 |
| web_fetch 类型与反爬 | 仅 html/plain/json，无压缩/回退 | 增加 XML/RSS/Atom、CSV、Markdown、gzip/br/deflate 解压、默认 UA/Accept-Language；HTML 返回 `title`/`links`，JSON 返回 `json`，feed 返回 `items`；403/412/429/验证码/登录墙/空内容依次尝试配方 → 移动版 → 缓存快照，全部失败才记一次 host 失败 |
| web_search | 关键词定制停用词/覆盖率阈值，无去重，无 host 熔断 | 通用词项评分 + 短语；结果保留 query/engine/title/url/snippet/date；`DUPLICATE_QUERY` 去重（不耗预算）；同 host 连续 2 次失败 `HOST_CIRCUIT_OPEN` |
| 历史裁剪 | 每轮请求前原地改写较早 tool 消息 | 写时复制；仅在轮次过半或 tool 结果 ≥8 的固定边界压缩一次；`prunedIds` 结构化标记；摘要保留 query/engine/sources 等元信息 |
| 图片省略 | 原地替换历史 data URL | 写时复制返回新消息数组，超限时持久替换为文本占位符 |
| trace | `turn` 恒为 1，无失败分类 | 记录真实 assistant 轮次；tool 记录只含平台允许字段，失败分类在 `result` JSON 内；保留完整 query/失败原因 |
| 预算配置 | 常量、系统提示、工具描述、README 多处重复 | `src/config.ts` 单一来源，系统提示由 `budgetSummary()` 生成，工具描述不再写数字 |
| 路径安全 | 主要靠系统提示，`read` 可读 runDir 内 tool-results，`glob` 允许 `allowReserved` | 工具层强制：`read/read_image` 仅 workspace + attachments；`glob/grep/write_file` 仅 workspace；拒绝 `.my-dsh`、tool-results、符号链接 |
| 收尾与超时 | 客户端超时/强制中止、强制工具门槛与无工具最终请求 | 移除 Agent 内部请求超时/中止定时器；请求完整结束后才提交；剩余时间只作为上下文注入给模型；增加有效检索门禁（失败/超时/重复/空/乱码/旧上下文不算，超限或时间预算耗尽标记 `unverified_no_search`）；时间到不移除 tools；空答/轮次耗尽时兜底并正常 exit 0 |
| 测试 | 15 项 | 38 项（新增沙箱隔离/编解码/压缩、TextDecoder/TextEncoder、古典密码清单与现场暴力枚举、gzip/br 解压与移动回退、网关 503 重试与兜底、外部抓取超时与 502 退避重试、工具时间预算裁剪、重复 URL 抓取拒绝、同义改写上限与重复失败停止提示、空响应严格重试与计数重置、js_exec 预算移除、Tavily 去重/软预算/乱码提示、fallback 结算等待、KV 前缀稳定性、路径安全、渐进披露、配方、结构化抓取等） |

## 可选 Tavily 检索通路

- 设置环境变量 `TAVILY_API_KEY`（或 `MY_DSH_TAVILY_API_KEY`），或直接把 key 填入 `src/config.ts` 的 `TAVILY_API_KEY` 常量后重新构建；启用后 `tavily_search` 与 `tavily_extract` 作为 `web` 组的附加工具暴露；未配置时这两个工具不暴露，`web_search`、`web_fetch` 等原有工具及其接口完全不变。
- Tavily 请求复用同一个代理感知 `HttpClient`，使用 `Authorization: Bearer <key>`；单次超时默认 8 秒，可用 `MY_DSH_TAVILY_TIMEOUT_MS` 调整（500–60000ms），并会按工具剩余时间裁剪。超时、鉴权失败、限流、5xx、空结果分别返回结构化错误码 `TAVILY_TIMEOUT`、`TAVILY_AUTH_FAILED`、`TAVILY_RATE_LIMITED`、`TAVILY_UNAVAILABLE`、`TAVILY_NO_RESULTS`/`TAVILY_EXTRACT_FAILED`。
- `tavily_search` 复用与 `web_search` 相同的 query 归一化去重和近似改写限制（`DUPLICATE_QUERY` 不消耗预算），软预算 `MAX_TAVILY_SEARCH_CALLS`/`MAX_TAVILY_EXTRACT_CALLS` 用尽后仅移除对应工具并注入 `[Tool budget]`，不影响其他工具。
- Tavily 返回内容会裁剪到现有工具结果上限（`MAX_TOOL_RESULT_CHARS`/`MAX_FETCH_CHARS`）；抽取正文检测到大量替换字符/控制字符/私有区字符时附带 `encoding_warning` 提示换来源；API key 不写入 stdout、stderr、trace 或工具结果。
- 本地测试使用模拟 Tavily 服务验证配置、未配置、超时、重复 query 拒绝、软预算移除、乱码提示与旧工具共存。

## 构建与本地验收

```powershell
# 在 D:\agent1\agent 下
& .\integrations\my-dsh\.runtime\node.exe .\integrations\my-dsh\scripts\build.mjs
& .\integrations\my-dsh\.runtime\node.exe --test --test-reporter=spec .\integrations\my-dsh\tests\e2e.test.mjs
```

构建使用 esbuild 将 src + undici 打成单文件 ESM 和 CJS；CJS 经 Node `--experimental-sea-config` 生成 blob，由独立 inject-sea.py 注入便携 Node 副本得到 `my-dsh.exe`，并做 `--help` 冒烟验证。`.dist-build/` 是中间产物；`dist/lib.mjs` 仅给纯函数单测用，不参与 CLI 运行。

本次重构后本地验收：**41/41 通过**，约 30 秒。覆盖：

1. ESM 入口经 `HTTP_PROXY` 到 `gateway.invalid`；`stream:false`；文件任务只暴露 base + files 工具组；系统提示 <2500 字符且不含站点专用规则；skill 注入在原提示词之后；`write_file` 写 workspace 内 answer.txt、绝对路径上报、trace 脱敏与真实 turn。
2. `decode`/`decrypt` 本地执行与结果并附带古典密码清单与 `next_step`；`js_exec` 现场暴力枚举 Caesar/Bacon 候选并通过可读文本自检；`extractDate` 解析中英文/ISO 日期；未到固定边界不裁剪历史。
3. `web_fetch` 请求头、HTML 清理、8000 字符上限、`title`/`links`/`json` 结构化字段、二进制/403/验证码/登录墙/空壳结构化错误且不泄漏原始页面；gzip/brotli 解压与 `www.`→`m.` 移动回退。
4. `web_fetch` XML/RSS/CSV/纯文本支持与 `items` 提取。
5. 外部配方（`MY_DSH_RECIPES`）在 412 页面通过 API 模板返回结构化字段；系统提示与代码无站点硬编码。
6. 初始超大图片附件省略与多轮大图历史写时复制省略；每次请求 <11 MiB。
7. `web_search` 3 次硬预算；`DUPLICATE_QUERY` 不消耗预算；同 host 2 次失败后 `HOST_CIRCUIT_OPEN` 不触网。
8. `read/glob/grep/read_image/todo_write` 正常工作；保留目录/越界路径在工具层被 `PATH_NOT_ALLOWED` 拒绝。
9. 代理不可达失败协议；HTTPS 模型 endpoint 经 CONNECT + 临时 CA。
10. 连续 3 次成功搜索经 HTTPS 代理 302 重定向、10 条截断、8000 字符上限。
11. `js_exec` 编解码/压缩、日志与返回值、隔离（无 process/require/fetch、构造器逃逸被拦截、import 被拒绝、死循环超时）；e2e 校验工具结果与 trace 中的 `JS_EXEC_DISALLOWED`/`JS_EXEC_TIMEOUT` 失败分类，并严格校验每行 trace 字段集合符合平台白名单。
12. 固定边界一次性压缩与 KV 前缀稳定：边界前每次请求前缀逐字节一致；边界后只压缩一次；trace tool turn 为 1..7。
13. 渐进披露：初始不暴露 code/web 工具；`load_skill` 下一轮启用 code 组；`js_exec` 正常返回。
14. 时间压力以 `[Time context]` 上下文注入模型，`tools` 始终保留；有效检索门禁会拒绝无工具/仅 meta 工具/失败、超时、重复、空结果、乱码结果/仅旧上下文结果的最终答案，有效检索后可正常作答；超重试或时间预算耗尽标记 `unverified_no_search` 并在答案中注明未验证；自包含 `my-dsh.exe` 同样经过工具调用后再提交最终答案。
15. 纯数学/密码任务不强制 web 检索，但必须调用 `js_exec`/`decode`/`decrypt`，且 ciphers 任务不暴露 `glob`/`read`/`grep` 文件工具。
16. 截止时间解析单测：默认 180 秒限时 + 5 秒提前量、平台剩余时间/绝对截止/环境限时/裕量覆盖与 20% 上限；兜底答案包含未完成原因与已检索部分。
17. 模型响应超过提示时间基准时仍等待完整响应并保留 usage；工具请求超过提示时间基准时仍等待完整结果并交给模型继续作答；trace 的 `Finalization summary` 校验时间上下文注入、预算用量、模型 Token 用量与答案来源。
18. 模型网关瞬时 HTTP 503 按退避重试并最终成功；持续 503 时重试后生成兜底答案并 exit 0（不再 exit 1 导致平台 400 拒收）。
19. `web_fetch` 5xx 退避 300ms 后最多重试 1 次；单次请求超时 6s，超时不重试；重复成功 URL 返回 `DUPLICATE_FETCH` 不触网；`web_search` 同义改写最多 2 次，连续失败/无新信息后注入 `[Search context]` 并返回结构化停止提示；密码题首轮仅暴露 code 组（`js_exec` 优先、不联网）；检索类常见关键词命中 `research` skill。
20. 慢 `web_fetch` 受工具时间预算裁剪并快速返回 `HTTP_TIMEOUT`；空模型响应下一轮禁用工具并注入严格最终答案提示，有工具进展后计数清零；`js_exec` 用满 16 次后从下一轮 `tools` 移除并注入 `[Tool budget]`；fallback 提交前等待结算并记录 `settlement_wait_ms`。
21. `js_exec` 沙箱内置 `TextDecoder`/`TextEncoder`；`tavily_search`/`tavily_extract` 配置、未配置、超时、重复 query 拒绝、软预算移除、乱码 `encoding_warning` 与旧工具共存均通过。
22. 有效检索门禁：无工具直接回答被拒；只调 `load_skill`/`todo_write` 被拒；空结果、失败、`DUPLICATE_QUERY`、`encoding_warning` 不算有效检索；有效检索后可作答；超重试标记 `unverified_no_search`；纯数学/密码题不强制 web 但必须走代码工具。

注意：README 中真实 `https://bench.ainami.tech/model/v1` + `demo-key` 不是有效凭据，本地测试使用真实 HTTP(S) 代理与模拟 OpenAI 兼容网关，不代替官方 Runner 的预检/评分。

## 自测输出示例

```text
<hb_result>
{
  "answer": "答案是 42（echo [REDACTED]）",
  "outputs": [
    {
      "path": "D:\\agent1\\agent\\integrations\\my-dsh\\.runtime\\test-tmp\\esm-happy-C5ElJT\\.my-dsh\\runs\\1798162122169-11360-34f86eea\\workspace\\answer.txt",
      "content": "由 write_file 生成的文本文件 answer.txt，共 2 个字符、2 字节。"
    }
  ],
  "trace": "D:\\agent1\\agent\\integrations\\my-dsh\\.runtime\\test-tmp\\esm-happy-C5ElJT\\.my-dsh\\runs\\1798162122169-11360-34f86eea\\trace.jsonl"
}
</hb_result>
```

同次 trace 的六行（路径/时间每次运行不同）：

```json
{"seq":0,"turn":1,"time":1798198289543,"role":"user","content":"求 19 与 23 的和并写入 answer.txt"}
{"seq":1,"turn":1,"time":1798198289543,"role":"context","content":"Deadline configured (advisory only; requests are never aborted): {\"task_id\":\"1798198289543-1234-abcdef12\",\"hard_deadline_at\":1798198464539,\"task_limit_ms\":180000,\"safety_margin_ms\":5000,\"effective_budget_ms\":175000,\"time_reminder_thresholds_ms\":[10000,30000,60000],\"reminders_enabled\":false,\"source\":\"runner_managed\"}"}
{"seq":2,"turn":1,"time":1798198289567,"role":"assistant","content":""}
{"seq":3,"turn":1,"time":1798198289567,"role":"tool","name":"write_file","arguments":{"path":"answer.txt","content":"42"},"result":"{\"ok\":true,\"path\":\"answer.txt\",\"bytes\":2,\"characters\":2}","end_time":1798198289569}
{"seq":4,"turn":2,"time":1798198289574,"role":"context","content":"Finalization summary: {\"task_id\":\"1798198289543-1234-abcdef12\",\"answer_source\":\"model_final\",\"final_notice_injected\":false,\"time_reminders_injected\":[],\"unfinished_reason\":\"模型正常返回最终答案。\",\"rounds_used\":2,\"max_rounds\":\"unlimited\",\"model_responses\":2,\"last_model_request_bytes\":5365,\"model_usage_prompt_tokens\":200,\"model_usage_completion_tokens\":40,\"model_usage_total_tokens\":240,\"tool_calls_used\":1,\"max_tool_calls\":24,\"search_calls_used\":0,\"max_search_calls\":3,\"fetch_calls_used\":0,\"max_fetch_calls\":8,\"js_exec_calls_used\":0,\"max_js_exec_calls\":6,\"load_skill_calls_used\":0,\"max_load_skill_calls\":8,\"elapsed_ms\":35,\"remaining_ms\":174965,\"deadline_at\":1798198464539,\"task_limit_ms\":180000,\"safety_margin_ms\":5000,\"effective_budget_ms\":175000,\"deadline_source\":\"runner_managed\"}"}
{"seq":5,"turn":2,"time":1798198289574,"role":"assistant","content":"答案是 42（echo [REDACTED]）"}
```
