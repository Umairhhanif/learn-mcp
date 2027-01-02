import { describe, expect, it } from "vitest";
import {
  isPrivateOrLocalAddress,
  validateWebhookUrl,
  validateWebhookUrlSyntax,
  WebhookUrlError,
} from "../src/webhook-url";

const publicDns = async () => ["93.184.216.34"];

describe("webhook URL validation", () => {
  it("accepts an https public URL", async () => {
    const url = await validateWebhookUrl("https://hooks.example.com/events?x=1", {
      resolveHost: publicDns,
    });
    expect(url.hostname).toBe("hooks.example.com");
  });

  it("rejects anything other than https and embedded credentials", () => {
    expect(() => validateWebhookUrlSyntax("http://hooks.example.com/hook")).toThrow(
      WebhookUrlError,
    );
    expect(() =>
      validateWebhookUrlSyntax("https://user:pass@hooks.example.com/hook"),
    ).toThrow(/credentials/);
    expect(() => validateWebhookUrlSyntax("not a url")).toThrow(WebhookUrlError);
  });

  it("rejects localhost, local suffixes and single-label hostnames", () => {
    for (const raw of [
      "https://localhost/hook",
      "https://api.localhost/hook",
      "https://printer.local/hook",
      "https://metadata/internal",
      "https://intranet/hook",
    ]) {
      expect(() => validateWebhookUrlSyntax(raw)).toThrow(WebhookUrlError);
    }
  });

  it("rejects private, loopback, link-local and multicast literal addresses", () => {
    for (const raw of [
      "https://127.0.0.1/hook",
      "https://10.0.0.5/hook",
      "https://172.16.4.2/hook",
      "https://192.168.1.10/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://100.64.0.1/hook",
      "https://[::1]/hook",
      "https://[fc00::1]/hook",
      "https://[fe80::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://0x7f000001/hook",
      "https://2130706433/hook",
    ]) {
      expect(() => validateWebhookUrlSyntax(raw), raw).toThrow(WebhookUrlError);
    }
  });

  it("rejects a public hostname that resolves to a private address", async () => {
    await expect(
      validateWebhookUrl("https://rebind.example.com/hook", {
        resolveHost: async () => ["93.184.216.34", "10.0.0.7"],
      }),
    ).rejects.toThrow(/private or local/);
    expect(isPrivateOrLocalAddress("10.0.0.7")).toBe(true);
    expect(isPrivateOrLocalAddress("93.184.216.34")).toBe(false);
  });

  it("refuses a hostname whose DNS answer turns private between checks", async () => {
    // R8: a rebinding hostname passes once and is refused the next time the
    // same URL is validated (subscribe-time check, then delivery-time check).
    const answers = [["93.184.216.34"], ["10.0.0.7"]];
    let lookups = 0;
    const resolveHost = async () => answers[lookups++]!;
    await expect(
      validateWebhookUrl("https://rebind.example.com/hook", { resolveHost }),
    ).resolves.toBeInstanceOf(URL);
    await expect(
      validateWebhookUrl("https://rebind.example.com/hook", { resolveHost }),
    ).rejects.toThrow(/private or local/);
    expect(lookups).toBe(2);
  });

  it("rejects a hostname that does not resolve or has no addresses", async () => {
    await expect(
      validateWebhookUrl("https://missing.example.com/hook", {
        resolveHost: async () => {
          throw new Error("ENOTFOUND");
        },
      }),
    ).rejects.toThrow(/could not be resolved/);
    await expect(
      validateWebhookUrl("https://empty.example.com/hook", {
        resolveHost: async () => [],
      }),
    ).rejects.toThrow(/did not resolve/);
  });
});
