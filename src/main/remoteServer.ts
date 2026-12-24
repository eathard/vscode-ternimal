// RemoteServer (M3: HTTPS + auth; see technical design §2.5/§2.9).
//
// Changes from M2:
//   - TLS always on (cert/key injected; plain HTTP gets nothing usable)
//   - GET/POST /login with the self-contained login page (shows cert
//     fingerprint for eyeball anti-MITM)
//   - Everything except /login and /health requires a valid session cookie
//   - WS upgrade validates the cookie BEFORE handleUpgrade (401 otherwise)
//   - Per-IP failed-login rate limiting handled by AuthManager
//   - maxSessions cap from config enforced on `create`
//
// Carried over from M2: ws maxPayload guard, BAD_MESSAGE disconnect,
// heartbeat sweep (pong + slow-client backlog), replay-on-attach.

import * as https from 'https';
import type { IncomingMessage, ServerResponse } from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { URL } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { SessionRegistry } from './sessionRegistry';
import { t, Locale, detectLocale } from '../shared/i18n';
import { AuthManager } from './authManager';
import type { SessionInfo, DataPayload, ExitPayload, TitlePayload } from '../shared/ipcChannels';
import {
  WS,
  encodeServerMessage,
  fitReplayToBudget,
  parseClientMessage,
  type ClientMessage,
  type ServerMessage,
  type WsTabsMsg,
  type WsAttachedMsg,
  type WsDataMsg,
  type WsExitMsg,
  type WsTitleMsg,
  type WsErrorMsg,
  type WsAuthOkMsg,
  type WsAuthChallengeMsg,
  type WsGeoOwnershipMsg,
} from '../shared/wsProtocol';
import { GeoArbiter } from './geoArbiter';
import { sealFrame, openFrame } from '../shared/e2ee';

export interface RemoteServerOptions {
  /** UI locale for served pages (default: env TERNIMAL_LOCALE, else en). */
  locale?: Locale;
  registry: SessionRegistry;
  auth: AuthManager;
  tls: { cert: string; key: string };
  /** Listen port; 0 = ephemeral (tests). Default 8443. */
  port?: number;
  /** Bind address. Default 0.0.0.0 (design: LAN/VPN only). */
  host?: string;
  /** Static web root; missing dir is tolerated (404s). */
  webRoot?: string;
  heartbeatIntervalMs?: number;
  slowClientBytes?: number;
  maxSessions?: number;
  /**
   * WBS-R2-C：允许「loopback 来源 + 无 cookie + 首帧 auth」的中继接入路径。
   * 默认关闭（未启用中继时语义与 M3 完全一致：无 cookie → 401）。
   */
  allowRelayFirstFrameAuth?: boolean;
  /**
   * R-M4-B：中继路径端到端加密（AES-256-GCM，密钥 HKDF(token, nonce)）。
   * 默认关闭；开启后对请求加密的中继连接启用——auth-ok{enc:1} 起双向
   * 业务帧均为 secure 信封，relay/插件全程只见密文。
   */
  relayE2EE?: boolean;
}

interface ClientState {
  /** B+：本连接的稳定 id（几何所有权广播的对端标识）。 */
  id: string;
  ws: WebSocket;
  attached: Set<string>;
  sawPong: boolean;
  /** false until a first-frame `auth` succeeds (relay/loopback path only). */
  authenticated: boolean;
  /** true while async E2EE key derivation is pending for auth-response. */
  authInFlight: boolean;
  authDeadline: NodeJS.Timeout | null;
  /** R-M4-A: 本连接签发的挑战 nonce（认证成功/失败即清）。 */
  authNonce: string | null;
  /** R-M4-B: E2E 会话密钥（auth-ok{enc:1} 起生效；null = 明文）。 */
  e2eeKey: CryptoKey | null;
  /** R-M4-B: 加密发送链（Promise 串行，保证 seal 完成顺序 = 发送顺序）。 */
  e2eeQueue: Promise<void>;
  /** R-M4-B: 解密接收链（Promise 串行，防止乱序及断线后执行）。 */
  e2eeInQueue: Promise<void>;
  /** 客户端能力宣告（auth-response.caps，wire-compat 协商通道；未知项
   * 原样保留——由使用方按需检查，host 不解释）。 */
  caps: string[];
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
  '.woff2': 'font/woff2',
};

export class RemoteServer {
  private readonly registry: SessionRegistry;
  private readonly auth: AuthManager;
  private readonly tls: { cert: string; key: string };
  private readonly port: number;
  private readonly host: string;
  private readonly webRoot: string;
  private readonly heartbeatIntervalMs: number;
  private readonly slowClientBytes: number;
  private readonly maxSessions: number;
  private readonly allowRelayFirstFrameAuth: boolean;
  private relayE2EE: boolean;

  private server: https.Server | null = null;
  private wss: WebSocketServer | null = null;
  private clients: Set<ClientState> = new Set();
  /** B+ 几何所有权仲裁（'local' = Electron 窗口）。 */
  readonly geo = new GeoArbiter();
  /** P1：force 申请限流（key=`clientId:sessionId` → 上次毫秒）。 */
  private readonly geoForceLast = new Map<string, number>();
  private nextClientId = 1;
  private geoLocalBroadcast: ((msg: WsGeoOwnershipMsg) => void) | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private unsubscribeRegistry: (() => void)[] = [];
  private actualPort = 0;
  certFingerprint = ''; // set by owner for the login page (WBS-M3-A display)
  locale: Locale = detectLocale(process.env.TERNIMAL_LOCALE);

  constructor(opts: RemoteServerOptions) {
    this.registry = opts.registry;
    this.auth = opts.auth;
    this.locale = opts.locale ?? this.locale;
    this.tls = opts.tls;
    this.port = opts.port ?? 8443;
    this.host = opts.host ?? '0.0.0.0';
    this.webRoot = opts.webRoot ?? path.join(__dirname, '..', 'web');
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? WS.HEARTBEAT_INTERVAL_MS;
    this.slowClientBytes = opts.slowClientBytes ?? WS.SLOW_CLIENT_BYTES;
    this.maxSessions = opts.maxSessions ?? 16;
    this.allowRelayFirstFrameAuth = opts.allowRelayFirstFrameAuth ?? false;
    this.relayE2EE = opts.relayE2EE ?? false;
  }

  /** R-M4-B：运行时切换中继 E2E 加密（仅影响此后新建的认证会话）。 */
  setRelayE2EE(v: boolean): void {
    this.relayE2EE = v;
  }

  /** Start listening. Resolves with the actual port (useful for port 0). */
  start(): Promise<number> {
    if (this.server) return Promise.resolve(this.actualPort);

    this.server = https.createServer({ cert: this.tls.cert, key: this.tls.key }, (req, res) => {
      this.handleHttp(req, res).catch((err) => {
        try {
          res.writeHead(500).end('internal error');
        } catch {
          /* response already gone */
        }
        console.error('[Ternimal] HTTP handler error:', err);
      });
    });

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: WS.MAX_MESSAGE_BYTES,
    });

    this.server.on('upgrade', (req, socket, head) => {
      let pathname: string;
      try {
        ({ pathname } = new URL(req.url || '/', 'https://localhost'));
      } catch {
        socket.destroy();
        return;
      }
      if (pathname !== WS.PATH) {
        socket.destroy();
        return;
      }
      // WBS-M3-C: reject unauthenticated upgrades before any WS traffic.
      const token = this.auth.tokenFromCookieHeader(req.headers.cookie);
      if (this.auth.isValidSession(token)) {
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
          this.registerClient(ws, false);
        });
        return;
      }
      // WBS-R2-C: relay path — loopback origin may upgrade without a cookie,
      // but the connection stays unauthenticated until a first-frame `auth`
      // with the real access token (presented end-to-end by the remote client
      // through the plugin's tunnel; the plugin never sees or holds it).
      // 仅在显式启用中继时开放（默认关：无 cookie → 401 语义不变，TC-M3-04）。
      const remote = req.socket.remoteAddress ?? '';
      const isLoopback =
        remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
      if (this.allowRelayFirstFrameAuth && isLoopback) {
        // Complete the upgrade even while the relay-auth window is locked,
        // then close with RATE_LIMITED (4002). An HTTP 401 here aborts the
        // plugin's pipe as an opaque socket error — the relay could only
        // relay-side-close the phone with 1000, web clients treated it as
        // transient and retried forever, which re-armed the lock (2026-09-12
        // incident: one stale tab with a rotated-out token wedged the shared
        // relay window so valid clients were rejected too).
        const locked = this.auth.isRelayLocked();
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
          const client = this.registerClient(ws, true);
          if (locked) {
            this.failWith(client, WS.ERROR_CODES.RATE_LIMITED, 'relay auth locked');
          }
        });
        return;
      }
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
    });

    this.subscribeRegistry();

    return new Promise((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.port, this.host, () => {
        this.actualPort = (this.server!.address() as import('net').AddressInfo).port;
        // eslint-disable-next-line no-console
        console.warn(
          `[Ternimal] RemoteServer (HTTPS, token-auth) listening on ` +
            `https://${this.host}:${this.actualPort} — LAN/VPN only.`
        );
        this.startHeartbeat();
        resolve(this.actualPort);
      });
    });
  }

  stop(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.unsubscribeRegistry.forEach((fn) => fn());
    this.unsubscribeRegistry = [];
    for (const client of this.clients) {
      if (client.authDeadline) clearTimeout(client.authDeadline);
      client.ws.terminate();
    }
    this.clients.clear();
    const closeWss = this.wss
      ? new Promise<void>((r) => this.wss!.close(() => r()))
      : Promise.resolve();
    const closeHttp = this.server
      ? new Promise<void>((r) => this.server!.close(() => r()))
      : Promise.resolve();
    this.wss = null;
    this.server = null;
    return Promise.all([closeWss, closeHttp]).then(() => undefined);
  }

  getPort(): number {
    return this.actualPort;
  }

  get connectedClients(): number {
    return this.clients.size;
  }

  /** 主动踢出全部已连接远程客户端（用于托盘「重置访问令牌」即时使旧会话失效）。 */
  disconnectAllClients(code: number = WS.ERROR_CODES.AUTH_REQUIRED, reason = 'token rotated'): void {
    for (const client of [...this.clients]) {
      this.failWith(client, code, reason);
    }
  }

  // ---------- HTTP ----------

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'https://localhost');
    const ip = req.socket.remoteAddress ?? 'unknown';
    const authed = this.auth.isValidSession(
      this.auth.tokenFromCookieHeader(req.headers.cookie)
    );

    // Open routes: health probe + auth page/submit. Everything else gated.
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
      return;
    }

    // /login is kept as a GET alias (bookmarks); the POST target is /auth.
    if (url.pathname === '/login' || url.pathname === '/auth') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const badToken = url.searchParams.get('e') === '1';
        const locked = this.auth.isLocked(ip);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(authPageHtml(this.locale, this.certFingerprint, badToken, locked));
        return;
      }
      if (req.method === 'POST') {
        const body = await this.readBody(req);
        const token = new URLSearchParams(body).get('token') ?? '';
        const result = this.auth.login(ip, token);
        if (result.ok && result.cookie) {
          res.writeHead(303, { 'Set-Cookie': result.cookie, Location: '/' }).end();
        } else if (result.status === 429) {
          res.writeHead(429, { 'Retry-After': String(Math.ceil((result.retryAfterMs ?? 60000) / 1000)) });
          res.end('too many attempts — locked for 1 minute');
        } else {
          res.writeHead(303, { Location: '/login?e=1' }).end();
        }
        return;
      }
      res.writeHead(405).end();
      return;
    }

    if (!authed) {
      res.writeHead(302, { Location: '/login' }).end();
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }

    // Map / → index.html; /static/<f> → webRoot/<f> with traversal guard.
    let relative: string | null = null;
    if (url.pathname === '/' || url.pathname === '/index.html') {
      relative = 'index.html';
    } else if (url.pathname.startsWith('/static/')) {
      relative = url.pathname.slice('/static/'.length);
    }

    if (!relative) {
      res.writeHead(404).end('not found');
      return;
    }

    const filePath = path.normalize(path.join(this.webRoot, relative));
    // Defense: normalized path must stay inside webRoot.
    if (!filePath.startsWith(this.webRoot + path.sep) && filePath !== this.webRoot) {
      res.writeHead(403).end('forbidden');
      return;
    }

    await new Promise<void>((resolve) => {
      fs.readFile(filePath, (err, data) => {
        if (err) {
          res.writeHead(404).end('not found');
        } else {
          const type =
            CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
          // P2：反点击劫持 + 反嗅探——终端可被嵌进攻击者 iframe 诱导
          // 点击输入命令；nosniff 防 MIME 混淆。
          res.writeHead(200, {
            'Content-Type': type,
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          }).end(req.method === 'HEAD' ? undefined : data);
        }
        resolve();
      });
    });
  }

  private readBody(req: IncomingMessage, limit = 4096): Promise<string> {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > limit) {
          reject(new Error('body too large'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  // ---------- WS wiring ----------

  private registerClient(ws: WebSocket, pendingAuth: boolean): ClientState {
    const client: ClientState = {
      id: `gc-${this.nextClientId++}`,
      ws,
      attached: new Set(),
      sawPong: true,
      authenticated: !pendingAuth,
      authInFlight: false,
      authDeadline: null,
      authNonce: null,
      e2eeKey: null,
      e2eeQueue: Promise.resolve(),
      e2eeInQueue: Promise.resolve(),
      caps: [],
    };
    this.clients.add(client);

    ws.on('pong', () => {
      client.sawPong = true;
    });

    ws.on('message', (raw) => {
      this.handleClientMessage(client, raw.toString());
    });

    ws.on('close', () => {
      this.cleanupClient(client);
    });
    ws.on('error', () => {
      this.cleanupClient(client, true);
    });

    if (pendingAuth) {
      // R-M4-A: 挑战应答——连接即下发 nonce，Token 明文不再经过中继/插件。
      // WBS-R2-C 语义保留：认证前零业务流量、无 bootstrap 推送、5s 时限。
      client.authNonce = this.auth.issueRelayNonce();
      this.sendTo(client, { type: 'auth-challenge', nonce: client.authNonce } as WsAuthChallengeMsg);
      client.authDeadline = setTimeout(() => {
        this.failWith(client, WS.ERROR_CODES.AUTH_REQUIRED, 'auth timeout');
      }, WS.RELAY_AUTH_TIMEOUT_MS);
      return client;
    }

    // Zero-latency bootstrap: push the current tab list immediately.
    // B+：cookie 认证路径同样下发 clientId（web 端对 geo-ownership 广播比对 own）。
    this.sendTo(client, { type: 'auth-ok', clientId: client.id, ...(this.hostCaps.length ? { caps: this.hostCaps } : {}) } as WsAuthOkMsg);
    this.sendTo(client, { type: 'tabs', tabs: this.registry.list() } as WsTabsMsg);
    return client;
  }

  private handleClientMessage(client: ClientState, raw: string): void {
    if (Buffer.byteLength(raw, 'utf8') > WS.MAX_MESSAGE_BYTES) {
      this.failWith(client, WS.ERROR_CODES.BAD_MESSAGE, 'frame too large');
      return;
    }
    const msg = parseClientMessage(raw);
    if (process.env.TERNIMAL_DEBUG) {
      // eslint-disable-next-line no-console
      console.error(`[RemoteServer:debug] msg=${raw.slice(0, 120)} parsed=${msg ? msg.type : 'null'}`);
    }
    if (!msg) {
      this.failWith(client, WS.ERROR_CODES.BAD_MESSAGE, 'malformed message');
      return;
    }

    // R-M4-B: 加密连接上业务帧必须走 secure 信封（明文业务帧 = 协议违例）。
    if (msg.type === 'secure') {
      const key = client.e2eeKey;
      if (!key) {
        this.failWith(client, WS.ERROR_CODES.BAD_MESSAGE, 'unexpected secure frame');
        return;
      }
      client.e2eeInQueue = client.e2eeInQueue
        .then(async () => {
          if (!this.clients.has(client) || client.ws.readyState !== WebSocket.OPEN) return;
          const inner = await openFrame(key, raw);
          if (!this.clients.has(client) || client.ws.readyState !== WebSocket.OPEN) return;
          const parsed = inner === null ? null : parseClientMessage(inner);
          if (!parsed || parsed.type === 'secure') {
            this.failWith(client, WS.ERROR_CODES.BAD_MESSAGE, 'bad secure frame');
            return;
          }
          this.dispatchClient(client, parsed);
        })
        .catch(() => {
          if (this.clients.has(client) && client.ws.readyState === WebSocket.OPEN) {
            this.failWith(client, WS.ERROR_CODES.BAD_MESSAGE, 'bad secure frame');
          }
        });
      return;
    }
    if (client.e2eeKey) {
      this.failWith(client, WS.ERROR_CODES.BAD_MESSAGE, 'plaintext frame on encrypted connection');
      return;
    }
    this.dispatchClient(client, msg);
  }

  /** 已解析（必要时已解密）业务帧的统一入口：认证门 + 分发。 */
  private dispatchClient(client: ClientState, msg: ClientMessage): void {
    // WBS-R2-C / R-M4-A: relay path gate — everything but `auth-response`
    // requires a completed challenge-response; 明文 `auth` 在 relay 路径不再
    // 被接受（Token 不得以明文经过中继）。
    if (!client.authenticated && msg.type !== 'auth-response') {
      this.failWith(client, WS.ERROR_CODES.AUTH_REQUIRED, 'auth first');
      return;
    }

    switch (msg.type) {
      case 'auth-response': {
        if (client.authenticated || client.authInFlight) {
          this.failWith(client, WS.ERROR_CODES.BAD_MESSAGE, 'already authenticated');
          return;
        }
        const nonce = client.authNonce ?? '';
        client.authNonce = null; // 单次有效
        const verdict = this.auth.verifyRelayChallenge(nonce, msg.mac);
        if (verdict.locked) {
          this.failWith(client, WS.ERROR_CODES.RATE_LIMITED, 'too many relay auth failures');
          return;
        }
        if (!verdict.ok) {
          this.failWith(client, WS.ERROR_CODES.AUTH_DENIED, 'invalid response');
          return;
        }
        if (msg.type === 'auth-response' && msg.caps) client.caps = msg.caps;
        if (this.relayE2EE && msg.enc === 1) {
          // R-M4-B：密钥就绪前保持 authenticated=false，防止异步窗口内
          // subscribeRegistry() 推送明文 tabs/title 泄密；先派生密钥再放行。
          client.authInFlight = true;
          void this.auth
            .deriveRelaySessionKey(nonce)
            .then((key) => {
              client.authInFlight = false;
              if (!this.clients.has(client) || client.ws.readyState !== WebSocket.OPEN) return;
              if (client.authDeadline) {
                clearTimeout(client.authDeadline);
                client.authDeadline = null;
              }
              client.e2eeKey = key;
              client.authenticated = true;
              this.sendTo(client, { type: 'auth-ok', enc: 1, clientId: client.id, ...(this.hostCaps.length ? { caps: this.hostCaps } : {}) } as WsAuthOkMsg);
              this.sendTo(client, { type: 'tabs', tabs: this.registry.list() } as WsTabsMsg);
            })
            .catch(() => {
              client.authInFlight = false;
              if (this.clients.has(client)) {
                this.failWith(client, WS.ERROR_CODES.AUTH_DENIED, 'e2ee unavailable');
              }
            });
          return;
        }
        if (client.authDeadline) {
          clearTimeout(client.authDeadline);
          client.authDeadline = null;
        }
        client.authenticated = true;
        this.sendTo(client, { type: 'auth-ok', clientId: client.id, ...(this.hostCaps.length ? { caps: this.hostCaps } : {}) } as WsAuthOkMsg);
        this.sendTo(client, { type: 'tabs', tabs: this.registry.list() } as WsTabsMsg);
        return;
      }
      case 'list':
        this.sendTo(client, { type: 'tabs', tabs: this.registry.list() });
        return;
      case 'create': {
        if (this.registry.list().length >= this.maxSessions) {
          this.sendTo(client, {
            type: 'error',
            code: WS.ERROR_CODES.BAD_MESSAGE,
            message: `session limit reached (${this.maxSessions})`,
          } as WsErrorMsg);
          return;
        }
        // P1-安全：远程侧 create 的 shell/cwd 是不可信输入——校验 shell
        // 必须是本机存在的绝对路径可执行文件（faccessSync X_OK），cwd
        // 必须是已存在的目录（realpath 收敛相对段）。攻击面：任意二进制
        // 以完整主进程环境执行。
        let resolvedShell = msg.shell;
        if (typeof msg.shell === 'string' && msg.shell.length > 0) {
          if (process.platform === 'win32' && /^(powershell(\.exe)?|pwsh(\.exe)?|cmd(\.exe)?)$/i.test(msg.shell)) {
            resolvedShell = msg.shell;
          } else {
            if (!path.isAbsolute(msg.shell) || msg.shell.length > 256) {
              this.sendTo(client, { type: 'error', code: WS.ERROR_CODES.BAD_MESSAGE, message: `invalid shell path` } as WsErrorMsg);
              return;
            }
            try {
              const st = fs.statSync(msg.shell);
              if (!st.isFile()) throw new Error('not a file');
              fs.accessSync(msg.shell, fs.constants.X_OK);
            } catch {
              this.sendTo(client, { type: 'error', code: WS.ERROR_CODES.BAD_MESSAGE, message: `shell not executable: ${msg.shell}` } as WsErrorMsg);
              return;
            }
          }
        }
        let resolvedCwd = msg.cwd;
        if (typeof msg.cwd === 'string' && msg.cwd.length > 0) {
          try {
            resolvedCwd = fs.realpathSync(msg.cwd);
            const st = fs.statSync(resolvedCwd);
            if (!st.isDirectory()) throw new Error('not a directory');
          } catch {
            this.sendTo(client, { type: 'error', code: WS.ERROR_CODES.BAD_MESSAGE, message: `invalid cwd` } as WsErrorMsg);
            return;
          }
        }
        try {
          const info = this.registry.create({ cols: 80, rows: 24, shell: resolvedShell, cwd: resolvedCwd });
          // B+：web 创建的会话，创建端即时持有几何所有权（随后首个 resize
          // 落地即同步本端尺寸）。失败不影响会话本身。
          const claim = this.geo.claim(info.id, client.id, { force: true });
          if (claim.changed) this.broadcastGeo(info.id);
        } catch (err) {
          // P1：失败必须告知请求方——静默吞掉=web 用户点新标签页无任何反馈。
          // eslint-disable-next-line no-console
          console.error('[RemoteServer] remote create failed:', (err as Error).stack ?? err);
          this.sendTo(client, {
            type: 'error',
            code: WS.ERROR_CODES.BAD_MESSAGE,
            message: `create failed: ${(err as Error).message}`,
          } as WsErrorMsg);
        }
        return;
      }
      case 'close':
        this.registry.kill(msg.id);
        return;
      case 'attach': {
        const session = this.registry.list().find((s) => s.id === msg.id);
        if (process.env.TERNIMAL_DEBUG) {
          // eslint-disable-next-line no-console
          console.error(`[RemoteServer:debug] attach ${msg.id} found=${!!session}`);
        }
        if (!session) {
          this.sendTo(client, {
            type: 'error',
            code: WS.ERROR_CODES.NO_SESSION,
            message: `no session ${msg.id}`,
          } as WsErrorMsg);
          return;
        }
        client.attached.add(msg.id);
        // 回放可能近 1MB（replayBytes 上限），密封后 ≈1.4MB 超 relay 管道
        // maxPayload（1MB）→ attach 即断管死循环。按线上预算从头部裁剪，
        // 保留最新输出；本地 IPC 路径不走这里，无帧上限。
        const build = (replay: string): WsAttachedMsg =>
          ({ type: 'attached', id: session.id, replay, cols: session.cols, rows: session.rows, title: session.title });
        const replay = fitReplayToBudget(
          this.registry.getReplay(session.id),
          (r) => encodeServerMessage(build(r)),
          WS.MAX_SECURE_FRAME_BYTES,
        );
        this.sendTo(client, build(replay));
        return;
      }
      case 'detach':
        client.attached.delete(msg.id);
        // P1：不再观察的会话不应保留几何所有权——否则断连前该会话一直
        // 钉在 web 尺寸（无人观察却持有）。
        {
          const res = this.geo.release(msg.id, client.id);
          if (res.changed) this.broadcastGeo(msg.id);
        }
        return;
      case 'input':
        if (client.attached.has(msg.id)) {
          this.registry.write(msg.id, msg.data);
        } else {
          this.sendTo(client, {
            type: 'error',
            code: WS.ERROR_CODES.NO_SESSION,
            message: `not attached to ${msg.id}`,
          } as WsErrorMsg);
        }
        return;
      case 'resize':
        // B+：只有几何所有者可以 resize（防止双端适配互踩 —— 花屏根因）。
        // 非 owner 的 web 客户端静默忽略：它应当走 geo-claim。
        if (this.geo.getOwner(msg.id) === client.id) {
          this.registry.resize(msg.id, msg.cols, msg.rows);
        }
        return;
      case 'geo-claim': {
        // P1-防滥用：申请者必须已 attach 该会话（防未观察即抢占），会话
        // 必须真实存在（防垃圾 id 无限增殖 arbiter 表），force 申请按
        // 客户端×会话限流（≥2s，防双端对轰 ping-pong 战争）。
        if (!client.attached.has(msg.id)) return;
        if (!this.registry.list().some((s) => s.id === msg.id)) return;
        if (msg.force === 1) {
          const now = Date.now();
          const key = `${client.id}:${msg.id}`;
          const last = this.geoForceLast.get(key) ?? 0;
          if (now - last < 2_000) return;
          this.geoForceLast.set(key, now);
        }
        // B+ 所有权流动：非 force 申请须满足「桌面未聚焦 + 5s 驻留」。
        const res = this.geo.claim(msg.id, client.id, { force: msg.force === 1 });
        if (res.changed) this.broadcastGeo(msg.id);
        return;
      }
      case 'geo-release': {
        const res = this.geo.release(msg.id, client.id);
        if (res.changed) this.broadcastGeo(msg.id);
        return;
      }
    }
  }

  /** B+：本地（Electron 窗口）上报聚焦态；聚焦即夺回全部 web 持有的会话。 */
  setLocalGeoFocus(focused: boolean): void {
    for (const { id } of this.geo.setLocalFocus(focused)) {
      this.broadcastGeo(id);
    }
  }

  /** B+：本地 resize 入口（ipcHandlers PTY_RESIZE 先经过这里）。
   * 非 local 持有时的本地 resize = 桌面注意力 → 强制夺回再放行。 */
  noteLocalResize(id: string): boolean {
    if (this.geo.getOwner(id) === 'local') return false; // 无变化，正常放行
    const res = this.geo.claim(id, 'local', { force: true });
    if (res.changed) this.broadcastGeo(id);
    return true;
  }

  /** B+：向全部在线客户端 + 本地渲染进程广播所有权。 */
  private broadcastGeo(id: string): void {
    const msg: WsGeoOwnershipMsg = { type: 'geo-ownership', id, owner: this.geo.getOwner(id) };
    for (const client of this.clients) {
      if (client.attached.has(id)) this.sendTo(client, msg);
    }
    this.geoLocalBroadcast?.(msg);
  }

  /** main.ts 接线：geo-ownership 转发到 Electron 渲染进程（IPC）。 */
  setGeoLocalBroadcast(fn: ((msg: WsGeoOwnershipMsg) => void) | null): void {
    this.geoLocalBroadcast = fn;
  }

  private failWith(client: ClientState, code: number, message: string): void {
    // R-M4-B: 加密连接上错误帧也要 seal，且 close 必须排在 seal 完成之后
    // （同步 close 会抢在异步 seal 前，错误帧就永远上不了线路）。
    if (client.e2eeKey) {
      client.e2eeQueue = client.e2eeQueue
        .then(async () => {
          const wire = await sealFrame(client.e2eeKey as CryptoKey, encodeServerMessage({ type: 'error', code, message } as WsErrorMsg));
          this.rawSend(client, wire);
          // P1：关闭码携带语义（4xxx）而非 1008——中继侧 HOST_FATAL_TO_RELAY
          // 依赖它翻译终局性关闭；错误帧仍是第一防线，此为纵深第二道。
          client.ws.close(code, message);
        })
        .catch(() => {
          try {
            client.ws.terminate();
          } catch {
            /* already dead */
          }
        });
      return;
    }
    try {
      this.sendTo(client, { type: 'error', code, message } as WsErrorMsg);
      // P1：语义关闭码（见上）。
      client.ws.close(code, message);
    } catch {
      client.ws.terminate();
    }
  }

  // ---------- registry fan-out ----------

  private subscribeRegistry(): void {
    const on = (event: string, handler: (payload: never) => void) => {
      this.registry.on(event, handler as never);
      this.unsubscribeRegistry.push(() => this.registry.off(event, handler as never));
    };

    on('data', (payload: DataPayload) => {
      const msg: WsDataMsg = { type: 'data', id: payload.id, data: payload.data };
      for (const client of this.clients) {
        if (client.attached.has(payload.id)) {
          this.sendTo(client, msg);
        }
      }
    });

    on('exit', (payload: ExitPayload) => {
      this.geo.forget(payload.id); // B+：会话消失，所有权状态一并清理
      const suffix = `:${payload.id}`;
      for (const key of this.geoForceLast.keys()) {
        if (key.endsWith(suffix)) this.geoForceLast.delete(key);
      }
      const msg: WsExitMsg = { type: 'exit', id: payload.id, exitCode: payload.exitCode };
      for (const client of this.clients) {
        if (client.attached.has(payload.id)) {
          client.attached.delete(payload.id);
          this.sendTo(client, msg);
        }
      }
    });

    on('title', (payload: TitlePayload) => {
      const msg: WsTitleMsg = { type: 'title', id: payload.id, title: payload.title };
      // P0-零知识：pending-auth（挑战未完成）客户端不得接收任何业务帧——
      // 认证前窗口推 tabs/title 会把会话元数据明文泄给中继运营方。
      for (const client of this.clients) {
        if (client.authenticated) this.sendTo(client, msg);
      }
    });

    on('tabs', (tabs: SessionInfo[]) => {
      if (process.env.TERNIMAL_DEBUG) {
        // eslint-disable-next-line no-console
        console.error(`[RS:debug] tabs fanout n=${tabs.length} clients=${this.clients.size}`);
      }
      const msg: WsTabsMsg = { type: 'tabs', tabs };
      // P0-零知识：同 title —— pending-auth 客户端零业务流量。
      for (const client of this.clients) {
        if (client.authenticated) this.sendTo(client, msg);
      }
    });
  }

  // ---------- heartbeat + slow-client sweeps ----------

  /** 统一清理断开/异常/超时客户端，确保 authDeadline 与 geo 所有权不泄漏。 */
  private cleanupClient(client: ClientState, terminate = false): void {
    if (client.authDeadline) {
      clearTimeout(client.authDeadline);
      client.authDeadline = null;
    }
    const existed = this.clients.delete(client);
    if (existed) {
      this.dropGeoForce(client.id);
      for (const { id } of this.geo.dropClient(client.id)) {
        this.broadcastGeo(id);
      }
    }
    if (terminate) {
      try {
        client.ws.terminate();
      } catch {
        /* already dead */
      }
    }
  }

  /** P1：客户端断开时清掉它的 force 限流记录（防 Map 无界增长）。 */
  private dropGeoForce(clientId: string): void {
    const prefix = `${clientId}:`;
    for (const key of this.geoForceLast.keys()) {
      if (key.startsWith(prefix)) this.geoForceLast.delete(key);
    }
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      for (const client of [...this.clients]) {
        if (!client.sawPong) {
          this.cleanupClient(client, true);
          continue;
        }
        // Slow-client sweep: a browser that stopped draining its socket
        // gets cut so the PTY read loop never blocks on it (risk R2).
        if (client.ws.bufferedAmount > this.slowClientBytes) {
          this.cleanupClient(client, true);
          continue;
        }
        client.sawPong = false;
        try {
          client.ws.ping();
        } catch {
          this.cleanupClient(client, true);
        }
      }
    }, this.heartbeatIntervalMs);
  }

  /** host 能力宣告（auth-ok.caps，wire-compat 规则 1 可选字段；空则省略
   * 字段——与旧版本线上行为逐字节一致）。 */
  private get hostCaps(): string[] {
    return this.relayE2EE ? ['e2ee'] : [];
  }

  /** Backpressure-aware send: never throws, cuts slow clients instead. */
  private sendTo(client: ClientState, msg: ServerMessage): void {
    // R-M4-B: 加密连接上业务帧一律 seal（auth-ok 本身明文，先于密钥生效）。
    // 经 per-client Promise 链串行，保证 seal 完成顺序 = 发送顺序。
    if (client.e2eeKey && msg.type !== 'auth-ok') {
      const plain = encodeServerMessage(msg);
      client.e2eeQueue = client.e2eeQueue
        .then(async () => {
          const wire = await sealFrame(client.e2eeKey as CryptoKey, plain);
          this.rawSend(client, wire);
        })
        .catch(() => {
          /* 下游断开等：rawSend 已自愈 */
        });
      return;
    }
    this.rawSend(client, encodeServerMessage(msg));
  }

  private rawSend(client: ClientState, wire: string): void {
    if (!this.clients.has(client) || client.ws.readyState !== WebSocket.OPEN) return;
    if (client.ws.bufferedAmount > this.slowClientBytes) {
      this.cleanupClient(client, true);
      return;
    }
    try {
      client.ws.send(wire);
    } catch {
      this.cleanupClient(client, true);
    }
  }
}

/** Self-contained auth page (no external assets; CSP-friendly).
 *  Auto-exchanges the URL fragment "#T=<token>" (from the tray QR code /
 *  copied access link — the fragment never reaches the server) for a
 *  session cookie, then relocates to /. Manual paste kept as fallback. */
function authPageHtml(locale: Locale, fingerprint: string, badToken: boolean, locked: boolean): string {
  const fp = fingerprint || '(unavailable)';
  const L = locale;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<link rel="icon" href="data:,">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${t(L, 'auth.title')}</title>
<style>
  body { background:#1e1e1e; color:#d4d4d4; font-family:system-ui,sans-serif;
         display:flex; align-items:center; justify-content:center; height:100vh; margin:0; }
  .card { background:#252526; padding:32px; border-radius:8px; width:320px;
          box-shadow:0 4px 24px rgba(0,0,0,.5); }
  h1 { font-size:18px; margin:0 0 20px; }
  input[type=text] { width:100%; box-sizing:border-box; padding:10px; border-radius:4px;
          border:1px solid #3c3c3c; background:#1e1e1e; color:#d4d4d4; font-size:15px; }
  button { width:100%; margin-top:12px; padding:10px; border:0; border-radius:4px;
           background:#0e639c; color:#fff; font-size:15px; cursor:pointer; }
  button:hover { background:#1177bb; }
  .err { color:#f48771; font-size:13px; min-height:18px; margin-top:10px; }
  .fp { margin-top:20px; font-size:11px; color:#6a6a6a; word-break:break-all; }
  .fp b { color:#8a8a8a; }
  .hint { margin-top:10px; font-size:12px; color:#8a8a8a; }
</style>
</head>
<body>
  <form class="card" method="POST" action="/auth" id="f">
    <h1>${t(L, 'auth.heading')}</h1>
    <input type="text" name="token" placeholder="${t(L, 'auth.placeholder')}" autofocus ${locked ? 'disabled' : ''}>
    <button type="submit" ${locked ? 'disabled' : ''}>${locked ? t(L, 'auth.locked') : t(L, 'auth.submit')}</button>
    <div class="err">${badToken ? t(L, 'auth.wrongToken') : ''}${locked ? t(L, 'auth.tooMany') : ''}</div>
    <div class="hint">${t(L, 'auth.hint')}</div>
    <div class="fp"><b>${t(L, 'auth.fpLabel')}</b><br>${fp}</div>
  </form>
  <script>
    (function () {
      var m = /^#T=(.+)$/.exec(location.hash || '');
      if (!m) return;
      try { history.replaceState(null, '', '/'); } catch (e) {}
      var body = 'token=' + encodeURIComponent(m[1]);
      fetch('/auth', { method: 'POST', credentials: 'same-origin',
                       headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                       body: body, redirect: 'manual' })
        .then(function (r) { location.href = r.type === 'opaqueredirect' ? '/' : (r.redirected ? r.url : '/'); })
        .catch(function () {});
    })();
  </script>
</body>
</html>`;
}
