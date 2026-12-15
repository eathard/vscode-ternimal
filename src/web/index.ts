// Web client entry (M2-D): same UI components as the Electron renderer,
// different transport. The server's RemoteServer serves this bundle from
// dist/web and the WebSocketTransport carries the session stream.
//
// R-M3 (WBS-R3-A): the SAME bundle is also hosted by the relay. Boot probes
// /health — 'trelay' service → relay mode (gate reads #S=/#T= fragments or
// manual sub-code+token entry, transport runs join+first-frame-auth);
// otherwise the original LAN cookie flow is untouched.
import '../renderer/style.css';
import '@xterm/xterm/css/xterm.css';
import { setTransport, getTransport } from '../renderer/transport';
import { WebSocketTransport } from '../renderer/transport/webSocketTransport';
import { TerminalApp } from '../renderer/terminalApp';
import { mountSoftKeys } from './softKeys';
import { RelayGate, parseRelayHash, pageServedByRelay, RelayCreds } from './relayGate';
import { t, detectLocale } from '../shared/i18n';

const locale = detectLocale(navigator.language);

function wsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

function relayWsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/join`;
}

window.onerror = (msg, src, line, col, err) => {
  console.error('[Ternimal/Web] Uncaught error:', msg, src, line, col, err);
};

window.addEventListener('unhandledrejection', (e) => {
  console.error('[Ternimal/Web] Unhandled promise rejection:', e);
});

document.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('app');
  if (!root) return;
  void boot(root);
});

async function boot(root: HTMLElement): Promise<void> {
  if (!(await pageServedByRelay())) {
    // LAN host mode — pre-existing behavior, cookie auth via /login.
    setTransport(new WebSocketTransport(wsUrl()));
    mountApp(root);
    return;
  }

  // Relay mode (TC-R3-01 zero-config / TC-R3-02 manual fallback).
  const gate = new RelayGate();
  let app: TerminalApp | null = null;
  let everReady = false;

  let currentTransport: WebSocketTransport | null = null;
  let mountedTransport: WebSocketTransport | null = null;
  const startWith = (creds: RelayCreds): void => {
    // P0：换凭据重试前掐掉旧 transport——否则旧连接的 denied/关闭事件
    // 会继续打到 gate，把用户正在输入的新凭据卡片顶掉。
    currentTransport?.dispose();
    const transport = new WebSocketTransport(relayWsUrl(), { relay: creds });
    currentTransport = transport;
    setTransport(transport);
    transport.onRelayState((state) => {
      switch (state) {
        case 'ready':
          gate.hide();
          if (!app) {
            app = mountApp(root);
            mountedTransport = transport;
          } else if (mountedTransport !== transport) {
            // Credential retry after denied/revoked: the old socket was
            // disposed; rebind the mounted UI to the new transport or it
            // stays frozen on dead listeners.
            mountedTransport = transport;
            app.rebindTransport();
            rebindAutoAdapt?.();
          }
          everReady = true;
          break;
        case 'denied':
          gate.showCard(startWith, t(locale, 'relay.gate.denied'));
          break;
        case 'revoked':
          gate.showCard(startWith, t(locale, 'relay.gate.revoked'));
          break;
        case 'connecting':
          // After a drop the terminal stays rendered — banner, not overlay.
          if (everReady) gate.showReconnectingBanner();
          break;
      }
    });
  };

  const creds = parseRelayHash(window.location.hash);
  if (creds) {
    // 产品决策（2026-09-16，业主拍板）：完整 URL 常驻地址栏——用户点收藏
    // 即存下 #S=&T= 全链，书签/刷新/多标签页天然可用；凭据零落盘（URL
    // 是唯一载体，由用户自行收藏与保管）。代价（已知悉并接受）：地址栏
    // 截屏/复制链接/浏览器历史会含令牌。缓解：片段不达服务器日志（# 不
    // 上行）；子码可吊销；分享令牌可轮换。不写 sessionStorage、不
    // replaceState——任何形式的凭据存储/改写都违背本决策。
    gate.showConnecting();
    startWith(creds);
  } else {
    // 无片段（用户手清了地址/直达根路径）：URL 里没有凭据，也没有任何
    // 存储可复原——重新扫码或手输。
    gate.showCard(startWith, t(locale, 'relay.gate.badFragment'));
  }
}

/** Rebind hook for wireAutoAdapt, reassigned when mountApp runs. */
let rebindAutoAdapt: (() => void) | null = null;

function mountApp(root: HTMLElement): TerminalApp {
  try {
    const app = new TerminalApp(root);
    // Soft keyboard (Ctrl/Alt/Shift combos + Esc/Tab) — web only.
    mountSoftKeys(app);
    // Follow mode (web viewers): attached sessions keep their geometry —
    // phone rotation/keyboard-open become pure display changes. Tabs this
    // client creates still own theirs; per-tab opt-in via the adapt chip.
    app.setFollowMode(true);
    mountAdaptChip(app, locale);
    // B+ 所有权流动：页面可见+聚焦时自动申请当前活跃标签的几何所有权
    // （服务端规则：桌面未聚焦才放行；5s 防乒乓；chip=force）。
    // 失焦/隐藏 → 释放，桌面回到原生尺寸。
    rebindAutoAdapt = wireAutoAdapt(app);
    return app;
  } catch (err) {
    console.error('[Ternimal/Web] Failed to create TerminalApp:', err);
    // P3：textContent 而非 innerHTML——错误消息是动态串。
    const pre = document.createElement('pre');
    pre.style.cssText = 'color:red;padding:20px;';
    pre.textContent = 'Error: ' + err;
    document.body.replaceChildren(pre);
    throw err;
  }
}

/** B+：web 端自动接管/释放（注意力 = 页面可见且聚焦 + 活跃标签）。
 *  返回重绑函数：中继凭据重试换新 transport 后由 boot 调用（旧 socket 已废弃）。 */
function wireAutoAdapt(app: TerminalApp): () => void {
  let claimedId: string | null = null;
  let unsubs: Array<() => void> = [];

  // Resolve dynamically: a relay credential retry replaces the singleton.
  const transport = (): WebSocketTransport => getTransport() as WebSocketTransport;

  const attentive = (): boolean =>
    document.visibilityState === 'visible' && document.hasFocus();

  const claimActive = (): void => {
    if (!attentive()) return;
    const id = app.getActiveTabId();
    if (id) transport().claimGeometry?.(id); // 非 force：服务端裁定
  };
  const releaseClaimed = (): void => {
    if (claimedId) transport().releaseGeometry?.(claimedId);
  };

  /** 服务端广播维护 claimedId（own 才算持有；被拒/被夺回即清）。 */
  const bind = (): void => {
    unsubs.forEach((u) => u());
    unsubs = [];
    claimedId = null;
    const t = transport();
    if (!t.claimGeometry || !t.releaseGeometry) return;
    const offGeo = t.onGeoOwnership?.((e) => {
      if (e.owner === t.geoClientId) claimedId = e.id;
      else if (e.id === claimedId) claimedId = null;
    });
    if (offGeo) unsubs.push(offGeo);
    // P1：重连后所有权状态失步自愈——断线时服务端 dropClient 并广播
    // owner=local，但重连客户端错过该广播，chip/所有权停留 stale-true。
    // 每次认证就绪（ready）先清空本地所有权认知，再对当前活跃标签重新
    // 申请（服务端 claim 幂等）。
    unsubs.push(
      t.onRelayState((state) => {
        if (state !== 'ready') return;
        claimedId = null;
        claimActive();
      })
    );
  };
  bind();

  window.addEventListener('focus', claimActive);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') claimActive();
    else releaseClaimed();
  });
  // 兜底重试：窗口经 WM 激活但页面本已持焦时不会再生 focus 事件——
  // 专注且未持有时周期重发申请。P2：固定 3s 轮询在「双设备都专注」时
  // 与服务端 5s 驻留规则形成 ~6s 乒乓（每次翻转全体观看者跟着重排）。
  // 改为指数退避：申请未被裁定为本端持有时 3s→6s→12s→…封顶 30s；
  // 任何注意力跃迁（focus/可见/切标签/重连就绪）立即复位退避。
  let pollDelay = 3_000;
  const resetBackoff = (): void => { pollDelay = 3_000; };
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  const poll = (): void => {
    const id = app.getActiveTabId();
    if (id && !app.isGeometryOwner(id)) {
      if (attentive()) transport().claimGeometry?.(id);
      pollDelay = Math.min(pollDelay * 2, 30_000); // 未成为持有者 → 退避加倍
    } else {
      pollDelay = 3_000; // 已持有（或无活跃标签）→ 复位
    }
    pollTimer = setTimeout(poll, pollDelay);
  };
  pollTimer = setTimeout(poll, pollDelay);
  window.addEventListener('focus', resetBackoff);
  document.addEventListener('visibilitychange', resetBackoff);
  window.addEventListener('pagehide', () => { if (pollTimer) clearTimeout(pollTimer); });
  window.addEventListener('blur', releaseClaimed);
  window.addEventListener('pagehide', releaseClaimed);
  // 标签切换：释放旧的，在新活跃标签上重新申请。
  app.onTabActivated = () => {
    resetBackoff();
    releaseClaimed();
    claimedId = null;
    claimActive();
  };

  return () => {
    claimedId = null;
    bind();
    resetBackoff();
    claimActive();
  };
}

/**
 * 「适配本机宽度」chip（web only）：显示当前标签几何归属，点击切换。
 * 跟随=只影响本机视图；适配=本端接管会话尺寸（last-writer-wins）。
 */
function mountAdaptChip(app: TerminalApp, locale: ReturnType<typeof detectLocale>): void {
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'web-adapt-chip';
  chip.style.display = 'none';
  const refresh = (): void => {
    const id = app.getActiveTabId();
    if (!id) {
      chip.style.display = 'none';
      return;
    }
    const owning = app.isGeometryOwner(id);
    chip.style.display = '';
    chip.classList.toggle('owning', owning);
    chip.textContent = owning
      ? t(locale, 'web.adapt.on')
      : t(locale, 'web.adapt.off');
    chip.title = t(locale, 'web.adapt.hint');
  };
  chip.addEventListener('click', () => {
    // B+：chip = 手动强制接管/释放（豁免驻留与桌面聚焦检查）。
    const id = app.getActiveTabId();
    if (!id) return;
    const transport = getTransport() as WebSocketTransport;
    if (app.isGeometryOwner(id)) transport.releaseGeometry?.(id);
    else transport.claimGeometry?.(id, true);
  });
  document.body.appendChild(chip);
  // 初次挂载 + 每次标签切换后刷新
  setTimeout(refresh, 400);
  setInterval(refresh, 1500);
}
