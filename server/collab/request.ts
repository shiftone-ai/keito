import type { IncomingMessage, ServerResponse } from 'node:http';

// Any page may ask: an invite's secret, not the page's origin, is what lets a request in.
export const CORS = { 'Access-Control-Allow-Origin': '*' };

/** Answer a browser asking whether a page may send a request of `methods` with an invite's secret. */
export function answerPreflight(response: ServerResponse, methods: string): void {
  response.writeHead(204, { ...CORS, 'Access-Control-Allow-Methods': methods, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '600' });
  response.end();
}

/** The secret of `Authorization: Bearer <secret>`, or '' for none. */
export const secretOf = (request: IncomingMessage): string => /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '';

/** The body of a request, or null once it is larger than `limit`. */
export async function bodyOf(request: IncomingMessage, limit: number): Promise<Uint8Array | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
