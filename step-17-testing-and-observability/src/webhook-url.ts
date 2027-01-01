import { lookup } from "node:dns/promises";

// A webhook URL is chosen by the caller and later fetched by the Worker, so
// it is an SSRF risk: the platform may resolve names on our network and an
// internal address could be reached unless we check the URL ourselves. We
// require HTTPS, reject local/private/reserved hosts and literal addresses,
// resolve hostnames and require every address to be globally routable, and
// webhook delivery uses redirect: "manual" so a 3xx can never forward the
// request to an internal URL either.
//
// Workers fetch() has no way to pin the checked address to the connection, so
// a hostname whose DNS answer changes between this check and the fetch (DNS
// rebinding) is a residual risk. Checking at subscribe and again at delivery
// narrows the window; it does not close it.

export class WebhookUrlError extends Error {}

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
];

function parseIpv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isBlockedIpv4(octets: number[]): boolean {
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0) return true; // "this" network 0.0.0.0/8
  if (a === 10) return true; // private 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // loopback 127.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay anycast
  if (a === 192 && b === 168) return true; // private 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast, reserved and broadcast
  return false;
}

function parseIpv6(raw: string): number[] | null {
  let host = raw.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const zone = host.indexOf("%");
  if (zone >= 0) host = host.slice(0, zone);
  if (!host.includes(":")) return null;

  // Convert an embedded dotted IPv4 tail (e.g. ::ffff:127.0.0.1) into two
  // hex groups so the rest of the parser only sees hextets.
  const lastColon = host.lastIndexOf(":");
  const tail = host.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const high = ((v4[0]! << 8) | v4[1]!).toString(16);
    const low = ((v4[2]! << 8) | v4[3]!).toString(16);
    host = `${host.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const doubleColon = host.indexOf("::");
  if (doubleColon !== host.lastIndexOf("::")) return null;
  const parseGroups = (value: string): number[] | null => {
    if (value === "") return [];
    const groups: number[] = [];
    for (const part of value.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      groups.push(parseInt(part, 16));
    }
    return groups;
  };

  let groups: number[];
  if (doubleColon >= 0) {
    const left = parseGroups(host.slice(0, doubleColon));
    const right = parseGroups(host.slice(doubleColon + 2));
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseGroups(host);
    if (!parsed || parsed.length !== 8) return null;
    groups = parsed;
  }
  return groups;
}

function isBlockedIpv6(groups: number[]): boolean {
  const [g0, g1] = groups as [number, number];
  // Only 2000::/3 is global unicast. Everything else (::, ::1, fc00::/7
  // unique local, fe80::/10 link-local, ff00::/8 multicast, etc.) is
  // loopback, private, link-local or otherwise non-routable.
  if ((g0 & 0xe000) !== 0x2000) return true;
  // Documentation range and the deprecated 6to4 and Teredo prefixes can
  // embed private IPv4 addresses; keep them out.
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  if (g0 === 0x2002) return true;
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  return false;
}

/** True when an IPv4 or IPv6 literal is not globally routable. */
export function isPrivateOrLocalAddress(address: string): boolean {
  const trimmed = address.trim();
  const v4 = parseIpv4(trimmed);
  if (v4) return isBlockedIpv4(v4);
  const v6 = parseIpv6(trimmed);
  if (v6) return isBlockedIpv6(v6);
  return false;
}

function isIpLiteral(host: string): boolean {
  return parseIpv4(host) !== null || host.includes(":");
}

function checkHostnameSyntax(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host) throw new WebhookUrlError("Webhook URL must include a host.");
  if (host.includes("%") || /\s/.test(host)) {
    throw new WebhookUrlError("Webhook URL host is malformed.");
  }
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const v4 = parseIpv4(bare);
  if (v4) {
    if (isBlockedIpv4(v4)) {
      throw new WebhookUrlError(
        "Webhook URL host must be a public address, not a private or local one.",
      );
    }
    return bare;
  }
  if (bare.includes(":")) {
    const v6 = parseIpv6(bare);
    if (!v6) throw new WebhookUrlError("Webhook URL host is not a valid address.");
    if (isBlockedIpv6(v6)) {
      throw new WebhookUrlError(
        "Webhook URL host must be a public address, not a private or local one.",
      );
    }
    return bare;
  }
  if (
    bare === "localhost" ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => bare.endsWith(suffix))
  ) {
    throw new WebhookUrlError(
      "Webhook URL host must be a public hostname, not localhost or a local name.",
    );
  }
  // A single-label name is an internal hostname in practice, not a public
  // FQDN. Public webhook endpoints have at least one dot (example.com).
  if (!bare.includes(".")) {
    throw new WebhookUrlError(
      "Webhook URL host must be a public hostname with a domain name.",
    );
  }
  return bare;
}

/** Synchronous checks: HTTPS only and a host that is not private or local. */
export function validateWebhookUrlSyntax(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookUrlError("Webhook URL is not a valid URL.");
  }
  if (url.protocol !== "https:") {
    throw new WebhookUrlError("Webhook URL must use https.");
  }
  if (url.username || url.password) {
    throw new WebhookUrlError("Webhook URL must not include credentials.");
  }
  checkHostnameSyntax(url.hostname);
  return url;
}

export type WebhookUrlOptions = {
  /** Tests can inject resolution; production resolves through DNS. */
  resolveHost?: (hostname: string) => Promise<string[]>;
};

async function resolveWithDns(hostname: string): Promise<string[]> {
  // lookup returns the addresses this runtime would actually connect to.
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => entry.address);
}

/**
 * Validate a webhook callback URL before storing it and again before each
 * delivery. Rejects non-HTTPS URLs, private/local literal addresses and local
 * hostnames, then resolves the hostname and requires every address to be
 * globally routable. We re-check at delivery because DNS may have changed; the
 * fetch still resolves the name again, so a rebinding answer between this
 * check and the connection remains a residual risk (Workers fetch has no DNS
 * pinning).
 */
export async function validateWebhookUrl(
  raw: string,
  options: WebhookUrlOptions = {},
): Promise<URL> {
  const url = validateWebhookUrlSyntax(raw);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIpLiteral(bare)) return url;

  let addresses: string[];
  try {
    addresses = await (options.resolveHost ?? resolveWithDns)(bare);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new WebhookUrlError(
      `Webhook URL host could not be resolved: ${detail}`,
    );
  }
  if (addresses.length === 0) {
    throw new WebhookUrlError("Webhook URL host did not resolve to any address.");
  }
  for (const address of addresses) {
    if (isPrivateOrLocalAddress(address)) {
      throw new WebhookUrlError(
        "Webhook URL host resolves to a private or local address.",
      );
    }
  }
  return url;
}
