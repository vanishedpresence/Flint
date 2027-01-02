export type ParsedAssetSource =
  | { kind: 'roblox'; id: string }
  | { kind: 'url'; url: string }
  | { kind: 'invalid'; error: string };

function parseIpv4Octets(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

export function isPrivateOrReservedIpv4(ip: string): boolean {
  const o = parseIpv4Octets(ip);
  if (!o) return true;
  // 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10 (CGNAT), 127.0.0.0/8 (loopback)
  if (o[0] === 0 || o[0] === 10 || o[0] === 127) return true;
  if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true;
  // 169.254.0.0/16 (link-local), 172.16.0.0/12 (private), 192.0.0.0/24, 192.0.2.0/24
  if (o[0] === 169 && o[1] === 254) return true;
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
  if (o[0] === 192 && o[1] === 0 && (o[2] === 0 || o[2] === 2)) return true;
  // 192.168.0.0/16 (private), 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24
  if (o[0] === 192 && o[1] === 168) return true;
  if (o[0] === 198 && (o[1] === 18 || o[1] === 19)) return true;
  if (o[0] === 198 && o[1] === 51 && o[2] === 100) return true;
  if (o[0] === 203 && o[1] === 0 && o[2] === 113) return true;
  // 224.0.0.0+ multicast, reserved, broadcast
  if (o[0] >= 224) return true;
  return false;
}

function expandIpv6Words(rawIp: string): number[] | null {
  const withoutZone = rawIp.split('%')[0];
  let ip = withoutZone.toLowerCase();

  // Check dotted IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(ip.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblIdx = ip.indexOf('::');
  if (dblIdx >= 0) {
    if (ip.indexOf('::', dblIdx + 2) >= 0) return null;
    const leftRaw = ip.slice(0, dblIdx);
    const rightRaw = ip.slice(dblIdx + 2);
    const left = leftRaw ? leftRaw.split(':') : [];
    const right = rightRaw ? rightRaw.split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    const combined = [...left, ...Array<string>(missing).fill('0'), ...right];
    if (combined.length !== 8) return null;
    return combined.map((w) => (/^[0-9a-f]{1,4}$/.test(w) ? parseInt(w, 16) : -1)).every((n) => n >= 0)
      ? combined.map((w) => parseInt(w, 16))
      : null;
  }

  const parts = ip.split(':');
  if (parts.length !== 8) return null;
  if (!parts.every((w) => /^[0-9a-f]{1,4}$/.test(w))) return null;
  return parts.map((w) => parseInt(w, 16));
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const clean = rawIp.trim().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (parseIpv4Octets(clean)) {
    return isPrivateOrReservedIpv4(clean);
  }
  const words = expandIpv6Words(clean);
  if (!words) return true;

  // :: or ::1
  const allZeroPrefix = words.slice(0, 7).every((w) => w === 0);
  if (allZeroPrefix && (words[7] === 0 || words[7] === 1)) return true;

  // ::ffff:a.b.c.d (IPv4-mapped IPv6)
  if (words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff) {
    const mappedV4 = `${words[6] >> 8}.${words[6] & 0xff}.${words[7] >> 8}.${words[7] & 0xff}`;
    return isPrivateOrReservedIpv4(mappedV4);
  }

  // fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast)
  if ((words[0] & 0xfe00) === 0xfc00) return true;
  if ((words[0] & 0xffc0) === 0xfe80) return true;
  if ((words[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function isBlockedHostname(rawHost: string): boolean {
  const host = rawHost.trim().replace(/\.$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localdomain') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }
  if (parseIpv4Octets(host) || host.includes(':')) {
    return isPrivateOrReservedIp(host);
  }
  return false;
}

export function normalizeExternalFetchUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host === 'github.com' || host === 'www.github.com') {
      const segs = u.pathname.split('/').filter(Boolean);
      if (segs.length >= 5 && segs[2] === 'blob') {
        const owner = segs[0];
        const repo = segs[1];
        const ref = segs[3];
        const filePath = segs.slice(4).join('/');
        return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`;
      }
    }
    return u.toString();
  } catch {
    return rawUrl;
  }
}

export function parseAssetSourceInput(rawInput: string): ParsedAssetSource {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      kind: 'invalid',
      error: 'Enter a Roblox ID (e.g. rbxassetid://123456) or an HTTPS link.',
    };
  }

  const rbxPrefixMatch = /^rbxassetid:\/\/(\d{1,20})$/i.exec(trimmed);
  if (rbxPrefixMatch) {
    return { kind: 'roblox', id: rbxPrefixMatch[1] };
  }

  if (/^\d{1,20}$/.test(trimmed) && Number(trimmed) > 0) {
    return { kind: 'roblox', id: trimmed };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      kind: 'invalid',
      error: 'Enter a valid rbxassetid:// ID, numeric Roblox ID, or http(s):// link.',
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'roblox.com' || host.endsWith('.roblox.com')) {
    if (host === 'assetdelivery.roblox.com') {
      const idParam = parsed.searchParams.get('id') || parsed.searchParams.get('assetId');
      if (idParam && /^\d{1,20}$/.test(idParam.trim())) {
        return { kind: 'roblox', id: idParam.trim() };
      }
    }
    const segs = parsed.pathname.split('/').filter(Boolean);
    for (let i = 0; i + 1 < segs.length; i++) {
      if (['library', 'catalog', 'asset', 'assetid'].includes(segs[i].toLowerCase())) {
        if (/^\d{1,20}$/.test(segs[i + 1])) {
          return { kind: 'roblox', id: segs[i + 1] };
        }
      }
    }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { kind: 'invalid', error: 'Only http:// and https:// links are allowed.' };
  }
  if (parsed.username || parsed.password) {
    return { kind: 'invalid', error: 'URLs containing credentials are not permitted.' };
  }
  if (isBlockedHostname(parsed.hostname)) {
    return { kind: 'invalid', error: 'Local or private network URLs are not permitted.' };
  }

  return { kind: 'url', url: normalizeExternalFetchUrl(parsed.toString()) };
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.includes('base64,') ? base64.slice(base64.indexOf('base64,') + 7) : base64;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function sanitizeImportedName(filename: string, fallback: string): string {
  const base = filename.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '').trim() || '';
  return base.slice(0, 48) || fallback;
}
