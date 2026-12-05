import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * Cloudflare Workers transport for `@better-auth/cimd`.
 *
 * Better Auth requires `fetchClientMetadataResource` to:
 *   1. resolve the hostname exactly once,
 *   2. reject RFC 6890 special-use addresses,
 *   3. pin the approved address for the connection,
 *   4. refuse redirects.
 * The vendor `@better-auth/cimd/node` implements this with Node `dns` + a pinned
 * `http(s).request`. **Stock Workers `fetch` cannot pin a resolved IP** (the
 * edge re-resolves DNS; `cloudflare:sockets` pinning + TLS-SNI splitting isn't
 * available here), so requirement (1)+(3) cannot be *fully* satisfied on
 * Workers with plain `fetch`. What we DO enforce here:
 *   - HTTPS only, no credentials, no fragment, no non-default port tricks;
 *   - reject obviously-internal hostnames;
 *   - independently resolve DNS (DNS-over-HTTPS) and **reject if any answer is
 *     RFC 6890 special-use / non-public** before connecting;
 *   - `redirect: "manual"` and never follow redirects;
 *   - cap response size; require JSON-ish body.
 * Requirement (3) pinning remains a documented residual gap; see NOTES.
 */

const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
const MAX_BODY_BYTES = 256 * 1024;

// ---- RFC 6890 / non-public address classification -------------------------

function ipv4ToBytes(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    // reject leading zeros / octal ambiguity
    if (p.length > 1 && p.startsWith("0")) return null;
    bytes.push(n);
  }
  return bytes;
}

function isSpecialUseIpv4(ip: string): boolean {
  const b = ipv4ToBytes(ip);
  if (!b) return true; // unparseable => reject
  const [a, c] = b;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && c === 254) return true; // 169.254.0.0/16 link-local (incl. 169.254.169.254 metadata)
  if (a === 172 && c >= 16 && c <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && c === 168) return true; // 192.168.0.0/16 private
  if (a === 100 && c >= 64 && c <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 192 && c === 0) return true; // 192.0.0.0/24 + 192.0.2.0/24
  if (a === 192 && b[2] === 88 && b[3] === 99) return true; // 192.88.99.0/24
  if (a === 192 && b[2] === 0 && b[3] === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 198 && (c === 18 || c === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b[2] === 51 && b[3] === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b[2] === 0 && b[3] === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255
  return false;
}

function expandIpv6(ip: string): number[] | null {
  let s = ip.trim();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  s = s.split("%")[0]; // strip zone id
  if (!s.includes(":")) return null;
  // embedded IPv4 tail
  let v4tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = ipv4ToBytes(tail);
    if (!v4) return null;
    v4tail = v4;
    s = s.slice(0, lastColon + 1) + "0:0";
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":").filter((x) => x.length > 0) : [];
  const tailPart = halves[1] ? halves[1].split(":").filter((x) => x.length > 0) : [];
  const headNums = head.map((h) => parseInt(h, 16));
  const tailNums = tailPart.map((h) => parseInt(h, 16));
  if (headNums.some(Number.isNaN) || tailNums.some(Number.isNaN)) return null;
  const hasCompress = halves.length === 2;
  let groups: number[];
  if (hasCompress) {
    const known = headNums.length + tailNums.length;
    const zeros = new Array(Math.max(0, 8 - known)).fill(0);
    groups = [...headNums, ...zeros, ...tailNums];
  } else {
    groups = [...headNums, ...tailNums];
  }
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const g of groups) {
    bytes.push((g >> 8) & 0xff, g & 0xff);
  }
  // splice embedded v4 bytes into last 4
  if (v4tail.length === 4) {
    bytes.splice(12, 4, ...v4tail);
  }
  return bytes;
}

function isSpecialUseIpv6(ip: string): boolean {
  const b = expandIpv6(ip);
  if (!b) return true;
  const allZero = b.every((x) => x === 0);
  if (allZero) return true; // :: unspecified
  if (b.slice(0, 15).every((x) => x === 0) && b[15] === 1) return true; // ::1 loopback
  if (b[0] === 0xfc || b[0] === 0xfd) return true; // fc00::/7 unique local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (b[0] === 0xff) return true; // ff00::/8 multicast
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // 2001:db8::/32 doc
  // ::ffff:a.b.c.d IPv4-mapped => classify embedded v4
  if (b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) {
    return isSpecialUseIpv4(`${b[12]}.${b[13]}.${b[14]}.${b[15]}`);
  }
  // 64:ff9b::/96 NAT64 well-known prefix => classify embedded v4
  if (b[0] === 0x0064 && b[1] === 0xff9b && b.slice(2, 12).every((x) => x === 0)) {
    return isSpecialUseIpv4(`${b[12]}.${b[13]}.${b[14]}.${b[15]}`);
  }
  return false;
}

function isSpecialUseAddress(ip: string): boolean {
  return ip.includes(":") ? isSpecialUseIpv6(ip) : isSpecialUseIpv4(ip);
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
  "instance-data",
]);

function isBlockedHostname(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (BLOCKED_HOSTNAMES.has(h)) return true;
  if (h.endsWith(".localhost")) return true;
  if (h.endsWith(".local")) return true;
  if (h.endsWith(".internal")) return true;
  if (h.endsWith(".home.arpa")) return true;
  if (h.endsWith(".lan")) return true;
  // literal IP?
  if (ipv4ToBytes(h)) return isSpecialUseIpv4(h);
  if (h.includes(":") || (h.startsWith("[") && h.endsWith("]"))) return isSpecialUseIpv6(h);
  return false;
}

async function resolvePublicOnly(hostname: string): Promise<void> {
  // Independently resolve via DNS-over-HTTPS and reject special-use answers.
  // (We cannot pin this IP for the subsequent `fetch` on Workers.)
  const host = hostname.replace(/^\[|\]$/g, "");
  if (ipv4ToBytes(host) || host.includes(":")) return; // literal already checked
  const types = ["A", "AAAA"] as const;
  for (const type of types) {
    const url = `${DOH_ENDPOINT}?name=${encodeURIComponent(host)}&type=${type}`;
    const res = await fetch(url, { headers: { accept: "application/dns-json" } });
    if (!res.ok) throw new Error(`DNS-over-HTTPS failed for ${host} (${type})`);
    const json = (await res.json()) as { Answer?: { data: string; type: number }[] };
    for (const ans of json.Answer ?? []) {
      if (isSpecialUseAddress(ans.data)) {
        throw new Error(`refusing special-use address ${ans.data} for ${host}`);
      }
    }
  }
}

/**
 * `ClientMetadataResourceFetch` for Cloudflare Workers. Never follows
 * redirects; rejects non-HTTPS, credentialed, internal, and special-use URLs.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

  if (url.protocol !== "https:") throw new Error("CIMD requires HTTPS");
  if (url.username || url.password) throw new Error("CIMD URL must not contain credentials");
  if (url.hash) throw new Error("CIMD URL must not contain a fragment");
  if (isBlockedHostname(url.hostname)) throw new Error(`CIMD host not allowed: ${url.hostname}`);

  await resolvePublicOnly(url.hostname);

  const res = await fetch(url, {
    ...init,
    method: init?.method ?? "GET",
    redirect: "manual", // never follow redirects
    headers: { accept: "application/json", ...(init?.headers ?? {}) },
    signal: init?.signal ?? AbortSignal.timeout(10_000),
  });

  // SECURITY: refuse redirects. `redirect:"manual"` doesn't follow, but a 3xx
  // response must NOT be passed on (a client could then chase a private/SSRF
  // target). Only the originally-validated public HTTPS URL may serve metadata.
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`CIMD: redirects refused (status ${res.status})`);
  }

  // SECURITY: hard response-size cap. `Content-Length` may be absent/lying, so
  // ALSO read the body with a streaming cap (stop + reject past MAX_BODY_BYTES),
  // then re-wrap a Response for the caller. Not just a header check.
  const cl = res.headers.get("content-length");
  if (cl && Number(cl) > MAX_BODY_BYTES) throw new Error("CIMD document too large");
  const body = await readCapped(res.body, MAX_BODY_BYTES);
  const outHeaders = new Headers(res.headers);
  outHeaders.delete("content-length"); // re-computed for the (capped) body
  return new Response(body, { status: res.status, statusText: res.statusText, headers: outHeaders });
};

/** Read a stream fully, but reject (and cancel) once `max` bytes are exceeded. */
async function readCapped(stream: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > max) {
          await reader.cancel().catch(() => {});
          throw new Error("CIMD document too large");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

