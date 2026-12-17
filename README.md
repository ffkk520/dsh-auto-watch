# 自动值守 · dsh-auto-watch

[![GitHub release](https://img.shields.io/github/v/release/ffkk520/dsh-auto-watch.svg?sort=semver)](https://github.com/ffkk520/dsh-auto-watch/releases)
[![CI](https://github.com/ffkk520/dsh-auto-watch/actions/workflows/ci.yml/badge.svg)](https://github.com/ffkk520/dsh-auto-watch/actions/workflows/ci.yml)
[![license MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![DSH plugin](https://img.shields.io/badge/DeepSeek%20Harness-plugin-1f883d.svg)](https://github.com/ffkk520/dsh-auto-watch)

给 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的会话装一位**值守员**：你不在电脑前时，它盯着当前会话的模型请求。遇到限流、断流或静默挂起就重试；余额不足、凭据失效或模型不可用时按你排好的顺序换备用模型；遇到选择卡片时，只按事先设定的保守策略作答，拿不准就留给你。

入口在会话右上角，名字就叫「**自动值守**」。盾牌图标的颜色表示状态：🟢 绿色 = 值守中 · 🟡 黄色 = 已暂停 · ⚪ 白色 = 已关闭。

> 当前版本 `0.6.9`，面向 DSH `0.3.0-rc.3` 构建与验证。

## 它能做什么

- **失败自动恢复**：瞬态错误先同模型重试一次（可调），仍失败再按「备用 1 → 备用 2 → 备用 3」切换。
- **额度/凭据/模型类错误直接换路**：欠费、余额不足、额度用尽、密钥或模型不可用等不再空耗原模型，直接尝试备用。
- **静默看门狗**：流超过设定时间（默认 90 秒）没有任何数据，就中断这次请求并按瞬态错误重试。
- **安全地答选择卡片**：在非审批、非多选、无敏感词的前提下，有「推荐」标记的题按推荐选；其余题可以交给旁路模型。
- **可选旁路模型**：只在「规则 + 旁路模型」模式下生效，只负责拿不准时的判断，绝不替换你的主模型；输入会先做脱敏，输出受严格格式校验。
- **永远可接管**：每会话独立暂停；每会话每分钟的重试/切换与自动答题次数都有上限；最近动作可在面板和 `/watch log` 查看。

详细行为见下方说明；实现细节与设计取舍见 [docs/DETAIL.md](./docs/DETAIL.md)。

## 它不做什么

自动值守的边界比能力更重要：

- **不批准权限、审批或计划确认**。`approval`、`plan-review` 这类卡片一律留给人。
- **不回答多选题**；带「删除、重置、安装、付款、发送、推送、合并、登录、凭据、密码、确认」等敏感词的卡片整张跳过。
- **不自动发送「继续」之类的新用户消息**，也不会恢复被暂停的 goal。
- **不在已经输出可见内容后换模型重试**，避免把两段回答拼在一起；只收到空格占位的保活片段不算输出。
- **不处理内容拒绝、上下文超限、非法请求、用户主动取消**。无法归类的未知错误在没设置旁路模型时原样放行。
- **不处理工具执行失败、MCP 故障、DSH 自身崩溃、权限审批**；它守的是模型请求层和选择卡片。

## 安装

要求 DSH **≥ 0.3.0-rc.3**（`^0.3.0-rc.3`），开发/测试环境 Node.js ≥ 20。

当前从 GitHub 安装（npm 包 `dsh-auto-watch` 的清单已准备好，但尚未上架；上架后会把下面的安装命令换成 `dsh-auto-watch@0.6.9`）。在 DSH 里执行：

```js
plugin_manager({
  action: 'install_bundle',
  target: 'git+https://github.com/ffkk520/dsh-auto-watch.git#v0.6.9',
})
```

`target` 用 Release tag 固定了版本；也可以用 `#main` 跟最新提交。安装过程需要本机能访问 GitHub。安装后在会话右上角点「自动值守」即可；无需重启。

卸载：

```js
plugin_manager({ action: 'remove_bundle', target: 'dsh-auto-watch' })
```

## 快速上手

1. 点会话右上角「**自动值守**」。
2. 选「**值守模式**」：
   - **关闭**：盾牌白色，什么也不做。
   - **规则值守**：盾牌绿色，只用确定性规则，不调用任何额外模型。
   - **规则 + 旁路模型**：盾牌绿色，规则先行，拿不准的未知错误和卡片交给旁路模型判断。
3. 在「**备用模型**」里按顺序选最多 3 个当前 DSH 已配置的模型。只有设了备用 1 才能选备用 2；同一模型不会重复占用两个槽位；清空前面的槽位后后面的会自动前移。
4. 只有选了「规则 + 旁路模型」才需要再选「**旁路模型**」（先选服务商，再选模型，都来自 DSH 的模型目录），并按需要调整「旁路阅读范围」。
5. 要临时离开或停止干预，点「**暂停此会话**」；回来后点「恢复此会话」。其它会话不受影响。

面板默认不常驻说明文字。标题栏的「**悬浮简介**」五个字本身就是开关：关闭时聚焦它自身会出现它的说明，打开后悬停或聚焦其它选项才会弹出各自的简介。它只是界面偏好，不写入配置。

模式、开关、下拉选择保存后立即生效；偏好按 profile 存放在 `auto-watch-state.json`，重启后仍保留。

## 出错时会发生什么

| 情况 | 自动值守的行为 |
| --- | --- |
| 限流、网络/连接错误、5xx、超时、断流、空回复等瞬态错误，且尚未输出可见内容 | 先同模型重试（默认 1 次，带退避）；仍失败则按备用 1 → 2 → 3 依次尝试 |
| 欠费/余额不足、额度用尽、认证/密钥无效、模型不存在或不支持（如 `QUOTA` / `AUTH` / `UNKNOWN_MODEL`，或文案能明确识别） | 不重试原模型，直接按备用顺序切换 |
| 已经输出过可见内容（非空白正文或思考等）后才失败 | 不在流层重试或换模型，交给宿主整步重试机制 |
| `approval` / 内容拒绝 / 上下文超限 / 非法请求 / 用户主动取消 | 一律不处理 |
| 其它无法归类的未知错误，规则模式或未选旁路模型 | 原样放行 |
| 其它未知错误，且已启用旁路模型并设有可用的备用模型 | 由旁路模型在 `retry_same` / `switch_model` / `give_up` 中选择；判断失败或输出非法就放弃 |
| 流长时间没有任何数据，超过静默阈值（默认 90 秒） | 中断并按瞬态错误处理 |

某个备用模型成功产出内容后，插件会通过宿主接口把当前会话的模型切到它并持久化，后续步骤和后续对话继续使用新模型。所有候选都失败时返回最后一个错误，不会无限重试。

## 选择卡片的规则

只有在「自动选择安全选项」开启、本会话未暂停、且整张卡安全时才会自动作答。安全前置条件：

1. 不是权限审批、计划审批等特殊 intent；
2. 不是多选（`multiSelect`）；
3. 题目、选项、说明里都没有中英文敏感词（删除、重置、安装、付款、发送、推送、合并、登录、凭据、密码、确认等）。

满足后：

- 带「推荐」标记（`recommended: true`，或文案里的 Recommended / 推荐）的题目，在「优先推荐项」开启时直接选推荐项；
- 「优先推荐项」关闭或没有推荐的题目：在「规则 + 旁路模型」模式下交给旁路模型，在一个已有选项里选，或对无选项的自由文本题给出简短回答；否则跳过这张卡；
- 旁路模型对任何一题说「不做/不确定」、输出越界或引用不存在的选项，整张卡交回给人。

## 旁路模型与隐私

旁路模型只在「规则 + 旁路模型」模式下生效，并且只在两类时刻被单独调用一次：规则无法归类的未知错误，或需要它作答的普通选择卡片。

- **阅读范围**可选：仅最后一轮、最近消息（默认最近 12 条，可设 1–100）、完整会话（受字符预算限制）。
- 发送前会脱敏：密码、密钥、Bearer、api_key、私钥等替换为 `[REDACTED]`，跳过运行时注入消息，最多约 8000 字符。
- 输入以 JSON 明确标注为「数据」；模型只能回一个很小的 JSON，30 秒内没有有效结果就按失败处理。
- 它不能直接执行任何操作：错误分类只从 `retry_same` / `switch_model` / `give_up` 中选，卡片答案要经过严格校验；旁路失败只会退回保守行为（不重试，卡片留给人）。
- 每次旁路调用同样受每会话动作/答题预算限制并留下审计记录。旁路模型是否消耗额度取决于你为它选择的服务商。

**注意**：备用模型、旁路模型以及会话内容仍然会发往你为这些模型配置的上游服务商；请只选择你信任且可用的模型。

## 配置

大部分设置在面板里编辑；以下字段也可以在 bundle 配置里预置。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `rule` | `off` 关闭 / `rule` 规则值守 / `rule_bypass` 规则 + 旁路模型 |
| `recoverProviderFailures` | `true` | 规则：恢复供应商/网络/额度/认证类故障，并按备用顺序切换 |
| `recoverStalledTurns` | `true` | 规则：恢复模型静默超时（看门狗） |
| `autoAnswer` | `true` | 规则：自动选择安全选项（关掉后所有卡片留给人） |
| `preferRecommended` | `true` | 规则：有推荐项时优先按推荐选；关掉后这类题也需旁路模型 |
| `backupModels` | `[]` | 备用模型数组 `{ provider, model }`，最多 3 个，按顺序 |
| `bypassModel` | `null` | 旁路模型 `{ provider, model }`，只在 `rule_bypass` 下生效 |
| `bypassScanScope` | `last_messages` | 旁路阅读范围：`last_turn` / `last_messages` / `full_session` |
| `bypassRecentMessages` | `12` | 「最近消息」范围读取的条数，1–100 |
| `idleTimeoutMs` | `90000` | 流静默阈值（毫秒），面板可调 30–1800 秒 |
| `sameModelRetries` | `1` | 同模型瞬态重试次数，0–5；退避 `retryBackoffMs × 2^k` |
| `loopRetries` | `1` | 宿主整步重试上限，0–3 |
| `retryBackoffMs` | `500` | 同模型重试基础退避（毫秒），0–60000 |
| `cooldownMs` | `60000` | 备用模型失败后的冷却时间，期间跳过它 |
| `actionBudgetPerMinute` | `12` | 每会话每分钟自动重试/切换动作上限，0 表示禁止 |
| `maxAutoAnswersPerMinute` | `3` | 每会话每分钟自动答题上限，0 表示禁止 |
| `auditFile` | 空 | 可选的本机审计 JSONL 绝对路径；不填则只在内存保留最近 200 条 |

`enabled` 是旧版本的兼容字段，现在由 `mode !== 'off'` 推导。

## 命令

| 命令 | 作用 |
| --- | --- |
| `/watch` 或 `/watch status` | 查看状态、备用模型、最近动作 |
| `/watch log [n]` | 最近 n 条审计（默认 5，最多 30） |
| `/watch pause` / `/watch resume` | 暂停 / 恢复当前会话 |
| `/watch pause-all` / `/watch resume-all` | 暂停 / 恢复所有会话（单独暂停的会话保持暂停） |
| `/watch help` | 用法 |

## 本机审计

面板显示最近记录，内存中保留最近 200 条；也可以设置 `auditFile` 追加写入本机 JSONL。常见记录：`retry-same`、`failover`、`model-switch-persisted`、`gave-up`、`pass-through`、`budget-exhausted`、`retry-step`、`answer-card`、`skip-card`、`bypass-classify`、`bypass-failed`、`bypass-give-up`、`paused` / `resumed`、`paused-all` / `resumed-all`、`config-updated`。不记录完整题目文本，不记录模型输出内容。

## 兼容性与已知限制

- 在 DSH `0.3.0-rc.2` / `0.3.0-rc.3` 桌面端实际加载、配置持久化与面板交互；`0.6.8` 修复了 rc.3 下 Web 服务延迟就绪导致的面板 404。
- 插件依赖 DSH 当前的 `llm/stream`、`agent/request-error`、`user-questions/request`、模型目录等内部接口。DSH 升级后如果面板报错或不再生效，请先提 issue 并附上 DSH 版本与宿主日志。
- 备用模型下拉来自宿主 `modelDirectories`；若宿主改了这个内部接口，下拉可能为空，但不影响其它功能。
- 备用模型必须是你 DSH 里当前已配置且可用的模型；选了不可用的模型会消耗一次动作预算后继续下一个。
- 尚未在真实上游故障下逐一演练所有错误类型；恢复逻辑由单元测试与故障模拟覆盖。模型与错误分类、卡片规则可能随上游返回形态变化，升级后请先在不重要的会话里试一次。
- 旁路模型是「尽力而为」：超时、格式错误或答案越界都会退回保守行为，不会卡死或放行危险操作。

## 开发与测试

```powershell
git clone https://github.com/ffkk520/dsh-auto-watch.git
cd dsh-auto-watch
npm install     # 只装测试用的 schemastery；运行时由 DSH 宿主提供
npm test        # node --test，45 个用例
npm run check   # 语法检查
```

无自带运行时依赖、无构建步骤；唯一 peer 依赖 `@deepseek-ai/schemastery` 由 DSH 宿主提供：

| 路径 | 说明 |
| --- | --- |
| `index.js` | Host 端：配置、失败分类、流守卫、看门狗、卡片作答、旁路调用、审计、`/watch` 命令与三条同源 API 路由 |
| `client.js` | 浏览器端：会话右上角入口与配置面板（原生 `window.__ModuleLoader__.load` 模块） |
| `cordis.patch.yml` | DSH bundle 的默认配置 |
| `locale/` | 中文 / English 插件元数据 |
| `docs/DETAIL.md` | 详细设计与实现说明 |
| `test/index.test.js`、`test/api.test.js` | 核心逻辑与面板 API / 客户端回归测试 |

提交前请先跑 `npm test`。提交 bug 时请附上 DSH 版本、插件版本与脱敏后的报错或审计记录。

## 许可证

[MIT](./LICENSE) © 2026 ffkk520
