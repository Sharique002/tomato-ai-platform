import { z } from "zod";

export const RefundResolutionOutcomeSchema = z.enum([
  "refund_recommended",
  "partial_refund_recommended",
  "replacement_recommended",
  "information_required",
  "escalation_required",
  "denied_ineligible"
]);
export type RefundResolutionOutcome = z.infer<typeof RefundResolutionOutcomeSchema>;

export const RefundEligibilityStatusSchema = z.enum([
  "eligible",
  "partially_eligible",
  "ineligible",
  "insufficient_evidence",
  "pending_review"
]);
export type RefundEligibilityStatus = z.infer<typeof RefundEligibilityStatusSchema>;

export const RefundIssueTypeSchema = z.enum([
  "damaged_product",
  "wrong_item",
  "late_or_missing",
  "changed_mind",
  "duplicate_request",
  "policy_conflict",
  "insufficient_evidence",
  "high_risk",
  "unknown"
]);
export type RefundIssueType = z.infer<typeof RefundIssueTypeSchema>;

export const RefundResolutionSchema = z.object({
  ticket_id: z.string().min(1).max(128),
  order_id: z.string().min(1).max(64).nullable(),
  resolution: RefundResolutionOutcomeSchema,
  eligibility: RefundEligibilityStatusSchema,
  refund_amount: z.number().finite().nonnegative(),
  currency: z.literal("INR"),
  policy_reference: z.string().min(1).max(128),
  explanation: z.string().min(1).max(2000),
  requires_human_approval: z.boolean(),
  next_action: z.string().min(1).max(500)
});
export type RefundResolution = z.infer<typeof RefundResolutionSchema>;

export const RefundDraftStatusSchema = z.enum([
  "pending_human_approval",
  "approved",
  "rejected"
]);
export type RefundDraftStatus = z.infer<typeof RefundDraftStatusSchema>;

export const RefundDraftSchema = z.object({
  draft_id: z.string().uuid(),
  idempotency_key: z.string().min(1).max(200),
  ticket_id: z.string().min(1).max(128),
  order_id: z.string().min(1).max(64),
  resolution: RefundResolutionOutcomeSchema,
  refund_amount: z.number().finite().nonnegative(),
  currency: z.literal("INR"),
  policy_reference: z.string().min(1).max(128),
  status: RefundDraftStatusSchema,
  simulated: z.literal(true),
  created_at: z.string(),
  decided_at: z.string().nullable(),
  decided_by: z.string().nullable(),
  decision_note: z.string().nullable()
});
export type RefundDraft = z.infer<typeof RefundDraftSchema>;

export const RefundResolveRequestSchema = z.object({
  customer_message: z.string().min(1).max(4000),
  order_id: z.string().min(1).max(64).optional(),
  evidence_provided: z.boolean().optional(),
  prefer_replacement: z.boolean().optional(),
  requested_item_ids: z.array(z.string().min(1).max(64)).max(20).optional(),
  idempotency_key: z.string().min(1).max(200).optional(),
  prompt_name: z.string().min(1).max(128).optional(),
  model: z.string().min(1).max(128).optional()
});
export type RefundResolveRequest = z.infer<typeof RefundResolveRequestSchema>;

export const RefundApprovalRequestSchema = z.object({
  reviewer: z.string().min(1).max(128),
  note: z.string().max(500).optional()
});
export type RefundApprovalRequest = z.infer<typeof RefundApprovalRequestSchema>;

/**
 * JSON Schema passed to Tomato AI gateway `response_format: { type: "json_schema" }`
 * (strictly local, zero `$ref`, safe against ReDoS).
 */
export const REFUND_RESOLUTION_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "ticket_id",
    "order_id",
    "resolution",
    "eligibility",
    "refund_amount",
    "currency",
    "policy_reference",
    "explanation",
    "requires_human_approval",
    "next_action"
  ],
  properties: {
    ticket_id: { type: "string", minLength: 1, maxLength: 128 },
    order_id: { type: ["string", "null"], maxLength: 64 },
    resolution: {
      type: "string",
      enum: [
        "refund_recommended",
        "partial_refund_recommended",
        "replacement_recommended",
        "information_required",
        "escalation_required",
        "denied_ineligible"
      ]
    },
    eligibility: {
      type: "string",
      enum: [
        "eligible",
        "partially_eligible",
        "ineligible",
        "insufficient_evidence",
        "pending_review"
      ]
    },
    refund_amount: { type: "number", minimum: 0 },
    currency: { type: "string", const: "INR" },
    policy_reference: { type: "string", minLength: 1, maxLength: 128 },
    explanation: { type: "string", minLength: 1, maxLength: 2000 },
    requires_human_approval: { type: "boolean" },
    next_action: { type: "string", minLength: 1, maxLength: 500 }
  }
};
