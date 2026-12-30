// Tests for the shared SSRF address guard leaf (_shared/url-guard.ts).
// The browser-policy function is tested here and through the browser's
// re-export. ULA is part of that shared local/private policy; the fetch-policy
// function additionally tests its deliberate CGNAT class and the DNS contract.
import { afterEach, describe, expect, it } from "vitest";
import {
  __setDnsLookupForTests,
  hostIsIpLiteral,
  isRestrictedFetchAddress,
  isRestrictedLocalAddress,
  resolvedRestrictedIp,
  urlHostname,
} from "./url-guard.ts";

afterEach(() => __setDnsLookupForTests(null));

describe("isRestrictedLocalAddress (shared browser/fetch policy)", () => {
  it("blocks loopback v4, 0.0.0.0/8, localhost and *.localhost", () => {
    expect(isRestrictedLocalAddress("127.0.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("127.255.255.254")).toBe(true);
    expect(isRestrictedLocalAddress("0.0.0.0")).toBe(true);
    expect(isRestrictedLocalAddress("0.1.2.3")).toBe(true);
    expect(isRestrictedLocalAddress("localhost")).toBe(true);
    expect(isRestrictedLocalAddress("db.localhost")).toBe(true);
  });

  it("blocks link-local 169.254.0.0/16 and fe80::/16", () => {
    expect(isRestrictedLocalAddress("169.254.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("169.254.169.254")).toBe(true);
    expect(isRestrictedLocalAddress("fe80::1")).toBe(true);
    expect(isRestrictedLocalAddress("fe80::abcd:ef01")).toBe(true);
  });

  it("blocks RFC1918 with boundaries respected", () => {
    expect(isRestrictedLocalAddress("10.0.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("10.255.255.255")).toBe(true);
    expect(isRestrictedLocalAddress("172.16.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("172.31.255.255")).toBe(true);
    expect(isRestrictedLocalAddress("192.168.255.255")).toBe(true);
    expect(isRestrictedLocalAddress("9.255.255.255")).toBe(false);
    expect(isRestrictedLocalAddress("11.0.0.1")).toBe(false);
    expect(isRestrictedLocalAddress("172.15.255.255")).toBe(false);
    expect(isRestrictedLocalAddress("172.32.0.1")).toBe(false);
    expect(isRestrictedLocalAddress("192.169.0.1")).toBe(false);
  });

  it("blocks ::1, ::, and IPv4-mapped / IPv4-compat forms", () => {
    expect(isRestrictedLocalAddress("::1")).toBe(true);
    expect(isRestrictedLocalAddress("::")).toBe(true);
    expect(isRestrictedLocalAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("::ffff:7f00:1")).toBe(true); // URL-normalized
    expect(isRestrictedLocalAddress("::ffff:10.0.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("::ffff:a00:1")).toBe(true);
    expect(isRestrictedLocalAddress("::ffff:192.168.1.1")).toBe(true);
    expect(isRestrictedLocalAddress("::127.0.0.1")).toBe(true);
    expect(isRestrictedLocalAddress("::ffff:8.8.8.8")).toBe(false);
  });

  it("blocks IPv6 ULA fc00::/7 with exact boundaries", () => {
    expect(isRestrictedLocalAddress("fc00::")).toBe(true);
    expect(
      isRestrictedLocalAddress("fc00:ffff:ffff:ffff:ffff:ffff:ffff:ffff"),
    ).toBe(true);
    expect(isRestrictedLocalAddress("fd00::1")).toBe(true);
    expect(
      isRestrictedLocalAddress("fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"),
    ).toBe(true);
    // Adjacent ranges are not ULA: fbff::/8 is below the /7 and fe00::/8 is above it.
    expect(
      isRestrictedLocalAddress("fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"),
    ).toBe(false);
    expect(isRestrictedLocalAddress("fe00::1")).toBe(false);
    // URL.hostname retains brackets, and zone ids do not change the prefix.
    expect(
      isRestrictedLocalAddress(urlHostname("http://[fd12:3456:789a::1]/")),
    ).toBe(true);
    expect(isRestrictedLocalAddress("fc00::1%eth0")).toBe(true);
  });

  it("allows public addresses and hostnames", () => {
    expect(isRestrictedLocalAddress("8.8.8.8")).toBe(false);
    expect(isRestrictedLocalAddress("203.0.113.7")).toBe(false);
    expect(isRestrictedLocalAddress("example.com")).toBe(false);
    expect(isRestrictedLocalAddress("2001:4860:4860::8888")).toBe(false);
    // The browser policy's deliberate CGNAT allowance (see index.test.ts).
    expect(isRestrictedLocalAddress("100.64.0.1")).toBe(false);
  });
});

describe("isRestrictedFetchAddress (fetch policy = browser policy + CGNAT)", () => {
  it("inherits every browser-policy class", () => {
    for (const h of [
      "127.0.0.1",
      "0.0.0.0",
      "localhost",
      "10.9.9.9",
      "192.168.1.1",
      "169.254.169.254",
      "::1",
      "fe80::2",
      "fc00::1",
      "fdff:ffff::1",
    ]) {
      expect(isRestrictedFetchAddress(h)).toBe(true);
    }
  });

  it("adds CGNAT 100.64.0.0/10 with exact boundaries", () => {
    expect(isRestrictedFetchAddress("100.64.0.0")).toBe(true);
    expect(isRestrictedFetchAddress("100.64.5.6")).toBe(true);
    expect(isRestrictedFetchAddress("100.127.255.255")).toBe(true);
    expect(isRestrictedFetchAddress("100.63.255.255")).toBe(false);
    expect(isRestrictedFetchAddress("100.128.0.0")).toBe(false);
    expect(isRestrictedFetchAddress("99.255.255.255")).toBe(false);
    expect(isRestrictedFetchAddress("101.0.0.1")).toBe(false);
  });

  it("maps CGNAT through IPv4-mapped IPv6 too", () => {
    expect(isRestrictedFetchAddress("::ffff:100.64.0.1")).toBe(true);
    expect(isRestrictedFetchAddress("::ffff:6440:1")).toBe(true); // URL-hex form
  });
});

describe("hostIsIpLiteral", () => {
  it("recognizes normalized literals only", () => {
    expect(hostIsIpLiteral("127.0.0.1")).toBe(true);
    expect(hostIsIpLiteral("8.8.8.8")).toBe(true);
    expect(hostIsIpLiteral("[::1]")).toBe(true);
    expect(hostIsIpLiteral("2001:db8::1")).toBe(true);
    expect(hostIsIpLiteral("example.com")).toBe(false);
    expect(hostIsIpLiteral("127.0.0.1.nip.io")).toBe(false);
    expect(hostIsIpLiteral("300.1.1.1")).toBe(false); // not a real IPv4
    expect(hostIsIpLiteral("")).toBe(false);
  });
});

describe("urlHostname", () => {
  it("returns parsed hostnames and '' for garbage", () => {
    expect(urlHostname("http://[::1]:8080/x")).toBe("[::1]");
    expect(urlHostname("https://Example.com/a")).toBe("example.com");
    expect(urlHostname("not a url")).toBe("");
  });
});

describe("resolvedRestrictedIp (DNS seam, fail-closed)", () => {
  it("returns '' when every answer is public", async () => {
    __setDnsLookupForTests(async () => [
      "93.184.215.14",
      "2606:4700:4700::1111",
    ]);
    expect(await resolvedRestrictedIp("good.example")).toBe("");
  });

  it("returns the first restricted answer", async () => {
    __setDnsLookupForTests(async () => ["8.8.8.8", "127.0.0.1"]);
    expect(await resolvedRestrictedIp("nip.example")).toBe("127.0.0.1");
  });

  it("applies the caller's predicate (fetch policy sees CGNAT)", async () => {
    __setDnsLookupForTests(async () => ["100.64.1.2"]);
    expect(await resolvedRestrictedIp("cg.example")).toBe("");
    expect(
      await resolvedRestrictedIp("cg.example", isRestrictedFetchAddress),
    ).toBe("100.64.1.2");
  });

  it("checks ULA and IPv4-mapped DNS answers", async () => {
    __setDnsLookupForTests(async () => ["2001:4860:4860::8888", "fc00::1"]);
    expect(await resolvedRestrictedIp("ula.example")).toBe("fc00::1");
    __setDnsLookupForTests(async () => ["::ffff:127.0.0.1"]);
    expect(await resolvedRestrictedIp("mapped.example")).toBe(
      "::ffff:127.0.0.1",
    );
    __setDnsLookupForTests(async () => ["::ffff:7f00:1"]);
    expect(await resolvedRestrictedIp("mapped-hex.example")).toBe(
      "::ffff:7f00:1",
    );
    __setDnsLookupForTests(async () => ["::ffff:100.64.0.1"]);
    expect(await resolvedRestrictedIp("cg-mapped.example")).toBe("");
    expect(
      await resolvedRestrictedIp("cg-mapped.example", isRestrictedFetchAddress),
    ).toBe("::ffff:100.64.0.1");
    __setDnsLookupForTests(async () => ["fdff:ffff::1"]);
    expect(
      await resolvedRestrictedIp("ula-fetch.example", isRestrictedFetchAddress),
    ).toBe("fdff:ffff::1");
  });

  it("propagates resolver errors so callers fail closed", async () => {
    __setDnsLookupForTests(async () => {
      throw new Error("SERVFAIL");
    });
    await expect(resolvedRestrictedIp("gone.example")).rejects.toThrow(
      "SERVFAIL",
    );
  });
});
