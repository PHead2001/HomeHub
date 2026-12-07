// AU3-3: the Home Assistant address checked as it is typed, in the browser, so a local or
// http address is explained before Test and connect. Advice only: the server still checks
// every address itself (functions/src/shared/ha-transport.ts: https only, public addresses
// only, re-checked when it connects) and is never relaxed for these cases. Pure, no Node
// imports: tests/unit/automation-address-check.test.ts.

export type AddressProblem = 'empty' | 'format' | 'protocol' | 'http' | 'credentials' | 'local';

export type AddressCheck = { ok: true; origin: string } | { ok: false; problem: AddressProblem; message: string };

export const ADDRESS_MESSAGES: Record<AddressProblem, string> = {
  empty: 'Enter the address you use to open Home Assistant away from home.',
  format: 'Enter the full address, starting with https://',
  protocol: 'Home Assistant addresses start with https://',
  http: 'Use the https:// address. HomeHub sends your token only over https, so an http address can\'t be used.',
  credentials: 'Remove the username and password from the address.',
  local: 'This is a local address: it only works inside your home network. For now HomeHub reaches Home Assistant over the internet, so it needs the address that works away from home, such as your Nabu Casa address. See "Why does it need https?" below.',
};

const LOCAL_SUFFIXES = ['.local', '.lan', '.home', '.internal', '.localdomain', '.home.arpa'];

const ipv4Parts = (host: string): number[] | null => {
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part))) return null;
  const numbers = parts.map(Number);
  return numbers.every((n) => n <= 255) ? numbers : null;
};

/** Private, loopback, link-local, CGNAT and unspecified IPv4 ranges. */
const isLocalIPv4 = ([a, b]: number[]) =>
  a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
  || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);

const isLocalIPv6 = (host: string) => {
  const text = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (!text.includes(':')) return false;
  if (text === '::1' || text === '::') return true;
  // An IPv4 address written as IPv6 (browsers turn the dotted form into two hex groups).
  const dotted = text.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const parts = ipv4Parts(dotted[1]);
    return parts ? isLocalIPv4(parts) : false;
  }
  const hex = text.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const high = parseInt(hex[1], 16);
    return isLocalIPv4([high >> 8, high & 255]);
  }
  return /^f[cd][0-9a-f]{0,2}:/.test(text) || /^fe[89ab][0-9a-f]?:/.test(text);
};

/** Whether a host name or address can only be reached inside a home network. */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const v4 = ipv4Parts(host);
  if (v4) return isLocalIPv4(v4);
  if (host.startsWith('[') || host.includes(':')) return isLocalIPv6(host);
  // A single word (homeassistant) is a name only the home network knows.
  if (!host.includes('.')) return true;
  return LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** The typed address checked as far as a browser can (it can't look up names). */
export function checkHomeAssistantAddress(raw: string): AddressCheck {
  const text = raw.trim();
  const fail = (problem: AddressProblem): AddressCheck => ({ ok: false, problem, message: ADDRESS_MESSAGES[problem] });
  if (!text) return fail('empty');
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  let url: URL;
  try {
    // "192.168.1.10:8123" typed without a scheme is still recognised as local.
    url = new URL(withScheme ? text : `https://${text}`);
  } catch {
    return fail('format');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return fail('protocol');
  if (!url.hostname) return fail('format');
  // Without a scheme a single word may still be "https" being typed: only an address or a
  // name that is local whatever follows counts as local there.
  const local = isLocalHost(url.hostname) && (withScheme || url.hostname.includes('.') || url.hostname.startsWith('[') || Boolean(url.port));
  if (local) return fail('local');
  if (!withScheme) return fail('format');
  if (url.username || url.password) return fail('credentials');
  if (url.protocol === 'http:') return fail('http');
  return { ok: true, origin: url.origin };
}
