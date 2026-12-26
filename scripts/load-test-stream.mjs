/**
 * Reproducible G2 streaming overhead load test (₹0 cost — mock upstream only).
 * Bundles apps/gateway/src/app.ts + tests/in-memory-repo.ts into a temp ESM module,
 * runs 50 concurrent SSE streaming requests through the real Hono gateway pipeline,
 * and measures gateway overhead excluding simulated upstream provider latency.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { build } from "esbuild";

const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY || 50);
const TOTAL_REQUESTS = Number(process.env.LOAD_TOTAL_REQUESTS || 50);
const SIMULATED_UPSTREAM_DELAY_MS = Number(process.env.LOAD_UPSTREAM_DELAY_MS || 15);
const CHUNK_COUNT = 3;

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function makeSseStream(delayMs) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      for (let i = 0; i < CHUNK_COUNT; i++) {
        const chunk = JSON.stringify({
          id: "chatcmpl-bench",
          object: "chat.completion.chunk",
          created: 1766752000,
          model: "openai/gpt-oss-20b",
          choices: [{ index: 0, delta: { content: `tok${i} ` }, finish_reason: i === CHUNK_COUNT - 1 ? "stop" : null }],
          ...(i === CHUNK_COUNT - 1 ? { usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } } : {})
        });
        controller.enqueue(encoder.encode(`data: ${chunk}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    }
  });
}

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tomato-bench-"));
const outFile = path.join(tmpDir, "bundle.mjs");

try {
  await build({
    stdin: {
      contents: `
        export { createApp } from "./apps/gateway/src/app.ts";
        export { createInMemoryTeamRepo } from "./apps/gateway/tests/in-memory-repo.ts";
      `,
      resolveDir: process.cwd(),
      loader: "ts"
    },
    bundle: true,
    platform: "node",
    format: "esm",
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);'
    },
    outfile: outFile,
    logLevel: "silent"
  });

  const mod = await import(pathToFileURL(outFile).href);
  const repo = mod.createInMemoryTeamRepo();
  const team = await repo.provisionTeam({
    rpmLimit: 100_000,
    keyRpmLimit: 100_000,
    tokenBudget: 10_000_000,
    budgetInr: 100_000
  });

  const env = {
    ENVIRONMENT: "test",
    SERVICE_VERSION: "0.1.0",
    GROQ_API_KEY: "gsk_bench_placeholder_not_real",
    CLOUDFLARE_ACCOUNT_ID: "acct-bench",
    CLOUDFLARE_API_TOKEN: "cf_bench_placeholder_not_real",
    SEMANTIC_CACHE_ENABLED: "false",
    ENFORCE_INR_BUDGET: "false"
  };

  async function runScenario(label, upstreamDelayMs) {
    const app = mod.createApp({
      teamRepository: repo,
      fetchImpl: async () =>
        new Response(makeSseStream(upstreamDelayMs), {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        })
    });

    const overheadsMs = [];
    const totalMs = [];
    let successes = 0;
    let errors = 0;

    // Warm-up single request
    const warm = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
        body: JSON.stringify({
          model: "groq/openai/gpt-oss-20b",
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: "user", content: "warmup" }]
        })
      },
      env
    );
    await warm.text();

    const startAll = performance.now();
    let nextIdx = 0;

    async function worker() {
      while (true) {
        const myIdx = nextIdx++;
        if (myIdx >= TOTAL_REQUESTS) break;
        const reqStart = performance.now();
        try {
          const res = await app.request(
            "/v1/chat/completions",
            {
              method: "POST",
              headers: { "content-type": "application/json", authorization: `Bearer ${team.apiKey}` },
              body: JSON.stringify({
                model: "groq/openai/gpt-oss-20b",
                stream: true,
                stream_options: { include_usage: true },
                messages: [{ role: "user", content: `bench-${myIdx}` }]
              })
            },
            env
          );
          const body = await res.text();
          const elapsed = performance.now() - reqStart;
          if (res.status === 200 && body.includes("[DONE]")) {
            successes++;
            totalMs.push(elapsed);
            overheadsMs.push(Math.max(0, elapsed - upstreamDelayMs));
          } else {
            errors++;
          }
        } catch {
          errors++;
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, TOTAL_REQUESTS) }, () => worker()));
    const wallMs = performance.now() - startAll;
    overheadsMs.sort((a, b) => a - b);
    totalMs.sort((a, b) => a - b);
    const mem = process.memoryUsage();

    return {
      scenario: label,
      upstream_delay_ms: upstreamDelayMs,
      concurrency: CONCURRENCY,
      total_requests: TOTAL_REQUESTS,
      successes,
      errors,
      error_rate_pct: Number(((errors / TOTAL_REQUESTS) * 100).toFixed(2)),
      wall_ms: Number(wallMs.toFixed(2)),
      throughput_rps: Number(((TOTAL_REQUESTS / wallMs) * 1000).toFixed(2)),
      total_p50_ms: Number(percentile(totalMs, 50).toFixed(2)),
      total_p95_ms: Number(percentile(totalMs, 95).toFixed(2)),
      gateway_overhead_p50_ms: Number(percentile(overheadsMs, 50).toFixed(2)),
      gateway_overhead_p95_ms: Number(percentile(overheadsMs, 95).toFixed(2)),
      gateway_overhead_max_ms: Number((overheadsMs[overheadsMs.length - 1] ?? 0).toFixed(2)),
      rss_mb: Number((mem.rss / 1024 / 1024).toFixed(1)),
      heap_used_mb: Number((mem.heapUsed / 1024 / 1024).toFixed(1))
    };
  }

  const s0 = await runScenario("mock_upstream_0ms", 0);
  const s1 = await runScenario(`mock_upstream_${SIMULATED_UPSTREAM_DELAY_MS}ms`, SIMULATED_UPSTREAM_DELAY_MS);
  console.log(
    JSON.stringify(
      {
        node: process.version,
        cpus: os.cpus().length,
        platform: `${os.platform()}-${os.arch()}`,
        methodology:
          "In-process Hono app.request() with in-memory TeamRepository and mocked SSE upstream (excludes PostgreSQL/Hyperdrive network RTT and real LLM latency).",
        scenarios: [s0, s1]
      },
      null,
      2
    )
  );
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
