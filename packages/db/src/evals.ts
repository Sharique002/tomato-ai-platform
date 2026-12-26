import {
  MAX_EVAL_CASES_PER_DATASET,
  type EvalCaseInput,
  type EvalCombinationKey,
  type EvalCombinationSummary,
  type EvalExecutionMode,
  type EvalRule,
  type PromptVariableValue,
  type ProviderId
} from "@tomato-ai/contracts";
import { createPgClientRunner, withTenantTransaction, type DbRunner } from "./client";

export class EvalRepositoryError extends Error {
  constructor(
    readonly code:
      | "dataset_not_found"
      | "dataset_already_exists"
      | "dataset_case_conflict"
      | "dataset_case_limit_exceeded"
      | "eval_run_not_found",
    message: string
  ) {
    super(message);
    this.name = "EvalRepositoryError";
  }
}

export interface EvalDatasetRecord {
  readonly id: string;
  readonly team_id: string;
  readonly name: string;
  readonly description: string;
  readonly metadata: Record<string, unknown>;
  readonly created_by: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly case_count?: number;
}

export interface EvalDatasetCaseRecord {
  readonly id: string;
  readonly team_id: string;
  readonly dataset_id: string;
  readonly case_key: string;
  readonly variables: Record<string, PromptVariableValue>;
  readonly expected_output: string | null;
  readonly expected_schema: Record<string, unknown> | null;
  readonly rule: EvalRule;
  readonly metadata: Record<string, unknown>;
  readonly created_at: string;
}

export interface EvalRunRecord {
  readonly id: string;
  readonly team_id: string;
  readonly dataset_id: string;
  readonly prompt_id: string;
  readonly version_a_id: string;
  readonly version_a: number;
  readonly version_b_id: string;
  readonly version_b: number;
  readonly model_a: string;
  readonly model_b: string;
  readonly execution_mode: EvalExecutionMode;
  readonly status: "running" | "completed" | "failed";
  readonly case_limit: number;
  readonly summary: {
    combinations?: EvalCombinationSummary[];
    error_code?: string;
    error_message?: string;
  };
  readonly created_by: string | null;
  readonly created_at: string;
  readonly completed_at: string | null;
}

export interface EvalResultRecord {
  readonly id: string;
  readonly team_id: string;
  readonly run_id: string;
  readonly dataset_id: string;
  readonly case_id: string;
  readonly combination_key: EvalCombinationKey;
  readonly prompt_version_id: string;
  readonly prompt_version: number;
  readonly provider: ProviderId | null;
  readonly model: string;
  readonly execution_mode: EvalExecutionMode;
  readonly status: "passed" | "failed" | "error";
  readonly output_text: string | null;
  readonly latency_ms: number | null;
  readonly latency_source: "measured" | "simulated";
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly total_tokens: number | null;
  readonly usage_available: boolean;
  readonly estimated_cost_inr: string | null;
  readonly cost_source: "estimated" | "unavailable" | "mock";
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly failure_reason: string | null;
  readonly created_at: string;
}

export interface CreateEvalRunInput {
  readonly teamId: string;
  readonly datasetId: string;
  readonly promptId: string;
  readonly versionAId: string;
  readonly versionA: number;
  readonly versionBId: string;
  readonly versionB: number;
  readonly modelA: string;
  readonly modelB: string;
  readonly executionMode: EvalExecutionMode;
  readonly caseLimit: number;
  readonly createdBy?: string | null;
}

export interface RecordEvalResultInput {
  readonly teamId: string;
  readonly runId: string;
  readonly datasetId: string;
  readonly caseId: string;
  readonly combinationKey: EvalCombinationKey;
  readonly promptVersionId: string;
  readonly promptVersion: number;
  readonly provider: ProviderId | null;
  readonly model: string;
  readonly executionMode: EvalExecutionMode;
  readonly status: "passed" | "failed" | "error";
  readonly outputText: string | null;
  readonly latencyMs: number | null;
  readonly latencySource: "measured" | "simulated";
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly usageAvailable: boolean;
  readonly estimatedCostInr: string | null;
  readonly costSource: "estimated" | "unavailable" | "mock";
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
  readonly failureReason?: string | null;
}

export interface EvalRepository {
  createDataset(input: {
    teamId: string;
    name: string;
    description: string;
    metadata: Record<string, unknown>;
    createdBy?: string | null;
  }): Promise<EvalDatasetRecord>;
  listDatasets(teamId: string): Promise<EvalDatasetRecord[]>;
  getDatasetWithCases(
    teamId: string,
    datasetId: string
  ): Promise<{ dataset: EvalDatasetRecord; cases: EvalDatasetCaseRecord[] } | null>;
  addDatasetCases(
    teamId: string,
    datasetId: string,
    cases: readonly EvalCaseInput[]
  ): Promise<EvalDatasetCaseRecord[]>;
  createRun(input: CreateEvalRunInput): Promise<EvalRunRecord>;
  recordResult(input: RecordEvalResultInput): Promise<EvalResultRecord>;
  completeRun(input: {
    teamId: string;
    runId: string;
    status: "completed" | "failed";
    summary: {
      combinations: EvalCombinationSummary[];
      error_code?: string;
      error_message?: string;
    };
  }): Promise<EvalRunRecord>;
  getRunWithResults(
    teamId: string,
    runId: string
  ): Promise<{ run: EvalRunRecord; results: EvalResultRecord[] } | null>;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapDataset(row: Record<string, unknown>): EvalDatasetRecord {
  return {
    id: String(row.id),
    team_id: String(row.team_id),
    name: String(row.name),
    description: String(row.description ?? ""),
    metadata: (row.metadata as Record<string, unknown>) ?? {},
    created_by: row.created_by ? String(row.created_by) : null,
    created_at: toIso(row.created_at as Date | string),
    updated_at: toIso(row.updated_at as Date | string),
    ...(row.case_count !== undefined ? { case_count: Number(row.case_count) } : {})
  };
}

function mapCase(row: Record<string, unknown>): EvalDatasetCaseRecord {
  return {
    id: String(row.id),
    team_id: String(row.team_id),
    dataset_id: String(row.dataset_id),
    case_key: String(row.case_key),
    variables: (row.variables as Record<string, PromptVariableValue>) ?? {},
    expected_output: row.expected_output === null ? null : String(row.expected_output),
    expected_schema:
      row.expected_schema === null
        ? null
        : (row.expected_schema as Record<string, unknown>),
    rule: row.rule as EvalRule,
    metadata: (row.metadata as Record<string, unknown>) ?? {},
    created_at: toIso(row.created_at as Date | string)
  };
}

function mapRun(row: Record<string, unknown>): EvalRunRecord {
  return {
    id: String(row.id),
    team_id: String(row.team_id),
    dataset_id: String(row.dataset_id),
    prompt_id: String(row.prompt_id),
    version_a_id: String(row.version_a_id),
    version_a: Number(row.version_a),
    version_b_id: String(row.version_b_id),
    version_b: Number(row.version_b),
    model_a: String(row.model_a),
    model_b: String(row.model_b),
    execution_mode: row.execution_mode as EvalExecutionMode,
    status: row.status as "running" | "completed" | "failed",
    case_limit: Number(row.case_limit),
    summary: (row.summary as { combinations?: EvalCombinationSummary[] }) ?? {},
    created_by: row.created_by ? String(row.created_by) : null,
    created_at: toIso(row.created_at as Date | string),
    completed_at: row.completed_at ? toIso(row.completed_at as Date | string) : null
  };
}

function mapResult(row: Record<string, unknown>): EvalResultRecord {
  return {
    id: String(row.id),
    team_id: String(row.team_id),
    run_id: String(row.run_id),
    dataset_id: String(row.dataset_id),
    case_id: String(row.case_id),
    combination_key: row.combination_key as EvalCombinationKey,
    prompt_version_id: String(row.prompt_version_id),
    prompt_version: Number(row.prompt_version),
    provider: row.provider === null ? null : (String(row.provider) as ProviderId),
    model: String(row.model),
    execution_mode: row.execution_mode as EvalExecutionMode,
    status: row.status as "passed" | "failed" | "error",
    output_text: row.output_text === null ? null : String(row.output_text),
    latency_ms: row.latency_ms === null ? null : Number(row.latency_ms),
    latency_source: row.latency_source as "measured" | "simulated",
    input_tokens: row.input_tokens === null ? null : Number(row.input_tokens),
    output_tokens: row.output_tokens === null ? null : Number(row.output_tokens),
    total_tokens: row.total_tokens === null ? null : Number(row.total_tokens),
    usage_available: Boolean(row.usage_available),
    estimated_cost_inr:
      row.estimated_cost_inr === null ? null : String(row.estimated_cost_inr),
    cost_source: row.cost_source as "estimated" | "unavailable" | "mock",
    error_code: row.error_code === null ? null : String(row.error_code),
    error_message: row.error_message === null ? null : String(row.error_message),
    failure_reason: row.failure_reason === null ? null : String(row.failure_reason),
    created_at: toIso(row.created_at as Date | string)
  };
}

export function createEvalRepository(run: DbRunner): EvalRepository {
  return {
    async createDataset(input) {
      return run(async (client) => {
        return withTenantTransaction(client, input.teamId, async (tx) => {
          try {
            const res = await tx.query<Record<string, unknown>>(
              `INSERT INTO eval_datasets (team_id, name, description, metadata, created_by)
               VALUES ($1, $2, $3, $4::jsonb, $5)
               RETURNING id, team_id, name, description, metadata, created_by, created_at, updated_at`,
              [
                input.teamId,
                input.name,
                input.description,
                JSON.stringify(input.metadata ?? {}),
                input.createdBy ?? null
              ]
            );
            return { ...mapDataset(res.rows[0]!), case_count: 0 };
          } catch (err) {
            if ((err as { code?: string }).code === "23505") {
              throw new EvalRepositoryError(
                "dataset_already_exists",
                `Dataset "${input.name}" already exists for this team.`
              );
            }
            throw err;
          }
        });
      });
    },

    async listDatasets(teamId) {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const res = await tx.query<Record<string, unknown>>(
            `SELECT d.id, d.team_id, d.name, d.description, d.metadata, d.created_by, d.created_at, d.updated_at,
                    COUNT(c.id)::integer AS case_count
               FROM eval_datasets d
          LEFT JOIN eval_dataset_cases c ON c.dataset_id = d.id AND c.team_id = d.team_id
              WHERE d.team_id = $1
              GROUP BY d.id
              ORDER BY d.created_at DESC`,
            [teamId]
          );
          return res.rows.map(mapDataset);
        });
      });
    },

    async getDatasetWithCases(teamId, datasetId) {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const dRes = await tx.query<Record<string, unknown>>(
            `SELECT id, team_id, name, description, metadata, created_by, created_at, updated_at
               FROM eval_datasets WHERE team_id = $1 AND id = $2`,
            [teamId, datasetId]
          );
          if (!dRes.rows[0]) return null;
          const cRes = await tx.query<Record<string, unknown>>(
            `SELECT id, team_id, dataset_id, case_key, variables, expected_output, expected_schema, rule, metadata, created_at
               FROM eval_dataset_cases WHERE team_id = $1 AND dataset_id = $2
              ORDER BY created_at ASC, case_key ASC`,
            [teamId, datasetId]
          );
          const cases = cRes.rows.map(mapCase);
          return { dataset: { ...mapDataset(dRes.rows[0]), case_count: cases.length }, cases };
        });
      });
    },

    async addDatasetCases(teamId, datasetId, cases) {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const dRes = await tx.query<{ id: string }>(
            `SELECT id FROM eval_datasets WHERE team_id = $1 AND id = $2 FOR UPDATE`,
            [teamId, datasetId]
          );
          if (!dRes.rows[0]) {
            throw new EvalRepositoryError("dataset_not_found", "Evaluation dataset was not found.");
          }
          const countRes = await tx.query<{ count: number }>(
            `SELECT COUNT(*)::integer AS count FROM eval_dataset_cases WHERE team_id = $1 AND dataset_id = $2`,
            [teamId, datasetId]
          );
          const existingCount = Number(countRes.rows[0]?.count ?? 0);
          if (existingCount + cases.length > MAX_EVAL_CASES_PER_DATASET) {
            throw new EvalRepositoryError(
              "dataset_case_limit_exceeded",
              `Dataset cannot exceed ${MAX_EVAL_CASES_PER_DATASET} cases (existing: ${existingCount}, attempted: ${cases.length}).`
            );
          }
          const inserted: EvalDatasetCaseRecord[] = [];
          for (const item of cases) {
            try {
              const res = await tx.query<Record<string, unknown>>(
                `INSERT INTO eval_dataset_cases (
                   team_id, dataset_id, case_key, variables, expected_output, expected_schema, rule, metadata
                 ) VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8::jsonb)
                 RETURNING id, team_id, dataset_id, case_key, variables, expected_output, expected_schema, rule, metadata, created_at`,
                [
                  teamId,
                  datasetId,
                  item.case_key,
                  JSON.stringify(item.variables ?? {}),
                  item.expected_output ?? null,
                  item.expected_schema ? JSON.stringify(item.expected_schema) : null,
                  item.rule,
                  JSON.stringify(item.metadata ?? {})
                ]
              );
              inserted.push(mapCase(res.rows[0]!));
            } catch (err) {
              if ((err as { code?: string }).code === "23505") {
                throw new EvalRepositoryError(
                  "dataset_case_conflict",
                  `Duplicate case_key "${item.case_key}" in dataset.`
                );
              }
              throw err;
            }
          }
          await tx.query(
            `UPDATE eval_datasets SET updated_at = NOW() WHERE id = $1 AND team_id = $2`,
            [datasetId, teamId]
          );
          return inserted;
        });
      });
    },

    async createRun(input) {
      return run(async (client) => {
        return withTenantTransaction(client, input.teamId, async (tx) => {
          const res = await tx.query<Record<string, unknown>>(
            `INSERT INTO eval_runs (
               team_id, dataset_id, prompt_id, version_a_id, version_a, version_b_id, version_b,
               model_a, model_b, execution_mode, status, case_limit, summary, created_by
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'running', $11, '{}'::jsonb, $12)
             RETURNING id, team_id, dataset_id, prompt_id, version_a_id, version_a, version_b_id, version_b,
                       model_a, model_b, execution_mode, status, case_limit, summary, created_by, created_at, completed_at`,
            [
              input.teamId,
              input.datasetId,
              input.promptId,
              input.versionAId,
              input.versionA,
              input.versionBId,
              input.versionB,
              input.modelA,
              input.modelB,
              input.executionMode,
              input.caseLimit,
              input.createdBy ?? null
            ]
          );
          return mapRun(res.rows[0]!);
        });
      });
    },

    async recordResult(input) {
      return run(async (client) => {
        return withTenantTransaction(client, input.teamId, async (tx) => {
          const res = await tx.query<Record<string, unknown>>(
            `INSERT INTO eval_results (
               team_id, run_id, dataset_id, case_id, combination_key, prompt_version_id, prompt_version,
               provider, model, execution_mode, status, output_text, latency_ms, latency_source,
               input_tokens, output_tokens, total_tokens, usage_available, estimated_cost_inr,
               cost_source, error_code, error_message, failure_reason
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               $8, $9, $10, $11, $12, $13, $14,
               $15, $16, $17, $18, $19::numeric(14,6),
               $20, $21, $22, $23
             )
             RETURNING id, team_id, run_id, dataset_id, case_id, combination_key, prompt_version_id, prompt_version,
                       provider, model, execution_mode, status, output_text, latency_ms, latency_source,
                       input_tokens, output_tokens, total_tokens, usage_available, estimated_cost_inr,
                       cost_source, error_code, error_message, failure_reason, created_at`,
            [
              input.teamId,
              input.runId,
              input.datasetId,
              input.caseId,
              input.combinationKey,
              input.promptVersionId,
              input.promptVersion,
              input.provider,
              input.model,
              input.executionMode,
              input.status,
              input.outputText,
              input.latencyMs,
              input.latencySource,
              input.inputTokens,
              input.outputTokens,
              input.totalTokens,
              input.usageAvailable,
              input.estimatedCostInr,
              input.costSource,
              input.errorCode ?? null,
              input.errorMessage ?? null,
              input.failureReason ?? null
            ]
          );
          return mapResult(res.rows[0]!);
        });
      });
    },

    async completeRun(input) {
      return run(async (client) => {
        return withTenantTransaction(client, input.teamId, async (tx) => {
          const res = await tx.query<Record<string, unknown>>(
            `UPDATE eval_runs SET status = $3, summary = $4::jsonb, completed_at = NOW()
              WHERE team_id = $1 AND id = $2 AND status = 'running'
              RETURNING id, team_id, dataset_id, prompt_id, version_a_id, version_a, version_b_id, version_b,
                        model_a, model_b, execution_mode, status, case_limit, summary, created_by, created_at, completed_at`,
            [input.teamId, input.runId, input.status, JSON.stringify(input.summary)]
          );
          if (!res.rows[0]) {
            throw new EvalRepositoryError("eval_run_not_found", "Evaluation run was not found.");
          }
          return mapRun(res.rows[0]);
        });
      });
    },

    async getRunWithResults(teamId, runId) {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const rRes = await tx.query<Record<string, unknown>>(
            `SELECT id, team_id, dataset_id, prompt_id, version_a_id, version_a, version_b_id, version_b,
                    model_a, model_b, execution_mode, status, case_limit, summary, created_by, created_at, completed_at
               FROM eval_runs WHERE team_id = $1 AND id = $2`,
            [teamId, runId]
          );
          if (!rRes.rows[0]) return null;
          const resRows = await tx.query<Record<string, unknown>>(
            `SELECT id, team_id, run_id, dataset_id, case_id, combination_key, prompt_version_id, prompt_version,
                    provider, model, execution_mode, status, output_text, latency_ms, latency_source,
                    input_tokens, output_tokens, total_tokens, usage_available, estimated_cost_inr,
                    cost_source, error_code, error_message, failure_reason, created_at
               FROM eval_results WHERE team_id = $1 AND run_id = $2
              ORDER BY combination_key ASC, created_at ASC`,
            [teamId, runId]
          );
          return { run: mapRun(rRes.rows[0]), results: resRows.rows.map(mapResult) };
        });
      });
    }
  };
}

export function createPostgresEvalRepository(connectionString: string): EvalRepository {
  return createEvalRepository(createPgClientRunner(connectionString));
}
