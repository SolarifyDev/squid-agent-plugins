# squid-deploy

面向 **DSH** 的 Squid 部署服务器插件。

[English](README.md) | 简体中文

`squid-deploy` 将 DSH 中的 Agent 接入 [Squid](https://github.com/SolarifyDev/Squid) 部署服务器，提供以下能力：

- **API Key 安全存储**：macOS 下存入系统钥匙串（service 名 `squid-deploy`），非 macOS 平台回退至 DSH `credentials` 服务；本地元数据文件 `connection.json` 不保存明文密钥。
- **原生 Streamable HTTP 动态挂载 MCP**：Host 自动挂载 `@deepseek-ai/dsh-mcp-client`（`transport: "streamable-http"`，`serverName: "squid"`），指向 `${SQUID_URL}/mcp` 并附带 `X-API-KEY` 与可选 `X-Space-Id`；配置更新、切换默认 Space 或断开时自动释放旧连接并重挂。
- **内置 `squid` Skill**：复用本仓库 `skills/squid/`（单一事实来源），构建时打包进插件并在 Host 中注册到 `ctx.skills`。
- **中英双语设置页（`zh` / `en`）**：仅注册 `settings.section` 与 `plugins.bundle.config`，实时同步宿主 `ctx.locale` 语言切换，不新增独立侧栏页面。

## 前置要求

- Node.js `>= 22.19.0`（附带 Corepack / `pnpm@9`）
- 可用的 DSH 宿主与 `dsh` CLI
- 可访问的 Squid 服务器及 **AI agent** 类型的 API Key

## 从源码构建与打包

```sh
cd plugins/dsh/squid-deploy
corepack pnpm install --frozen-lockfile
corepack pnpm run pack:artifact
```

打包产物位于 `plugins/dsh/squid-deploy/dist/squid-deploy-0.1.0.tgz`。

## 本地安装

```sh
dsh plugin --profile web add ./plugins/dsh/squid-deploy/dist/squid-deploy-0.1.0.tgz
dsh web
```

若安装到桌面端或自定义 profile，可将命令中的 `web` 替换为对应 profile 名（例如 `desktop`）。安装完成后，打开 **设置 → Squid Deploy**（英文界面为 **Settings → Squid Deploy**），填写 Squid 服务器地址与 AI Agent API Key，测试连接并按需选择默认 Space。

## 无界面 / 环境变量配置

当本地未保存凭据时，`squid-deploy` 也支持通过 `cordis.yml`（`baseUrl`、`apiKey`、`defaultSpaceId`、`skills`）或环境变量提供只读回退连接：

```sh
export SQUID_URL=http://localhost:5000
export SQUID_API_KEY=<your-ai-agent-key>
export SQUID_SPACE_ID=1
```

## 本地开发

```sh
cd plugins/dsh/squid-deploy
corepack pnpm run typecheck
corepack pnpm test
corepack pnpm run build
```
