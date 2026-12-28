import { parse, stringify } from 'yaml';
import { describe, expect, it } from 'vitest';
import { planYaml, readYamlRoot, writeBoardYaml } from '../src/collab/boardYaml';
import type { CommandRefusal } from '../src/collab/commandRefusal';
import { fromYaml, toYaml } from '../src/model/dsl';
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
const end = (device: string, port: string): string => `{ device: ${device}, port: ${port} }`;
const plan = (yaml: string, base: Doc, now = base) => planYaml(readYamlRoot(yaml), base, now, (id) => [...now.nodes, ...now.edges].some((x) => x.id === id), 'new');

describe('a shared board as YAML', () => {
  it('changes nothing of the board when nothing of the YAML was, whatever others changed', () => {
    const base = board();
    const now = { ...base, nodes: base.nodes.map((n) => ({ ...n, x: n.x + 50 })), edges: base.edges.slice(1) };
    expect(plan(writeBoardYaml(base, 'base'), base, now)).toMatchObject({ drawing: { ...now, listOrder: {} }, texts: [], joined: [] });
  });

  it('keeps the ids of a port and an area renamed, and puts a new port and a cable where the YAML lists them', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base')
      .replace('name: HDMI, type: video }', 'name: SDI, type: video }\n      - NEW:lan')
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
    const edited = writeBoardYaml(base, 'base').replace(end('b', 'p1'), end('b', 'p2')).replace('labelAt: 0.3', 'labelAt: 0.25');
    const { drawing } = plan(edited, base);
    expect(drawing.edges.find((e) => e.id === 'e1')).toMatchObject({ from: { node: 'b', port: 'p2' }, labelAt: 0.25 });
  });

  it('puts a new port where the YAML lists it among those of its side, however the two sides are mixed on the board', () => {
    const doc = fromYaml('devices: [{ id: a, name: A, in: [IN1:lan, IN2:lan], out: [OUT1:lan, OUT2:lan], pos: [0, 0] }]', blank());
    const [a] = doc.nodes as DeviceNode[];
    const [in1, in2, out1, out2] = a.ports;
    const base = { ...doc, nodes: [{ ...a, ports: [in1, out1, out2, in2] }] };
    const { drawing } = plan(writeBoardYaml(base, 'base').replace('    out:\n', '    out:\n      - NEW:lan\n'), base);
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
    const yaml = writeBoardYaml(base, 'base').replace(/ {6}- .*name: HDMI.*\n/, '').replace('    in:\n', '    in:\n      - { id: p3, name: HDMI, type: video }\n');
    expect(() => plan(yaml, base, now)).toThrow('conflict: command.yaml');
  });

  it('refuses a picture the state edited from does not have, with or without its data', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base');
    const refusal = (image: string) => expect(() => plan(`${yaml}images:\n  - ${image}\n`, base));
    refusal('{ id: logo, name: ロゴ }').toThrow('unsupported: command.yaml.images.logo.src');
    refusal('{ name: ロゴ }').toThrow('unsupported: command.yaml.images[0].src');
    refusal('{ id: logo, src: "shared:000000000000000000000000.png" }').toThrow('unsupported: command.yaml.images.logo.src');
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

  it('runs a new cable the way the YAML has it, with an arrow or without', () => {
    const base = board();
    const added = (arrow: string) => plan(writeBoardYaml(base, 'base').replace('cables:', `cables:\n  - { id: e9, from: { device: b, port: p1 }, to: a.HDMI, type: video${arrow} }`), base).drawing.edges.find((e) => e.id === 'e9');
    expect(added(', arrow: end')).toMatchObject({ from: { node: 'b' }, to: { node: 'a' }, arrow: 'end' });
    expect(added('')).toMatchObject({ from: { node: 'b' }, to: { node: 'a' }, arrow: 'none' });
  });

  it('refuses two lines under one id, naming the second', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base').replace('cables:', 'cables:\n  - { id: e3, from: a.DP, to: b.LAN, type: lan }');
    expect(() => plan(yaml, base)).toThrow('malformed: command.yaml.cables[3].id');
  });

  it('refuses an alias, which says more than is written', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base');
    expect(() => plan(`${yaml}\nshapes:\n  - &a { shape: rect, text: x, pos: [0, 0], size: [9, 9] }\n  - *a\n`, base)).toThrow(expect.objectContaining({ reason: 'malformed', more: { detail: 'エイリアス（*名前）は使えません。内容をそのまま書いてください' } }));
  });

  it('refuses a cable added without the port it goes in, and one left on a port its device no longer lists', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base');
    expect(() => plan(yaml.replace('cables:', 'cables:\n  - { id: e9, from: a, to: b.LAN, type: lan }'), base)).toThrow('invalid: command.yaml.cables.e9.from.port');
    expect(() => plan(yaml.replace(/ {6}- .*name: HDMI.*\n/, ''), base)).toThrow('missing: command.yaml.cables.e1.to.port');
    expect(() => plan(yaml.replace(end('a', 'p3'), 'a.SDI'), base)).toThrow('missing: command.yaml.cables.e1.to.port');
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
    const turned = yaml.replace(`from: ${end('a', 'p2')}\n    to: ${end('b', 'p3')}`, `from: ${end('b', 'p3')}\n    to: ${end('a', 'p2')}`);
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

  it('leaves ports of one name as they are while others of the device change', () => {
    const base = board();
    const { drawing } = plan(writeBoardYaml(base, 'base').replace(/( {6}- { id: p1, name: IN)/, '      - NEW:video\n$1'), base);
    const inputs = (doc: Doc) => doc.nodes.find((n): n is DeviceNode => n.id === 'b')!.ports.filter((p) => p.name === 'IN');
    expect(inputs(drawing)).toEqual(inputs(base));
    expect(drawing.edges).toEqual(base.edges);
  });

  it('refuses a cable to one of two ports of a name that does not say which', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base').replace('cables:', 'cables:\n  - { id: e9, from: a.DP, to: b.IN, type: video }');
    expect(() => plan(yaml, base)).toThrow('invalid: command.yaml.cables.e9.to.port');
  });

  it('tells areas of one name apart, moved, recoloured and renamed at once', () => {
    const base = fromYaml('areas: [{ name: 室, rect: [0, 0, 500, 500], color: blue }, { name: 室, rect: [0, 600, 500, 500], color: green }]', blank());
    const { drawing, texts } = plan(writeBoardYaml(base, 'base').replace('0, 600,', '0, 700,').replace('blue', 'yellow').replace('name: 室', 'name: 別室'), base);
    expect(drawing.nodes).toEqual([{ ...base.nodes[0], color: 'yellow' }, { ...base.nodes[1], y: 700 }]);
    expect(texts).toEqual([[{ id: base.nodes[0].id, field: 'text' }, '別室']]);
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
    expect(idsOf(plan(yaml.replace('cables:', 'cables:\n  - { id: e9, from: a.DP, to: { device: b, port: p2 }, type: video }'), base, more).drawing)).toEqual(['e9', 'e1', 'e2', 'e3', 'e4']);
  });

  it('keeps the id of the area left when another of its name is taken off', () => {
    const doc = fromYaml('areas: [{ name: 機材室, rect: [0, 0, 500, 500] }, { name: 機材室, rect: [0, 600, 500, 500] }]', blank());
    const yaml = writeBoardYaml(doc, 'base');
    const first = /  - id: .*\n    name: 機材室\n    rect: \[ 0, 0, 500, 500 \]\n/;
    expect(yaml).toMatch(first);
    expect(plan(yaml.replace(first, ''), doc).drawing.nodes).toEqual([doc.nodes[1]]);
  });

  /** `a` with inputs of these names, each with a line of its own from `b`: l1 to p1, l2 to p2 … */
  function wired(names: string[]): Doc {
    const doc = fromYaml(`devices: [{ id: a, name: A, in: [${names.map((_, i) => `X${i}:video`)}], pos: [400, 0] }, { id: b, name: B, out: [OUT:video], pos: [0, 0] }]\ncables: [${names.map((_, i) => `{ id: l${i + 1}, from: b.OUT, to: a.X${i}, type: video }`)}]`, blank());
    return { ...doc, nodes: doc.nodes.map((n) => (n.id === 'a' && n.type === 'device' ? { ...n, ports: n.ports.map((p, i) => ({ ...p, name: names[i] })) } : n)) };
  }
  const idsIn = (list: readonly { id: string }[]): string[] => list.map((x) => x.id);
  const portsOf = (doc: Doc) => doc.nodes.find((n): n is DeviceNode => n.id === 'a')!.ports;

  it('changes nothing of a board taken and put back as it is, whatever its ports are called', () => {
    for (const names of [['IN#2', 'IN', 'IN'], ['IN', 'IN', 'IN#2'], ['', '', '#1'], ['a.b', 'A:lan', 'ａ.b'], ['1', 'null', '"x" # y']]) {
      const base = wired(names);
      expect(plan(writeBoardYaml(base, 'base'), base), names.join()).toMatchObject({ drawing: { ...base, listOrder: {} }, texts: [], joined: [] });
    }
  });

  it('puts a line whose end is copied from another on the port that one is on', () => {
    const base = wired(['IN', 'IN', 'IN#2']);
    const { drawing } = plan(writeBoardYaml(base, 'base').replace('cables:', `cables:\n  - { id: new, from: b.OUT, to: ${end('a', 'p2')}, type: video }`), base);
    expect(drawing.edges[0]).toMatchObject({ id: 'new', to: { node: 'a', port: 'p2' } });
  });

  it('keeps a line on its port when that takes the name of one taken off, whatever someone else called the other', () => {
    const base = wired(['IN 1', 'IN 2']);
    const now = { ...base, nodes: base.nodes.map((n) => (n.id === 'a' && n.type === 'device' ? { ...n, ports: n.ports.map((p) => (p.id === 'p2' ? { ...p, name: 'AUX' } : p)) } : n)) };
    const edited = writeBoardYaml(base, 'base').replace(/ {6}- .*name: IN 2.*\n/, '').replace('IN 1', 'IN 2').replace(/ {2}- id: l2\n(?: {4}.*\n)+/, '');
    const { drawing, texts } = plan(edited, base);
    expect(texts).toEqual([[{ id: 'a', field: 'port', port: 'p1' }, 'IN 2']]);
    expect(portsOf(drawing).map((p) => p.id)).toEqual(['p1']);
    expect(drawing.edges).toEqual([base.edges[0]]);
    expect(() => plan(edited, base, now)).toThrow('conflict: command.yaml');
  });

  it('tells ports by their ids alone: renamed, given another signal, moved and put in at once', () => {
    const base = { ...wired(['IN', 'IN', 'AUX', 'REF']), edges: [] };
    const edited = writeBoardYaml(base, 'base').replace(/ {4}in:\n(?: {6}.*\n)+/, '    in:\n      - { id: p4, name: AUX, type: lan }\n      - { id: p2, name: REF, type: video }\n      - { name: IN, type: video }\n      - { id: p1, name: IN, type: video }\n      - { id: p3, name: X, type: audio }\n');
    const { drawing, texts } = plan(edited, base);
    expect(portsOf(drawing).map((p) => [p.id, p.signal])).toEqual([['p4', 'lan'], ['p2', 'video'], ['p-new-1', 'video'], ['p1', 'video'], ['p3', 'audio']]);
    expect(texts.map(([at, name]) => [(at as { port: string }).port, name]).sort()).toEqual([['p2', 'REF'], ['p3', 'X'], ['p4', 'AUX']]);
  });

  it('gives the ports of a device copied in the YAML ids of their own, and its lines those', () => {
    const base = wired(['IN', 'IN']);
    const yaml = writeBoardYaml(base, 'base');
    const [device] = / {2}- id: a\n(?: {4}.*\n)+/.exec(yaml)!;
    const { drawing } = plan(yaml.replace(device, `${device}${device.replace('id: a', 'id: c')}`).replace('cables:', `cables:\n  - { id: new, from: b.OUT, to: ${end('c', 'p2')}, type: video }`), base);
    expect((drawing.nodes.find((n) => n.id === 'c') as DeviceNode).ports.map((p) => p.id)).toEqual(['p-new-1', 'p-new-2']);
    expect(drawing.edges[0]).toMatchObject({ to: { node: 'c', port: 'p-new-2' } });
  });

  it('refuses a port or an area under an id its state does not have, twice, or written again without its id', () => {
    const base = board();
    const yaml = writeBoardYaml(base, 'base');
    const ports = 'invalid: command.yaml.devices.a.';
    const [area] = base.nodes.filter((n) => n.type === 'frame');
    expect(() => plan(yaml.replace('id: p3, name: HDMI', 'id: p9, name: HDMI'), base)).toThrow(ports);
    expect(() => plan(yaml.replace('id: p3, name: HDMI', 'id: p4, name: HDMI'), base)).toThrow(ports);
    expect(() => plan(yaml.replace('id: p3, name: HDMI', 'name: HDMI'), base)).toThrow(ports);
    expect(() => plan(yaml.replace(/ {4}in:\n {6}.*\n {4}out:\n(?: {6}.*\n)+/, '    preset: pc\n'), base)).toThrow(ports);
    expect(() => plan(yaml.replace(`id: ${area.id}`, 'id: other'), base)).toThrow('invalid: command.yaml.areas');
    expect(() => plan(yaml.replace(`id: ${area.id}\n    `, ''), base)).toThrow('invalid: command.yaml.areas');
    expect(() => plan(yaml.replace('type: video }', 'signal: video }'), base)).toThrow('malformed: command.yaml');
  });

  it('tells of a row moved that someone else took off, and not of one that stayed', () => {
    const base = { ...wired(['A', 'B', 'C']), listOrder: { equipment: ['a', 'b'] } };
    const yaml = writeBoardYaml(base, 'base').replace('name: A\n', 'name: 別名\n');
    const [l3] = / {2}- id: l3\n(?: {4}.*\n)+/.exec(yaml)!;
    const [l1] = / {2}- id: l1\n(?: {4}.*\n)+/.exec(yaml)!;
    const without = (id: string): Doc => ({ ...base, edges: base.edges.filter((e) => e.id !== id) });
    const lastFirst = yaml.replace(l3, '').replace('cables:\n', `cables:\n${l3}`);
    expect(() => plan(lastFirst, base, without('l3'))).toThrow('conflict: command.yaml');
    const swapped = yaml.replace(l1, '').replace(l3, `${l1}${l3}`);
    expect(plan(swapped, base, without('l3')).drawing.edges.map((e) => e.id)).toEqual(['l2', 'l1']);
    const alone = { ...base, nodes: base.nodes.filter((n) => n.id !== 'b'), edges: [] };
    expect(() => plan(yaml.replace('[ a, b ]', '[ b, a ]'), base, alone)).toThrow('conflict: command.yaml');
    expect(plan(yaml, base, alone).texts).toEqual([[{ id: 'a', field: 'text' }, '別名']]);
  });

  it('takes the end of a line for the very id it is written with, and none for a port that is not there', () => {
    const base = fromYaml('shapes: [{ id: Ａ, pos: [0, 0] }, { id: A, pos: [300, 0] }, { id: b, pos: [600, 0] }]\nflows: [{ id: f, from: b, to: A }]', blank());
    const wide = { ...base, edges: base.edges.map((e) => ({ ...e, from: { node: 'Ａ' }, to: { node: 'b' } })) };
    const yaml = writeBoardYaml(wide, 'base');
    expect(plan(yaml, wide).drawing.edges).toEqual(wide.edges);
    const added = (from: string) => plan(yaml.replace('flows:', `flows:\n  - { id: new, from: ${from}, to: b }`), wide).drawing.edges.find((e) => e.id === 'new')?.from;
    expect(added('Ａ')).toEqual({ node: 'Ａ' });
    expect(() => added('A.OUT')).toThrow('missing: command.yaml.flows.new.from');
    expect(() => added('ｂ')).toThrow('missing: command.yaml.flows.new.from');
  });

  it('refuses what would be read as another thing than is written, naming it', () => {
    const base = fromYaml(BOARD.replace('devices:', 'shapes: [{ id: s, text: 図形, pos: [0, 900], size: [100, 50] }]\ndevices:'), blank());
    const area = base.nodes.find((n) => n.type === 'frame')!.id;
    const yaml = writeBoardYaml(base, 'base');
    const refused = (from: string | RegExp, to: string, at: string) => {
      const edited = yaml.replace(from, to);
      expect(edited).not.toBe(yaml);
      expect(() => plan(edited, base), to).toThrow(`invalid: command.yaml.${at}`);
    };
    refused('rect: [ 0, 0, 500, 500 ]', 'rect: [ 0, 0, 500 ]\n    color: blue', `areas.${area}.rect`);
    refused('areas:', 'areas:\n  - { name: 客席 }', 'areas[0].rect');
    refused('cables:', 'cables:\n  - { id: s, from: a.DP, to: { device: b, port: p1 }, type: video }', 'cables.s.id');
    refused('labelAt: 0.3', 'labelAt: 1.5', 'cables.e1.labelAt');
    refused('labelAt: 0.3', 'labelAt: 0.3\n    route: [[10, 10]]', 'cables.e1.route');
    refused('labelAt: 0.3', 'labelAt: 0.3\n    colour: "#dc2626"', 'cables.e1.colour');
    refused('labelAt: 0.3', 'labelAt: 0.3\n    colour:', 'cables.e1.colour');
    refused(/ {4}name: 客席\n/, '', `areas.${area}.name`);
    refused('labelAt: 0.3', 'labelAt: 0.3\n    color: 赤', 'cables.e1.color');
    refused('name: A\n', 'name: A\n    model: 5090\n', 'devices.a.model');
    refused(/ {4}pos: \[ 400, 0 \]\n/, '', 'devices.b.pos');
    expect(() => plan(yaml.replace(/ {4}out:\n(?: {6}.*\n)+/, '').replace(/cables:\n[\s\S]*/, ''), base)).toThrow('invalid: command.yaml.devices.a.out');
    refused('    area: 客席\n', '    area: 舞台\n', 'devices.a.area');
    refused('name: HDMI, type: video', 'name: HDMI, type: vidoe', 'devices.a.out[1].type');
    refused('size: [ 100, 50 ]', 'size: [ 100 ]', 'shapes.s.size');
    refused('shape: rect', 'shape: 四角', 'shapes.s.shape');
    refused('devices:', 'devices:\n  - { id: new, name: 新, qty: 0 }', 'devices.new.qty');
  });

  it('takes a thing added with only what must be written of it', () => {
    const base = board();
    const { drawing } = plan(writeBoardYaml(base, 'base').replace('devices:', 'shapes:\n  - text: 付箋\n    shape: sticky\nlegends:\n  - {}\nsequences:\n  - text: |\n      A -> B: x\ndevices:\n  - { name: 予備, preset: pc, color: gray, note: null }'), base);
    expect(drawing.nodes.filter((n) => !base.nodes.some((x) => x.id === n.id)).map((n) => [n.type, n.text]).sort()).toEqual([['device', '予備'], ['legend', '凡例'], ['sequence', 'A -> B: x\n'], ['sticky', '付箋']]);
  });

  it('lets a list go back to its own order when it is taken out of listOrder, all of that is, or it is emptied', () => {
    const base = { ...board(), listOrder: { equipment: ['b', 'a'] } };
    const yaml = writeBoardYaml(base, 'base');
    const rows = /listOrder:\n {2}equipment: .*\n/;
    for (const none of ['', 'listOrder: {}\n', 'listOrder:\n  equipment: []\n']) expect(plan(yaml.replace(rows, none), base).drawing.listOrder, none).toEqual({ equipment: [] });
    for (const wrong of ['[ b, snk ]', '[ b, b ]', 'b']) expect(() => plan(yaml.replace(rows, `listOrder:\n  equipment: ${wrong}\n`), base), wrong).toThrow('invalid: command.yaml.listOrder.equipment');
    expect(() => plan(yaml.replace('equipment:', 'equipmemt:'), base)).toThrow('invalid: command.yaml.listOrder.equipmemt');
  });

  it('tells values as they are stored, however close, and leaves alone those no YAML may have', () => {
    const doc = fromYaml(BOARD, blank());
    const at = (x: number, labelAt: number): Doc => ({ ...doc, nodes: doc.nodes.map((n) => (n.id === 'a' ? { ...n, x } : n)), edges: doc.edges.map((e) => (e.id === 'e1' ? { ...e, labelAt } : e)) });
    const drawn = ({ nodes, edges }: Doc) => ({ nodes, edges });
    const base = at(500.1, 0.99);
    const yaml = writeBoardYaml(base, 'base');
    const moved = yaml.replace('pos: [ 500.1, 0 ]', 'pos: [ 520, 0 ]');
    const labelled = (to: number) => yaml.replace('labelAt: 0.99', `labelAt: ${to}`);
    expect(plan(yaml, base).drawing).toMatchObject(drawn(base));
    expect(plan(moved, base, at(500.1, 0.97)).drawing).toMatchObject(drawn(at(520, 0.97)));
    expect(() => plan(moved, base, at(500.4, 0.99))).toThrow('conflict: command.yaml');
    expect(plan(labelled(0.96), base).drawing).toMatchObject(drawn(at(500.1, 0.96)));
    expect(() => plan(labelled(0.85), base, at(500.1, 0.97))).toThrow('conflict: command.yaml');
    expect(() => plan(labelled(0.98), base)).toThrow('invalid: command.yaml.cables.e1.labelAt');
  });

  it('gives every value a thing holds, nought, empty and usual ones too, each to be taken off', () => {
    const doc = fromYaml('areas: [{ id: r, name: 室, rect: [0, 900, 400, 300] }]\ndevices: [{ id: a, name: A, pos: [0, 0] }, { id: b, name: B, pos: [400, 0] }]\nshapes: [{ id: s, text: 形, pos: [0, 300] }, { id: n, shape: sticky, text: 札, pos: [300, 300] }]\nsequences: [{ id: q, pos: [0, 1300], text: "A -> B: x" }]\nlegends: [{ id: k, pos: [0, 600] }]\nimages: [{ id: i, name: 図, src: "shared:000000000000000000000000.png", pos: [600, 0] }]\ncables: [{ id: c, from: a, to: b, type: video }]\nflows: [{ id: f, from: s, to: n }]', blank());
    const optional: Record<string, Record<string, unknown>> = {
      [doc.nodes.find((x) => x.type === 'frame')!.id]: { color: 'gray', fontSize: 0, bold: false },
      a: { url: '', qty: 0, vendor: '', venue: false, ip: '', host: '', price: 0, watts: 0, capacity: 0, color: 'gray' },
      s: { fontSize: 0, bold: false, fill: 'tint', dash: false },
      n: { fontSize: 0, bold: false, done: false },
      q: { fontSize: 0 },
      k: { devices: false },
      i: { under: false, opacity: 0, captionAt: 'bottom', fontSize: 0 },
      c: { cableId: '', spec: '', maker: '', model: '', url: '', color: '', fontSize: 0, labelAt: 0, dash: false, showId: false, showLength: false, showProtocol: false, stacked: false, tag: false, route: [], tidied: false },
      f: { color: '', fontSize: 0, labelAt: 0, dash: false, stacked: false, tag: false, route: [], tidied: false },
    };
    const held = <T extends { id: string }>(x: T): T => ({ ...x, ...optional[x.id] });
    const base: Doc = { ...doc, nodes: doc.nodes.map(held), edges: doc.edges.map(held) };
    const yaml = writeBoardYaml(base, 'base');
    const { drawing } = plan(yaml, base);
    expect([drawing.nodes, drawing.edges]).toEqual([base.nodes, base.edges]);
    for (const [id, fields] of Object.entries(optional))
      for (const key of Object.keys(fields)) {
        const root = parse(yaml) as Record<string, Record<string, unknown>[]>;
        const row = Object.values(root).flatMap((rows) => (Array.isArray(rows) ? rows : [])).find((x) => x.id === id)!;
        expect(row, `${id}.${key}`).toHaveProperty(key, fields[key]);
        row[key] = null;
        const { nodes, edges } = plan(stringify(root), base).drawing;
        expect(([...nodes, ...edges].find((x) => x.id === id) as unknown as Record<string, unknown>)[key], `${id}.${key}`).toBeUndefined();
      }
  });

  it('shows the tag a cable made a flow still has, to be taken off, and only in the YAML of a shared board', () => {
    const doc = fromYaml('shapes: [{ id: a, pos: [0, 0] }, { id: b, pos: [300, 0] }]\nflows: [{ id: f, from: a, to: b }]', blank());
    const base: Doc = { ...doc, edges: doc.edges.map((e) => ({ ...e, tag: true })) };
    const yaml = writeBoardYaml(base, 'base');
    expect(parse(yaml).flows[0]).toHaveProperty('tag', true);
    for (const edited of [yaml.replace('tag: true', 'tag: null'), yaml.replace(/ {4}tag: true\n/, '')]) expect(plan(edited, base).drawing.edges[0].tag).toBeUndefined();
    expect(toYaml(base)).toBe(toYaml(doc));
    expect(fromYaml(toYaml(doc).replace('flows:\n  - id: f\n', 'flows:\n  - id: f\n    tag: true\n'), doc).edges[0].tag).toBeUndefined();
  });

  it('refuses a number out of its range, and one that is none', () => {
    const doc = fromYaml('devices: [{ id: a, name: A, pos: [0, 0] }]\nshapes: [{ id: s, text: 見出し, shape: text, pos: [0, 300], fontSize: 20 }]\nlegends: [{ id: k, pos: [0, 600], width: 300 }]', blank());
    const base: Doc = { ...doc, nodes: doc.nodes.map((n) => (n.id === 's' ? { ...n, fontSize: 300 } as typeof n : n)) };
    const yaml = writeBoardYaml(base, 'base');
    expect(plan(yaml, base).drawing.nodes).toEqual(base.nodes);
    expect(plan(yaml.replace(/ {4}fontSize: 300\n/, ''), base).drawing.nodes.find((n) => n.id === 's')).not.toHaveProperty('fontSize', 300);
    for (const [from, to, at] of [
      ['name: A\n', 'name: A\n    width: 5000\n', 'devices.a.width'],
      ['name: A\n', 'name: A\n    qty: 1.5\n', 'devices.a.qty'],
      ['name: A\n', 'name: A\n    price: .inf\n', 'price'],
      ['fontSize: 300', 'fontSize: 201', 'shapes.s.fontSize'],
      ['width: 300', 'width: 60', 'legends.k.width'],
    ])
      expect(() => plan(yaml.replace(from, to), base), to).toThrow(`invalid: command.yaml.${at}`);
  });

  it('takes off a line and a port someone else only put elsewhere in their list, but not one they changed', () => {
    const base = wired(['A', 'B', 'C']);
    const yaml = writeBoardYaml(base, 'base').replace(/ {2}- id: l1\n(?: {4}.*\n)+/, '').replace(/ {6}- .*name: A,.*\n/, '');
    const others = (name: string): Doc => ({ ...base, nodes: base.nodes.map((n) => (n.id === 'a' && n.type === 'device' ? { ...n, ports: [...n.ports.slice(1), { ...n.ports[0], name }] } : n)), edges: [...base.edges.slice(1), base.edges[0]] });
    const { drawing } = plan(yaml, base, others('A'));
    expect([idsIn(drawing.edges), idsIn(portsOf(drawing))]).toEqual([['l2', 'l3'], ['p2', 'p3']]);
    expect(() => plan(yaml, base, others('X'))).toThrow('conflict: command.yaml');
    expect(() => plan(yaml, base, { ...others('A'), edges: base.edges.map((e) => ({ ...e, label: '本線' })) })).toThrow('conflict: command.yaml');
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
