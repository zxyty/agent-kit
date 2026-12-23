# agent-kit

用来打造自己的 agent 的内核：一个 Node 进程里跑起完整的 agent 运行时（模型调用、工具、会话、沙箱、技能、子 agent、MCP、记忆），
你只需要给它起名字、写人设、加上自己的工具。

## 快速开始

```ts
import { createKit, defineTool } from '@zxyty/agent-kit'

const kit = await createKit({
  identity: { name: 'my-agent' },                       // 家目录 ~/.my-agent，环境变量前缀 MY_AGENT_
  persona: 'You are my-agent, running on the {{model}} model.',
  tools: [defineTool({ /* 你自己的工具 */ })],
})
const session = await kit.session({ cwd: process.cwd() })
session.on(event => { if (event.type === 'tool/call') console.log('·', event.data.name) })
const reply = await session.ask('这个目录里有什么？')
console.log(reply.text)                                  // 还有 status、usage、toolCalls、notes
await kit.close()
```

完整可运行的例子在 [examples/minimal](examples/minimal/index.ts)：

```sh
pnpm install && pnpm build
cd examples/minimal && DEEPSEEK_API_KEY=… pnpm start "东京现在几点？"
```

## 目录

| 路径 | 内容 |
| --- | --- |
| `packages/kit` | `@zxyty/agent-kit`：启动运行时、模型服务配置、会话 API |
| `packages/autopilot` | `@zxyty/agent-kit-autopilot`：在本地应答权限请求，危险命令直接拒绝，平常的工作不用等人 |
| `packages/memory` | `@zxyty/agent-kit-memory`：跨会话的项目记忆（模型自己用文件工具写笔记） |
| `packages/evidence` | `@zxyty/agent-kit-evidence`：一轮改了文件却没跑检查时，让模型补上验证或说明没有验证 |
| `packages/search` | `@zxyty/agent-kit-search`：`web_search` 跟随会话所用的服务（DeepSeek / Anthropic / OpenAI / Tavily） |
| `packages/remote` | `@zxyty/agent-kit-remote`：在另一台机器上工作（ssh、WSL 等）：文件和命令在那边，代理、模型密钥和会话记录留在本机，那边不用安装东西（需要 Python 3.6+） |
| `runtime/` | agent 运行时 |
| `examples/` | 示例 agent |

## 组装

`createKit(options)`（底层是 `start(options)`，返回运行时的根 context）：

| 选项 | 作用 |
| --- | --- |
| `identity` | `{ name, envPrefix?, home? }`：名字、环境变量前缀、家目录。也可以先调用 `configure()` |
| `persona` | 系统提示词第一行，`{{model}}` 会换成模型名 |
| `tools` | 自己的工具（`defineTool`），和内置工具并列 |
| `skillDirs` | 应用自带的技能目录（每个技能一个 `SKILL.md`） |
| `foreignSkills` | 是否同时读取 `.<name>/skills`、`.claude/skills`、`.cursor/skills`，默认读取 |
| `plugins` | `{ autopilot, memory, evidence, search }`：默认全部启用，设为 `false` 关闭，传对象则作为配置 |
| `patches` | 额外的 YAML patch 文件：禁用、配置或加入运行时插件行 |
| `services` | 模型服务；默认读 `<home>/services.json` |
| `route` | 新会话默认用的 `{ provider, model }` |
| `approve` | autopilot 没处理的权限请求怎么回答；默认拒绝 |
| `retryEmpty` | 模型一个字没说就结束时，自动再问一次（`true` 或自定义的追问文字）；默认不问 |
| `titleText` | 会话标题取材前先过滤用户消息，比如去掉应用自己的标记 |
| `prepare` | 在插件挂载前拿到宿主 context，提供自己的服务 |
| `profile` | 以 profile 启动，运行中可以安装、卸载插件 |

### 会话

`kit.session({ cwd?, route?, resume? })` 返回：

| 成员 | 作用 |
| --- | --- |
| `ask(text, { signal })` | 发一条消息，等模型、工具、子 agent 和 evidence 检查都结束，返回 `Reply`。同一会话一次只能有一个 `ask` |
| `on(listener)` | 会话的所有事件：运行时记录的（`assistant/message`、`tool/call`、`tool/result`、`turn/end`、`session/title`…），以及只在运行中出现的 `assistant/start`、`assistant/delta`、`question` |
| `onQuestion(handler)` / `answer(id, answers)` | 接住模型的 `ask_user_question`：handler 直接返回答案，或者之后调用 `answer`；没有 handler 时工具会告诉模型没人可问 |
| `title()` / `setTitle(title)` | 读取或设置会话标题 |
| `cancel()` / `close()` | 停止当前工作 / 关闭会话 |
| `id`、`agent` | 会话 id 和运行时的 agent 本身；`kit.ctx` 是运行时的根 context，可以做这个接口之外的事 |

逐字输出：`assistant/delta` 的 `data` 是 `{ turn, step, attempt, kind: 'text' | 'reasoning', text }`。同一个 `turn` 和 `step` 出现新的 `attempt`（重试）时，丢掉之前那次已经显示的内容。

`Reply`：

| 字段 | 内容 |
| --- | --- |
| `status` | `completed`、`empty`（一个字都没说；工具用 `concludeTurn()` 结束的一轮不算）、`error`、`max-tokens`、`aborted` |
| `messages` | 模型这次说的每一段话，按顺序（比如先给答案、再调工具、最后补一句） |
| `text` | `messages` 用空行拼起来 |
| `usage`、`toolCalls`、`toolErrors`、`notes`、`error` | 用量、工具调用次数和失败次数、插件的提示、错误信息 |

### 工具

```ts
const choose = defineTool({
  name: 'ask_choice',
  description: '把选项显示给用户，这一轮到此结束。',
  parameters: { options: { type: 'array', required: true, items: { type: 'string' }, description: '选项' } },
  output: { schema: { type: 'object', additionalProperties: false, properties: { shown: { type: 'boolean', required: true } } }, render: () => [{ type: 'text', text: 'shown' }] },
  async execute(args, exec) {
    ui.showChoices(exec.sessionId, args.options)   // 哪个会话调的
    exec.concludeTurn()                           // 这一轮到此结束，模型不会再被调用
    return { shown: true }
  },
})
```

### 模型服务

`services` 用 `planServices(entries, { amend? })` 生成。每个服务除了地址和密钥，还可以写：

| 字段 | 作用 |
| --- | --- |
| `models` | 自己声明的模型：`contextWindow`、`maxTokens`、`input`、`reasoningEfforts`（档位 → 实际发送的值，`false` 表示不推理）、`compat` |
| `compat` | 整条路由的兼容开关，比如 `supportsStore: false`、`supportsReasoningEffort`；Claude 网关可以用 `supportsMidConvoEffort: false` 把 effort 放回请求顶层 |
| `reasoning` | 默认的推理档位 |
| `streamIdleTimeoutMs` | 回复多久没有动静算卡住 |
| `describedBy: false` | Claude 网关不再套用 Anthropic 官方的模型描述，改用自己声明的 |

`amend(row, service)` 可以改写生成的路由配置，用来设置上面没有列出的选项。

网关的 `/models` 如果带 `capabilities`（`context_length`、`max_output_tokens`、`vision`、`reasoning.efforts`、`reasoning.adaptive`、`apis`、`chat_tools_require_effort_none`、`responses_required_for_tools`），可以用 `withDiscoveredModels(entries)` 自动生成模型声明。同一个模型逐字段合并，手写的字段优先，`compat` 两边的开关合在一起。每个服务默认等 10 秒，读不到就保持原样，并在 `warnings` 里说明：

```ts
const { services, warnings } = await withDiscoveredModels([{ id: 'gw', name: 'gateway', provider: 'openai', baseUrl, keyVar: 'GW_KEY' }])
const kit = await createKit({ services: planServices(services) })
```

请求被拒时自动修正后重试，并记住这次修正：
- `reasoning_effort` 只会改成模型声明过的值；
- Claude 网关拒绝对话里的 effort 时，改放到请求顶层；
- 模型要求用 `thinking: {type: between_tools}` 关闭思考时，照它的要求发。

没有启用任何文件或命令工具时，不再向模型注入工作目录和文件策略的提醒。

## 环境变量

以 `identity.name = 'my-agent'` 为例（前缀 `MY_AGENT`）：

| 变量 | 作用 |
| --- | --- |
| `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | 内置路由的密钥 |
| `MY_AGENT_HOME` | 家目录，默认 `~/.my-agent` |
| `MY_AGENT_PROVIDER` / `MY_AGENT_MODEL` | 新会话的模型 |
| `MY_AGENT_AUTOPILOT` | `off` / `balanced` / `full`（默认 `full`） |
| `MY_AGENT_EVIDENCE` | `off` 关闭 evidence 检查 |
| `MY_AGENT_SEARCH` / `MY_AGENT_SEARCH_MODEL` | 选择搜索服务（或 `off`）和搜索模型 |
| `MY_AGENT_MEMORY_DIR` | 直接指定记忆目录 |
| `DSH_HOME` | 运行时数据目录，默认 `<home>/runtime` |
| `DSH_PERMISSION_MODE` | 沙箱模式，默认 `workspace-write` |

## 开发

需要 Node `^24.22.3 || >=26.13.1` 和 pnpm 11（`corepack enable` 之后会按 `packageManager` 自动用对版本）。

```sh
pnpm install
pnpm build        # 编译运行时（Linux 上会顺带编译 Landlock 沙箱启动器）
pnpm test
pnpm typecheck
```

kit 的包直接以 TypeScript 源码发布（`exports` 指向 `src/`），用 `tsx` 或支持类型擦除的 Node 运行。

## 作为子模块使用

把本仓库作为 git 子模块放进你的项目（比如放在 `core/`），在自己的 pnpm 工作区里加入：

```yaml
packages:
  - core/packages/*
  - core/runtime/vendor/*
  - core/runtime/packages/*/*
  - core/runtime/native/system
  - core/runtime/native/system/packages/*
```

`overrides` 和 `patchedDependencies` 也要照本仓库的 `pnpm-workspace.yaml` 抄一份，路径前面加上 `core/`。

## 许可

MIT。运行时及其依赖的许可见 [NOTICE](NOTICE) 和 [runtime/THIRD_PARTY_NOTICES.md](runtime/THIRD_PARTY_NOTICES.md)。
