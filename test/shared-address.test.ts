import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandAddress, projectAddress } from '../src/collab/commandProtocol';
import { pictureAddress } from '../src/collab/pictureRef';
import { projectPictures } from '../src/collab/pictures';
import { until } from './collab';

const NAME = `${'0'.repeat(24)}.png`;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the HTTP address of a collaboration server', () => {
  it.each([
    ['https://example.com/keito', 'https://example.com/keito'],
    ['wss://example.com:8443', 'https://example.com:8443'],
    ['http://localhost:1235', 'http://localhost:1235'],
    ['ws://localhost:1235/', 'http://localhost:1235'],
  ])('of %s keeps its encryption, for a project, its commands and its pictures', (server, base) => {
    expect(projectAddress(server, 'p')).toBe(`${base}/projects/p`);
    expect(commandAddress(server, 'p')).toBe(`${base}/projects/p/commands`);
    expect(pictureAddress(server, 'p', NAME)).toBe(`${base}/pictures/p/${NAME}`);
  });

  it.each(['ftp://example.com', 'localhost:1235', 'example.com'])('is none for %s', (server) => {
    expect(() => projectAddress(server, 'p')).toThrow();
  });
});

describe('a picture of a shared project', () => {
  const statusFrom = async (server: string) => {
    const fetched = vi.fn(async (_address: string) => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetched);
    const pictures = projectPictures({ server, project: 'p', token: 'secret' }, null, () => {});
    const stop = pictures.watch(NAME, () => {});
    try {
      await until(() => pictures.view(NAME).status !== 'loading', 2_000, 'the picture to be asked for');
      return { status: pictures.view(NAME).status, asked: fetched.mock.calls.map(([address]) => address) };
    } finally {
      stop();
      pictures.close();
    }
  };

  it('is fetched encrypted from an https:// server, and its credential goes nowhere for an address that is no server', async () => {
    expect(await statusFrom('https://example.com')).toEqual({ status: 'waiting', asked: [`https://example.com/pictures/p/${NAME}`] });
    expect((await statusFrom('ftp://example.com')).asked).toEqual([]);
  });
});
