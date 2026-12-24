import { describe, expect, it } from 'vitest';
import { catalog, deviceOf, newest, pull, withSharedNow } from '../src/model/shared';
import type { DeviceNode, Doc } from '../src/model/types';
import { blank } from './helpers';

const device = (id: string, text: string, p: Partial<DeviceNode> = {}): DeviceNode => ({ id, type: 'device', x: 0, y: 0, w: 160, h: 0, text, maker: '', model: '', category: '', note: '', ports: [], ...p });

describe('shared things', () => {
  it('takes a host from the system board when no copy says when it changed', () => {
    const system: Doc = { ...blank('sys'), nodes: [device('pc', 'main-pc', { shared: 'k1' })] };
    const software: Doc = { ...blank('soft'), kind: 'software', nodes: [device('pc', 'old-host', { shared: 'k1' })] };
    const entries = catalog([software, system]);
    expect(newest(entries, 'k1')?.node.text).toBe('main-pc');
    expect(deviceOf(entries, 'k1')?.text).toBe('main-pc');
  });

  it('takes the newer copy when they say when they changed', () => {
    const system: Doc = { ...blank('sys'), nodes: [device('pc', 'main-pc', { shared: 'k1', sharedAt: 1 })] };
    const other: Doc = { ...blank('sys2'), nodes: [device('pc', 'renamed', { shared: 'k1', sharedAt: 2 })] };
    expect(deviceOf(catalog([system, other]), 'k1')?.text).toBe('renamed');
  });

  it('keeps an address typed on a board since its project was read, when it named a host', () => {
    const gear: Doc = { ...blank('sys'), nodes: [device('pc', 'pc', { shared: 'k1', sharedAt: 1, ip: 'host' })] };
    const read: Doc = { ...blank('soft'), kind: 'software', nodes: [device('app', 'app', { shared: 'k2', sharedAt: 1, runsOn: 'k1', ip: 'host' })] };
    const now: Doc = { ...read, nodes: [device('app', 'app', { shared: 'k2', sharedAt: 2, ip: 'typed' })] };
    expect(pull(now, catalog([gear, read]))).toBe(now);
  });

  it('puts back an earlier drawing with its shared devices, and the host of its software, as they are now', () => {
    const old: Doc = { ...blank('sys'), nodes: [device('gone', 'old', { shared: 'k1', sharedAt: 1, x: 5 }), device('app', 'player', { runsOn: 'k2', host: 'old-pc' }), device('own', 'old')] };
    const now: Doc = { ...blank('sys'), nodes: [device('own', 'new')] };
    const others: Doc[] = [{ ...blank('sys2'), nodes: [device('a', 'renamed', { shared: 'k1', sharedAt: 2, x: 9 }), device('b', 'new-pc', { shared: 'k2' })] }];
    const nodes = withSharedNow(old, now, others).nodes as DeviceNode[];
    expect(nodes.map((n) => [n.text, n.x, n.host])).toEqual([['renamed', 5, undefined], ['player', 0, 'new-pc'], ['old', 0, undefined]]);
  });
});
