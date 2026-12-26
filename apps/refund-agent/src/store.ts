import type {
  RefundDraft,
  RefundIssueType,
  RefundResolution
} from "@tomato-ai/contracts";
import type { OrderRecord } from "./fixtures";

export interface GatewayCallAudit {
  readonly request_id: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly cache_status: string | null;
  readonly routing_mode: string | null;
  readonly prompt_name: string | null;
  readonly prompt_version: string | null;
  readonly schema_validated: string | null;
  readonly repair_attempts: string | null;
  readonly latency_ms: number;
  readonly used_fallback_explanation: boolean;
}

export interface RefundAuditTicket {
  readonly ticket_id: string;
  readonly team_scope_key: string;
  readonly order_id: string | null;
  readonly issue_type: RefundIssueType;
  readonly order_snapshot: OrderRecord | null;
  readonly resolution: RefundResolution;
  readonly draft_id: string | null;
  readonly workflow_steps: readonly string[];
  readonly prompt_injection_detected: boolean;
  readonly model_override_blocked: boolean;
  readonly gateway_audit: GatewayCallAudit;
  readonly created_at: string;
}

/**
 * Tenant-scoped in-memory reference store for simulated refund drafts and audit tickets.
 * No real payment processing or persistent financial side effects occur here.
 */
export class RefundWorkflowStore {
  private readonly draftsById = new Map<string, { teamScopeKey: string; draft: RefundDraft }>();
  private readonly draftIdByIdempotency = new Map<string, string>();
  private readonly ticketsByTeam = new Map<string, RefundAuditTicket[]>();

  getDraftByIdempotencyKey(teamScopeKey: string, idempotencyKey: string): RefundDraft | null {
    const scoped = `${teamScopeKey}::${idempotencyKey}`;
    const existingId = this.draftIdByIdempotency.get(scoped);
    if (!existingId) return null;
    const rec = this.draftsById.get(existingId);
    if (!rec || rec.teamScopeKey !== teamScopeKey) return null;
    return rec.draft;
  }

  saveDraft(teamScopeKey: string, draft: RefundDraft): { draft: RefundDraft; duplicate: boolean } {
    const scoped = `${teamScopeKey}::${draft.idempotency_key}`;
    const existingId = this.draftIdByIdempotency.get(scoped);
    if (existingId) {
      const existing = this.draftsById.get(existingId);
      if (existing && existing.teamScopeKey === teamScopeKey) {
        return { draft: existing.draft, duplicate: true };
      }
    }
    this.draftsById.set(draft.draft_id, { teamScopeKey, draft });
    this.draftIdByIdempotency.set(scoped, draft.draft_id);
    return { draft, duplicate: false };
  }

  getDraft(teamScopeKey: string, draftId: string): RefundDraft | null {
    const rec = this.draftsById.get(draftId);
    if (!rec || rec.teamScopeKey !== teamScopeKey) return null;
    return rec.draft;
  }

  updateDraft(teamScopeKey: string, updated: RefundDraft): RefundDraft {
    const rec = this.draftsById.get(updated.draft_id);
    if (!rec || rec.teamScopeKey !== teamScopeKey) {
      throw new Error("Draft not found for tenant.");
    }
    this.draftsById.set(updated.draft_id, { teamScopeKey, draft: updated });
    return updated;
  }

  listDrafts(teamScopeKey: string): RefundDraft[] {
    const out: RefundDraft[] = [];
    for (const rec of this.draftsById.values()) {
      if (rec.teamScopeKey === teamScopeKey) {
        out.push(rec.draft);
      }
    }
    return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  hasDraftForOrder(teamScopeKey: string, orderId: string): boolean {
    for (const rec of this.draftsById.values()) {
      if (rec.teamScopeKey === teamScopeKey && rec.draft.order_id === orderId) {
        return true;
      }
    }
    return false;
  }

  recordTicket(ticket: RefundAuditTicket): void {
    const arr = this.ticketsByTeam.get(ticket.team_scope_key) ?? [];
    arr.unshift(ticket);
    this.ticketsByTeam.set(ticket.team_scope_key, arr);
  }

  listTickets(teamScopeKey: string): RefundAuditTicket[] {
    return [...(this.ticketsByTeam.get(teamScopeKey) ?? [])];
  }
}
