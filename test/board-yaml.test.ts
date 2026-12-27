import { describe, expect, it } from 'vitest';
import { planYaml, writeBoardYaml } from '../src/collab/boardYaml';
import type { CommandRefusal } from '../src/collab/commandRefusal';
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
    expect(plan(writeBoardYaml(base, 'base'), base, now)).toEqual({ drawing: { ...now, listOrder: {} }, texts: [], joined: [] });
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

  it('puts a new port where the YAML lists it among those of its side, however the two sides are mixed on the board', () => {
    const doc = fromYaml('devices: [{ id: a, name: A, in: [IN1:lan, IN2:lan], out: [OUT1:lan, OUT2:lan], pos: [0, 0] }]', blank());
    const [a] = doc.nodes as DeviceNode[];
    const [in1, in2, out1, out2] = a.ports;
    const base = { ...doc, nodes: [{ ...a, ports: [in1, out1, out2, in2] }] };
    const { drawing } = plan(writeBoardYaml(base, 'base').replace('OUT1:lan', 'NEW:lan, OUT1:lan'), base);
    const { ports } = drawing.nodes[0] as DeviceNode;
    expect(['left', 'right'].map((side) => ports.filter((p) => p.side === side).map((p) => p.name))).toEqual([['IN1', 'IN2'], ['NEW', 'OUT1', 'OUT2']]);
  });

  it('puts a new flow and a new cable where the YAML lists each among its own kind, however the two are mixed on the board', () => {
    const doc = fromYaml('shapes: [{ id: a, pos: [0, 0] }, { id: b, pos: [300, 0] }]\ncables: [{ id: c1, from: a, to: b, type: lan }, { id: c2, from: a, to: b, type: lan }]\nflows: [{ id: f1, from: a, to: b }, { id: f2, from: a, to: b }]', blank());
    const [c1, c2, f1, f2] = doc.edges;
    const base = { ...doc, edges: [f1, c1, c2, f2] };
    const yaml = writeBoardYaml(base, 'base').replace('flows:', 'flows:\n  - { id: f0, from: a, to: b }').replace('cables:', 'cables:\n  - { id: c0, from: a, to: b, type: lan }');
    const ids = plan(yaml, base).drawing.edges.map((e) => e.id);
    expect(['c', 'f'].map((kind) => ids.filter((id) => id.startsWith(kind)))).toEqual([['c0', 'c1', 'c2'], ['f0', 'f1', 'f2']]);
  });

  it('tells of a port moved to the other side that someone else took off', () => {
    const base = board();
    const now = { ...base, nodes: base.nodes.map((n) => (n.id === 'a' && n.type === 'device' ? { ...n, ports: n.ports.filter((p) => p.name !== 'HDMI') } : n)), edges: base.edges.filter((e) => e.id !== 'e1') };
    const yaml = writeBoardYaml(base, 'base').replace(', HDMI:video', '').replace('in: [ LAN:lan', 'in: [ HDMI:video, LAN:lan');
    expect(() => plan(yaml, base, now)).toThrow('conflict: command.yaml');
  });

  it('refuses a picture the state edited from does not have, with or without its data', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base');
    const refusal = (image: string) => expect(() => plan(`${yaml}images:\n  - ${image}\n`, base));
    refusal('{ id: logo, name: ロゴ }').toThrow('unsupported: command.yaml.images.logo.src');
    refusal('{ name: ロゴ }').toThrow('unsupported: command.yaml.images[0].src');
    refusal('{ id: logo, src: "data:image/png;base64,AA==" }').toThrow('unsupported: command.yaml.images.logo.src');
  });

  it('refuses a device already there left without a name', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base');
    for (const name of ['', '    name:\n', '    name: ""\n']) expect(() => plan(yaml.replace('    name: A\n', name), base)).toThrow('required: command.yaml.devices.a.name');
  });

  it('puts a list back in its own order, or one row of it, only when no one put the list in another order since', () => {
    const base = { ...board(), listOrder: { equipment: ['b', 'a'] } };
    const yaml = writeBoardYaml(base, 'base');
    const rows = /listOrder:\n {2}equipment: \[ b, a \]\n/;
    expect(yaml).toMatch(rows);
    const [none, one] = ['[]', '[ b ]'].map((order) => yaml.replace(rows, `listOrder:\n  equipment: ${order}\n`));
    const orderOf = (edited: string, now?: Doc) => plan(edited, base, now).drawing.listOrder?.equipment;
    expect([orderOf(none), orderOf(one)]).toEqual([[], ['b']]);
    for (const edited of [none, one]) expect(() => plan(edited, base, { ...base, listOrder: { equipment: ['a', 'b'] } })).toThrow('conflict: command.yaml');
  });

  it('keeps which way a line runs, and so where its arrow points, when only its label moves', () => {
    const doc = board();
    const base = { ...doc, edges: doc.edges.map((e) => (e.id === 'e1' ? { ...e, arrow: 'end' as const, labelAt: 0.3 } : e)) };
    const { drawing } = plan(writeBoardYaml(base, 'base').replace('labelAt: 0.3', 'labelAt: 0.4'), base);
    expect(drawing.edges).toEqual(base.edges.map((e) => (e.id === 'e1' ? { ...e, labelAt: 0.4 } : e)));
  });

  it('points the arrow of a new cable at the end the YAML has it go to, and runs one without from output to input', () => {
    const base = board();
    const added = (arrow: string) => plan(writeBoardYaml(base, 'base').replace('cables:', `cables:\n  - { id: e9, from: b.IN#1, to: a.HDMI, type: video${arrow} }`), base).drawing.edges.find((e) => e.id === 'e9');
    expect(added(', arrow: end')).toMatchObject({ from: { node: 'b' }, to: { node: 'a' }, arrow: 'end' });
    expect(added('')).toMatchObject({ from: { node: 'a' }, to: { node: 'b' } });
  });

  it('refuses two lines under one id, naming the second', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base').replace('cables:', 'cables:\n  - { id: e3, from: a.DP, to: b.LAN, type: lan }');
    expect(() => plan(yaml, base)).toThrow('malformed: command.yaml.cables[3].id');
  });

  it('refuses a cable added without the port it goes in, and one left on a port its device no longer lists', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base');
    expect(() => plan(yaml.replace('cables:', 'cables:\n  - { id: e9, from: a, to: b.LAN, type: lan }'), base)).toThrow('invalid: command.yaml.cables.e9.from.port');
    expect(() => plan(yaml.replace('HDMI:video', 'SDI:video'), base)).toThrow('missing: command.yaml.cables.e1.to.port');
  });

  it('refuses a cable left on a port renamed when another port goes by the old name', () => {
    const base = fromYaml('devices: [{ id: a, name: A, out: [LAN:lan], pos: [0, 0] }, { id: b, name: B, in: [LAN:lan], out: [LAN:lan], pos: [400, 0] }]\ncables: [{ id: e1, from: a.LAN, to: b.LAN#1, type: lan }]', blank());
    const yaml = writeBoardYaml(base, 'base').replace('in: [ LAN:lan', 'in: [ ETH:lan');
    expect(() => plan(yaml, base)).toThrow('missing: command.yaml.cables.e1.to.port');
    expect(() => plan(yaml.replace('from: a.LAN\n    to: b.LAN#1', 'from: b.LAN#1\n    to: a.LAN'), base)).toThrow('missing: command.yaml.cables.e1.from.port');
    expect(plan(yaml.replace('b.LAN#1', 'b.ETH'), base).drawing.edges).toEqual(base.edges);
  });

  it('tells of a list two put in order at once when it had no order yet', () => {
    const base = board();
    const now = { ...base, listOrder: { equipment: ['b', 'a'] } };
    const ordering = (ids: string) => writeBoardYaml(base, 'base').replace('areas:', `listOrder:\n  equipment: ${ids}\nareas:`);
    expect(() => plan(ordering('[ a, b ]'), base, now)).toThrow('conflict: command.yaml');
    expect(plan(ordering('[ b, a ]'), base, now).drawing.listOrder).toEqual(now.listOrder);
    const c = { ...base.nodes.find((n) => n.id === 'a')!, id: 'c' };
    const more = { ...base, nodes: [...base.nodes, c], listOrder: { equipment: ['b', 'a', 'c'] } };
    expect(() => plan(ordering('[ b, a ]'), base, more)).toThrow('conflict: command.yaml');
  });

  it('tells of a line both changed the way of: turned round by someone else, with its bends or its label', () => {
    const doc = board();
    const [near, far] = [{ x: 10, y: 10 }, { x: 60, y: 90 }];
    const base = { ...doc, edges: doc.edges.map((e) => (e.id === 'e3' ? { ...e, arrow: 'end' as const, labelAt: 0.2, route: [near, far] } : e)) };
    const now = { ...base, edges: base.edges.map((e) => (e.id === 'e3' ? { ...e, from: e.to, to: e.from, labelAt: 0.8, route: [far, near] } : e)) };
    const yaml = writeBoardYaml(base, 'base');
    const turned = yaml.replace('from: a.LAN#2\n    to: b.LAN', 'from: b.LAN\n    to: a.LAN#2');
    expect(turned).not.toBe(yaml);
    for (const edited of [turned, yaml.replace('labelAt: 0.2', 'labelAt: 0.4')]) expect(() => plan(edited, base, now)).toThrow('conflict: command.yaml');
    expect(plan(writeBoardYaml(now, 'base'), base, now).drawing.edges).toEqual(now.edges);
  });

  it('keeps the ids of two areas that change places, whatever someone else made of one of them', () => {
    const base = fromYaml('areas: [{ name: 調整室, rect: [0, 0, 500, 500] }, { name: 倉庫, rect: [0, 600, 500, 500] }]', blank());
    const now = { ...base, nodes: base.nodes.map((n) => (n.type === 'frame' && n.text === '調整室' ? { ...n, color: 'blue' as const } : n)) };
    const yaml = writeBoardYaml(base, 'base').replace('[ 0, 0,', '[ 0, 1,').replace('[ 0, 600,', '[ 0, 0,').replace('[ 0, 1,', '[ 0, 600,');
    const { drawing, texts } = plan(yaml, base, now);
    expect(texts).toEqual([]);
    expect(drawing.nodes).toEqual([{ ...now.nodes[0], y: 600 }, { ...now.nodes[1], y: 0 }]);
  });

  it('refuses to guess which port is which when two go by one name before or after', () => {
    const ports = (list: string) => `devices: [{ id: a, name: A, in: [${list}], pos: [0, 0] }]`;
    const refused = (was: string, now: string) => {
      const base = fromYaml(ports(was), blank());
      const yaml = writeBoardYaml(base, 'base');
      const edited = yaml.replace(/in: \[.*\]/, `in: [ ${now} ]`);
      expect(edited).not.toBe(yaml);
      expect(() => plan(edited, base), `${was} -> ${now}`).toThrow('invalid: command.yaml.devices.a.ports.');
    };
    refused('IN:video, IN:video', 'IN:video');
    refused('IN:video, IN:video', 'SDI:video, IN:video');
    refused('IN:video, IN:lan', 'IN:lan, IN:lan');
    refused('IN:video, IN:lan', 'IN:lan, IN:video');
    refused('HDMI:video', 'HDMI:video, HDMI:video');
    refused('IN:video, IN:video, X:lan', 'IN:video, X:lan, IN:video');
    refused('A:video, B:video', 'C:video, D:video');
    refused('A:video, B:video', 'C:lan, B:video');
  });

  it('refuses to guess whether a port was renamed or moved from the other side', () => {
    const base = fromYaml('devices: [{ id: a, name: A, in: [X:lan], out: [LAN:lan, OUT:lan], pos: [0, 0] }]', blank());
    const yaml = writeBoardYaml(base, 'base');
    expect(() => plan(yaml.replace('X:lan', 'LAN:lan').replace('out: [ LAN:lan, ', 'out: [ '), base)).toThrow('invalid: command.yaml.devices.a.ports.LAN');
  });

  it('leaves ports of one name as they are while others of the device change', () => {
    const base = board();
    const { drawing } = plan(writeBoardYaml(base, 'base').replace('IN:video, IN:video', 'NEW:video, IN:video, IN:video'), base);
    const inputs = (doc: Doc) => doc.nodes.find((n): n is DeviceNode => n.id === 'b')!.ports.filter((p) => p.name === 'IN');
    expect(inputs(drawing)).toEqual(inputs(base));
    expect(drawing.edges).toEqual(base.edges);
  });

  it('refuses a cable to one of two ports of a name that does not say which', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base').replace('cables:', 'cables:\n  - { id: e9, from: a.DP, to: b.IN, type: video }');
    expect(() => plan(yaml, base)).toThrow('invalid: command.yaml.cables.e9.to.port');
  });

  it('keeps the ids of ports a preset stands for', () => {
    const doc = fromYaml('devices: [{ id: a, preset: pc, name: A, pos: [0, 0] }]', blank());
    const [a] = doc.nodes as DeviceNode[];
    const base = { ...doc, nodes: [{ ...a, ports: a.ports.map((p) => ({ ...p, id: `own-${p.id}` })) }] };
    const yaml = writeBoardYaml(base, 'base').replace(/ {4}in: .*\n {4}out: .*\n/, '    preset: pc\n');
    expect(yaml).toContain('preset: pc');
    expect(plan(yaml, base).drawing.nodes).toEqual(base.nodes);
  });

  it('changes one area of a name alone, and refuses to guess which of them was moved', () => {
    const base = fromYaml('areas: [{ name: 室, rect: [0, 0, 500, 500], color: blue }, { name: 室, rect: [0, 600, 500, 500], color: green }]', blank());
    const yaml = writeBoardYaml(base, 'base');
    expect(plan(yaml.replace('color: blue', 'color: yellow'), base).drawing.nodes).toEqual([{ ...base.nodes[0], color: 'yellow' }, base.nodes[1]]);
    expect(() => plan(yaml.replace('0, 600,', '0, 700,'), base)).toThrow('invalid: command.yaml.areas.室');
    expect(() => plan(yaml.replace('blue', 'x').replace('green', 'blue').replace('color: x', 'color: green'), base)).toThrow('invalid: command.yaml.areas.室');
  });

  it('tells of a line put between two that no longer stand so, or that both made a flow in another place', () => {
    const doc = fromYaml('shapes: [{ id: a, pos: [0, 0] }, { id: b, pos: [300, 0] }]\ncables: [{ id: c, from: a, to: b, type: lan }]\nflows: [{ id: f1, from: a, to: b }, { id: f2, from: a, to: b }]', blank());
    const [c, f1, f2] = doc.edges;
    const yaml = writeBoardYaml(doc, 'base');
    const [, second] = /(  - id: f2\n(?: {4}.*\n)+)/.exec(yaml)!;
    const between = yaml.replace(second, `  - { id: new, from: a, to: b }\n${second}`);
    expect(() => plan(between, doc, { ...doc, edges: [c, f2, f1] })).toThrow('conflict: command.yaml');
    const flow = { ...c, signal: 'flow', arrow: 'end' as const };
    const cables = /cables:\n(?: .*\n)+/;
    expect(yaml).toMatch(cables);
    const both = yaml.replace(cables, '').replace(second, `  - { id: c, from: a, to: b }\n${second}`);
    expect(() => plan(both, doc, { ...doc, edges: [flow, f1, f2] })).toThrow('conflict: command.yaml');
    expect(plan(both, doc, { ...doc, edges: [f1, flow, f2] }).drawing.edges).toEqual([f1, flow, f2]);
  });

  it('puts rows in another order only when no one put in rows or changed the order since', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base');
    const [, e2] = /(  - id: e2\n(?: {4}.*\n)+)/.exec(yaml)!;
    const reordered = yaml.replace(e2, '').replace('cables:\n', `cables:\n${e2}`);
    const idsOf = (doc: Doc) => doc.edges.map((e) => e.id);
    expect(idsOf(plan(reordered, base).drawing)).toEqual(['e2', 'e1', 'e3']);
    const more = { ...base, edges: [...base.edges, { ...base.edges[1], id: 'e4' }] };
    expect(() => plan(reordered, base, more)).toThrow('conflict: command.yaml');
    expect(idsOf(plan(yaml.replace('cables:', 'cables:\n  - { id: e9, from: a.DP, to: b.IN#2, type: video }'), base, more).drawing)).toEqual(['e9', 'e1', 'e2', 'e3', 'e4']);
  });

  it('refuses to guess which of two areas of one name was taken off when the one left moved too', () => {
    const doc = fromYaml('areas: [{ name: 機材室, rect: [0, 0, 500, 500] }, { name: 機材室, rect: [0, 600, 500, 500] }]', blank());
    const yaml = writeBoardYaml(doc, 'base').replace(/  - name: 機材室\n    rect: \[ 0, 0, 500, 500 \]\n/, '').replace('0, 600,', '0, 650,');
    expect(() => plan(yaml, doc)).toThrow('invalid: command.yaml.areas.機材室');
  });

  it('keeps the id of the area left when another of its name is taken off', () => {
    const doc = fromYaml('areas: [{ name: 機材室, rect: [0, 0, 500, 500] }, { name: 機材室, rect: [0, 600, 500, 500] }]', blank());
    const yaml = writeBoardYaml(doc, 'base');
    const first = /  - name: 機材室\n    rect: \[ 0, 0, 500, 500 \]\n/;
    expect(yaml).toMatch(first);
    expect(plan(yaml.replace(first, ''), doc).drawing.nodes).toEqual([doc.nodes[1]]);
  });

  it('tells the whole place of a thing both moved', () => {
    const base = fromYaml('shapes: [{ id: s, pos: [80, 80] }]', blank());
    const now = { ...base, nodes: base.nodes.map((n) => ({ ...n, y: 180 })) };
    const conflicts = (() => {
      try {
        plan(writeBoardYaml(base, 'base').replace('[ 80, 80 ]', '[ 200, 80 ]'), base, now);
      } catch (e) {
        return (e as CommandRefusal).more.conflicts;
      }
    })();
    expect(conflicts).toEqual([{ at: 'shapes.s.pos', kind: 'changed', base: [80, 80], yaml: [200, 80], now: [80, 180] }]);
  });
});
