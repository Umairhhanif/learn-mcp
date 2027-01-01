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
  monthlySalesThreshold: z
    .number()
    .nonnegative()
    .describe(
      "Month-to-date sales total (PKR) that emits sales.threshold_reached once; 0 disables it",
    ),
  salesTargets: z
    .string()
    .describe("The company's sales targets, as plain text"),
  productTerms: z
    .string()
    .describe("The company's product terms, as plain text"),
  signOffSteps: z
    .string()
    .describe("Who signs off what, as plain text"),
});
export type CompanySettings = z.infer<typeof CompanySettingsSchema>;

export const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStart: 1,
  salesThreshold: 0,
  monthlySalesThreshold: 0,
  salesTargets: "",
  productTerms: "",
  signOffSteps: "",
};

export const UpdateCompanySettingsInputSchema = z
  .object({
    currency: CompanySettingsSchema.shape.currency.optional(),
    fiscalYearStart: CompanySettingsSchema.shape.fiscalYearStart.optional(),
    salesThreshold: CompanySettingsSchema.shape.salesThreshold.optional(),
    monthlySalesThreshold:
      CompanySettingsSchema.shape.monthlySalesThreshold.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "Provide at least one setting to update",
  });
export type UpdateCompanySettingsInput = z.infer<
  typeof UpdateCompanySettingsInputSchema
>;

// The playbook is free text a company admin writes, so each field is capped
// tightly: it is rendered into a skill the model reads, not stored as a file.
export const UpdateCompanyPlaybookInputSchema = z
  .object({
    salesTargets: z.string().trim().max(500).optional(),
    productTerms: z.string().trim().max(2000).optional(),
    signOffSteps: z.string().trim().max(2000).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "Provide at least one playbook field to update",
  });
export type UpdateCompanyPlaybookInput = z.infer<
  typeof UpdateCompanyPlaybookInputSchema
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

type SettingsRow = {
  currency: string;
  fiscal_year_start: number;
  sales_threshold: number;
  monthly_sales_threshold: number;
  sales_targets: string;
  product_terms: string;
  sign_off_steps: string;
};

function rowToSettings(row: SettingsRow): CompanySettings {
  return CompanySettingsSchema.parse({
    currency: row.currency,
    fiscalYearStart: row.fiscal_year_start,
    salesThreshold: Number(row.sales_threshold),
    monthlySalesThreshold: Number(row.monthly_sales_threshold),
    salesTargets: row.sales_targets,
    productTerms: row.product_terms,
    signOffSteps: row.sign_off_steps,
  });
}

const SETTINGS_COLUMNS = `currency, fiscal_year_start,
  sales_threshold::float8 AS sales_threshold,
  monthly_sales_threshold::float8 AS monthly_sales_threshold,
  sales_targets, product_terms, sign_off_steps`;

export async function getCompanySettings(
  tenant: Pick<Tenant, "orgId">,
): Promise<CompanySettings> {
  const cached = await readCache(tenant);
  if (cached) return cached;

  const settings = await forTenant(tenant.orgId, async (client) => {
    const { rows } = await client.query<SettingsRow>(
      `SELECT ${SETTINGS_COLUMNS} FROM company_settings WHERE org_id = $1`,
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
    const { rows } = await client.query<SettingsRow>(
      `INSERT INTO company_settings
         (org_id, currency, fiscal_year_start, sales_threshold,
          monthly_sales_threshold)
       VALUES ($1, COALESCE($2::text, 'USD'), COALESCE($3::integer, 1),
               COALESCE($4::numeric, 0), COALESCE($5::numeric, 0))
       ON CONFLICT (org_id) DO UPDATE SET
         currency = COALESCE($2::text, company_settings.currency),
         fiscal_year_start = COALESCE($3::integer, company_settings.fiscal_year_start),
         sales_threshold = COALESCE($4::numeric, company_settings.sales_threshold),
         monthly_sales_threshold = COALESCE($5::numeric, company_settings.monthly_sales_threshold),
         updated_at = now()
       RETURNING ${SETTINGS_COLUMNS}`,
      [
        tenant.orgId,
        input.currency ?? null,
        input.fiscalYearStart ?? null,
        input.salesThreshold ?? null,
        input.monthlySalesThreshold ?? null,
      ],
    );
    return rowToSettings(rows[0]!);
  });

  // The cached copy is now wrong: clear it so the next read reloads.
  await env.COMPANY_SETTINGS.delete(cacheKey(tenant));
  return settings;
}

// The playbook fields are the data behind the company-playbook skill. They are
// stored like any other company setting, so the skill is built from this
// company's row and from nothing the caller sends as an ID.
export async function updateCompanyPlaybook(
  tenant: Pick<Tenant, "orgId">,
  input: UpdateCompanyPlaybookInput,
): Promise<CompanySettings> {
  const settings = await forTenant(tenant.orgId, async (client) => {
    const { rows } = await client.query<SettingsRow>(
      `INSERT INTO company_settings
         (org_id, sales_targets, product_terms, sign_off_steps)
       VALUES ($1, COALESCE($2::text, ''), COALESCE($3::text, ''),
               COALESCE($4::text, ''))
       ON CONFLICT (org_id) DO UPDATE SET
         sales_targets = COALESCE($2::text, company_settings.sales_targets),
         product_terms = COALESCE($3::text, company_settings.product_terms),
         sign_off_steps = COALESCE($4::text, company_settings.sign_off_steps),
         updated_at = now()
       RETURNING ${SETTINGS_COLUMNS}`,
      [
        tenant.orgId,
        input.salesTargets ?? null,
        input.productTerms ?? null,
        input.signOffSteps ?? null,
      ],
    );
    return rowToSettings(rows[0]!);
  });

  // The playbook skill's digests are computed from this row, so the cached
  // copy must go: the next request renders the new text and its new digest.
  await env.COMPANY_SETTINGS.delete(cacheKey(tenant));
  return settings;
}
