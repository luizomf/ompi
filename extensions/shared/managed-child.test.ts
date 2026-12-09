import { afterEach, describe, expect, it } from "vitest";
import { MANAGED_LINEAGE_ENV, isManagedChild } from "./managed-child.ts";
import { encodeManagedLineage, readManagedLineage, ROOT_LINEAGE } from "../subagents/lineage.ts";

const KEY = Symbol.for("ompi.managed-child");

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[KEY];
  delete process.env[MANAGED_LINEAGE_ENV];
});

describe("managed child marker", () => {
  it("is false for a root process", () => {
    expect(isManagedChild()).toBe(false);
  });

  it("survives the subagents extension hiding the lineage, whatever loads first", () => {
    process.env[MANAGED_LINEAGE_ENV] = encodeManagedLineage({ depth: 2, maxDepth: 3, maxChildren: 2 });
    expect(readManagedLineage().depth).toBe(2);
    expect(process.env[MANAGED_LINEAGE_ENV]).toBeUndefined();
    expect(isManagedChild()).toBe(true);
  });

  it("is not set by lineage reads of a non-process environment", () => {
    const environment = { [MANAGED_LINEAGE_ENV]: encodeManagedLineage({ depth: 2, maxDepth: 3, maxChildren: 2 }) };
    expect(readManagedLineage(environment).depth).toBe(2);
    expect(readManagedLineage({})).toEqual(ROOT_LINEAGE);
    expect(isManagedChild()).toBe(false);
  });
});
