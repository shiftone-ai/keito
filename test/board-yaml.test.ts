import { describe, expect, it } from 'vitest';
import { planYaml, writeBoardYaml } from '../src/collab/boardYaml';
import { fromYaml } from '../src/model/dsl';
import type { DeviceNode, Doc } from '../src/model/types';
import { blank } from './helpers';

const BOARD = `title: t
areas: [{ name: 客席, rect: [0, 0, 500, 500] }]
devices:
  - { id: a, name: A, in: [LAN:lan], out: [LAN:lan, HDMI:video, DP:video], pos: [0, 0] }
  - { id: b, name: B, in: [IN:video, IN:video, LAN:lan], pos: [400, 0] }
cables:
  - { id: e1, from: a.HDMI, to: b.IN#1, type: video, labelAt: 0.3 }
  - { id: e2, from: a.DP, to: b.IN#2, type: video }
  - { id: e3, from: a.LAN, to: b.LAN, type: lan }
`;

/** A board as edited on screen: its ports of both sides mixed, places not whole, and a line drawn from an input to an output. */
function board(): Doc {
  const doc = fromYaml(BOARD, blank());
  return {
    ...doc,
    nodes: doc.nodes.map((n) => (n.type === 'device' ? { ...n, x: n.x + 0.4, ports: [...n.ports].reverse() } : n)),
    edges: doc.edges.map((e) => (e.id === 'e1' ? { ...e, from: e.to, to: e.from } : e)),
  };
}
const plan = (yaml: string, base: Doc, now = base) => planYaml(yaml, base, now, (id) => [...now.nodes, ...now.edges].some((x) => x.id === id), 'new');

describe('a shared board as YAML', () => {
  it('changes nothing of the board when nothing of the YAML was, whatever others changed', () => {
    const base = board();
    const now = { ...base, nodes: base.nodes.map((n) => ({ ...n, x: n.x + 50 })), edges: base.edges.slice(1) };
    expect(plan(writeBoardYaml(base, 'base'), base, now)).toEqual({ drawing: { ...now, listOrder: {} }, texts: [] });
  });

  it('keeps the ids of a port and an area renamed, and puts a new port and a cable where the YAML lists them', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base')
      .replace('HDMI:video', 'SDI:video, NEW:lan')
      .replaceAll('a.HDMI', 'a.SDI')
      .replace('name: 客席', 'name: 舞台')
      .replace('cables:', 'cables:\n  - { id: e9, from: a.NEW, to: b.LAN, type: lan }');
    const { drawing, texts } = plan(yaml, base);
    const device = (doc: Doc) => doc.nodes.find((n): n is DeviceNode => n.id === 'a')!;
    const hdmi = device(base).ports.find((p) => p.name === 'HDMI')!.id;
    const area = base.nodes.find((n) => n.type === 'frame')!.id;
    expect(texts).toEqual(expect.arrayContaining([[{ id: 'a', field: 'port', port: hdmi }, 'SDI'], [{ id: area, field: 'text' }, '舞台']]));
    expect(texts).toHaveLength(2);
    const ids = device(drawing).ports.map((p) => p.id);
    expect(ids[ids.indexOf(hdmi) + 1]).toBe('p-new-1');
    expect(drawing.edges.map((e) => e.id)).toEqual(['e9', 'e1', 'e2', 'e3']);
    expect(drawing.edges.slice(1)).toEqual(base.edges);
  });

  it('moves the label of a line drawn from an input to an output to where the YAML shows it', () => {
    const base = board();
    const edited = writeBoardYaml(base, 'base').replace('b.IN#1', 'b.IN#2').replace('labelAt: 0.3', 'labelAt: 0.25');
    const { drawing } = plan(edited, base);
    const labelOf = (yaml: string, doc: Doc) => fromYaml(yaml, doc).edges.find((e) => e.id === 'e1')?.labelAt;
    expect(labelOf(writeBoardYaml(drawing, 'base'), drawing)).toBe(labelOf(edited, base));
  });
});
