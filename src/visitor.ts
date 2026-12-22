// Who a request comes from, for the limits. Behind a proxy the address is in a header the proxy sets. It is read only
// when the operator names the header, because anyone can send one to a service that is reached directly.

import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';

// One home or server usually holds a whole /64 of IPv6 addresses, so those count as one visitor.
export function groupOf(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped || isIP(address) !== 6) {
    return mapped ?? address;
  }
  const [head = '', tail] = address.toLowerCase().split('%')[0]!.split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const full = tail === undefined ? start : [...start, ...Array<string>(Math.max(0, 8 - start.length - end.length)).fill('0'), ...end];
  return `${full.slice(0, 4).map((part) => part.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

export function visitorOf(request: IncomingMessage, header?: string): string {
  const named = header ? request.headers[header.toLowerCase()] : undefined;
  return groupOf(typeof named === 'string' && isIP(named.trim()) ? named.trim() : request.socket.remoteAddress ?? '');
}
