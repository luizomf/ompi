/**
 * The managed subagent lineage handed to this Pi process, if any.
 *
 * The subagents extension launches each child with `OMPI_SUBAGENT_LINEAGE`.
 * Shell-launched Pi processes must stay outside that lineage, and a child
 * loads only the extensions behind its inherited tools. So the first caller
 * (the capability probe every child loads, the subagents extension, or the
 * background tool wrapper) moves the value into a process-global slot and
 * removes it from the environment. The answer then depends neither on
 * extension load order nor on separate module instances.
 */
export const MANAGED_LINEAGE_ENV = "OMPI_SUBAGENT_LINEAGE";

const KEY = Symbol.for("ompi.managed-lineage");

export function takeManagedLineage(): string | undefined {
  const store = globalThis as { [KEY]?: { value: string | undefined } };
  if (!store[KEY]) {
    store[KEY] = { value: process.env[MANAGED_LINEAGE_ENV] };
    delete process.env[MANAGED_LINEAGE_ENV];
  }
  return store[KEY].value;
}

export function isManagedChild(): boolean {
  return takeManagedLineage() !== undefined;
}

/** Tests only: forget the taken lineage so one process can simulate several. */
export function resetManagedLineage(): void {
  delete (globalThis as { [KEY]?: unknown })[KEY];
}
