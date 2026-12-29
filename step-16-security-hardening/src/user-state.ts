import { DurableObject, env } from "cloudflare:workers";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import { tenantObjectName, type Tenant } from "./tenant";

// One line of a draft order. Quantities of the same product are merged, so a
// draft never has two lines for one product (orders would collide on it).
export const DraftItemSchema = z
  .object({
    productId: z.string().min(1).max(64),
    quantity: z.number().int().min(1).max(10_000),
  })
  .strict();
export type DraftItem = z.infer<typeof DraftItemSchema>;

// A draft order a user builds over several tool calls.
export const DraftSchema = z.object({
  id: z.string(),
  customerId: z.string(),
  items: z.array(DraftItemSchema),
  updatedAt: z.number(),
});
export type Draft = z.infer<typeof DraftSchema>;

const DRAFT_KEY = "draft";
const RATE_KEY = "rate";

// A draft nobody touches for a day is cleared. The alarm is what makes the
// clean-up happen without any request arriving.
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

// At most this many write-tool calls per user in one window. The window is
// fixed: it starts with the first call after the previous window ended.
export const RATE_LIMIT = 20;
export const RATE_WINDOW_MS = 60_000;

type RateState = { windowStart: number; count: number };

export type RateLimitResult =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfterMs: number };

// The signed-in user's own object. The name comes from the verified token
// (company and user), never from tool input, so a model cannot reach another
// user's object by passing an id.
export function userState(
  tenant: Pick<Tenant, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  // The class is this Worker's own export, declared by name in
  // cloudflare.config.ts, so the binding's stub type is not inferred here.
  return env.USER_STATE.getByName(
    tenantObjectName(tenant),
  ) as DurableObjectStub<UserState>;
}

// The Tasks and Events extension write methods share the same 20-per-minute
// per-user window as the write tools. Extension methods have no tool result
// object to mark isError, so a full window throws a protocol error that the
// client can show to the user. Everything that writes calls this first.
export async function enforceWriteRateLimit(
  tenant: Pick<Tenant, "orgId" | "userId">,
): Promise<void> {
  const result = await userState(tenant).consumeRateLimit();
  if (result.allowed) return;
  const seconds = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
  throw new ProtocolError(
    ProtocolErrorCode.InternalError,
    `Rate limit reached: ${RATE_LIMIT} write calls per minute per user. Try again in ${seconds} seconds - retrying sooner is refused too.`,
  );
}

// Strongly consistent per-user state: one object per person, so two parallel
// calls can never both read a stale draft or counter. Everything lives in
// storage: an object can be evicted between calls, and in-memory fields would
// be lost with it.
export class UserState extends DurableObject<Env> {
  async readDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>(DRAFT_KEY)) ?? null;
  }

  async writeDraft(draft: Draft): Promise<void> {
    await this.ctx.storage.put(DRAFT_KEY, draft);
    // One alarm per object: wake up when this draft would be a day old. A
    // later write pushes it forward (setAlarm replaces the pending alarm).
    await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
  }

  async deleteDraft(): Promise<void> {
    await this.ctx.storage.delete(DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
  }

  // Alarms have at-least-once execution, so this only acts on what it finds
  // in storage: clear an expired draft, or re-arm for the rest of the day.
  async alarm(): Promise<void> {
    const draft = await this.readDraft();
    if (!draft) return;
    const expiresAt = draft.updatedAt + DRAFT_TTL_MS;
    if (Date.now() >= expiresAt) {
      await this.ctx.storage.delete(DRAFT_KEY);
      return;
    }
    await this.ctx.storage.setAlarm(expiresAt);
  }

  // Add lines to the draft (creating it if needed) and return the result.
  // Calls for one user run one at a time in this object, so a read-modify-write
  // here cannot lose a parallel add.
  async addItems(
    customerId: string | undefined,
    items: DraftItem[],
  ): Promise<Draft> {
    const now = Date.now();
    const draft: Draft = (await this.readDraft()) ?? {
      id: crypto.randomUUID(),
      customerId: "",
      items: [],
      updatedAt: now,
    };
    if (customerId !== undefined) draft.customerId = customerId;
    for (const item of items) {
      const line = draft.items.find(
        (existing) => existing.productId === item.productId,
      );
      if (line) {
        line.quantity = Math.min(line.quantity + item.quantity, 10_000);
      } else {
        draft.items.push(item);
      }
    }
    draft.updatedAt = now;
    await this.writeDraft(draft);
    return draft;
  }

  // Count one write-tool call for this user. One object serves one user's
  // calls in turn, so this read-modify-write is exact: two parallel calls can
  // never both read the same count.
  async consumeRateLimit(): Promise<RateLimitResult> {
    const now = Date.now();
    const stored = await this.ctx.storage.get<RateState>(RATE_KEY);
    const fresh = !stored || now - stored.windowStart >= RATE_WINDOW_MS;
    const windowStart = fresh ? now : stored.windowStart;
    const count = fresh ? 0 : stored.count;
    if (count >= RATE_LIMIT) {
      return {
        allowed: false,
        retryAfterMs: windowStart + RATE_WINDOW_MS - now,
      };
    }
    await this.ctx.storage.put(RATE_KEY, { windowStart, count: count + 1 });
    return { allowed: true, remaining: RATE_LIMIT - (count + 1) };
  }
}
