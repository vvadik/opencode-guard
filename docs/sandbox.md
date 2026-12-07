# 沙箱模块

一句话：这个模块在 macOS 上用 Claude Code 的沙箱库（`@anthropic-ai/sandbox-runtime`）运行 OpenCode 的直接 `shell` 工具调用。沙箱挡下的命令，代理可以带上 `unsandboxed: true` 和一句说明再跑一次，模块先发许可请求，允许了才在沙箱外跑；可选地让文件编辑共用沙箱的可写名单，符合范围的请求直接免审。代码在 `src/sandbox/`。这个模块不 import 自动审查模块（`docs/autoreview.md`），也不管谁来回答它发的请求。

## 架构与逻辑

### 共用可写范围的验收依据

以下是 2026-11-07 的验收记录。现行规则见下文“共用写权限”。

- 2026-11-07，用户原话：“接入，或者是有什么方法共用一份吗，加一个配置项用来让sandbox的可写路径引用edit许可？”目标是只维护一份可写范围，使已放行临时目录的文件编辑不再逐次经过模型审查；仍只改 guard。
- 已核实：`edit/write/patch` 共用 `edit` 许可，规则按最后匹配覆盖，包含继承的全局 `* → allow`；沙箱使用显式可写名单，拒写项优先。两种规则不能直接收集所有 allow 项互相转换。
- 用户选择：“sandbox 为源（推荐）”，选项包含在本机启用。配置与行为见下文“共用写权限”；实现完成，本机已经开启，仅新增此布尔配置项，原路径列表与其他配置不变。
- 验证：129 项通过、1 项沙箱嵌套测试跳过，类型检查通过。定向测试覆盖默认关闭、动态配置、同名单免审、拒写优先、混合目标、符号链接与新文件、硬链接、内置保护和真实模块串联后的模型及卡片调用数。在已放行的临时目录通过真实 `patch` 工具完成一次创建和一次修改，两次操作均没有对应审查日志。
- 2026-11-07，用户确认并要求提交；本轮改动范围为 guard 的实现、测试与说明，未修改 OpenCode 的 `opencode.json`。

### 根本需求

- 哪里都能读。
- 会话目录与显式可写名单内的写入仍受 `denyWrite` 与 guard 的强制保护约束。开启共用写权限后，原本需要询问的文件编辑也可引用这份名单。
- 需要出沙箱的写入走许可流程。外部网络默认关闭，可按域名放行，也可通过 `sandbox.network.unrestricted: true` 显式解除网络限制。
- 放行按类别给（目录、系统能力），不按单条命令打补丁：OpenCode 的许可规则只按命令文本匹配，写法一变就失效，所以要真沙箱。

### 组成

一句话：OpenCode 跑一次 shell 调用，会先后叫插件三次：起进程前的 `execute.before` 决定要不要出沙箱，起进程时的 `create.before` 决定这条命令怎么跑，调用结束时的 `execute.after` 把沙箱这次拦下的东西附在输出后面。图里圆角框是 OpenCode 自己做的事，方框是插件里的文件，圆柱是插件读的配置和用的库，箭头上的序号是先后。

```mermaid
flowchart TD
  AG([代理调 shell 工具，<br/>出沙箱时另带<br/>unsandboxed 与 explanation])
  AG -->|① 代理给的原始入参| IDX[index.ts<br/>execute.before 钩子]
  IDX --> ESC[escape.ts<br/>带 unsandboxed: true 吗]
  ESC -->|带了，没写说明| ERR([调用报错，<br/>让代理补说明])
  ESC -->|带了，写了说明：<br/>拆好子命令，发许可请求| PS([OpenCode 许可服务])
  PS -->|② evaluate 钩子| EV[index.ts<br/>不看规则，定为“问”，<br/>说明写进卡片顶上]
  EV --> CARD{卡片：你或<br/>自动审查来答}
  CARD -->|拒绝| NO([不跑])
  CARD -->|允许一次| TOK[escape.ts<br/>命令上方加一行<br/>一次性令牌]
  ESC -->|没带：删掉两个参数| O2
  TOK --> O2([OpenCode 解码入参，<br/>准备起进程])
  O2 -->|③ create.before 钩子| GRD[guard.ts<br/>批准与启动参数一致吗]
  GRD -->|一致：去掉令牌行| FREE([启动器复核实际目录，<br/>再在沙箱外启动 shell])
  GRD -->|无批准或参数不符| SBX[sandbox.ts + paths.ts<br/>sandbox 段 + 会话目录<br/>+ 受保护的路径]
  CFG[(opencode-guard.json<br/>sandbox 段，每条命令重读)] --> SBX
  SBX --> LIB[(sandbox-runtime<br/>生成 Seatbelt 配置，<br/>包好命令)]
  LIB -->|④ 包好的命令放进环境变量，<br/>shell 换成包装脚本| WRAP([OpenCode 起<br/>bin/sandboxed-shell])
  WRAP --> SEAT([它用 sandbox-exec<br/>跑包好的命令：<br/>命令在沙箱里跑])
  GRD -->|包命令时给一个编号| DEN[denials.ts<br/>记下要留意的编号]
  SEAT -->|⑤ 被 Seatbelt 拒的操作，<br/>带着编号写进系统日志| LOG[(log stream<br/>每个 OpenCode 进程一个)]
  LOG -->|逐行把拒绝与编号配对| DEN
  SEAT --> END([命令跑完，<br/>OpenCode 结束这次调用])
  END -->|⑥ execute.after 钩子| AFT[index.ts + violations.ts<br/>按编号取被拒的操作，<br/>去掉每条命令都有的系统查询]
  DEN --> AFT
  AFT -->|有| ANN([输出后面附上<br/>sandbox_violations 与提示：<br/>确要在沙箱外跑就带<br/>unsandboxed 重跑])
  AFT -->|没有| SAME([输出照旧])
```

### 关键设计

| 做法 | 为什么 |
|---|---|
| 换掉跑命令的 shell（换成随插件带的包装脚本 `bin/sandboxed-shell`），不改命令文本 | OpenCode 起命令固定是 `[shell, "-c", command]`，只能改这两样；它自己的许可判定、后台任务的标题、跑完后通知代理的消息都用改过的命令，改命令文本就会到处露出一大段 `sandbox-exec -p '…'`。包好的命令经环境变量交给包装脚本；系统里没有现成能接 `-c` 又能这样跑的程序 |
| 默认加入可写范围的是会话目录，额外路径由 `allowWrite` 配置 | OpenCode 的项目目录是所在 git 仓库的根，会话开在家目录仓库里时就是整个家目录 |
| 保留 Claude 的附加保护，并为 OpenCode 的项目及全局配置设置强制拒写。配置符号链接的原名和已解析的目标都受保护 | 强制拒写优先于沙箱可写名单及宿主对文件编辑的 `allow`。项目插件可在之后的会话中运行 |
| 外部网络默认关闭，省略 `allowedDomains` 等同于空名单 `[]` | 受限模式下，直接连接被阻止，托管代理只允许名单内的域名，`deniedDomains` 优先。设置 `network.unrestricted: true` 后，命令可直接联网，无需经过托管代理 |
| 沙箱套不上（配置读不了、库报错）就拒绝执行 | 不悄悄放行 |
| 出沙箱用 shell 自己的参数，不另设工具（作者定） | 跟 Claude 的 `dangerouslyDisableSandbox`、Codex 的 `require_escalated` 一样；参数说明里写清沙箱的范围，因为 OpenCode 每次请求都重设 shell 的工具说明 |
| 在 `execute.before` 里自己发许可请求，不靠 shell 自己的判定 | shell 拆不出子命令时根本不判定，那样的命令会不问就出沙箱 |
| 请求以动作 `shell` 发，资源用固定版本 `@opencode/core` 2.3.2 的 `ShellParse.scan` 拆分。按 OpenCode 的渠道选 tree-sitter 或纯 TS 扫描器，拆不出或解析失败时整条命令算一条 | 以 OpenCode 2.3.2 的直接 shell 工具为解析基线。OpenCode 拆出零条时不问，出沙箱却一律要问 |
| 一律问，不带 `save`（作者定） | 规则与“完全访问”都跳不过；卡片上没有“始终允许” |
| OpenCode 自己对 shell 调用的判定，判为“问”时可用快捷许可（`autoAllowBashIfSandboxed`，没写算开；`deny` 不动） | 模块核对原生 shell 请求的调用标识、资源、启动时选用的沙箱包装器及其命令内容。一致时放行。无法核对时保留原有许可和审查流程。出沙箱时，只有调用标识、已核验的启动参数和资源都一致才复用批准。放行在 `evaluate` 钩子里做，自动审查排在后面。 |
| 随机令牌一次有效，并与完整命令、实际目录和超时值绑定 | 钩子消耗令牌并核对启动参数。启动器在子进程里再次检查实际目录，钩子之后的启动参数变更会导致拒绝执行 |
| 批准放在进程级（`globalThis`），调用结束清理，未使用的批准一分钟后过期 | OpenCode 热重载插件时，新实例仍能核验旧实例发出的批准 |
| 直接拒绝时原样抛出 OpenCode 的错误 | OpenCode 靠这个错误对象结束代理的这一步，跟它自己的卡片一样 |
| 被拦后在输出后附上 `<sandbox_violations>`，只附系统日志里真记下的拒绝，再加一句怎样出沙箱（照 Claude） | 代理只看报错猜不出是不是沙箱挡的；按报错文字猜会误判。参数说明另写清哪些算沙箱挡的、该直接带 `unsandboxed` 重跑，跟任务无关的东西被挡就告诉用户、别重跑 |
| 插件自己起 `log stream` 读拒绝，不用 sandbox-runtime 自带的记录 | 库每块输出只取第一条拒绝；机器忙时几条挤在一块，每个 shell 起来都会撞上的 `sysctl-read` 挤掉真正有用的那条（0.0.81 仍如此）。自己逐行读就不漏，也不靠库第一次 `initialize`，热重载即生效 |
| 只认插件自己发的编号；`log stream` 外面套一层 shell 等管道 | 别的进程（Claude Code 等）也会写同样格式的日志，只存自己的才不占内存；OpenCode 被强行结束时 `log stream` 不会自己退，管道一断外层就把它停掉 |
| 输出里有 `Operation not permitted`、`Permission denied` 且失败的命令，最多等 2 秒日志；别的不等 | 日志一般在命令退出后 25 毫秒内到，忙时会晚；普通失败（如 grep 没找到）不该变慢 |

### 共用写权限

- `sandbox.autoAllowEditInWritablePaths` 默认关闭，只有布尔值 `true` 开启。它让 `edit/write/patch` 的 `edit` 请求复用 `sandboxConfig()` 得出的会话目录、`allowWrite` 与 `denyWrite`；路径名单只有一份，每次请求重读。
- 沙箱的第一个 `permission.evaluate` 钩子在自动审查前。它根据实际工具参数核对全部目标，包括补丁中的移动源和目的地。OpenCode 的 `deny` 继续生效。受保护或无法核实的目标即使遇到宿主 `allow` 也会被拒绝，此检查在免审开关的两种状态下都生效。只有全部目标符合可写范围的 `ask` 才能免审。免审范围来自会话目录和显式配置的可写路径。
- `paths.ts` 使用已钉版本的 sandbox-runtime 的路径展开、通配符编译和 macOS 内置拒写项。未创建的目标按最近的已存在父目录解析。拒写同时检查路径写法和实际目标，匹配时保守地忽略大小写。
- 许可评估开始时记录全部目标的设备号、inode 和解析路径。目标不存在时记录最近的已存在父目录及剩余路径。guard 的最后一个许可钩子在模型或代发卡片给出答复后再次核对这些记录和受保护路径。目标变化会终止调用。该检查不比较同一 inode 的文件内容。
- 文件工具在系统沙箱外运行。OpenCode 的原生卡片在许可钩子结束后等待答复。许可钩子返回后，宿主仍按路径执行写入、删除或移动。要消除这个窗口，宿主必须用已核验的文件和目录句柄执行对应修改。

### 对外的接口

- **发出的请求**：一个普通的许可请求。动作 `shell`，资源是子命令，`metadata.input` 是这次调用的入参（`command`、代理给了的 `workdir`、`unsandboxed: true`），`message` 是代理的说明，不带 `save`。谁回答都行：没有别的模块时是 OpenCode 的卡片。
- **返回给入口的**：`setupSandbox` 返回 `unreadable()`，沙箱不让读的路径（`denyRead`，含模块为 Claude 凭据加的），读不了配置时抛错。

### 配置与文件

- 装成目录插件 `~/.config/opencode/plugins/opencode-guard/`：`index.ts` 转发到 `src/index.ts`（服务端），`tui.tsx` 转发到 `src/tui.tsx`（终端界面）。终端界面的 `solid-js`、`@opentui/*`、`@opencode/theme` 由 OpenCode 运行时提供，仓库里装同版本只为类型检查。
- `~/.config/opencode/opencode-guard.json` 的 `sandbox` 段：写法同 Claude 设置里的 `sandbox`，每条命令前重读，改了即生效。模块不读 Claude 的设置。这个文件不在沙箱的可写范围里。模块识别 `autoAllowBashIfSandboxed`（写 `false` 时 shell 调用问不问交回 OpenCode 的规则），另有自己的 `autoAllowEditInWritablePaths`，详见“共用写权限”；`enabled` 不认，沙箱总是开着。
- `sandbox.network.unrestricted` 接受布尔值，只有 `true` 解除网络限制。启用时须省略 `allowedDomains` 和 `deniedDomains`，即使名单为空也不能同时配置。外部 `httpProxyPort` 和 `socksProxyPort` 配置会被拒绝。
- 测试在 `test/sandbox/`；端到端要在沙箱外起 `opencode serve`（Seatbelt 不能嵌套）。
- 支持 macOS 上的 OpenCode 2.3.2 及以上版本。验证基线是 OpenCode 2.3.2，`@opencode/plugin` 与 `@opencode/core` 的开发和测试版本均固定为 `2.3.2`，sandbox-runtime 固定为 `0.0.78`。本文所述 shell 行为以 `experimental.full_codemode: false` 时的直接 `shell` 工具为准。
- 被拦记录来自系统日志：每个 OpenCode 进程有一个 `/bin/sh` 套着的 `log stream` 子进程，随 OpenCode 退出。

### 终端界面

- OpenCode TUI 的 shell 许可卡片只画代理原始调用里的 `command`，不画请求的 `message`。`src/tui.tsx` 是 TUI 插件：对本模块发的出沙箱请求（动作 `shell`、`metadata.input.unsandboxed` 为真、带 `message`），在 `session.composer.top` 位置画一块，用卡片同样的底色与左边框，一行“⚠ ”加说明，看着像卡片的第一行；请求答完就消失（作者定：融进卡片）。OpenChamber 自己画 `message`，不受影响。

### 风险

- 出沙箱依赖 OpenCode shell 工具的几处细节：参数格式（Effect 的 `mapFields`）、“先 `execute.before` 后解码”、“先 `create.before` 后解析目录”。它们变了，出沙箱会失效，但命令照样在沙箱里跑，不会越权。
- 文件工具在 Seatbelt 之外执行。guard 的强制拒写检查仍覆盖 `.git/hooks`、`.opencode/` 等受保护路径，宿主的 `allow` 同样受该检查约束。用户配置的 `denyWrite` 约束沙箱写入及文件编辑免审范围。MCP 工具与插件进程也在这层系统沙箱之外运行。
- sandbox-runtime 是研究预览，OpenCode 2 的插件接口也还会变，升级任一边都要重跑测试。
- 拆命令跟 OpenCode 有两处对不上：插件拿不到 OpenCode 的实验配置 `experimental.portable_shell_scanner`，只按渠道选解析器；shell 工具实际用哪个 shell 要到解码后才知道，插件拿 `$SHELL` 代替（只影响 PowerShell 与否）。
- 被拦记录依赖 sandbox-runtime 给命令打的日志标记（`CMD64_<编号的 base64>_END_…_SBX`，跟在拒绝那一行后面）。格式变了只是不再附记录，命令照常跑。`ps` 这类 setuid 程序被拒不进 Seatbelt 日志，只能靠参数说明里写的迹象认。

### 还没定的事

- **还能怎样少问**：只读却在沙箱里跑不了的 `log show`、`ps`，可以按一份严格的只读命令名单直接放到沙箱外跑；Chrome 与 Playwright 的浏览器在沙箱里起不来（库的配置不许登记 Mach 服务），可以改用 OpenChamber 的浏览器面板，或往库生成的配置里补 `mach-register`。
- **沙箱里的命令能调 OpenCode 的 API**：环境里有 `OPENCODE_PASSWORD`，能建一个规则全放行的会话，让它去跑出沙箱的命令（建会话实测能成，后一步是推出来的）。要不要堵、怎么堵，还没定。
