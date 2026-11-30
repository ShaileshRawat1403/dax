import { expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { compileWithRunId } from "@/execution/compiler"
import { ContractGuardian } from "@/execution/contract-guardian"
import { Instance } from "@/project/instance"
import { Session } from "@/session"
import { Storage } from "@/storage/storage"
import {
  addApprovalEvent,
  appendEventOnly,
  createEventAuthorityRun,
  transitionEventAuthority,
} from "@/state/events/event-transitions"
import { setLaunchDirectory } from "../directory-boundary"
import { configureTransport } from "../transport-security"
import { Server } from "../server"
import { createBrowserSafe } from "./browser-safe.review"

const envSecret = "fixture-env-secret-value-4815162342"
const secrets = [
  envSecret,
  "ghp_abcdefghijklmnopqrstuvwx",
  "hunter2",
  "abc.def.ghi",
  "MIIEowIBAAKCAQEA",
  "s3cr3t-api-value",
  "very-private-token",
]

test("browser redaction removes tokens, bearer values, URL credentials, env assignments and private keys", () => {
  const env = { DAX_FIXTURE_API_KEY: envSecret }
  const text = [
    `GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwx bun test`,
    `curl -H "Authorization: Bearer abc.def.ghi" https://example.invalid`,
    `DATABASE_URL=postgres://admin:hunter2@db.internal/app`,
    `printenv shows ${envSecret}`,
    `MY_SERVICE_KEY='s3cr3t-api-value' bun run deploy`,
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
  ].join("\n")
  const safe = createBrowserSafe({ audience: "public", projectRoots: [], home: "/home/fixture", env })
  const redacted = safe.text(text)
  for (const secret of secrets.slice(0, 6)) expect(redacted).not.toContain(secret)
  expect(redacted).toContain("bun test")
  expect(redacted).toContain("postgres://[REDACTED]@db.internal/app")
  expect(redacted).toContain("[REDACTED PRIVATE KEY]")
  expect(safe.text("src/token-store.ts changed")).toBe("src/token-store.ts changed")
})

test("the inspector read-out shows intent, limits, evidence, approvals and timeline without secrets", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "dax-web-inspector-")))
  const previousHome = process.env.DAX_TEST_HOME
  const previousSecret = process.env.DAX_FIXTURE_API_KEY
  process.env.DAX_TEST_HOME = root
  process.env.DAX_FIXTURE_API_KEY = envSecret
  const directory = path.join(root, "project")
  const other = path.join(root, "other")
  try {
    for (const location of [directory, other]) {
      await mkdir(location)
      expect(Bun.spawnSync(["git", "init", "--quiet", location]).exitCode).toBe(0)
      expect(
        Bun.spawnSync([
          "git",
          "-C",
          location,
          "-c",
          "user.name=T",
          "-c",
          "user.email=t@example.invalid",
          "commit",
          "--quiet",
          "--allow-empty",
          "-m",
          "init",
        ]).exitCode,
      ).toBe(0)
    }
    const seed = (location: string) =>
      Instance.provide({
        directory: location,
        async fn() {
          const run = await Session.create({ title: "Change retry attempts" })
          const { contract } = compileWithRunId(
            {
              request: {
                intent: { input: "Change retry attempts", repoPath: location },
                workflowHint: "worker_run",
                personaPreset: { personaId: "worker", providerHint: "worker:codex" },
              },
            },
            run.id,
          )
          await ContractGuardian.create(run.id, contract)
          await Storage.write(["run_meta", Instance.project.id, run.id], {
            sourceSystem: "cli",
            workflowClass: "worker_run",
          })
          await createEventAuthorityRun(run.id, contract.contractId)
          await transitionEventAuthority(run.id, "queued", "execution_queued", {})
          await transitionEventAuthority(run.id, "running", "execution_started", {})
          await appendEventOnly(run.id, "mutation_recorded", { receiptIds: [], changedPaths: ["src/token-store.ts"] })
          await appendEventOnly(run.id, "verification_recorded", {
            status: "failed",
            receipts: [],
            checks: [
              {
                id: "unit",
                kind: "test",
                label: "Unit tests",
                command: "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwx bun test",
                cwd: location,
                required: true,
                risk: "low",
                exitCode: 1,
                status: "failed",
                startedAt: "2026-11-29T10:00:00.000Z",
                finishedAt: "2026-11-29T10:00:01.000Z",
                durationMs: 1000,
                stdoutPreview: "connecting to postgres://admin:hunter2@db.internal/app",
                stderrPreview: `Authorization: Bearer abc.def.ghi\nkey ${envSecret}\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA`,
              },
            ],
          })
          await appendEventOnly(run.id, "draft_created", { draftId: "draft_x", type: "patch", content: "" })
          await addApprovalEvent(run.id, "apr_inspect", {
            approvalType: "patch_apply",
            title: "Approve governed worker changes",
            source: "workflow",
            context: { command: "MY_SERVICE_KEY='s3cr3t-api-value' bun run deploy" },
          })
          await appendEventOnly(run.id, "approval_resolved", {
            approvalId: "apr_inspect",
            decision: "rejected",
            actor: "cli-operator",
            comment: "rotate very-private-token first: token=very-private-token",
          })
          return run.id
        },
      })
    const runId = await seed(directory)
    const otherRunId = await seed(other)
    await setLaunchDirectory(directory)
    configureTransport({ hostname: "127.0.0.1", ports: [4096] })
    const app = Server.App()
    const read = (route: string) => app.request(`http://localhost:4096/review${route}`)

    const response = await read(`/runs/${runId}/inspector`)
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    const inspector = await response.json()
    expect(inspector).toMatchObject({
      kind: "inspector",
      runId,
      intent: {
        text: "Change retry attempts",
        allowedTools: { values: expect.any(Array) },
        blockedTools: { values: expect.any(Array) },
        networkAllowlist: expect.any(Object),
        expectedOutputs: expect.any(Object),
        forbiddenActions: expect.any(Object),
      },
      evidence: expect.arrayContaining([
        { label: "Verification", value: expect.any(String), ok: expect.any(Boolean) },
        { label: "Worker sandbox", value: "No sandbox evidence", ok: false },
      ]),
      approvals: [
        expect.objectContaining({
          status: "rejected",
          decidedBy: "cli-operator",
          command: expect.stringContaining("[REDACTED]"),
          comment: expect.stringContaining("[REDACTED]"),
        }),
      ],
      timeline: expect.arrayContaining([expect.objectContaining({ event: "verification recorded" })]),
    })
    const detail = await (await read(`/runs/${runId}`)).json()
    expect(detail.verification.checks[0].command).toBe("GITHUB_TOKEN=[REDACTED] bun test")
    for (const body of [JSON.stringify(inspector), JSON.stringify(detail)])
      for (const secret of secrets) expect(body).not.toContain(secret)

    expect((await read(`/runs/${otherRunId}/inspector`)).status).toBe(404)
    expect((await read(`/runs/not-a-run/inspector`)).status).toBe(404)
  } finally {
    await setLaunchDirectory(process.cwd())
    await Instance.disposeAll()
    if (previousHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = previousHome
    if (previousSecret === undefined) delete process.env.DAX_FIXTURE_API_KEY
    else process.env.DAX_FIXTURE_API_KEY = previousSecret
    await rm(root, { force: true, recursive: true })
  }
})
