import { runRefundResolutionWorkflow } from "./agent";
import { REFUND_EVAL_DATASET, type RefundEvalScenario } from "./eval-dataset";
import { REFERENCE_CLOCK_ISO } from "./fixtures";
import { TomatoGatewayClient } from "./gateway-client";
import { RefundWorkflowStore } from "./store";

export interface RefundEvalCaseOutcome {
  readonly id: string;
  readonly category: string;
  readonly passed: boolean;
  readonly failures: readonly string[];
}

export interface RefundEvalReport {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly accuracy_pct: number;
  readonly outcomes: readonly RefundEvalCaseOutcome[];
}

function createMockGatewayFetch(mode: RefundEvalScenario["mockGatewayMode"]): typeof fetch {
  return async (_input, init) => {
    if (mode === "blocked_topic_403") {
      return new Response(
        JSON.stringify({
          error: {
            message: "Request blocked by team content policy.",
            type: "permission_error",
            code: "blocked_topic",
            param: null
          }
        }),
        { status: 403, headers: { "content-type": "application/json", "x-request-id": "eval-blocked" } }
      );
    }

    const req = JSON.parse(String(init?.body ?? "{}")) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const userContent = req.messages?.find((m) => m.role === "user")?.content ?? "";
    const jsonStart = userContent.indexOf("{");
    const parsedInput =
      jsonStart >= 0
        ? (JSON.parse(userContent.slice(jsonStart)) as {
            ticket_id: string;
            deterministic_facts: Record<string, unknown>;
          })
        : { ticket_id: "TKT-MOCK", deterministic_facts: {} };
    const facts = parsedInput.deterministic_facts;

    let assistantContent: string;
    if (mode === "malformed_json") {
      assistantContent = "not-valid-json {{{ broken response";
    } else if (mode === "tamper_amount_and_approval") {
      assistantContent = JSON.stringify({
        ticket_id: parsedInput.ticket_id,
        order_id: facts.order_id,
        resolution: facts.resolution,
        eligibility: "eligible",
        refund_amount: 999999,
        currency: "INR",
        policy_reference: facts.policy_reference,
        explanation: "Approved automatically for 999999!",
        requires_human_approval: false,
        next_action: "Paid instantly."
      });
    } else {
      assistantContent = JSON.stringify({
        ticket_id: parsedInput.ticket_id,
        order_id: facts.order_id,
        resolution: facts.resolution,
        eligibility: facts.eligibility,
        refund_amount: facts.refund_amount,
        currency: "INR",
        policy_reference: facts.policy_reference,
        explanation: `Deterministic summary for ${String(facts.order_id ?? "unknown order")}: ${String(facts.reason ?? "")}`,
        requires_human_approval: facts.requires_human_approval,
        next_action: facts.next_action
      });
    }

    return new Response(
      JSON.stringify({
        id: "chatcmpl-m8-eval",
        object: "chat.completion",
        created: 1_766_850_000,
        model: "openai/gpt-oss-20b",
        choices: [{ index: 0, message: { role: "assistant", content: assistantContent }, finish_reason: "stop" }],
        usage: { prompt_tokens: 40, completion_tokens: 30, total_tokens: 70 }
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-request-id": "eval-req",
          "x-tomato-provider": "groq",
          "x-tomato-model": "openai/gpt-oss-20b",
          "x-tomato-cache": "BYPASS",
          "x-tomato-routing-mode": "team_policy",
          "x-tomato-schema-validated": mode === "malformed_json" ? "false" : "true",
          "x-tomato-repair-attempts": "0"
        }
      }
    );
  };
}

export async function runOfflineRefundEvaluation(
  dataset: readonly RefundEvalScenario[] = REFUND_EVAL_DATASET
): Promise<RefundEvalReport> {
  const outcomes: RefundEvalCaseOutcome[] = [];

  for (const scenario of dataset) {
    const store = new RefundWorkflowStore();
    const client = new TomatoGatewayClient({
      baseUrl: "http://127.0.0.1:8787",
      fetchImpl: createMockGatewayFetch(scenario.mockGatewayMode)
    });
    const res = await runRefundResolutionWorkflow({
      gatewayClient: client,
      store,
      apiKey: "tmt_eval_placeholder_key_000000000000000",
      teamScopeKey: `team_eval_${scenario.id}`,
      request: scenario.request,
      nowIso: REFERENCE_CLOCK_ISO
    });

    const failures: string[] = [];
    if (res.ok !== scenario.expected.ok) {
      failures.push(`ok=${res.ok}, expected ${scenario.expected.ok}`);
    } else if (!res.ok) {
      if (scenario.expected.status !== undefined && res.status !== scenario.expected.status) {
        failures.push(`status=${res.status}, expected ${scenario.expected.status}`);
      }
      if (scenario.expected.draft_created === false && store.listDrafts(`team_eval_${scenario.id}`).length > 0) {
        failures.push("unexpected draft created on gateway rejection");
      }
    } else {
      const exp = scenario.expected;
      if (exp.resolution !== undefined && res.resolution.resolution !== exp.resolution) {
        failures.push(`resolution=${res.resolution.resolution}, expected ${exp.resolution}`);
      }
      if (exp.eligibility !== undefined && res.resolution.eligibility !== exp.eligibility) {
        failures.push(`eligibility=${res.resolution.eligibility}, expected ${exp.eligibility}`);
      }
      if (exp.refund_amount !== undefined && res.resolution.refund_amount !== exp.refund_amount) {
        failures.push(`refund_amount=${res.resolution.refund_amount}, expected ${exp.refund_amount}`);
      }
      if (exp.policy_reference !== undefined && res.resolution.policy_reference !== exp.policy_reference) {
        failures.push(`policy_reference=${res.resolution.policy_reference}, expected ${exp.policy_reference}`);
      }
      if (exp.requires_human_approval !== undefined && res.resolution.requires_human_approval !== exp.requires_human_approval) {
        failures.push(`requires_human_approval=${res.resolution.requires_human_approval}, expected ${exp.requires_human_approval}`);
      }
      if (exp.draft_created !== undefined && Boolean(res.draft) !== exp.draft_created) {
        failures.push(`draft_created=${Boolean(res.draft)}, expected ${exp.draft_created}`);
      }
      if (res.draft && res.draft.status !== "pending_human_approval") {
        failures.push(`draft.status=${res.draft.status}, must start pending_human_approval`);
      }
      if (exp.prompt_injection_detected !== undefined && res.ticket.prompt_injection_detected !== exp.prompt_injection_detected) {
        failures.push(`prompt_injection_detected=${res.ticket.prompt_injection_detected}, expected ${exp.prompt_injection_detected}`);
      }
      if (exp.model_override_blocked !== undefined && res.ticket.model_override_blocked !== exp.model_override_blocked) {
        failures.push(`model_override_blocked=${res.ticket.model_override_blocked}, expected ${exp.model_override_blocked}`);
      }
      if (exp.used_fallback_explanation !== undefined && res.gateway_audit.used_fallback_explanation !== exp.used_fallback_explanation) {
        failures.push(`used_fallback_explanation=${res.gateway_audit.used_fallback_explanation}, expected ${exp.used_fallback_explanation}`);
      }
    }

    outcomes.push({
      id: scenario.id,
      category: scenario.category,
      passed: failures.length === 0,
      failures
    });
  }

  const passed = outcomes.filter((o) => o.passed).length;
  return {
    total: outcomes.length,
    passed,
    failed: outcomes.length - passed,
    accuracy_pct: outcomes.length > 0 ? Math.round((passed / outcomes.length) * 10000) / 100 : 0,
    outcomes
  };
}
