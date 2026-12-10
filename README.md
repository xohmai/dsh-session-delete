# dsh-session-delete

DSH（DeepSeek Harness）会话删除插件：官方「归档」只把会话移出侧栏，磁盘日志永久堆积——本插件补上真正的删除，先进回收站可还原。

- **归档会话**：已归档会话行内「还原」解除归档（侧栏原分组立即可见），或一键真删，支持勾选批量
- **全部会话**：按工作区分组，支持搜索、过滤、全选、批量删除，点击整行即可选中；父会话带「子会话 ×N」标记，孤儿会话可一键过滤清理
- **回收站**：按会话名称识别被删条目，多选批量还原（自动解除归档，一步回到侧栏）/ 彻底删除，或一键清空
- **级联删除**（v0.6.0）：删除任一会话时，以其 `parentSession` 链为据连带删除全部子代理子会话（运行中的跳过并提示）；还原主会话时它们一并归位
- 正在运行的会话拒绝删除；删除当前打开的会话时自动切到空白会话

## 安装

`dsh plugin add` 会自动完成依赖安装与 profile 注册，装完重启 `dsh web` 生效。卸载：`dsh plugin --profile web remove @xohmai/dsh-session-delete`。

**方式一：npm 在线包（推荐）**

```sh
dsh plugin --profile web add @xohmai/dsh-session-delete
# 锁定版本：dsh plugin --profile web add @xohmai/dsh-session-delete@<版本号>
```

npm 上的 `dsh-session-delete` 是另一位作者的不同插件，安装时不要漏掉 `@xohmai/` 前缀。

**方式二：GitHub 直装**

```sh
dsh plugin --profile web add github:xohmai/dsh-session-delete
# 锁定 commit 更安全：github:xohmai/dsh-session-delete#<commit-sha>
```

本插件零构建（纯 JS，无 TypeScript / 无打包步骤），git 安装不会踩「源码拉下来没跑 build」的坑，也无需 pnpm allowBuilds 授权。

**方式三：tarball 离线分发（内网场景）**

```sh
npm pack        # 产出 xohmai-dsh-session-delete-0.6.3.tgz
dsh plugin --profile web add ./xohmai-dsh-session-delete-0.6.3.tgz
```

**从 0.6.1 及更早版本升级**：旧版的包名是 `dsh-session-delete`，v0.6.2 起改为 `@xohmai/dsh-session-delete`（npm 上的原名已被别的插件占用）。DSH 按包名区分插件，新旧两个包会被当成两个插件，切换前请先卸载旧包：

```sh
dsh plugin --profile web remove dsh-session-delete
dsh plugin --profile web add @xohmai/dsh-session-delete
```

回收站和审计日志存放在 `~/.dsh/trash/sessions/`，与包名无关，换包后照常可用。

## 使用

1. 打开 **设置 → 归档会话**
2. 首次加载为流式拉取：居中过渡动画实时显示「已加载 N / M 个会话」，会话很多时也能看到进度；重新加载（已有数据）则静默刷新，旧列表保持可操作。标题优先走 DSH 投影缓存（与侧栏同源、零解压），几百个会话也是亚秒级；仅缓存未命中的会话批量补一次解压
3. 在侧栏右键归档的会话出现在「归档会话」页签：行内「还原」解除归档（侧栏原分组立即可见），或删除；「全部会话」页签可处理任意会话
4. 删除先入回收站（`~/.dsh/trash/sessions/`），「还原」时文件归位并自动解除归档；确定不要再「彻底删除」
5. **级联删除**（v0.6.0，issue #5）：删除任一会话时，按其 header 的 `parentSession` 链递归连带全部子代理子会话（含子代理再派的子代理）；运行中的子会话跳过并在通知里点名，单个失败不影响其余。随删的子会话在回收站里带「子代理」标记，还原主会话时一并归位；只删单个会话可对 API 传 `cascade: false`。审计日志为每个子会话各写一行 `delete`（带 `cascadeOf`）并附 `delete-cascade` 汇总行，`purge-all` 也记录全部条目 id
6. **历史孤儿清理**：v0.6.0 之前删除主会话遗留的孤儿子会话（父已不在磁盘）在「全部会话」页签带红色「孤儿」标记，工具条出现「孤儿 (N)」过滤按钮——点开、全选、删除即完成清理（插件绝不在启动时自动删任何数据）
7. **删除后不会回到侧栏**：会话的归档 id 在运行期间有意保留（它只是侧栏的隐藏标记；没有行数据的 ghost id 在官方 UI 里不渲染任何东西）。运行期间摘除它会广播归档变更，把已连接客户端列表缓存里的残留行重新显示出来——因此 ghost 统一在重启 DSH 时由启动 reconcile 清理（此刻所有客户端都用全新基线，摘除绝对安全）
8. 回收站还原不受此限制：文件归位 + 自动解除归档，会话立即回到侧栏原分组
9. **最近活动时间**（v0.6.1）：取会话日志文件的 mtime。此前取的是目录 mtime——日志是原地追加，目录时间只在新建/删除文件时才变，长期使用的会话会被排到末尾、落进「30 天未动」过滤
10. **接口准入**（v0.6.1）：插件路由与官方 `/api` 走同一套 Host/Origin 校验和浏览器认证（复用 DSH 的 `connection.requestRejection`），防 DNS rebinding。因此 `curl` 等不带登录 Cookie 的请求会得到 401：请通过 `dsh web` 打印的地址访问；用非本机地址的域名访问时，需将它加入 `trustedHosts`（与官方 `/api` 的要求相同）

**旧版 DSH 回退**：在线解除归档走 workspaceRegistry 内部状态机，插件启动时自动探测能力；不可用时隐藏还原入口，可在 DSH 停止时运行 `node tools/unhide.mjs <sessionId>` 离线找回。旧版同样无法在重启时清理归档 ghost（能力缺失时 reconcile 静默跳过）。

**任意渠道 id（IM 等）**：DSH 核心约定 SessionId 是 unvalidated 字符串（核心落盘前也一律转义），插件同理——id 白名单只做防注入（`/ \ 空白` 等仍拒绝），不假设字符集。含 `:`/`@` 的 IM 渠道 id（如 `im:weixin_...@im.wechat`）可正常删除/还原；回收站条目名用与核心 `encodeSegment` 相同的 `~XXXX` 转义（Windows 保留字符安全），还原/清空的会话 id 始终取自条目内 `meta.json`，绝不反解条目名。

**兼容性**：同时支持新版（0.1.5+，`sessionPersistence.list()` 返回 `{header, revision, sizeBytes}` 快照）与旧版（≤0.1.1-rc.x，直接返回 header 数组）两代持久化接口——v0.4.0 在 DSH 0.1.5 上 `/list`、`/trash` 全部 500（"reading 'length'"）的问题已在 v0.4.1 修复。

## 开发

```sh
npm test   # node test/smoke.mjs && node test/render.mjs
```

**发布新版本**：把 `package.json` 的 `version` 和 `CHANGELOG.md` 改好并合入 `main`，再推送同名的 `vX.Y.Z` 标签。GitHub Actions 会跑测试，然后按顺序尝试两种发布方式：

1. **npm 可信发布（OIDC）**：仓库里不保存令牌，需要在 npmjs.com 的包设置里配置一次，步骤写在 `.github/workflows/publish.yml` 的顶部注释里。本仓库创建于 2026-07-15 之后，npm 目前会拒绝这类仓库的可信发布（[npm/cli#9969](https://github.com/npm/cli/issues/9969)），修复前走不通。
2. **仓库密钥 `NPM_TOKEN`**：一个 npm 粒度访问令牌（`@xohmai/dsh-session-delete`，Read and write；选「stage only」最安全）。走这条路时，版本总是先进入 npm 的暂存区，到 npmjs.com 的 Staged Packages 点 Approve（需要两步验证）后上线——这是 npm 推荐的做法。

```sh
git tag vX.Y.Z && git push origin vX.Y.Z
```

标签必须与 `package.json` 的版本号一致；该版本已经在 npm 上时，工作流会直接跳过。

**GitHub Release**：每个版本的说明放在 `.github/release-notes/vX.Y.Z.md`，推送到 `main` 后由工作流自动创建或更新对应的 Release。文件格式写在 `.github/workflows/releases.yml` 的顶部注释里。

## License

Apache-2.0
