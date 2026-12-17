# dsh-auto-watch 详细设计与实现

> 版本 0.6.8 · 面向 DSH 0.3.0-rc.2 / rc.3（desktop profile）。本文档描述实际代码行为，便于维护和升级适配。

## 1. 目标与取舍

借鉴 NomiFun 值守功能的极简交互，只做 DSH 会话中稳定可挂、风险可控的部分：

- **要**：像 NomiFun 那样用一个「值守模式」下拉控制全部行为（关闭 / 规则值守 / 规则 + 旁路模型）；规则可逐项开关；请求失败自动恢复（同模型重试 → 备用模型替换）、流静默恢复、安全的选择卡片自动作答、预算上限、可审计、可暂停。
- **不要**：自动批准权限/审批卡、填写凭据/付款/破坏性确认、注入「继续」用户消息。普通自由文本题只有在配置了旁路模型且整卡通过安全筛选时才交它作答。
- **保守**：无法明确归类的错误默认不自动处理（只有用户显式选了「规则 + 旁路模型」并选好旁路模型才请它判断）；敏感、多选、特殊审批卡片整卡交给用户；每个自动动作受限且留痕。

## 2. 挂载点

`index.js` 是单文件 ESM，导出 Cordis 结构：

```js
export const name = 'auto-watch';
export const inject = ['llm'];
export const Config = z.object({ ... });
export function apply(ctx, rawConfig) { ... }
```

`apply` 内：

1. `normalizeConfig(rawConfig)` 得到有界配置。
2. 运行态 `rt`：配置引用、冷却 Map、动作/答题预算、审计环、日志、`commitSwitch`。
3. 读取 profile 状态文件（`auto-watch-state.json`）里的 `pausedSessions`、`pausedAll`、`overrides`，覆盖 bundle 配置。
4. 注册 4 个事件监听 + `/watch` 命令 + 3 条面板 API 路由：
   - `ctx.on('llm/stream', handler, { global: true })`
   - `ctx.on('agent/request-error', handler)`
   - `ctx.on('user-questions/request', handler)`
   - `ctx.get('commands').register(...)` + `ctx.effect`
   - 通过 `ctx.inject(['webServer'], webCtx => …)` 等宿主 Web 服务就绪后，在 `webCtx.webServer.register(...)` 上注册同源路由：三条路由各随 `webCtx.effect` 释放。**不能**只在 `apply()` 里同步调用一次 `optionalService(ctx, 'webServer')`：DSH 0.3.0-rc.3 的 Cordis `ctx.get(name, strict = true)` 只返回已 active 的实现，那时 webServer fiber 可能仍是 pending，会导致 `undefined`、路由完全没注册（见第 8.1 节）。没有 `webServer` 时不影响恢复核心、命令与值守逻辑；webServer 被替换时 `ctx.inject` 回调会重新执行。

## 3. 配置

`normalizeConfig(input)` 产出：

- `mode`：`off`（关闭）/`rule`（规则值守）/`rule_bypass`（规则 + 旁路模型）。`mode` 缺失或非法时按旧字段推导：`enabled === false` → `off`，否则有 `bypassModel` → `rule_bypass`，否则 `rule`。`enabled = mode !== 'off'`。
- `autoAnswer`、`preferRecommended`、`recoverProviderFailures`、`recoverStalledTurns`：四个规则开关，只有显式 `false` 才关闭，默认全开。
- `bypassModel` 与 `bypassSelection`：`normalizeBypassModel` 把 `{provider, model}` 去空白并校验非空/长度；`bypassSelection` 始终保留用户选过的值，供切回 `rule_bypass` 时复用；**生效的 `bypassModel` 只在 `mode === 'rule_bypass'` 时为该值，其余模式为 `null`**。面板状态里的 `bypassModel` 取自 `bypassSelection`，所以切模式不会丢选择。
- `bypassScanScope`：只能是 `last_turn` / `last_messages` / `full_session`，默认 `last_messages`；`bypassRecentMessages` 四舍五入 clamp 1–100，默认 12。
- 数值 clamp：`idleTimeoutMs` 10–1800000（面板范围 30–1800 秒，默认 90000）；`sameModelRetries` 0–5（1）；`loopRetries` 0–3（1）；`retryBackoffMs` 0–60000（500）；`cooldownMs` 0–3600000（60000）；`actionBudgetPerMinute` 0–1000（12）；`maxAutoAnswersPerMinute` 0–1000（3）。
- `backupModels`：数组，最多 3 项；`normalizeBackupModels` 去空白、丢弃 provider/model 缺失或非字符串的项、按 provider+model 去重、保序、截断到 3 项——得到 `fallbackRoutes`（内部字段）。
- `auditFile`：字符串，默认空。

`EDITABLE_KEYS = ['mode', 'enabled', 'autoAnswer', 'preferRecommended', 'recoverProviderFailures', 'recoverStalledTurns', 'idleTimeoutMs', 'bypassModel', 'bypassScanScope', 'bypassRecentMessages', 'backupModels']`。面板的 `POST /config` 只接受这些字段并校验类型/范围；旧客户端发来的 `enabled:boolean` 仍兼容，会映射为 `mode`（`false` → `off`；`true` → 从 `off` 恢复为 `rule`，其它模式保持）。`cfg = normalizeConfig({ ...baseRaw, ...overrides })`。

## 4. 失败分类

`classifyFailure(code, message)` 返回 `'switch' | 'transient' | 'never'`。优先级：

1. **never 码**：`ABORTED`、`CLIENT_UPGRADE_REQUIRED`、`CONTENT_REFUSED`、`CONTEXT_WINDOW_EXCEEDED`、`CONTEXT_OVERFLOW`、`INVALID_REQUEST` 等 → never（不处理）。
2. **switch 码**：`QUOTA`、`ACCOUNT_QUOTA`、`AUTH`、`INVALID_CREDENTIAL`、`MISSING_CREDENTIAL`、`ACCOUNT_SIGN_IN_REQUIRED`、`ACCOUNT_TOKEN_INVALID`、`UNKNOWN_MODEL`、`MODEL_UNSUPPORTED`、`NO_ADAPTER` 等 → switch（不重试原模型，直接换备用）。
3. **transient 码**：`SERVER`、`STREAM_CLOSED`、`TIMEOUT`、`TRANSPORT`、`RATE_LIMIT`、`EMPTY_RESPONSE`、`MALFORMED_RESPONSE`、`INVALID_TOOL_ARGUMENTS`、`WATCHDOG_IDLE`、`PI_AI_ERROR` → transient。
4. 文案兜底：
   - never：内容政策/拒绝/安全过滤、上下文超限、invalid/bad request、无效参数等；
   - switch：quota、billing、insufficient balance、余额不足、额度用尽、欠费、API key/认证错误、模型不存在、no adapter 等；
   - transient：rate limit、超时、连接错误/重置/失败、网络异常/错误、fetch failed、5xx、网关错误、流中断等。
   分类按 code 优先；code 未命中或缺失时才看文案。文案同时命中多类时按 never > switch > transient 的保守顺序。
5. 其它未知错误 → never。

## 5. 流守卫（核心）

`llm/stream` 处理器对每个 `stream(options, next)`：

### 5.1 预筛选

- `options.purpose !== undefined`（辅助流）直接 `next()`。
- `options.sessionId` 不是非空字符串，或当前会话暂停、全局暂停、`mode === 'off'` → 直接 `next()`，不触碰适配器。
- `recoverProviderFailures` 与 `recoverStalledTurns` 都关闭 → 直接 `next()`（整个流守卫让路）；只关一个时，另一类失败仍按规则处理。

### 5.2 候选队列

- 候选 0 = 本次请求的原始 `options.provider/model`（`headRoute`），永远尝试；若 `ctx.llm.adapterStream` 不可用，只走原始 `next()` 一次。
- 候选 1..n = `fallbackRoutes` 中排除原路由、未处于冷却的项，保持顺序。
- 同模型重试只对候选 0 生效：`maxAttempts = 1 + sameModelRetries`；候选 0 首次尝试走 `next()`，后续重试用 `ctx.llm.adapterStream`，每次跳过 `llm/stream` 瀑布以免递归。
- 备用候选每次只尝试一次，一律通过 `adapterStream`；切换到不同模型时移除 `reasoningEffort`（不同模型档位可能不同）。
- 每次尝试都单独建立内部 AbortController，并链接父 `options.signal`；`nextWithTimeout` 对每次 `iterator.next()` 做静默超时竞速，超时会中止该尝试并合成错误 `WATCHDOG_IDLE`。父 signal 中止 → 立即返回 `ABORTED` finish 且不重试。

### 5.3 失败处理循环

每得到一个尝试结果：

1. `aborted` → 直接 yield `ABORTED` finish 并结束。
2. 无失败（完成/成功产出）→ 若是备用候选则标记成功（清其冷却），必要时 `commitOnce()` 持久化模型选择；yield finish 并结束。
3. 有失败且 **已输出过可见内容**（`sawContent=true`，只有空白占位不算）→ 记录 `gave-up-after-output`，不再流级重试或切换，yield 原 finish。（交给第 6 节的整步重试。）
4. **规则开关检查**：`WATCHDOG_IDLE` 且 `recoverStalledTurns` 关闭，或其它任何失败且 `recoverProviderFailures` 关闭 → 记录 `pass-through`（`reason: 'recovery-disabled'`），yield 原 finish，不重试、不切换、也不调用旁路模型。
5. 分类为 `never`/未知：未知且生效的 `bypassModel` 非空（即模式为 `rule_bypass` 并已选模型）时才请旁路判断；否则（含 `rule` 模式）记录 `pass-through`，yield 原 finish。
6. 预算不足（`actionBudgetPerMinute`，按会话 60 秒滑动窗口）→ 记录 `budget-exhausted`，yield 原 finish。
7. 分类 transient、是候选 0 且还有同模型重试次数 → 记录 `retry-same`，按 `retryBackoffMs × 2^attempt` 退避（可被 signal 打断）后继续同候选。
8. 否则，若还有下一个未冷却备用候选 → 记录 `failover`（from/to），给当前备用候选记冷却（仅非原模型），进入下一个候选。
9. 否则 → 记录 `gave-up`，给当前备用候选记冷却，yield 最后的错误 finish。

`isContentChunk(chunk)` 与宿主 `dsh-llm` 的 `isVisibleChunk` 对齐：`text-delta` / `reasoning-delta` 仅当文本含非空白字符（`/\S/`）时为 true；`block-start` 仅当 `blockType` 不是 `text` / `reasoning` / `tool-call` 时为 true；`block-end` 对 `text` / `reasoning` 检查 `block.text` 是否含非空白字符，对 `tool-call` 返回 false，对其它内容块返回 true；`tool-call-delta`、`usage`、`finish` 与未知帧一律不算内容。DSH 的失败流常以一个纯空格占位 text 开头（`block-start text` → `text-delta " "` / `text-chunks [" "]` → `block-end " "`），0.6.7 前这些空白帧会被误算成 `sawContent`，导致 `gave-up-after-output` 跳过重试与备用切换；仅空白/空串帧不算内容，真正的可见正文、思考或其它内容块才算。

因此完整链路为：原模型首次失败 →（transient）同模型退避重试 →（仍失败）备用 1 → 备用 2 → 备用 3 → 放弃原样报错。switch 类（欠费/额度/凭据/模型不可用）原模型不重试，直接备用 1 开始。

### 5.4 备用模型成功后的持久化

某个备用候选成功时 `commitOnce()`（首次产出内容时或成功的 finish 时只执行一次）调用 `rt.commitSwitch(sessionId, head, cand)`：通过 `ctx.get('agents').get(sessionId)` 拿会话 agent，若 `agent.model.current()` 仍是 `head`，调用 `agent.model.select({ provider, model })` 并审计 `model-switch-persisted`；否则不覆盖（用户已手动换过模型）。失败只记 warning，不中断输出。

### 5.5 预算与冷却

- 动作预算：每会话 60 秒滑动窗口（`actionBudget` Map），每次重试/换模型前扣 1；`0` 表示禁止。整步重试共用同一动作预算。
- 答题预算：独立 Map（`maxAutoAnswersPerMinute`），互不占用。
- 冷却：备用候选失败后 `cooldownMs` 内跳过；主模型不受冷却影响；冷却表超过 500 项时清理最旧 100 项。Map 大小同样有裁剪，防长期膨胀。

## 6. 整步重试（宿主原生）

`ctx.on('agent/request-error', async (payload) => { ... })`：

1. 先 `await next()`；若宿主原生策略已返回 `{ kind: 'retry' }`，原样返回，不叠加。
2. 从 `payload.agent`（宿主会合入）解析会话 id 和步骤键 `${agentId}:${turn}:${step}`。
3. 模式为关闭、当前会话暂停或全局暂停 → 返回 `next()` 的结果。`WATCHDOG_IDLE` 受 `recoverStalledTurns` 控制，其它失败受 `recoverProviderFailures` 控制；对应开关关闭直接放行。
4. 未知错误只有在生效的 `bypassModel` 非空时才请旁路判断；判断结果同样映射为 transient/switch，被开关或预算挡住就放行。
5. 仅当分类为 transient 或 switch、未超 `loopRetries` 时扣动作预算并返回 `{ kind: 'retry' }`；否则返回 `next()` 的结果。
4. 用于流已输出内容后失败、或所有备用候选都失败后的整步重试，避免重复拼接内容。

## 7. 选择卡片

`user-questions/request` 处理器：

- 仅当 `autoAnswer === true`、`cfg.enabled`（`mode !== 'off'`）、未全局暂停、本会话未暂停、请求未 aborted、答题预算允许时评估；否则一律 `next()` 交给人。
- `planCard(request, cfg)` 先做整卡安全检查，返回 `{ answers }`、`{ skip: reason }` 或 `{ needsBypass: true, ruleAnswers, ask }`：
  1. `questions` 为空 → `no-questions`；任一项不是对象 → `bad-question`。
  2. 任何题带 `intent`（审批、计划审批等）→ `special-intent`。
  3. 任何题 `multiSelect === true` → `multi-select`。
  4. 题目/标题/说明/选项文案任一命中 `RISK_RE`（删除、重置、安装、付款、发送、推送、合并、登录、凭据、密码、确认等中英文词）→ `risk-keyword`。
  5. 逐题分流（`preferRecommended` 默认开；`useBypass = 生效的 cfg.bypassModel 非空`）：
     - **规则**：`preferRecommended` 开启且有推荐项（`recommended === true`，或 `label` 含 Recommended/推荐）→ 直接选推荐项。
     - **旁路**：未被规则选掉时，若 `useBypass`：有选项的题进 `ask`（带选项标签与说明）；没有可用选项的自由文本题也进 `ask`（`kind: 'text'`）。
     - **规则兜底**：若 `!useBypass` 且有可用选项 → 选第一个可用选项（`preferred` 关闭时也按此处理）；没有可用选项且 `!useBypass` → `skip('no-options')`。
  6. 所有题都被规则答掉（`ask` 为空）→ 返回 `{ answers }`；否则调用旁路模型（见 §12.4）。
- 旁路成功后统一 `consumeAnswer`（独立预算），审计 `answer-card`（`by:'bypass'` 时记录旁路 model；记录答案 label/题数，不记题目全文），返回 `{ answers }`，不调用 `next()`。旁路失败/放弃 → 审计 `skip-card` 后 `next()`。处理器异常 catch 后 `next()`。
- `evaluateCard(request, cfg)`（0.4.x 的纯规则实现）仍保留导出兼容旧调用与测试；实际处理流程使用 `planCard`。

注意：自动答题不需要也不读取 `answerPolicy` / `allowedLabels`（旧版配置已移除，旧配置文件中的这些字段会被忽略）。

## 8. 面板与 API

### 8.1 服务端

在 `ctx.inject(['webServer'], webCtx => …)` 中就绪后，用 `webCtx.webServer.register({ kind: 'exact', path, handler })` 注册 `/api/dsh-auto-watch/state`、`/control`、`/config` 三个同源路由（宿主 0.3.0-rc.2 与 rc.3 的 WebRoute 形态一致；handler 即 Node 风格 `(req, res)`）。未传 auth 时走宿主默认认证——只对已登录的 DSH 页面/客户端可用，不匿名开放；桌面版 `dsh-app://app/` 会由桌面壳把非静态资源请求带私有 cookie 转发至 Host。响应统一为 JSON：`content-type: application/json; charset=utf-8`、`cache-control: no-store`、`x-content-type-options: nosniff`。

- `GET /state?sessionId=...` → `{ ok: true, value: { enabled, pausedAll, sessionPaused, pausedSessions, config: { mode, enabled, autoAnswer, preferRecommended, recoverProviderFailures, recoverStalledTurns, idleTimeoutMs, bypassModel, bypassScanScope, bypassRecentMessages, backupModels }, actionsLastMinute, answersLastMinute, audit } }`。其中 `enabled = mode !== 'off'`；`config.bypassModel` 是用户选过并记住的旁路选择（来自 `cfg.bypassSelection`），即使当前模式是 `rule` 也会返回，供 UI 回显；后两项预算计数面板未展示，仅 API 可见。
- `POST /config`，客户端 body `{ config: patch, sessionId? }`，服务器也接受直接把 patch 当 body → `{ ok: true, value: stateView }`，或 400 `{ ok: false, error }`。仅接受并校验：`mode`（`off|rule|rule_bypass`）；兼容旧字段 `enabled`(boolean，映射到 mode)；四个规则开关 `autoAnswer`、`preferRecommended`、`recoverProviderFailures`、`recoverStalledTurns`(boolean)；`idleTimeoutMs`(数字 30000–1800000)；`bypassModel`(`null` 或 `{provider,model}` 非空字符串)；`bypassScanScope`(`last_turn|last_messages|full_session`)；`bypassRecentMessages`(整数 1–100)；`backupModels`(数组 ≤3 项，每项 `{provider,model}` 非空字符串；trim、去重、保序)。非法返回 400 + 错误说明；成功后写 overrides、重算 cfg（由 mode 派生生效的 bypassModel）、`rt.cfg = cfg`、审计 `config-updated`、`persistState()`。
- `POST /control`，body `{ action, sessionId }`：`pause-session` / `resume-session`（需 sessionId）、`pause-all` / `resume-all` → 改状态、审计、持久化、返回最新 `stateView`。
- 其它路径 404；非 GET/POST 405；请求体上限 64 KiB；JSON 解析失败 400。
- 所有错误处理在 route handler 内，不抛出到宿主。

### 8.2 持久化

状态文件位置：`$DSH_PROFILE_DIR/auto-watch-state.json`，否则 `$DSH_HOME/profiles/${DSH_PROFILE || 'desktop'}/auto-watch-state.json`，否则 `~/.dsh/profiles/desktop/auto-watch-state.json`。内容 `{ version: 1, savedAt, pausedAll, pausedSessions: [], overrides: {...} }`；写入用同目录临时文件 + `renameSync` 原子替换；读取失败（除 ENOENT）只 warning。bundle 配置作底、overrides 覆盖；面板保存的面板项重启后仍生效。旧版只保存 `enabled`/`bypassModel` 的状态文件会被 `normalizeConfig` 兼容推导成三档模式之一，不需要手动迁移。

### 8.3 浏览器端（client.js）

`window.__ModuleLoader__.load({ id: 'dsh-auto-watch', factory })` 声明模块名 `dsh-auto-watch`、`inject: ['slots']`，`apply(ctx)` 内 `ctx.inject(['slots', 'modelDirectories'], ...)`：

- 往 `conversation.session.header.utilities` slot 注册 `AutoWatchAction`，注入 `sessionId` 与 `modelDirectories` 服务。
- 按钮：盾牌 SVG + 完整中文名「自动值守」，**不带状态点**。只有盾牌图标颜色随状态变化：`mode === 'off'` 或未连上 → 白色；`pausedAll || sessionPaused` → 黄色；否则绿色（CSS drop-shadow 保证深色顶栏下也可见）。颜色由 `data.mode`、`data.pausedAll`、`data.sessionPaused` 计算。
- 弹出层（fixed portal + `dsh-aw-pop` class；外观对齐 NomiFun 的简洁卡片风格，宽 `min(344px, calc(100vw - 24px))`）：标题行「自动值守」+ 右上角「**悬浮简介**」开关 + 关闭按钮；「值守模式」下拉三选一；按模式条件显示卡片（见下）；「暂停此会话/恢复此会话」按钮；「最近记录」折叠列表（默认收起）。**默认界面不显示任何常驻简介或选项说明文字**，只列选项；旧版头部简介、模式说明和卡片底部说明已移除。不再有旧版三指标卡片、启用开关、优先推荐开关等散乱控件。
- **悬浮简介文字开关（0.6.5 起）**：标题栏的「悬浮简介」五个字本身就是开关按钮 `button.dsw-aw-help-toggle`，**后面不再挂独立胶囊开关**。关闭时灰色文字，开启时绿色 `#3fb950` 且加粗；点击或键盘 Space/Enter 切换；`aria-pressed` 表达状态。默认关闭且仅保存在组件本地 state，不写入配置、不持久化，每次重新打开面板归为关闭。它自己的 hover/focus 处理器始终挂载（`helpProps(HELP.help, true)` → `showTipFor(text, el, force=true)` 绕过 `helpOn` 检查），所以**即使开关未打开，悬停或键盘聚焦这几个字也能看到它自己的功能简介**；其它选项只有在 `helpOn` 打开后才通过 `helpProps(text)` 挂 `onMouseEnter/onFocus`，才会显示简介。关闭时 `toggleHelp` 调 `setTip(null)`，并且其它选项此时没有 hover 处理器。简介在控件下方显示（`position: fixed`、`z-index: 1200`、`pointer-events: none`、宽度按视口夹紧）；悬停标记 `tipNode = tip`（不再要求 `helpOn && tip`）。鼠标离开、关闭开关、滚动、点外部或 Esc 会收起。
- **模式与规则卡片**：`值守模式` 为 `关闭 / 规则值守 / 规则 + 旁路模型` 三选一。非关闭模式显示「规则值守」卡片：四个可独立开关的 `Switch`（恢复供应商/网络故障、恢复模型静默超时、自动选择安全选项、优先推荐项，默认全开），**0.6.4 起使用 `compact: true` 的紧凑黑白灰滑动开关**（`dsw-aw-switch-compact`，38×22，仅圆点无文字；关闭：灰轨灰点，开启：主题主色亮轨 + 主题底色深点；主题自适应，深色下呈黑/白/灰，不显示绿色文字胶囊）。0.6.5 起「悬浮简介」改为纯文字按钮，不再有胶囊/滑动 Switch。四个规则开关彼此独立，不再禁用「优先推荐项」或阈值输入（0.6.2 实机确认去掉旧依赖）。静默阈值用 `NumberSetting`（30–1800 秒，步进 5，失焦或回车提交，Escape/非法回退；在非关闭模式始终可编辑）。每个控件变化立即 `POST /config`，仅 `saving` 时禁用。
- **备用模型**（非关闭模式显示，排在规则卡片之后）：三行下拉「备用 1/2/3」，首项「不设置」，只显示 DSH 模型目录里存在的 `<provider>/<model>`；选第 2/3 个前必须先设置前一个；已在其它备用槽选过的模型在下拉里被禁用并标注「已选为备用 N」，避免重复占位；清空靠前槽位时后端按顺序压缩，后面的模型前移。已保存但目录里没有的路由追加「（当前不可用）」选项保持可见。选择后只把非空项写入 `POST /config { patch: { backupModels } }`。主模型失败（欠费、额度用尽、认证/模型不可用，或连接错误同模型重试仍失败）时按 1→2→3 顺序直接切换；一旦某个备用模型开始产出内容，就把会话模型切到它并持久化。模型目录来自 `modelDirectories.directoryFor(sessionId)`：`.store.getSnapshot().groups` + `.store.subscribe(sync)`，`.load().catch(...)` 触发加载；与对话框右下角模型选择器同一份数据。
- **旁路模型只在「规则 + 旁路模型」模式下出现，且位于备用模型卡片下方**（0.6.2 调整）：包含服务商下拉 + 模型下拉（两级联动，选项来自 DSH 模型目录；先选服务商自动存其首个模型，换服务商/换模型各自持久化；未选时橙色提示「请先选择旁路模型」；目录没有可用聊天模型时提示且禁用，不显示手填输入框）；「旁路阅读范围」下拉（仅最后一轮 / 最近消息 / 完整会话）；范围为「最近消息」时显示「最近消息数」`NumberSetting`（1–100 条，默认 12），其余范围隐藏该行。切回「规则值守」时旁路设置隐藏但记住已选模型，不丢配置。
- 控件状态：`saveConfig(patch)` 返回是否成功，失败用错误条展示「保存失败：…」；暂停/恢复失败展示「操作失败：…」；所有控件在 `saving` 时禁用，保存前保留本地草稿。
- 轮询：面板打开时每 2.5 秒 `GET /state`，关闭时每 30 秒刷新顶栏状态；打开面板或窗口重新聚焦时立即刷新；请求失败状态变「未连接」并保留上次数据；当草稿输入/下拉打开或正在提交时，轮询不覆盖本地正在编辑的值。Esc/点击外部关闭；按窗口边界定位弹出层。顶栏状态语义：绿色 = 值守中（非 off 且未暂停），黄色 = 已暂停（会话或全局），白色 = 已关闭（mode=off）或未连接。
- 弹层顺序（自上而下）：标题（含「悬浮简介」开关）→ 值守模式 →（非关闭）规则值守卡片 →（非关闭）备用模型 1/2/3 卡片 →（仅 rule_bypass）旁路模型卡片 → 暂停/恢复按钮 → 最近记录。**0.6.2 实机确认旁路模型卡确实在备用模型下方**。

## 9. 命令与审计

- `/watch` 命令 handler 入参 `{ rawInput, agent }`，返回 `{ kind: 'success'|'error', text }`。子命令：`status`（默认）、`log [n]`、`pause`、`resume`、`pause-all`、`resume-all`、`help`；暂停/恢复全部以及会话操作都写持久化状态。
- 审计环 `ring` 最多 200 条：`{ at, action, ...fields }`；`logger.info` 输出 `[auto-watch] ...`。`auditFile` 非空时追加 JSONL（`appendFile` 异步，失败只 warning 一次）。
- `stateView` 中 audit 为最近 12 条（按会话过滤：不相关会话的条目被排除）。

## 10. 测试覆盖

`test/index.test.js` + `test/api.test.js`，Node 内置 `node:test` + `node:assert/strict`，自建 `FakeCtx` 收集事件处理器，用异步生成器模拟 chunk/延迟/抛错及可选内容。**当前 45 个用例全部通过**（0.6.8，`node --test`）。覆盖：

- 配置归一化、`normalizeBackupModels`（trim/去重/截断 3 项）、失败分类（code + 文案兜底 + unknown → never）、`isContentChunk`。
- 首试成功透传、同模型重试成功（保留 reasoningEffort）、认证失败直接切备用并 `agent.model.select` 持久化、已输出可见内容后不重试、never 透传；0.6.7 新增：只收到空白占位后 `PI_AI_ERROR` overloaded 仍同模型重试并切到备份、空白后静默仍触发看门狗重试。
- 看门狗超时 → 重试；所有候选耗尽；预算耗尽；冷却跳过；父 signal abort 不误重试。
- 卡片：推荐标记优先、无推荐取第一项、敏感/特殊 intent/多选/无选项跳过、整卡 all-or-nothing、关闭开关与关闭总开关透传、独立答题预算。
- `agent/request-error` 整步重试与原生 retry 尊重；`/watch pause`/`resume`；辅助流不拦截。
- 0.6.0 新增：三档 mode 归一化与旧配置兼容、`enabled` ↔ `mode` 映射、规则开关 `recoverProviderFailures` / `recoverStalledTurns` / `preferRecommended` 独立生效（关闭后零重试/零切换/零旁路调用）、旁路模型只在 `rule_bypass` 生效且切模式不丢选择、`bypassScanScope` 三种范围与 `bypassRecentMessages` 边界、旁路上下文构建按轮次/消息数截取、面板 API 对新配置字段的校验/拒绝/持久化。
- 面板 API：state 默认值、非法 config 校验（类型/数量/长度/JSON）、有效 patch 的 trim/去重/合并、持久化文件内容、跨实例重载保留、会话暂停隔离、全局暂停与状态恢复、禁用/关闭模式时流放行。

未包含：真实上游/真实 DSH 进程的故障注入测试、审计文件 IO 的独立断言、长时间 soak 测试。

## 11. 升级适配检查清单

1. 确认 DSH 版本，对照 `llm/stream`、`agent/request-error`、`user-questions/request` 事件参数结构（`options.sessionId`、`agent.model.select`、`ctx.llm.adapterStream`、`ctx.webServer.register` API）。
2. 在真实会话发 `/watch status`，确认命令被识别；点右上角盾牌确认 API 能取到状态。
3. 若模型选择器数据源变了（`modelDirectories.directoryFor(sessionId).store.getSnapshot()`），面板下拉可能为空；更新 client 的读取逻辑即可。
4. 若宿主新增失败 code，登记到 `TRANSIENT_CODES` / `SWITCH_FIRST_CODES` / 分类正则；新 code 默认 `never`（安全但不自动）。
5. 若提问事件结构变化，优先保证 `evaluateCard` 对未知结构返回 skip 而不是误答。

## 12. 旁路模型（0.5.0 引入，0.6.0 改为仅随模式启用）

旁路模型（`bypassModel`）是一个可选的决策辅助模型，只在规则拿不准时单独调用，不替换会话模型，也不写入聊天记录。

### 12.1 配置与 API

- `bypassModel` 默认为 `null`；值为 `{ provider, model }`，两个字段都 trim 且非空（provider ≤200、model ≤300），否则 `normalizeConfig` 归为 `null`；面板 `POST /config` 收到非法结构返回 400。
- **0.6.0 起只有 `mode === 'rule_bypass'` 才生效**：`normalizeConfig` 保留 `bypassSelection` 供面板回显和切模式，但生效的 `bypassModel` 在 `rule`/`off` 下为 `null`，因此这些模式下既不会调用旁路模型，也不会因为曾选过旁路模型而改变卡片/错误处理行为。切回 `rule_bypass` 即恢复原选择（可用 `/watch status` 查看；切模式本身不会清空 `bypassSelection`）。
- 可通过 `/watch` 状态查看；面板「旁路模型」包含「服务商」「模型」两级下拉，选项与其他模型下拉使用同一份 `modelDirectories` 数据，不使用手填 provider/model。下方可设 `bypassScanScope`（仅最后一轮 / 最近消息 / 完整会话）与 `bypassRecentMessages`（1–100，默认 12，仅「最近消息」时生效）。

### 12.2 调用方式

- `invokeBypass` 直接调用 `ctx.llm.adapterStream({ provider, model, system, messages: [{ role: 'user', content: [{ type: 'text', text }] }], maxTokens: 2048, signal })`。不带 `sessionId` 也没有 `purpose`，因此不会进入 `llm/stream` 守卫，不会递归。
- 自带 30 秒 AbortController 超时；只收集 `text-delta`/`text` 文本块；`finish.kind === 'error'` / `'aborted'`、空输出、JSON 解析失败都算失败。
- 上下文 `buildDialogContext(agent, ..., maxMessages, scope)` 读 `agent.session.snapshotEvents()`：取 `user/message`（跳过 `data.source.kind === 'runtime-context'`）与 `assistant/message`（`data.message`）；没有事件时回退 `deriveMessages()`。只保留文本，跳过非文本块；先 `redactSecrets` 脱敏（私钥块、`Bearer xxx`、`Authorization: ...`、`api_key=xxx`、`password: xxx`、`密码：xxx` 等）。**阅读范围**（`bypassScanScope`）：`last_turn` = 从最近一条用户消息开始的这一轮；`last_messages` = 尾部最近 `bypassRecentMessages` 条消息（默认 12，可设 1–100）；`full_session` = 完整会话（仍受字符上限约束）。随后取尾部，总字符预算约 8000（卡片/请求错误的局部场景调用方会再传更小预算）。
- 提示词 `BYPASS_SYSTEM_PROMPT` 声明输入是 JSON 数据、必须只输出一个 JSON；输出必须是严格对象，解析时允许包裹在 ```json 代码块里。

### 12.3 未知错误决策

- `classifyFailure` 返回 `'never'` 且配置了旁路模型时（`llm/stream` 与 `agent/request-error` 两条路径）：先扣一次动作预算（`consumeAction` / `consumeBudget`），调用 `invokeBypass` 让其在 `retry_same` / `switch_model` / `give_up` 中选一个。
- `retry_same` → 按瞬态处理（流层：verdict='transient'；request-error：返回 `{kind:'retry'}`）；`switch_model` → 按可切换处理（走备用模型队列）；`give_up`、调用失败、输出非法 → 原样放行（审计 `bypass-give-up` / `bypass-failed`）。
- 没有备用模型时 `switch_model` 实际没有候选，等同放弃。没有配置旁路模型时未知错误仍然不重试。

### 12.4 选择卡片

- 安全前置条件不变（非特殊 intent、非多选、整卡无敏感词、题目非空）；不满足直接 `skip-card`，不会调用旁路模型。
- `planCard(request, cfg)`：`preferRecommended` 开启时，有推荐选项的题走规则直接入选 `ruleAnswers`；其余题（含选项的选择题、无选项的自由文本题）放进 `ask` 交给旁路模型；`preferRecommended` 关闭时所有题都进 `ask`（包括有推荐项的题）。没有需要旁路的题时不调用模型。
- 旁路返回 `{ "answers": [{ "id": "q1", "action": "select", "option": 0 }, ...] }` 或 `{ "answers": [{ "id": "q1", "action": "text", "text": "..." }], "halt": false }`。`select` 的 `option` 必须是严格整数且在已有选项范围内，映射为 `options[option].label`；`text` 只能用于没有选项的题；`halt:true` 表示整卡不作答。校验失败（题数/题 id 不匹配、越界、编造选项、非法动作、危险文本）一律回退给人。
- 成功：审计 `answer-card`（`by:'bypass'`，记录旁路 model 与答案），返回 `{ answers }`（每题 `selected` 或 `custom`）；失败/放弃：`skip-card`（reason `bypass-failed` / `bypass-halt`）。
- 未启用旁路模型（`rule` 模式或未选模型）：不会 pending/调用旁路；规则按 `preferRecommended` 决定选推荐项或第一个可用选项，无可用选项才 `skip('no-options')`。未知错误的旁路决策也只会在 `rule_bypass` 下发生。

### 12.5 测试与已知边界

- 旁路相关测试见 `test/index.test.js` 与 `test/api.test.js`；0.6.0 共 41 个用例全部通过，新增三档模式、规则开关与旁路阅读范围/最近消息数等断言。
- 尚未用真实上游模型验证旁路输出质量与延迟；真实接口变化时优先检查 `llm.adapterStream` 的 chunk 形态与 `agent.session.snapshotEvents()` 结构。

