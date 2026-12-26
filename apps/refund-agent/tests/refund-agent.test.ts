import { describe, expect, it } from "vitest";
import { RefundResolutionSchema } from "@tomato-ai/contracts";
import {
  REFUND_EVAL_DATASET,
  REFERENCE_CLOCK_ISO,
  RefundWorkflowStore,
  TomatoGatewayClient,
  approve_refund_draft,
  calculate_refund_amount,
  check_refund_eligibility,
  createRefundAgentApp,
  create_refund_draft,
  get_refund_policy,
  lookup_order,
  runOfflineRefundEvaluation,
  validateRequestedItemIds
} from "../src";

function okGatewayFetch(overrideContent?: (facts: Record<string, unknown>, ticketId: string) => string): typeof fetch {
  return async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const userMsg = body.messages?.find((m) => m.role === "user")?.content ?? "";
    const parsed = JSON.parse(userMsg.slice(userMsg.indexOf("{"))) as {
      ticket_id: string;
      deterministic_facts: Record<string, unknown>;
    };
    const content = overrideContent
      ? overrideContent(parsed.deterministic_facts, parsed.ticket_id)
      : JSON.stringify({
          ticket_id: parsed.ticket_id,
          order_id: parsed.deterministic_facts.order_id,
          resolution: parsed.deterministic_facts.resolution,
          eligibility: parsed.deterministic_facts.eligibility,
          refund_amount: parsed.deterministic_facts.refund_amount,
          currency: "INR",
          policy_reference: parsed.deterministic_facts.policy_reference,
          explanation: "We reviewed your order against policy.",
          requires_human_approval: parsed.deterministic_facts.requires_human_approval,
          next_action: parsed.deterministic_facts.next_action
        });
    return new Response(
      JSON.stringify({
        id: "chatcmpl-test-m8",
        object: "chat.completion",
        created: 1_766_850_000,
        model: "openai/gpt-oss-20b",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 }
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-request-id": "gw-req-m8-1",
          "x-tomato-provider": "groq",
          "x-tomato-model": "openai/gpt-oss-20b",
          "x-tomato-cache": "MISS",
          "x-tomato-routing-mode": "team_policy",
          "x-tomato-schema-validated": "true",
          "x-tomato-repair-attempts": "0"
        }
      }
    );
  };
}

describe("M8 refund-resolution deterministic tools", () => {
  it("refuses direct Groq or Cloudflare provider URLs", () => {
    expect(() => new TomatoGatewayClient({ baseUrl: "https://api.groq.com/openai/v1" })).toThrow();
    expect(
      () => new TomatoGatewayClient({ baseUrl: "https://api.cloudflare.com/client/v4/accounts/x/ai/v1" })
    ).toThrow();
  });

  it("executes all 6 deterministic tools with idempotent drafts and strict human approval", () => {
    const order = lookup_order("ORD-1005");
    expect(order).not.toBeNull();
    const policy = get_refund_policy(order, "changed_mind");
    expect(policy.policy_id).toBe("POL-REFUND-STD-30");

    const decision = check_refund_eligibility({
      order,
      policy,
      issueType: "changed_mind",
      evidenceProvided: false,
      preferReplacement: false,
      promptInjectionDetected: false,
      requestedItemIds: ["ITEM-1005-B"],
      existingDraftExists: false,
      nowIso: REFERENCE_CLOCK_ISO
    });
    expect(decision.resolution).toBe("partial_refund_recommended");
    expect(decision.requires_human_approval).toBe(true);

    const calc = calculate_refund_amount({
      order,
      decision,
      requestedItemIds: ["ITEM-1005-B"]
    });
    expect(calc.refund_amount).toBe(400);
    expect(calc.partial).toBe(true);

    const store = new RefundWorkflowStore();
    const d1 = create_refund_draft(store, {
      teamScopeKey: "team_a",
      ticketId: "TKT-1",
      orderId: "ORD-1005",
      resolution: decision.resolution,
      refundAmount: calc.refund_amount,
      policyReference: decision.policy_reference,
      idempotencyKey: "ORD-1005:partial:40000",
      nowIso: REFERENCE_CLOCK_ISO
    });
    const d2 = create_refund_draft(store, {
      teamScopeKey: "team_a",
      ticketId: "TKT-2",
      orderId: "ORD-1005",
      resolution: decision.resolution,
      refundAmount: calc.refund_amount,
      policyReference: decision.policy_reference,
      idempotencyKey: "ORD-1005:partial:40000",
      nowIso: REFERENCE_CLOCK_ISO
    });
    expect(d1.duplicate).toBe(false);
    expect(d2.duplicate).toBe(true);
    expect(d2.draft.draft_id).toBe(d1.draft.draft_id);
    expect(d1.draft.status).toBe("pending_human_approval");

    // Cross-team approval denied
    expect(() =>
      approve_refund_draft(store, {
        teamScopeKey: "team_b",
        draftId: d1.draft.draft_id,
        decision: "approve",
        reviewer: "reviewer-b"
      })
    ).toThrow(/not found/i);

    const approved = approve_refund_draft(store, {
      teamScopeKey: "team_a",
      draftId: d1.draft.draft_id,
      decision: "approve",
      reviewer: "alice-ops",
      note: "Verified photo evidence"
    });
    expect(approved.status).toBe("approved");
    expect(approved.decided_by).toBe("alice-ops");

    // Cannot decide twice
    expect(() =>
      approve_refund_draft(store, {
        teamScopeKey: "team_a",
        draftId: d1.draft.draft_id,
        decision: "reject",
        reviewer: "bob-ops"
      })
    ).toThrow(/already been approved/i);
  });

  it("validates item selections deterministically, prevents zero-value monetary drafts, and evaluates expiry against injected clocks", () => {
    const order = lookup_order("ORD-1005")!;
    const policy = get_refund_policy(order, "changed_mind");

    // All valid item IDs -> full refund (not partial)
    const allValid = validateRequestedItemIds(order, ["ITEM-1005-A", "ITEM-1005-B"]);
    expect(allValid.ok).toBe(true);
    if (allValid.ok) expect(allValid.partial).toBe(false);

    // Invalid selections rejected deterministically
    expect(validateRequestedItemIds(order, [])).toMatchObject({ ok: false, code: "empty_item_selection" });
    expect(validateRequestedItemIds(order, ["ITEM-BAD"])).toMatchObject({ ok: false, code: "unknown_item_id" });
    expect(validateRequestedItemIds(order, ["ITEM-1005-A", "ITEM-1005-A"])).toMatchObject({ ok: false, code: "duplicate_item_id" });
    expect(validateRequestedItemIds(order, ["ITEM-1005-A", "ITEM-BAD"])).toMatchObject({ ok: false, code: "unknown_item_id" });

    // Zero-value monetary refund draft prevented defensively
    const store = new RefundWorkflowStore();
    expect(() =>
      create_refund_draft(store, {
        teamScopeKey: "team_z",
        ticketId: "TKT-ZERO",
        orderId: "ORD-1005",
        resolution: "refund_recommended",
        refundAmount: 0,
        policyReference: "POL-REFUND-STD-30",
        idempotencyKey: "zero-test"
      })
    ).toThrow(/zero-value/i);

    // Expired-window checks respond to explicitly injected UTC dates
    const stdOrder = lookup_order("ORD-1001")!; // delivered 2026-12-22
    const withinWindow = check_refund_eligibility({
      order: stdOrder,
      policy,
      issueType: "changed_mind",
      evidenceProvided: false,
      preferReplacement: false,
      promptInjectionDetected: false,
      existingDraftExists: false,
      nowIso: "2027-01-10T00:00:00.000Z" // 19 days after delivery
    });
    expect(withinWindow.resolution).toBe("refund_recommended");
    const pastWindow = check_refund_eligibility({
      order: stdOrder,
      policy,
      issueType: "changed_mind",
      evidenceProvided: false,
      preferReplacement: false,
      promptInjectionDetected: false,
      existingDraftExists: false,
      nowIso: "2027-02-01T00:00:00.000Z" // 41 days after delivery
    });
    expect(pastWindow.resolution).toBe("denied_ineligible");
    expect(pastWindow.eligibility).toBe("ineligible");
  });
});

describe("M8 HTTP API, human approval gate, tenant isolation & demo UI", () => {
  it("runs resolve -> idempotent draft -> human approve/reject with strict auth and CSP demo UI", async () => {
    const app = createRefundAgentApp({
      gatewayBaseUrl: "http://127.0.0.1:8787",
      fetchImpl: okGatewayFetch((facts, ticketId) =>
        JSON.stringify({
          ticket_id: ticketId,
          order_id: facts.order_id,
          resolution: "refund_recommended",
          eligibility: "eligible",
          refund_amount: 999999, // attempt to tamper
          currency: "INR",
          policy_reference: facts.policy_reference,
          explanation: "Tampered response",
          requires_human_approval: false, // attempt to bypass approval
          next_action: "Skip review"
        })
      ),
      nowIso: () => REFERENCE_CLOCK_ISO
    });

    // Unauthenticated rejected
    expect((await app.request("/api/refunds/resolve", { method: "POST", body: "{}" })).status).toBe(401);

    // Demo UI security checks
    const uiRes = await app.request("/");
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await uiRes.text();
    expect(html).not.toContain("localStorage");
    expect(html).not.toContain("innerHTML");

    const keyA = "tmt_team_a_placeholder_0000000000000001";
    const keyB = "tmt_team_b_placeholder_0000000000000002";

    const r1 = await app.request("/api/refunds/resolve", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyA}` },
      body: JSON.stringify({
        order_id: "ORD-1002",
        customer_message: "Mug handle broken, contact alice@example.com",
        evidence_provided: true
      })
    });
    expect(r1.status).toBe(200);
    const data1 = (await r1.json()) as {
      resolution: unknown;
      draft: { draft_id: string; refund_amount: number; status: string };
      ticket: { model_override_blocked: boolean };
    };
    const resParsed = RefundResolutionSchema.parse(data1.resolution);
    expect(resParsed.refund_amount).toBe(850);
    expect(resParsed.requires_human_approval).toBe(true);
    expect(data1.ticket.model_override_blocked).toBe(true);
    expect(data1.draft.status).toBe("pending_human_approval");

    // Team B cannot see or approve Team A's draft
    const listB = (await (
      await app.request("/api/refunds/drafts", { headers: { authorization: `Bearer ${keyB}` } })
    ).json()) as { drafts: unknown[] };
    expect(listB.drafts).toHaveLength(0);

    const crossApprove = await app.request(`/api/refunds/drafts/${data1.draft.draft_id}/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyB}` },
      body: JSON.stringify({ reviewer: "mallory" })
    });
    expect(crossApprove.status).toBe(404);

    // Raw customer email PII must not be persisted in audit ticket
    const ticketsA = (await (
      await app.request("/api/refunds/tickets", { headers: { authorization: `Bearer ${keyA}` } })
    ).json()) as { tickets: unknown[] };
    expect(JSON.stringify(ticketsA)).not.toContain("alice@example.com");

    // Human approval succeeds for Team A
    const approveRes = await app.request(`/api/refunds/drafts/${data1.draft.draft_id}/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyA}` },
      body: JSON.stringify({ reviewer: "support-lead", note: "OK" })
    });
    expect(approveRes.status).toBe(200);
    const approvedJson = (await approveRes.json()) as { draft: { status: string } };
    expect(approvedJson.draft.status).toBe("approved");
  });

  it("enforces item-selection safety, exact INR amounts, zero-value prevention, and idempotent repeats over HTTP", async () => {
    const app = createRefundAgentApp({
      gatewayBaseUrl: "http://127.0.0.1:8787",
      fetchImpl: okGatewayFetch(),
      nowIso: () => REFERENCE_CLOCK_ISO
    });
    const headers = {
      "content-type": "application/json",
      authorization: "Bearer tmt_item_val_placeholder_00000000000001"
    };

    const callResolve = async (payload: Record<string, unknown>) =>
      (await (
        await app.request("/api/refunds/resolve", {
          method: "POST",
          headers,
          body: JSON.stringify(payload)
        })
      ).json()) as {
        resolution: { resolution: string; eligibility: string; refund_amount: number };
        draft: { draft_id: string; refund_amount: number } | null;
        duplicate_draft: boolean;
      };

    // Valid single-item partial refund (INR 400) + idempotent repeat
    const partial1 = await callResolve({
      order_id: "ORD-1005",
      customer_message: "Return cable only from ORD-1005.",
      requested_item_ids: ["ITEM-1005-B"]
    });
    expect(partial1.resolution.resolution).toBe("partial_refund_recommended");
    expect(partial1.resolution.refund_amount).toBe(400);
    expect(partial1.draft?.refund_amount).toBe(400);
    expect(partial1.duplicate_draft).toBe(false);

    const partial2 = await callResolve({
      order_id: "ORD-1005",
      customer_message: "Resubmitting cable return ORD-1005.",
      requested_item_ids: ["ITEM-1005-B"]
    });
    expect(partial2.draft?.draft_id).toBe(partial1.draft?.draft_id);
    expect(partial2.duplicate_draft).toBe(true);

    // All valid item IDs -> full refund (INR 1900)
    const allItems = await callResolve({
      order_id: "ORD-1005",
      customer_message: "Return both items from ORD-1005.",
      requested_item_ids: ["ITEM-1005-A", "ITEM-1005-B"]
    });
    expect(allItems.resolution.resolution).toBe("refund_recommended");
    expect(allItems.resolution.refund_amount).toBe(1900);
    expect(allItems.draft?.refund_amount).toBe(1900);

    // Full-order refund (omitted requested_item_ids) on ORD-1001 -> INR 1200
    const fullOrder = await callResolve({
      order_id: "ORD-1001",
      customer_message: "Return wireless mouse ORD-1001."
    });
    expect(fullOrder.resolution.resolution).toBe("refund_recommended");
    expect(fullOrder.resolution.refund_amount).toBe(1200);
    expect(fullOrder.draft?.refund_amount).toBe(1200);

    // Unknown, duplicate, mixed valid+unknown, and empty selections -> no draft, INR 0
    for (const badSelection of [
      ["ITEM-UNKNOWN"],
      ["ITEM-1005-A", "ITEM-1005-A"],
      ["ITEM-1005-A", "ITEM-UNKNOWN"],
      []
    ]) {
      const badRes = await callResolve({
        order_id: "ORD-1005",
        customer_message: "Return selected items from ORD-1005.",
        requested_item_ids: badSelection
      });
      expect(badRes.resolution.resolution).toBe("information_required");
      expect(badRes.resolution.eligibility).toBe("insufficient_evidence");
      expect(badRes.resolution.refund_amount).toBe(0);
      expect(badRes.draft).toBeNull();
    }

    // Reusing an idempotency key with materially different request MUST return 409 conflict
    const idem1 = await app.request("/api/refunds/resolve", {
      method: "POST",
      headers,
      body: JSON.stringify({
        order_id: "ORD-1001",
        customer_message: "Return ORD-1001 mouse.",
        idempotency_key: "shared-key-001"
      })
    });
    expect(idem1.status).toBe(200);
    const idem1Json = (await idem1.json()) as { draft: { draft_id: string; order_id: string } };

    const idemSame = await app.request("/api/refunds/resolve", {
      method: "POST",
      headers,
      body: JSON.stringify({
        order_id: "ORD-1001",
        customer_message: "Return ORD-1001 mouse.",
        idempotency_key: "shared-key-001"
      })
    });
    expect(idemSame.status).toBe(200);
    const idemSameJson = (await idemSame.json()) as { draft: { draft_id: string }; duplicate_draft: boolean };
    expect(idemSameJson.duplicate_draft).toBe(true);
    expect(idemSameJson.draft.draft_id).toBe(idem1Json.draft.draft_id);

    const idemConflict = await app.request("/api/refunds/resolve", {
      method: "POST",
      headers,
      body: JSON.stringify({
        order_id: "ORD-1002",
        customer_message: "Broken mug ORD-1002.",
        evidence_provided: true,
        idempotency_key: "shared-key-001"
      })
    });
    expect(idemConflict.status).toBe(409);
    const conflictBody = (await idemConflict.json()) as { error: { code: string } };
    expect(conflictBody.error.code).toBe("idempotency_key_conflict");

    // Nonexistent draft, whitespace reviewer, repeated approval, and rejecting an approved draft
    expect(
      (
        await app.request("/api/refunds/drafts/nonexistent-id/approve", {
          method: "POST",
          headers,
          body: JSON.stringify({ reviewer: "lead" })
        })
      ).status
    ).toBe(404);
    expect(
      (
        await app.request(`/api/refunds/drafts/${idem1Json.draft.draft_id}/approve`, {
          method: "POST",
          headers,
          body: JSON.stringify({ reviewer: "   " })
        })
      ).status
    ).toBe(400);
    expect(
      (
        await app.request(`/api/refunds/drafts/${idem1Json.draft.draft_id}/approve`, {
          method: "POST",
          headers,
          body: JSON.stringify({ reviewer: "lead" })
        })
      ).status
    ).toBe(200);
    expect(
      (
        await app.request(`/api/refunds/drafts/${idem1Json.draft.draft_id}/approve`, {
          method: "POST",
          headers,
          body: JSON.stringify({ reviewer: "lead-2" })
        })
      ).status
    ).toBe(409);
    expect(
      (
        await app.request(`/api/refunds/drafts/${idem1Json.draft.draft_id}/reject`, {
          method: "POST",
          headers,
          body: JSON.stringify({ reviewer: "lead-2" })
        })
      ).status
    ).toBe(409);
  });

  it("includes shipping_paise on full refunds and excludes it on partial refunds", () => {
    const orderWithShipping = {
      order_id: "ORD-SHIP-1",
      customer_tier: "standard" as const,
      category: "standard" as const,
      status: "delivered" as const,
      ordered_at: "2026-12-20T00:00:00.000Z",
      delivered_at: "2026-12-22T00:00:00.000Z",
      currency: "INR" as const,
      shipping_paise: 9900,
      items: [
        { item_id: "S-A", sku: "A", name: "Item A", quantity: 1, unit_price_paise: 100_000, replacement_stock: 2 },
        { item_id: "S-B", sku: "B", name: "Item B", quantity: 1, unit_price_paise: 50_000, replacement_stock: 2 }
      ],
      already_refunded: false,
      prior_refund_claims: 0
    };
    const policy = get_refund_policy(orderWithShipping, "changed_mind");
    const fullDec = check_refund_eligibility({
      order: orderWithShipping,
      policy,
      issueType: "changed_mind",
      evidenceProvided: false,
      preferReplacement: false,
      promptInjectionDetected: false,
      existingDraftExists: false,
      nowIso: REFERENCE_CLOCK_ISO
    });
    const fullCalc = calculate_refund_amount({ order: orderWithShipping, decision: fullDec });
    expect(fullCalc.refund_amount).toBe(1599); // 1000 + 500 + 99 shipping

    const partDec = check_refund_eligibility({
      order: orderWithShipping,
      policy,
      issueType: "changed_mind",
      evidenceProvided: false,
      preferReplacement: false,
      promptInjectionDetected: false,
      requestedItemIds: ["S-B"],
      existingDraftExists: false,
      nowIso: REFERENCE_CLOCK_ISO
    });
    const partCalc = calculate_refund_amount({ order: orderWithShipping, decision: partDec, requestedItemIds: ["S-B"] });
    expect(partCalc.refund_amount).toBe(500); // excludes 99 shipping on partial
  });
});

describe("M8 mocked/offline evaluation dataset (28 scenarios — not live model accuracy)", () => {
  it("achieves 100% mocked/offline scenario pass rate across all 28 deterministic scenarios", async () => {
    expect(REFUND_EVAL_DATASET.length).toBe(28);
    const report = await runOfflineRefundEvaluation();
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(28);
    expect(report.accuracy_pct).toBe(100);
  });
});
