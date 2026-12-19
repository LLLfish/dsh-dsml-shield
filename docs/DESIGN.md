# dsh-dsml-shield 设计与验收记录

日期：2026-12-19。最初实现与验收时的宿主：DeepSeek Harness **0.3.0-rc.3**，Windows Desktop，
profile `desktop`。本文记录实现前的核对结论、与交接文档的偏差、具体状态机/算法、
源码依据和验收证据。日常使用/安装/回滚以 [README](../README.md) 为准。

> **版本记录**：§1–§10 是 `dsh-dsml-shield 0.1.0` 在 DSH 0.3.0-rc.3 的初稿与验收。
> 2026-12-19 的 `0.2.0` 跨版本/dsh-tui 兼容扩展（当前宿主 0.3.0-rc.4）见 **§11**；
> 当前生效的范围、测试计数和安装状态以 §11 及 README 为准。

## 1. 核对范围与版本

| 对象 | 核对结果 |
| --- | --- |
| 运行版本 | `cordis_inspect Runtime.getVersion` → `0.3.0-rc.3` |
| 运行 Node（DSH Electron-as-Node） | `v24.22.3` |
| 交接文档 | 工作区内的内部交接笔记（下称“交接”）与旧会话复盘；均未随仓库发布 |
| 参考仓库 | 本地只读 clone；实际 commit 已用 `git rev-parse HEAD` 重跑确认（见下表） |
| 故障夹具 | 从内部故障复盘提取的原始片段；入库前已替换为同构的合成示例，只保留 DSML 损坏形态与参数结构 |
| 解包源码 | 本地解包的 0.3.0-rc.3 参考快照（15 个包）；关键行已用 `read` 直接打开 `app.asar` 内的原始文件复核 |
| 安装前 profile | `~/.dsh/profiles/desktop/`；`package.json` / `cordis.patch.yml` 已备份到仓库外的本地安装状态目录 |

### 参考仓库（全部本地 clone 再核）

| 仓库 | commit | license | 使用方式 |
| --- | --- | --- | --- |
| `Nicolas-One/dsh-llm-sub2api-dsml` | `20973c9e76bd0df585c5784d29717c8a8109b6ce` | MIT，Copyright (c) 2026 wwj | **代码基底**：parser / text-buffer / orphan-buffer / markdown-context / tag-observer / stream 的布局与状态机 |
| `Nicolas-One/dsh-dsml-reasoning-guard` | 同上 commit | MIT | 与上者同源，未重复引入 |
| `GooDAnDReaDY/dsh-dsml-artifact-guard` | `64783d24f6832ab2dd3c0c2e1b659e90a344b00f`，v0.2.26 | MIT | 只读核对 `llm/stream`/text-delta 作用域与冲突；不复制代码 |
| `Jessicaisleep/dsh-dsml-guard` | `9fdbb362bc548eb78afc7f5ce5a38652cbc12b26` | MIT | 只读对照，未复制 |
| `IRwDONE/dsh-tool-call-leak-fix` | `3638a04e3420fb3d8c6603e07c2f2f8bb399e3c1` | MIT | **行为参考**：`agent/turn-stopping` + `agent.inject` + `runtime-context` source；未复制代码 |

### 参考代码逐文件映射

| 上游文件 | 本插件文件 | 实际改动 |
| --- | --- | --- |
| `parser.js` | `lib/parser.js` | marker 文法扩为 `(?:[｜|]{1,2}[ \t]*DSML[ \t]*[｜|]{1,2})`；strict 保留原流程；新增 `parseLenientDsml`；验证拆到 `lib/schema.js`（同一个 Ajv 单例） |
| `text-buffer.js` | `lib/text-buffer.js` | 4 类 canonical markers + 空格/混用 bar 的增量前缀判定；root close 可跨 marker 变体；其余 `normal/probe/capture/completed` 结构保持 |
| `orphan-buffer.js` | `lib/orphan-buffer.js` | 从“仅孤闭合/无名标记”扩成“受保护上下文之外的所有完整 DSML 标签”（开/闭都清）；状态机重写为前缀缓冲，普通 XML 保留 |
| `markdown-context.js` | `lib/markdown-context.js` | 原样 vendored，文件头 MIT 署名 |
| `tag-observer.js` | `lib/tag-observer.js` | 原样 vendored，用于未知标签类别观测 |
| `stream.js` | `lib/stream.js` | 重构：toolCalls 跟踪、native/catch/终态 error finish 修复、strict→lenient commit、block-end 权威重算、turn-guard incident、两种失败策略、replayState 丢弃 |
| `index.js`（上游） | `index.js` + `lib/config.js` + `lib/turn-guard.js` | 不注册新 adapter；只挂一个 `llm/stream`、`session/event`、`agent/turn-stopping`；手写 Standard Schema，零 DSH 运行时 import |

`LICENSE`/`NOTICE.md` 保留原 wwj MIT 版权，并把修改部分也声明为 MIT。

## 2. 与交接文档的偏差（都由 0.3.0-rc.3 源码或夹具核对得出）

### 2.1 交接 §3 的 “adapter 外层直接 rethrow 给 llm/stream wrapper” 不成立

实际 `dsh-llm/lib/index.js:2408-2432` 在 `adapterStream()` 内 `try/catch`：

- 迭代器构造/`next()` 抛错时 `yield adapterFailureChunk(error, signal); return;`
- `adapterFailureChunk`（L2461-2472）把异常正规化成
  `{type:'finish', reason:{kind:'error', failure}}`，`failure.code` 仍为
  `INVALID_TOOL_ARGUMENTS`。
- `streamWithRegistration`（L2452-2456）用 `ctx.waterfall(..., () => this.adapterStream(...))`
  调度，listener 的 `for await` 看到的就是上述 **error finish chunk**，不是 throw。

因此只在 `try/catch` 内做 arg repair 会在真实运行中漏掉 4 个夹具。实现同时：

1. 在 `finish` 的 `reason.kind==='error' && reason.failure.code==='INVALID_TOOL_ARGUMENTS'`
   入口调用同一个 `tryRepairOpenCalls()`；
2. 保留 `catch` 路径处理直接抛出的同 code 异常（给早期/自定义 adapter 或 middleware
   自身的异常边界）。

测试分别覆盖这两种 delivery shape，且 real-runtime 测试对 4 个夹具走的是
**error finish chunk** 的真实形态。

### 2.2 交接 §4.2 的 “解析失败 → finish{kind:'error', DSML_INVALID_CALL}” 会绕过自愈

`dsh-agent-loop/lib/index.js:933-950` 表明 finish error 会先落 `assistant/attempt`，
进入 `agent/request-error`（llm-retry 决定 retry）或 `LlmError.fromFailure`，然后
从 step 抛出，`agent/turn-stopping` 只有在 step 正常结束且 `turnEnds` 非空、
`inbox.nextStep` 为空时才 dispatch（L804-812）。另外默认 retry 码
（`retry-policy.js:16-23`）不含 `DSML_INVALID_CALL`。

所以本插件对“清理后仍有可见正文”的不可恢复 DSML 不产自定义 error，而是：

- 隐藏/清掉 DSML，保留干净的可见内容；
- 仍给出正常的 `finish`（通常沿用上游 `stop` / `tool-calls`，但去掉 replayState）；
- 让 agent-loop 正常落 `assistant/message`、`toolCalls.length===0` 返回 completed，
  再在 turn 边界进入 `agent/turn-stopping` → `agent.inject` 一条有界纠正。

只有“孤立标签清理后完全没有可见正文且无原生调用”时才产
`finish{kind:'error', failure:{code:'EMPTY_RESPONSE'}}`（`error.js:90`），走宿主
默认 retry。该分支也记 incident；如果随后一次干净回复仍无调用，turn-stopping
仍有机会兜底。

### 2.3 交接 §4.3 的 4/4 输出漏了 3448 的必填 `description`

交接表把 3448 输出写成 `['code','timeoutMs']`，漏掉了必填的 `description`（原故障片段的
长度数据不再保留，入库夹具使用脱敏后的合成内容）。
原因是原型的校验只查未知 key/类型，没有用 Ajv `required`；而当前 `tools.json`
的 `run_code.parameters.required` 是 `["code","description"]`。入库的脱敏 3448
夹具保留了这个损坏形态，其 token 长这样（`\\\"` 是原始 JSON 内的转义）：

```text
</｜DSML｜ parameter name=\"description\" string=\"true\">Resume the sample export, patch its config parser, and recheck output</｜DSML｜ parameter>
```

它把 `description` 的开标签错写成了一个带属性的结束标签。`arg-repair` 把
“closing slash + `parameter` + name/其它属性”识别为被多写 `/` 的开标签，成功补回
description，再经 Ajv 通过。因此脱敏后的 3448 夹具是
`code,description,timeoutMs`，codeLen 433，description 为
`Resume the sample export, patch its config parser, and recheck output`，timeoutMs 60000。
这保留了“缺少必填字段也算 4/4”这一问题，同时用例仍能验证修复后的字段完整性。

### 2.4 其它判断

- 匹配只针对 `options.model`（config 名 `modelPattern`），不再顺手匹配 provider；
  `options.purpose` 一律跳过。
- `sanitizeResidualMarkup` 扩展为清除所有完整 DSML 标签（不仅闭合），因为本插件
  同时承担 text 通道清理；保护仍由 `MarkdownContext` 负责。
- `EMPTY_RESPONSE` 常量采用字面量，不从 `@deepseek-ai/dsh-llm` 做运行时 import：
  本地 link 的 bundle 不应依赖 profile 外的隐式解析路径。
- 依赖只有 `ajv@^8.20.0`；其余全部 Node 内置模块（`node:crypto`）。

## 3. marker 文法与上下文保护

`lib/markers.js`：

```js
export const MARKERS = Object.freeze(['｜DSML｜','｜｜DSML｜｜','|DSML|','||DSML||']);
export const MARKER_PATTERN = '(?:[｜|]{1,2}[ \\t]*DSML[ \\t]*[｜|]{1,2})';
```

- 每边 `{1,2}` 个 bar，字符类同时含全角 U+FF5C 与 ASCII `|`；允许 `DSML` 两侧水平空白，
  允许混用 bar 种类/个数。例：`| DSML |`、`｜|DSML|｜` 均可；三根 bar 不匹配。
- `markerRegex()` 每次返回新对象，避免共享 `/g` 的 `lastIndex` 状态导致跨 chunk 漏匹配。
- `DsmlTextBuffer` 的 OPEN：`^<(${MARKER_PATTERN})\s*(calls|tool_calls|function_calls)\s*>$`。
- strict `parser` 的 readTag 允许 marker 可选；根 close 允许任意 marker 变体，但 root 名
  必须对应。lenient 根也必须是严格行首 root，宽松仅作用于内部 token。
- 保护由 `MarkdownContext`：
  `protected = example || quoted || EXAMPLE.test(line) || fence/inline/ticks || 行首引用/缩进/fence`；
  `lineStart = /^[ \t\r]*$/`。
  所以代码围栏、行内代码、引用、缩进块，以及“示例/语法/example/literal/quoting”等
  语境不会被解析成调用；`OrphanDsmlSuffixBuffer` 同样遵守该上下文。

## 4. 流状态机与不变量

### 4.1 文本/推理块

| 状态 | 触发 | 动作 |
| --- | --- | --- |
| `normal` | 普通字符 | 直出；维护 MarkdownContext |
| `normal → probe` | `<` 且当前行只有空白且未 protected | 暂存 pending，不直接交付 `<` |
| `probe → capture` | pending 完整匹配 root opening | 记 rootName，生成 root close regex，清 pending |
| `probe → normal` | pending >128 或已不可能是 DSML 开头 | pending 原文作为 visible 交付并重新喂 context |
| `capture → capture` | 每字符累积 | `captured += char`，`captureTail` 保留尾 128 字符；超 maxBufferChars 抛错 |
| `capture → completed` | captureTail 匹配 root close | 停在 completed；不再消费当前 delta 尾文（随后 commit 返回） |
| `completed → commit` | 未见 native tool call 且 signal 未 abort | strict→lenient 解析/校验、清尾、产出 block-end + 原生调用块 + finish tool-calls，返回 |
| commit 失败 | 解析/schema/未知工具 | 清掉隐藏 DSML 的可见前景，产出干净 block-end + `finish{kind:'stop'}` + incident，**不执行** |

每个块还保存：

- `visible`：已交付可见文本（经 DsmlTextBuffer + orphan 过滤）；
- `emitted`：已经以 delta 形式交付的文本，用来在 block-end 权威重算时只补差量；
- `buffer`、`orphan`、`orphanRemoved`、`closed`、`observer`。

`text/reasoning block-end` 独立重建权威 `DsmlTextBuffer` 与 `OrphanDsmlSuffixBuffer`，
不把之前已隐藏的 DSML 再送回宿主。若 `authoritative.completed` 且未 abort/未 native，
调用 `commit(block,index,false)`；否则等终态 finish 时处理 captured 尾巴。

`finish` 时对所有未闭合 text/reasoning 块调用 `buffer.end()`：

- 普通 pending 回成可见文本经 orphan 过滤，必要时 yield 差量 delta；
- 合成 `block-end`，保证 `BlockAssembler.blocks()` 用清理后的权威 block；
- 若 `buffer.captured` 非空且 `successful && !native`：报 `unclosed` incident，
  `yield finish{reason: chunk.reason}`（无 replayState），不再消耗上游；
- 若仅 orphan 标记被清、可见 text 为空、无 native、successful → `EMPTY_RESPONSE`。

`finish`/`changed` 的 replay 处理：任何 `captured`、`orphanRemoved`、block text 改写、
arg repair 成功都令 `changed=true`；终态从 chunk 解构剔除 `replayState`。没改动的
chunk 让对象原样通过（常见纯文本/原生 tool-call/普通 finish），因此普通流是
deep-equal 的（测试 `normal text and native tool streams pass through byte-for-byte`）。

### 4.2 原生 tool-call 块

`toolCalls: Map<index,{index,id,name,args,closed}>`：

- `block-start(tool-call)`：`ensureCall(index)`，`native=true`；
- `tool-call-delta`：累加 `argumentsDelta`，记录 `id`/`name`（后续 chunk 可省略 name）；
  原 chunk 原样 yield；
- `block-end(tool-call)`：`closed=true`；若 arguments 合法 JSON 原样；非法 JSON 且含
  DSML → 在 yield 之前 repair，成功改写 block.arguments 并 `changed=true`，失败仅记
  incident，不补造；
- `finish{error, failure.code:'INVALID_TOOL_ARGUMENTS'}` 或 catch 到 code 相同异常：
  `open = !closed`；只有 **open.length>0 且每个 open 的 id/name 存在、repair 都 ok**
  才补 block-end；全部成功后才 yield `finish{kind:'tool-calls'}`。任一失败就原样保留
  原错误，由宿主 retry/报告。

工具调用补丁 **不重发** block-start/delta：`BlockAssembler` 对已存在的 partial 累加
delta；后面一个 `block-end` 用 `partial.block = chunk.block` 覆盖为权威（first close
wins：若已有 block-end，后续 close 被忽略）。

### 4.3 索引与缓冲上限

- `maxIndex` 每次对 `Number.isInteger(chunk.index)` 取最大；合成调用的 index 从
  `++maxIndex` 开始，保证不与已见 index 冲突。
- `captureSize` 累计每个块的 captured 增长量；超过 `maxBufferChars` 给
  `finish{error, DSML_INVALID_CALL}` 并结束（此时是插件自身的异常安全失败关闭）。
- 单块 `DsmlTextBuffer` 超限抛 `DSML 缓冲超过限制`；stream 捕获后给 failure finish 和 incident。
- 外部 `hooks.report/onIncident` 的异常均被吞掉；日志字段白名单仅有 status/kind/
  channel/category/count/turn/lenient，**不打印 message、工具名、arguments、代码或文本**。

## 5. lenient parser（text_2236）

`parseLenientDsml(input, tools)` 在 strict 根标签解析成功基础上：

1. `rest = input.slice(root[0].length).trimStart()`。
2. 仅给**前面不是 `<` 或 `/`** 的 marker 补 `<`：
   `rest.replace(/(?<![<\/])([｜|]{1,2}[ \t]*DSML[ \t]*[｜|]{1,2})/g,'<$1')`。
   用 `(?<!<)` 会踩坑把 `</marker>` 改成 `</<marker>`，所以必须排除 `/`。
3. 用 `/<([\/]?)\s*<marker>\s*([^<>]*)>/g` 枚举 token，内容 `parameter name=... string=...`、
   `invoke name=...`、无名空 content 都保留位置。
4. 状态：顶层等 invoke / root close；invoke 内允许：
   - 非 slash `parameter` + `name` → 开新参数（同时结束上一参数的值）；
   - `</marker parameter>` / `<marker>`（空 content）→ 参数边界；
   - `</marker invoke>` 或无 slash、无属性的 `<marker invoke>` → 关闭 invoke；
   - 最后一个未闭合 invoke 遇到 root close → 隐式关闭该调用（适配缺 `/`）；
   - 根 close 必须存在，尾随仅空白。
5. 参数值 = 前一 token 结束到下一 token 开始之间的原始文本；`string="true"` 或 schema
   为 string 时保留 raw，否则 `JSON.parse(trim)`。重复参数拒绝；未知工具拒绝；最后
   逐调用 Ajv 验证（required/type/enum 等），失败不执行。

`text_2236`（脱敏后的合成夹具）实测：strict → `parameter 未闭合`；lenient → 1 个 `run_code`，
keys `code,description,timeoutMs`，codeLen 251，timeoutMs 10000，description 以
`Quick read` 开头。5 个 reasoning 夹具 strict 5/5 成功（每份 1 个 run_code）。

## 6. arg-repair 精确步骤与安全边界

`repairDsmlContaminatedArgs(raw, toolName, tools) → {ok, args?, why?}`：

1. `raw` 非空字符串；`FIRST_MARKER=/<\/?\s*<marker>/` 搜索失败 → `no DSML marker`。
2. `findTool(tools,toolName)` 必须在当前 `options.tools` 中，否则 `unknown tool`。
3. `prefix=raw.slice(0,m.index)`；候选 `prefix+'"}'`、`prefix+'" }'`、
   `prefix+'"},'`、`prefix`，逐个 `JSON.parse`，第一个非 null 非数组对象为 `base`。
4. `base.code` 若是 string：`stripDsmlTags` 后 `/[ \t]+\n/g→\n`，`trimEnd()`。
5. `tail=raw.slice(m.index).replace(/\\"/g,'"').replace(/\\n/g,'\n')`；
   插入缺失 `<`（负向后看排除 `<`/`/`），再用 token regex 枚举；
   对每个 `parameter`：前一个参数值截到该 token 起点；`string=true` 保持字符串，
   否则数字优先，再 JSON.parse，最后保留原值交给 Ajv 判。
   特例：带 `name=` 的 slash `parameter` 按开标签处理（3448 description）。
6. 参数不得重复；tail 有未闭合 parameter 则失败。
7. 合并 `base+additions`，再清一次 `code` 的标签；`JSON.stringify` 不含 marker；
   `validateToolArgs` 必须 `{ok:true}`（Ajv）。最终返回 plain JSON 对象。

安全边界：只在 `err.code==='INVALID_TOOL_ARGUMENTS'` 或
`finish.reason.failure.code==='INVALID_TOOL_ARGUMENTS'` 时进入；JSON 前缀可解析；
未闭合 tool-call 的 id/name 明确；所有 open 都成功；结果通过当前工具 schema。
任何一项不满足就 rethrow/保留原 error，绝不猜参数或执行半成品。修出的 `run_code`
仍是真实可执行代码，与模型原生调用的副作用相同，插件不能也不试图消除这个风险。

输出断言见 README §5；测试同时用 `new vm.Script('(async()=>{\\n'+code+'\\n})')`
验证 4 个结果语法合法、`/DSML/` 为 false。

## 7. turn-guard 状态机

```
stream 事件(按 sessionId)
  pending.set(sessionId,{kind,at})      // selfHeal=true 且预算>0
session/event:
  assistant/message 含 tool-call OR tool/call → pending.delete
  turn/start OR turn/end → pending.delete(sessionId); counts.delete(sessionId)
agent/turn-stopping({agent,turn,signal}):
  无 pending → return
  signal.aborted / inject 不存在 / 预算到顶 → 清 pending，return
  count(turn) < maxCorrectionsPerTurn(=1默认, 0..2)
    → 计数 +1；pending.delete；agent.inject({... source:{kind:'runtime-context'}})
      （inject 抛错也已被计一次、吞掉并日志 correction-error）
```

`agent.inject` 把消息放进 `next-step` 且不调用 wakeDriver。loop 在
`agent/turn-stopping` 的 await 返回后重新看 `inbox.nextStep.length`，因此该 turn 不
关闭，target 切到 next-step。`agent` 的公共 id 优先（`payload.agent.id`），无则
回退 `agent.session.id`。消息结构含 `id: randomUUID(), role:'user', content:[{type:'text',text}]`，
`source.kind='runtime-context'`（v4 只拒绝 `plugin`）。

每个 turn 的预算不跨 turn 累积：turn-start/end 清 counts；同一 turn 内第二次 inject
仅在 `maxCorrectionsPerTurn=2` 时发生，第二次文案追加“第二次、最后一次、只发一个调用”。

## 8. 源码证据（行号）

完整表见 README §8。关键补充：

- 运行 `LlmRuntime.streamWithRegistration` 的 waterfall 是 L2452-2456；`adapterStream`
  L2408-2432 捕获 adapter 的 dispatch 与 iteration throw 并转 error/aborted finish。
- `LlmError` / `failure` 构造在 `dsh-llm/lib/index.js:1667-1703`；`normalizeLlmFailure`
  L508-516 保留 code；`adapterFailureChunk` L2461-2472。
- `pi-ai` 的 `toolcall_end` 缺 block-end 是 L1794-1809；`done` 先 usage 后 throw 是
  L1810-1815。
- `deepseek` 的 `checkToolArguments` throw 是 L2043-2051；`message_stop` 在 L2151-2153
  对非 max-tokens 的 complete tool-call 检查。
- `BlockAssembler` block-end 覆盖是 `dsh-llm/lib/types/assembler.js:64-71`；finish
  replayState 存/取是 L77-80、L127-137、L179-180。
- agent loop 的 `live.push` 是 `dsh-agent-loop/lib/index.js:892-895`；finish error
  goes to `agent/request-error` / throw 是 L933-950；正常 assistant/message 的
  `toolCalls.length===0` 返回 completed 是 L952-969。
- `turn-stopping` dispatch 与 next-step 继续是 `dsh-agent-loop/lib/index.js:804-812`；
  `inject` 定义是 L611-613；agent payload 注入是 `dsh-agent/lib/index.js:386-416`。
- default retryable 是 `dsh-llm/lib/types/retry-policy.js:12-23`；`INVALID_TOOL_ARGUMENTS`
  retryChoice 与 `EMPTY_RESPONSE_CODE` 是 `dsh-llm/lib/types/error.js:45-48,90`。
- v4 source 许可规则是 `dsh-session-format-v3-to-v4/lib/index.js:122-137`。

## 9. 验收记录

### 自动化

安装前与安装后（目录链接）运行：

```powershell
cd <repo>
npm test
npm run test:runtime
```

- `npm test`（plain Node v26.13.0）：**64 pass / 0 fail / 8 skip**（8 个 real-runtime
  测试在 plain Node 下读不到 asar，显式 skip）。
- `npm run test:runtime`：spawn `DSH_NODE_EXECUTABLE`（或从 `DSH_INSTALL_DIR` 定位）
  + `ELECTRON_RUN_AS_NODE=1`，直接 import 当前安装的
  `app.asar/dsh/node_modules/@deepseek-ai/dsh-llm/lib/types/assembler.js`：
  **8 pass / 0 fail**。
- 合计覆盖的 72 个独立测试全部通过。
- `npm ls --depth=0` → `dsh-dsml-shield@0.1.0` + `ajv@8.20.0`；`package.json`/locale JSON 可解析；
  icon 797 B SVG；最终 `npm pack --dry-run` 显示 21 个待发布文件、unpacked 113422 B、
  tarball 40484 B（包含 README 和 docs/DESIGN.md）。

关键运行测试：

- recovery：真实组装器将 reasoning 中的 DSML 变成 `finish.kind='tool-calls'`、1 个
  `tool-call` 块、reasoning 仅保留前缀、`replayState===undefined`；
- lenient：text_2236 的 text 块仅留前缀、调用 arguments.code.length=251、timeoutMs=10000；
- 4 个 invalid args（真实 runtime 形态是 terminal error finish chunk）：真实组装器
  每份恰得 1 个 tool-call、`finish.kind='tool-calls'`、`replayState===undefined`；
- catch 形态（直接 throw）在真实组装器上也补丁成功（额外 2125 用例）；
- untouched 普通流组装后 `replayState` deep-equal 原值。

### 安装/接线验证

`plugin_manager`：

1. `set_bundle @goodandready/dsh-dsml-artifact-guard enabled=false` →
   `changed:true, application:"applied"`；
2. `install_bundle target="<repo>"` →
   `stage:"enable", changed:true, application:"applied", bundle:"dsh-dsml-shield", version:"0.1.0"`。

随后：

- profile `package.json`：dependencies 含 `"dsh-dsml-shield":"link:<repo>"`；
  `dsh.profile.bundles` 含 `dsh-dsml-shield`，不含 artifact-guard；
- bundle 列表：`dsh-dsml-shield` enabled=true/installed=true/source=link；artifact-guard
  enabled=false/installed=true；
- `list_plugins` offset 225：`include:dsml-shield`，`enabled:true, fiberPhase:"active", patchId:"dsml-shield"`；
- `Config.listConfigs(name="dsh-dsml-shield")` → `include:dsml-shield`，`status:"unsupported"`（手写
  Standard Schema 不受只读检视器支持，但 `packageDir` 可解析、插件 active）；entry 查询同。
- 安装返回的唯一 warning 是原有 `llm-deepseek` 配置 `imageMaxBytes` 过时，与技能/加载无关。

### 未做/未证实

- 没有在当前真实会话里故意让模型产生一次 DSML 泄漏来做线上故障注入；所以“真实 provider
  故障中一定挽救”依赖夹具+真实组装器+真实接缝的测试证据，不是活体故障验收。
  根因（provider/网关协议错位）必须 provider 侧修。
- 没有用浏览器截图核验插件管理器中的本地化标题/图标/detail 渲染；已校验 locale JSON、
  SVG 字节、exports 和 `files`。若 UI 渲染与预期不符，属于展示层回退，不影响 Host 行为。
- 没有做历史 surfaceOp 遮蔽、fork brief、telemetry JSONL、模型/工具白名单 UI；
  历史冻结请求仍指向旧坏块，必要时新开会话。

## 10. 风险与使用建议

- 恢复出的调用会真实执行（尤其 `run_code`），副作用同模型原生调用；严格解析 +
  MarkdownContext 保护 + 当前 tools schema 校验是防误执行的三道闸。
- `DSML` 标记出现在引用语境/代码示例时故意保留；若模型把真正想要的调用包在代码围栏里，
  不会执行，只能依赖 turn-guard 纠正或人工。
- `INVALID_TOOL_ARGUMENTS` 的手工修复对真实网关损坏有效；如果网关丢掉的是代码尾部而不是
  DSML 边界，repair 会失败并保持宿主原 retry。
- 不启用 `artifact-guard` 的同时也不要用其他会先改 `text-delta`/`reasoning-delta` 的
  guard；若将来必须叠装，需把它们的清洗合并进同一个 stream 所有者或者先合流再分流。
- 配置路径只有 bundle patch / 插件管理器；无 Web 设置表单（`Config.status unsupported`）。

## 11. 0.2.0：0.3.0-rc.4、向下兼容与 dsh-tui（2026-12-19）

### 11.1 实际环境与版本

- 当前 Desktop 运行版本：`Runtime.getVersion` → **0.3.0-rc.4**。
- dsh-tui：内置 `dsh-tui update` 已把 **launcher 0.21.3 / profile 0.21.3** 对齐，
  全局 DSH engine 从 `0.2.1-rc.5` 升到 **`0.2.2-rc.5`**；`dsh-tui doctor` 全项 ✓。
  2026-12-11 启动的旧 TUI 进程仍在内存里跑 0.20.2（没有终止用户的交互进程），
  重启 `dsh-tui` 后才会加载新版本与 shield。
- 插件 manifest：`version` `0.1.0` → **`0.2.0`**；`engines.dsh`
  `>=0.3.0-rc.3 <0.4.0-0` → **`>=0.2.1-rc.5 <0.4.0-0`**。
  该区间覆盖 0.2.1-rc.5、更新后的 0.2.2-rc.5、0.3.0-rc.2/rc.3/rc.4；未来 0.3.x
  在区间内但未逐版本实测，不能把 semver 允许等同于行为验证。

### 11.2 源码核对结果

在真实 `app.asar` 的 0.3.0-rc.4 上重读源码，并对 0.3.0-rc.3 解包快照做逐文件
SHA-256 比较：

- **0.3.0-rc.4 ≡ 0.3.0-rc.3**（以下 11 文件均 SAME）：
  `dsh-llm/lib/index.js`、`dsh-llm/lib/types/{assembler,error,retry-policy,message}.js`、
  `dsh-agent-loop/lib/index.js`、`dsh-agent/lib/index.js`、`dsh-llm-pi-ai/lib/index.js`、
  `dsh-llm-deepseek/lib/index.js`、`dsh-llm-retry/lib/index.js`、
  `dsh-session-format-v3-to-v4/lib/index.js`。所以原 rc.3 的 `turn-stopping`、
  adapter error 转 finish、BlockAssembler、replayState 行为在 rc.4 原样成立。
- **0.3.0-rc.2**：从 npm 安装 `@deepseek-ai/dsh-llm@0.3.0-rc.2`，其 `lib/index.js`、
  `lib/types/assembler.js`、`error.js`、`retry-policy.js`、`message.js` 与 rc.3/rc.4
  也逐字节相同。兼容矩阵用真实的 rc.2 `BlockAssembler` 验证。
- **0.2.1-rc.5 / 0.2.2-rc.5（TUI 旧线）**：`dsh-llm/lib/types/assembler.js` 的 SHA-256
  `35A4754AB854055942B9142934C595C3E6358A717947DAA2D8D89847AEF988F7`
  与 0.3.0-rc.2/rc.3/rc.4 相同。turn-stopping + `inject` 仍在
  （0.2.2 `dsh-agent-loop/lib/index.js:585-587, 803-811, 896, 936-971`）。
- **唯一实质差异**：旧线把 invalid completed tool arguments 报成
  **`MALFORMED_RESPONSE`**（0.2.1-rc.5 / 0.2.2-rc.5：
  `dsh-llm-pi-ai/lib/index.js:1646-1667`；`dsh-llm-deepseek/lib/index.js:2074-2082`/
  2080；`dsh-llm/lib/index.js:2513-2522` 仍把它转成终态 error finish chunk）。
  `0.2.3-alpha.2` 起因才改为 `INVALID_TOOL_ARGUMENTS`。旧 line 的默认重试表也不含
  `INVALID_TOOL_ARGUMENTS`/`MALFORMED_RESPONSE`，所以修复仍应发生在 stream 层。
- **dsh-tui 0.21.3 自身**：其 `lib/bundle/dsh-adapter/plugin.js:6709-6725` 的
  `llm/stream` 仅捕获 options 并 `return next()`（debug prompt）；`chunk-*.js`
  的 `llm/stream` 只对 `options.purpose === 'compaction'` 包装进度；
  `extensions-*.js:2313-2328` 同样只 `purpose === 'compaction'`。shield 对任意
  `options.purpose` 直接 `next()`，所以没有 chunk 归属/顺序冲突。

### 11.3 代码改动

`lib/stream.js` 仅新增：

```js
const TOOL_ARGUMENT_FAILURE_CODES = new Set(['INVALID_TOOL_ARGUMENTS', 'MALFORMED_RESPONSE']);
function isToolArgumentFailureCode(code) {
  return TOOL_ARGUMENT_FAILURE_CODES.has(code);
}
```

并在 finish error chunk 入口与 `try/catch` 入口用它代替原来的
`=== 'INVALID_TOOL_ARGUMENTS'`。`MALFORMED_RESPONSE` **不是无条件吞掉**：只有
`tryRepairOpenCalls()` 找到仍未闭合、带 id/name 的 tool-call，参数通过原
DSML 解析 + Ajv schema 校验，才补 block-end+finish{tool-calls}；否则原 finish/异常
原样返回。README §8 与 §6 已给出两种错误码与代码骨架。

### 11.4 兼容矩阵测试

测试夹具：`<compat-root>/llm-<version>/node_modules/@deepseek-ai/dsh-llm`，
版本 **0.2.1-rc.5、0.2.2-rc.5、0.3.0-rc.2、0.3.0-rc.3、0.3.0-rc.4**（每版 npm
安装真实 `@deepseek-ai/dsh-llm`，非 mock）。`test/compat-matrix.test.mjs` 对每版用
真实 `BlockAssembler` 跑：

1. reasoning DSML（`||DSML||`）→ tool-call + drop replayState；
2. `text_2236` lenient → text 前缀干净 + code 251/timeoutMs 10000；
3. 4 个 invalid args：0.2.x 使用 `MALFORMED_RESPONSE` finish，0.3.x 使用
   `INVALID_TOOL_ARGUMENTS` finish，全部产出合法 tool-call；
4. untouched stream 保留 replayState。

最终结果（Node v26.13.0）：

- `npm test`：**95 total / 87 pass / 0 fail / 8 skip**；8 skip 是 plain Node 读不到
  `app.asar` 的 DSH runtime 用例（按设计）；其中 87 包含 5×4 个真实
  BlockAssembler matrix、legacy `MALFORMED_RESPONSE` 3 个新单测、原有所有单测。
- `npm run test:runtime`：用 `ELECTRON_RUN_AS_NODE=1` 启动 DSH Electron，加载运行中的
  **0.3.0-rc.4 `app.asar`** `dsh-llm/lib/types/assembler.js`：**8 pass / 0 fail**。
- 合计去重后的 **95** 个测试全部通过（87 个 plain Node + 8 个 Electron/ASAR）。

### 11.5 安装状态与待重启项

- Desktop：`list_bundles` 为 `dsh-dsml-shield@0.2.0 enabled:true, source:link`，
  artifact-guard `enabled:false`；`list_plugins` 的 `include:dsml-shield`
  仍 `fiberPhase:"active"`。README Config `status:"unsupported"` 的性质不变。
- dsh-tui：`dsh plugin --profile dsh-tui add "<repo>"` 成功（exit 0）；
  TUI profile package.json dependencies 有 link，bundles 加入 `dsh-dsml-shield`；
  `cordis.patch.yml` 仍 `[]`；`dsh --profile dsh-tui --dump-config` 有
  `id: dsml-shield` 完整配置；`dsh-tui safe` 列出第三方依赖；profile 备份在
  仓库外的本地安装状态目录。
- **未证实**：TUI 的旧进程重启后实际加载新插件后的活体 render/active 状态；
  当前只能以实际 0.2.2 BlockAssembler matrix、0.2.x 源码接缝与 composed profile
  证明兼容。没有再做真实 provider DSML 活体故障注入；图标/本地化 UI 渲染亦未截图。
