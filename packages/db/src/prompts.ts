import type {
  PromptDeploymentContract,
  PromptTemplateContract,
  PromptVariableSchemaMap,
  PromptVersionContract
} from "@tomato-ai/contracts";
import { createPgClientRunner, withTenantTransaction, type DbRunner } from "./client";

export class PromptRegistryError extends Error {
  constructor(
    readonly code:
      | "prompt_not_found"
      | "prompt_already_exists"
      | "prompt_version_not_found"
      | "prompt_no_active_version",
    message: string
  ) {
    super(message);
    this.name = "PromptRegistryError";
  }
}

export interface CreatePromptInput {
  readonly teamId: string;
  readonly name: string;
  readonly description: string;
  readonly systemTemplate: string;
  readonly userTemplate: string;
  readonly variableSchema: PromptVariableSchemaMap;
  readonly metadata: Record<string, unknown>;
  readonly createdBy?: string | null;
}

export interface CreatePromptVersionInput {
  readonly teamId: string;
  readonly name: string;
  readonly systemTemplate: string;
  readonly userTemplate: string;
  readonly variableSchema: PromptVariableSchemaMap;
  readonly metadata: Record<string, unknown>;
  readonly createdBy?: string | null;
}

export interface PromotePromptInput {
  readonly teamId: string;
  readonly name: string;
  readonly version: number;
  readonly promotedBy?: string | null;
}

export interface CreatePromptResult {
  readonly prompt: PromptTemplateContract;
  readonly version: PromptVersionContract;
  readonly deployment: PromptDeploymentContract;
}

export interface PromotePromptResult {
  readonly prompt: PromptTemplateContract;
  readonly deployment: PromptDeploymentContract;
  readonly version: PromptVersionContract;
}

export interface PromptRepository {
  createPrompt(input: CreatePromptInput): Promise<CreatePromptResult>;
  listPrompts(teamId: string): Promise<PromptTemplateContract[]>;
  getPromptByName(teamId: string, name: string): Promise<PromptTemplateContract | null>;
  createPromptVersion(input: CreatePromptVersionInput): Promise<PromptVersionContract>;
  listPromptVersions(teamId: string, name: string): Promise<PromptVersionContract[] | null>;
  getPromptVersion(
    teamId: string,
    name: string,
    version: number
  ): Promise<{ prompt: PromptTemplateContract; version: PromptVersionContract } | null>;
  getActivePromptVersion(
    teamId: string,
    name: string
  ): Promise<{
    prompt: PromptTemplateContract;
    version: PromptVersionContract;
    deployment: PromptDeploymentContract;
  } | null>;
  promotePromptVersion(input: PromotePromptInput): Promise<PromotePromptResult>;
  listDeployments(teamId: string, name: string): Promise<PromptDeploymentContract[] | null>;
}

interface PromptTemplateRow extends Record<string, unknown> {
  id: string;
  team_id: string;
  name: string;
  description: string;
  metadata: Record<string, unknown>;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  active_version?: number | null;
}

interface PromptVersionRow extends Record<string, unknown> {
  id: string;
  team_id: string;
  prompt_id: string;
  version: number;
  system_template: string;
  user_template: string;
  variable_schema: PromptVariableSchemaMap;
  metadata: Record<string, unknown>;
  created_by: string | null;
  created_at: Date | string;
}

interface PromptDeploymentRow extends Record<string, unknown> {
  id: string;
  team_id: string;
  prompt_id: string;
  prompt_version_id: string;
  version: number;
  promoted_by: string | null;
  is_active: boolean;
  promoted_at: Date | string;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapTemplate(row: PromptTemplateRow): PromptTemplateContract {
  return {
    id: row.id,
    team_id: row.team_id,
    name: row.name,
    description: row.description,
    metadata: row.metadata ?? {},
    created_by: row.created_by ?? null,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    ...(row.active_version !== undefined
      ? { active_version: row.active_version === null ? null : Number(row.active_version) }
      : {})
  };
}

function mapVersion(row: PromptVersionRow): PromptVersionContract {
  return {
    id: row.id,
    team_id: row.team_id,
    prompt_id: row.prompt_id,
    version: Number(row.version),
    system_template: row.system_template,
    user_template: row.user_template,
    variable_schema: row.variable_schema ?? {},
    metadata: row.metadata ?? {},
    created_by: row.created_by ?? null,
    created_at: toIso(row.created_at)
  };
}

function mapDeployment(row: PromptDeploymentRow): PromptDeploymentContract {
  return {
    id: row.id,
    team_id: row.team_id,
    prompt_id: row.prompt_id,
    prompt_version_id: row.prompt_version_id,
    version: Number(row.version),
    promoted_by: row.promoted_by ?? null,
    is_active: Boolean(row.is_active),
    promoted_at: toIso(row.promoted_at)
  };
}

export function createPromptRepository(run: DbRunner): PromptRepository {
  return {
    async createPrompt(input: CreatePromptInput): Promise<CreatePromptResult> {
      return run(async (client) => {
        return withTenantTransaction(client, input.teamId, async (tx) => {
          let templateRes;
          try {
            templateRes = await tx.query<PromptTemplateRow>(
              `INSERT INTO prompt_templates (team_id, name, description, metadata, created_by)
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
          } catch (err) {
            if ((err as { code?: string }).code === "23505") {
              throw new PromptRegistryError(
                "prompt_already_exists",
                `Prompt "${input.name}" already exists for this team.`
              );
            }
            throw err;
          }

          const templateRow = templateRes.rows[0]!;
          const versionRes = await tx.query<PromptVersionRow>(
            `INSERT INTO prompt_versions (
               team_id, prompt_id, version, system_template, user_template, variable_schema, metadata, created_by
             )
             VALUES ($1, $2, 1, $3, $4, $5::jsonb, $6::jsonb, $7)
             RETURNING id, team_id, prompt_id, version, system_template, user_template, variable_schema, metadata, created_by, created_at`,
            [
              input.teamId,
              templateRow.id,
              input.systemTemplate,
              input.userTemplate,
              JSON.stringify(input.variableSchema ?? {}),
              JSON.stringify(input.metadata ?? {}),
              input.createdBy ?? null
            ]
          );
          const versionRow = versionRes.rows[0]!;

          const depRes = await tx.query<PromptDeploymentRow>(
            `INSERT INTO prompt_deployments (team_id, prompt_id, prompt_version_id, version, promoted_by, is_active)
             VALUES ($1, $2, $3, 1, $4, TRUE)
             RETURNING id, team_id, prompt_id, prompt_version_id, version, promoted_by, is_active, promoted_at`,
            [input.teamId, templateRow.id, versionRow.id, input.createdBy ?? null]
          );
          return {
            prompt: { ...mapTemplate(templateRow), active_version: 1 },
            version: mapVersion(versionRow),
            deployment: mapDeployment(depRes.rows[0]!)
          };
        });
      });
    },

    async listPrompts(teamId: string): Promise<PromptTemplateContract[]> {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const res = await tx.query<PromptTemplateRow>(
            `SELECT p.id, p.team_id, p.name, p.description, p.metadata, p.created_by, p.created_at, p.updated_at,
                    d.version AS active_version
               FROM prompt_templates p
          LEFT JOIN prompt_deployments d
                 ON d.prompt_id = p.id AND d.team_id = p.team_id AND d.is_active = TRUE
              WHERE p.team_id = $1
              ORDER BY p.created_at DESC`,
            [teamId]
          );
          return res.rows.map(mapTemplate);
        });
      });
    },

    async getPromptByName(teamId: string, name: string) {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const res = await tx.query<PromptTemplateRow>(
            `SELECT p.id, p.team_id, p.name, p.description, p.metadata, p.created_by, p.created_at, p.updated_at,
                    d.version AS active_version
               FROM prompt_templates p
          LEFT JOIN prompt_deployments d
                 ON d.prompt_id = p.id AND d.team_id = p.team_id AND d.is_active = TRUE
              WHERE p.team_id = $1 AND p.name = $2`,
            [teamId, name]
          );
          return res.rows[0] ? mapTemplate(res.rows[0]) : null;
        });
      });
    },

    async createPromptVersion(input: CreatePromptVersionInput) {
      return run(async (client) => {
        return withTenantTransaction(client, input.teamId, async (tx) => {
          const promptRes = await tx.query<{ id: string }>(
            `SELECT id FROM prompt_templates WHERE team_id = $1 AND name = $2 FOR UPDATE`,
            [input.teamId, input.name]
          );
          const promptRow = promptRes.rows[0];
          if (!promptRow) {
            throw new PromptRegistryError(
              "prompt_not_found",
              `Prompt "${input.name}" was not found.`
            );
          }

          const nextRes = await tx.query<{ next_version: number }>(
            `SELECT COALESCE(MAX(version), 0)::integer + 1 AS next_version
               FROM prompt_versions
              WHERE team_id = $1 AND prompt_id = $2`,
            [input.teamId, promptRow.id]
          );
          const nextVersion = Number(nextRes.rows[0]?.next_version ?? 1);

          const versionRes = await tx.query<PromptVersionRow>(
            `INSERT INTO prompt_versions (
               team_id, prompt_id, version, system_template, user_template, variable_schema, metadata, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
             RETURNING id, team_id, prompt_id, version, system_template, user_template, variable_schema, metadata, created_by, created_at`,
            [
              input.teamId,
              promptRow.id,
              nextVersion,
              input.systemTemplate,
              input.userTemplate,
              JSON.stringify(input.variableSchema ?? {}),
              JSON.stringify(input.metadata ?? {}),
              input.createdBy ?? null
            ]
          );

          await tx.query(
            `UPDATE prompt_templates SET updated_at = NOW() WHERE id = $1 AND team_id = $2`,
            [promptRow.id, input.teamId]
          );

          return mapVersion(versionRes.rows[0]!);
        });
      });
    },

    async listPromptVersions(teamId: string, name: string) {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const promptRes = await tx.query<{ id: string }>(
            `SELECT id FROM prompt_templates WHERE team_id = $1 AND name = $2`,
            [teamId, name]
          );
          const promptRow = promptRes.rows[0];
          if (!promptRow) return null;
          const res = await tx.query<PromptVersionRow>(
            `SELECT id, team_id, prompt_id, version, system_template, user_template, variable_schema, metadata, created_by, created_at
               FROM prompt_versions
              WHERE team_id = $1 AND prompt_id = $2
              ORDER BY version DESC`,
            [teamId, promptRow.id]
          );
          return res.rows.map(mapVersion);
        });
      });
    },

    async getPromptVersion(teamId: string, name: string, version: number) {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const promptRes = await tx.query<PromptTemplateRow>(
            `SELECT id, team_id, name, description, metadata, created_by, created_at, updated_at
               FROM prompt_templates WHERE team_id = $1 AND name = $2`,
            [teamId, name]
          );
          const promptRow = promptRes.rows[0];
          if (!promptRow) return null;
          const vRes = await tx.query<PromptVersionRow>(
            `SELECT id, team_id, prompt_id, version, system_template, user_template, variable_schema, metadata, created_by, created_at
               FROM prompt_versions WHERE team_id = $1 AND prompt_id = $2 AND version = $3`,
            [teamId, promptRow.id, version]
          );
          return vRes.rows[0]
            ? { prompt: mapTemplate(promptRow), version: mapVersion(vRes.rows[0]) }
            : null;
        });
      });
    },

    async getActivePromptVersion(teamId: string, name: string) {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const promptRes = await tx.query<PromptTemplateRow>(
            `SELECT id, team_id, name, description, metadata, created_by, created_at, updated_at
               FROM prompt_templates WHERE team_id = $1 AND name = $2`,
            [teamId, name]
          );
          const promptRow = promptRes.rows[0];
          if (!promptRow) return null;
          const depRes = await tx.query<PromptDeploymentRow>(
            `SELECT id, team_id, prompt_id, prompt_version_id, version, promoted_by, is_active, promoted_at
               FROM prompt_deployments WHERE team_id = $1 AND prompt_id = $2 AND is_active = TRUE`,
            [teamId, promptRow.id]
          );
          const depRow = depRes.rows[0];
          if (!depRow) return null;
          const vRes = await tx.query<PromptVersionRow>(
            `SELECT id, team_id, prompt_id, version, system_template, user_template, variable_schema, metadata, created_by, created_at
               FROM prompt_versions WHERE team_id = $1 AND id = $2 AND prompt_id = $3`,
            [teamId, depRow.prompt_version_id, promptRow.id]
          );
          const vRow = vRes.rows[0];
          if (!vRow) return null;
          return {
            prompt: { ...mapTemplate(promptRow), active_version: Number(depRow.version) },
            version: mapVersion(vRow),
            deployment: mapDeployment(depRow)
          };
        });
      });
    },

    async promotePromptVersion(input: PromotePromptInput): Promise<PromotePromptResult> {
      return run(async (client) => {
        return withTenantTransaction(client, input.teamId, async (tx) => {
          const promptRes = await tx.query<PromptTemplateRow>(
            `SELECT id, team_id, name, description, metadata, created_by, created_at, updated_at
               FROM prompt_templates WHERE team_id = $1 AND name = $2 FOR UPDATE`,
            [input.teamId, input.name]
          );
          const promptRow = promptRes.rows[0];
          if (!promptRow) {
            throw new PromptRegistryError(
              "prompt_not_found",
              `Prompt "${input.name}" was not found.`
            );
          }
          const vRes = await tx.query<PromptVersionRow>(
            `SELECT id, team_id, prompt_id, version, system_template, user_template, variable_schema, metadata, created_by, created_at
               FROM prompt_versions WHERE team_id = $1 AND prompt_id = $2 AND version = $3`,
            [input.teamId, promptRow.id, input.version]
          );
          const vRow = vRes.rows[0];
          if (!vRow) {
            throw new PromptRegistryError(
              "prompt_version_not_found",
              `Version ${input.version} was not found for prompt "${input.name}".`
            );
          }

          await tx.query(
            `UPDATE prompt_deployments SET is_active = FALSE
              WHERE team_id = $1 AND prompt_id = $2 AND is_active = TRUE`,
            [input.teamId, promptRow.id]
          );
          const depRes = await tx.query<PromptDeploymentRow>(
            `INSERT INTO prompt_deployments (team_id, prompt_id, prompt_version_id, version, promoted_by, is_active)
             VALUES ($1, $2, $3, $4, $5, TRUE)
             RETURNING id, team_id, prompt_id, prompt_version_id, version, promoted_by, is_active, promoted_at`,
            [input.teamId, promptRow.id, vRow.id, input.version, input.promotedBy ?? null]
          );
          await tx.query(
            `UPDATE prompt_templates SET updated_at = NOW() WHERE id = $1 AND team_id = $2`,
            [promptRow.id, input.teamId]
          );

          return {
            prompt: { ...mapTemplate(promptRow), active_version: input.version },
            deployment: mapDeployment(depRes.rows[0]!),
            version: mapVersion(vRow)
          };
        });
      });
    },

    async listDeployments(teamId: string, name: string) {
      return run(async (client) => {
        return withTenantTransaction(client, teamId, async (tx) => {
          const promptRes = await tx.query<{ id: string }>(
            `SELECT id FROM prompt_templates WHERE team_id = $1 AND name = $2`,
            [teamId, name]
          );
          const promptRow = promptRes.rows[0];
          if (!promptRow) return null;
          const res = await tx.query<PromptDeploymentRow>(
            `SELECT id, team_id, prompt_id, prompt_version_id, version, promoted_by, is_active, promoted_at
               FROM prompt_deployments WHERE team_id = $1 AND prompt_id = $2
              ORDER BY promoted_at DESC`,
            [teamId, promptRow.id]
          );
          return res.rows.map(mapDeployment);
        });
      });
    }
  };
}

export function createPostgresPromptRepository(connectionString: string): PromptRepository {
  return createPromptRepository(createPgClientRunner(connectionString));
}
