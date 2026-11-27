# WagvobBot — MCP App 脚手架指南

项目要做什么、方向是什么，见 [README](../README.md)。本文只讲现有脚手架的构建、运行与扩展。

> **范围声明（请先读）**
>
> 本仓库目前**只有脚手架（scaffold）**：项目结构、构建流程、守护进程生命周期，
> 以及**一个最小的示例 MCP App**（一个工具 + 它的 UI 资源），用来证明
> 「`wagvobot daemon` 以后台方式运行」「其它 MCP Host 能通过 HTTP 与它交互」这两件事。
>
> 本仓库**没有**任何业务功能或业务工具。
> `wagvobot-demo` 只是一个明确标注的演示工具。

一个 MCP App 永远是两部分，用 URI 关联起来：

| 部分 | 说明 | 本项目中的位置 |
| --- | --- | --- |
| 工具 Tool | 宿主调用它并拿到结果 | `src/server.ts` 中的 `registerAppTool` |
| 资源 Resource | 提供打包好的单文件 HTML UI | `src/server.ts` 中的 `registerAppResource` |

工具的 `_meta.ui.resourceUri` 指向资源的 URI，宿主据此渲染 UI。

---

## 1. 环境要求

- Node.js **>= 20**（开发使用 v24.22.3 验证）
- npm（随 Node 安装）
- 不需要 bun、不需要 pnpm、不需要全局安装

## 2. 安装

```bash
cd wagvobot
npm install
```

依赖全部通过 `npm install` 添加，未手写版本号；`package-lock.json` 已提交在仓库中，
可以用 `npm ci` 做一次干净安装。

> 说明：本项目**不会**安装旧的 `@modelcontextprotocol/sdk` v1 包，
> 只使用拆分后的 `@modelcontextprotocol/client` / `server` / `node` / `express`（`^2.0.0`）。

## 3. 构建

```bash
npm run build
```

该命令做三件事：

1. `tsc --noEmit -p tsconfig.json` —— 类型检查（含 `src/ui/` 浏览器端代码）；
2. `tsc -p tsconfig.build.json` —— 把 `src/*.ts` 编译到 `dist/`（得到 `dist/cli.js` 等）；
3. `cross-env INPUT=mcp-app.html vite build` —— 用 `vite-plugin-singlefile` 把 UI 打包成
   **单个 HTML 文件** `dist/mcp-app.html`（内联 JS 与 CSS，不引用任何外部资源）。

只重建 UI（改完 `src/ui/` 后）：

```bash
npm run build:ui
```

## 4. 以守护进程方式运行

```bash
npm run daemon
```

该命令会：

1. 以**完全脱离**的方式启动 MCP 服务（独立 session 与进程组、stdio 重定向到日志文件、
   不占用终端），因此**启动它的 shell 退出后服务继续运行**；
2. 等待端点真正可以连接后才返回；
3. 打印 PID、端点 URL、pid 文件与日志文件路径，然后立刻返回控制权（不占用终端）。

其它等价的调用方式（都**不需要全局安装**，在项目目录里执行）：

```bash
node dist/cli.js daemon           # 使用编译后的 CLI（需要先 npm run build）
npx wagvobot daemon                 # npx 解析到本项目自己的 bin 入口（package.json 的 "bin"）
npx --no-install wagvobot daemon    # 同上，但禁止任何 registry 查询（完全离线）
```

> **提示**：不带 `--no-install` 的 npx 在本地解析不到命令时，会转去查询公共 npm registry 并可能执行同名的公共包；
> 带 `--no-install` 的形式则完全离线、只解析本项目。为稳妥起见，推荐优先使用上面显式的
> `npm run daemon` / `node dist/cli.js daemon`，或使用带 `--no-install` 的 npx 形式。

输出示例：

```
[wagvobot] daemon started (pid 1432101)
[wagvobot] endpoint:  http://127.0.0.1:3001/mcp
[wagvobot] pid file:  /path/to/wagvobot/.wagvobot/wagvobot-3001.pid
[wagvobot] log file:  /path/to/wagvobot/.wagvobot/wagvobot-3001.log
```

前台运行（调试用，`Ctrl+C` 退出）：

```bash
npm run serve
```

## 5. 查看状态 / PID

```bash
npm run status
```

输出包含 PID、端点、是否可达、pid 文件与日志文件路径：

```
[wagvobot] status: running
[wagvobot]   pid:      1432101
[wagvobot]   endpoint: http://127.0.0.1:3001/mcp
[wagvobot]   reachable: yes
[wagvobot]   pid file: /path/to/wagvobot/.wagvobot/wagvobot-3001.pid
[wagvobot]   log file: /path/to/wagvobot/.wagvobot/wagvobot-3001.log
```

也可以直接读 pid 文件：

```bash
cat .wagvobot/wagvobot-3001.pid
ps -p "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(".wagvobot/wagvobot-3001.pid","utf8")).pid)')"
```

> **PID 说明**：守护进程由 `tsx src/main.ts` 启动，`tsx` 会再 fork 一个 node 进程。
> 守护进程是**进程组组长**，pid 文件记录的就是这个组长 PID，
> `wagvobot stop` 会向**整个进程组**发信号，因此两个进程都会结束。

## 6. 停止

```bash
npm run stop
```

等价写法：`node dist/cli.js stop` / `npx wagvobot stop`。

停止流程：校验 pid 对应的确实是本服务 → 向进程组发 `SIGTERM` → 等待退出
（必要时升级为 `SIGKILL`）→ 删除 pid 文件 → 确认端口已释放。

## 7. 端点地址与配置

默认端点：

```
http://127.0.0.1:3001/mcp
```

* **只监听回环地址**（`127.0.0.1`）。默认不对外网暴露，这是有意为之。
* HTTP 方法为 `POST`（JSON-RPC over HTTP），可选的服务器→客户端流走 `GET`。
* **会话模式：无状态（stateless）**。服务端每个请求新建一个 MCP server 实例，
  不下发也不要求 `Mcp-Session-Id`，因此任何 MCP Host 用普通 HTTP 客户端即可接入。

三种配置方式，优先级为 **命令行参数 > 环境变量 > 默认值**：

| 配置项 | 命令行参数 | 环境变量 | 默认值 |
| --- | --- | --- | --- |
| 监听地址 | `--host <host>` | `WAGVOBOT_HOST` | `127.0.0.1` |
| 端口 | `--port <port>` | `WAGVOBOT_PORT` | `3001` |
| 路径 | `--path <path>` | `WAGVOBOT_PATH` | `/mcp` |
| 运行状态目录 | `--state-dir <dir>` | `WAGVOBOT_STATE_DIR` | `<项目目录>/.wagvobot` |

示例：

```bash
# 换端口
npm run daemon -- --port 4000
WAGVOBOT_PORT=4000 npm run daemon

# 换路径
WAGVOBOT_PATH=/wagvobot/mcp npm run daemon

# 把 pid / 日志放到别处（例如长期保留的位置）
WAGVOBOT_STATE_DIR="$HOME/.local/state/wagvobot" npm run daemon
```

> **不要**把 `WAGVOBOT_HOST` 改成非回环地址：对外暴露未授权。
> 运行状态目录默认在项目内（已被 `.gitignore` 忽略）；若希望重启后仍保留，
> 用 `WAGVOBOT_STATE_DIR` 指到 `~/.local/state/wagvobot` 之类的位置。

## 8. 让 MCP Host 通过 HTTP 接入

在 MCP Host 的配置里填 **Streamable HTTP URL** 即可，例如：

```json
{
  "mcpServers": {
    "wagvobot": {
      "type": "http",
      "url": "http://127.0.0.1:3001/mcp"
    }
  }
}
```

* Claude Code：`claude mcp add --transport http wagvobot http://127.0.0.1:3001/mcp`，
  或直接写进 `.mcp.json`（内容同上）。
* 其它 Host：把 `type`/`transport` 字段按该 Host 的写法填成 "http"（streamable http），
  URL 保持 `http://127.0.0.1:3001/mcp`。

部分 Host 只认 `url` 字段，写成：

```json
{
  "mcpServers": {
    "wagvobot": {
      "url": "http://127.0.0.1:3001/mcp"
    }
  }
}
```

接入后应当能看到工具 `wagvobot-demo`，以及它 `_meta.ui.resourceUri` 指向的 UI 资源
`ui://wagvobot/demo/mcp-app.html`。

## 9. 项目结构

```
wagvobot/
├── mcp-app.html            # UI 入口（vite 的 input）
├── vite.config.ts          # vite + React + Tailwind v4 + singlefile（打包成单个 HTML）
├── components.json         # shadcn/ui 配置（Base UI，nova 风格，@/ 别名）
├── tsconfig.json           # 类型检查配置（含 src/，启用 jsx 与 @/* 别名）
├── tsconfig.build.json     # 编译配置：src/*.ts -> dist/
├── package.json            # name: wagvobot，bin: wagvobot -> dist/cli.js
├── package-lock.json
├── .gitignore
├── README.md               # 项目说明（方向、现状、待决定的问题）
├── docs/
│   └── scaffold.md         # 本文：脚手架的构建、运行与扩展
├── src/
│   ├── cli.ts              # CLI：daemon / status / stop / serve
│   ├── daemon.ts           # 守护进程生命周期（启动、停止、状态）
│   ├── config.ts           # 配置解析（参数 / 环境变量 / 默认值）
│   ├── main.ts             # HTTP（无状态）与 stdio 传输入口
│   ├── server.ts           # 工具 + UI 资源的注册（核心）
│   ├── index.css           # Tailwind v4 + shadcn/ui 主题变量（亮/暗）
│   ├── lib/
│   │   └── utils.ts        # cn() 工具函数
│   ├── components/
│   │   └── ui/             # shadcn/ui 组件源码（button、card、field…）
│   └── ui/
│       └── mcp-app.tsx     # 演示 UI（React，使用 ext-apps/react 的 useApp）
├── scripts/
│   └── verify-client.mjs   # 独立 MCP 客户端（验证脚本，见第 11 节）
└── dist/                   # 构建产物（已 gitignore）
    ├── cli.js              # 编译后的 CLI
    └── mcp-app.html        # 打包好的单文件 UI
```

### UI 技术栈

- **React 19** + **TypeScript**，入口 `src/ui/mcp-app.tsx`
- **Tailwind CSS v4**（通过 `@tailwindcss/vite` 插件，无需 `tailwind.config.js`）
- **shadcn/ui**（Base UI + nova 风格），组件源码在 `src/components/ui/`
- **MCP Apps React hooks**：`useApp` / `useHostStyles` 负责连接宿主、
  应用宿主样式变量与 `data-theme`；`useDocumentTheme` 同步 shadcn 的 `.dark` 类

单文件约束仍然成立：字体只用系统字体栈，不加载任何外部字体、脚本或样式。
新增 shadcn 组件：

```bash
npx shadcn@latest add <component>
```


## 10. 如何新增一个工具或一个资源

全部改动都集中在 `src/server.ts`。

**新增一个带 UI 的工具**（两步：工具 + 它引用的资源）：

```ts
import { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

const resourceUri = "ui://wagvobot/my-tool/mcp-app.html";

// 1) 工具：_meta.ui.resourceUri 指向 UI 资源
registerAppTool(
  server,
  "my-tool",
  {
    title: "My Tool",
    description: "说明这个工具做什么。",
    inputSchema: z.object({ /* ... */ }),
    // 结果里始终带 content 文本兜底，供不支持 UI 的宿主使用
    _meta: { ui: { resourceUri } },
  },
  async (args) => ({
    content: [{ type: "text", text: "给模型的文本" }],
    structuredContent: { /* ... */ },
  }),
);

// 2) 资源：提供打包好的单文件 HTML
registerAppResource(
  server,
  "My Tool UI",
  resourceUri,
  { mimeType: RESOURCE_MIME_TYPE },
  async () => ({
    contents: [
      {
        uri: resourceUri,
        mimeType: RESOURCE_MIME_TYPE,
        text: await fs.readFile(UI_HTML_PATH, "utf-8"),
        // csp / domain 属于「内容对象」，不属于上面的注册配置
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
      },
    ],
  }),
);
```

要点（来自 `mcp-apps:create-mcp-app` 技能）：

- 依赖用 `npm install` 添加，不要手写版本号；不要引入旧的 `@modelcontextprotocol/sdk` v1。
- TypeScript 服务端用 `tsx` 运行（不要用 bun）。
- UI 用 `vite-plugin-singlefile` 打包成单文件。
- 工具结果**永远**要有 `content` 文本兜底。
- `_meta.ui.csp` / `_meta.ui.domain` 放在 `registerAppResource()` 读取回调返回的
  `contents[]` 对象里，**不是**放在注册配置对象里。
- UI 侧所有 `App` 处理器必须在 `app.connect()` **之前**注册。

**新增一个资源**（不带工具）：照上面的第 2 步写一个 `registerAppResource(...)` 即可。

改完 UI 后记得重新打包：`npm run build:ui`。

## 11. 验证脚本

仓库里带了一个独立的 MCP 客户端（独立进程、只用 Streamable HTTP）：

```bash
npm run verify                       # 默认连 http://127.0.0.1:3001/mcp
node scripts/verify-client.mjs http://127.0.0.1:3001/mcp
```

它会依次执行 `initialize` → `tools/list` → `tools/call` → `resources/read` 并打印完整结果。
需要守护进程正在运行。

## 12. 已知限制

* 只有脚手架：**没有**业务功能。
* `resources/read` 需要 `dist/mcp-app.html` 存在，请先执行 `npm run build`（或 `npm run build:ui`）。
* 守护进程依赖 `node_modules/.bin/tsx`（开发依赖）；若不存在则回退到编译产物 `dist/main.js`。
* 无自动重启、日志轮转、开机自启等进程管理能力（超出本任务范围）。
* UI 只做了最小演示，尚未接入任何真实数据源。

---

## English quick reference

**Scope:** this repository contains **only a scaffold**: project layout, build, daemon
lifecycle, and one minimal demo MCP App (one tool + its UI resource). There is **no
business feature** in it.

| Task | Command |
| --- | --- |
| Install | `npm install` (or `npm ci`) |
| Build (typecheck + compile + single-file UI) | `npm run build` |
| Start the background daemon | `npm run daemon` (also `node dist/cli.js daemon`, `npx wagvobot daemon`) |
| Show status / PID | `npm run status` |
| Stop the daemon | `npm run stop` |
| Run in the foreground | `npm run serve` |
| Verify over Streamable HTTP | `npm run verify` |

Default endpoint: **`http://127.0.0.1:3001/mcp`** (loopback only, stateless mode —
no `Mcp-Session-Id` required). Configure with `--host/--port/--path/--state-dir`
or `WAGVOBOT_HOST/WAGVOBOT_PORT/WAGVOBOT_PATH/WAGVOBOT_STATE_DIR`.

MCP host configuration (streamable HTTP):

```json
{ "mcpServers": { "wagvobot": { "type": "http", "url": "http://127.0.0.1:3001/mcp" } } }
```

Runtime state: pid file and log file in `<project>/.wagvobot/` (`wagvobot-<port>.pid`,
`wagvobot-<port>.log`), overridable with `WAGVOBOT_STATE_DIR`.

UI: React 19 + Tailwind CSS v4 + shadcn/ui on the MCP Apps `useApp` hook,
bundled to a single, fully self-contained HTML file with `vite-plugin-singlefile`.
The TypeScript server is run with `tsx`.
