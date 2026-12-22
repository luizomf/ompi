# Pi Subagents

Language for the small internal Pi extension that lets one conversation start and observe independent agent conversations.

## Language

**Orchestrator agent**:
The root Pi agent conversation in one extension-managed delegation lineage. It delegates work, receives asynchronous pongs or direct terminal results, and decides what happens next.
_Avoid_: Product, service, platform, mechanical controller

**Parent agent**:
The agent conversation that directly starts a subagent. A parent may itself be a subagent; the orchestrator is the root parent at delegation depth 1.
_Avoid_: Manager process, supervisor service

**Subagent**:
An independent headless Pi agent conversation started by its parent. Its native Pi JSONL file can survive child processes and the owning parent session; its owner-local known-conversation entry exists only in that parent's in-memory registry, and an active child runtime exists for an accepted dispatch, including idle scheduler waits before terminal delivery.
_Avoid_: Worker service, task, job, daemon

**Headless child runtime**:
The live RPC process that hosts one accepted subagent turn with its normal Pi agent loop, inherited tools and extension providers, and managed descendants but no TUI. A temporary child process may exist during mechanical preflight before prompt acceptance; it becomes an active runtime only after acceptance is known. An active runtime remains alive through every model and tool step, including direct nested delegations and idle scheduler waits. Successful model settlement with unresolved callbacks is nonterminal; the runtime exits only after settlement without pending callbacks, failure, or parent-requested closure. A later continuation starts another process over the preserved native session at the same delegation depth.
_Avoid_: Detached daemon, TUI pane, persistent idle service

**Direct runtime owner**:
The parent agent that opened one active headless child runtime. Each parent owns only its direct extension-managed children; ancestor closure cascades through that ownership chain, while normal process exit ends ownership automatically.
_Avoid_: Semantic task owner, remote lifecycle controller, shell-process owner

**Inherited runtime baseline**:
The parent's active operating environment projected into a subagent by default: active Pi and extension tools, the extension providers required to reproduce those tools, normal skill discovery, applicable repository instructions, working directory, routing defaults, and environment. Inheritance is launch mechanics rather than a model-visible negotiation tool. Explicit caller restrictions are opt-in; omission means inherit the baseline.
_Avoid_: Conversation fork, ambient extension discovery, role profile, inheritance prompt

**Capability snapshot**:
The exact set of tools active in the parent when a start or continuation dispatch is accepted. A subagent inherits this snapshot by default, including extension tools, without gaining inactive or undiscovered tools. The caller may explicitly narrow the snapshot; assigning a writer, reviewer, coordinator, or other name does not silently change it. Required provider loading and validation happen mechanically before prompt acceptance.
_Avoid_: Installed tool catalog, role profile, automatic capability discovery

**Delegation depth**:
The one-based position of an agent in one managed delegation lineage: root orchestrator 1, coordinator 2, and leaf 3 by default. The default maximum is 3. Continuation preserves a subagent's depth. An agent at its maximum keeps the subagent tools available, but a further start is rejected before process launch. A caller may tighten the inherited maximum for a child or later continuation but cannot raise it.
_Avoid_: Process count, task phase, permission role

**Direct active-child ceiling**:
The maximum number of direct child processes one parent may own concurrently. The root default is 12 and a nested parent defaults to 2. A nested ceiling may be tightened to 0, 1, or 2 but never raised above what the parent inherited. Preflight and handshaking processes, plus accepted running, scheduler-waiting, finalizing, and direct-wait runtimes, hold a local slot until their owned process has exited. Each controller enforces only its direct children; this is not a global or tree-wide semaphore.
_Avoid_: Global process limit, queue capacity, lifetime spawn count, known conversation count

**Managed delegation lineage**:
The parent-child process tree created through this subagent extension. Parent interruption, direct runtime closure, and session shutdown recursively close active descendants and await owned process exit. Pi or other processes launched independently through shell tools remain outside this lineage and are not intercepted or claimed by the extension.
_Avoid_: Operating-system process tree, process sandbox, security boundary

**Runtime closure**:
The direct parent's termination of an active headless child runtime. Closure interrupts its current turn, cascades through managed descendants, confirms owned process exit before releasing local capacity, and preserves native session files for inspection or continuation.
_Avoid_: Session deletion, semantic completion, idle release

**Clean start**:
A new subagent conversation that receives the inherited runtime baseline and its explicit prompt but none of the parent transcript, compaction summary, hidden continuation state, or prior messages. A continuation preserves only that subagent's native Pi conversation; runtime inheritance never implies conversation sharing.
_Avoid_: Context fork, implicit transcript inheritance, automatic conversation sharing

**Definite dispatch rejection**:
A start or continuation failure known to occur before the prompt can cross the child process boundary. No child turn was accepted, so the same prompt has not produced child effects and the failed clean-start entry need not remain in the known-conversation registry.
_Avoid_: Every handshake failure, timeout after write, inferred non-acceptance

**Unknown prompt acceptance**:
A start or continuation failure after the prompt may have crossed the child process boundary. Timeout, transport, RPC-response, and child-process failure do not prove rejection at this point. Feedback retains a bounded useful cause and the native session reference when available, explicitly prohibits blind retry because effects could be duplicated, and records the direct conversation as `acceptance-unknown` for bounded inspection. Process closure ends extension-owned runtime activity but cannot retroactively prove whether the prompt was accepted.
_Avoid_: Rejected, safe to retry, terminal failure, automatic retry

**Known-conversation registry**:
The owner-local, in-memory mapping used by one parent session for numeric continuation IDs and direct-conversation snapshots. It can retain settled or acceptance-unknown entries while that parent session lives, but it is not reconstructed from native Pi files and disappears when the parent session closes. A parent-visible snapshot includes at most 20 entries, always retains active entries within the direct active-child ceiling, fills remaining space with the most recent inactive entries, reports omissions, and bounds its rendered text and metadata. Native conversation files can outlive the registry; the registry does not imply a persistent child process.
_Avoid_: Native session store, durable registry, runtime inventory, cross-session index

**Subagent extension**:
The mechanical Pi extension that connects each parent agent to direct subagents and owns their managed process lifecycle, message transport, local limits, and status for the current session. Its child transport follows Pi's strict JSONL record semantics and does not terminate valid records at a smaller extension-specific byte cap; bounded terminal results and status metadata remain separate parent-visible limits. It does not decide or interpret delegated work.
_Avoid_: Agent, daemon, orchestration platform, scheduler, workflow engine

**Scheduler wait**:
An accepted child runtime whose model turn settled successfully while its local scheduler still reports unresolved callbacks. Its state is `waiting-scheduler`; it remains active and occupies a local child slot without consuming model turns. Bounded pending submission IDs, count, and oldest submission time cross the existing owner transport, not prompts or callback capability material. Count and age are local observations, not official Queue state. Callback receipt alone does not complete the child: its processing turn must settle without remaining obligations. There is no automatic timeout or periodic root alert.
_Avoid_: Completed child, Queue watcher, durable mailbox

**Steering**:
A new instruction queued for a running subagent and delivered at Pi's next safe boundary, before its next model call. For an idle scheduler-waiting child, the same operation sends a new RPC prompt into the retained runtime, with streaming steering behavior to tolerate a racing callback.
_Avoid_: Real-time chat, process interruption, follow-up

**Interruption**:
Aborting a subagent's current turn or explicitly closing its idle scheduler wait without deleting its conversation, so that conversation remains available for later instructions. Idle interruption must finalize without requiring another `agent_settled` event. Closing a callback owner abandons its pending wakes and warns that work already submitted to the Queue may continue; it never cancels or resubmits Queue work. A matching caller-requested interruption produces the mechanically distinct `interrupted` terminal outcome; a spontaneous process or provider failure remains `failed`, even when no current-turn assistant message exists.
_Avoid_: Removal, reset, steering, generic failure

**Delivery mode**:
The extension-selected return contract for one dispatch, derived mechanically from the current Pi mode and managed lineage depth. A root depth-1 TUI is always `async`: acceptance returns immediately and terminal settlement produces one later pong. Print and managed nested lineage (`depth > 1`) are always `direct`: the call remains pending and returns one bounded terminal result without a pong. A root depth-1 RPC defaults to `async` and honors explicit `direct`. The caller-facing `delivery` value remains a preference where the lifecycle permits; conflicting input cannot override TUI, print, or nested selection. Role and name never select delivery.
_Avoid_: Coordinator profile, leaf profile, hidden topology mode, model-inferred lifecycle

**Terminal result**:
The mechanically classified `completed`, `failed`, or `interrupted` outcome of one accepted subagent dispatch, including any scheduler-driven turns before terminal settlement. Its final assistant text, error, name, and other parent-visible presentation fields have deterministic limits and mark omissions. It always retains the bounded complete native session reference needed to inspect persisted evidence after truncation, failure, interruption, or a missing assistant message. Unknown prompt acceptance is dispatch feedback, not a terminal result.
_Avoid_: Workflow decision, semantic success, transcript copy, unknown acceptance

**Start confirmation**:
The immediate response that a subagent process accepted an asynchronous prompt and began an active turn. It does not wait for that turn to finish.
_Avoid_: Pong, completion

**Pong**:
The subagent extension's single deterministic asynchronous notification that an accepted subagent turn completed, failed, or was interrupted. It carries the bounded terminal result and its native session reference; delivery never depends on the subagent producing an assistant message. Each pong is sent exactly once and never through Pi's follow-up queue, whose interrupt and dequeue paths drop queued extension messages. An idle parent is triggered immediately. While the parent is working, the extension holds pongs; after each idle settle it sends one as its own turn, and that turn settles before the next. After an interrupted run it appends every held pong without starting a turn, so the result is delivered and the interrupt stands. Compaction and tree navigation also hold pongs while they rewrite the conversation: newer Pi reports them as not idle, and on older Pi, which reports idle, a hold runs from the `session_before_*` event to the matching result event, the operation's abort signal, or the next settle. Held pongs are re-checked shortly while no run is active, so an operation that ends without a result event does not strand them. Each extension holds its own messages, but no extension starts a turn while another's requested turn has not started yet, so one settle starts at most one delivery turn. If a requested turn's pong has not entered the conversation after five idle seconds (newer Pi drops a run that fails while preparing, with no settle), its turn is requested once more; a turn newer Pi defers until the remaining `agent_settled` handlers return counts those seconds only from when its run begins preparing, so a slow handler does not run the pong twice; after a second failure the pong is appended without a turn and the next one is sent. Shutdown discards held pongs. Child settlement and pong emission do not acknowledge parent receipt or interpretation. Direct delivery never emits a pong.
_Avoid_: Direct result, model callback, polling, status check

**Ownership subtree**:
One parent agent plus every active descendant runtime reachable through that parent's direct children. An on-demand snapshot identifies the invoking parent as `self`; descendant runtime paths are relative to it, while each `#ID` remains scoped to the direct owner named on that line. It presents at most 36 descendant runtimes and marks additional omissions. Scheduler-waiting runtimes include bounded local callback count, age, and submission metadata; these are not Queue state or globally actionable cancellation handles. A parent can inspect only its own subtree, never its parent, siblings, unrelated controllers, idle conversations, or other sessions. Existing direct-owner steering and interruption operations continue to accept their local numeric IDs; the status view adds no tree action API, and closing an ancestor retains recursive managed-lineage cleanup.
_Avoid_: Global agent registry, session inventory, machine process tree, globally actionable runtime ID

**Live status**:
A compact Pi widget near the editor that shows only direct current subagent activity without adding streaming updates to the parent conversation. The widget stays non-recursive, while the compact footer summarizes the active ownership subtree as `direct: N • nested: N • total: N`. The shared extension event bus continues to publish the direct active count, not the footer total, so session-level status integrations do not mistake a settled parent turn for an idle session. `subagent_status` and `/subtree` provide a user-requested, active-only ownership subtree; status propagation contains bounded runtime metadata, never prompts, transcript text, final text, unrelated sessions, or a permanent dashboard.
_Avoid_: Transcript message, progress polling, full output, recursive default widget

**Headless UI relay**:
The mechanical owner-chain transport for standard RPC dialogs: `select`, `confirm`, `input`, and `editor`. Each direct owner forwards the request through RPC UI rather than exposing it to its model, and only a root TUI may ask the user. The correlated user response returns along the same chain. Every relay is capped at thirty seconds and process cleanup cancels pending requests; absent, unresponsive, non-TUI, print, JSON, or root RPC surfaces return the protocol's method-appropriate cancellation instead of hanging. Pi's TUI-only `custom()` remains unavailable in headless RPC children and is not represented or emulated by this extension.
_Avoid_: Child TUI, model-authored user response, automatic approval, custom-component emulation

## Routing selection

Every clean start and continuation independently inherits each omitted routing
value from the parent's active model and current Pi thinking level when that
turn is dispatched. Agent-facing tools and command JSON may provide an
explicit model override only as a qualified `provider/model` selector, such as
`openai-codex/gpt-6-luna`. Bare or malformed model overrides are rejected
before child launch. A supported `reasoning` level may also be provided for that
dispatch only. The parent agent selects model and reasoning independently:
user instructions first, then applicable routing documents and skills, then
its judgment of the task's difficulty, uncertainty, cost, and verification
needs among available models and supported reasoning levels. Only when these
sources and task-based judgment leave a value undecided does the agent omit it
and inherit the parent's active value.

Standing instructions remain applicable within their stated scope until
superseded; the user need not repeat them for every dispatch. The agent reapplies
the selected values on every start and continuation. The extension does not
interpret documents or persist a routing policy: an omitted continuation value
inherits from the current parent, not the child's previous route. No fixed
model ranking or task-to-model table is embedded in the extension.

## Mode contract

For both start and continuation, the extension derives effective delivery from `ExtensionContext.mode` and the managed lineage depth before dispatch. A depth-1 TUI always returns after acceptance and later emits exactly one pong, even when the caller supplies `delivery: "direct"`. Print always remains pending through terminal settlement and returns one bounded direct result without a pong, even with `delivery: "async"`. A managed nested parent at depth greater than one is likewise always direct, with omitted or conflicting delivery, so its headless runtime remains alive through descendant settlement. A depth-1 root RPC remains async by default and honors explicit direct delivery. The tool schemas and `/sub` and `/subcont` JSON options retain `delivery`, but caller input, skill guidance, role names, and model inference do not override these lifecycle cases.

After an asynchronous root start or continuation confirmation, the parent must never keep its current turn alive merely to await the pong. It must not use sleeps, shell wait loops, or repeated status snapshots. When multiple independent delegations are useful, it starts their subagent calls without awaiting earlier pongs so Pi can run sibling calls concurrently. It may then continue useful work that does not depend on the subagents' results; otherwise it ends its response immediately. Ending the response returns control to the caller and lets queued pongs enter the parent conversation in later turns. Cancelling a later root TUI turn does not close already accepted asynchronous siblings.

A `completed`, `failed`, or `interrupted` snapshot describes the child's turn,
not whether its parent has consumed the result. A late steer or interruption
against an inactive child is rejected with its current state and confirmation
that this new request was not sent. For terminal states, feedback explains the
async delivery boundary without claiming that a particular pong is still
pending. If the parent needs the result, it ends its response rather than
polling or reading the native session merely to bypass held delivery.
`subagent_continue` starts a new turn; it does not retrieve the prior result.
The parent reviews that result before dispatching new work. Evidence recovery
through native sessions remains valid after truncation, failure, interruption,
a missing assistant message, or unknown prompt acceptance. An inactive
`acceptance-unknown` entry retains its original recovery guidance and warning
against blind retry instead of suggesting a terminal pong or automatic continuation.

A depth-2 parent remains alive while its mechanically direct depth-3 tool calls run and exits after its enclosing Pi turn settles without pending scheduler callbacks, or on failure or explicit interruption. Its native session persists for later inspection or continuation; scheduler waits retain only a live runtime, not a durable mailbox or workflow store. Matching direct-call cancellation remains `interrupted` with its native session reference. Runtime closure and session shutdown recursively clean only the active managed lineage.

## Root session boundary

The subagent extension does not replace, rotate, or automatically continue the root native Pi session. Pi's user-initiated session operations keep their existing contracts, and one print-mode invocation retains one root conversation until it terminates.
