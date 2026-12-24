import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WebSocketTransport } from './webSocketTransport';
import { deriveSessionKey, sealFrame } from '../../shared/e2ee';

class FakeWs {
  static instances: FakeWs[] = [];
  readyState = 0; // CONNECTING
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((arg0: number) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(_url: string) {
    FakeWs.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  open(): void {
    this.readyState = 1; // OPEN
    this.onopen?.();
  }

  emitMessage(obj: unknown): void {
    this.onmessage?.({ data: typeof obj === 'string' ? obj : JSON.stringify(obj) });
  }

  close(code = 1000): void {
    this.readyState = 3; // CLOSED
    this.onclose?.(code);
  }

  terminate(): void {
    this.close(1006);
  }
}

describe('WebSocketTransport connection stability regressions', () => {
  beforeEach(() => {
    FakeWs.instances = [];
    vi.useFakeTimers();
    if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'undefined') {
      (globalThis as { WebSocket?: unknown }).WebSocket = { OPEN: 1 };
    }
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('attach while connecting sends exactly once on open; offline input/resize are dropped', () => {
    const tp = new WebSocketTransport('wss://localhost/ws', { wsImpl: FakeWs });
    const ws = FakeWs.instances[0];

    tp.attach('tab-1');
    tp.input('tab-1', 'rm -rf /should-not-queue');
    tp.resize('tab-1', 80, 24);
    expect(ws.sent).toHaveLength(0);

    ws.open();
    const parsed = ws.sent.map((s) => JSON.parse(s));
    expect(parsed).toEqual([{ type: 'attach', id: 'tab-1' }]);
    tp.dispose();
  });

  it('relay mode: attach before auth-ok sends once after auth-ok and drops offline input', () => {
    const tp = new WebSocketTransport('wss://localhost/join', {
      wsImpl: FakeWs,
      relay: { subCode: 'tsub_v1_test', token: 'tok-32-chars-minimum-xxxxxxxxxxx' },
    });
    const ws = FakeWs.instances[0];
    ws.open();
    // join sent immediately, not yet auth-ok
    expect(ws.sent.map((s) => JSON.parse(s).type)).toEqual(['join']);

    tp.attach('tab-1');
    tp.input('tab-1', 'offline-key');
    expect(ws.sent.map((s) => JSON.parse(s).type)).toEqual(['join']);

    ws.emitMessage({ type: 'auth-ok', clientId: 'gc-1' });
    const afterAuth = ws.sent.slice(1).map((s) => JSON.parse(s));
    expect(afterAuth).toEqual([{ type: 'attach', id: 'tab-1' }]);
    tp.dispose();
  });

  it('createTab timeout cleans up tabs listener without leaking', async () => {
    const tp = new WebSocketTransport('wss://localhost/ws', { wsImpl: FakeWs });
    FakeWs.instances[0].open();

    const p = tp.createTab({});
    const rejection = expect(p).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(5001);
    await rejection;

    // Emit a tabs broadcast — leaked listener would otherwise inspect/mutate nothing,
    // verify internal listener list is empty.
    const listeners = (tp as unknown as { listeners: { tabs: unknown[] } }).listeners.tabs;
    expect(listeners).toHaveLength(0);
    tp.dispose();
  });

  it('relay HOST_OFFLINE (4003) beyond 8 attempts keeps retrying instead of falsely becoming denied', async () => {
    const tp = new WebSocketTransport('wss://localhost/join', {
      wsImpl: FakeWs,
      relay: { subCode: 'tsub_v1_test', token: 'tok-32-chars-minimum-xxxxxxxxxxx' },
    });

    for (let i = 0; i < 10; i++) {
      const ws = FakeWs.instances[FakeWs.instances.length - 1];
      ws.open();
      ws.close(4003); // HOST_OFFLINE
      expect(tp.relayGate).toBe('connecting');
      await vi.advanceTimersByTimeAsync(31_000);
    }

    // Still retrying, never misclassified as 'denied'
    expect(FakeWs.instances.length).toBeGreaterThanOrEqual(10);
    expect(tp.relayGate).toBe('connecting');
    tp.dispose();
  });

  it('relay pre-open network failures do not hit the pre-auth retry cap', async () => {
    const tp = new WebSocketTransport('wss://localhost/join', {
      wsImpl: FakeWs,
      relay: { subCode: 'tsub_v1_test', token: 'tok-32-chars-minimum-xxxxxxxxxxx' },
    });

    // Backoff sequence: 1s,2s,4s,8s,16s then 30s cap.
    const delays = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000, 30000];
    for (let i = 0; i < 10; i++) {
      const ws = FakeWs.instances[FakeWs.instances.length - 1];
      ws.close(1006); // never opened: offline / DNS / TLS failure
      expect(tp.relayGate).toBe('connecting');
      await vi.advanceTimersByTimeAsync(delays[i]);
    }

    expect(FakeWs.instances.length).toBeGreaterThanOrEqual(10);
    expect(tp.relayGate).toBe('connecting');
    expect((tp as unknown as { preAuthFailures: number }).preAuthFailures).toBe(0);
    tp.dispose();
  });

  it('stale async activateE2EE from dropped connection does not poison new connection', async () => {
    const token = 'tok-32-chars-minimum-xxxxxxxxxxx';
    const tp = new WebSocketTransport('wss://localhost/join', {
      wsImpl: FakeWs,
      relay: { subCode: 'tsub_v1_test', token },
    });

    const ws1 = FakeWs.instances[0];
    ws1.open();
    ws1.emitMessage({ type: 'auth-challenge', nonce: 'nonce-conn-1' });
    await vi.advanceTimersByTimeAsync(0); // settle answerChallenge microtasks
    ws1.emitMessage({ type: 'auth-ok', enc: 1, clientId: 'gc-1' });
    // Before activateE2EE finishes, ws1 drops and ws2 opens
    ws1.close(1006);
    await vi.advanceTimersByTimeAsync(1100);
    const ws2 = FakeWs.instances[1];
    expect(ws2).toBeDefined();
    ws2.open();

    // Flush any remaining microtasks from ws1's activateE2EE
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // ws2 has NOT received auth-ok yet, so gate must remain 'connecting' and e2eeKey null
    expect(tp.relayGate).toBe('connecting');
    expect((tp as unknown as { e2eeKey: unknown }).e2eeKey).toBeNull();
    tp.dispose();
  });

  it('inbound E2EE frames preserve arrival order even when earlier frame is much larger', async () => {
    vi.useRealTimers();
    const token = 'tok-32-chars-minimum-xxxxxxxxxxx';
    const nonce = 'nonce-order-test-12345';
    const tp = new WebSocketTransport('wss://localhost/join', {
      wsImpl: FakeWs,
      relay: { subCode: 'tsub_v1_test', token },
    });
    const events: string[] = [];
    tp.onAttached((p) => events.push(`attached:${p.replay.length}`));
    tp.onData((d) => events.push(`data:${d.data}`));

    const ws = FakeWs.instances[0];
    ws.open();
    ws.emitMessage({ type: 'auth-challenge', nonce });
    await new Promise((r) => setTimeout(r, 20));
    ws.emitMessage({ type: 'auth-ok', enc: 1, clientId: 'gc-1' });
    await new Promise((r) => setTimeout(r, 20));

    const key = await deriveSessionKey(token, nonce);
    const bigReplay = 'A'.repeat(200_000);
    const frame1 = await sealFrame(key, JSON.stringify({ type: 'attached', id: 'tab-1', replay: bigReplay }));
    const frame2 = await sealFrame(key, JSON.stringify({ type: 'data', id: 'tab-1', data: 'tail' }));

    ws.emitMessage(frame1);
    ws.emitMessage(frame2);

    await new Promise((r) => setTimeout(r, 100));
    expect(events).toEqual([`attached:${bigReplay.length}`, 'data:tail']);
    tp.dispose();
  });

  it('handshake timeout closes wedged socket and increments preAuthFailures exactly once', async () => {
    const tp = new WebSocketTransport('wss://localhost/join', {
      wsImpl: FakeWs,
      relay: { subCode: 'tsub_v1_test', token: 'tok-32-chars-minimum-xxxxxxxxxxx' },
    });
    expect(FakeWs.instances).toHaveLength(1);
    // Socket stays stuck in CONNECTING for 15s -> handshakeTimer fires
    await vi.advanceTimersByTimeAsync(15_001);
    expect((tp as unknown as { preAuthFailures: number }).preAuthFailures).toBe(1);
    // Exponential backoff 1000ms -> dials ws2
    await vi.advanceTimersByTimeAsync(1001);
    expect(FakeWs.instances).toHaveLength(2);
    tp.dispose();
  });

  it('non-fatal server error frame (4003/4004) keeps ready relay client interactive', () => {
    const tp = new WebSocketTransport('wss://localhost/join', {
      wsImpl: FakeWs,
      relay: { subCode: 'tsub_v1_test', token: 'tok-32-chars-minimum-xxxxxxxxxxx' },
    });
    const ws = FakeWs.instances[0];
    ws.open();
    ws.emitMessage({ type: 'auth-ok', clientId: 'gc-1' });
    expect(tp.relayGate).toBe('ready');

    ws.emitMessage({ type: 'error', code: 4003, message: 'no session' });
    expect(tp.relayGate).toBe('ready');
    const before = ws.sent.length;
    tp.input('tab-1', 'hello');
    expect(ws.sent.length).toBe(before + 1);

    ws.emitMessage({ type: 'error', code: 4005, message: 'bad token' });
    expect(tp.relayGate).toBe('denied');
    tp.dispose();
  });

  it('LAN client enters ready gate on open and drops null JSON safely', () => {
    const tp = new WebSocketTransport('wss://localhost/ws', { wsImpl: FakeWs });
    const states: string[] = [];
    tp.onRelayState((s) => states.push(s));
    const ws = FakeWs.instances[0];
    ws.open();
    expect(states).toContain('ready');
    expect(() => ws.onmessage?.({ data: 'null' } as MessageEvent)).not.toThrow();
    tp.dispose();
  });

  it('concurrent createTab calls resolve to distinct session IDs', async () => {
    const tp = new WebSocketTransport('wss://localhost/ws', { wsImpl: FakeWs });
    const ws = FakeWs.instances[0];
    ws.open();

    const p1 = tp.createTab({ shell: '', cwd: '' });
    const p2 = tp.createTab({ shell: '', cwd: '' });
    ws.emitMessage({
      type: 'tabs',
      tabs: [
        { id: 'tab-a', title: 'a', pid: 1, cols: 80, rows: 24, createdAt: 1 },
        { id: 'tab-b', title: 'b', pid: 2, cols: 80, rows: 24, createdAt: 2 },
      ],
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(new Set([r1.id, r2.id])).toEqual(new Set(['tab-a', 'tab-b']));
    tp.dispose();
  });

  it('drops geo-claim/geo-release when offline instead of queuing stale outbox frames', () => {
    const tp = new WebSocketTransport('wss://localhost/join', {
      wsImpl: FakeWs,
      relay: { subCode: 'tsub_v1_test', token: 'tok-32-chars-minimum-xxxxxxxxxxx' },
    });
    tp.claimGeometry('tab-1');
    tp.releaseGeometry('tab-1');
    expect((tp as unknown as { outbox: string[] }).outbox).toHaveLength(0);
    tp.dispose();
  });
});
