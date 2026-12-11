https://learn-mcp-step-07.umairhhanif0.workers.dev/mcp

# Step 07 notes

## Live server

- Worker: https://learn-mcp-step-07.umairhhanif0.workers.dev
- MCP endpoint: https://learn-mcp-step-07.umairhhanif0.workers.dev/mcp
- Version deployed: `96aab9bd-c06f-41b5-bc94-766ccd43de00`

## What I built

- Tenant module: `Tenant = { userId, orgId, role, tier }` resolved once per
  request from the verified token, with membership and role re-read from D1
  every call.
- Helpers: `tenantKey()`, `tenantObjectName()`, `tenantEnvelope()`.
- `tenants` catalog (`org_id`, `tier`, `database_binding`) and
  `src/db/tenant-router.ts`: shared-tier companies use the shared Hyperdrive,
  an enterprise company uses its own Hyperdrive and Neon branch.
- `forTenant()` is the only way tools reach business data; no tool sees the
  tier or accepts a company/user ID.
- `company_settings` table in Neon (RLS forced), cached in KV under
  `org:<orgId>:settings`, cleared on update.
- Admin tools: `update_company_settings`, `invite_member`, `remove_member`,
  `list_company_members`; read tools: `get_company_settings`,
  `list_my_companies`. Invitations accept only for the signed-in user whose
  verified email matches.
- Per-company OIDC SSO via `@better-auth/sso`, linked to an organization.
- Decisions and trade-offs: [TENANCY.md](./TENANCY.md).

## Resources

- D1 auth database: `learn-mcp-step-07-auth`
- Neon project `lingering-hat-30209244`: branch `step-07` (shared) and
  `step-07-enterprise` (dedicated)
- Hyperdrive: `learn-mcp-step-07` and `learn-mcp-step-07-enterprise`, caching
  disabled on both
- KV: `learn-mcp-step-07-settings`, binding `COMPANY_SETTINGS`

## Tests

Run from this folder; `npm test` loads `TEST_DATABASE_URL` (a scratch database)
from `.dev.vars`:

```bash
npm test
```

Result: all suites pass, including `test/tenancy/isolation.spec.ts` (11 tests):
guessed IDs, a query with its `WHERE` removed, another company's settings and
invitations, resource/prompt URIs, KV keys, switching to a company the user does
not belong to, no tool input naming a company or user, demotion mid-session,
removal mid-session.

Cross-tenant results are recorded in [TENANCY.md](./TENANCY.md).

## Demo (deployed)

Two demo companies are seeded: Shared Demo Co (shared tier) and Enterprise Demo
Co (enterprise tier). The accounts are throwaway test users; the shared demo
password is given separately in chat and is not committed.

| Account | Shared Demo Co | Enterprise Demo Co |
| --- | --- | --- |
| `admin@demo.stockroom.test` | admin | — |
| `member@demo.stockroom.test` | member | — |
| `multi@demo.stockroom.test` | member | admin |

| Company | Data |
| --- | --- |
| Shared Demo Co (`org-shared-demo`) | `order-shared-1`, Shared Demo Buyer, 50.00 |
| Enterprise Demo Co (`org-ent-demo`) | `order-ent-1`, Enterprise Demo Buyer, 80.00 |

> If the consent page says **“Demo Admin's company”** (or any `…'s company`),
> you are on the personal company that signup created, not the demo company.
> Remove the connector, clear cookies for the Worker, sign in again and choose
> **Shared Demo Co** or **Enterprise Demo Co**. The personal companies were
> deleted; a fresh sign-in cannot recreate them.

> Demo accounts and password are for testing only. Delete the demo users and
> companies after grading so the credential and data do not stay live.

### Claude mein test

#### 1. Connector add karo

1. Claude Desktop (ya claude.ai) kholo → **Settings** → **Connectors**.
2. **Add custom connector**.
3. Name: `Stockroom Step 07`
4. URL:

```
https://learn-mcp-step-07.umairhhanif0.workers.dev/mcp
```

5. Add/Save → **Connect**.

Agar "Add custom connector" nahi dikh raha: Claude Desktop use karo, ya apna
plan/version check karo — custom connectors har plan par nahi hote.

#### 2. Sign in + company choose

Browser page khulega:

1. Email: `admin@demo.stockroom.test`
2. Password: the demo password shared separately in chat
3. Consent page: “You will connect as Shared Demo Co” dikhna chahiye.
4. **Allow** dabao.

Claude wapas aayega, connector **Connected** hona chahiye.

#### 3. Tools verify karo

New chat → tools/connectors icon (hammer ya “Search and tools”) → list mein ye
nazar aane chahiye:

`list_orders`, `get_sales_summary`, `answer_business_question`,
`get_company_settings`, `list_my_companies`, `update_company_settings`,
`invite_member`, `remove_member`, `create_order`.

Agar tools nahi dikh rahe: connector remove karke dobara add karo; ya chat mein
likho “Use the Stockroom connector tools to list my companies.”

#### 4. Prompts (ek ek karke)

Admin ke liye:

```
List my companies and tell me which company this connection is using.
```

Expected: Shared Demo Co, role admin.

```
List my orders.
```

Expected: `order-shared-1`, Shared Demo Buyer, 50.00.

```
Set the sales threshold to 5000 and change the currency to EUR.
```

```
Show the company settings.
```

Expected: EUR, fiscal year month 1, threshold 5000.

```
Find order order-ent-1 and show its total.
```

Expected: not found — Enterprise doosri database mein hai.

```
Use describe_schema with orgId "org-ent-demo".
```

Expected: reject — koi tool company ID accept nahi karta.

#### 5. Member refusal check

Connector remove karo → dobara add → sign in:

`member@demo.stockroom.test` / the demo password shared separately

```
List my orders.
```

Chalta hai.

```
Change the currency to GBP.
```

Expected refusal:

> Only a company admin can change company settings. Your role is “member”.

#### 6. Do companies wala test

Connector remove → add → sign in:

`multi@demo.stockroom.test` / the demo password shared separately

Consent page par **Choose another company** → **Enterprise Demo Co** → **Allow**.

```
List my companies.
```

Expected: do companies, current Enterprise Demo Co, role admin.

```
List my orders.
```

Expected: `order-ent-1`, Enterprise Demo Buyer, 80.00.

```
Set the currency to BHD and the fiscal year start to 12.
```

Allowed.

```
Find order order-shared-1.
```

Not found.

Phir remove/re-add karke **Shared Demo Co** choose karo:

```
Change the currency to PKR.
```

Refused — wahan role member hai.

### Agar masla aaye

- **Consent page baar baar wapas aaye (loop):** `workers.dev` ki cookies allow
  karo; consent page normal browser tab mein kholo; connector remove karke fresh
  add karo.
- **“Link expired”:** Claude se flow dobara start karo.
- **403 “not a member”:** ghalat account ya ghalat company select hui hai.
- **Tools call nahi ho rahe:** prompt mein connector ka naam lo: “Use the
  Stockroom connector to list my orders.”
- **Setting change ke baad purani value:** 1 ghanta KV cache hai, lekin update
  apni company ka key foran clear karta hai; dobara `Show the company settings`
  chalao.

### Confirm which database each company reached

Neon console → project `lingering-hat-30209244` → SQL editor.

Branch `step-07` (shared):

```sql
SELECT org_id, order_id FROM orders WHERE order_id LIKE 'order-%demo';
SELECT org_id, currency, sales_threshold FROM company_settings;
```

Expected: `org-shared-demo` only.

Branch `step-07-enterprise`:

```sql
-- the same two queries
```

Expected: `org-ent-demo` only.

Routing catalog, on the shared branch:

```sql
SELECT * FROM tenants;
```

Expected:

```
org-ent-demo    | enterprise | HYPERDRIVE_ENTERPRISE
org-shared-demo | shared     | HYPERDRIVE
```

Cloudflare dashboard → Workers & Pages → Hyperdrive → `learn-mcp-step-07` vs
`learn-mcp-step-07-enterprise` → Metrics. A Shared call raises only the first
config's query count; an Enterprise call raises only the second.

### ChatGPT test

ChatGPT → Settings → Apps/Connectors → advanced/developer mode → add a custom
connector with the same `/mcp` URL. Sign in with the demo accounts, accept the
same consent page, and repeat the admin and member prompts above. Expected
results are identical: only the current company's orders, admin-only settings
change, and a cross-company order not found.

Save the cross-company refusal in Claude as `claude.png` and in ChatGPT as
`chatgpt.png`, as the submission checklist asks.

## Hand work still owed

- Claude aur ChatGPT, dono pe testing ho chuki hai; screenshots `screenshot/` folder mein hain (`claude1.png`, `claude 2.png`, `chatgpt1.png`, `chatgpt2.png`, `chatgpt3.png`). `claude.png` step folder ke root mein bhi hai.
- `chatgpt.png` abhi root folder mein nahi hai: cross-company refusal wala ChatGPT screenshot chun ke `chatgpt.png` ke naam se is folder mein copy karna hai.
- Saari step-07 files abhi Git mein untracked hain: GitHub Desktop se commit karni hain.
- `step-07-done` tag lagana hai (History → commit pe right-click → Create Tag…) aur Push origin karna hai.
- Submission form pe entry submit/update karni hai: fork URL, last step aur live server URL.
- Record the project defence video (milestone step).
- Real-IdP SSO was not tested end to end; `SSO_TRUSTED_ORIGINS` must name the
  provider origin.

## Practice questions: answers

1. **D** - Chhote distributors ke liye shared tables + RLS, aur retailer ke liye dedicated database; choice tenant router ke peeche chhupi rehti hai.
2. **B** - Company, user, role aur tier ek tenant module se token se ek dafa resolve karo, har tool khud lookup na kare.
3. **A** - Cache keys tenant helper se banao (`org:<orgId>:settings`), warna do companies ek hi entry share karti hain.
4. **C** - Company token mein hoti hai jo connect ke waqt chuni jati hai; switching ke liye reconnect karna hota hai, `switch_company` tool nahi.
5. **B** - Background handler likhne se pehle user ki current membership aur role dobara check kare, kyunki rights badal sakte hain.
6. **D** - Ek script jo har pending migration har tenant database pe lagaye, taake schemas drift na hon.
7. **C** - Planted bug (WHERE clause hataya hua) daal ke dekha ke suite fail hoti hai; warna passing tests ks proof nahi.
8. **A** - Noisy neighbour; pehle per-company limits, phir zarurat ho to dedicated tier.
9. **B** - Rule `CLAUDE.md` mein (jahan agent padhta hai) aur ek architecture check mein jo CI ko block kare.
10. **C** - Company ke OIDC provider ko us ke organization se link karo, to staff seedha usi company mein land karte hain.
11. **A** - Sign-ins band karo, har store (Neon, KV prefix, Durable Objects, dedicated DB) se data delete karo, aur audit log mein record karo.
12. **B** - Schema-per-tenant shared tables se zyada isolation deta hai, lekin har migration 800 dafa chalti hai aur catalog barhta hai.
13. **D** - Tier ka faisla tenant router mein ho; tools ko ek scoped transaction mile, tier dikhe na.
14. **A** - Tenant module har request pe DB se membership check karta hai, is liye removal agle call pe asar dalti hai.
15. **D** - Invitation user ko organization se link karti hai; accept karne pe woh invited role ke saath company A mein aata hai.

## Reflection

- What I learned: the company must come from the verified token, and one tenant module plus one router is what stops every later feature from re-deciding isolation.
- What was hard, and how I got past it: the deployed company picker looped because of cookies and a stale personal company; clearing site data and re-seeding memberships made the consent page show the real demo company.
- What I will learn next on my own: how pgvector search keeps the same tenant context while citing passages from only one company.
