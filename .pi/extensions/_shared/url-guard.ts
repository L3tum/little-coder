// Shared SSRF address guard — the single source of truth for "may an
// agent-controlled fetcher be pointed at this address?"
//
// Why a LEAF here instead of importing from an extension: the architecture
// review forbids extension→extension imports of each other's `index.ts`
// (those edges produce duplicate module identities under the jiti loader),
// and this guard originally lived inside browser/index.ts where extra-tools'
// webfetch/websearch could not reach it without such an edge. Both sides now
// import THIS leaf; browser/index.ts re-exports the names its own tests
// import so its public surface is unchanged.
//
// Threat model (Security M3, carried over verbatim from the browser): a
// prompt-injected model must not be able to steer an agent-controlled URL
// fetcher at local services — this repo's password-less loopback web-UI
// control plane, cloud metadata (169.254.169.254), or RFC1918/CGNAT admin
// panels. Injection can come from repo files or from previously fetched page
// content, and a fetch tool that exfiltrates can chain a READ of a local
// endpoint into an outbound POST, so the guard must hold per request hop,
// not per user-supplied URL.

import { lookup } from "node:dns/promises";

/**
 * SSRF guard (Security M3): true when `host` is a local/private address the
 * agent browser must never be pointed at — loopback (127.0.0.0/8, ::1),
 * "this host"/unspecified (0.0.0.0/8, ::), `localhost` and `*.localhost`,
 * link-local (169.254.0.0/16, fe80::/16), RFC1918
 * (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16), or IPv6 unique-local
 * addresses (ULA, fc00::/7), including IPv4-mapped IPv6 forms
 * (`::ffff:127.0.0.1`) and the deprecated
 * IPv4-compatible `::/96` form (`::127.0.0.1`). Called with
 * `new URL(url).hostname` from the BrowserNavigate path, and with every IP
 * a public hostname RESOLVES to (see `resolvedRestrictedIp` below).
 *
 * A prompt-injected model must not be able to steer the browser at the
 * password-less loopback dashboard (or any other local service).
 *
 * NOTE: the literal-IP check is only the first line — a public hostname can
 * RESOLVE to a local address (the published `127.0.0.1.nip.io` /
 * `*.sslip.io` services). `resolvedRestrictedIp` runs the OS resolver and
 * re-applies THIS guard to every answer (failing closed); the residual
 * DNS-rebinding TOCTOU (a name resolving differently between that check
 * and Chromium's own lookup) needs socket-level pinning, which Playwright
 * does not expose, so it is accepted and documented there.
 */
export function isRestrictedLocalAddress(host: string): boolean {
  const h = (host ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, ""); // URL.hostname keeps IPv6 literals bracketed
  if (!h) return false;

  // Loopback hostnames: `localhost` and any `*.localhost` suffix.
  if (h === "localhost" || h.endsWith(".localhost")) return true;

  // IPv4 literal.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const parts = h.split(".").map(Number);
    if (parts.some((p) => p > 255)) return false; // not a real IPv4 address
    const [a, b] = parts;
    return (
      a === 0 || // 0.0.0.0/8 ("this host" — routes to the local machine)
      a === 127 || // 127.0.0.0/8 (loopback)
      (a === 169 && b === 254) || // 169.254.0.0/16 (link-local)
      a === 10 || // 10.0.0.0/8 (RFC1918)
      (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 (RFC1918)
      (a === 192 && b === 168) // 192.168.0.0/16 (RFC1918)
    );
  }

  // IPv6 literal.
  if (h.includes(":")) {
    const groups = expandIpv6Groups(h);
    if (groups) {
      // IPv4-mapped (`::ffff:a.b.c.d`): `new URL` normalizes these to hex
      // (e.g. `::ffff:127.0.0.1` → `::ffff:7f00:1`), so recover the embedded
      // IPv4 from the last 32 bits and run the IPv4 checks above.
      if (
        groups[0] === 0 &&
        groups[1] === 0 &&
        groups[2] === 0 &&
        groups[3] === 0 &&
        groups[4] === 0 &&
        groups[5] === 0xffff
      ) {
        return isRestrictedLocalAddress(
          `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`,
        );
      }
      // Unique local addresses (RFC 4193): fc00::/7 covers fc00:: through
      // fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff. The /7 mask is 0xfe00;
      // checking only fc00::/8 would leave fd00::/8 open.
      if ((groups[0] & 0xfe00) === 0xfc00) return true;
      // ::1 (loopback), :: (unspecified — "this host"), fe80::/16 (link-local).
      const prefixZero = groups.slice(0, 7).every((g) => g === 0);
      if (prefixZero && groups[7] === 1) return true;
      if (groups.every((g) => g === 0)) return true;
      if ((groups[0] & 0xffc0) === 0xfe80) return true;
      // Deprecated IPv4-compatible form `::a.b.c.d` / `::x:y` (::/96):
      // the last two groups carry an embedded IPv4 — same recovery as the
      // ::ffff:/96 mapped case above (unroutable on modern stacks, but the
      // check is one line and closes the form entirely).
      if (groups.slice(0, 6).every((g) => g === 0)) {
        return isRestrictedLocalAddress(
          `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`,
        );
      }
    }
  }

  // Public hostname (or an unparseable literal): allowed at the literal-IP
  // layer — the DNS layer (resolvedRestrictedIp) still checks where it
  // resolves to.
  return false;
}

/**
 * The guard for the AGENT-INITIATED OUTBOUND FETCH tools (webfetch /
 * websearch) — the shared local-address list PLUS CGNAT 100.64.0.0/10.
 *
 * ULA (fc00::/7) is part of the shared local/private policy above, so both
 * the browser and the fetch tools reject it. CGNAT is deliberately NOT added
 * to isRestrictedLocalAddress itself:
 * browser/index.test.ts documents 100.64.0.0/10 as a deliberate allowance
 * of the research browser's policy, and the browser's behavior must not
 * drift. The fetch tools run a strictly-wider policy because 100.64.0.0/10
 * (RFC 6598) is not public-internet routable by definition — it is where
 * carrier/cluster-internal admin panels live — and a "public" URL whose
 * host parses into that range has no legitimate reason to be fetched by a
 * coding agent. Layering on top of the shared function keeps ONE copy of
 * the base classes instead of forking the list.
 */
export function isRestrictedFetchAddress(host: string): boolean {
  if (isRestrictedLocalAddress(host)) return true;
  const h = (host ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  // CGNAT 100.64.0.0/10 = 100.64.0.0 – 100.127.255.255, checked against the
  // dotted-quad VIEW of the host — including the IPv4 embedded in
  // IPv4-mapped/compat IPv6 forms (`::ffff:100.64.0.1` arrives as
  // `::ffff:6440:1` from `new URL`), which a quad-shaped string check alone
  // would miss while the stack still dials the CGNAT destination.
  const v4 = embeddedIpv4(h);
  if (!v4) return false;
  const [a, b] = v4.split(".").map(Number);
  return a === 100 && b >= 64 && b <= 127;
}

/** The dotted-quad VIEW of a host: itself when already a valid quad, or
 *  the IPv4 embedded in an IPv4-mapped (`::ffff:a.b.c.d`) / IPv4-compat
 *  (`::a.b.c.d`) IPv6 literal; null otherwise. The base guard recurses
 *  through these same forms for its own classes; the fetch policy needs the
 *  same recovery, so this sits next to that policy instead of forking the
 *  expansion logic. */
function embeddedIpv4(h: string): string | null {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    return h.split(".").every((p) => Number(p) <= 255) ? h : null;
  }
  if (h.includes(":")) {
    const groups = expandIpv6Groups(h);
    if (
      groups &&
      groups.slice(0, 5).every((g) => g === 0) &&
      (groups[5] === 0x0000 || groups[5] === 0xffff)
    ) {
      return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    }
  }
  return null;
}

/** Hostname of a raw URL string, "" when it cannot be parsed. */
export function urlHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return "";
  }
}

/**
 * True when `host` (a `new URL().hostname`, so already WHATWG-normalized)
 * is an IPv4 or IPv6 LITERAL. The fetch tools skip the DNS layer for these:
 * there is nothing to resolve (the OS resolver would just echo the
 * literal back), and the literal has already been through the class checks
 * by the time this is consulted.
 */
export function hostIsIpLiteral(host: string): boolean {
  const h = (host ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    return h.split(".").every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
  }
  return h.includes(":") && expandIpv6Groups(h) !== null;
}

// DNS layer of the SSRF guard (best effort): resolves a PUBLIC hostname —
// literals and localhost-style names are already rejected by
// isRestrictedLocalAddress — and returns the first restricted IP among the
// answers, so names that RESOLVE to loopback/link-local/RFC1918 (the
// published 127.0.0.1.nip.io / *.sslip.io services and kin) are blocked
// like literals. A resolver error fails CLOSED: the connecting stack could
// not reach an unresolvable name either, and a resolver outage must not
// become a guard bypass. Residual (accepted, documented, NOT closed):
// DNS REBINDING / TOCTOU — this check and the actual connection are
// separate steps, so the name could resolve public here and local in the
// stack's later lookup. The true close is a pinned-IP connector (resolve
// once, then connect to that validated address with the Host/TLS SNI
// carried separately); that is flagged as follow-up, not pretended away.
const defaultDnsLookupAll = async (hostname: string): Promise<string[]> => {
  const addrs = await lookup(hostname, { all: true });
  return addrs.map((a) => a.address);
};
let dnsLookupAll: (hostname: string) => Promise<string[]> = defaultDnsLookupAll;

/** Test hook: replace (or restore with null) the DNS resolver seam. */
export function __setDnsLookupForTests(
  fn: ((hostname: string) => Promise<string[]>) | null,
): void {
  dnsLookupAll = fn ?? defaultDnsLookupAll;
}

/**
 * First restricted IP among `hostname`'s resolved addresses ("" when the
 * name resolves only to addresses `restricted` accepts). Throws (the
 * resolver's error) when the name cannot be resolved — callers fail closed
 * on that. `restricted` defaults to the browser policy; the fetch tools
 * pass isRestrictedFetchAddress.
 */
export async function resolvedRestrictedIp(
  hostname: string,
  restricted: (host: string) => boolean = isRestrictedLocalAddress,
): Promise<string> {
  for (const ip of await dnsLookupAll(hostname)) {
    if (restricted(ip)) return ip;
  }
  return "";
}

/** Redirect hops a single guarded fetch chain will follow before erroring.
 *  Small on purpose: legitimate pages rarely chain more than 1–2, and every
 *  extra hop is a fresh chance to point at a new destination. */
export const MAX_REDIRECT_HOPS = 5;

/** Expand an IPv6 literal (compressed `::` forms, optional zone id, and
 *  tail-mixed IPv4 like `::ffff:127.0.0.1`) into 8 16-bit groups, or null
 *  when it is not a well-formed IPv6 literal. */
function expandIpv6Groups(h: string): number[] | null {
  const zone = h.indexOf("%"); // zone ids are irrelevant for reachability
  if (zone !== -1) h = h.slice(0, zone);

  // Tail-mixed IPv4 (e.g. `::ffff:127.0.0.1`): the dotted quad must be the
  // LAST segment; convert it to the two 16-bit groups it represents. A
  // trailing colon on the hex part is the compression marker (the v4's
  // separator colon was the second member of a `::` pair).
  const firstDot = h.indexOf(".");
  let v4Tail: [number, number] | null = null;
  let hexPart = h;
  if (firstDot !== -1) {
    const lastColon = h.lastIndexOf(":");
    if (lastColon === -1 || firstDot < lastColon) return null;
    const octets = h.slice(lastColon + 1).split(".");
    if (
      octets.length !== 4 ||
      octets.some((o) => !/^\d{1,3}$/.test(o) || Number(o) > 255)
    )
      return null;
    const n = octets.map(Number);
    v4Tail = [(n[0] << 8) | n[1], (n[2] << 8) | n[3]];
    hexPart = h.slice(0, lastColon);
    if (hexPart.endsWith(":")) hexPart = hexPart.slice(0, -1) + "::";
  }
  if (!/^[0-9a-f:]*$/.test(hexPart)) return null;

  const parse = (s: string): number[] | null => {
    if (s === "") return [];
    const parts = s.split(":");
    if (parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;
    return parts.map((p) => parseInt(p, 16));
  };

  if (v4Tail) {
    // The v4 tail occupies the final two groups; the hex prefix must fill
    // the other six.
    const halves = hexPart.split("::");
    if (halves.length > 2) return null;
    if (halves.length === 1) {
      const groups = parse(hexPart);
      return groups && groups.length === 6 ? [...groups, ...v4Tail] : null;
    }
    const left = parse(halves[0]);
    const right = parse(halves[1]);
    if (!left || !right || left.length + right.length > 6) return null;
    return [
      ...left,
      ...Array<number>(6 - left.length - right.length).fill(0),
      ...right,
      ...v4Tail,
    ];
  }

  const halves = hexPart.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = parse(hexPart);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parse(halves[0]);
  const right = parse(halves[1]);
  if (!left || !right || left.length + right.length > 7) return null;
  return [
    ...left,
    ...Array<number>(8 - left.length - right.length).fill(0),
    ...right,
  ];
}
