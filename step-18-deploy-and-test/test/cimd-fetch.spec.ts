import { describe, expect, it } from "vitest";
import { createClientMetadataFetcher } from "../src/cimd-fetch";

const publicLookup = async () => ["93.184.216.34"];

function fetcherWith(
  response: Response,
  lookup: (hostname: string) => Promise<string[]> = publicLookup,
  maxBytes?: number,
) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return response;
  }) as typeof fetch;
  return {
    fetcher: createClientMetadataFetcher({ lookup, fetchImpl, maxBytes }),
    calls,
  };
}

describe("CIMD metadata fetcher", () => {
  it("requires https", async () => {
    const { fetcher } = fetcherWith(new Response("{}"));
    await expect(fetcher("http://client.example.com/meta.json")).rejects.toThrow(
      /https/,
    );
  });

  it("rejects credentials in the URL", async () => {
    const { fetcher } = fetcherWith(new Response("{}"));
    await expect(
      fetcher("https://user:pass@client.example.com/meta.json"),
    ).rejects.toThrow(/credentials/);
  });

  it("rejects a private IP literal without fetching it", async () => {
    const { fetcher, calls } = fetcherWith(new Response("{}"));
    await expect(fetcher("https://169.254.169.254/meta.json")).rejects.toThrow(
      /not public/,
    );
    expect(calls).toHaveLength(0);
  });

  it("rejects a hostname that resolves to a private address", async () => {
    const { fetcher, calls } = fetcherWith(new Response("{}"), async () => [
      "10.0.0.5",
    ]);
    await expect(
      fetcher("https://client.example.com/meta.json"),
    ).rejects.toThrow(/non-public/);
    expect(calls).toHaveLength(0);
  });

  it("re-checks DNS on every fetch and never fetches after a private answer", async () => {
    // R8: the same client_id can rebind between the first fetch and the next.
    const answers = [["93.184.216.34"], ["10.0.0.5"]];
    let lookups = 0;
    const { fetcher, calls } = fetcherWith(
      new Response("{}"),
      async () => answers[lookups++]!,
    );
    const response = await fetcher("https://client.example.com/meta.json");
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    await expect(
      fetcher("https://client.example.com/meta.json"),
    ).rejects.toThrow(/non-public/);
    expect(lookups).toBe(2);
    expect(calls).toHaveLength(1);
  });

  it("judges IPv4 addresses embedded in IPv6 forms", async () => {
    // ::ffff:127.0.0.1 and ::ffff:10.0.0.1 in hex are private ...
    for (const address of [
      "::ffff:7f00:1",
      "::ffff:a00:1",
      "::7f00:1",
      "64:ff9b::7f00:1",
      "2002:7f00:1::",
    ]) {
      const { fetcher } = fetcherWith(new Response("{}"), async () => [address]);
      await expect(
        fetcher("https://client.example.com/meta.json"),
        address,
      ).rejects.toThrow(/non-public/);
    }
    // ... while a mapped public address and an ordinary public IPv6 pass.
    for (const address of ["::ffff:5db8:d822", "2606:4700:4700::1111"]) {
      const { fetcher } = fetcherWith(new Response("{}"), async () => [address]);
      const response = await fetcher("https://client.example.com/meta.json");
      expect(response.status, address).toBe(200);
    }
  });

  it("stops an oversized metadata document", async () => {
    const { fetcher } = fetcherWith(
      new Response("x".repeat(20)),
      publicLookup,
      8,
    );
    const response = await fetcher("https://client.example.com/meta.json");
    await expect(response.text()).rejects.toThrow(/larger than 8 bytes/);
  });

  it("never follows a redirect", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const { fetcher, calls } = fetcherWith(
        new Response(null, {
          status,
          headers: { location: "https://evil.example/meta.json" },
        }),
      );
      const response = await fetcher("https://client.example.com/meta.json");
      // The 3xx is returned as-is: the CIMD plugin treats it as a failure.
      expect(response.status).toBe(status);
      expect(calls[0]?.init?.redirect).toBe("manual");
    }
  });

  it("lets 304 Not Modified through for cache revalidation", async () => {
    const { fetcher } = fetcherWith(new Response(null, { status: 304 }));
    const response = await fetcher("https://client.example.com/meta.json");
    expect(response.status).toBe(304);
  });
});
