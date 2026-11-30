import { AUTHORITY_PATHS } from "@/capability/authority-paths"
import { z } from "zod"
import { CheckResult } from "@/sdlc/check-types"
import { EvidenceReceipt } from "@/sdlc/evidence-receipt"
import { MutationReceiptSchema } from "@/sdlc/mutation-receipt"
import { ApprovalContextSchema, ApprovalSourceSchema } from "@/approval/approval-types"
import { ScopedEnvelopeFields, validateSourceReferences, type JournalEventReference } from "./scope-envelope"
import { ProjectFactApprovalSubjectSchema } from "./project-fact-approval"
import { ContractGrantApprovalSubjectSchema, GrantAskSubjectSchema } from "./contract-grant-approval"

const closed = <Shape extends z.ZodRawShape>(shape: Shape) => z.object(shape).strict()

const CompletionProofSchema = closed({
  decision: z.enum(["pass", "fail"]),
  failedChecks: z.array(z.string()),
  verificationExecuted: z.boolean(),
  receiptIds: z.array(z.string()),
  artifactChecks: z.boolean(),
  expectedOutputChecks: z.boolean(),
  expectedOutputTypesSatisfied: z.array(z.string()),
  expectedOutputTypesMissing: z.array(z.string()),
  scopeChecks: z.boolean(),
  sensitivePathApprovalChecks: z.boolean(),
  checkedAt: z.string(),
})

// Early verification events persisted only the receipt identity. Current
// producers persist the complete v1 attestation. Both are closed historical
// contracts; partial or augmented receipts are corruption, not compatibility.
const VerificationReceiptSchema = z.union([EvidenceReceipt, closed({ receiptId: z.string() })])

// The first mutation producer persisted only references and paths. Keep that
// legitimate historical shape readable. Native execution persists the full
// diff-committed receipt and the invocation window in which DAX observed it.
const GitObjectId = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/)

const MutationRecordedPayloadSchema = z.union([
  closed({
    receiptIds: z.array(z.string()),
    changedPaths: z.array(z.string()),
    /**
     * Worker runs: the base commit and the captured tree the patch was rendered
     * from, pinned under refs/dax/runs/<runId>/ before approval is requested.
     * Absent in runs recorded before capture was pinned.
     */
    snapshot: closed({ baseCommit: GitObjectId, tree: GitObjectId }).optional(),
  }),
  closed({
    basis: z.literal("native_snapshot_diff_v1"),
    receipt: MutationReceiptSchema,
    observationWindowInvocationIds: z.array(z.string().min(1)).min(1),
  }).superRefine((payload, ctx) => {
    if (payload.receipt.changedPaths.length === 0) {
      ctx.addIssue({ code: "custom", path: ["receipt", "changedPaths"], message: "must record an observed change" })
    }
    if (new Set(payload.observationWindowInvocationIds).size !== payload.observationWindowInvocationIds.length) {
      ctx.addIssue({
        code: "custom",
        path: ["observationWindowInvocationIds"],
        message: "must not contain duplicates",
      })
    }
  }),
])

const Sha256DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/)

const CanonicalCommitmentSchema = {
  canonicalization: z.literal("sorted-json-v1"),
  digest: Sha256DigestSchema,
  redactedPreview: z.string().min(1).max(8_192),
  truncated: z.boolean(),
}

/**
 * A commitment to validated tool input without making the append-only run log
 * a raw-input store. `sorted-json-v1` recursively sorts object keys, omits
 * undefined object members, preserves array order, and hashes the UTF-8 JSON.
 * The digest is computed from the unredacted validated input; only the bounded
 * preview is redacted, and `truncated` describes that preview.
 */
export const CanonicalInvocationInputSchema = closed({
  basis: z.literal("validated_tool_input"),
  ...CanonicalCommitmentSchema,
})

/**
 * A commitment to the validated DAX transport result before model-facing
 * truncation. Tool-domain validation necessarily precedes this boundary.
 */
export const CanonicalToolResultSchema = closed({
  basis: z.literal("validated_dax_result_pre_truncation"),
  ...CanonicalCommitmentSchema,
})

export const NativeExecutorSchema = closed({
  kind: z.enum(["builtin", "plugin", "mcp"]),
  id: z.string().min(1),
})

const ToolInvocationRecordedPayloadSchema = closed({
  invocationId: z.string().min(1),
  toolId: z.string().min(1),
  input: CanonicalInvocationInputSchema,
  contractId: z.string().min(1),
  executor: NativeExecutorSchema,
  originTurnId: z.string().min(1).optional(),
  workflowStepId: z.string().min(1).optional(),
  parentInvocationId: z.string().min(1).optional(),
  ordinal: z.number().int().nonnegative().optional(),
  retryOfInvocationId: z.string().min(1).optional(),
})

const PolicyDispositionSchema = z.enum(["allowed", "denied", "approval_required", "not_evaluated"])

const AuthorizationRecordedPayloadSchema = closed({
  invocationId: z.string().min(1),
  finalDisposition: z.enum(["allowed", "denied"]),
  contractDisposition: z.enum(["allowed", "denied"]),
  runtimeGuardDisposition: PolicyDispositionSchema,
  permissionDisposition: PolicyDispositionSchema,
  approvalIds: z.array(z.string().min(1)),
  reasonCodes: z.array(z.string().min(1)),
}).superRefine((authorization, ctx) => {
  const policyDispositions = [authorization.runtimeGuardDisposition, authorization.permissionDisposition]
  const approvalRequired = policyDispositions.includes("approval_required")
  const directDenial = authorization.contractDisposition === "denied" || policyDispositions.includes("denied")

  if (new Set(authorization.approvalIds).size !== authorization.approvalIds.length) {
    ctx.addIssue({ code: "custom", path: ["approvalIds"], message: "must not contain duplicates" })
  }
  if (new Set(authorization.reasonCodes).size !== authorization.reasonCodes.length) {
    ctx.addIssue({ code: "custom", path: ["reasonCodes"], message: "must not contain duplicates" })
  }
  if (approvalRequired !== authorization.approvalIds.length > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["approvalIds"],
      message: "must identify resolved approvals exactly when a policy disposition required approval",
    })
  }

  if (authorization.finalDisposition === "allowed") {
    if (
      authorization.contractDisposition !== "allowed" ||
      policyDispositions.some((disposition) => disposition === "denied" || disposition === "not_evaluated")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["finalDisposition"],
        message: "allowed requires every policy component to have allowed or resolved approval-required disposition",
      })
    }
    return
  }

  if (!directDenial && !approvalRequired) {
    ctx.addIssue({
      code: "custom",
      path: ["finalDisposition"],
      message: "denied requires a denied policy component or a rejected required approval",
    })
  }
  if (authorization.reasonCodes.length === 0) {
    ctx.addIssue({ code: "custom", path: ["reasonCodes"], message: "denied authorization requires a stable reason" })
  }
})

/**
 * What the shared capability lookup concluded about one action, written beside
 * it. RECORD ONLY: `enforcement` is a fixed literal so this can never be read as
 * an authorization. The decision that was enforced is `authorization_recorded`.
 * A record here neither permits nor prevents anything, on write or on replay.
 */
const Sha256Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/)

/** One implementation binding as published and as verified at activation. */
const GrantBindingProofSchema = closed({
  subject: z.string().min(1),
  attestation: z.enum(["exact", "external"]),
  digest: Sha256Digest,
  /** The approved grant's decision, so replay can tell an `allow` grant from an `ask` one. */
  decision: z.enum(["allow", "ask"]),
  /** A delegation grant's agents, sorted. */
  agents: z.array(z.string().min(1)).optional(),
})

/**
 * The journal's proof that one reviewed revision was published: who approved
 * it, what the approval committed to, and every binding it carries. Replay
 * checks it against the request and the resolution in this same log.
 */
const GrantReviewPublishedPayloadSchema = closed({
  revision: z.number().int().positive(),
  approvalId: z.string().min(1),
  approvedBy: z.string().refine((value) => value.trim().length > 0, "an approval names its approver"),
  proposalDigest: Sha256Digest,
  contractId: z.string().min(1),
  contractDigest: Sha256Digest,
  bindings: z.array(GrantBindingProofSchema),
})

/** The bindings found unchanged when the published revision was activated for execution. */
const GrantReviewActivatedPayloadSchema = closed({
  revision: z.number().int().positive(),
  contractDigest: Sha256Digest,
  bindings: z.array(GrantBindingProofSchema),
})

const CapabilityResolutionRecordedPayloadSchema = closed({
  /** The action this is about: a native invocation ID, or an operator action's call ID. */
  subjectId: z.string().min(1),
  /**
   * `record_only` for every run that is not an activated reviewed run, and
   * never read as authority. `enforced` only under an activation recorded in
   * this log, which the resolution names.
   */
  enforcement: z.enum(["record_only", "enforced"]),
  activation: closed({ revision: z.number().int().positive(), contractDigest: Sha256Digest }).optional(),
  /** The grant subject the decision matched, for an enforced resolution that matched one. */
  grantSubject: z.string().min(1).optional(),
  /**
   * For an MCP tool matched by its source, the server and the server's own tool
   * name, so replay can re-mint the identity and prove the grant's server
   * covers it. This retains, in the run journal, the configured server name
   * and the tool name the server listed. Neither is guaranteed to be public;
   * both are kept only for a resolution matched by a source grant.
   */
  source: closed({ server: z.string().min(1), name: z.string().min(1) }).optional(),
  /**
   * For an `ask` grant, what satisfied it: the operator's approval of this
   * very action, or an earlier approval remembered for exactly this tuple.
   */
  askSatisfiedBy: closed({ approvalId: z.string().min(1), remembered: z.boolean() }).optional(),
  /** For a delegation grant, the agent the child is started as, checked on replay against the grant's agents. */
  delegatedAgent: z.string().min(1).optional(),
  path: z.enum(AUTHORITY_PATHS),
  initiator: z.enum(["model", "operator", "system"]),
  /** The selected executor's source-qualified identity. Absent for an executor with no descriptor. */
  capabilityId: z.string().min(1).optional(),
  enrolled: z.boolean(),
  basis: z.enum(["v2_grant", "v1_contract", "no_contract"]),
  contractId: z.string().min(1).optional(),
  decision: z.enum(["allow", "ask", "deny"]),
  reasonCode: z.string().min(1).optional(),
  grantScope: z.enum(["run", "filesystem", "delegation"]).optional(),
}).superRefine((resolution, ctx) => {
  if (resolution.enrolled !== (resolution.capabilityId !== undefined)) {
    ctx.addIssue({
      code: "custom",
      path: ["capabilityId"],
      message: "is present exactly when the executor is enrolled",
    })
  }
  if (resolution.decision === "deny" && resolution.reasonCode === undefined) {
    ctx.addIssue({ code: "custom", path: ["reasonCode"], message: "a denial requires a stable reason" })
  }
  if ((resolution.grantScope !== undefined) !== (resolution.basis === "v2_grant" && resolution.decision !== "deny")) {
    ctx.addIssue({ code: "custom", path: ["grantScope"], message: "is present exactly when a grant matched" })
  }
  if ((resolution.basis === "no_contract") !== (resolution.contractId === undefined)) {
    ctx.addIssue({ code: "custom", path: ["contractId"], message: "is present exactly when a contract governed" })
  }
  if ((resolution.enforcement === "enforced") !== (resolution.activation !== undefined)) {
    ctx.addIssue({
      code: "custom",
      path: ["activation"],
      message: "is present exactly when the resolution is enforced",
    })
  }
  if (resolution.enforcement === "enforced" && resolution.basis !== "v2_grant") {
    ctx.addIssue({ code: "custom", path: ["basis"], message: "only a reviewed contract is enforced" })
  }
  if (resolution.grantSubject !== undefined && resolution.enforcement !== "enforced") {
    ctx.addIssue({ code: "custom", path: ["grantSubject"], message: "is recorded only for an enforced resolution" })
  }
  if (resolution.delegatedAgent !== undefined && resolution.grantScope !== "delegation") {
    ctx.addIssue({ code: "custom", path: ["delegatedAgent"], message: "is recorded only under a delegation grant" })
  }
  if (resolution.askSatisfiedBy !== undefined && resolution.decision !== "ask") {
    ctx.addIssue({ code: "custom", path: ["askSatisfiedBy"], message: "is recorded only for an ask decision" })
  }
  if (resolution.source !== undefined && !resolution.grantSubject?.startsWith("mcp_source:tool:")) {
    ctx.addIssue({ code: "custom", path: ["source"], message: "is recorded only for a tool matched by its source" })
  }
})

const ExecutionFailureSchema = closed({
  code: z.string().min(1),
  message: z.string(),
  retryable: z.boolean(),
})

const ExecutionCancellationSchema = closed({
  code: z.string().min(1),
  message: z.string(),
})

const ToolResultRecordedPayloadSchema = z.discriminatedUnion("status", [
  closed({
    invocationId: z.string().min(1),
    status: z.literal("completed"),
    result: CanonicalToolResultSchema,
  }),
  closed({
    invocationId: z.string().min(1),
    status: z.literal("failed"),
    failure: ExecutionFailureSchema,
  }),
  closed({
    invocationId: z.string().min(1),
    status: z.literal("cancelled"),
    cancellation: ExecutionCancellationSchema,
  }),
])

const DelegationRecordedPayloadSchema = closed({
  invocationId: z.string().min(1),
  parentSessionId: z.string().min(1),
  childSessionId: z.string().min(1),
  agent: z.string().min(1),
  mode: z.enum(["created", "resumed"]),
}).superRefine((payload, ctx) => {
  if (payload.parentSessionId === payload.childSessionId) {
    ctx.addIssue({
      code: "custom",
      path: ["childSessionId"],
      message: "must differ from parentSessionId",
    })
  }
})

const AssistantProducerScopeSchema = z.literal("session_processor_v1")

export const ASSISTANT_ERROR_CODES = [
  "aborted",
  "assistant_text_plugin_failed",
  "stream_exhausted_without_finish",
  "provider_api_error",
  "provider_timeout",
  "provider_or_processor_failed",
] as const
export type AssistantErrorCode = (typeof ASSISTANT_ERROR_CODES)[number]

const AssistantRecordingStartedPayloadSchema = closed({
  sessionId: z.string().min(1),
  scope: AssistantProducerScopeSchema,
  priorScopeHistory: z.enum(["none", "unavailable"]),
  copiedHistory: z.enum(["none", "excluded"]),
  sourceSessionId: z.string().min(1).optional(),
  cutoverMessageId: z.string().min(1).optional(),
}).superRefine((payload, ctx) => {
  if ((payload.copiedHistory === "excluded") !== Boolean(payload.sourceSessionId)) {
    ctx.addIssue({
      code: "custom",
      path: ["sourceSessionId"],
      message: "must identify the copied-history source exactly when copied history is excluded",
    })
  }
})

const AssistantMessageSourceSchema = z.discriminatedUnion("kind", [
  closed({ kind: z.literal("root") }),
  closed({
    kind: z.literal("derived"),
    parentSessionId: z.string().min(1).optional(),
  }),
  closed({
    kind: z.literal("task_delegated"),
    invocationId: z.string().min(1),
    delegationEventId: z.string().min(1),
    authorizationEventId: z.string().min(1),
    parentSessionId: z.string().min(1),
    agent: z.string().min(1),
    mode: z.enum(["created", "resumed"]),
  }),
])

const AssistantTextPartCommitmentSchema = closed({
  partId: z.string().min(1),
  ordinal: z.number().int().nonnegative(),
  attempt: z.number().int().positive(),
  finalization: z.enum(["finalized_post_plugin", "interrupted_before_text_end", "text_end_unfinalized"]),
  utf8Bytes: z.number().int().nonnegative(),
  digest: Sha256DigestSchema,
})

const AssistantMessageCommitmentSchema = closed({
  canonicalization: z.literal("assistant-visible-parts-v1"),
  digest: Sha256DigestSchema,
  partCount: z.number().int().nonnegative(),
  finalizedPartCount: z.number().int().nonnegative(),
  interruptedPartCount: z.number().int().nonnegative(),
  utf8Bytes: z.number().int().nonnegative(),
  parts: z.array(AssistantTextPartCommitmentSchema),
}).superRefine((commitment, ctx) => {
  if (commitment.partCount !== commitment.parts.length) {
    ctx.addIssue({ code: "custom", path: ["partCount"], message: "must equal parts.length" })
  }
  const finalized = commitment.parts.filter((part) => part.finalization === "finalized_post_plugin").length
  const interrupted = commitment.parts.length - finalized
  if (commitment.finalizedPartCount !== finalized) {
    ctx.addIssue({ code: "custom", path: ["finalizedPartCount"], message: "must match finalized parts" })
  }
  if (commitment.interruptedPartCount !== interrupted) {
    ctx.addIssue({ code: "custom", path: ["interruptedPartCount"], message: "must match interrupted parts" })
  }
  if (commitment.utf8Bytes !== commitment.parts.reduce((total, part) => total + part.utf8Bytes, 0)) {
    ctx.addIssue({ code: "custom", path: ["utf8Bytes"], message: "must equal the sum of part bytes" })
  }
})

const AssistantUsageSchema = closed({
  basis: z.literal("reported_finish_steps_only"),
  finishStepCount: z.number().int().nonnegative(),
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  reasoning: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
  cost: z.number().nonnegative(),
})

const PromptProducerScopeSchema = z.literal("session_processor_instructions_v1")

const PromptInstructionSourceKindSchema = z.enum([
  "agent_prompt",
  "provider_prompt",
  "environment",
  "project_convention",
  "instruction_file",
  "instruction_url",
  "user_system",
  "reflection_policy",
  "reflection_context",
  "plan_reminder",
  "queued_user_reminder",
  "compaction_prompt",
  "turn_limit",
  "provider_instructions",
  "tool_definition",
])

const PromptInstructionChannelSchema = z.enum(["system", "message", "provider_option", "tool"])
const PromptInstructionRoleSchema = z.enum(["system", "user", "assistant", "tool"])

const PromptSuppliedSourceSchema = closed({
  sourceId: z.string().min(1),
  kind: PromptInstructionSourceKindSchema,
  reference: z.string().min(1),
  channel: PromptInstructionChannelSchema,
  role: PromptInstructionRoleSchema.optional(),
  ordinal: z.number().int().nonnegative(),
  canonicalization: z.literal("sorted-json-v1"),
  digest: Sha256DigestSchema,
  utf8Bytes: z.number().int().nonnegative(),
})

const PromptEffectiveContributionSchema = closed({
  channel: PromptInstructionChannelSchema,
  role: PromptInstructionRoleSchema.optional(),
  ordinal: z.number().int().nonnegative(),
  canonicalization: z.literal("sorted-json-v1"),
  digest: Sha256DigestSchema,
  utf8Bytes: z.number().int().nonnegative(),
  origin: z.enum(["supplied", "transform_output"]),
  sourceIds: z.array(z.string().min(1)),
}).superRefine((contribution, ctx) => {
  if (contribution.origin === "supplied" && contribution.sourceIds.length === 0) {
    ctx.addIssue({ code: "custom", path: ["sourceIds"], message: "supplied content requires source identity" })
  }
  if (contribution.origin === "transform_output" && contribution.sourceIds.length > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["sourceIds"],
      message: "transform output must not imply that supplied sources survived",
    })
  }
})

const PromptCommitmentV1Schema = closed({
  canonicalization: z.literal("provider-adapter-instructions-v1"),
  digest: Sha256DigestSchema,
  suppliedCount: z.number().int().nonnegative(),
  effectiveCount: z.number().int().nonnegative(),
  supplied: z.array(PromptSuppliedSourceSchema),
  effective: z.array(PromptEffectiveContributionSchema),
}).superRefine((commitment, ctx) => {
  if (commitment.suppliedCount !== commitment.supplied.length) {
    ctx.addIssue({ code: "custom", path: ["suppliedCount"], message: "must equal supplied.length" })
  }
  if (commitment.effectiveCount !== commitment.effective.length) {
    ctx.addIssue({ code: "custom", path: ["effectiveCount"], message: "must equal effective.length" })
  }
  const sourceIds = commitment.supplied.map((source) => source.sourceId)
  if (new Set(sourceIds).size !== sourceIds.length) {
    ctx.addIssue({ code: "custom", path: ["supplied"], message: "source ids must be unique" })
  }
  if (commitment.supplied.some((source, index) => source.ordinal !== index)) {
    ctx.addIssue({ code: "custom", path: ["supplied"], message: "source ordinals must be contiguous" })
  }
  if (commitment.effective.some((entry, index) => entry.ordinal !== index)) {
    ctx.addIssue({ code: "custom", path: ["effective"], message: "effective ordinals must be contiguous" })
  }
  const known = new Set(sourceIds)
  if (commitment.effective.some((entry) => entry.sourceIds.some((sourceId) => !known.has(sourceId)))) {
    ctx.addIssue({
      code: "custom",
      path: ["effective"],
      message: "effective source ids must reference supplied sources",
    })
  }
})

const ProviderInputAtomLocationSchema = z.discriminatedUnion("kind", [
  closed({ kind: z.literal("message_envelope"), message: z.number().int().nonnegative() }),
  closed({
    kind: z.literal("message_content"),
    message: z.number().int().nonnegative(),
    part: z.number().int().nonnegative(),
  }),
  closed({ kind: z.literal("tool"), index: z.number().int().nonnegative() }),
  closed({ kind: z.literal("provider_instruction"), index: z.number().int().nonnegative() }),
])

const ProviderInputAtomSchema = closed({
  ordinal: z.number().int().nonnegative(),
  location: ProviderInputAtomLocationSchema,
  owner: z.enum(["instruction", "context"]),
  kind: z.enum([
    "message_envelope",
    "text",
    "reasoning",
    "file",
    "image",
    "tool_call",
    "tool_result",
    "content",
    "tool_definition",
    "provider_instruction",
    "other",
  ]),
  role: PromptInstructionRoleSchema.optional(),
  origin: z.enum(["source_exact", "dax_derived", "transform_output"]),
  sourceOrdinals: z.array(z.number().int().nonnegative()),
  canonicalization: z.literal("provider-semantic-atom-v1"),
  digest: Sha256DigestSchema,
  canonicalBytes: z.number().int().nonnegative(),
})

const ProviderInputPartitionSummarySchema = closed({
  canonicalization: z.literal("provider-semantic-input-v1"),
  digest: Sha256DigestSchema,
  atomCount: z.number().int().nonnegative(),
  instructionAtomOrdinals: z.array(z.number().int().nonnegative()),
  contextAtomOrdinals: z.array(z.number().int().nonnegative()),
})

const PromptCommitmentV2Schema = closed({
  canonicalization: z.literal("provider-adapter-instructions-v2"),
  digest: Sha256DigestSchema,
  suppliedCount: z.number().int().nonnegative(),
  effectiveCount: z.number().int().nonnegative(),
  supplied: z.array(PromptSuppliedSourceSchema),
  effective: z.array(PromptEffectiveContributionSchema),
  partition: ProviderInputPartitionSummarySchema,
}).superRefine((commitment, ctx) => {
  if (commitment.suppliedCount !== commitment.supplied.length) {
    ctx.addIssue({ code: "custom", path: ["suppliedCount"], message: "must equal supplied.length" })
  }
  if (commitment.effectiveCount !== commitment.effective.length) {
    ctx.addIssue({ code: "custom", path: ["effectiveCount"], message: "must equal effective.length" })
  }
  const sourceIds = commitment.supplied.map((source) => source.sourceId)
  if (new Set(sourceIds).size !== sourceIds.length) {
    ctx.addIssue({ code: "custom", path: ["supplied"], message: "source ids must be unique" })
  }
  if (commitment.supplied.some((source, index) => source.ordinal !== index)) {
    ctx.addIssue({ code: "custom", path: ["supplied"], message: "source ordinals must be contiguous" })
  }
  if (commitment.effective.some((entry, index) => entry.ordinal !== index)) {
    ctx.addIssue({ code: "custom", path: ["effective"], message: "effective ordinals must be contiguous" })
  }
  const known = new Set(sourceIds)
  if (commitment.effective.some((entry) => entry.sourceIds.some((sourceId) => !known.has(sourceId)))) {
    ctx.addIssue({
      code: "custom",
      path: ["effective"],
      message: "effective source ids must reference supplied sources",
    })
  }
})

const PromptCommitmentSchema = z.union([PromptCommitmentV1Schema, PromptCommitmentV2Schema])

const ProviderInputPartitionSchema = ProviderInputPartitionSummarySchema.extend({
  atoms: z.array(ProviderInputAtomSchema),
}).superRefine((partition, ctx) => {
  if (partition.atomCount !== partition.atoms.length) {
    ctx.addIssue({ code: "custom", path: ["atomCount"], message: "must equal atoms.length" })
  }
  if (partition.atoms.some((atom, index) => atom.ordinal !== index)) {
    ctx.addIssue({ code: "custom", path: ["atoms"], message: "atom ordinals must be contiguous" })
  }
})

const PromptDispatchSettlementSchema = closed({
  count: z.number().int().nonnegative(),
  finalEventId: z.string().min(1).nullable(),
}).superRefine((dispatch, ctx) => {
  if ((dispatch.count === 0) !== (dispatch.finalEventId === null)) {
    ctx.addIssue({
      code: "custom",
      path: ["finalEventId"],
      message: "must be null exactly when no provider dispatch was recorded",
    })
  }
})

const ContextDispatchSettlementSchema = PromptDispatchSettlementSchema

const CompactionPrefixSchema = closed({
  canonicalization: z.literal("ordered-message-ids-v1"),
  digest: Sha256DigestSchema,
  messageIds: z.array(z.string().min(1)).min(1),
}).superRefine((prefix, ctx) => {
  if (new Set(prefix.messageIds).size !== prefix.messageIds.length) {
    ctx.addIssue({ code: "custom", path: ["messageIds"], message: "message ids must be unique" })
  }
})

const AssistantMessageRecordedPayloadSchema = z.discriminatedUnion("phase", [
  closed({
    phase: z.literal("opened"),
    scope: AssistantProducerScopeSchema,
    messageId: z.string().min(1),
    sessionId: z.string().min(1),
    parentMessageId: z.string().min(1),
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    agent: z.string().min(1),
    summary: z.boolean(),
    source: AssistantMessageSourceSchema,
  }),
  closed({
    phase: z.literal("settled"),
    scope: AssistantProducerScopeSchema,
    messageId: z.string().min(1),
    sessionId: z.string().min(1),
    status: z.enum(["completed", "failed", "cancelled"]),
    finishReason: z.string().min(1).optional(),
    errorCode: z.enum(ASSISTANT_ERROR_CODES).optional(),
    attemptCount: z.number().int().positive(),
    usage: AssistantUsageSchema,
    text: AssistantMessageCommitmentSchema,
    reasoningPartCount: z.number().int().nonnegative(),
    reasoningUtf8Bytes: z.number().int().nonnegative(),
    promptDispatch: PromptDispatchSettlementSchema.optional(),
    contextDispatch: ContextDispatchSettlementSchema.optional(),
  }).superRefine((payload, ctx) => {
    if (payload.status === "completed" && !payload.finishReason) {
      ctx.addIssue({ code: "custom", path: ["finishReason"], message: "completed settlement requires a finish reason" })
    }
    if (payload.status === "completed" && payload.errorCode) {
      ctx.addIssue({ code: "custom", path: ["errorCode"], message: "completed settlement cannot carry an error code" })
    }
    if (payload.status !== "completed" && !payload.errorCode) {
      ctx.addIssue({ code: "custom", path: ["errorCode"], message: "unsuccessful settlement requires a stable code" })
    }
    if (payload.status !== "completed" && payload.finishReason) {
      ctx.addIssue({
        code: "custom",
        path: ["finishReason"],
        message: "unsuccessful settlement cannot carry a finish reason",
      })
    }
    if (payload.status === "completed" && payload.promptDispatch && payload.promptDispatch.count === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["promptDispatch", "count"],
        message: "completed settlement requires a provider dispatch",
      })
    }
  }),
])

/**
 * The closed canonical event vocabulary and each event's durable payload are
 * one runtime contract. This is deliberately the source of truth for both
 * storage reads and the TypeScript payload union: adding a type requires
 * declaring what its persisted evidence actually contains.
 */
// Each variant is strict at the top level on purpose. The envelope schemas join
// these variants with a strict envelope through .and(). Since zod 4.6 an
// intersection rejects an unknown top-level field only when both sides are
// strict, so a loose variant here would let undeclared envelope fields through.
const RunEventVariants = [
  z.strictObject({
    type: z.literal("contract_compiled"),
    payload: closed({
      contractId: z.string(),
      verificationRequired: z.boolean().optional(),
      guardEnforcementMode: z.enum(["warn", "enforce"]).optional(),
      /** Creation intent only; it grants no executable authority. */
      grantReviewIntent: z.literal("reviewed_grants").optional(),
    }),
  }),
  z.strictObject({ type: z.literal("execution_queued"), payload: z.object({}).strict() }),
  z.strictObject({ type: z.literal("workflow_started"), payload: z.object({}).strict() }),
  z.strictObject({ type: z.literal("tool_invocation_recorded"), payload: ToolInvocationRecordedPayloadSchema }),
  z.strictObject({ type: z.literal("authorization_recorded"), payload: AuthorizationRecordedPayloadSchema }),
  z.strictObject({
    type: z.literal("capability_resolution_recorded"),
    payload: CapabilityResolutionRecordedPayloadSchema,
  }),
  z.strictObject({ type: z.literal("grant_review_published"), payload: GrantReviewPublishedPayloadSchema }),
  z.strictObject({ type: z.literal("grant_review_activated"), payload: GrantReviewActivatedPayloadSchema }),
  z.strictObject({
    type: z.literal("grant_ask_remembered"),
    payload: closed({ approvalId: z.string().min(1), subject: GrantAskSubjectSchema }),
  }),
  z.strictObject({ type: z.literal("delegation_recorded"), payload: DelegationRecordedPayloadSchema }),
  z.strictObject({ type: z.literal("assistant_recording_started"), payload: AssistantRecordingStartedPayloadSchema }),
  z.strictObject({ type: z.literal("assistant_message_recorded"), payload: AssistantMessageRecordedPayloadSchema }),
  z.strictObject({
    type: z.literal("compaction_recording_started"),
    payload: closed({
      scope: z.literal("session_compaction_replacement_v1"),
      sessionId: z.string().min(1),
      cutoverMarkerId: z.string().min(1),
      priorScopeHistory: z.enum(["none", "unavailable"]),
      copiedHistory: z.enum(["none", "excluded"]),
      sourceSessionId: z.string().min(1).optional(),
    }),
  }),
  z.strictObject({
    type: z.literal("compaction_attempt_bound"),
    payload: closed({
      scope: z.literal("session_compaction_replacement_v1"),
      sessionId: z.string().min(1),
      markerMessageId: z.string().min(1),
      summaryMessageId: z.string().min(1),
      previousReplacementEventId: z.string().min(1).nullable(),
      prefix: CompactionPrefixSchema,
    }),
  }),
  z.strictObject({
    type: z.literal("compaction_attempt_closed"),
    payload: closed({
      scope: z.literal("session_compaction_replacement_v1"),
      sessionId: z.string().min(1),
      attemptEventId: z.string().min(1),
      summaryMessageId: z.string().min(1),
      summarySettlementEventId: z.string().min(1),
      reason: z.enum(["failed", "cancelled", "finish_not_stop", "empty_summary"]),
    }),
  }),
  z.strictObject({
    type: z.literal("compaction_replacement_recorded"),
    payload: closed({
      scope: z.literal("session_compaction_replacement_v1"),
      sessionId: z.string().min(1),
      attemptEventId: z.string().min(1),
      markerMessageId: z.string().min(1),
      summaryMessageId: z.string().min(1),
      previousReplacementEventId: z.string().min(1).nullable(),
      prefixDigest: Sha256DigestSchema,
      summarySettlementEventId: z.string().min(1),
      promptEventId: z.string().min(1),
      contextEventId: z.string().min(1),
      contextPartitionDigest: Sha256DigestSchema,
      summaryDigest: Sha256DigestSchema,
    }),
  }),
  z.strictObject({
    type: z.literal("prompt_recording_started"),
    payload: closed({
      sessionId: z.string().min(1),
      scope: PromptProducerScopeSchema,
      priorScopeHistory: z.enum(["none", "unavailable"]),
      copiedHistory: z.enum(["none", "excluded"]),
      sourceSessionId: z.string().min(1).optional(),
      cutoverMessageId: z.string().min(1),
    }).superRefine((payload, ctx) => {
      if ((payload.copiedHistory === "excluded") !== Boolean(payload.sourceSessionId)) {
        ctx.addIssue({
          code: "custom",
          path: ["sourceSessionId"],
          message: "must identify copied-history source exactly when copied history is excluded",
        })
      }
    }),
  }),
  z.strictObject({
    type: z.literal("prompt_contribution_recorded"),
    payload: closed({
      scope: PromptProducerScopeSchema,
      sessionId: z.string().min(1),
      messageId: z.string().min(1),
      providerId: z.string().min(1),
      modelId: z.string().min(1),
      dispatchOrdinal: z.number().int().positive(),
      commitment: PromptCommitmentSchema,
    }),
  }),
  z.strictObject({
    type: z.literal("context_recording_started"),
    payload: closed({
      sessionId: z.string().min(1),
      scope: z.literal("session_processor_context_v1"),
      priorScopeHistory: z.enum(["none", "unavailable"]),
      copiedHistory: z.enum(["none", "excluded"]),
      sourceSessionId: z.string().min(1).optional(),
      cutoverMessageId: z.string().min(1),
    }).superRefine((payload, ctx) => {
      if ((payload.copiedHistory === "excluded") !== Boolean(payload.sourceSessionId)) {
        ctx.addIssue({
          code: "custom",
          path: ["sourceSessionId"],
          message: "must identify copied-history source exactly when copied history is excluded",
        })
      }
    }),
  }),
  z.strictObject({
    type: z.literal("context_contribution_recorded"),
    payload: closed({
      scope: z.literal("session_processor_context_v1"),
      sessionId: z.string().min(1),
      messageId: z.string().min(1),
      providerId: z.string().min(1),
      modelId: z.string().min(1),
      dispatchOrdinal: z.number().int().positive(),
      promptEventId: z.string().min(1),
      partition: ProviderInputPartitionSchema,
    }),
  }),
  z.strictObject({ type: z.literal("tool_result_recorded"), payload: ToolResultRecordedPayloadSchema }),
  z.strictObject({
    type: z.literal("approval_requested"),
    payload: closed({
      approvalId: z.string().min(1),
      approvalType: z.string().min(1),
      risk: z.string().min(1),
      title: z.string().optional(),
      reason: z.string().optional(),
      expectedConsequence: z.string().optional(),
      stepId: z.string().nullable().optional(),
      context: ApprovalContextSchema.strict().optional(),
      source: ApprovalSourceSchema.optional(),
      projectFactSubject: ProjectFactApprovalSubjectSchema.optional(),
      contractGrantSubject: ContractGrantApprovalSubjectSchema.optional(),
      grantAskSubject: GrantAskSubjectSchema.optional(),
      /** A grant ask's deadline; replay refuses an approval of it recorded later. */
      expiresAt: z.string().datetime().optional(),
    }),
  }),
  z.strictObject({
    type: z.literal("approval_resolved"),
    payload: closed({
      approvalId: z.string().min(1),
      decision: z.enum(["approved", "rejected", "expired", "cancelled"]),
      actor: z.string().nullable().optional(),
      comment: z.string().optional(),
      resolvedAt: z.string().optional(),
      supersededByApprovalId: z.string().min(1).optional(),
    }),
  }),
  z.strictObject({
    type: z.literal("step_added"),
    payload: closed({
      stepId: z.string(),
      title: z.string(),
      stepType: z.enum(["proposed", "executed", "approved", "rejected"]),
    }),
  }),
  z.strictObject({ type: z.literal("step_started"), payload: closed({ stepId: z.string() }) }),
  z.strictObject({
    type: z.literal("step_completed"),
    payload: closed({ stepId: z.string(), outputs: z.array(z.string()) }),
  }),
  z.strictObject({
    type: z.literal("step_failed"),
    payload: closed({ stepId: z.string(), error: closed({ code: z.string(), message: z.string() }) }),
  }),
  z.strictObject({
    type: z.literal("artifact_created"),
    payload: closed({ artifactId: z.string(), artifactType: z.string() }),
  }),
  z.strictObject({
    type: z.literal("draft_created"),
    payload: closed({ draftId: z.string(), type: z.string(), content: z.string(), targetPath: z.string().optional() }),
  }),
  z.strictObject({
    type: z.literal("trust_updated"),
    payload: closed({
      trust: z
        .strictObject({
          posture: z.enum(["low", "guarded", "moderate", "strong"]),
          score: z.number().nullable(),
          blocked: z.boolean(),
          reasons: z.array(z.string()),
        })
        .nullable(),
    }),
  }),
  z.strictObject({
    type: z.literal("run_failed"),
    payload: closed({ error: closed({ code: z.string(), message: z.string(), retryable: z.boolean() }) }),
  }),
  z.strictObject({
    type: z.literal("run_completed"),
    payload: closed({ completionProof: CompletionProofSchema.optional() }),
  }),
  z.strictObject({
    type: z.literal("workflow_completed"),
    payload: closed({ completionProof: CompletionProofSchema.optional() }),
  }),
  z.strictObject({ type: z.literal("approval_denied"), payload: z.object({}).strict() }),
  z.strictObject({ type: z.literal("approval_required"), payload: z.object({}).strict() }),
  z.strictObject({ type: z.literal("approval_resumed"), payload: z.object({}).strict() }),
  z.strictObject({
    type: z.literal("provider_pressure_updated"),
    payload: closed({
      lane: z.string().optional(),
      throttles: z.number(),
      inFlight: z.number(),
      queueLength: z.number(),
    }),
  }),
  z.strictObject({
    type: z.literal("contract_refined"),
    payload: closed({
      writeScope: z.array(z.string()),
      forbiddenPaths: z.array(z.string()),
      verification: z.array(z.string()),
      provenance: z.record(z.string(), z.string()),
    }),
  }),
  z.strictObject({
    type: z.literal("worker_sandbox_recorded"),
    payload: closed({
      provider: z.string(),
      providerId: z.string().optional(),
      filesystem: z.literal("checkout-write-only"),
      network: z.enum(["full", "localhost-only", "none"]),
      reapedDescendants: z.boolean().optional(),
      egress: z.enum(["filtered", "unconfined"]).optional(),
      egressEnforcement: z.enum(["cooperative-proxy", "none"]).optional(),
      egressAllowHosts: z.array(z.string()).optional(),
    }),
  }),
  z.strictObject({
    type: z.literal("worker_egress_denied"),
    payload: closed({ providerId: z.string(), hosts: z.array(z.string()) }),
  }),
  z.strictObject({
    type: z.literal("mutation_recorded"),
    payload: MutationRecordedPayloadSchema,
  }),
  z.strictObject({ type: z.literal("execution_started"), payload: z.object({}).strict() }),
  z.strictObject({ type: z.literal("plan_quality_gate"), payload: closed({ reason: z.string().optional() }) }),
  z.strictObject({ type: z.literal("signoff_requested"), payload: z.object({}).strict() }),
  z.strictObject({ type: z.literal("signoff_received"), payload: closed({ decision: z.string().optional() }) }),
  z.strictObject({
    type: z.literal("workflow_signed_off"),
    payload: closed({ completionProof: CompletionProofSchema.optional() }),
  }),
  z.strictObject({
    type: z.literal("workflow_rejected"),
    payload: closed({ completionProof: CompletionProofSchema.optional() }),
  }),
  z.strictObject({
    type: z.literal("workflow_expired"),
    payload: closed({ completionProof: CompletionProofSchema.optional() }),
  }),
  z.strictObject({
    type: z.literal("workflow_failed"),
    payload: closed({ error: closed({ code: z.string(), message: z.string() }).optional() }),
  }),
  z.strictObject({
    type: z.literal("verification_recorded"),
    payload: closed({
      status: z.enum(["passed", "failed"]),
      receipts: z.array(VerificationReceiptSchema),
      checks: z.array(CheckResult.strict()),
    }),
  }),
] as const

export const RunEventPayloadSchema = z.discriminatedUnion("type", RunEventVariants)
export type RunEventPayload = z.infer<typeof RunEventPayloadSchema>
export type RunEventType = RunEventPayload["type"]
export const RUN_EVENT_TYPES = RunEventVariants.map((variant) => variant.shape.type.value) as RunEventType[]

export function isRunEventType(type: string): type is RunEventType {
  return RUN_EVENT_TYPES.includes(type as RunEventType)
}

type RunEventEnvelopeBase = {
  eventId: string
  runId: string
  seq: number
  type: RunEventType
  payload: unknown
  occurredAt: string
  causationId?: string
  correlationId?: string
  commandId?: string
}

/** Historical v1 records remain readable as run-owned by their validated log location. */
export type RunEventEnvelope = RunEventEnvelopeBase &
  (
    | { schemaVersion: "v1"; scopeType?: never; scopeId?: never; sourceRefs?: never }
    | { schemaVersion: "v2"; scopeType: "run"; scopeId: string; sourceRefs?: JournalEventReference[] }
  )

/**
 * At the storage boundary the envelope and the event payload are parsed as a
 * single discriminated object. A known event with the wrong payload therefore
 * fails just as closedly as an unknown event type.
 */
const RunEventEnvelopeBaseSchema = z
  .object({
    eventId: z.string().min(1),
    runId: z.string().min(1),
    seq: z.number().int().nonnegative(),
    occurredAt: z.string().min(1),
    causationId: z.string().optional(),
    correlationId: z.string().optional(),
    commandId: z.string().optional(),
    type: z.string(),
    payload: z.unknown(),
  })
  .strict()

export const RunEventEnvelopeSchema = z
  .discriminatedUnion("schemaVersion", [
    RunEventEnvelopeBaseSchema.extend({ schemaVersion: z.literal("v1") }),
    RunEventEnvelopeBaseSchema.extend({
      schemaVersion: z.literal("v2"),
      scopeType: z.literal("run"),
      scopeId: ScopedEnvelopeFields.scopeId,
      sourceRefs: ScopedEnvelopeFields.sourceRefs,
    }),
  ])
  .and(RunEventPayloadSchema)
  .superRefine((event, ctx) => {
    if (event.schemaVersion === "v2") {
      if (event.scopeId !== event.runId) {
        ctx.addIssue({ code: "custom", path: ["scopeId"], message: "must equal runId for run-owned events" })
      }
      const referenceError = validateSourceReferences(event)
      if (referenceError) ctx.addIssue({ code: "custom", path: ["sourceRefs"], message: referenceError })
    }
    if (
      event.type === "authorization_recorded" ||
      event.type === "delegation_recorded" ||
      event.type === "assistant_message_recorded" ||
      event.type === "prompt_contribution_recorded" ||
      event.type === "context_contribution_recorded" ||
      event.type === "tool_result_recorded"
    ) {
      const correlationId =
        event.type === "assistant_message_recorded" ||
        event.type === "prompt_contribution_recorded" ||
        event.type === "context_contribution_recorded"
          ? event.payload.messageId
          : event.payload.invocationId
      if (event.correlationId !== correlationId) {
        ctx.addIssue({
          code: "custom",
          path: ["correlationId"],
          message: `must equal the payload identity for ${event.type}`,
        })
      }
    }
    if (
      (event.type === "delegation_recorded" ||
        event.type === "assistant_message_recorded" ||
        event.type === "prompt_recording_started" ||
        event.type === "prompt_contribution_recorded" ||
        event.type === "context_recording_started" ||
        event.type === "context_contribution_recorded" ||
        event.type === "tool_result_recorded") &&
      !event.causationId
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["causationId"],
        message: `must reference the governing prior event for ${event.type}`,
      })
    }
    if (event.type === "assistant_recording_started" && event.correlationId !== event.payload.sessionId) {
      ctx.addIssue({
        code: "custom",
        path: ["correlationId"],
        message: "must equal payload.sessionId for assistant_recording_started",
      })
    }
    if (event.type === "prompt_recording_started" && event.correlationId !== event.payload.sessionId) {
      ctx.addIssue({
        code: "custom",
        path: ["correlationId"],
        message: "must equal payload.sessionId for prompt_recording_started",
      })
    }
    if (event.type === "context_recording_started" && event.correlationId !== event.payload.sessionId) {
      ctx.addIssue({
        code: "custom",
        path: ["correlationId"],
        message: "must equal payload.sessionId for context_recording_started",
      })
    }
  })

let eventCounter = 0

export function createEvent(runId: string, seq: number, type: RunEventType, payload: unknown): RunEventEnvelope {
  return {
    // slice(2, 11) on a base36 counter returned "" until the counter reached
    // 1296, so every event minted in the same millisecond shared an id.
    eventId: `evt_${Date.now()}_${(eventCounter++).toString(36).padStart(6, "0")}`,
    runId,
    seq,
    type,
    payload,
    occurredAt: new Date().toISOString(),
    schemaVersion: "v1",
  }
}

/**
 * Validate a log read from storage, naming the position that failed so the raw
 * artifact can be found. Refuses rather than repairs: a partially readable
 * audit record is worse than an unreadable one, because it looks complete.
 */
export function parseRunEventLog(runId: string, events: unknown[]): RunEventEnvelope[] {
  const parsed = events.map((event, index) => {
    const result = RunEventEnvelopeSchema.safeParse(event)
    if (!result.success) {
      throw new Error(
        `Run ${runId} has a malformed event at position ${index}: ${result.error.issues
          .map((issue) => `${issue.path.join(".") || "<root>"} ${issue.message}`)
          .join("; ")}. Refusing to project an unreadable log.`,
      )
    }
    return result.data as RunEventEnvelope
  })
  const version = parsed[0]?.schemaVersion
  for (const event of parsed) {
    if (event.schemaVersion !== version) {
      throw new Error(
        `Run ${runId} has mixed envelope versions at seq ${event.seq}. Refusing to project an ambiguous cutover.`,
      )
    }
  }
  return parsed
}
