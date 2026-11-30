import type { RunInspectorReadResultV1 } from "../run-inspector-projection"
import { createBrowserSafe, type BrowserSafe } from "./browser-safe.review"

// Shapes the canonical inspector projection for the browser. Only fields the
// Inspector tab shows leave the server, and the whole result passes through
// the shared browser-safe step: no credentials and no absolute paths.

/** The shared browser-safe step in its strictest form, for callers without a request. */
export function redactAllForBrowser<T>(value: T, env?: NodeJS.ProcessEnv): T {
  return createBrowserSafe({ audience: "public", projectRoots: [], env }).deep(value)
}

const words = (value: string) => value.replaceAll("_", " ")

function list(values: string[], omittedCount = 0) {
  return { values, omittedCount }
}

export function presentInspector(result: RunInspectorReadResultV1, safe: BrowserSafe) {
  if (result.kind !== "canonical") return { kind: result.kind, reason: result.reason }
  const contract = result.contract
  const invocations = result.durableAuthorization.items
  const authorization = !invocations.length
    ? "Not recorded"
    : invocations.some((item) => !item.authorization)
      ? "Pending"
      : invocations.some((item) => item.authorization?.finalDisposition === "denied")
        ? "Denied"
        : "Allowed"
  const results = invocations.flatMap((item) => (item.result ? [words(item.result.status)] : []))
  const verification = result.verificationEvidence
  const proof = result.completion.genericCompletionProof
  const presented = {
    kind: "inspector" as const,
    runId: result.runId,
    authority: { sequence: result.authority.eventSequence, status: words(result.canonicalStatus) },
    intent: {
      text: result.invocationIntent.intent,
      workflow: `${words(contract.workflowClass)}, ${words(contract.executionMode)}, ${contract.riskLevel} risk`,
      timeoutMs: contract.timeoutMs,
      approvalPolicy: words(contract.approvalPolicy.mode),
      verificationRequired: contract.limits.postconditions.verificationRequired,
      expectedOutputs: list(
        result.invocationIntent.expectedOutputs.map((output) => output.description || output.type),
        result.invocationIntent.expectedOutputsOmittedCount,
      ),
      allowedTools: list(contract.toolAllowlist, contract.toolAllowlistOmittedCount),
      blockedTools: list(contract.toolBlocklist, contract.toolBlocklistOmittedCount),
      networkAllowlist: contract.limits.egress.filter
        ? contract.limits.egress.allowHosts
        : { values: [], omittedCount: 0, unfiltered: true },
      forbiddenActions: list(
        [
          ...contract.limits.sensitivity.forbiddenPatterns.values,
          ...contract.limits.scope.avoidAreas.values.map((area) => `Avoid ${area}`),
        ],
        contract.limits.sensitivity.forbiddenPatterns.omittedCount + contract.limits.scope.avoidAreas.omittedCount,
      ),
    },
    evidence: [
      { label: "Intent", value: "Recorded", ok: true },
      { label: "Authorization", value: authorization, ok: authorization !== "Denied" && authorization !== "Pending" },
      { label: "Execution result", value: results.length ? results.join(", ") : "Not recorded", ok: true },
      {
        label: "Changes",
        value: result.mutationEvidence.receiptCount
          ? `${result.mutationEvidence.receiptCount} receipt(s), ${result.mutationEvidence.changedPathCount} path(s)`
          : result.mutationEvidence.changedPathCount
            ? `${result.mutationEvidence.changedPathCount} path(s), no receipt`
            : "Not observed",
        ok: true,
      },
      {
        label: "Verification",
        value: verification.satisfied
          ? "Satisfied"
          : verification.required
            ? "Required, not satisfied"
            : "Not required",
        ok: verification.satisfied || !verification.required,
      },
      {
        label: "Completion",
        value: proof ? `Proof ${words(proof.decision)}` : "Not proven",
        ok: proof?.decision === "pass" && !result.completion.integrityWarning,
      },
      {
        label: "Worker sandbox",
        value: result.workerEvidence.sandbox
          ? `${result.workerEvidence.sandbox.provider}, network ${words(result.workerEvidence.sandbox.network)}`
          : "No sandbox evidence",
        ok: Boolean(result.workerEvidence.sandbox),
      },
      {
        label: "Blocked network requests",
        value: String(result.workerEvidence.egressDenialCount),
        ok: true,
      },
    ],
    approvals: result.approvals.map((approval) => ({
      type: words(approval.type),
      title: approval.title,
      status: approval.status,
      risk: approval.risk,
      requestedAt: approval.requestedAt,
      decidedAt: approval.decidedAt,
      decidedBy: approval.decidedBy,
      comment: approval.comment,
      command: approval.context?.command,
      tool: approval.context?.toolName,
    })),
    invocations: invocations.map((item) => ({
      tool: item.toolId,
      status: !item.authorization
        ? "awaiting authorization"
        : item.authorization.finalDisposition === "denied"
          ? "denied, not run"
          : item.result
            ? words(item.result.status)
            : "authorized, result unknown",
      input: item.inputCommitment?.redactedPreview,
    })),
    invocationsOmittedCount: result.durableAuthorization.omittedCount,
    timeline: result.chronology.items.map((item) => ({
      sequence: item.sequence,
      occurredAt: item.occurredAt,
      category: item.category,
      event: words(item.eventType),
      disposition: item.disposition ? words(item.disposition) : undefined,
    })),
    timelineOmittedCount: result.chronology.omittedCount,
    uncertainty: [
      ...result.uncertainty.map((entry) => entry.detail ?? words(entry.code)),
      ...(result.completion.integrityWarning ? [words(result.completion.integrityWarning)] : []),
    ],
  }
  // Learn named secrets from the whole projection, which holds evidence (check
  // output, for one) that the presented read-out leaves out.
  return safe.deep(presented, result)
}
