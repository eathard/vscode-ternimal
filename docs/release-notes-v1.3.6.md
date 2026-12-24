# Ternimal v1.3.6 — 全量审计修复：传输层/主进程/中继稳定性与安全加固

本版本包含自 `v1.3.5` 以来的多项修复以及一次全仓库代码审计修复，涵盖 **Electron 主进程**、**渲染进程 / Web 端** 与 **中继服务端** 的稳定性、竞态条件、资源泄漏及安全加固。

## 修复

### 1. 主进程与安全加固（`src/main/`）

- **托盘访问信息窗 XSS 防护与多实例修复（`tray.ts`）**：`accessInfoHtml()` 对所有动态字段执行 HTML 转义并校验 `qrDataUrl` 格式；修复 BGRA 亮度通道顺序；`rebuildMenu()` tooltip 保留多实例标识；防止双击重复弹出访问信息窗；`accessUrl()` 在 loopback 绑定下使用实际监听地址。
- **外部链接与单实例启动保护（`main.ts`）**：`will-navigate` 仅对 `http(s):` 调用 `shell.openExternal()`；`second-instance` 增加 `app.isReady()`、服务端就绪与退出状态守卫。
- **PTY 环境隔离与边界防护（`ptyManager.ts` / `sessionRegistry.ts`）**：新建 shell 时移除 `TERNIMAL_TOKEN`、`TERNIMAL_RELAY_MASTER`、`TERNIMAL_RELAY_URL`；`write()`/`resize()` 捕获已退出 PTY 异常并校验 `cols`/`rows` 为有限整数且夹紧至 `1..1000`；Win32 强杀重试计时器保持存活至进程真正退出；`SessionRegistry.dispose()` 修正 `clearInterval` 并置空定时器引用。
- **自备证书保护（`certManager.ts`）**：`certPathOverride` 不再回退到自签名重签路径，避免非 `.pem` 或缺失/损坏的自定义证书被静默覆盖。
- **连接绑定 nonce 防洪泛锁死（`authManager.ts` / `remoteServer.ts`）**：新增 `verifyRelayChallenge()` 按连接校验单次 nonce，避免未认证连接洪泛驱逐活跃 nonce 并误锁 `__relay__`。
- **插件宿主与控制器竞态修复（`pluginHost.ts` / `relayController.ts`）**：串行化 `stop()` 与 `applySettings()`，增加退出守卫避免关闭后重启插件；对 stale child 的消息与销毁做归属守卫；`caPath` 清空时删除 `NODE_EXTRA_CA_CERTS`；修复 `issueSubCode()` 返回被 RPC `id` 覆盖的问题；分享 URL 片段对 `subCode` 做 `encodeURIComponent`；`handleExitClearMaster()` 不再要求 `enabled`。
- **远端服务清理与校验（`remoteServer.ts`）**：捕获 `upgrade` 中非法 `req.url`；远程 `create` 校验 `stat.isFile()` 与 `cwd` `realpath`（兼容 Windows 默认 shell 名）并广播几何所有权；统一 `cleanupClient()` 清理 `authDeadline` 与几何状态；会话退出时清理 `geoForceLast`。
- **其他（`instanceIdentity.ts` / `ringBuffer.ts`）**：`--ternimal-instance=` 支持截断防护；`RingBuffer` 拒绝 `NaN` / 非有限容量。

### 2. 渲染进程、Web 端与共享层（`src/renderer/` / `src/web/` / `src/shared/`）

- **中继传输层稳定性（`webSocketTransport.ts`）**：
  - 非致命应用错误帧（`4003`/`4004`）不再把已就绪中继连接切回 `connecting`（避免误显示重连横幅并永久丢弃输入/resize）；致命错误 `4005`/`4002` 清理握手定时器。
  - LAN 模式建连即置为 `ready`、断线切回 `connecting`，恢复重连回放自愈与几何所有权同步。
  - `activateE2EE()` 等待 `e2eeInQueue` 冲洗完毕后再执行 `relayAuthOk()`，避免重连时对已关闭会话误发 `attach`。
  - 建连前网络失败不再计入 `preAuthFailures` 认证重试上限；忽略非对象 JSON；离线丢弃 `geo-claim`/`geo-release`；`createTab` 超时同时从 `outbox` 移除；并发 `createTab()` 分配不同会话 ID；重连重置 `geoClientIdValue`。
- **初始终端尺寸同步（`xtermWrapper.ts` / `terminalTab.ts`）**：将 `onResize` 监听提前到初始 `fit()` / `attachToDom()` 之前，避免新标签页卡在 `80×24`；捕获 `clipboardRead()` 拒绝；隐藏标签页跳过 `applyFollowScale()`。
- **标签页、搜索、主题与设置（`terminalApp.ts` / `themeManager.ts` / `relaySettings.ts` / `i18n.ts` / `softKeys.ts` / `e2ee.ts`）**：
  - `onTabActivated` 延后至 `attach(id)` 之后触发；`reconcileTabs()` 批量移除失效标签后再重选活跃标签。
  - 切换/关闭标签页同步重置或重绑 `SearchBar`；`disposeTab()` 清理 `createdHere`/`reconnectHeal`；快捷键兼容 Caps Lock；空标签时保护 `Ctrl+Tab`。
  - `ThemeManager` 包装 `localStorage` 并使用 `hasOwnProperty` 检查。
  - 补全缺失的 i18n 键 `settings.relay.ttl`（中/英）；修复子码预览弹窗异步竞态、补齐续期/吊销错误处理、`Escape` 监听挂至 `document`。
  - `openFrame()` 对非对象 JSON 返回 `null`；`softKeys.ts` 移除重复拖拽监听、改用 `window` 捕获拖拽结束并校验坐标有限性。
  - 传输实例替换时自动重绑 UI 与自适应逻辑。

### 3. 中继服务端与打包脚本（`relay/` / `build/`）

- **探测、限速与鉴权（`server.mjs` / `ratelimit.mjs`）**：2.5s 僵尸 ping 探测回调复核主码吊销/到期并恢复 `ch.masterEntry`，连接提前关闭时清理探测定时器；`GET/DELETE /api/channels/subcodes` 与 `/pipe` 接入 IP 限速；`/renew` 先鉴权再查子码；管理员登录并发闸返回 `429` 而非误扣密码失败；`PUT /api/admin/access` 放宽请求体上限至 64 KiB 并规范返回 `413`；清理 `firstFrameGuard`/`onJoin` 提前关闭的定时器；保护 `upgrade` URL 与静态路径 `decodeURIComponent`；校验 `channelId` 类型；识别 `::ffff:127.0.0.1` 代理地址；`RateLimiter` 在 `lockMs > windowMs` 时保留有效锁定并优先淘汰未锁定记录。
- **插件、子码、口令与配置（`relayPlugin.mjs` / `store.mjs` / `token.mjs` / `config.mjs`）**：子码签发回传 `subCodeId` 避免被 RPC `id` 覆盖；忽略旧控制连接迟到事件并增加 `starting` 状态 30s 超时；永久子码续期 `{ days }` 不再被降级；子码 TTL 严格夹紧到 `1..168h`；口令 URL 使用 `new URL()` 校验并拒绝 HTML 特殊字符；配置拒收非对象 JSON 并使用唯一临时文件名原子写入；通道收割解除挂接并哈希化 join 子码限速键。
- **管理页与 CLI（`adminPage.mjs` / `cli.mjs`）**：重新生成口令时重置 `lastIss` 卡片避免混用旧主码；补齐 `tok-copy` 剪贴板回退；非 401 错误停止无限刷新循环；`list-masters` 正确显示永久主码；`renew-master` 校验 `--days`；`serve` 启动警告同时检查 `cfg.masters`。
- **打包幂等（`build/afterPack.js`）**：重复执行打包钩子不再二次包裹启动脚本。
- **回放裁剪（`wsProtocol.ts`）**：回放按 25% 步长裁剪以尽量保留最近输出。

## 回归测试与质量门禁

- 新增回归用例：`webSocketTransport.test.ts`（12 用例）、`certManager.test.ts`（4 用例）、`ringBuffer.test.ts`、`e2ee.test.ts`、`store.test.mjs`、`token.test.mjs`。
- 全部通过：`tsc --noEmit` ✓ · `oxlint` 0 warnings / 0 errors · `vitest` 102/102 · `verify:m1` 8/8 · `verify:m2` 18/18 · `verify:m4` ✓ · `verify:relay` 全矩阵（`relay-e2e` 14/14、`relay-matrix` 7/7、`relay-admin` 11/11、`relay-takeover` 6/6、`relay-token` 6/6）· `npm run pack:linux` ✓。

## 安装包与校验和（仅 Linux）

| 平台 | 文件 | 大小 | MD5 |
|---|---|---|---|
| Linux x64 (deb) | `ternimal_1.3.6_amd64.deb` | 75.0 MB | `70a4491fe9634cde3a8c8cd78d61038b` |
| Linux x64 (AppImage) | `Ternimal-1.3.6.AppImage` | 108.8 MB | `92def7c1e3bf87a28c2fb89a4ba405ab` |

**完整变更**：[v1.3.5...v1.3.6](https://github.com/eathard/vscode-ternimal/compare/v1.3.5...v1.3.6)
