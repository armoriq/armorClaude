# Changelog

Changes to the ArmorClaude plugin, newest first. A stable install picks up code only when the `armorclaude` version in `marketplace.json` changes, so each pull request is listed under the first version that shipped it. From 0.2.20 the dev channel updates on every commit to `dev`. Versions 0.2.3 to 0.2.9 shipped on the stable channel (`armorclaude`, from `main`); 0.2.9 to 0.2.19 on the dev channel (`armorclaude-dev`, from `dev`).

## [Unreleased]

- fix: the shell check reads commands the way the shell does
- fix: with the OPA engine, every tool call gets its own decision, the time limit covers the whole answer, and an error reply counts as a failure of OPA
- fix: the PreToolUse checks run on the full tool input; only the audit row shortens it. A Bash command over 131,072 characters is refused
- feat: plans are version 2. Each step names its MCP server, its tool and every argument, as a fixed value, `{"free": null}` or `{"deferred": "step 1"}`; a step that leaves its arguments out is refused with how to fix it (#571)
- feat: a mint and a re-anchor carry the turn and the hash of the prompt the plan was registered in, and a plan ArmorIQ refuses is reported to Claude with the reason (#571)
- feat: a planned tool called with other arguments still runs, and its audit row names the argument in `input.armoriq_plan` (#571)
- fix: a blocked call is no longer answered with a plan that approves it (#571)
- fix: a newly registered plan replaces the old one from the next call on, also when that call is blocked (#571)
- fix: a plan registered after the session's token expired gets a new token, so the session is no longer blocked for up to an hour (#665)
- fix: an MCP server whose name holds an underscore is recognised, so its tools go through the server approval gate (#571)
- fix: a failed call with a long error leaves its audit row, with the error cut; text that is not plain ASCII keeps its preview when a row is cut (#307)
- fix: a session that only reads after registering a plan gets its token and its audit rows, and in Enforce a call that ends before the token arrives leaves a row too (#433)
- fix: a policy change no longer resets the hourly mint limit or files a second approval for a held call (#663)
- fix: a session whose token expired more than an hour ago keeps its plan and its turn count
- fix: the policy check of a replaced plan no longer blocks calls of the new one
- a call's own argument named `armoriq_plan` or `armoriq_policy` is kept in its audit row as `arg:armoriq_plan` or `arg:armoriq_policy`, so it is never taken for ArmorClaude's record
- the plan capture on leaving plan mode is gone; it never found the plan file (#664)
- `dev` runs on `@armoriq/sdk-dev` 1.3.0, installed under the name `@armoriq/sdk`. Its CLI is `armoriq-dev` (#571)
- Plans guessed from a plan file's prose are gone. A session open across the update registers its plan again (#571)

## [0.3.1] - 2026-12-29

- fix: `trust_revoke` stays in force: the next tool call no longer mints a new token for the revoked plan (#631)
- fix: a revoke recorded before 0.3.1 stays tied to the plan it revoked, so a new plan registered or approved later mints again (#656)
- fix: the shared file lock is exclusive again, and works on volumes without hard links such as exFAT, so concurrent hooks no longer lose `runtime.json` writes (#626)
- fix: the daemon's audit drain stops when the backend defers rows, instead of looping and growing `current.jsonl` (#627)
- fix: a login change revokes the old login's token once instead of dropping it, and an Enforce session can register a plan and mint again under the new login (#641, #642)
- fix: the cached org mode belongs to the login that fetched it, so a session started under another login no longer starts on its policy or Tools mode (#623)
- fix: a Tools mode change that arrives after the first prompt is said once, at the next tool call (#635)
- fix: runtime dependencies are updated to clear 13 npm audit advisories (#644)
- test: each trust tool is covered through the policy MCP server, and the network lint fence catches bare node names and `createRequire` spellings (#632, #624, #640)

## [0.3.0] - 2026-12-24

- fix: in Quiet and Show in chat, an `/armor` command answers instead of reaching the model (#625)
- fix: an update in place that changes the lockfile reinstalls dependencies, so it cannot keep SDK 0.8 (#422)
- fix: with two logins, each session is minted and revoked with its own login's key (#628)
- fix: after a login change, a session is minted again under the new key, and its session-end revoke goes out with the key that minted it (#636, #637)
- feat: every ArmorIQ call goes through `@armoriq/sdk` 1.1 and the ArmorIQ proxy; 0.8 is no longer a dependency, and a lint rule keeps network calls out of the plugin's own code (#563)
- feat: hooks no longer wait on a token: the daemon mints, refreshes and re-anchors in the background, and a held call is one check that files its approval request (#558, #559, #560, #585)
- feat: SessionStart starts at once when the org's policy is already on this machine (#561)
- feat: audit rows that ArmorIQ reports as failed are retried instead of skipped, and a refused key or an outdated client blocks writes with its own message (#556, #583)
- feat: `trust_delegate` takes `delegateAgentId` and `delegateApiKeyId`; `delegatePublicKey` and `targetAgent` are gone (#586)
- fix: the session-end revoke is sent by the daemon, so a fast exit no longer drops it (#586)
- fix: the dead `/mcp/servers` and `/mcp/auto-register` calls and the local mock mode are removed (#562, #589)

## [0.2.25] - 2026-12-16

- fix(policy): stop calling CSRG /intent when a crypto policy changes, and remove the verify-step and proof headers (#573)
- feat(policy): the built-in policy templates forbid `.env` reads and `curl`, with the wrapper, `eval` and `if`/`while`/`until` bypasses closed (#572)
- ci: the back-merge job no longer runs the fetch that broke it (#570)

## [0.2.24] - 2026-11-30

- Workspace v2 folder rules now cover direct file reads and shell calls that name a file path (#565).

## [0.2.23] - 2026-11-24

- fix(session): exiting Claude Code right after a turn with tool calls no longer prints "SessionEnd hook ... failed: Hook cancelled". SessionEnd used to wait for the intent token revoke and the audit upload, and Stop for the audit upload, both round trips to the backend; Claude Code cancels a SessionEnd hook after about 1.5 s. Both now start and the daemon finishes them after replying; audit rows stay in the WAL until an upload succeeds (#521)

## [0.2.22] - 2026-11-19

- feat(monitor): an org in Monitor, the default until an admin turns Enforce on, runs in the background: nothing is blocked or held and nothing shows in the session; each call writes one audit row with `would_be`, `would_be_code` and `would_be_reason` when Enforce would have stopped it, and a hold files no approval request. The mode comes from `enforcementMode` on the org policy pull; `ARMORIQ_ORG_MODE=enforce` forces Enforce on one machine (#493)
- feat(monitor): every request says the client runs Monitor itself (`X-ArmorIQ-Monitor-Aware: 1`), so conmap serves it the real policy; an older copy gets an allow-all stand-in instead, and an updated copy puts back the policy that stand-in replaced (#493)
- feat(monitor): Monitor with notes (`monitorNotices: true` on the org policy pull) still runs every call, and shows one line in the chat for each call Enforce would have blocked or held (#493)
- feat(policy): v2 bundles are read as `armorclaude`, falling back to `claude-code` on a backend without slug resolution; the org's active policy is a floor the agent's own policy can only tighten, shadow policies log their verdicts without deciding, and with no active v2 policy the v1 policy decides (#494)

## [0.2.21] - 2026-11-18

- fix(install): both installers keep a user's auto-update choice across `claude plugin marketplace add` and refresh an existing marketplace with `marketplace update`; the README says to refresh with `update` and when updates land (#491)
- feat(update): ArmorClaude updates itself: once a day at session start a background check runs `claude plugin update` when a newer version exists, and the next hook says so once; with auto-update turned off it only tells you once per version. The SessionStart notice asking users to turn on auto-update is removed (#495)
- fix(obs): a signed-out key no longer records observability events or fetches a policy lease, so a 401 stops all lease requests (#496)
- fix(update): the self-update notice leaves out "Run /reload-plugins" when the session already runs the updated build (#497)

## [0.2.20] - 2026-11-16

- fix(update): the stable installer writes auto-update into the Claude config dir in use, keeps a user's choice, a symlinked settings file and its mode; the daemon is replaced after an update (#487)
- feat(config): the armorclaude plugin defaults to production and armorclaude-dev to staging, from one tree on both branches (#488)
- feat(release): plugin.json carries no version; the stable version lives in marketplace.json and the dev channel updates on every dev commit (#488)
- feat(install): the dev-channel installer is install_armorclaude_dev.sh (#488)
- feat(update): the dev installer turns on auto-update for the `armoriq` marketplace, and a session tells the user once per version when auto-update is off (#486)
- Publish armorclaude-dev variant in the marketplace catalog (#142)
- Track latest compatible SDK on both branches with Dependabot (#143)
- feat(enforce): while the backend is unreachable (2 second timeout, rechecked every 30 seconds), block writes, shell, MCP, web and other calls with `backend_unreachable`, and treat a 401 as signed out. Every audit row now carries its `capability`. Deliberate exception: reads keep running while the backend is down, where before every call was blocked.

## [0.2.19] - 2026-10-12

- docs: start a CHANGELOG with the changes since v0.2.2 (#419)
- feat(release): bump the version in one step and publish GitHub releases from CHANGELOG (#420)
- feat(client): send X-ArmorIQ-Client with the plugin's channel and version (#424)

## [0.2.18] - 2026-10-12

- feat(usage): send Claude session titles with the usage upload (#410)
- feat(usage): send per-message usage records with the usage upload (#411)

## [0.2.17] - 2026-10-12

- fix(daemon): follow the current login on every hook (#362)
- fix(daemon): keep one audit WAL per login and ship it with that login's key (#365)
- fix(intent): stop passing useProduction to the SDK client (#368)
- fix(guard): match real write targets and policy-handler runs; keep large results under the daemon cap (#370)
- fix(audit): write a blocked audit row on every PreToolUse deny (#373)
- fix(audit): record a repeated tool against the next unused plan step (#379)
- feat(observability): one generation span per assistant message at Stop (#396)
- feat(usage): post full-turn latency from the live upload (#397)
- feat(intent): send the Claude session id as the intent token's context (#398)
- feat(enforce): deny the tools the intent token's plan check denies (#399)
- fix(auth): send the API key once in x-api-key (#400)

## [0.2.16] - 2026-10-10

- feat(usage-sync): add the per-session live usage uploader (part 1 of 2, #326) (#331)
- feat(usage-sync): post each session's usage on Stop on its own (part 2 of 2, #326) (#327)
- feat(usage-sync): keep live usage batches on disk until they are acknowledged (part 1 of 2, #335) (#336)
- feat(usage-sync): add a single-pass usage worker for discovery and earlier history (part 2 of 2, #335) (#337)
- feat(usage-sync): run the usage worker on a timer while a session is open (#346)
- refactor(usage-sync): delete the old usage scanner (#347)

## [0.2.15] - 2026-10-09

- fix(login): name the backend and the dev CLI when no armorclaude login loads (#321)
- fix(tokens): report subagent usage with its session; backfill sessions, not files (#155)
- feat(tokens): sync token usage per UTC hour for every local Claude Code session (#160)
- feat(tokens): run the usage sync from the hooks and the daemon (#214)
- feat(tokens): add a disable_usage_sync option under observability (#162)
- chore(tokens): remove scripts/backfill.mjs, which the usage sync replaces (#166)
- fix(tokens): report failed usage-sync posts by status and reason (#181)
- fix(tokens): write the usage sync log, request marker and lock owner-only (#182 part 2) (#184)
- fix(usage): a session posts only the messages it wrote, not a fork's copies (#247)
- fix(usage-sync): keep sync state per user of the API key (#270)
- feat(usage-sync): upload a device's earlier history when the dashboard asks (#274)
- feat(usage-sync): assign usage to users by login history (#290)

## [0.2.14] - 2026-10-09

- fix(audit): link audit rows to the plan by id and fit them under the WAL cap (#296)
- fix(intent): capture intent under an allow-all policy instead of turning it off (#297)
- fix(marketplace): install armorclaude-dev over HTTPS, not SSH (#300)
- fix(marketplace): drop the version from the armorclaude-dev entry (#301)

## [0.2.13] - 2026-10-09

- fix(config): take the key and org only from the armorclaude login profile (#173)
- Expose accepted login identity and durable history (#284)

## [0.2.12] - 2026-10-08

- fix(obs): a slash-command event carries its own call id, so a replay knows its span landed (#218)
- fix(obs): each hook span ends at its event's time, and a tool span lasts its duration_ms (#222)
- fix(obs): a fallback hook starts a detached shipper, so the spool ships with no daemon (#220)

## [0.2.11] - 2026-10-06

- fix(daemon): log daemon failures and in-process fallbacks to daemon.log (#161)
- fix(daemon): keep the socket path inside sun_path for any data dir (#172)
- test: fail any test process that connects outside loopback (#176)
- fix(store): write the audit log and plugin state owner-only (#182 part 1) (#183)
- test: stop the daemons the state-file-mode tests start (#189)
- Migrate dev observability bridge to SDK 0.7 Otel API (part 1) (#149)
- Migrate dev observability bridge to SDK 0.7 Otel API (part 2) (#150)
- chore(obs): remove the vendored obs-recorder and the axios dependency (#171)
- fix(obs): export the deciding rule's code as the policy reason code, never the reason text (#206)
- fix(obs): drain daemon exports past 1.5 s and close with the options object (#195)
- fix(obs): wait for the policy lease and share it through an owner-only file (#196)
- fix(obs): pass Claude Code's tool_use_id as the call id of policy and tool spans (#197)
- fix(obs): spool fallback hook spans for the daemon to ship (#198)
- fix(obs): the daemon writes its spans to the spool and ships them from there (#207)
- fix(obs): journal the events the daemon answers so a SIGKILL loses none of them (#199)
- fix(obs): keep events recorded without a policy lease and record them once one arrives (#202)

## [0.2.10] - 2026-09-23

- Fix dev installer to install the armorclaude-dev variant (#141)
- chore(deps): bump @modelcontextprotocol/sdk from 1.29.0 to 1.30.0 (#146)
- chore(deps): bump zod from 3.25.76 to 4.6.5 (#148)
- fix(tokens): report token usage per day with repo and device (#152)

## [0.2.9] - 2026-08-12

- feat(policy): new users default to all-allow (frictionless onboarding) (#102)
- fix(enforcement): honor the policy you set (allow/deny/hold) regardless of subscription (#101)
- fix(mcp): resolve bootstrap via ${CLAUDE_PLUGIN_ROOT} so the MCP server registers on install (#105)
- docs: surface privacy policy URL in manifest and README per Anthropic review (#106)
- fix(engine): only inject register_intent_plan directive when intent is enforced (#107)
- docs: note `armoriq register` is Python-CLI + macOS pip3 gotcha (#108)
- fix(engine): record session-scoped audit in all-allow mode (#117)
- fix(plugin): repair MCP bootstrap path, enforce registered plan before minting (#118)
- fix(armor): say that a confirmed policy is session-local until the dashboard confirms it (#119)
- ci: add Pullfrog agent workflow (#120)
- chore: add SECURITY.md and CODEOWNERS (#123)
- fix(observability): require SDK exports used by telemetry (#124)
- fix(plugin): monitor mode when not connected (don't brick fresh install) (#99)
- feat(observability): session slash commands, MCP category, and connect event (#122)
- fix(engine): exempt /armorclaude:armor management skill from policy (unblock the escape hatch) (#103)
- feat: one-shot token-usage backfill for historical sessions (#128)
- fix: use @armoriq/sdk-dev on dev branch (#57)
- fix: bootstrap --ignore-scripts + sdk-dev path (#60)
- feat: pull active dashboard policy on SessionStart (#64)
- fix(engine): capture real per-tool duration instead of hardcoding 0 (#109)

## [0.2.8] - 2026-07-14

- feat: optional default_template in /plugin configure (staged for confirm on first run) (#94)
- fix(sync): pull confirmed dashboard policy on session start (dashboard = source of truth) (#95)
- feat(tokens): report per-session token usage to the dashboard (#96)
- chore(deps): bump @armoriq/sdk to ^0.6.2 (#97)
- feat(observability): armorClaude observability bridge + real-session fixes (#98)

## [0.2.7] - 2026-07-03

- docs(installer): surface optional policy bundles in finale (#92)
- fix(bootstrap): npm install fails on Windows (exit null) — run through shell (#93)

## [0.2.6] - 2026-07-03

- feat(policy): multi-bundle template install with most-restrictive merge (0.2.6) (#91)

## [0.2.5] - 2026-07-03

- chore: add MIT LICENSE and tighten package.json metadata (#67)
- fix(plugin-manifests): point homepage at armoriq.ai/tools/armorclaude (#69)
- chore: clean up public repo (remove internal docs/scripts + drop armorclaude-dev) (#71)
- Soften /armor command UX: tag handled responses instead of bare "bloc… (#72)
- chore(assets): add ArmorClaude brand logo SVG (#74)
- fix: seed builtin profiles eagerly on daemon startup (#75)
- fix: show /armorclaude:armor prefix in all user-facing prompts (#76)
- fix: register /armor as a global bare slash command (#77)
- fix: use relative path for MCP bootstrap in .mcp.json (#79)
- fix: policy template falls back to seeded profiles on disk (#78)
- fix: sync confirmed policy to backend for all engines (#80)
- fix(policy): sync terminal policy to backend as a staged proposal (#89)

## [0.2.4] - 2026-06-08

- fix: default ARMORIQ_ENV to production on main branch (#62)

## [0.2.3] - 2026-06-08

- feat(marketplace): list both armorclaude (prod) and armorclaude-dev variants (#51)
- fix: extend intent token validity to 1 hour and flush audit WAL on exit (#52)
- Add Husky pre-commit hook (#19)
- Improve ArmorClaude policy hold UX and reports (#53)
- Ignore generated report artifacts (#54)
- Fix ArmorClaude dev/staging endpoint resolution (#55)
- fix: bump @armoriq/sdk to ^0.3.7 (#58)
- fix: bootstrap --ignore-scripts for plugin install (#59)
