// store.test.mjs — MemoryStore 子码 TTL 校验 + RelayServer 主码生命周期收割单元测试。
import { describe, expect, it } from 'vitest';
import { MemoryStore } from './store.mjs';
import { RelayServer } from './server.mjs';

describe('MemoryStore.issueSubCode TTL validation', () => {
  it('非法 ttlHours 回退默认 6h（不得产生 NaN 永不过期子码）', () => {
    const store = new MemoryStore();
    for (const bad of [NaN, 'abc', Infinity, -Infinity, {}]) {
      const rec = store.issueSubCode('ch1', { ttlHours: bad });
      expect(Number.isFinite(rec.expiresAt)).toBe(true);
      expect(rec.expiresAt - rec.createdAt).toBe(6 * 3600_000);
    }
  });

  it('合法数值 TTL 夹紧到 1h..7d，缺省为 6h', () => {
    const store = new MemoryStore();
    const mk = (ttlHours) => {
      const rec = store.issueSubCode('ch1', ttlHours === undefined ? {} : { ttlHours });
      return rec.expiresAt - rec.createdAt;
    };
    expect(mk(undefined)).toBe(6 * 3600_000);
    expect(mk(0)).toBe(3600_000);
    expect(mk(999)).toBe(168 * 3600_000);
    expect(mk(12)).toBe(12 * 3600_000);
  });
});

describe('RelayServer master lifecycle reap', () => {
  it('吊销/到期主码收割后解除通道挂接，sweep 不重复收割', () => {
    const store = new MemoryStore();
    const srv = new RelayServer({
      config: { masters: [], limits: {} },
      store,
      log: false,
    });
    const entry = {
      hash: 'f'.repeat(64),
      label: 'gone',
      createdAt: 0,
      expiresAt: 1,
      revoked: true,
    };
    const ch = store.getOrCreateChannel('chan1');
    ch.masterEntry = entry;

    let reaps = 0;
    const origReap = srv.reapChannel.bind(srv);
    srv.reapChannel = (c, why) => {
      reaps += 1;
      return origReap(c, why);
    };

    srv.sweep();
    expect(reaps).toBe(1);
    expect(ch.masterEntry).toBeNull();

    srv.sweep();
    expect(reaps).toBe(1); // 第二轮不再因同一过期主码重复收割
  });
});
