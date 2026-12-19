# dsh-dsml-shield

**一个 `llm/stream` 所有者，覆盖 DeepSeek DSML 的三条泄漏通道，并在恢复失败时做有界自愈。**

版本 `0.2.0`，MIT。兼容 **DeepSeek Harness `>=0.2.1-rc.5 <0.4.0-0`**：
`engines.dsh = ">=0.2.1-rc.5 <0.4.0-0"`。已用真实 `BlockAssembler` 验过
`0.2.1-rc.5`、`0.2.2-rc.5`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4` 五个版本；
运行中的 Desktop 是 `0.3.0-rc.4`，`dsh-tui 0.21.3` 当前引擎是 `0.2.2-rc.5`。

> **不要与 `@goodandready/dsh-dsml-artifact-guard` 叠装。**
> 两者都拥有 `llm/stream` 的 `text-delta`。artifact-guard 0.2.26 只认单竖线、只改 text，
> 并会在更早的 waterfall 层删掉孤立单竖线闭合标签，使后面的 shield 看不到原始畸形以做
> 严格/lenient 解析。上线 shield 前必须禁用 artifact-guard（本机桌面 profile 已禁用）。

### 0.2.0 兼容性摘要（2026-12-19）

- **0.3.0-rc.4**：`dsh-llm`、`dsh-agent-loop`、`dsh-agent`、`dsh-llm-pi-ai`、
  `dsh-llm-deepseek`、`dsh-llm-retry`、`dsh-session-format-v3-to-v4` 的 11 个关键
  源文件与 `0.3.0-rc.3` 快照 **SHA-256 全部相同**；同一份插件代码直接使用。
- **向下兼容**：`0.3.0-rc.2`/`rc.3`/`rc.4` 的 `dsh-llm` 五个关键文件也相同。
  `0.2.1-rc.5` 与 `0.2.2-rc.5` 的 `BlockAssembler` 也与新版逐字节相同。
- **旧错误码**：`0.2.1-rc.5`/`0.2.2-rc.5` 把无效 tool arguments 报为
  `MALFORMED_RESPONSE`（`0.2.3-alpha.2` 才改为 `INVALID_TOOL_ARGUMENTS`）。0.2.0
  在 **同一个修复闸门** 下同时接受两种 code：必须有未闭合的具名 tool-call、参数含
  DSML、arg-repair 成功且通过当前 schema；普通 `MALFORMED_RESPONSE` 原样透传。
- **dsh-tui**：`dsh-tui` profile 已更新到 0.21.3，launcher/profile 对齐，全局引擎
  0.2.2-rc.5；shield 也已安装到该 profile。TUI 自己的 `llm/stream` 监听只用于
  debug-prompt 捕获（只观察 options，仍 `next()`）和 `purpose:'compaction'` 的进度
  wrapper；shield 跳过所有 `purpose` 请求，因此不与这两类监听争抢 chunk。

## 1. 为什么是新插件

早期一次故障会话的复盘有三类独立损坏：89 条 assistant 消息把 DSML 写在
`reasoning`、11 条写在可见 `text`、4 次工具参数在 JSON 中途被 DSML 截断而得到
`INVALID_TOOL_ARGUMENTS`。现有插件各缺一块：

| 现有实现 | reasoning 恢复 | `tool-call-delta` 参数修复 | text 清理 | 自愈 |
| --- | --- | --- | --- | --- |
| `dsh-dsml-artifact-guard` 0.2.26 | 否 | 否 | 只清单竖线/孤儿闭合，balanced 开闭保留 | 否 |
| `dsh-llm-sub2api-dsml` 0.2.1-rc.5.1 | 严格 DSML 可恢复 | 否 | 有限（orphan） | 否 |
| `dsh-dsml-guard` 0.1.13 | 否，只看 text-delta | 否 | 是 | 否 |
| `dsh-tool-call-leak-fix` 0.5.1 | 否 | 否 | 否 | 有（另一套协议） |
| **dsh-dsml-shield 0.2.0** | **严格 + lenient** | **是（异常与终态 error finish 两种形态；兼容旧/新 code）** | **是（受保护上下文除外）** | **是（最多 1–2 次）** |

基底是 [Nicolas-One/dsh-llm-sub2api-dsml](https://github.com/Nicolas-One/dsh-llm-sub2api-dsml)
的 MIT 代码（commit `20973c9e76bd0df585c5784d29717c8a8109b6ce`）；逐文件的修改与
署名在 [NOTICE.md](NOTICE.md) 和 [docs/DESIGN.md](docs/DESIGN.md)。

## 2. 行为矩阵

所有分支只在 `options.model` 匹配 `modelPattern`（默认不区分大小写匹配 `deepseek`）
且**没有 `options.purpose`** 时进入；辅助请求、其他模型、`enabled:false` 原样通过。
普通流不改写，直接返回上游 chunk（包括 `replayState`）。

| 看到的流 | shield 的输出 | 是否执行调用 | replayState |
| --- | --- | --- | --- |
| 行首、非代码/引用/示例语境的完整合法 DSML（reasoning 或 text） | 清掉 DSML 的权威 `block-end` → 原生 `block-start` / `tool-call-delta` / `block-end` → `finish{kind:'tool-calls'}` | 是，交给宿主原有工具执行链 | **丢弃** |
| `text_2236` 式畸形（缺 `<`、缺 `/`、无名闭合、`</marker parameter name=...>`） | 严格失败 → lenient 恢复 → 同上；text 只留 DSML 前的干净前缀 | 是，仍须 Ajv schema 通过 | **丢弃** |
| 真实 `0.3.0-rc.2+` 的 `INVALID_TOOL_ARGUMENTS` finish error chunk | 为未闭合 tool-call 补权威 `block-end`（修复后的 JSON）→ `finish{kind:'tool-calls'}` | 是，由原工具链执行 | **丢弃**（没有可用的上游 replayState） |
| `0.2.1-rc.5`/`0.2.2-rc.5` 的 **legacy** `MALFORMED_RESPONSE` finish error chunk | 同一个修复闸门；仅在未闭合 tool-call 的参数确为 DSML 损坏且修复/校验成功时补 block-end+finish | 仅通过闸门时 | **丢弃** |
| 直接抛到插件的 `INVALID_TOOL_ARGUMENTS` 或 legacy `MALFORMED_RESPONSE` 异常 | 同上，在 catch 内补 block-end + finish；修不了则原样抛原错误 | 仅在**所有**未闭合调用都能修复且通过校验时 | **丢弃** |
| 未闭合、schema 不通过或未知工具的 DSML | 隐藏 DSML，只保留可见正文；产出/保留干净的正常 finish（通常 `stop`）并记录 incident | 否 | **丢弃** |
| 孤立闭合/DSML 标签，仍有可见正文 | 去掉标签，保留干净正文；finish 正常结束并记录 incident | 否 | **丢弃** |
| 孤立标签清理后无可见正文、无原生调用 | `finish{kind:'error', failure.code:'EMPTY_RESPONSE'}`（宿主的默认可重试错误）并记 incident | 否 | **丢弃** |
| 代码块、行内代码、引用、缩进块、明确说“示例/语法/下表…”的段 | 原样保留，绝不执行 | 否 | 保留 |

DSML 恢复成功后立即 `finish{kind:'tool-calls'}` 并返回，不再等待上游后续块；
这是参考实现的行为，代价是同一 attempt 后面的 `usage` 不会进入输出。

## 3. markers（单/双竖线，全角/ASCII）

规范字面量在 [lib/markers.js](lib/markers.js)：

```text
｜DSML｜    ｜｜DSML｜｜    |DSML|    ||DSML||
```

实际匹配文法宽于这四个字面量：

```regex
(?:[｜|]{1,2}[ \t]*DSML[ \t]*[｜|]{1,2})
```

即每边 1–2 根竖线，全角 `｜` 或 ASCII `|` 可混用；`DSML` 两侧可有水平空白
（如 `| DSML |` 或 `｜||DSML|｜`）。三根及以上竖线不匹配，裸 `DSML` 也不匹配。
**不要把裸 marker 直接拼到正则分组里**：ASCII `|` 在字符类内是字面量，在字符类外
必须转义；本插件只用 `[｜|]` 或 `escape` 后的字面量。

## 4. chunk 状态机

### 4.1 每个 text / reasoning block index

```text
normal ──('<', 行首, 未受 MarkdownContext 保护)──▶ probe
probe  ──完整 `<marker calls|tool_calls|function_calls>`──▶ capture
probe  ──不可能是 DSML 开头──▶ 吐出 pending 原文，回 normal
capture ──未见闭合 root──▶ 继续攒；超 maxBufferChars 则失败关闭
capture ──见到 root 闭合──▶ completed
completed ──原生 tool-call 尚未出现且未 abort──▶ commit
```

`commit` 先 strict `parseDsml`，失败再 `parseLenientDsml`；二者都做当前
`options.tools` 的 `findTool` 与 Ajv 校验。成功则：

1. `block-end{type: text|reasoning, text: 干净可见文本}`；
2. 每个调用分配 `index = ++maxIndex`、`id = call_dsml_<uuid>`，依次
   `block-start(blockType:'tool-call')`、`tool-call-delta`、`block-end`；
3. `finish{kind:'tool-calls'}`，**不带 replayState**，然后返回。

失败则只止于干净 `block-end` + `finish{kind:'stop'}` 并上报 incident，让
`turn-stopping` 自愈。若流里已经见过**原生 tool-call**（`native=true`），不合成
第二个调用；只清掉泄漏的文本，避免重复执行。

每个 `block-end(text|reasoning)` 的 `block.text` 是权威值：会重新独立跑一次
`DsmlTextBuffer → OrphanDsmlSuffixBuffer`，与已发出的 delta 保持前缀一致，并让
`BlockAssembler` 最终采纳清理后的块。若已发出的文本不可能回退，则仍以权威
block-end 作为落盘值。

### 4.2 每个原生 tool-call index

```text
(block-start 或首条 delta) new
  ──tool-call-delta*──▶ streaming（累加 id/name/args）
  ──block-end──▶ closed（arguments 合法则原样；非法且含 DSML 时先尝试修复）
  ──finish{error, failure.code:'INVALID_TOOL_ARGUMENTS'}──▶ repairable
  ──直接抛出的异常（code:'INVALID_TOOL_ARGUMENTS'）──▶ 同一修复分支
  ──任一未闭合调用修复/校验失败──▶ 全部不补，原错误照旧交给宿主
```

顶层还维护 `maxIndex`（合成 index 永远大于已见 index）、`native`、`changed`、
`captureSize`。`changed=true` 时，任何后续正常 `finish` 也去掉 `replayState`；
未改动的流原样透传。所有块按到达顺序进入宿主
`BlockAssembler.push`，其 `block-end` 是“first close wins”。因此：

- 修 tool-arg 时**只补 block-end，不重发 block-start / tool-call-delta**；
- 恢复 DSML 时用新的 index，且提供一致的 start/delta/end；
- 改写后不能用上游的 replay 游标/签名。

## 5. 参数修复（原型的 4/4，并补回被原型漏掉的 `description`）

> 对话夹具已脱敏：`fixtures/` 中的 reasoning / text / invalid 片段，其正文、代码与
> description 均为通用合成示例；保留的只是 DSML 损坏形态、参数键结构与测试约束。
> 原始会话内容不在工作树或公开历史中。

[lib/arg-repair.js](lib/arg-repair.js) 的 `repairDsmlContaminatedArgs(raw, toolName, tools)`：

1. 找第一个 DSML marker；无 marker 失败关闭。
2. `prefix = raw.slice(0, marker.index)`，依次尝试 `prefix+'"}'`、`prefix+'" }'`、
   `prefix+'"},'`、`prefix` 做 `JSON.parse`；取第一个对象。
3. 若 `base.code` 是字符串，剥掉 DSML 标签、清理行尾空白并 `trimEnd()`。
4. 复制 tail，解 `\"` 与 `\n`，再给缺 `<` 的 marker 补 `<`（负向后看不允许
   `<` 或 `/` 前文，避免把 `</marker>` 改成 `</<marker>`）。
5. 令牌状态机枚举 `<marker parameter name=... string=...>value</marker ...>`；
   `string="true"`（或 schema 的 string 字段）保留原字符串，否则数字/JSON 值。
   带属性的 `</marker parameter name=...>` 在真实故障里是“被多写了一个 `/` 的
   开标签”，按开标签处理——这是修正交接原型 4/4 输出的关键。
6. `{...base, ...additions}` 合并，检查不含残留 DSML marker，按当前 `options.tools`
   的 `parameters` 用 Ajv 校验；失败返回 `{ok:false, why}`。

测试断言（`fixtures/invalid_*_args.txt`，均 JSON 合法、code 可在
`new vm.Script('(async()=>{ ... })')` 下解析、code 内无 `DSML`）：

| fixture | keys | codeLen | description | timeoutMs |
| --- | --- | ---: | --- | ---: |
| 2125 | code, description | 130 | Check the sample ledger totals before generating the report | — |
| 3341 | code, description, timeoutMs | 342 | Inspect missing quantity rows in the sample inventory export | 10000 |
| 3448 | code, description, timeoutMs | 433 | Resume the sample export, patch its config parser, and recheck output | 60000 |
| 3451 | code, description, timeoutMs | 436 | Fix the missing summary category and verify the sample totals | 60000 |

> 交接 §4.3 的原型对 3448 只报 `code,timeoutMs`，因为它的校验只查“未知 key /
> 类型”，没有查 `required`；真实 `tools.json` 要求 `description`。本插件按错误
> token 的语义补回 `description`，所以 3448 的输出比旧表多一个必需字段。

## 6. catch 后补 block-end + finish 的代码骨架

`0.3.0-rc.2+` 中，**适配器抛出的异常先在 `LlmRuntime.adapterStream()` 被转成
终态 `finish{kind:'error'}` chunk**（见 §8 源码行号），所以插件有两条等价路径。
下面用 `isToolArgFailureCode()` 同时接受 `0.3.x` 的 `INVALID_TOOL_ARGUMENTS` 与
`0.2.1-rc.5`/`0.2.2-rc.5` 的 legacy `MALFORMED_RESPONSE`：

```js
const TOOL_ARGUMENT_FAILURE_CODES = new Set(['INVALID_TOOL_ARGUMENTS', 'MALFORMED_RESPONSE']);
const isToolArgFailureCode = (code) => TOOL_ARGUMENT_FAILURE_CODES.has(code);
```

```js
// 1) finish 已把失败做成 chunk：实际 runtime 的主路径
if (chunk.type === 'finish'
    && chunk.reason.kind === 'error'
    && isToolArgFailureCode(chunk.reason.failure?.code)) {
  const open = [...toolCalls.values()].filter((call) => !call.closed);
  const repaired = open.map((call) => ({
    call,
    result: repairDsmlContaminatedArgs(call.args, call.name, options.tools),
  }));
  if (open.length > 0 && repaired.every(({ call, result }) =>
        call.id && call.name && result.ok)) {
    for (const { call, result } of repaired) {
      call.closed = true;
      yield {
        type: 'block-end', index: call.index,
        block: { type: 'tool-call', id: call.id, name: call.name,
                 arguments: JSON.stringify(result.args) },
      };
    }
    // 修复后旧 replayState 一律无效；这里新建的 finish 不带它。
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
    return;
  }
}
```

```js
// 2) 直接抛出的 INVALID_TOOL_ARGUMENTS：保留给早期/自定义 adapter 路径
try {
  for await (const chunk of source) { /* ... */ }
} catch (err) {
  if (isToolArgFailureCode(err?.code)
      && config.repairToolCallArguments) {
    const open = [...toolCalls.values()].filter((call) => !call.closed);
    const repaired = open.map((call) => ({
      call,
      result: repairDsmlContaminatedArgs(call.args, call.name, options.tools),
    }));
    if (open.length > 0 && repaired.every(({ call, result }) =>
          call.id && call.name && result.ok)) {
      for (const { call, result } of repaired) {
        call.closed = true;
        yield {
          type: 'block-end', index: call.index,
          block: { type: 'tool-call', id: call.id, name: call.name,
                   arguments: JSON.stringify(result.args) },
        };
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
  }
  throw err; // 修不了就保持宿主原来的 retry / error 行为
}
```

**为什么只补 block-end+finish 就够**：`BlockAssembler.push` 在 `block-end` 时把
`chunk.block` 原样采纳为权威块（`partial.block = chunk.block`，first close wins），
所以已有 block-start/delta 的 index 被补上合法 arguments 后，`blocks()` 直接返回
这个合法工具调用；finish 设为 `tool-calls` 后宿主按正常工具链执行。重发 delta
反而会重复累加字符串。

## 7. 为什么 `replayState` 必须丢弃

`BlockAssembler.push` 在 `finish` 时保存 `_replayState`；`assembled()` 仅在
`replayState.blocks` 与所有块数一致时才保留它。我们：

- 合成新 tool-call（新增 block）后，原上游 replay envelope 的块数组不再对应；
- 改写 text/reasoning 的 block-end 或去掉 DSML 后，上游签名/历史摘要已失配；
- tool-arg 修复是在 provider 抛错/finish error 后合成块，本来就没有可用的签名。

因此**每条改写路径产出的 finish 都不带 replayState**（从 chunk 上先解构丢弃；合成
finish 直接不带）。只有完全未改动的普通流原样保留。真实 `BlockAssembler` 测试也
断言了这一点（见 §9）。

## 8. 源码行号依据（0.3.0-rc.4 实测，向下覆盖 0.3.0-rc.2+ 与 0.2.x）

以下行号已直接在已安装 DSH **0.3.0-rc.4** 的
`app.asar/dsh/node_modules/@deepseek-ai/` 文件中核对。表中的 `dsh-llm` 五个关键文件在 0.3.0-rc.2/rc.3/rc.4
逐字节相同；其余 `dsh-agent-loop`/`dsh-agent` 行号是 rc.3/rc.4 实读，而这两版这
些文件也逐字节相同：

| 文件与行 | 事实 |
| --- | --- |
| `dsh-llm/lib/index.js:2452-2456` | `streamWithRegistration()` 以 `ctx.waterfall(this, "llm/stream", options, () => this.adapterStream(...))` 调度；listener 拿到的是 `adapterStream` 的迭代器 |
| `dsh-llm/lib/index.js:2408-2432` | `adapterStream()` 捕获 adapter 构造/迭代错误，`yield adapterFailureChunk(error, signal); return;` —— **不是把 throw 抛给 middleware** |
| `dsh-llm/lib/index.js:2461-2472` | `adapterFailureChunk()` 返回 `{type:'finish', reason:{kind:'error', failure}}`（或 aborted），所以 `INVALID_TOOL_ARGUMENTS` 作为 `finish.reason.failure.code` 到达 `llm/stream` |
| `dsh-llm-pi-ai/lib/index.js:1794-1815` | `toolcall_end` 有 `argumentsError` 时**不 yield tool-call block-end**；`done` 时先 yield usage，再 throw `LlmError(..., "INVALID_TOOL_ARGUMENTS")` |
| `dsh-llm-deepseek/lib/index.js:2043-2051` | complete tool args 非 JSON object 时 throw `INVALID_TOOL_ARGUMENTS` |
| `dsh-llm/lib/types/assembler.js:33-83` | `push`：delta 累加、block-end 采纳 `chunk.block`（L64-72，first close wins）、finish 保存 reason 与 replayState（L77-80） |
| `dsh-llm/lib/types/assembler.js:121-137` | replay 仅在与块数对齐时保留；`blocks()` 用权威 block-end 或 delta 组装（L145-146） |
| `dsh-agent-loop/lib/index.js:892-895` | 每个上游 chunk 被 `live.push(chunk)`，即同进入 `AssistantStreamAttempt.assembler` |
| `dsh-agent-loop/lib/index.js:933-950` | `finish.kind==='error'` 先落 `assistant/attempt`，走 `agent/request-error`（llm-retry 决定是否重试）或 `LlmError.fromFailure` 抛出 —— **不会进入 turn-stopping** |
| `dsh-agent-loop/lib/index.js:952-969` | `assistant/message` 的 content 来自 `live.blocks()`；`toolCalls.length===0` 时直接 return `{kind:'completed'}`（静默空转的根因） |
| `dsh-agent-loop/lib/index.js:804-812` | 只有 `turnEnds && inbox.nextStep.length===0` 才 dispatch `agent/turn-stopping`；dispatch 后若 `inject` 令 `nextStep.length>0`，不 break，`target='next-step'` 继续同一 turn |
| `dsh-agent-loop/lib/index.js:605-613` | `followup`→next-turn+wake，`steer`→next-step+wake，`inject`→next-step**不唤醒**；在 turn-stopping 中 `inject` 正是让已结束的 step 继续 |
| `dsh-agent/lib/index.js:386-416` | `agentEvents.serial('agent/turn-stopping', {turn,signal})` 自动把 `agent` 合并进 payload，所以 listener 可直接 `payload.agent.inject(...)` |
| `dsh-llm/lib/types/retry-policy.js:12-23` | 默认最多重试 5 次；默认可重试码含 `EMPTY_RESPONSE`、`INVALID_TOOL_ARGUMENTS` 等，**不含** `DSML_INVALID_CALL` |
| `dsh-llm/lib/types/error.js:45-48, 90` | `INVALID_TOOL_ARGUMENTS` 是 retryChoice；`EMPTY_RESPONSE_CODE === 'EMPTY_RESPONSE'`（本插件字面使用，避免从 asar 做运行时 import） |
| `dsh-session-format-v3-to-v4/lib/index.js:122-137` | v4 消息 source kind 必须是非空、且不能是已退休的 `'plugin'`；`runtime-context` 是生产者自有的合法 kind（本插件注入用） |

**跨版本兼容证据（0.2.0 新增）**

1. **0.3.0-rc.4 ≡ 0.3.0-rc.3（关键核心）**：对 `dsh-llm`(index/assembler/error/
   retry-policy/message)、`dsh-agent-loop`、`dsh-agent`、`dsh-llm-pi-ai`、
   `dsh-llm-deepseek`、`dsh-llm-retry`、`dsh-session-format-v3-to-v4` 共 11 个文件
   做 SHA-256 比较，全部 `SAME`。因此 rc.3 的接缝结论/测试对 rc.4 仍成立。
2. **0.3.0-rc.2**：从 npm 安装的 `@deepseek-ai/dsh-llm@0.3.0-rc.2` 与 rc.3 的
   `lib/index.js`、`lib/types/assembler.js`、`error.js`、`retry-policy.js`、
   `message.js` 也完全相同；用真实 `BlockAssembler` 跑了 4 项兼容测试。
3. **0.2.1-rc.5 / 0.2.2-rc.5（TUI 旧线）**：
   - `dsh-llm/lib/types/assembler.js`（SHA-256
     `35A4754AB854055942B9142934C595C3E6358A717947DAA2D8D89847AEF988F7`）与
     0.3.0-rc.2/rc.3/rc.4 相同：delta 累加、block-end 权威覆盖、replay 游标逻辑
     无需分支。
   - `dsh-llm-pi-ai/lib/index.js:1646-1667`：`argumentsError` 时不 yield
     block-end，`done` 时 throw `MALFORMED_RESPONSE`（不是 `INVALID_TOOL_ARGUMENTS`）。
   - `dsh-llm-deepseek/lib/index.js:2074-2082`（0.2.1）/ line 2080（0.2.2）：
     invalid tool JSON → `malformed(...)` → `MALFORMED_RESPONSE`。
   - `dsh-llm/lib/index.js:2513-2522`：`adapterFailureChunk()` 仍把 adapter 异常
     变成终态 `finish{kind:'error', failure}`；failure.code 保留 `MALFORMED_RESPONSE`。
   - turn 自愈接缝仍在：0.2.2 `dsh-agent-loop/lib/index.js:585-587` 的
     `inject(input)` 入 `next-step`；L803-811 的 turn-stopping 后检查 inbox；
     L896 `live.push`、L936-971 finish error / toolCalls 判空；`agentEvents` 仍把
     `agent` 合并进 serial payload（0.2.2 `dsh-agent`）。
4. **dsh-tui 0.21.3 自身不冲突**：其 `llm/stream` 监听只有 debug-prompt 的 options
   捕获（无条件 `next()`）与 `purpose:'compaction'` 的进度 wrapper。shield 对任意
   `options.purpose` 直接 `next()`，因此不会触碰 compaction/标题/摘要请求的 chunk。

**交接里两处与源码不符、已在本实现修正：**

1. 交接 §3 说 adapter 外层会把 `INVALID_TOOL_ARGUMENTS` 直接 rethrow 给
   `llm/stream` wrapper；实际 L2423-2426 先转成终态 error finish chunk。只包
   `try/catch` 会在真实 runtime 漏掉 4 个夹具；本插件同时处理两种形态。
2. 交接 §4.2 建议解析失败时直接产 `finish{kind:'error', DSML_INVALID_CALL}`；该
   code 不在默认可重试表，且 error finish 在 L934-950 进入 `agent/request-error/
   LlmError.fromFailure`，**不调用 `agent/turn-stopping`**，自愈永远不会跑。
   本插件对“清理后能正常结束”的未恢复 DSML 保留干净的成功 finish（通常 `stop`）
   并把 incident 交给 turn-guard；只有清完完全没有可见正文且无原生调用时才发
   可重试的 `EMPTY_RESPONSE`。

## 9. turn-guard：有界、不唤醒的自愈

[lib/turn-guard.js](lib/turn-guard.js)：

1. `llm/stream` 的 `onIncident` 以 `options.sessionId` 记 `pending`（kind 只有
   `parse-rejected` / `unclosed` / `orphan-cleaned` / `orphan-empty` /
   `args-unrepaired` / `buffer-error` 这类类别，不存 `code` 内容）。
2. `session/event` 的 `assistant/message` 带 `tool-call` 或 `tool/call` → 清
   incident；`turn/start` / `turn/end` 清 incident 与计数。
3. `agent/turn-stopping`（serial）看到 pending 且当前 turn 的计数未到上限：
   - `agent.inject(pluginMessage(body, 'runtime-context'))`；消息 shape：
     `{id: randomUUID(), role:'user', content:[{type:'text',text}], source:{kind:'runtime-context'}}`。
     **不用 `source.kind:'plugin'`**（v4 格式会硬拒绝，见上表）。
   - 默认文案（可在 `correctionText` 替换）：`【DSML 纠正】上一步的 DSML 工具调用或参数泄漏没有被恢复为可执行的调用，因此没有执行。请立刻用原生工具调用重发刚才那次调用；不要把调用写成 DSML/XML 文本，不要复述整段思考，也不要声称已经完成。`
   - 默认 `maxCorrectionsPerTurn=1`；可配 `2`，第二次文案加“第二次、最后一次、只发一个调用”；
     配置归一化时夹紧到 **0–2**，绝不无限循环。`inject` 抛错也计入一次尝试。
   - 当前 turn 预算用尽、`agent.inject` 不存在、signal 已 abort 时不再注入。
4. 历史已冻结的请求（`llm/stream` 的 `options` 不可改）**不重写**；旧坏块仍可能
   被模型看到，必要时新开会话/压缩。这是有意的边界，不是本插件能修的历史补丁。

## 10. 文件地图与可配置项

```text
index.js               Host apply: sync llm/stream + session/event + turn-stopping wiring
lib/markers.js         canonical MARKERS 与宽 marker 文法
lib/parser.js          strict parseDsml + parseLenientDsml（都走 schema）
lib/schema.js          Ajv 校验、findTool、错误摘要
lib/text-buffer.js     DsmlTextBuffer（normal/probe/capture/completed）
lib/orphan-buffer.js   Residual DSML 标签过滤（保护 Markdown 上下文）
lib/markdown-context.js Nicolas 的上下文判定（原样，MIT 署名）
lib/tag-observer.js    未知标签类别观察（原样，MIT 署名）
lib/stream.js          shieldStream：三通道 + 两条 arg-repair 入口 + replayState 处理
lib/arg-repair.js      参数修复（4/4 + 3448 description 修复）
lib/turn-guard.js      incident 状态机 + agent.inject
lib/config.js          Config（手写 Standard Schema v1）+ 默认值/归一化
fixtures/              5 个 reasoning、text_2236、4 个 invalid args、tools.json
test/                  node:test（87 pass：unit + 5 版本 compat matrix；8 个 app.asar runtime 在 plain Node skip）
```

`Config` 是手写的 Standard Schema v1（无 schemastery 运行时依赖），所以
`Config.listConfigs` 报告 `status:"unsupported"` 是**只读检查器不能反射 schema**，
不等于插件未加载：本机运行时 `list_plugins` 显示 `include:dsml-shield`，
`enabled:true, fiberPhase:"active"`。配置项（`cordis.patch.yml` → `config`）：

| key | default | 说明 |
| --- | --- | --- |
| `enabled` | `true` | false 时 `apply` 不注册任何监听 |
| `modelPattern` | `deepseek` | 对 `options.model` 的不区分大小写正则（失败则按子串） |
| `maxBufferChars` | `1048576` | 每块/总 capture 上限，夹紧 1024–8388608；超限失败关闭 |
| `recoverToolCallsFromReasoning` | `true` | false 时仍然清理隐藏，但不合成调用并记 incident |
| `recoverToolCallsFromText` | `true` | 同上，text 通道 |
| `repairToolCallArguments` | `true` | 关闭则 `INVALID_TOOL_ARGUMENTS` 与 legacy `MALFORMED_RESPONSE` 的 error chunk/直接异常都原样交给宿主 |
| `sanitizeResidualMarkup` | `true` | 关闭则孤立 DSML 标签原样保留 |
| `selfHealOnSilentCompletion` | `true` | 是否在 turn-stopping 注入纠正 |
| `maxCorrectionsPerTurn` | `1` | 夹紧 0–2 |
| `correctionText` | `''` | 空则用内置中文文案；非空最长 2000，仅替换首条正文 |

## 11. 安装、验证与回滚

### 已执行的本机状态（2026-12-19，v0.2.0）

**Desktop profile（`desktop`）**

- 当前 DSH `0.3.0-rc.4`。`plugin_manager.list_bundles`：`dsh-dsml-shield` **0.2.0**，
  enabled/installed=true，source=`link:<repo>`；
  `@goodandready/dsh-dsml-artifact-guard` enabled=false、installed=true。
- `list_plugins`：`include:dsml-shield` = `enabled:true, fiberPhase:"active", patchId:"dsml-shield"`。
- 安装前 profile 的 `package.json`、`cordis.patch.yml` 已备份到仓库外的本地安装状态目录。

**dsh-tui profile（`dsh-tui`）**

- 已执行内置 `dsh-tui update`：**launcher 0.21.3 ≡ profile 0.21.3**，全局 DSH engine
  **0.2.2-rc.5**（从 0.2.1-rc.5 对齐而来）；`dsh-tui doctor` 全项 ✓。
  （更新日志写 `host-install close code 0`；PowerShell 管道因 npm stderr 给出非零
  shell 状态，最终以 `doctor`、版本和 npm ls 的磁盘状态为准。）
- 通过 `dsh plugin --profile dsh-tui add "<repo>"` 安装：
  dependencies 含 `"dsh-dsml-shield": "link:<repo>"`，bundle 列表变为
  `@deepseek-ai/dsh-base`、`@deepseek-harness-tui/dsh-tui`、`dsh-dsml-shield`；
  profile 的 `cordis.patch.yml` 保持 `[]` 不动。
- `dsh --profile dsh-tui --dump-config` 出现 `# == dsh-dsml-shield` / `id: dsml-shield` 行及
  完整 config；`dsh-tui safe` 列出 `dsh-dsml-shield (第三方)`。该 profile 没有
  artifact-guard。
- 安装前（TUI 更新后）的 profile 也已备份到本地安装状态目录。
- ⚠️ 2026-12-11 启动的旧 TUI 进程仍在内存里运行更新前的 0.20.2 代码；我没有终止该
  交互进程。**请退出并重新启动 `dsh-tui`**，新进程才会加载 0.21.3、DSH 0.2.2-rc.5
  与 dsh-dsml-shield。磁盘上的 launcher/profile/engine 已对齐。

### 从零安装 / 重装

1. 在工作区目录安装依赖：`npm install --ignore-scripts`（只有 `ajv@^8.20.0` 一个运行时依赖；`node --test` 需要 Node ≥22.19，实际 DSH Electron-as-Node 为 v24.22.3）。
2. **Desktop**：先禁用冲突 bundle（**务必在安装 shield 前**）：
   `plugin_manager(action="set_bundle", target="@goodandready/dsh-dsml-artifact-guard", enabled=false)`。
3. `plugin_manager(action="install_bundle", target="<repo>")`；不要把 `plugin_manager` 当 shell，**不要手改 profile 的 `package.json` / `cordis.patch.yml`**。
4. 验证 `list_bundles`：`dsh-dsml-shield` enabled true，artifact-guard false；`list_plugins`：`include:dsml-shield` active；`Config.listConfigs(name="dsh-dsml-shield")` 出现 `include:dsml-shield`（unsupported 是预期）。
5. **dsh-tui**：先 `dsh-tui update`（让 TUI、全局 DSH engine、launcher 对齐），再
   `dsh plugin --profile dsh-tui add "<repo>"`；重启 TUI 后
   用 `dsh-tui doctor`、`dsh-tui safe` 和 `dsh --profile dsh-tui --dump-config` 核对。
   若任一 profile 里有别的 `llm/stream` 文本清理器（尤其 artifact-guard），先禁用/卸载
   再装 shield。
6. 若要更新本插件代码：本机安装的是目录 junction，改完文件后让行重组合（Desktop 对
   `dsml-shield` 再 `set_plugin(enabled:true)`；TUI 重启即可重新加载）；改
   `package.json` 元数据/依赖则重装或重新加载。改 `cordis.patch.yml` 是改 bundle 源
   文件，不是改 profile 手工补丁。

### 回滚

1. `plugin_manager(action="set_bundle", target="dsh-dsml-shield", enabled=false)`（或 `remove_bundle` 移除）。
2. 若要回到安装前状态：`plugin_manager(action="set_bundle", target="@goodandready/dsh-dsml-artifact-guard", enabled=true)`；也可用上面的安装前备份对照。
3. TUI：`dsh plugin --profile dsh-tui remove dsh-dsml-shield`，然后重启 TUI；其 bundle
   列表会回到 base + TUI。TUI 更新本身的回退不在本插件内，由 TUI 的安装器/官方包管理；
   本插件不修改 TUI 应用本体。
4. 无数据迁移、无会话格式变更、不修改 DSH 本体；回滚只需关/移除 bundle。旧会话里的
   已落盘坏块不会因为回滚而被修复，新的尝试则会回到原宿主行为。

## 12. 测试与限制

```powershell
cd <repo>
npm test              # 95 total: 87 pass / 8 skip（8 app.asar 用例在 plain Node 读不了 asar）
npm run test:runtime  # 用 DSH Electron-as-Node 加载真实 0.3.0-rc.4 app.asar BlockAssembler：8/8 pass
```

- `test:runtime` 从 `DSH_INSTALL_DIR` 或 `DSH_NODE_EXECUTABLE` 定位本机 `app.asar`，
  不依赖写死的绝对路径。
- `npm test` 覆盖：markers/缓冲区/上下文保护、5 个 reasoning strict、text_2236 lenient、
  strict 未知工具/schema 拒绝、4 个 arg-repair + 语法检查、普通/DSML/清理/未闭合/
  `INVALID_TOOL_ARGUMENTS` 两种形态、legacy `MALFORMED_RESPONSE` 修复闸门、事件接线
  与 turn-guard 计数/清理/异常路径、**5 个真实 `BlockAssembler` 矩阵**。
- 兼容矩阵位于 `<compat-root>/llm-<version>/node_modules/@deepseek-ai/dsh-llm`，
  版本为 0.2.1-rc.5、0.2.2-rc.5、0.3.0-rc.2、0.3.0-rc.3、0.3.0-rc.4；每版跑
  reasoning recovery、text_2236 lenient、4 个修复夹具、untouched replayState。设
  `DSH_SHIELD_COMPAT_ROOT=<目录>` 可移动该矩阵；缺少某版本时测试显式 skip。
- `npm run test:runtime` 调用当前运行中安装的 `0.3.0-rc.4` `app.asar` 内部
  `@deepseek-ai/dsh-llm/lib/types/assembler.js`，验证恢复的 reasoning/text_2236 调用、
  4 个 `INVALID_TOOL_ARGUMENTS` 修复调用的组装、replayState 的保留/丢弃。
- **未做**：在真实对话中故意制造一次活的模型 DSML 泄漏来做线上故障注入；因此“新插件
  在真实 provider 故障中一定挽救成功”只由真实夹具 + 真实组装器/真实运行接缝证明，
  生产端根因仍需 provider 侧修。元数据/图标的实际 UI 渲染本次未用浏览器控制核验
  （资源 JSON/SVG 已校验，locale 已导出）。

MIT。设计细节、证据台账、测试输出与逐文件来源见 [docs/DESIGN.md](docs/DESIGN.md) 与 [NOTICE.md](NOTICE.md)。
