> Routing and tool execution, client and profile runtimes, Satellite and computer use, agent loop, context, memory, and reliability. Leon-native skills are layered as Skills -> Actions -> Tools -> Functions (-> Binaries).
# ARCHITECTURE
- Generated at: 2027-01-02T15:48:13+08:00
- Leon-native layer model: `Skills -> Actions -> Tools -> Functions (-> Binaries)`.
- Routing model: agent mode is the default and runs the continuous agent loop, optionally following selected agent skills; smart mode auto-selects the best path; controlled mode runs deterministic Leon-native skills/actions.
- Server runtime: `core/brain/brain.ts`, `llm-duties/react-llm-duty.ts`, `tool-manager/toolkit-registry.ts`, `tool-manager/tool-executor.ts`.
## Runtime Principles
- Explicit tools over implicit behavior: Leon calls declared tools/functions instead of free-form shell logic whenever possible.
- Progressive grounding: Leon prefers context and memory tools first, then shell only when no dedicated tool can satisfy the request.
- Auditable steps: Leon keeps plan/execution traces, token usage logs, and tool observations so decisions remain inspectable.
- Tools own dependencies, settings, connections and device behavior. The server and bridge hosts own execution, transport and authentication. `bridges/runtime/` holds dependency-free shared contracts/Node.js capabilities; the server and SDK implementations stay independent with equivalent Node.js/Python SDK behavior.
- Native tools keep their SDK workers. Owner-installed HTTP MCP servers have profile-local tool manifests and bounded discovered schemas; the server owns their lazy transports, encrypted OAuth and cancellation, routing results through the ordinary execution/logging lifecycle. Bundled MCP catalog entries alone are not installed or callable, and remote writes are never automatically replayed.
- Tool catalogs derive from canonical tools/<toolkit>/<tool>/tool.json definitions for native and MCP sources. Native skills use skill.json; Agent Skills retain SKILL.md discovery with optional format-specific skill.json package metadata. Built-in distribution, optional extension installation, profile availability and maintenance provenance are independent; owner-facing documentation and local assets load only on demand and never enter model prompts. Previous tool IDs retain installed identity and authorization without rewriting history.
- The agent searches bounded local catalog metadata on demand before declaring a service unavailable. Catalog discovery is read-only; trusted setup cards require explicit owner actions to add, enable and authorize tools while respecting profile policy.
- Workspaces are profile-owned briefs, colors and resource references stored beside conversation metadata. Session membership is optional. The active brief and references refresh as agent grounding each turn; histories remain separate, and deleting a workspace detaches its sessions without deleting resources. Local folder retrieval owns persistent incremental indexes in its tool.
## Client Interfaces
- Leon exposes a client-agnostic Socket.IO interface so built-in and custom clients can connect through the same live dialogue contract.
- Browser conversations use profile-scoped HTTP commands and durable SSE replay; Socket.IO remains available for other clients. Browser and legacy owner-agent entry points share turn orchestration.
- Aurora visual answers combine bounded native widgets and versioned generated HTML/CSS/JavaScript surfaces in durable answer parts. Generated code runs only in opaque-origin browser frames with restricted resources and an ancestor navigation policy; locally bundled Aurora/chart runtimes load on demand. Only declared values confirmed outside the frame can become profile/session-bound owner commands. Receipts commit atomically, replay never submits actions, and required questions reuse the clarification lifecycle.
- External HTTP plugins can extend Leon's HTTP contract without patching the server API for each integration.
- Custom clients can read profile-owned extension JSON files through a generic redacted HTTP endpoint, covering skill memory, skill settings, and tool settings without exposing secrets.
- The LLM layer supports media understanding and generation; generated files are conversation artifacts with authenticated downloads and inline media playback.
- Setup discovers known AI fellows and can reuse their API keys or bind with some AI provider accounts. AI and tool connections share profile encryption with separate stores and setup handlers; /connection lists both, and /connection ai manages AI connections.
## Profile Runtimes
- One Leon server can serve multiple profiles concurrently, with each request and agent turn bound to one profile for its full asynchronous lifetime.
- Runtime services are created lazily per profile, while config, secrets, encrypted connections, sessions, memory, context, skills, tools, settings, and logs remain isolated in profile-owned paths.
- A `<profile>:<token>` credential selects and authenticates the profile across Socket.IO clients, HTTP integrations, and Leon Satellite.
## Leon Satellite
- Leon Satellite is an optional process on a user device that connects its enabled and available profile tools to a remote Leon server.
- Eligible tool calls are routed through Satellite and executed on that device; those tools become unavailable when Satellite disconnects.
- Satellite provides generic transport. Tools and skills own device-, application- and company-specific behavior. The server owns shared orchestration.
## Browser & Computer Use
- The browser_use toolkit uses Browser Use CLI for direct browser inspection and actions in the configured browser session. Cua handles graphical application control locally or through Leon Satellite, retaining its session and cleaning up native resources through the worker host.
- The agent prefers dedicated tools or APIs, search for public information and direct retrieval for known public pages. It uses the browser for live, authenticated, interactive or explicitly requested browsing and native controls for app state or visible changes. Owner preferences and permissions apply throughout.
## Interaction Focus
- The desktop interaction loop makes successive native and browser decisions with a shorter prompt and focused tools. The main agent loop dispatches each call and records its result in the shared transcript and execution history. It uses the lowest enabled reasoning effort unless reasoning is off. Repeated warnings or unverified actions can restore the configured effort.
- The agent can load another toolkit from focus. With the full history visible, it can also use an available read-only tool directly. It reconsiders mixed batches and other operations outside focus with the full conversation and configured reasoning effort.
- The acting model uses returned evidence to confirm routine outcomes. Failures, unclear effects and consequential actions warrant further checks. Completed focused answers skip separate review. Unfinished plans and handoffs to the general agent keep normal review.
- Approval rules follow the agent across apps and browsers. The owner signs in on the page and must approve the exact destination and draft in a later turn before a public post or consequential external message is sent.
### Desktop Interaction Focus
- The focused tool set includes common actions and reflects the executing device’s OS when known. The agent can normalize unambiguous inputs while preserving the target and conditions.
- Passive reads avoid activation. An app launch can include a navigation shortcut and return the first observation. Cua can reuse a Live view of a foreground window on supported devices and fall back to a direct read if Live cannot start.
- The focused view keeps the current turn, earlier user messages and the latest prior reply. Cua sends compact previews and retains original captures. A newer complete view can replace older images of the same window in the model input. Partial views and incremental updates preserve the earlier observations they depend on.
- Cua batches predictable steps with on-device checks for expected changes. A new decision or permission boundary ends the batch. Actions use observed controls or screenshot coordinates. A drag can use two observed elements when both positions are known.
- The agent checks control tokens against current process and window evidence. A stale or disabled control can trigger a fresh observation when no input was sent and no step completed. After input without a usable frame, the agent inspects before continuing. It avoids replaying completed steps.
- Repeated refusals, unchanged results and recurring paths through the same controls and screens can block equivalent retries. Fresh evidence can restore focus after a failure or tool switch, and alternative actions remain available.
- Verified selections or field edits in a new dialog can yield a direct confirmation. A direct Save reply requires a clean document and matching path, contents, window and sheet. A direct numeric reply requires the expected change on the same display after the full button sequence.
### Browser Interaction Focus
- Browser focus requires a tab ID, page state ID, URL and usable controls. A screenshot or rejected action can retain focus with fresh controls from the same tab and URL if no input was sent. The focused view omits duplicate page data from identical inspections. A page dialog, incomplete result or missing controls sends the next decision back to the full agent.
- When both tools run on the same device, the agent can inspect a native file picker and recheck the original tab and URL after the picker closes. A direct PDF export uses a temporary tab and returns the verified path, size and page count.
- If a browser action only confirms that input was sent, the agent checks the resulting page state or reports what remains uncertain.
- One authorized window or page inspection can run alongside independent read-only lookups requested together. Calls that share the interface stay ordered. The executor records results in request order before the next decision.
## Agent Loop
- Owner-agent turns enter `core/turn-lifecycle/`: pre-turn preparation, the existing agent loop, foreground persistence/delivery, then shared asynchronous post-turn maintenance. Execution-time inferences stay inside the loop; transport adapters do not independently select maintenance tasks.
- Session title inference starts alongside the first owner-agent turn without blocking it; in-flight generation is coalesced and manual renames or deletion take precedence over late results.
- Local AI setup uses llmfit and native allocation estimates to select a model and precision against available memory with safety headroom. Local llama.cpp prioritizes owner turns over auxiliary inference and rechecks capacity for context sizing, token admission and output fitting.
- Profile-local `logs/turns/` journals and `logs/usage/` ledgers correlate turn/stage/task/attempt identities, timings and reported tokens, cache usage and cost. Auxiliary tasks have independent trace scopes and do not inflate foreground turn duration; audit replay never automatically repeats model calls or memory mutations. Owner-profile sync records rejected revisions separately from extraction, retaining only content-free reason codes and issue counts.
- One provider transcript preserves requests, matching tool exchanges, recovery and answers across conversation turns; edited chat invalidates reuse.
- Preloaded functions are callable on the first model request. The agent budgets compact file requests using the function schemas sent to the model. Toolkit discovery shares a size budget across tools. Tools that exceed the remaining budget return summaries so the agent can select individual functions. File-only follow-ups can reuse the compact file prompt until the task needs another capability.
- Stable rules precede append-only owner, clock, mood, plan, guidance and budget updates; full context files and Agent Skills load on demand.
- The agent keeps small tool results unchanged across turns when they fit the replay budget so providers can reuse the prompt prefix. Large outputs stay in artifact logs with bounded previews. The agent compacts inactive schemas and older tool exchanges as needed.
- Checkpoints and summaries preserve task state as transcripts grow or work resumes.
- Built-in tools ship by default. Owners install extensions per profile. Native skills can import tools that expose no agent functions. Agent discovery checks registered functions, model support, profile settings, connections, device availability and permissions before reporting a native tool as ready.
- Deterministic runtime guards validate and repair arguments, block duplicate calls, execute tools, and return every success or failure as a structured observation to the same loop.
- The model batches independent calls within or across planned work. Tools run concurrently in isolated workers by default; tool-level serial declarations preserve shared sessions and instance state, and function-level overrides allow both in one tool. Bookkeeping stays ordered, and results retain their emitted transcript order.
- Coding runs directly in the existing agent loop, guided by an Agent Skill and repository instructions. The file tool supports targeted patches; the shell tool supports finite commands and retained conversation-owned command sessions. External coding agents are optional owner-selected delegates.
- The server retains opted-in background and oversized synchronous agent results per profile/conversation, with handles, cancellation, progress, bounded waits and structured queries without reexecution.
- SDK binary/resource preparation is retained independently of tool background settings. Follow-up messages leave downloads running but require reassessment before the dependent action; explicit cancellation and deadlines still stop preparation. Worker and Satellite boundaries preserve this separation.
- Workers load assets from the codebase and resolve relative task files in the caller's workspace; Satellite uses its device's workspace.
- Plans track scope, collection coverage and verified outcomes; their worklists persist through checkpointing and continuation.
- The agent can share progress updates alongside tool calls during longer tasks.
- Foreground inference lifecycle metadata streams to browser clients and survives replay; private review content and auxiliary background inferences stay out of live feed activity.
- MCP connection waits and schema discovery emit measured runtime activities only when performed. Shared ready transports do not repeat connection labels; intervals are distinct from model/token usage and excluded from unmeasured turn time without double-counting overlap.
- Memory and experience outcomes persist in the originating reply's activity timeline; background results leave completed turns completed.
- FYI footers run independently after final-answer delivery with separate usage accounting. Profile-local conversation storage persists each footer and atomically rotates mindset lines; durable events update the originating answer without reopening the turn or adding footer text to model context.
- Clarification pauses preserve the transcript, plan and execution state so the owner reply can resume the same task.
- Profiles can limit agent iterations or run time; callers can supply a fixed deadline. Model calls, retries, tools and review share the deadline and reserve time for required writes, checks and the answer. Exhaustion preserves progress and reports incomplete work without renewed approval.
- General work triggers answer review after 10 new rounds of tool use or when a catalog search leaves an action unresolved. Completed focused answers, native-only turns, confirmed local file deliveries and complete routine lookups marked optional skip this review. Clarification requests have their own review.
- Model failures use bounded recovery before reporting an unresolved blocker.
- Leon has a living personality and a changing mood that influence its tone and behavior.
- The private self-model records turn summaries and reviews routine tool successes together. Failures and non-answer outcomes trigger earlier reflection. Only stable service principles guide agent turns. Pulse can also use the private reflection snapshot.
## Pulse
- Pulse uses memory, context changes, prior conversations and the private self-model to select at most one lead per tick. Concrete details about an owner's activities, projects or plans can justify a brief public search. Pulse treats inferred interest as tentative and uses available read-only tools to verify a promising match. Broad topic overlap alone ends the check quietly.
- Research runs through the agent loop. A separate decision determines whether to stay quiet, save the result or deliver it.
- Pulse research runs independently of owner turns and their checkpoints. Local inference prioritizes owner turns. Profile-local SQLite associates each run with a stable matter ID and deduplicates reported findings. `PULSE.md` is a readable view of recent queue activity.
- Pulse keeps a bounded agenda of evidence-backed follow-ups. Due matters go first, expired or displaced matters retain their findings, and new evidence can reopen the same matter. Routine silent history ages out.
- After a related owner turn, Pulse can archive an open matter when owner confirmation or tool evidence settles its question. The archived result references the resolving conversation.
## Context Intelligence
- Leon maintains runtime context files (system, activity, browser, network, workspace, habits, inventory, media, architecture, identity).
- Leon uses `structured_knowledge.context.listContextFiles/searchContext/readContextFile` to discover and read relevant context data.
- Leon searches prior conversations and pages selected source messages on demand through the sessions tool, preserving source references and bounded context.
- Context-first policy: for runtime/environment questions (VPN, system state, apps, browsing), Leon inspects context before memory/shell.
- Persona environment context includes real-time weather snapshots that can influence mood state.
## Memory System
- Temporary context uses profile-local SQLite. The bounded snapshot prioritizes explicit statements, then inferred current location ahead of other inferences. Read-only lookups can include one more page of whole facts when all active evidence fits the same byte budget. If evidence remains outside the snapshot, the agent checks temporary memory before using a profile default for a missing fact.
- Memory is layered into persistent, daily, and discussion stores, with context files available as a separate grounding source.
- `OWNER.md` is a canonical curated owner-profile document updated from owner-relevant turns; `.owner-profile.json` is derived from it, while memory remains the broader layered recall system.
- Conversation turns feed daily and discussion memory; background extraction reconciles durable corrections against a bounded set of relevant active records, rejecting stale replacements.
- Pending memory extraction batches up to three turns per conversation. Explicit memory writes finish before the reply. Procedure learning runs independently, with writes ordered per profile. Shutdown waits for both queues.
- Memory content is mirrored into QMD collections for retrieval, and embeddings are refreshed on demand when QMD reports pending vectors.
- Fresh personal conversations can open with a bounded selection of relevant owner and persistent facts. Explicit recall still uses memory.read.
- Small memory stores can answer from SQLite. Interactive lookups can follow related terms across current records, flag weak matches for refinement and search supplemental context by keyword. Broader searches use QMD with adaptive retries and coverage signals. A complete miss avoids repeating the same query expansion per collection. The agent can page selected records by ID.
- Read priority stays grounded: context for environment/runtime facts, memory for personal history/preferences, raw session search for exact prior evidence, and shell as a last resort.
- Runtime maintenance keeps memory lean: indexing is throttled, only dirty namespaces are refreshed, and older short-term memory is compacted or pruned.
## Learning & Experience
- Leon learns through memory for facts, the self-model for service habits, and experiences for reusable procedures.
- Post-turn maintenance skips procedure learning when successful work consists only of file listings, text reads, memory or owner profile updates. It learns verified procedures and stores them under each profile's skills/agent/experiences as SKILL.md files with a SQLite index, separate from built-in and owner-installed skills.
- UI procedures separate stable controls from task-specific values and omit failed detours. The agent checks preconditions against live evidence and skips experience lookup and reuse when the owner opts out.
- Local matching builds a shortlist without QMD or an extra LLM call. Full procedures load on demand.
- The limit is 196 experiences. Retention uses last use, or creation time when unused, and protects active procedures. Loading and use have separate counters.
## Reliability
- Published GitHub releases drive host-wide updates through the authenticated server API. Clean Git-clone installations started with the managed launcher can fast-forward to a reviewed release; dependency installation and setup run after the server stops, with rollback on setup failure and a browser reconnect after restart.
- Prebuilt server installations stage checksum-verified archives, prepare profiles through the same ordered setup as source installations, then select immutable runtime versions. Failed candidate startup restores previous code without undoing profile migrations. The server and Desktop share product versions and release notes; one client action coordinates their platform-specific update transports, with native replacement following successful server preparation.
- Schema-guided tool calls and argument repair reduce malformed executions.
- Duplicate-input guards and observation-driven recovery reduce repeated bad calls while preserving successful progress.
- Leon prefers dedicated tools over shell commands to keep behavior stable and auditable.
