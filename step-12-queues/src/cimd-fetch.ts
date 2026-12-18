import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// A Client ID Metadata Document is fetched from a URL the client chooses, so
// the fetch is an SSRF sink: a hostile client could point it at our own network.
// Before fetching we require HTTPS, no credentials in the URL, and a hostname
// that resolves only to public addresses. Redirects are never followed, because
// a public URL could redirect to a private one.

type Lookup = (hostname: string) => Promise<string[]>;

const IPV4_SPECIAL_USE = [
  "0.0.0.0/8", // "this network"
  "10.0.0.0/8", // private
  "100.64.0.0/10", // carrier-grade NAT
  "127.0.0.0/8", // loopback
  "169.254.0.0/16", // link-local, cloud metadata
  "172.16.0.0/12", // private
  "192.0.0.0/24", // IETF protocol assignments
  "192.0.2.0/24", // documentation
  "192.168.0.0/16", // private
  "198.18.0.0/15", // benchmarking
  "198.51.100.0/24", // documentation
  "203.0.113.0/24", // documentation
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved, includes broadcast
];

function parseIpv4(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function inIpv4Range(value: number, cidr: string): boolean {
  const [base, bits] = cidr.split("/");
  const baseValue = parseIpv4(base)!;
  const mask = bits === "0" ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0;
  return (value & mask) === (baseValue & mask);
}

function isPublicIpv4(address: string): boolean {
  const value = parseIpv4(address);
  if (value === null) return false;
  return !IPV4_SPECIAL_USE.some((cidr) => inIpv4Range(value, cidr));
}

// Expand an IPv6 address to its eight 16-bit groups, so embedded IPv4
// addresses can be judged in every form (dotted, hex, NAT64, 6to4).
function expandIpv6(address: string): number[] | null {
  const lower = address.split("%")[0].toLowerCase();
  const halves = lower.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part ? part.split(":") : []);
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 && missing < 0) return null;
  const groups = [
    ...head,
    ...Array<string>(halves.length === 2 ? missing : 0).fill("0"),
    ...tail,
  ];
  if (groups.length !== 8) return null;
  const values = groups.map((group) => parseInt(group, 16));
  return values.some(Number.isNaN) ? null : values;
}

function embeddedIpv4(groups: number[], at: number): string {
  return `${groups[at] >> 8}.${groups[at] & 0xff}.${groups[at + 1] >> 8}.${groups[at + 1] & 0xff}`;
}

function isPublicIpv6(address: string): boolean {
  const groups = expandIpv6(address);
  if (!groups) return false;
  const zeroPrefix = (length: number) =>
    groups.slice(0, length).every((group) => group === 0);

  if (groups.every((group) => group === 0)) return false; // ::
  if (zeroPrefix(7) && groups[7] === 1) return false; // ::1
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96): judge the IPv4.
  if (zeroPrefix(5) && groups[5] === 0xffff) {
    return isPublicIpv4(embeddedIpv4(groups, 6));
  }
  if (zeroPrefix(6)) return isPublicIpv4(embeddedIpv4(groups, 6));
  // NAT64 (64:ff9b::/96) and 6to4 (2002::/16) also carry an IPv4 address.
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    return isPublicIpv4(embeddedIpv4(groups, 6));
  }
  if (groups[0] === 0x2002) return isPublicIpv4(embeddedIpv4(groups, 1));
  // Documentation range, then the ordinary IPv6 special-use blocks.
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false;
  const first = groups[0];
  if ((first & 0xfe00) === 0xfc00) return false; // unique local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return false; // link local fe80::/10
  if ((first & 0xff00) === 0xff00) return false; // multicast ff00::/8
  return true;
}

function isIpLiteral(hostname: string): boolean {
  if (hostname.includes(":")) return true; // IPv6 (brackets already removed)
  return /^\d+\.\d+\.\d+\.\d+$/.test(hostname);
}

function isPublicIp(address: string): boolean {
  return address.includes(":")
    ? isPublicIpv6(address)
    : isPublicIpv4(address);
}

const NON_PUBLIC_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

async function assertPublicHost(hostname: string, lookup: Lookup): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || NON_PUBLIC_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error(`CIMD metadata host ${host} is not public`);
  }
  if (isIpLiteral(host)) {
    if (!isPublicIp(host)) throw new Error(`CIMD metadata host ${host} is not public`);
    return;
  }
  const addresses = await lookup(host);
  if (addresses.length === 0) throw new Error(`CIMD metadata host ${host} did not resolve`);
  for (const address of addresses) {
    if (!isPublicIp(address)) {
      throw new Error(`CIMD metadata host ${host} resolves to non-public ${address}`);
    }
  }
}

// Workers has no DNS API, so we resolve with DNS over HTTPS before fetching.
// fetch() then resolves the name again: we close the common SSRF cases, but a
// determined DNS-rebinding attacker could still win the second lookup. Keep
// this residual risk in mind before allowing arbitrary client_id hosts.
async function dohLookup(hostname: string): Promise<string[]> {
  const addresses: string[] = [];
  for (const type of ["A", "AAAA"]) {
    const url = new URL("https://cloudflare-dns.com/dns-query");
    url.searchParams.set("name", hostname);
    url.searchParams.set("type", type);
    const response = await fetch(url, { headers: { accept: "application/dns-json" } });
    if (!response.ok) continue;
    const body = (await response.json()) as {
      Answer?: Array<{ type: number; data: string }>;
    };
    for (const answer of body.Answer ?? []) {
      if ((type === "A" && answer.type === 1) || (type === "AAAA" && answer.type === 28)) {
        addresses.push(answer.data);
      }
    }
  }
  return addresses;
}

// The document is small JSON, and its URL is chosen by the client, so a
// hostile server must not be able to stream an unbounded body into memory.
const MAX_METADATA_BYTES = 256 * 1024;

function limitBody(response: Response, maxBytes: number): Response {
  // A 304 has no body, and every other response is capped as it streams in.
  if (!response.body || response.status === 304) return response;
  const reader = response.body.getReader();
  let total = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        controller.error(
          new Error(`CIMD metadata document is larger than ${maxBytes} bytes`),
        );
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function createClientMetadataFetcher(
  dependencies: {
    lookup?: Lookup;
    fetchImpl?: typeof fetch;
    maxBytes?: number;
  } = {},
): ClientMetadataResourceFetch {
  const lookup = dependencies.lookup ?? dohLookup;
  const doFetch = dependencies.fetchImpl ?? fetch;
  const maxBytes = dependencies.maxBytes ?? MAX_METADATA_BYTES;
  return async (input, init) => {
    const raw =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (url.protocol !== "https:") {
      throw new Error(`CIMD metadata must use https, not ${url.protocol}`);
    }
    if (url.username || url.password) {
      throw new Error("CIMD metadata URL must not carry credentials");
    }
    await assertPublicHost(url.hostname, lookup);
    // redirect: "manual" hands any 3xx back to the caller instead of following
    // it. The CIMD plugin treats it as a failed fetch, while a 304 Not Modified
    // still passes through so a cached document can be revalidated.
    const response = await doFetch(url, { ...init, redirect: "manual" });
    return limitBody(response, maxBytes);
  };
}

export const fetchClientMetadataResource = createClientMetadataFetcher();
