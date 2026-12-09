/**
 * Whether this Pi process is a child launched by the subagents extension.
 *
 * The subagents extension reads and deletes `OMPI_SUBAGENT_LINEAGE` so shell
 * launched Pi processes stay outside the managed lineage, and a child loads
 * only the extensions behind its inherited tools. The first caller caches
 * the variable's presence in a process-global slot, so the answer does not
 * depend on extension load order or on separate module instances.
 */
export const MANAGED_LINEAGE_ENV = "OMPI_SUBAGENT_LINEAGE";

const KEY = Symbol.for("ompi.managed-child");

export function isManagedChild(): boolean {
  const store = globalThis as { [KEY]?: boolean };
  store[KEY] ??= process.env[MANAGED_LINEAGE_ENV] !== undefined;
  return store[KEY];
}
