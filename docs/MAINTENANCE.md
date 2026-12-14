# 维护与升级说明

本文面向插件的维护者，记录 DSH 版本升级时需要检查的接口与历史适配经验。

## 兼容性怎么判定

DSH 在安装和激活插件时检查 `package.json` 的 `engines.dsh`（如果存在），否则检查 `peerDependencies` 中的 `@deepseek-ai/dsh*` 范围。当前包声明：

```json
{
  "engines": {
    "dsh": ">=0.2.1-rc.2 <0.4.0-0"
  }
}
```

不在范围内的 DSH 会以 `incompatible-version` 拒绝该插件。验证新版本 DSH 后，应同时更新 `engines.dsh` 与本文中的“已测试版本”说明。不要为了让新版本强行加载而跳过验证；版本豁免会增加崩溃或数据损坏风险。

当前发布在 **DSH 0.3.0-rc.2** 上验证。0.2.x 兼容代码来自 v4，未在本次发布中重新运行。

## 实现依赖的 DSH 接口

升级 DSH 后，优先检查这些接口是否改名、删除或改变参数：

- 宿主半边
  - `settings.describe()` / `settings.mutate()`：`llm-pi-ai` 设置的命名空间与 schema。
  - `llm-pi-ai` 路由字段：`api`、`baseURL`、`apiKeyEnv`、`headers`、`models`、`compat`。
  - `ctx.credentials`：按 `apiKeyEnv` 解析凭据。
  - `ctx.tools.register()`：注册 `go_models_refresh`。
  - `webServer.register()` 或 `httpServer.register()`：注册 `/plugins/dsh-go-models-sync/state` 与 `/refresh`。
  - `hmr.executing.exit()`：避免定时器里的设置写入被判定为 HMR 嵌套事务。
- 浏览器半边
  - `window.__ModuleLoader__.load()` 的 bundle 格式。
  - `conversation.composer.dock` 槽位。
  - `locale.register()`、`modelDirectories.directoryFor(sessionId).store`。
  - `--dsw-alias-*` / `--dsh-*` 主题令牌。

其中 `llm-pi-ai` 设置条目的命名空间在 0.2.x 起变成 loader 条目 id（例如 `include:llm-pi-ai`），所以代码通过 `describe()` 动态查找，不写死 `llm-pi-ai`。

## 模型目录数据

`lib/index.js` 中的 `CATALOG_FACTS` 是运行版 pi-ai 目录的快照。升级 pi-ai 或 DSH 后，这个表可能过时：

1. 找到运行版 DSH 自带的 pi-ai 目录：
   `<DSH 安装目录>/node_modules/@earendil-works/pi-ai/dist/providers/data/opencode-go.json`
2. 运行生成器，并把输出粘回 `CATALOG_FACTS` 表体：

   ```powershell
   node scripts/gen-catalog-facts.mjs
   ```

   也可以把 `opencode-go.json` 的路径作为参数传入。

生成器只保留 `llm-pi-ai` compat schema 认识的字段，并按 `entry.id` 汇总，不再依赖早期的 `type:id` key 切分方式。

## 刷新与缓存陷阱

1. **改宿主代码后重启 DSH**：Node ESM 缓存按文件 URL 记忆，普通改文件不会换模块。从本地目录安装时，`remove_bundle` + `install_bundle` 可以触发重新导入；浏览器半边仍然需要刷新页面。
2. **首次新增客户端半边后必须重启**：`dsh-client-modules` 的 `pkgMeta` 会记住“包是否有 `dsh.client`”的结果，且没有失效接口；如果在声明 `dsh.client` 前已扫描过，就必须重启才能注册客户端模块。
3. **只改模型 `models` 数组不会热生效**：llm-pi-ai 只在 `displayName` / `retryPolicy` 变化时重新注册路由；模型清单的增删通常需要重启。新增或删除整条路由则可以立即生效。
4. **定时器写入设置要离开 HMR 事务上下文**：插件通过 `outsideHmr()` 调用 `hmr.executing.exit()`；写失败时按退避间隔重试，避免未处理的 rejection 影响启动。
5. **设置读取用 `settings.describe().user`**：`settings.get()` 会把缺省值和空数组物化，合并回用户配置会污染文档并覆盖自动推导出的能力字段。

## 三条托管路由

| 路由 | wire protocol | baseURL |
| --- | --- | --- |
| `opencode-go-chat` | `openai-completions` | `https://opencode.ai/inference/go/v1` |
| `opencode-go-messages` | `anthropic-messages` | `https://opencode.ai/inference/go` |
| `opencode-go-responses` | `openai-responses` | `https://opencode.ai/inference/go/v1` |

默认行为：

- 网关全部在售模型会写入三条分类路由，并保留 pi-ai 目录已收录模型的 `input` / `contextWindow` / `maxTokens` / `compat` / `reasoningEfforts` 等事实。
- `opencode-go` 目录路由识别的 `apiKeyEnv` / `headers` 会被继承；没有目录路由时回退到配置里的 `apiKeyEnv`（默认 `OPENCODE_GO_API_KEY`）。
- `pruneUnadvertised` 默认关闭，避免误删用户手工添加的模型。

## 从注入通道迁移

0.2.x 起 DSH 移除了 `dev_inject_plugin` / `dev_uninject_plugin` / `dev_reload_package` 与 `~/.dsh/injector` 注入通道。本插件现在以 bundle 形式正式安装，`cordis.patch.yml` 中插入 `go-models-sync` 行。手工等价做法是在 profile 的 `package.json` 依赖里加 `link:` 路径，并把包名加入 `dsh.profile.bundles`；推荐改用 DSH 的插件管理器。

## 排查顺序

1. 先确认 DSH 返回的安装/激活结果（`application`、`nextStep`），以及日志里是否有 `incompatible-version`、`incompatible`、插件加载失败等关键字。
2. 再查设置层：`settings.describe()` 中是否存在 llm-pi-ai 条目、三条路由是否写入、模型条数是否正确。
3. 再查运行层：模型选择器是否出现三条路由，`go_models_refresh` 是否可调用，额度接口是否能返回数据。
4. 最后才检查浏览器界面：刷新页面后额度条是否出现；升级浏览器端代码后需要重新加载模块。
