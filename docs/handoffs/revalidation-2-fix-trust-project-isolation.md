## HANDOFF: revalidation, round 2
From:   Claude (Opus 5.5, Cowork)
To:     Codex
Tier:   2
Branch: fix/trust-project-isolation
Old:    8a9a80b652c0b08b7885d9cbb9bcf6f50e3a36b3 (targeted revalidation, FIX FIRST)
New:    5bc362eb4ba8c9af9156c0e533abd18d8443a578 (one new commit on top; pushed history untouched)
Task:   Resolve artifacts/targeted-revalidation.txt for this branch.

### Finding, fix and tests
| Finding | Fix | Test |
|---|---|---|
| HIGH: the trust digest covered only an MCP server's name, so changing its command, arguments, URL or environment after trust kept it trusted, and sibling directories with the same name and different arguments produced the same digest (config/config.ts:200, project/trust.ts:348) | Each project MCP server now also enters the trust set as `name#sha256:<definition digest>` (`Executable.mcpDefinitions`). `mcpFingerprint()` in `project/trust.ts` covers type, the full command with every argument, URL, enabled and timeout, and the NAMES of environment variables, headers and OAuth fields. Values of environment variables, headers and OAuth secrets never enter it. Config load now compares definitions against config loaded before the project, so a project that changes a server from the operator's own config is withheld too. | `src/project/trust-mcp-definition.test.ts`: fingerprint fields and value exclusion; your failing invariant (siblings, same name, different arguments: shared root, different digests, trusting one does not trust the other); same name with changed arguments after trust is not trusted, and neither is a new environment name; a project override of an operator server is withheld. All 4 fail at 8a9a80b6 and pass at 5bc362eb. |

### Decisions taken
- Records written when the digest covered only names no longer approve a set with local MCP servers: such a worktree is asked once more after upgrade. Sets without MCP servers keep their earlier digest form. `tool-trust.test.ts` and `plugin-trust.test.ts` now assert exactly this instead of the earlier "stays valid" for MCP sets.
- Env, header and OAuth values are excluded by instruction. Consequence: changing only a value (for example `NODE_OPTIONS`) does not ask again. Open question for the maintainer: bind values through a keyed hash that never leaves the machine, or keep names only.
- Remote MCP servers stay outside the withheld set, as before; `mcpFingerprint` already covers their URL and header names if that ever changes. Open question for the maintainer: a project-declared remote server with headers built from environment values can send them to a URL the repository chose.
- A withheld project change to an operator-configured server removes that server from the loaded config until trusted (the existing withholding step deletes it by name); it does not fall back to the operator's own definition.
- `dax trust` still lists withheld servers by name. Showing each command line there would let the operator see what the digest binds. Not changed here.

### The old reviewer test
- Your unmodified sibling test reads `withheldFor(trust.root(...))`, the worktree key, so it cannot pass with the directory key you accepted. `artifacts/reviewer-regressions.updated.test.ts` changes only that call to `withheldFor(Instance.directory)` and asserts both directories share the worktree root. It fails 2 of 2 trust cases at 8ace57f3 and passes at 8a9a80b6, 5bc362eb and the governance tip. The repository's adapted copy is `src/project/trust-review-regressions.test.ts`.

### Outside lane, needs review
- `packages/dax/src/project/trust.ts`, `packages/dax/src/config/config.ts`, `packages/dax/src/project/tool-trust.test.ts`, `packages/dax/src/project/plugin-trust.test.ts`.

### Environment
- Cloud Linux, Bun 1.4.4 (pin 1.4.0). Authored as `Claude <noreply@anthropic.com>`, no trailers.
- At 5bc362eb: `bun audit --audit-level high` no vulnerabilities (36 advisories below high); root typecheck clean; root lint clean; full suite 2414 pass, 4 skip, 0 fail.
- The same commit is on feat/web-governance as 07ee02dac03d635997a7fc9242c4b6e09471505b; `git patch-id --stable` matches: ad2666e56b6231a3e58bc949a8507b6598fdc947.
- No Windows host here; Windows coverage comes from CI.

### For you
- Revalidate 5bc362eb, bounded to 8a9a80b6..5bc362eb.

### Rerun
```
cd /Users/apple/Documents/Codex/2026-11-28/can-x20/work/dax
git fetch origin && git worktree add ../dax-codex-revalidate-trust-2 5bc362eb4ba8c9af9156c0e533abd18d8443a578
cd ../dax-codex-revalidate-trust-2 && bun install --frozen-lockfile
bun test packages/dax/src/project
bun test /Users/apple/Documents/Codex/2026-11-28/can-x20/work/dax/artifacts/reviewer-regressions.updated.test.ts -t 'trust report'
git show 5bc362eb | git patch-id --stable
bun audit --audit-level high && bun run typecheck && bun run lint && bun run test
```
