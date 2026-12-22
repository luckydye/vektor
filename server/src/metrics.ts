import { eq, sql } from "drizzle-orm";
import { corePlatform } from "#core/client.ts";
import { getAuthDb } from "#db/client/connection.ts";
import { one } from "#db/client/query.ts";
import { spaceIndex, user } from "#db/schema/auth.ts";
import { liveRunCount } from "#jobs/workflowRuns.ts";
import {
  collectProcessMetrics,
  formatPrometheusMetrics,
  type MetricLine,
} from "#observability/metrics.ts";
import type { Platform } from "#platform/platform.ts";

async function activeSpaceCount(platform: Platform): Promise<number> {
  const row = await one(
    getAuthDb(platform)
      .select({ total: sql<number>`count(*)` })
      .from(spaceIndex)
      .where(eq(spaceIndex.status, "active")),
  );
  return row?.total ?? 0;
}

async function userCount(platform: Platform): Promise<number> {
  const row = await one(
    getAuthDb(platform).select({ total: sql<number>`count(*)` }).from(user),
  );
  return row?.total ?? 0;
}

async function collectAppMetrics(platform: Platform): Promise<MetricLine[]> {
  const [spaces, users, core, jobQueue] = await Promise.all([
    activeSpaceCount(platform),
    userCount(platform),
    corePlatform(),
    platform.jobs.stats(),
  ]);
  const search = core.searchStats();

  return [
    {
      name: "vektor_search_candidates_total",
      help: "Document rows scored by query searches.",
      type: "counter",
      value: search.candidates,
    },
    {
      name: "vektor_search_embeddings_loaded_bytes_total",
      help: "Stored embedding text read by query searches, in bytes.",
      type: "counter",
      value: search.embeddingBytes,
    },
    {
      name: "vektor_embedding_queue_depth",
      help: "Texts waiting for or being embedded by the embedding model.",
      type: "gauge",
      value: search.pendingEmbeddings,
    },
    {
      name: "vektor_spaces_total",
      help: "Number of active spaces.",
      type: "gauge",
      value: spaces,
    },
    {
      name: "vektor_users_total",
      help: "Number of registered users.",
      type: "gauge",
      value: users,
    },
    {
      name: "vektor_space_databases_open",
      help: "Space database connections held open. Each local one owns worker threads.",
      type: "gauge",
      value: core.openSpaceCount(),
    },
    {
      name: "vektor_job_queue_active",
      help: "Job executions currently holding a worker slot.",
      type: "gauge",
      value: jobQueue.active,
    },
    {
      name: "vektor_job_queue_waiting",
      help: "Job executions waiting for a free worker slot.",
      type: "gauge",
      value: jobQueue.waiting,
    },
    {
      name: "vektor_jobs_queued_total",
      help: "Total number of job executions queued since start.",
      type: "counter",
      value: jobQueue.queuedTotal,
    },
    {
      name: "vektor_jobs_succeeded_total",
      help: "Total number of job executions that completed successfully since start.",
      type: "counter",
      value: jobQueue.succeededTotal,
    },
    {
      name: "vektor_jobs_failed_total",
      help: "Total number of job executions that failed, were cancelled, or timed out since start.",
      type: "counter",
      value: jobQueue.failedTotal,
    },
    {
      name: "vektor_workflow_runs_active",
      help: "Workflow runs currently executing in-process.",
      type: "gauge",
      value: liveRunCount(),
    },
  ];
}

export async function renderPrometheusMetrics(platform: Platform): Promise<string> {
  const metrics = await Promise.all([
    collectProcessMetrics(),
    collectAppMetrics(platform),
  ]);
  return formatPrometheusMetrics(metrics.flat());
}
