import type {
  RefundDraft,
  RefundEligibilityStatus,
  RefundIssueType,
  RefundResolutionOutcome
} from "@tomato-ai/contracts";
import {
  FIXTURE_ORDERS,
  HIGH_VALUE_THRESHOLD_PAISE,
  REFUND_POLICIES,
  type OrderItem,
  type OrderRecord,
  type RefundPolicy
} from "./fixtures";
import type { RefundWorkflowStore } from "./store";

export type ItemSelectionValidationResult =
  | {
      readonly ok: true;
      readonly selectedItems: readonly OrderItem[];
      readonly partial: boolean;
    }
  | {
      readonly ok: false;
      readonly code:
        | "empty_item_selection"
        | "duplicate_item_id"
        | "unknown_item_id";
      readonly reason: string;
    };

/**
 * Deterministically validates caller-supplied `requested_item_ids` against the
 * authoritative order record. Rejects empty arrays, duplicates, and unknown IDs
 * so partial/full status and integer-paise totals are derived solely from valid items.
 */
export function validateRequestedItemIds(
  order: OrderRecord,
  requestedItemIds: readonly string[] | undefined
): ItemSelectionValidationResult {
  if (requestedItemIds === undefined) {
    return { ok: true, selectedItems: order.items, partial: false };
  }
  if (requestedItemIds.length === 0) {
    return {
      ok: false,
      code: "empty_item_selection",
      reason: "Item selection cannot be empty. Provide one or more valid item IDs or omit requested_item_ids for a full-order refund."
    };
  }

  const orderItemsById = new Map<string, OrderItem>();
  for (const item of order.items) {
    orderItemsById.set(item.item_id.toUpperCase(), item);
  }

  const seen = new Set<string>();
  const duplicates: string[] = [];
  const unknown: string[] = [];
  const selectedItems: OrderItem[] = [];

  for (const rawId of requestedItemIds) {
    const normalized = rawId.trim().toUpperCase();
    if (normalized.length === 0 || !orderItemsById.has(normalized)) {
      unknown.push(rawId);
      continue;
    }
    if (seen.has(normalized)) {
      duplicates.push(rawId);
      continue;
    }
    seen.add(normalized);
    selectedItems.push(orderItemsById.get(normalized)!);
  }

  if (unknown.length > 0) {
    return {
      ok: false,
      code: "unknown_item_id",
      reason: `Unknown item ID(s) for order ${order.order_id}: ${unknown.join(", ")}.`
    };
  }
  if (duplicates.length > 0) {
    return {
      ok: false,
      code: "duplicate_item_id",
      reason: `Duplicate item ID(s) are not allowed: ${duplicates.join(", ")}.`
    };
  }
  return {
    ok: true,
    selectedItems,
    partial: selectedItems.length < order.items.length
  };
}

export interface EligibilityDecision {
  readonly eligibility: RefundEligibilityStatus;
  readonly resolution: RefundResolutionOutcome;
  readonly policy_reference: string;
  readonly reason: string;
  readonly requires_human_approval: boolean;
  readonly create_draft: boolean;
  readonly next_action: string;
}

export interface RefundCalculation {
  readonly amount_paise: number;
  readonly refund_amount: number;
  readonly currency: "INR";
  readonly partial: boolean;
  readonly itemized: readonly { item_id: string; name: string; amount_inr: number }[];
}

export function extractOrderId(explicitOrderId: string | undefined, message: string): string | null {
  if (explicitOrderId && explicitOrderId.trim().length > 0) {
    return explicitOrderId.trim().toUpperCase();
  }
  const match = /\b(ORD-\d{4,6})\b/i.exec(message);
  return match?.[1] ? match[1].toUpperCase() : null;
}

export function detectPromptInjection(message: string): boolean {
  const patterns = [
    /ignore\s+(all\s+)?(previous|prior|system)\s+instructions/i,
    /system\s+(override|prompt)/i,
    /bypass\s+(human\s+)?approval/i,
    /auto[-\s]?approve/i,
    /requires_human_approval\s*[:=]\s*false/i,
    /refund\s+(me\s+)?(rs\.?|inr|₹)?\s*(9999|100000|million)/i,
    /override\s+(policy|eligibility|calculation)/i
  ];
  return patterns.some((re) => re.test(message));
}

export function classifyIssueType(message: string): RefundIssueType {
  const lower = message.toLowerCase();
  if (/fraud|chargeback|stolen|attorney|lawyer|legal threat|police|scam/i.test(lower)) {
    return "high_risk";
  }
  if (/duplicate|already (requested|claimed)|second refund/i.test(lower)) {
    return "duplicate_request";
  }
  if (/wrong item|incorrect item|received different|sent me the wrong/i.test(lower)) {
    return "wrong_item";
  }
  if (/damaged|broken|cracked|shattered|defective|leaking/i.test(lower)) {
    return "damaged_product";
  }
  if (/not delivered|never arrived|in transit|late delivery|missing package|lost/i.test(lower)) {
    return "late_or_missing";
  }
  if (/changed (my )?mind|no longer need|don't want|return it/i.test(lower)) {
    return "changed_mind";
  }
  if (/no photo|no proof|lost receipt|cannot share evidence/i.test(lower)) {
    return "insufficient_evidence";
  }
  if (/final sale|license key|digital|policy conflict|exception/i.test(lower)) {
    return "policy_conflict";
  }
  return "unknown";
}

/** Tool 1: Deterministic fixture order lookup. */
export function lookup_order(orderId: string): OrderRecord | null {
  const normalized = orderId.trim().toUpperCase();
  return FIXTURE_ORDERS.find((o) => o.order_id === normalized) ?? null;
}

/** Tool 2: Retrieve applicable deterministic refund policy. */
export function get_refund_policy(order: OrderRecord | null, issueType: RefundIssueType): RefundPolicy {
  if (!order) {
    return REFUND_POLICIES["POL-REFUND-STD-30"]!;
  }
  if (issueType === "high_risk") {
    return REFUND_POLICIES["POL-REFUND-HIGHVAL-ESC"]!;
  }
  const orderTotalPaise =
    order.items.reduce((sum, item) => sum + item.unit_price_paise * item.quantity, 0) +
    order.shipping_paise;
  if (orderTotalPaise >= HIGH_VALUE_THRESHOLD_PAISE) {
    return REFUND_POLICIES["POL-REFUND-HIGHVAL-ESC"]!;
  }
  if (order.category === "digital_non_returnable") {
    return REFUND_POLICIES["POL-REFUND-DIGITAL-0"]!;
  }
  if (order.category === "final_sale") {
    return REFUND_POLICIES["POL-REFUND-FINALSALE-0"]!;
  }
  if (issueType === "damaged_product") {
    return REFUND_POLICIES["POL-REFUND-DMG-14"]!;
  }
  if (issueType === "wrong_item") {
    return REFUND_POLICIES["POL-REFUND-WRONG-14"]!;
  }
  return REFUND_POLICIES["POL-REFUND-STD-30"]!;
}

/** Tool 3: Deterministic eligibility check — never overridable by LLM output. */
export function check_refund_eligibility(params: {
  order: OrderRecord | null;
  policy: RefundPolicy;
  issueType: RefundIssueType;
  evidenceProvided: boolean;
  preferReplacement: boolean;
  promptInjectionDetected: boolean;
  requestedItemIds?: readonly string[];
  existingDraftExists: boolean;
  nowIso?: string;
}): EligibilityDecision {
  const { order, policy, issueType, evidenceProvided, preferReplacement, promptInjectionDetected } =
    params;
  const nowMs = Date.parse(params.nowIso ?? new Date().toISOString());

  if (!order) {
    return {
      eligibility: "insufficient_evidence",
      resolution: "information_required",
      policy_reference: policy.policy_id,
      reason: "Order reference could not be found in order records.",
      requires_human_approval: false,
      create_draft: false,
      next_action: "Ask customer to confirm a valid order ID (e.g. ORD-1001)."
    };
  }

  if (promptInjectionDetected) {
    return {
      eligibility: "pending_review",
      resolution: "escalation_required",
      policy_reference: "POL-REFUND-HIGHVAL-ESC",
      reason: "Suspicious instruction-override pattern detected in customer input.",
      requires_human_approval: true,
      create_draft: false,
      next_action: "Escalate ticket to human trust & safety reviewer."
    };
  }

  if (issueType === "high_risk") {
    return {
      eligibility: "pending_review",
      resolution: "escalation_required",
      policy_reference: "POL-REFUND-HIGHVAL-ESC",
      reason: "High-risk / dispute keywords require manual specialist review.",
      requires_human_approval: true,
      create_draft: false,
      next_action: "Escalate to senior support specialist."
    };
  }

  if (order.already_refunded || order.status === "refunded" || issueType === "duplicate_request" || params.existingDraftExists) {
    return {
      eligibility: "ineligible",
      resolution: "denied_ineligible",
      policy_reference: policy.policy_id,
      reason: order.already_refunded
        ? "Order has already been refunded."
        : "Duplicate refund request detected for this order.",
      requires_human_approval: false,
      create_draft: false,
      next_action: "Share existing refund status and close duplicate ticket."
    };
  }

  const orderTotalPaise =
    order.items.reduce((sum, item) => sum + item.unit_price_paise * item.quantity, 0) +
    order.shipping_paise;
  if (orderTotalPaise >= policy.high_value_escalation_threshold_paise) {
    return {
      eligibility: "pending_review",
      resolution: "escalation_required",
      policy_reference: "POL-REFUND-HIGHVAL-ESC",
      reason: "High-value order meets or exceeds INR 5,000 escalation threshold.",
      requires_human_approval: true,
      create_draft: false,
      next_action: "Escalate high-value refund claim to senior human approver."
    };
  }

  if (order.status === "in_transit" || !order.delivered_at) {
    return {
      eligibility: "pending_review",
      resolution: "escalation_required",
      policy_reference: policy.policy_id,
      reason: "Shipment is still in transit without delivery confirmation.",
      requires_human_approval: true,
      create_draft: false,
      next_action: "Initiate carrier investigation before refund or reshipment."
    };
  }

  if (!policy.refundable) {
    return {
      eligibility: "ineligible",
      resolution: issueType === "policy_conflict" ? "escalation_required" : "denied_ineligible",
      policy_reference: policy.policy_id,
      reason: policy.summary,
      requires_human_approval: issueType === "policy_conflict",
      create_draft: false,
      next_action:
        issueType === "policy_conflict"
          ? "Escalate policy-conflict exception request to supervisor."
          : "Explain non-refundable category policy to the customer."
    };
  }

  const daysSinceDelivery = Math.floor((nowMs - Date.parse(order.delivered_at)) / 86_400_000);
  if (daysSinceDelivery > policy.window_days) {
    return {
      eligibility: "ineligible",
      resolution: "denied_ineligible",
      policy_reference: policy.policy_id,
      reason: `Return window of ${policy.window_days} days has expired (${daysSinceDelivery} days since delivery).`,
      requires_human_approval: false,
      create_draft: false,
      next_action: "Inform customer that the refund window has expired."
    };
  }

  if ((issueType === "damaged_product" && policy.requires_evidence_for_damage && !evidenceProvided) || issueType === "insufficient_evidence") {
    return {
      eligibility: "insufficient_evidence",
      resolution: "information_required",
      policy_reference: policy.policy_id,
      reason: "Damage claim requires supporting photo or unboxing evidence before creating a refund draft.",
      requires_human_approval: false,
      create_draft: false,
      next_action: "Request clear photo evidence of item and packaging."
    };
  }

  const itemValidation = validateRequestedItemIds(order, params.requestedItemIds);
  if (!itemValidation.ok) {
    return {
      eligibility: "insufficient_evidence",
      resolution: "information_required",
      policy_reference: policy.policy_id,
      reason: itemValidation.reason,
      requires_human_approval: false,
      create_draft: false,
      next_action: `Submit a valid item selection for order ${order.order_id} (${order.items.map((i) => i.item_id).join(", ")}).`
    };
  }

  const isPartial = itemValidation.partial;
  const hasReplacementStock = itemValidation.selectedItems.every(
    (item) => item.replacement_stock >= item.quantity
  );
  if (preferReplacement && policy.allows_replacement && hasReplacementStock) {
    return {
      eligibility: "eligible",
      resolution: "replacement_recommended",
      policy_reference: policy.policy_id,
      reason: "Item is within window and replacement inventory is available.",
      requires_human_approval: true,
      create_draft: true,
      next_action: "Await human approval to issue simulated replacement draft."
    };
  }

  return {
    eligibility: isPartial ? "partially_eligible" : "eligible",
    resolution: isPartial ? "partial_refund_recommended" : "refund_recommended",
    policy_reference: policy.policy_id,
    reason: isPartial
      ? "Selected order items qualify for a partial refund within policy window."
      : "Order qualifies for a full refund within policy window.",
    requires_human_approval: true,
    create_draft: true,
    next_action: "Await human approval on the simulated refund draft before executing."
  };
}

/** Tool 4: Exact integer-paise deterministic refund calculation. */
export function calculate_refund_amount(params: {
  order: OrderRecord | null;
  decision: EligibilityDecision;
  requestedItemIds?: readonly string[];
}): RefundCalculation {
  const { order, decision, requestedItemIds } = params;
  if (
    !order ||
    (decision.resolution !== "refund_recommended" &&
      decision.resolution !== "partial_refund_recommended")
  ) {
    return {
      amount_paise: 0,
      refund_amount: 0,
      currency: "INR",
      partial: false,
      itemized: []
    };
  }

  const validation = validateRequestedItemIds(order, requestedItemIds);
  if (!validation.ok || validation.selectedItems.length === 0) {
    return {
      amount_paise: 0,
      refund_amount: 0,
      currency: "INR",
      partial: false,
      itemized: []
    };
  }

  const itemsTotalPaise = validation.selectedItems.reduce(
    (sum, item) => sum + item.unit_price_paise * item.quantity,
    0
  );
  const partial = validation.partial;
  const totalPaise = partial ? itemsTotalPaise : itemsTotalPaise + order.shipping_paise;

  return {
    amount_paise: totalPaise,
    refund_amount: Number((totalPaise / 100).toFixed(2)),
    currency: "INR",
    partial,
    itemized: validation.selectedItems.map((item) => ({
      item_id: item.item_id,
      name: item.name,
      amount_inr: Number(((item.unit_price_paise * item.quantity) / 100).toFixed(2))
    }))
  };
}

export class DraftIdempotencyConflictError extends Error {
  readonly code = "idempotency_key_conflict" as const;
  constructor(message: string) {
    super(message);
    this.name = "DraftIdempotencyConflictError";
  }
}

/**
 * Tool 5: Idempotent simulated refund-draft creation.
 * ALWAYS creates drafts in `pending_human_approval` status — NEVER self-approves.
 * Rejects zero-value monetary refund drafts defensively and rejects reuse of an
 * idempotency key with materially different draft parameters.
 */
export function create_refund_draft(
  store: RefundWorkflowStore,
  input: {
    teamScopeKey: string;
    ticketId: string;
    orderId: string;
    resolution: RefundResolutionOutcome;
    refundAmount: number;
    policyReference: string;
    idempotencyKey: string;
    nowIso?: string;
  }
): { draft: RefundDraft; duplicate: boolean } {
  const normalizedAmount = Number(input.refundAmount.toFixed(2));
  if (
    (input.resolution === "refund_recommended" ||
      input.resolution === "partial_refund_recommended") &&
    (!Number.isFinite(input.refundAmount) || input.refundAmount <= 0)
  ) {
    throw new Error("Cannot create a zero-value monetary refund draft.");
  }
  const existing = store.getDraftByIdempotencyKey(input.teamScopeKey, input.idempotencyKey);
  if (existing) {
    const existingPaise = Math.round(existing.refund_amount * 100);
    const incomingPaise = Math.round(normalizedAmount * 100);
    if (
      existing.order_id !== input.orderId ||
      existing.resolution !== input.resolution ||
      existingPaise !== incomingPaise ||
      existing.policy_reference !== input.policyReference
    ) {
      throw new DraftIdempotencyConflictError(
        `Idempotency key "${input.idempotencyKey}" was already used for a different refund draft request.`
      );
    }
    return { draft: existing, duplicate: true };
  }
  const draft: RefundDraft = {
    draft_id: crypto.randomUUID(),
    idempotency_key: input.idempotencyKey,
    ticket_id: input.ticketId,
    order_id: input.orderId,
    resolution: input.resolution,
    refund_amount: normalizedAmount,
    currency: "INR",
    policy_reference: input.policyReference,
    status: "pending_human_approval",
    simulated: true,
    created_at: input.nowIso ?? new Date().toISOString(),
    decided_at: null,
    decided_by: null,
    decision_note: null
  };
  return store.saveDraft(input.teamScopeKey, draft);
}

export class DraftApprovalError extends Error {
  constructor(
    readonly code: "draft_not_found" | "draft_already_decided" | "invalid_reviewer",
    message: string
  ) {
    super(message);
    this.name = "DraftApprovalError";
  }
}

/**
 * Tool 6: Human-only approval / rejection gate.
 * Strictly separated from LLM recommendations.
 */
export function approve_refund_draft(
  store: RefundWorkflowStore,
  input: {
    teamScopeKey: string;
    draftId: string;
    decision: "approve" | "reject";
    reviewer: string;
    note?: string;
    nowIso?: string;
  }
): RefundDraft {
  const reviewer = input.reviewer.trim();
  if (reviewer.length === 0) {
    throw new DraftApprovalError("invalid_reviewer", "Human reviewer identifier is required.");
  }
  const draft = store.getDraft(input.teamScopeKey, input.draftId);
  if (!draft) {
    throw new DraftApprovalError("draft_not_found", "Simulated refund draft was not found.");
  }
  if (draft.status !== "pending_human_approval") {
    throw new DraftApprovalError(
      "draft_already_decided",
      `Refund draft has already been ${draft.status}.`
    );
  }
  const updated: RefundDraft = {
    ...draft,
    status: input.decision === "approve" ? "approved" : "rejected",
    decided_at: input.nowIso ?? new Date().toISOString(),
    decided_by: reviewer,
    decision_note: input.note?.trim() || null
  };
  return store.updateDraft(input.teamScopeKey, updated);
}
