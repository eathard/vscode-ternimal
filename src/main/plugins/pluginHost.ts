// PluginHost (WBS-R2-A) — relay 插件的进程宿主。
//
// 隔离承诺（relay-design §4.1）：插件逻辑全部运行于 Electron
// utilityProcess 子进程，主进程只收发消息；关闭 = kill 子进程（超时强杀），
// socket 清理与代码卸载由 OS 一次完成；主进程退出时 utilityProcess 自动
// 跟随死亡（另挂 will-quit 兜底 + fork 模式的 disconnect 孤儿保护）。
//
// 崩溃韧性（TC-R2-07）：子进程意外退出 → 指数退避自动重启重连；
// 控制通道断链由插件子进程内部退避重连（TC-R2-08）。

import { utilityProcess, type UtilityProcess, app } from 'electron';
import type { RelayPluginState, RelayStatusEvent } from '../../shared/ipcChannels';
export type { RelayPluginState, RelayStatusEvent };

/**
 * NODE_EXTRA_CA_CERTS 注入（覆盖式：该变量只接受单一路径，冒号拼接会使整串失效）。
 * 配置的 caPath 为权威来源；env 已有值时以配置覆盖。
 */
function caEnvSet(env: NodeJS.ProcessEnv, caPath: string): void {
  env.NODE_EXTRA_CA_CERTS = caPath;
}
import * as path from 'path';
import { EventEmitter } from 'events';

export interface RelayPluginConfig {
  relayUrl: string;
  masterCode: string;
  localPort: number;
  /** 自签 relay 根证书 PEM（子进程 NODE_EXTRA_CA_CERTS 用）；空 = 公共 CA */
  caPath: string;
  /** 本机自签证书 SHA-256 指纹（colon-hex）；空 = 跳过钉扎（仅开发）。 */
  fingerprint: string;
}

export interface RelayPluginEvents extends EventEmitter {
  on(event: 'status', listener: (e: RelayStatusEvent) => void): this;
  on(event: 'stopped', listener: () => void): this;
  emit(event: 'status', e: RelayStatusEvent): boolean;
  emit(event: 'stopped'): boolean;
}

export class RelayPluginHost extends (EventEmitter as new () => RelayPluginEvents) {
  private child: UtilityProcess | null = null;
  private cfg: RelayPluginConfig | null = null;
  private state: RelayPluginState = 'stopped';
  private stopping = false;
  private stopPromise: Promise<void> | null = null;
  private restartAttempts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private lastPid = 0;
  private reqSeq = 0;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();

  get currentState(): RelayPluginState {
    return this.state;
  }

  /** 解析插件模块路径：打包形态优先，dev 回退到仓库源码。 */
  static modulePath(): string {
    const appPath = app.getAppPath();
    const candidates = [
      path.join(appPath, 'dist', 'plugins', 'relayPlugin.mjs'),
      path.join(appPath, 'relay', 'src', 'plugin', 'relayPlugin.mjs'),
    ];
    // 同步探测不可用于 asar 内文件存在性？app.getAppPath 下 fs 可用（asar 透明）。
    const fs = require('fs') as typeof import('fs');
    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) return c;
      } catch {
        /* asar/权限异常 → 试下一个 */
      }
    }
    return candidates[0];
  }

  start(cfg: RelayPluginConfig): void {
    if (this.child) return;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.cfg = cfg;
    this.stopping = false;
    this.spawn();
  }

  private spawn(): void {
    if (!this.cfg || this.child) return;
    this.state = 'starting';
    const childEnv = { ...process.env };
    if (this.cfg?.caPath) {
      // 自签 relay（如 Caddy internal CA）：子进程 Node 信任该根证书
      caEnvSet(childEnv, this.cfg.caPath);
    } else {
      delete childEnv.NODE_EXTRA_CA_CERTS;
    }
    const child = utilityProcess.fork(RelayPluginHost.modulePath(), [], {
      serviceName: 'ternimal-relay-plugin',
      stdio: 'inherit',
      env: childEnv,
    });
    this.child = child;

    child.on('message', (msg: Record<string, unknown>) => {
      if (this.child !== child) return;
      this.onChildMessage(msg);
    });
    child.once('exit', (code) => {
      // 若 stop() 强杀超时后已 start() 拉起新子进程，忽略旧子进程迟到的 exit 事件，
      // 防止误置空新 child 引用或触发双进程并行。
      if (this.child !== child) return;
      this.child = null;
      this.rejectAllPending(new Error(`relay plugin exited (${code})`));
      if (this.stopping) {
        this.setState('stopped', `exit ${code}`);
        this.emit('stopped');
        return;
      }
      // 崩溃韧性：退避重启（1s → 30s 封顶，抖动）
      this.restartAttempts += 1;
      const delay = Math.min(1000 * 2 ** (this.restartAttempts - 1), 30_000) * (0.7 + Math.random() * 0.6);
      this.setState('reconnecting', `plugin exited (${code}), restart in ${Math.round(delay)}ms`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.stopping) this.spawn();
      }, delay);
    });

    child.postMessage({ type: 'config', config: this.cfg });
  }

  private onChildMessage(msg: Record<string, unknown>): void {
    const type = msg['type'];
    const pid = Number(msg['pid'] ?? this.lastPid ?? 0);
    if (pid) this.lastPid = pid;
    if (type === 'status') {
      const s = msg['state'] as RelayPluginState;
      if (s === 'registered') this.restartAttempts = 0;
      this.setState(s, String(msg['detail'] ?? ''), Number(msg['pipes'] ?? 0), pid);
      return;
    }
    if (type === 'cmd-reply') {
      const id = Number(msg['id']);
      const p = this.pending.get(id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(id);
        if (msg['ok']) p.resolve(msg);
        else p.reject(new Error(String(msg['error'] ?? `status ${msg['status']}`)));
      }
      return;
    }
    // pipe-open/pipe-closed/pipe-aborted/relay-error/ready → 状态事件细节
    if (typeof type === 'string') {
      this.emit('status', { state: this.state, detail: type, pipes: Number(msg['pipes'] ?? 0), pid });
    }
  }

  private setState(state: RelayPluginState, detail: string, pipes = 0, pid = 0): void {
    this.state = state;
    if (pid) this.lastPid = pid;
    this.emit('status', { state, detail, pipes, pid: pid || this.lastPid });
  }

  /** 停止并卸载：通知 → 3s 宽限 → 强杀（TC-R2-03/04）。 */
  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.doStop().finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  private async doStop(): Promise<void> {
    this.stopping = true;
    this.restartAttempts = 0;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    if (!child) {
      this.state = 'stopped';
      return;
    }
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    try {
      child.postMessage({ type: 'shutdown' });
    } catch {
      /* already dead */
    }
    const force = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already dead */
      }
    }, 3000);
    let maxWait: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        exited,
        new Promise<void>((r) => {
          maxWait = setTimeout(r, 3500);
        }),
      ]);
    } finally {
      clearTimeout(force);
      if (maxWait) clearTimeout(maxWait);
    }
    try {
      child.kill();
    } catch {
      /* already dead */
    }
    if (this.child === child) {
      this.child = null;
      this.state = 'stopped';
    }
    this.rejectAllPending(new Error('relay plugin stopped'));
  }

  private rejectAllPending(err: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  // ---- 主进程 UI 面板所需的请求面（WBS-R2-F 由上层调用） ----

  async issueSubCode(label?: string, ttlHours?: number): Promise<{ subCode: string; id: string; expiresAt: number }> {
    const reply = (await this.request({ cmd: 'issue-subcode', label, ttlHours })) as Record<string, unknown>;
    return {
      subCode: String(reply['subCode'] ?? ''),
      id: String(reply['subCodeId'] ?? reply['id'] ?? ''),
      expiresAt: Number(reply['expiresAt'] ?? 0),
    };
  }

  async listSubCodes(): Promise<unknown[]> {
    const reply = (await this.request({ cmd: 'list-subcodes' })) as Record<string, unknown>;
    return (reply['subcodes'] as unknown[]) ?? [];
  }

  async revokeSubCode(subCodeId: string, opts: { purge?: boolean } = {}): Promise<void> {
    await this.request({ cmd: 'revoke-subcode', subCodeId, purge: opts.purge === true });
  }

  /** 人工意图的强制接管/夺回（occupied=在别处使用 / parked=被接管 状态时由面板触发）。 */
  async forceRegister(): Promise<void> {
    await this.request({ cmd: 'force-register' });
  }

  /** 子码续期：days 天顺延；permanent=true 转长期。返回新 expiresAt（长期=null）。 */
  async renewSubCode(subCodeId: string, opts: { days?: number; permanent?: boolean }): Promise<number | null> {
    const r = (await this.request({
      cmd: 'renew-subcode', subCodeId,
      days: opts.days, permanent: opts.permanent === true,
    })) as { ok?: boolean; expiresAt?: number | null; status?: number };
    if (!r?.ok) throw new Error(`renew failed (${r?.status ?? 'no reply'})`);
    return r.expiresAt ?? null;
  }

  private request(payload: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.child) return reject(new Error('relay plugin not running'));
      const id = ++this.reqSeq;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('relay plugin request timeout'));
      }, 10_000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.postMessage({ type: 'cmd', id, ...payload });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}
