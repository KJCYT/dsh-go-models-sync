# dsh-go-models-sync

OpenCode Go 套餐的 DeepSeek Harness 插件：**自动同步模型目录**，并在输入框下方显示 **5h 滚动 / 本周 / 本月** 三档用量额度。

插件不提供 OpenCode Go 账号或代理服务，只负责把你已经购买的套餐接入 DSH。

## 功能

- **模型目录自动同步**：拉取 OpenCode Go 官方 `/v1/models` 与 `models.dev` 能力表，每 6 小时同步一次。
- **三条托管路由**：按 wire protocol 把网关在售模型分流写入 `opencode-go-chat`、`opencode-go-messages`、`opencode-go-responses` 三条 `llm-pi-ai` 路由，并尽量复刻 pi-ai 目录中已收录模型的 `compat` 与思考档位。
- **能力保真**：为模型写入真实上下文窗口、输出上限与视觉输入声明；对目录已收录模型优先照抄目录事实。
- **额度条**：通过 OpenCode Go 官方 `/v1/usage` 获取滚动 5 小时、本周、本月三档配额，显示在 composer 下方；仅当当前模型属于上述三条托管路由或 `opencode-go` 目录路由时可见。
- **手动刷新**：提供 `go_models_refresh` 工具，支持 `dryRun` 预览变更。

## 兼容性

- 当前版本已在 **DeepSeek Harness 0.3.0-rc.2** 上运行验证（Web / Windows）。
- `package.json` 通过 `engines.dsh` 声明：`>=0.2.1-rc.2 <0.4.0-0`。DSH 0.4.0 及以上（包括 0.4.0 的预发布版）会在安装或激活时以 `incompatible-version` 拒绝加载，避免把未经验证的插件直接带进新版本。
- 0.2.x 的兼容代码沿用自前几个版本；本次发布只在 0.3.0-rc.2 上重新验证。若你的 DSH 低于 0.2.1-rc.2，会在安装时被版本检查拦住，请先升级 DSH，或自行放宽 `engines.dsh` 并承担兼容风险。

> 为什么还要保留 `engines.dsh`：插件依赖 DSH 的插件加载、`settings`、`llm-pi-ai`、`credentials`、`webServer` 以及浏览器端的 Slots / 模块加载器等接口。DSH 更新大版本时这些接口可能变化，声明版本范围可让版本不匹配时“明确拒绝加载”，而不是带病运行。详见 [docs/MAINTENANCE.md](docs/MAINTENANCE.md)。

## 安装

### 前置条件

- DSH 0.3.0-rc.2，或 0.2.1-rc.2 及以上的 0.2.x 版本
- Git（也可以直接下载仓库 ZIP 解压）
- 可用的 OpenCode Go 订阅与 API Key

### 步骤

1. 克隆或下载本仓库：

   ```powershell
   git clone https://github.com/KJCYT/dsh-go-models-sync.git
   ```

   不想克隆的话，也可以直接到 [Releases](https://github.com/KJCYT/dsh-go-models-sync/releases) 下载打包好的 `.tgz`。

2. 在 DSH 中把它安装为 bundle：
   - 图形界面：打开 **Plugins → Add plugin**，选择克隆下来的 `dsh-go-models-sync` 目录（选择整个目录，不要在选中 zip 文件）。
   - 或者让 DSH Agent 调用 `plugin_manager`，`target` 填克隆目录的绝对路径；如果用发布包，就填 `.tgz` 文件的绝对路径：

     ```json
     {"action":"install_bundle","target":"<克隆目录的绝对路径>"}
     ```

3. 按 DSH 返回的 `application` / `nextStep` 完成生效步骤（可能需要重启 DSH），然后刷新浏览器页面。
4. 配置 OpenCode Go 凭据：
   - 打开 **Settings → Models**，在 `opencode-go` 路由里填入 API Key；
   - 或者设置环境变量 `OPENCODE_GO_API_KEY` 后重新启动 DSH；
   - 插件会继承 `opencode-go` 路由的 `apiKeyEnv`。若该路由没有配置，则使用 `OPENCODE_GO_API_KEY`，也可以在本插件目录的 `dsh-go-models-sync.config.json` 里覆盖 `apiKeyEnv`。
5. 等待启动后的首轮同步（约 10 秒），或在对话中让 Agent 调用 `go_models_refresh`。模型选择器中会出现三条 `opencode-go-*` 路由及其模型。

> 只同步模型目录时 `GET /v1/models` 不需要鉴权；**额度条**和实际调用模型需要 API Key。没有配置凭据时模型目录仍可同步，但额度条会显示凭据错误。

## 使用

- **选择模型**：在模型选择器中选择 `opencode-go-chat`、`opencode-go-messages` 或 `opencode-go-responses` 下的模型；插件会根据模型能力决定协议。
- **查看额度**：选中上述路由或 `opencode-go` 目录路由的模型后，composer 下方会出现额度条，约每 60 秒刷新一次。
- **手动同步**：对 Agent 说“刷新 OpenCode Go 模型”，或直接调用：

  ```json
  {"dryRun": true}
  ```

  `go_models_refresh` 的 `dryRun` 只计算并返回变更计划，不写入设置。

## 配置

编辑插件目录下的 `dsh-go-models-sync.config.json`，每轮同步前会重新读取：

```json
{
  "refreshHours": 6,
  "dedupeCatalog": false,
  "pruneUnadvertised": false,
  "apiKeyEnv": "OPENCODE_GO_API_KEY",
  "usageRefreshMs": 60000
}
```

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `refreshHours` | `6` | 自动同步间隔（小时） |
| `dedupeCatalog` | `false` | `true` 时只列 pi-ai 目录未收录的模型；默认三条路由承载网关全部在售模型，会与 `opencode-go` 目录路由重复 |
| `pruneUnadvertised` | `false` | 网关已下架且目录未收录的历史条目默认保留；置 `true` 时一次性清掉，跑完建议改回 `false` |
| `apiKeyEnv` | `OPENCODE_GO_API_KEY` | 解析 API Key 的凭据引用名 |
| `usageRefreshMs` | `60000` | 宿主刷新额度缓存的间隔（毫秒） |

## 数据与隐私

- 模型清单来自 OpenCode Go 公开的 `/v1/models` 和 `models.dev`。
- 额度查询只请求 `https://opencode.ai/inference/go/v1/usage`，API Key 只会发往 OpenCode Go。
- 插件不收集遥测，不会把凭据写入本仓库或日志。

## 开发与维护

目录结构：

```text
dsh-go-models-sync/
├─ lib/index.js                 宿主半边（同步模型、写设置、注册工具与额度接口）
├─ lib/client.js                浏览器半边（composer 下方额度条）
├─ cordis.patch.yml             bundle 安装声明
├─ dsh-go-models-sync.config.json
├─ scripts/gen-catalog-facts.mjs 重新生成 pi-ai 目录快照
└─ docs/MAINTENANCE.md          维护与升级说明
```

修改插件代码后通常需要重启 DSH 才能绕过 Node ESM 缓存；从目录安装时，也可以先移除再重新安装 bundle，然后刷新 Web 页面。更详细的排错、pi-ai 升级后的目录快照重建方式见 [docs/MAINTENANCE.md](docs/MAINTENANCE.md)。

### 调整版本范围

`engines.dsh` 是给 DSH 的版本闸门。验证新的 DSH 版本后，修改 `package.json`：

```json
{
  "engines": {
    "dsh": ">=0.2.1-rc.2 <0.5.0"
  }
}
```

上面的 `0.5.0` 只是示例，应替换为你确认支持的上界。DSH 允许使用 `^` / `>=` / `<` 等 SemVer 范围；运行中的 DSH 会按 `package.json` 的声明决定是否加载插件。

## License

MIT © KJCYT
