# Ternimal v1.3.5 — 连接稳定性与安全加固：代际隔离、握手看门狗、认证竞态闭合

本版本不含新功能，聚焦三类线上隐患：**旧连接的异步回调污染新连接**、
**半开 socket 让界面无限卡在 connecting**、**E2EE 密钥派生窗口内的明文泄漏**。
另有中继侧「健康持有方被误踢」与证书过期不重签两个长期潜伏缺陷修复。

## 修复

### 1. 传输层：代际隔离 + 握手看门狗（`webSocketTransport.ts`）

- **connGen 代际隔离**：握手超时或重连后，旧连接上仍在飞的
  `answerChallenge` / `activateE2EE` / `sendRaw` / `handleMessage`
  异步回调一律丢弃，不再写入新连接的 `e2eeKey` 或误触发 `denied`。
  此前旧连接的密钥派生结果可能覆盖新连接状态，表现为「刚连上又掉线」。
- **15s 握手看门狗**：移动网络切换或半开挂起时 OS TCP 超时可达分钟级，
  现在主动 `terminate()` 并进入退避重连，界面不再无限卡在 connecting。
- **失败风暴计数**：`preAuthFailures`（认证前）/ `preOpenLanFailures`（建连前）
  独立计数；relay 瞬态关闭码（4003 HOST_OFFLINE、4004 BUSY）不再被误判
  为 `denied` 而停止重试。
- **未就绪期间丢弃 input/resize**：不再积压到 outbox 重连后盲目注入 PTY
  （曾可把离线期间的按键在恢复后一次性执行）。
- **attach 不再重复入 outbox**：未就绪时不发送，由 `onopen` / `relayAuthOk`
  统一遍历 `attachedIds` 补发一次，消除双份 attach 与双倍回放。
- **E2EE 解密串行队列**（`e2eeInQueue`）：大回放帧（如 200KB）与紧随的
  实时帧按到达顺序解封，不再因解密耗时差异乱序输出。
- `createTab` 超时后清理 `tabs` 监听器，避免监听器泄漏。

### 2. 主进程：认证竞态闭合与令牌轮换（`remoteServer.ts` / `tray.ts`）

- **authInFlight**：E2EE 密钥派生完成前保持 `authenticated=false`，
  堵住异步窗口内 `subscribeRegistry()` 推送**明文** `tabs` / `title`
  的泄密路径；派生成功后才置位并回 `auth-ok{enc:1}`。
- **disconnectAllClients()**：托盘「重置访问令牌」立即踢出全部已连接
  远程客户端，旧会话即时失效（此前只换令牌、已有连接可继续用到断开）。
- 关闭连接时清理 `authDeadline`；`rawSend` 校验 `clients` 归属，
  防止向已移除客户端写帧。

### 3. 证书过期自愈（`certManager.ts`）

判定过期改用 `crypto.X509Certificate.validTo` 读取 ASN.1 有效期。
旧实现用正则 `/Not After\s*:/` 匹配 PEM 文本，**在标准 PEM 上永远匹配不到**，
等于有效期校验从未生效——证书过期后所有客户端吃 TLS 错误且无自愈。
解析失败亦按过期处理并重签。`certPathOverride`（用户自备证书）不参与重签。

### 4. 插件宿主与 IPC 生命周期（`pluginHost.ts` / `ipcHandlers.ts` / `relayController.ts`）

- `stop()` 强杀超时后已 `start()` 拉起新子进程时，忽略旧子进程迟到的
  `exit`，防止误置空新 `child` 引用或出现双进程并行。
- pending 请求带超时定时器，resolve / reject / 批量拒绝时统一清理。
- IPC 注销时 `removeHandler`，避免热重载后重复注册抛错。

### 5. 中继语义（`relay/`）

- **占用探测改用独立 `probePong` 标志**：不再复用 `prev.alive`——`sweep()`
  每 30s 清零 `alive`，共享字段会把健康持有方误判为僵尸踢掉（换机时
  反而把正常在线主机踢下线）。
- **子码 GC 增加 24h 宽限期 + `revokedAt`**：已吊销/过期书签短期内仍返回
  4009/4008，而不是退化成 4001 BAD_CODE 触发限速锁；`byCode` 超 10k 条时
  忽略宽限期强制回收。
- **长期子码（`expiresAt=null`）判定修正**：管理页此前把永久子码显示为
  「已过期」，CSV 导出也会抛 `Invalid Date`；现正确显示「有效 / 长期」，
  导出标注 `permanent`。
- **relayPlugin `dialPipe`**：建连期监听器在 `splice()` 前卸载，否则
  `abort()` 会先于 `splice()` 的 close/4xxx 透传触发而硬杀已就绪管道；
  新增 15s dial 超时。
- `clearControlTimers()` 统一清理重连/占用探测定时器；`dialControl`
  立即终止被取代的旧控制连接；`shutdown` 时一并清理。

## 验证

新增回归用例（撤销修复即红）：

- `src/renderer/transport/webSocketTransport.test.ts`（新文件，7 用例）：
  connecting 期 attach 只发一次、离线 input/resize 丢弃、createTab 监听器
  不泄漏、4003 超过 8 次仍继续重试不被误判 denied、旧连接 activateE2EE
  不污染新连接、入站 E2EE 大小帧保序、握手超时只计一次 preAuthFailures
- `certManager.test.ts`：7 天内到期证书触发重签
- `verify-relay-e2e` **E2E-14**：真实 relayPlugin 4005→4001 致命关闭码透传
  + occupied→forceRegister 后无重连残留
- `verify-relay-takeover` **T-06**：探测期间 `sweep()` 刷新 `alive` 不得
  误踢健康持有方
- `verify-relay-admin` **A-01**：长期子码判定与 CSV `permanent` 标注

## 质量门禁

vitest 88/88 · registry 8/8 · ws-protocol 18/18 · reconnect 8/8 ·
relay 14/14 · relay-e2e 14/14 · relay-matrix 7/7 · relay-admin 11/11 ·
relay-takeover 6/6 · relay-token 6/6 · `npm run verify` 全矩阵 ✓ ·
tsc strict ✓ · oxlint 0 warnings / 0 errors

线路兼容性：本版本未新增/删除帧类型或字段，无线协议变更
（见 `docs/wire-compatibility.md`）。

## 安装包与校验和（仅 Linux）

| 平台 | 文件 | 大小 | MD5 |
|---|---|---|---|
| Linux x64 (deb) | `ternimal_1.3.5_amd64.deb` | 75.0 MB | `cecff5b38bcc1d4cfc3482a42677a10b` |
| Linux x64 (AppImage) | `Ternimal-1.3.5.AppImage` | 108.8 MB | `dc4b36fa22d349b122b62a4586988f88` |

**完整变更**：[v1.3.4...v1.3.5](https://github.com/eathard/vscode-ternimal/compare/v1.3.4...v1.3.5)

> 升级提示：本次「重置访问令牌」会立即断开所有已连接的远程客户端，
> 属预期行为；证书若已过期会在启动时自动重签，浏览器端需重新接受一次
> 自签证书。
