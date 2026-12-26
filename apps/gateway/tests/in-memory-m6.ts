import {
  MAX_EVAL_CASES_PER_DATASET,
  type PromptDeploymentContract,
  type PromptTemplateContract,
  type PromptVersionContract
} from "@tomato-ai/contracts";
import {
  EvalRepositoryError,
  PromptRegistryError,
  type EvalDatasetCaseRecord,
  type EvalDatasetRecord,
  type EvalRepository,
  type EvalResultRecord,
  type EvalRunRecord,
  type PromptRepository
} from "@tomato-ai/db";

export function createInMemoryPromptRepo(): PromptRepository {
  const templates = new Map<string, PromptTemplateContract>();
  const versions = new Map<string, PromptVersionContract[]>();
  const deployments = new Map<string, PromptDeploymentContract[]>();

  const findTemplate = (teamId: string, name: string) =>
    [...templates.values()].find((t) => t.team_id === teamId && t.name === name) ?? null;

  const getActiveNum = (promptId: string) =>
    deployments.get(promptId)?.find((d) => d.is_active)?.version ?? null;

  return {
    async createPrompt(input) {
      if (findTemplate(input.teamId, input.name)) {
        throw new PromptRegistryError("prompt_already_exists", `Prompt "${input.name}" already exists.`);
      }
      const now = new Date().toISOString();
      const promptId = crypto.randomUUID();
      const prompt: PromptTemplateContract = {
        id: promptId,
        team_id: input.teamId,
        name: input.name,
        description: input.description,
        metadata: structuredClone(input.metadata),
        created_by: input.createdBy ?? null,
        created_at: now,
        updated_at: now,
        active_version: 1
      };
      const version: PromptVersionContract = {
        id: crypto.randomUUID(),
        team_id: input.teamId,
        prompt_id: promptId,
        version: 1,
        system_template: input.systemTemplate,
        user_template: input.userTemplate,
        variable_schema: structuredClone(input.variableSchema),
        metadata: structuredClone(input.metadata),
        created_by: input.createdBy ?? null,
        created_at: now
      };
      const deployment: PromptDeploymentContract = {
        id: crypto.randomUUID(),
        team_id: input.teamId,
        prompt_id: promptId,
        prompt_version_id: version.id,
        version: 1,
        promoted_by: input.createdBy ?? null,
        is_active: true,
        promoted_at: now
      };
      templates.set(promptId, prompt);
      versions.set(promptId, [version]);
      deployments.set(promptId, [deployment]);
      return {
        prompt: structuredClone(prompt),
        version: structuredClone(version),
        deployment: structuredClone(deployment)
      };
    },
    async listPrompts(teamId) {
      return [...templates.values()]
        .filter((t) => t.team_id === teamId)
        .map((t) => ({ ...structuredClone(t), active_version: getActiveNum(t.id) }));
    },
    async getPromptByName(teamId, name) {
      const t = findTemplate(teamId, name);
      return t ? { ...structuredClone(t), active_version: getActiveNum(t.id) } : null;
    },
    async createPromptVersion(input) {
      const t = findTemplate(input.teamId, input.name);
      if (!t) throw new PromptRegistryError("prompt_not_found", `Prompt "${input.name}" not found.`);
      const list = versions.get(t.id) ?? [];
      const nextVer = list.length > 0 ? Math.max(...list.map((v) => v.version)) + 1 : 1;
      const version: PromptVersionContract = {
        id: crypto.randomUUID(),
        team_id: input.teamId,
        prompt_id: t.id,
        version: nextVer,
        system_template: input.systemTemplate,
        user_template: input.userTemplate,
        variable_schema: structuredClone(input.variableSchema),
        metadata: structuredClone(input.metadata),
        created_by: input.createdBy ?? null,
        created_at: new Date().toISOString()
      };
      list.push(version);
      versions.set(t.id, list);
      return structuredClone(version);
    },
    async listPromptVersions(teamId, name) {
      const t = findTemplate(teamId, name);
      if (!t) return null;
      return [...(versions.get(t.id) ?? [])]
        .sort((a, b) => b.version - a.version)
        .map((v) => structuredClone(v));
    },
    async getPromptVersion(teamId, name, version) {
      const t = findTemplate(teamId, name);
      if (!t) return null;
      const v = (versions.get(t.id) ?? []).find((x) => x.version === version);
      return v ? { prompt: structuredClone(t), version: structuredClone(v) } : null;
    },
    async getActivePromptVersion(teamId, name) {
      const t = findTemplate(teamId, name);
      if (!t) return null;
      const dep = (deployments.get(t.id) ?? []).find((d) => d.is_active);
      if (!dep) return null;
      const v = (versions.get(t.id) ?? []).find((x) => x.id === dep.prompt_version_id);
      if (!v) return null;
      return {
        prompt: { ...structuredClone(t), active_version: dep.version },
        version: structuredClone(v),
        deployment: structuredClone(dep)
      };
    },
    async promotePromptVersion(input) {
      const t = findTemplate(input.teamId, input.name);
      if (!t) throw new PromptRegistryError("prompt_not_found", `Prompt "${input.name}" not found.`);
      const v = (versions.get(t.id) ?? []).find((x) => x.version === input.version);
      if (!v) throw new PromptRegistryError("prompt_version_not_found", `Version ${input.version} not found.`);
      const deps = deployments.get(t.id) ?? [];
      for (const d of deps) d.is_active = false;
      const next: PromptDeploymentContract = {
        id: crypto.randomUUID(),
        team_id: input.teamId,
        prompt_id: t.id,
        prompt_version_id: v.id,
        version: input.version,
        promoted_by: input.promotedBy ?? null,
        is_active: true,
        promoted_at: new Date().toISOString()
      };
      deps.push(next);
      deployments.set(t.id, deps);
      return {
        prompt: { ...structuredClone(t), active_version: input.version },
        deployment: structuredClone(next),
        version: structuredClone(v)
      };
    },
    async listDeployments(teamId, name) {
      const t = findTemplate(teamId, name);
      if (!t) return null;
      return [...(deployments.get(t.id) ?? [])]
        .reverse()
        .map((d) => structuredClone(d));
    }
  };
}

export function createInMemoryEvalRepo(): EvalRepository {
  const datasets = new Map<string, EvalDatasetRecord>();
  const cases = new Map<string, EvalDatasetCaseRecord[]>();
  const runs = new Map<string, EvalRunRecord>();
  const results = new Map<string, EvalResultRecord[]>();

  return {
    async createDataset(input) {
      if ([...datasets.values()].some((d) => d.team_id === input.teamId && d.name === input.name)) {
        throw new EvalRepositoryError("dataset_already_exists", `Dataset "${input.name}" already exists.`);
      }
      const now = new Date().toISOString();
      const d: EvalDatasetRecord = {
        id: crypto.randomUUID(),
        team_id: input.teamId,
        name: input.name,
        description: input.description,
        metadata: structuredClone(input.metadata),
        created_by: input.createdBy ?? null,
        created_at: now,
        updated_at: now,
        case_count: 0
      };
      datasets.set(d.id, d);
      cases.set(d.id, []);
      return structuredClone(d);
    },
    async listDatasets(teamId) {
      return [...datasets.values()]
        .filter((d) => d.team_id === teamId)
        .map((d) => ({ ...structuredClone(d), case_count: cases.get(d.id)?.length ?? 0 }));
    },
    async getDatasetWithCases(teamId, datasetId) {
      const d = datasets.get(datasetId);
      if (!d || d.team_id !== teamId) return null;
      const list = cases.get(datasetId) ?? [];
      return { dataset: { ...structuredClone(d), case_count: list.length }, cases: structuredClone(list) };
    },
    async addDatasetCases(teamId, datasetId, inputs) {
      const d = datasets.get(datasetId);
      if (!d || d.team_id !== teamId) {
        throw new EvalRepositoryError("dataset_not_found", "Dataset not found.");
      }
      const list = cases.get(datasetId) ?? [];
      if (list.length + inputs.length > MAX_EVAL_CASES_PER_DATASET) {
        throw new EvalRepositoryError(
          "dataset_case_limit_exceeded",
          `Dataset cannot exceed ${MAX_EVAL_CASES_PER_DATASET} cases (existing: ${list.length}, attempted: ${inputs.length}).`
        );
      }
      const seenKeys = new Set(list.map((c) => c.case_key));
      const staged: EvalDatasetCaseRecord[] = [];
      for (const item of inputs) {
        if (seenKeys.has(item.case_key)) {
          throw new EvalRepositoryError("dataset_case_conflict", `Duplicate case_key "${item.case_key}".`);
        }
        seenKeys.add(item.case_key);
        staged.push({
          id: crypto.randomUUID(),
          team_id: teamId,
          dataset_id: datasetId,
          case_key: item.case_key,
          variables: structuredClone(item.variables),
          expected_output: item.expected_output ?? null,
          expected_schema: item.expected_schema ? structuredClone(item.expected_schema) : null,
          rule: item.rule,
          metadata: structuredClone(item.metadata),
          created_at: new Date().toISOString()
        });
      }
      cases.set(datasetId, [...list, ...staged]);
      return structuredClone(staged);
    },
    async createRun(input) {
      const r: EvalRunRecord = {
        id: crypto.randomUUID(),
        team_id: input.teamId,
        dataset_id: input.datasetId,
        prompt_id: input.promptId,
        version_a_id: input.versionAId,
        version_a: input.versionA,
        version_b_id: input.versionBId,
        version_b: input.versionB,
        model_a: input.modelA,
        model_b: input.modelB,
        execution_mode: input.executionMode,
        status: "running",
        case_limit: input.caseLimit,
        summary: {},
        created_by: input.createdBy ?? null,
        created_at: new Date().toISOString(),
        completed_at: null
      };
      runs.set(r.id, r);
      results.set(r.id, []);
      return structuredClone(r);
    },
    async recordResult(input) {
      const rec: EvalResultRecord = {
        id: crypto.randomUUID(),
        team_id: input.teamId,
        run_id: input.runId,
        dataset_id: input.datasetId,
        case_id: input.caseId,
        combination_key: input.combinationKey,
        prompt_version_id: input.promptVersionId,
        prompt_version: input.promptVersion,
        provider: input.provider,
        model: input.model,
        execution_mode: input.executionMode,
        status: input.status,
        output_text: input.outputText,
        latency_ms: input.latencyMs,
        latency_source: input.latencySource,
        input_tokens: input.inputTokens,
        output_tokens: input.outputTokens,
        total_tokens: input.totalTokens,
        usage_available: input.usageAvailable,
        estimated_cost_inr: input.estimatedCostInr,
        cost_source: input.costSource,
        error_code: input.errorCode ?? null,
        error_message: input.errorMessage ?? null,
        failure_reason: input.failureReason ?? null,
        created_at: new Date().toISOString()
      };
      const list = results.get(input.runId) ?? [];
      if (list.some((r) => r.case_id === input.caseId && r.combination_key === input.combinationKey)) {
        throw new Error("Duplicate eval result for run/case/combination.");
      }
      list.push(rec);
      results.set(input.runId, list);
      return structuredClone(rec);
    },
    async completeRun(input) {
      const r = runs.get(input.runId);
      if (!r || r.team_id !== input.teamId || r.status !== "running") {
        throw new EvalRepositoryError("eval_run_not_found", "Eval run not found or already finalized.");
      }
      const updated: EvalRunRecord = {
        ...r,
        status: input.status,
        summary: structuredClone(input.summary),
        completed_at: new Date().toISOString()
      };
      runs.set(r.id, updated);
      return structuredClone(updated);
    },
    async getRunWithResults(teamId, runId) {
      const r = runs.get(runId);
      if (!r || r.team_id !== teamId) return null;
      return { run: structuredClone(r), results: structuredClone(results.get(runId) ?? []) };
    }
  };
}
