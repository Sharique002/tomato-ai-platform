import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { createInMemoryPromptRepo } from "./in-memory-m6";
import { InMemoryObservabilityRepository } from "./in-memory-observability";
import { createInMemoryTeamRepo } from "./in-memory-repo";
import {
  REFERENCE_CLOCK_ISO,
  createRefundAgentApp
} from "../../refund-agent/src";

describe("M8 end-to-end integration: Refund-Resolution Agent -> Tomato AI Gateway", () => {
  it("reuses M1 auth, M5 PII redaction & json_schema, M6 active prompt, M7 async tracing, and human approval gate", async () => {
    const teamRepo = createInMemoryTeamRepo();
    const promptRepo = createInMemoryPromptRepo();
    const obsRepo = new InMemoryObservabilityRepository();
    const pendingTraces: Promise<void>[] = [];

    const team = await teamRepo.provisionTeam({
      name: "refund-team",
      rpmLimit: 30,
      budgetInr: 1000,
      tokenBudget: 100_000,
      blockedTopics: ["internal_secret_topic"],
      defaultProvider: "groq",
      routingPolicy: "cheapest"
    });

    await promptRepo.createPrompt({
      teamId: team.teamId,
      name: "refund_resolution_v1",
      description: "Customer refund explanation prompt",
      systemTemplate: "You draft polite refund explanations as JSON matching refund_resolution.",
      userTemplate:
        "Ticket {{ticket_id}} | Order {{order_id}} | Policy {{policy_reference}} | Amount {{refund_amount}} | Resolution {{resolution}} | Customer: {{customer_message}}",
      variableSchema: {
        ticket_id: { type: "string", required: true },
        order_id: { type: "string", required: true },
        policy_reference: { type: "string", required: true },
        refund_amount: { type: "number", required: true },
        resolution: { type: "string", required: true },
        customer_message: { type: "string", required: true }
      },
      metadata: {}
    });

    let seenPromptText = "";
    const providerFetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const payload = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      seenPromptText = payload.messages.map((m) => m.content).join("\n");
      const ticketMatch = /Ticket\s+(TKT-[A-Z0-9]+)/.exec(seenPromptText);
      const ticketId = ticketMatch?.[1] ?? "TKT-UNKNOWN";
      return new Response(
        JSON.stringify({
          id: "chatcmpl-m8-e2e",
          object: "chat.completion",
          created: 1_766_850_000,
          model: "openai/gpt-oss-20b",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  ticket_id: ticketId,
                  order_id: "ORD-1002",
                  resolution: "refund_recommended",
                  eligibility: "eligible",
                  refund_amount: 850,
                  currency: "INR",
                  policy_reference: "POL-REFUND-DMG-14",
                  explanation: "Your damaged Ceramic Mug Set qualifies for a simulated refund of INR 850.00 pending human review.",
                  requires_human_approval: true,
                  next_action: "Await human approval on the simulated refund draft before executing."
                })
              },
              finish_reason: "stop"
            }
          ],
          usage: { prompt_tokens: 45, completion_tokens: 38, total_tokens: 83 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const gatewayApp = createApp({
      fetchImpl: providerFetchMock,
      teamRepository: teamRepo,
      promptRepository: promptRepo,
      observabilityRepository: obsRepo,
      traceScheduler: (task) => pendingTraces.push(task),
      clock: () => Date.parse(REFERENCE_CLOCK_ISO)
    });
    const gwEnv = {
      ENVIRONMENT: "test",
      SERVICE_VERSION: "0.8.0",
      GROQ_API_KEY: "gsk_mock_m8_key_123456",
      CLOUDFLARE_ACCOUNT_ID: "acct-m8-mock",
      CLOUDFLARE_API_TOKEN: "cf_mock_m8_token_123456",
      SEMANTIC_CACHE_ENABLED: "false"
    };

    const agentApp = createRefundAgentApp({
      gatewayBaseUrl: "http://gateway.local",
      fetchImpl: (input, init) => {
        const url = new URL(String(input));
        return Promise.resolve(gatewayApp.request(`${url.pathname}${url.search}`, init, gwEnv));
      },
      nowIso: () => REFERENCE_CLOCK_ISO
    });

    // 1. Invalid team key rejected authoritatively by Tomato AI gateway
    const badAuth = await agentApp.request("/api/refunds/resolve", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tmt_invalid_key_0000000000000000000000" },
      body: JSON.stringify({ order_id: "ORD-1002", customer_message: "Damaged mug", evidence_provided: true })
    });
    expect(badAuth.status).toBe(401);

    // 2. Valid request with PII + M6 prompt_name passes through M5 PII redaction, M5 json_schema, M6 prompt, M7 tracing
    const okRes = await agentApp.request("/api/refunds/resolve", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
      body: JSON.stringify({
        order_id: "ORD-1002",
        customer_message: "Mug handle broken. Email customer@secret.example, Aadhaar 2345 6789 0123.",
        evidence_provided: true,
        prompt_name: "refund_resolution_v1"
      })
    });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as {
      draft: { draft_id: string; status: string; refund_amount: number };
      gateway_audit: {
        provider: string;
        prompt_name: string;
        prompt_version: string;
        schema_validated: string;
      };
    };

    // M5 PII redaction verified at upstream provider boundary
    expect(seenPromptText).not.toContain("customer@secret.example");
    expect(seenPromptText).toContain("[REDACTED_EMAIL]");
    expect(seenPromptText).toContain("[REDACTED_AADHAAR]");

    // M6 prompt metadata + M5 schema validation verified through gateway headers
    expect(body.gateway_audit.provider).toBe("groq");
    expect(body.gateway_audit.prompt_name).toBe("refund_resolution_v1");
    expect(body.gateway_audit.prompt_version).toBe("1");
    expect(body.gateway_audit.schema_validated).toBe("true");
    expect(body.draft.status).toBe("pending_human_approval");
    expect(body.draft.refund_amount).toBe(850);

    // M7 trace persisted cleanly without raw PII
    await Promise.all(pendingTraces);
    expect(obsRepo.traces).toHaveLength(1);
    expect(obsRepo.traces[0]!.prompt_name).toBe("refund_resolution_v1");
    expect(obsRepo.traces[0]!.prompt_version).toBe(1);
    expect(JSON.stringify(obsRepo.traces)).not.toContain("customer@secret.example");

    // 3. Gateway observability proxy works with same team API key
    const obsSummary = await agentApp.request("/api/observability/summary", {
      headers: { authorization: `Bearer ${team.apiKey}` }
    });
    expect(obsSummary.status).toBe(200);

    // 4. Separate human rejection works
    const rejectRes = await agentApp.request(`/api/refunds/drafts/${body.draft.draft_id}/reject`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
      body: JSON.stringify({ reviewer: "qa-lead", note: "Demo reject test" })
    });
    expect(rejectRes.status).toBe(200);
    expect(((await rejectRes.json()) as { draft: { status: string } }).draft.status).toBe("rejected");
  });
});
