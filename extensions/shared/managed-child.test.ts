import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MANAGED_LINEAGE_ENV, isManagedChild, resetManagedLineage, takeManagedLineage } from "./managed-child.ts";
import { encodeManagedLineage, readManagedLineage, ROOT_LINEAGE } from "../subagents/lineage.ts";

beforeEach(() => {
  resetManagedLineage();
  delete process.env[MANAGED_LINEAGE_ENV];
});

afterEach(() => {
  resetManagedLineage();
  delete process.env[MANAGED_LINEAGE_ENV];
});

describe("managed child marker", () => {
  it("is false for a root process", () => {
    expect(isManagedChild()).toBe(false);
  });

  it.each(["subagents", "wrapper"])("is shared whichever reads first (%s), and hidden from descendants", (first) => {
    process.env[MANAGED_LINEAGE_ENV] = encodeManagedLineage({ depth: 2, maxDepth: 3, maxChildren: 2 });
    if (first === "wrapper") expect(isManagedChild()).toBe(true);
    expect(readManagedLineage().depth).toBe(2);
    expect(process.env[MANAGED_LINEAGE_ENV]).toBeUndefined();
    expect(isManagedChild()).toBe(true);
    expect(takeManagedLineage()).toContain('"depth":2');
  });

  it("is not set by lineage reads of a non-process environment", () => {
    const environment = { [MANAGED_LINEAGE_ENV]: encodeManagedLineage({ depth: 2, maxDepth: 3, maxChildren: 2 }) };
    expect(readManagedLineage(environment).depth).toBe(2);
    expect(readManagedLineage({})).toEqual(ROOT_LINEAGE);
    expect(isManagedChild()).toBe(false);
  });
});
