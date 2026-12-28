import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { userState } from "../src/user-state";

describe("UserState routing", () => {
  it("never shares an object between companies that have the same user id", async () => {
    const tenantA = { orgId: "org-a", userId: "user-1" };
    const tenantB = { orgId: "org-b", userId: "user-1" };
    expect(tenantObjectName(tenantA)).toBe("org:org-a:user:user-1");
    expect(tenantObjectName(tenantB)).toBe("org:org-b:user:user-1");

    const a = userState(tenantA);
    const b = userState(tenantB);
    expect(a.id.toString()).not.toBe(b.id.toString());

    try {
      await a.writeDraft({
        id: "draft-1",
        customerId: "customer-1",
        items: [{ productId: "product-1", quantity: 2 }],
        updatedAt: Date.now(),
      });
      expect(await a.readDraft()).not.toBeNull();
      // B's object has its own storage: nothing written through A shows up.
      expect(await b.readDraft()).toBeNull();
    } finally {
      await a.deleteDraft();
    }
  });

  it("routes the same company and user to the same object every time", () => {
    const tenant = { orgId: "org-a", userId: "user-1" };
    expect(userState(tenant).id.toString()).toBe(
      userState(tenant).id.toString(),
    );
  });

  it("merges lines for the same product and clears the draft", async () => {
    const stub = userState({ orgId: "org-a", userId: "user-2" });
    await stub.addItems("customer-1", [{ productId: "product-1", quantity: 2 }]);
    const merged = await stub.addItems(undefined, [
      { productId: "product-1", quantity: 3 },
      { productId: "product-2", quantity: 1 },
    ]);
    expect(merged.customerId).toBe("customer-1");
    expect(merged.items).toEqual([
      { productId: "product-1", quantity: 5 },
      { productId: "product-2", quantity: 1 },
    ]);
    await stub.deleteDraft();
    expect(await stub.readDraft()).toBeNull();
  });

  it("does not lose parallel adds, because one object serves them in turn", async () => {
    const stub = userState({ orgId: "org-a", userId: "user-3" });
    try {
      await Promise.all(
        [1, 2, 3, 4, 5].map((n) =>
          stub.addItems(undefined, [{ productId: `product-${n}`, quantity: 1 }]),
        ),
      );
      const draft = await stub.readDraft();
      expect(draft?.items).toHaveLength(5);
    } finally {
      await stub.deleteDraft();
    }
  });

  it("allows exactly 20 write calls a minute, even when they arrive together", async () => {
    const stub = userState({ orgId: "org-a", userId: "user-4" });
    const results = await Promise.all(
      Array.from({ length: 25 }, () => stub.consumeRateLimit()),
    );
    expect(results.filter((result) => result.allowed)).toHaveLength(20);
    const refused = results.filter((result) => !result.allowed);
    expect(refused).toHaveLength(5);
    for (const result of refused) {
      expect(result.allowed).toBe(false);
      if (!result.allowed) {
        expect(result.retryAfterMs).toBeGreaterThan(0);
        expect(result.retryAfterMs).toBeLessThanOrEqual(60_000);
      }
    }
  });

  it("clears a draft left untouched for a day when its alarm fires", async () => {
    const stub = userState({ orgId: "org-a", userId: "user-5" });
    await stub.addItems(undefined, [{ productId: "product-1", quantity: 1 }]);
    // Make the draft a day old and let the pending alarm run now.
    await runInDurableObject(stub, async (_instance, state) => {
      const draft = (await state.storage.get<{ updatedAt: number }>("draft"))!;
      await state.storage.put("draft", {
        ...draft,
        updatedAt: Date.now() - 24 * 60 * 60 * 1000 - 1,
      });
      await state.storage.setAlarm(Date.now());
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.readDraft()).toBeNull();
  });

  it("keeps a fresh draft and re-arms the alarm for the rest of the day", async () => {
    const stub = userState({ orgId: "org-a", userId: "user-6" });
    await stub.addItems(undefined, [{ productId: "product-1", quantity: 1 }]);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.setAlarm(Date.now());
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.readDraft()).not.toBeNull();
    await runInDurableObject(stub, async (_instance, state) => {
      const next = await state.storage.getAlarm();
      expect(next).not.toBeNull();
      expect((next ?? 0) - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
    });
    await stub.deleteDraft();
  });
});
