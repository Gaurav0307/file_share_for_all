import os from 'node:os';

/**
 * Normalize raw socket or forwarded IP addresses to canonical IPv4/IPv6 strings.
 */
export function normalizeIp(rawIp) {
  if (!rawIp || typeof rawIp !== 'string') return '127.0.0.1';
  let ip = rawIp.split(',')[0].trim();
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  if (ip === '::1') {
    return '127.0.0.1';
  }
  // Strip IPv6 zone index if present (e.g. fe80::1%eth0)
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }
  return ip;
}

/**
 * Check whether an IPv4 address is loopback or RFC1918/CGNAT private LAN.
 */
export function isPrivateOrLoopback(ip) {
  if (!ip) return true;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) return true;

  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

const VIRTUAL_IFACE_RE = /^(docker\d*|veth|br-|virbr|vboxnet|vmnet|cni|flannel|kube|utun|tun|tap)/i;
const WIFI_IFACE_RE = /^(wlan|wlp|wlx|wi-?fi|en\d|eth)/i;

/**
 * Discover physical non-internal IPv4 addresses on this machine for local Wi-Fi sharing.
 */
export function getLanAddresses(interfaces = os.networkInterfaces()) {
  const addresses = [];

  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries || VIRTUAL_IFACE_RE.test(name)) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.')) {
        addresses.push({
          interface: name,
          address: entry.address,
          netmask: entry.netmask,
          cidr: entry.cidr || `${entry.address}/24`,
        });
      }
    }
  }

  // Prefer Wi-Fi/physical interfaces and standard private Wi-Fi/LAN ranges (192.168.*, 10.*, 172.16-31.*)
  addresses.sort((a, b) => {
    const ifaceScore = (name) => (WIFI_IFACE_RE.test(name) ? 0 : 1);
    const ipScore = (ip) => {
      if (ip.startsWith('192.168.')) return 0;
      if (ip.startsWith('10.')) return 1;
      if (ip.startsWith('172.')) return 2;
      return 3;
    };
    return ifaceScore(a.interface) - ifaceScore(b.interface) || ipScore(a.address) - ipScore(b.address);
  });

  return addresses;
}

/**
 * Determine if a Host header points to localhost or a local LAN IP (rather than a public domain).
 */
export function isLocalOrLanHost(hostHeader = '') {
  const raw = String(hostHeader).trim();
  if (!raw) return true;
  const host = raw.startsWith('[')
    ? raw.slice(1, raw.indexOf(']'))
    : raw.split(':')[0];
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.local')) return true;
  return isPrivateOrLoopback(lower);
}

/**
 * Extract client IP respecting TRUST_PROXY when deployed behind a reverse proxy.
 */
export function getClientIp(req, trustProxy = false) {
  if (trustProxy) {
    const forwarded = req.headers?.['x-forwarded-for'];
    if (forwarded) {
      return normalizeIp(String(forwarded));
    }
    const realIp = req.headers?.['x-real-ip'];
    if (realIp) {
      return normalizeIp(String(realIp));
    }
  }
  return normalizeIp(req.socket?.remoteAddress || req.connection?.remoteAddress || '127.0.0.1');
}

/**
 * Group peers on the same Wi-Fi / LAN / NAT gateway into a shared discovery room.
 * - Loopback (127.0.0.1) and local private LAN subnets map together when running locally
 *   so opening localhost on the host laptop and http://<LAN_IP>:3000 on a phone works seamlessly.
 * - Public IPv4 addresses group by exact IP (shared NAT/Wi-Fi router).
 * - Public IPv6 addresses group by /64 prefix.
 */
export function getWifiRoomKey(clientIp, lanAddresses = getLanAddresses()) {
  const ip = normalizeIp(clientIp);

  if (ip === '127.0.0.1' || isPrivateOrLoopback(ip)) {
    // Group local host + same LAN peers together for effortless local Wi-Fi discovery
    if (lanAddresses.length > 0) {
      const primaryPrefix = lanAddresses[0].address.split('.').slice(0, 3).join('.');
      if (ip === '127.0.0.1' || ip.startsWith(`${primaryPrefix}.`)) {
        return `wifi:lan:${primaryPrefix}`;
      }
    }
    if (ip.includes('.')) {
      return `wifi:lan:${ip.split('.').slice(0, 3).join('.')}`;
    }
    return 'wifi:lan:local';
  }

  // Public IPv6: group by /64 network prefix
  if (ip.includes(':')) {
    const segments = ip.split(':').slice(0, 4).join(':');
    return `wifi:wan6:${segments}`;
  }

  // Public IPv4: peers behind the same router/Wi-Fi share the same public IP
  return `wifi:wan4:${ip}`;
}
