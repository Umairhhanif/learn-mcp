import { DurableObject, env } from "cloudflare:workers";
import { z } from "zod";
import type { OutboxPosition } from "./event-queue";
import { EventNameSchema, encodeEventCursor, type EventOccurrence } from "./events";
import {
  companyObjectName,
  resolveTenant,
  type Tenant,
} from "./tenant";
import { validateWebhookUrl, validateWebhookUrlSyntax } from "./webhook-url";

// One Durable Object per company holds every member's webhook subscriptions
// and the event IDs already fanned out. It is named from the verified company
// ID alone (companyObjectName), so a company-wide event such as
// sales.threshold_reached has one place to fan out from, and a subscriber from
// another company can never be read because its subscription lives in a
// different object. The trade-off against per-user UserState is in NOTES.md.
export function companyEvents(
  tenant: Pick<Tenant, "orgId">,
): DurableObjectStub<CompanyEvents> {
  return env.COMPANY_EVENTS.getByName(
    companyObjectName(tenant),
  ) as DurableObjectStub<CompanyEvents>;
}

const SUBSCRIPTIONS_KEY = "subscriptions";
const DELIVERED_KEY = "delivered";

// Webhook subscriptions expire unless the client keeps refreshing them. A
// finite suggestion is clamped to [1 minute, 1 day]; null asks for no expiry
// and is kept durably in the object's storage.
export const DEFAULT_SUBSCRIPTION_TTL_MS = 60 * 60 * 1000;
export const MIN_SUBSCRIPTION_TTL_MS = 60 * 1000;
export const MAX_SUBSCRIPTION_TTL_MS = 24 * 60 * 60 * 1000;

// Duplicate queue deliveries are ignored by remembering each event ID fanned
// out, bounded by age and count so the object never grows without limit.
const DELIVERED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DELIVERED_MAX = 1000;

const WEBHOOK_TIMEOUT_MS = 5_000;

export const WebhookSubscriptionSchema = z.object({
  id: z.string().min(1).max(100),
  eventName: EventNameSchema,
  userId: z.string().min(1).max(128),
  url: z.string().min(1).max(2048),
  secret: z.string().min(1).max(200),
  // Epoch milliseconds, or null for a subscription with no expiry.
  expiresAt: z.number().int().nullable(),
  lastDeliveryAt: z.string().nullable().optional(),
  lastError: z.string().nullable().optional(),
});
export type WebhookSubscription = z.infer<typeof WebhookSubscriptionSchema>;

// Standard Webhooks secret: "whsec_" + base64 of 24 to 64 random bytes.
export function isValidWebhookSecret(secret: string): boolean {
  if (!secret.startsWith("whsec_")) return false;
  const body = secret.slice("whsec_".length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return false;
  try {
    const bytes = atob(body);
    return bytes.length >= 24 && bytes.length <= 64;
  } catch {
    return false;
  }
}

export function clampSubscriptionTtl(ttlMs: number | null | undefined): number | null {
  if (ttlMs === null) return null;
  if (ttlMs === undefined) return DEFAULT_SUBSCRIPTION_TTL_MS;
  if (!Number.isFinite(ttlMs)) return DEFAULT_SUBSCRIPTION_TTL_MS;
  return Math.min(
    Math.max(Math.floor(ttlMs), MIN_SUBSCRIPTION_TTL_MS),
    MAX_SUBSCRIPTION_TTL_MS,
  );
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
    );
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Stable subscription handle derived from (principal, url, event name,
 * arguments), as the Events extension requires. The object already scopes the
 * company, so the principal here is the user who subscribed.
 */
export async function subscriptionId(
  userId: string,
  url: string,
  eventName: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  const key = JSON.stringify([userId, url, eventName, canonicalJson(args)]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key),
  );
  const hex = Array.from(new Uint8Array(digest).slice(0, 16))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `sub_${hex}`;
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Standard Webhooks signature: base64 HMAC-SHA256 of id.timestamp.body. */
export async function signWebhook(
  secret: string,
  message: string,
): Promise<string> {
  const keyBytes = base64ToBytes(secret.slice("whsec_".length));
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message),
  );
  return bytesToBase64(new Uint8Array(signature));
}

export type SubscribeInput = {
  userId: string;
  eventName: z.infer<typeof EventNameSchema>;
  url: string;
  secret: string;
  ttlMs?: number | null;
};

export type FanOutResult = {
  matched: number;
  dropped: number;
  delivered: number;
  failed: number;
  duplicate: boolean;
};

export type WebhookDeliveryDeps = {
  /** Tests inject fetch, DNS and membership lookup; production uses the platform's own. */
  fetch?: typeof fetch;
  resolveHost?: (hostname: string) => Promise<string[]>;
  resolveUser?: (orgId: string, userId: string) => Promise<Tenant | null>;
  now?: number;
};

async function deliverWebhook(
  subscription: WebhookSubscription,
  event: EventOccurrence,
  position: OutboxPosition,
  deps: WebhookDeliveryDeps,
): Promise<{ ok: true } | { ok: false; error: string }> {
  // Check the URL again at delivery time: DNS may have changed since the
  // subscribe call, and a stored URL is untrusted input either way.
  let url: URL;
  try {
    url = await validateWebhookUrl(subscription.url, {
      resolveHost: deps.resolveHost,
    });
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const now = deps.now ?? Date.now();
  const body = JSON.stringify({
    ...event,
    cursor: encodeEventCursor(position),
  });
  const webhookId = `msg_${crypto.randomUUID()}`;
  const timestamp = String(Math.floor(now / 1000));
  const signature = await signWebhook(
    subscription.secret,
    `${webhookId}.${timestamp}.${body}`,
  );

  try {
    const response = await (deps.fetch ?? fetch)(url.toString(), {
      method: "POST",
      // Never follow a redirect: a 3xx could point at an internal address
      // that the URL check above never saw.
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": timestamp,
        "webhook-signature": `v1,${signature}`,
        "x-mcp-subscription-id": subscription.id,
      },
      body,
    });
    if (response.status < 200 || response.status >= 300) {
      return { ok: false, error: `Webhook answered HTTP ${response.status}` };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export class CompanyEvents extends DurableObject<Env> {
  private async loadSubscriptions(): Promise<
    Record<string, WebhookSubscription>
  > {
    const raw =
      (await this.ctx.storage.get<Record<string, unknown>>(
        SUBSCRIPTIONS_KEY,
      )) ?? {};
    const active: Record<string, WebhookSubscription> = {};
    for (const [id, value] of Object.entries(raw)) {
      const parsed = WebhookSubscriptionSchema.safeParse(value);
      if (parsed.success) active[id] = parsed.data;
    }
    return active;
  }

  private async saveSubscriptions(
    subscriptions: Record<string, WebhookSubscription>,
  ): Promise<void> {
    await this.ctx.storage.put(SUBSCRIPTIONS_KEY, subscriptions);
    let earliest: number | null = null;
    for (const subscription of Object.values(subscriptions)) {
      if (subscription.expiresAt === null) continue;
      if (earliest === null || subscription.expiresAt < earliest) {
        earliest = subscription.expiresAt;
      }
    }
    if (earliest === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(earliest);
  }

  private async pruneExpired(
    now: number,
  ): Promise<Record<string, WebhookSubscription>> {
    const subscriptions = await this.loadSubscriptions();
    let changed = false;
    for (const [id, subscription] of Object.entries(subscriptions)) {
      if (subscription.expiresAt !== null && subscription.expiresAt <= now) {
        delete subscriptions[id];
        changed = true;
      }
    }
    if (changed) await this.saveSubscriptions(subscriptions);
    return subscriptions;
  }

  private async loadDelivered(now: number): Promise<Record<string, number>> {
    const stored =
      (await this.ctx.storage.get<Record<string, number>>(DELIVERED_KEY)) ?? {};
    const fresh: Record<string, number> = {};
    for (const [eventId, at] of Object.entries(stored)) {
      if (typeof at === "number" && now - at <= DELIVERED_RETENTION_MS) {
        fresh[eventId] = at;
      }
    }
    return fresh;
  }

  private async rememberDelivered(
    delivered: Record<string, number>,
    eventId: string,
    now: number,
  ): Promise<void> {
    delivered[eventId] = now;
    const entries = Object.entries(delivered)
      .sort(([, a], [, b]) => b - a)
      .slice(0, DELIVERED_MAX);
    await this.ctx.storage.put(DELIVERED_KEY, Object.fromEntries(entries));
  }

  /**
   * Register or refresh a webhook subscription. The caller has already
   * validated the URL and secret; this also checks URL syntax so a direct
   * call cannot store a plain-http or private literal address.
   */
  async subscribe(
    input: SubscribeInput,
  ): Promise<{ id: string; refreshBefore: string | null }> {
    if (!isValidWebhookSecret(input.secret)) {
      throw new Error(
        "Webhook secret must be whsec_ followed by base64 of 24 to 64 bytes.",
      );
    }
    validateWebhookUrlSyntax(input.url);
    const now = Date.now();
    const id = await subscriptionId(
      input.userId,
      input.url,
      input.eventName,
    );
    const subscriptions = await this.pruneExpired(now);
    const existing = subscriptions[id];
    const granted = clampSubscriptionTtl(input.ttlMs);
    const expiresAt = granted === null ? null : now + granted;
    subscriptions[id] = {
      id,
      eventName: input.eventName,
      userId: input.userId,
      url: input.url,
      secret: input.secret,
      expiresAt,
      lastDeliveryAt: existing?.lastDeliveryAt ?? null,
      lastError: existing?.lastError ?? null,
    };
    await this.saveSubscriptions(subscriptions);
    return {
      id,
      refreshBefore: expiresAt === null ? null : new Date(expiresAt).toISOString(),
    };
  }

  /** Remove the caller's own subscription for this URL and event name. */
  async unsubscribe(input: {
    userId: string;
    eventName: z.infer<typeof EventNameSchema>;
    url: string;
  }): Promise<{ removed: boolean }> {
    const id = await subscriptionId(
      input.userId,
      input.url,
      input.eventName,
    );
    const subscriptions = await this.pruneExpired(Date.now());
    const existing = subscriptions[id];
    if (!existing || existing.userId !== input.userId) {
      return { removed: false };
    }
    delete subscriptions[id];
    await this.saveSubscriptions(subscriptions);
    return { removed: true };
  }

  /**
   * Deliver one event to every matching subscription in this company. Each
   * delivery is independent: a failing endpoint is recorded on its
   * subscription and never blocks the others. The event ID is remembered so
   * a duplicate queue delivery is a no-op.
   */
  async fanOut(
    event: EventOccurrence,
    position: OutboxPosition,
    deps: WebhookDeliveryDeps = {},
  ): Promise<FanOutResult> {
    const now = deps.now ?? Date.now();
    const orgId = this.orgId();
    const subscriptions = await this.pruneExpired(now);
    const deliveredIds = await this.loadDelivered(now);
    if (deliveredIds[event.eventId]) {
      return {
        matched: 0,
        dropped: 0,
        delivered: 0,
        failed: 0,
        duplicate: true,
      };
    }

    const matches = Object.values(subscriptions).filter(
      (subscription) => subscription.eventName === event.name,
    );
    // Authority at run time: a subscriber removed from the company must not
    // keep receiving its events, so their subscription is dropped. A lookup
    // failure throws before any delivery and lets the queue retry.
    const active: WebhookSubscription[] = [];
    let dropped = 0;
    const lookup = deps.resolveUser ?? resolveTenant;
    for (const subscription of matches) {
      const member = await lookup(orgId, subscription.userId);
      if (!member || member.orgId !== orgId) {
        delete subscriptions[subscription.id];
        dropped++;
        continue;
      }
      active.push(subscription);
    }

    let delivered = 0;
    let failed = 0;
    // Deliveries run in parallel so one slow endpoint does not delay another;
    // each result updates only its own subscription.
    const outcomes = await Promise.all(
      active.map(async (subscription) => ({
        subscription,
        outcome: await deliverWebhook(subscription, event, position, deps),
      })),
    );
    for (const { subscription, outcome } of outcomes) {
      if (outcome.ok) {
        delivered++;
        subscription.lastError = null;
      } else {
        failed++;
        subscription.lastError = outcome.error.slice(0, 300);
      }
      subscription.lastDeliveryAt = new Date(now).toISOString();
    }
    if (active.length > 0 || dropped > 0) {
      await this.saveSubscriptions(subscriptions);
    }
    if (matches.length > 0) {
      await this.rememberDelivered(deliveredIds, event.eventId, now);
    }
    return {
      matched: active.length,
      dropped,
      delivered,
      failed,
      duplicate: false,
    };
  }

  private orgId(): string {
    const name = this.ctx.id.name ?? "";
    const prefix = "org:";
    if (!name.startsWith(prefix) || name.length <= prefix.length) {
      throw new Error("CompanyEvents must be named org:<orgId>");
    }
    return name.slice(prefix.length);
  }

  // Purge expired subscriptions without any request arriving, then re-arm for
  // the next expiry (or clear the alarm when none remain).
  async alarm(): Promise<void> {
    const now = Date.now();
    const subscriptions = await this.loadSubscriptions();
    let changed = false;
    for (const [id, subscription] of Object.entries(subscriptions)) {
      if (subscription.expiresAt !== null && subscription.expiresAt <= now) {
        delete subscriptions[id];
        changed = true;
      }
    }
    if (changed) await this.saveSubscriptions(subscriptions);
    else {
      let earliest: number | null = null;
      for (const subscription of Object.values(subscriptions)) {
        if (subscription.expiresAt === null) continue;
        if (earliest === null || subscription.expiresAt < earliest) {
          earliest = subscription.expiresAt;
        }
      }
      if (earliest === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(earliest);
    }
  }
}
