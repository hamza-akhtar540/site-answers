// The proxy the page browser sends all its traffic through. A page's script may ask for any address, so each
// connection is checked here as this service's own requests are: a public address, on a usual web port.

import { createServer, request as httpRequest } from 'node:http';
import { connect, isIP } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { isPublicAddress, publicLookup } from './net.ts';

const WEB_PORTS = new Set([80, 443]);

export async function startGuardedProxy({ allowPrivate = false } = {}) {
  const sockets = new Set<Socket>();
  const allowed = (host: string, port: number) => allowPrivate
    || (WEB_PORTS.has(port) && (!isIP(host) || isPublicAddress(host)));
  const lookup = allowPrivate ? {} : { lookup: publicLookup as never };

  const server = createServer((request, response) => {
    const url = URL.canParse(request.url ?? '') ? new URL(request.url!) : null;
    const host = url?.hostname.replace(/^\[|\]$/g, '') ?? '';
    if (url?.protocol !== 'http:' || !allowed(host, Number(url.port || 80))) {
      response.writeHead(403).end();
      return;
    }
    const onward = httpRequest(url, { method: request.method, headers: request.headers, ...lookup }, (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    });
    onward.on('error', () => (response.headersSent ? response.destroy() : response.writeHead(502).end()));
    response.on('close', () => onward.destroy());
    request.pipe(onward);
  });
  server.on('connect', (request, client: Socket, head: Buffer) => {
    client.on('error', () => client.destroy());
    const target = URL.canParse(`tcp://${request.url}`) ? new URL(`tcp://${request.url}`) : null;
    const host = target?.hostname.replace(/^\[|\]$/g, '') ?? '';
    const port = Number(target?.port);
    if (!host || !allowed(host, port)) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const onward = connect({ host, port, ...lookup }, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      onward.write(head);
      onward.pipe(client).pipe(onward);
    });
    sockets.add(onward);
    onward.on('error', () => client.destroy());
    onward.on('close', () => {
      sockets.delete(onward);
      client.destroy();
    });
    client.on('close', () => onward.destroy());
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.close();
      sockets.forEach((socket) => socket.destroy());
    },
  };
}
