import { beforeAll, describe, expect, it } from "vitest";
import {
  isCompanyAdmin,
  listCompanies,
  listCompanyMembers,
  noteKey,
  notePrefix,
  resolveTenant,
} from "../src/tenant";
import { migrate, seedCompany } from "./auth-db";

beforeAll(async () => {
  await migrate();
  await seedCompany("org-a", "user-a", "member");
  await seedCompany("org-a", "user-admin", "admin");
  await seedCompany("org-b", "user-c", "owner");
});

describe("tenant resolution", () => {
  it("reads the current role from the membership table", async () => {
    expect(await resolveTenant("org-a", "user-a")).toEqual({
      userId: "user-a",
      orgId: "org-a",
      role: "member",
    });
  });

  it("returns null for someone who is not a member", async () => {
    expect(await resolveTenant("org-b", "user-a")).toBeNull();
  });

  it("lists only the companies the user belongs to", async () => {
    const companies = await listCompanies("user-a");
    expect(companies.map((company) => company.id)).toEqual(["org-a"]);
  });

  it("treats owner and admin as admin, and member as not", () => {
    const base = { userId: "u", orgId: "o" };
    expect(isCompanyAdmin({ ...base, role: "admin" })).toBe(true);
    expect(isCompanyAdmin({ ...base, role: "owner" })).toBe(true);
    expect(isCompanyAdmin({ ...base, role: "member" })).toBe(false);
  });

  it("lists only the members of the given company", async () => {
    const members = await listCompanyMembers("org-a");
    expect(members.map((member) => member.id).sort()).toEqual([
      "user-a",
      "user-admin",
    ]);
  });

  it("puts each user's notes under their own company and user prefix", () => {
    const a = { userId: "user-a", orgId: "org-a", role: "member" };
    const b = { userId: "user-b", orgId: "org-a", role: "member" };
    const otherCompany = { userId: "user-a", orgId: "org-b", role: "member" };

    expect(noteKey(a, "note-1")).toBe("org:org-a:user:user-a:note:note-1");
    expect(noteKey(a, "note-1").startsWith(notePrefix(b))).toBe(false);
    expect(noteKey(a, "note-1").startsWith(notePrefix(otherCompany))).toBe(
      false,
    );
  });
});
