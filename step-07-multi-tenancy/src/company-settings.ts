import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db/tenant-db";
import { tenantKey, type Tenant } from "./tenant";

// A company's own rules and preferences. Stored in Neon, one row per company,
// under the same row-level security as business data, and cached in Workers KV
// under a company-scoped key so a shared cache can never mix companies.
export const CompanySettingsSchema = z.object({
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .describe("ISO 4217 code, for example PKR or USD"),
  fiscalYearStart: z
    .number()
    .int()
    .min(1)
    .max(12)
    .describe("Month the fiscal year starts, 1 (January) to 12"),
  salesThreshold: z
    .number()
    .nonnegative()
    .describe("Orders at or above this total need approval"),
});
export type CompanySettings = z.infer<typeof CompanySettingsSchema>;

export const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStart: 1,
  salesThreshold: 0,
};

export const UpdateCompanySettingsInputSchema = z
  .object({
    currency: CompanySettingsSchema.shape.currency.optional(),
    fiscalYearStart: CompanySettingsSchema.shape.fiscalYearStart.optional(),
    salesThreshold: CompanySettingsSchema.shape.salesThreshold.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "Provide at least one setting to update",
  });
export type UpdateCompanySettingsInput = z.infer<
  typeof UpdateCompanySettingsInputSchema
>;

function cacheKey(tenant: Pick<Tenant, "orgId">): string {
  return tenantKey(tenant, "settings");
}

async function readCache(
  tenant: Pick<Tenant, "orgId">,
): Promise<CompanySettings | null> {
  const cached = await env.COMPANY_SETTINGS.get(cacheKey(tenant));
  if (!cached) return null;
  try {
    const parsed = CompanySettingsSchema.safeParse(JSON.parse(cached));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function writeCache(
  tenant: Pick<Tenant, "orgId">,
  settings: CompanySettings,
): Promise<void> {
  // A TTL is a second guard: even a missed invalidation expires.
  await env.COMPANY_SETTINGS.put(cacheKey(tenant), JSON.stringify(settings), {
    expirationTtl: 3600,
  });
}

function rowToSettings(row: {
  currency: string;
  fiscal_year_start: number;
  sales_threshold: number;
}): CompanySettings {
  return CompanySettingsSchema.parse({
    currency: row.currency,
    fiscalYearStart: row.fiscal_year_start,
    salesThreshold: Number(row.sales_threshold),
  });
}

export async function getCompanySettings(
  tenant: Pick<Tenant, "orgId">,
): Promise<CompanySettings> {
  const cached = await readCache(tenant);
  if (cached) return cached;

  const settings = await forTenant(tenant.orgId, async (client) => {
    const { rows } = await client.query<{
      currency: string;
      fiscal_year_start: number;
      sales_threshold: number;
    }>(
      `SELECT currency, fiscal_year_start, sales_threshold::float8 AS sales_threshold
         FROM company_settings WHERE org_id = $1`,
      [tenant.orgId],
    );
    return rows[0] ? rowToSettings(rows[0]) : DEFAULT_COMPANY_SETTINGS;
  });

  await writeCache(tenant, settings);
  return settings;
}

export async function updateCompanySettings(
  tenant: Pick<Tenant, "orgId">,
  input: UpdateCompanySettingsInput,
): Promise<CompanySettings> {
  const settings = await forTenant(tenant.orgId, async (client) => {
    const { rows } = await client.query<{
      currency: string;
      fiscal_year_start: number;
      sales_threshold: number;
    }>(
      `INSERT INTO company_settings
         (org_id, currency, fiscal_year_start, sales_threshold)
       VALUES ($1, COALESCE($2::text, 'USD'), COALESCE($3::integer, 1),
               COALESCE($4::numeric, 0))
       ON CONFLICT (org_id) DO UPDATE SET
         currency = COALESCE($2::text, company_settings.currency),
         fiscal_year_start = COALESCE($3::integer, company_settings.fiscal_year_start),
         sales_threshold = COALESCE($4::numeric, company_settings.sales_threshold),
         updated_at = now()
       RETURNING currency, fiscal_year_start,
                 sales_threshold::float8 AS sales_threshold`,
      [
        tenant.orgId,
        input.currency ?? null,
        input.fiscalYearStart ?? null,
        input.salesThreshold ?? null,
      ],
    );
    return rowToSettings(rows[0]!);
  });

  // The cached copy is now wrong: clear it so the next read reloads.
  await env.COMPANY_SETTINGS.delete(cacheKey(tenant));
  return settings;
}
