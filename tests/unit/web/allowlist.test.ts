import {
  assertAllowedUrl,
  isAllowedHost,
  isBlockedAddress,
  isBlockedHostname,
  isWebError,
  normalizeAllowlist,
  type WebError,
} from "../../../src/web";

function webCodeOf(run: () => unknown): string {
  try {
    run();
  } catch (error: unknown) {
    if (isWebError(error)) return (error as WebError).webCode;
    throw error;
  }
  throw new Error("expected the call to throw a WebError");
}

describe("web URL allowlist policy (assertAllowedUrl)", () => {
  it("returns a URL for an allowlisted public host", () => {
    const url = assertAllowedUrl("https://api.example.com/v1/items", [
      "api.example.com",
    ]);
    expect(url).toBeInstanceOf(URL);
    expect(url.hostname).toBe("api.example.com");
  });

  it("rejects a host that is not in the configured allowlist", () => {
    expect(
      webCodeOf(() =>
        assertAllowedUrl("https://evil.example.org/steal", ["example.com"])
      )
    ).toBe("WEB_BLOCKED_URL");
  });

  it("rejects a non-http(s) scheme", () => {
    expect(
      webCodeOf(() => assertAllowedUrl("ftp://example.com/file", ["example.com"]))
    ).toBe("WEB_INVALID_URL");
    expect(
      webCodeOf(() => assertAllowedUrl("file:///etc/passwd", []))
    ).toBe("WEB_INVALID_URL");
  });

  it("rejects a URL that embeds credentials", () => {
    expect(
      webCodeOf(() =>
        assertAllowedUrl("https://user:secret@example.com/path", [
          "example.com",
        ])
      )
    ).toBe("WEB_BLOCKED_URL");
  });

  it("rejects a loopback/private host that is only matched by a wildcard, not explicit", () => {
    // `*.localhost` passes the allowlist matcher, but the private/link-local
    // guard requires an exact (non-wildcard) allowlist entry.
    expect(
      webCodeOf(() => assertAllowedUrl("http://localhost/", ["*.localhost"]))
    ).toBe("WEB_BLOCKED_URL");
    expect(isAllowedHost("localhost", ["*.localhost"])).toBe(true);
  });

  it("rejects loopback, private, and link-local hosts that are not allowlisted", () => {
    for (const host of [
      "127.0.0.1",
      "10.20.30.40",
      "172.16.9.9",
      "192.168.1.5",
      "169.254.169.254",
    ]) {
      expect(
        webCodeOf(() => assertAllowedUrl(`http://${host}/`, ["public.example"]))
      ).toBe("WEB_BLOCKED_URL");
    }
  });

  it("allows a loopback host only when it is explicitly allowlisted", () => {
    expect(() =>
      assertAllowedUrl("http://127.0.0.1:8080/health", ["127.0.0.1"])
    ).not.toThrow();
  });

  it("allows private hosts when allowPrivateHosts is true", () => {
    expect(() =>
      assertAllowedUrl("http://10.0.0.7/internal", ["10.0.0.7"], {
        allowPrivateHosts: true,
      })
    ).not.toThrow();
  });

  it("rejects non-string and empty URL input with WEB_INVALID_URL", () => {
    expect(webCodeOf(() => assertAllowedUrl("", ["example.com"]))).toBe(
      "WEB_INVALID_URL"
    );
    expect(webCodeOf(() => assertAllowedUrl(undefined, ["example.com"]))).toBe(
      "WEB_INVALID_URL"
    );
    expect(webCodeOf(() => assertAllowedUrl("not a url", ["example.com"]))).toBe(
      "WEB_INVALID_URL"
    );
  });
});

describe("web host classification helpers", () => {
  it("flags loopback, private, link-local and metadata hostnames as blocked", () => {
    for (const host of [
      "localhost",
      "metadata.google.internal",
      "anything.localhost",
      "127.0.0.1",
      "10.1.2.3",
      "172.16.5.5",
      "192.168.1.1",
      "169.254.169.254",
      "::1",
      "fd00::1",
      "fe80::1",
    ]) {
      expect(isBlockedHostname(host)).toBe(true);
    }
  });

  it("does not flag public hostnames or addresses", () => {
    for (const host of ["example.com", "8.8.8.8", "172.32.0.1"]) {
      expect(isBlockedHostname(host)).toBe(false);
    }
  });

  it("normalizes allowlist entries (trim, lowercase, de-duplicate, drop empties)", () => {
    expect(
      normalizeAllowlist([" Example.com ", "example.com", "", "  ", "*.Foo.com"])
    ).toEqual(["example.com", "*.foo.com"]);
    expect(normalizeAllowlist(undefined)).toEqual([]);
    expect(normalizeAllowlist(null)).toEqual([]);
  });
});

describe("IPv4 addresses embedded in IPv6 (isBlockedAddress)", () => {
  it.each([
    // NAT64 64:ff9b::/96
    "64:ff9b::a9fe:a9fe",
    "64:FF9B::A9FE:A9FE",
    "64:ff9b::169.254.169.254",
    "0064:ff9b:0000:0000:0000:0000:a9fe:a9fe",
    "[64:ff9b::a9fe:a9fe]",
    "64:ff9b::127.0.0.1",
    "64:ff9b::10.0.0.1",
    "64:ff9b::192.168.1.1",
    // IPv4-compatible ::/96
    "::a9fe:a9fe",
    "::169.254.169.254",
    "0:0:0:0:0:0:A9FE:A9FE",
    "::127.0.0.1",
    "::172.16.0.1",
    // 6to4 2002::/16
    "2002:a9fe:a9fe::",
    "2002:A9FE:A9FE:0:0:0:0:1",
    "2002:7f00:1::1",
    "2002:c0a8:101::808:808",
    // Local-use NAT64 64:ff9b:1::/48
    "64:ff9b:1::a9fe:a9fe",
    "64:ff9b:1:a9fe:a9:fe00::",
    // Teredo 2001::/32, inverted client address
    "2001::5601:5601",
    "2001:0:808:808:0:0:80ff:fffe",
    // ISATAP
    "2606:4700::5efe:169.254.169.254",
    "2606:4700::200:5efe:10.0.0.1",
    // Deprecated site-local fec0::/10
    "fec0::",
    "fec0::1",
    "feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
  ])("blocks %s", (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each([
    "64:ff9b::808:808",
    "64:ff9b::8.8.8.8",
    "::8.8.8.8",
    "2002:808:808::1",
    "2001::f7f7:f7f7",
    "2606:4700::5efe:8.8.8.8",
    "::ffff:8.8.8.8",
    "0:0:0:0:0:ffff:808:808",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
  ])("judges %s as public", (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });

  it.each([
    "::",
    "::1",
    "0:0:0:0:0:0:0:1",
    "::ffff:169.254.169.254",
    "0:0:0:0:0:ffff:a9fe:a9fe",
    "::ffff:0:808:808",
    "fe80::1%eth0",
    "fe80::5efe:808:808",
    "fd00::1",
    "ff02::1",
    "2001:db8::1",
  ])("keeps %s blocked", (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });
});
