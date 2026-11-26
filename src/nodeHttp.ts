import * as http from 'node:http';
import * as https from 'node:https';

import type { HttpClient } from './s3/client.ts';

/**
 * HTTP with Node's own client, which Joplin's plugin process has on
 * desktop. Unlike the window's `fetch` it isn't bound by CORS (buckets
 * rarely allow it) and sends no Origin header, which the Aktar app's local
 * API requires. Timeouts are the caller's (the S3 client has its own).
 */
export const nodeHttp: HttpClient = (request) =>
  new Promise((resolve, reject) => {
    const url = new URL(request.url);
    const transport = url.protocol === 'https:' ? https : url.protocol === 'http:' ? http : null;
    if (!transport) {
      reject(new Error(`Unsupported URL ${url.protocol}`));
      return;
    }
    const body = request.body === undefined ? undefined : typeof request.body === 'string' ? Buffer.from(request.body, 'utf8') : Buffer.from(new Uint8Array(request.body));
    const headers: Record<string, string | number> = { ...request.headers };
    if (body !== undefined || !['GET', 'HEAD'].includes(request.method.toUpperCase())) headers['Content-Length'] = body?.length ?? 0;
    const outgoing = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: request.method,
        headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          const data = Buffer.concat(chunks);
          const arrayBuffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
          const out: Record<string, string> = {};
          for (const [name, value] of Object.entries(response.headers)) {
            if (value !== undefined) out[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
          }
          resolve({ status: response.statusCode ?? 0, headers: out, text: data.toString('utf8'), arrayBuffer });
        });
      },
    );
    outgoing.on('error', reject);
    outgoing.end(body);
  });
