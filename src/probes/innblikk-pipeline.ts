import { fetchWithRetry } from "../lib/fetch";
import { bqQuery } from "../lib/bigquery";
import { log, logError } from "../lib/log";
import type { Probe, ProbeContext, ProbeResult } from "../lib/runner";

// BQ polling delays: wait this long before each attempt.
// First wait is 5m (pipeline baseline), then shorter retries with gradual backoff.
// Sequence: 5m, 30s, 30s, 60s, 3m, 5m, 5m → cumulative max ~20 min.
// Exhausting attempts means delivery was not confirmed within this window,
// not that the event is permanently lost: it may still arrive later.
const BQ_POLL_DELAYS_MS = [5, 0.5, 0.5, 1, 3, 5, 5].map((m) => m * 1000 * 60);

const ENVIRONMENT_CONFIG = {
  prod: {
    ingressUrl: "https://reops-event-proxy.nav.no",
    bqProject: "team-researchops-prod-01d6",
    bqDataset: "umami_views",
    websiteId: "8f25f313-f86f-44fa-aef3-0b0dc1fc480a",
  },
  dev: {
    ingressUrl: "https://reops-event-proxy.ekstern.dev.nav.no",
    bqProject: "team-researchops-dev-4396",
    bqDataset: "umami_views",
    websiteId: "aa53f050-7caa-4873-9d0d-d746f8fef256",
  },
  test: {
    ingressUrl: "https://reops-event-proxy-test.ekstern.dev.nav.no",
    bqProject: "team-researchops-dev-4396",
    bqDataset: "umami_views_test",
    websiteId: "9b76cfb2-0c31-4898-b109-c9c1ebf721fc",
  },
};

const BQ_VIEW = "event_data";

const INGRESS_PAYLOAD = (websiteId: string, probeId: string) => ({
  type: "event",
  payload: {
    website: websiteId,
    data: { probe_id: probeId },
  },
});

async function sendProbeEvent(
  url: string,
  websiteId: string,
  probeId: string,
  signal: AbortSignal,
) {
  return fetchWithRetry({
    url,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Opt-Out-Filters": "uuid",
    },
    body: JSON.stringify(INGRESS_PAYLOAD(websiteId, probeId)),
    signal,
  });
}

async function checkBigQuery(
  bqProject: string,
  bqDataset: string,
  websiteId: string,
  probeId: string,
  sentAt: number,
): Promise<{ found: boolean; requestSummary: string; query: string }> {
  // Query the end-user-facing view (custom_umami_view_event_data) which reads from
  // event_data_transformed — populated by the scheduled query every 5 minutes.
  // event_parameters is a REPEATED RECORD; UNNEST to search within it.
  const query = `
    SELECT COUNT(*) AS cnt
    FROM \`${bqProject}.${bqDataset}.${BQ_VIEW}\`,
    UNNEST(event_parameters) AS param
    WHERE website_id = @website_id
      AND created_at >= @sent_at
      AND param.data_key = 'probe_id'
      AND param.string_value = @probe_id
  `;
  const result = await bqQuery(bqProject, query, [
    { name: "website_id", type: "STRING", value: websiteId },
    {
      name: "sent_at",
      type: "TIMESTAMP",
      value: new Date(sentAt).toISOString(),
    },
    { name: "probe_id", type: "STRING", value: probeId },
  ]);
  const cnt = parseInt(result.rows?.[0]?.f?.[0]?.v ?? "0", 10);
  return {
    found: cnt > 0,
    requestSummary: result.requestSummary,
    query: result.query,
  };
}

const createPipelineProbe = (
  name: string,
  { ingressUrl, bqProject, bqDataset, websiteId }: { ingressUrl: string; bqProject: string; bqDataset: string; websiteId: string },
): Probe => ({
  name,
  schedule: { type: "interval", ms: 30_000 },

  async run({ runId, signal, setProbeId }: ProbeContext): Promise<ProbeResult> {
    const probeId = crypto.randomUUID();
    const start = Date.now();

    const url = `${ingressUrl}/api/send`;
    const ingress = await sendProbeEvent(url, websiteId, probeId, signal);
    const ingressDetails = ingress.requestSummary;

    if (ingress.statusCode < 200 || ingress.statusCode >= 300) {
      logError({
        event: "probe.ingress_failed",
        probe: name,
        run_id: runId,
        probe_id: probeId,
        ingress_url: url,
        status_code: ingress.statusCode,
      });
      return {
        ok: false,
        probeId,
        message: `Ingress ${url} returned HTTP ${ingress.statusCode}`,
        errorDetails: `Ingress request failed — see ingress details below.`,
        ingressDetails,
        durationMs: Date.now() - start,
      };
    }

    // Ingress accepted — probeId is now known, surface it on the running dot
    setProbeId(probeId);

    const totalMaxMs = BQ_POLL_DELAYS_MS.reduce((a, b) => a + b, 0);
    log({
      event: "probe.sent",
      probe: name,
      run_id: runId,
      probe_id: probeId,
      attempts: BQ_POLL_DELAYS_MS.length,
      max_wait_ms: totalMaxMs,
    });

    let lastBq: Awaited<ReturnType<typeof checkBigQuery>> | null = null;

    for (let attempt = 0; attempt < BQ_POLL_DELAYS_MS.length; attempt++) {
      const delayMs = BQ_POLL_DELAYS_MS[attempt];

      log({
        event: "probe.bq_wait",
        probe: name,
        run_id: runId,
        probe_id: probeId,
        attempt,
        delay_ms: delayMs,
      });

      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, delayMs);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            reject(signal.reason);
          },
          { once: true },
        );
      });

      lastBq = await checkBigQuery(bqProject, bqDataset, websiteId, probeId, start);
      const durationMs = Date.now() - start;

      if (lastBq.found) {
        log({
          event: "probe.found",
          probe: name,
          run_id: runId,
          probe_id: probeId,
          attempt,
          duration_ms: durationMs,
        });
        return {
          ok: true,
          probeId,
          ingressDetails,
          bqDetails: lastBq.requestSummary,
          bqQuery: lastBq.query,
          durationMs,
          retries: attempt,
        };
      }

      logError({
        event: "probe.bq_not_found_yet",
        probe: name,
        run_id: runId,
        probe_id: probeId,
        attempt,
        duration_ms: durationMs,
      });
    }

    // All attempts exhausted
    const durationMs = Date.now() - start;
    const totalWaitMin = Math.round(totalMaxMs / 60000);
    logError({
      event: "probe.not_found",
      probe: name,
      run_id: runId,
      probe_id: probeId,
      duration_ms: durationMs,
      attempts: BQ_POLL_DELAYS_MS.length,
    });
    return {
      ok: false,
      probeId,
      message: `Probe event not observed in BigQuery after ${BQ_POLL_DELAYS_MS.length} checks (configured polling waits: ~${totalWaitMin} min). It may still arrive later; event loss is not confirmed.`,
      errorDetails: `probe_id: ${probeId}\nSent at: ${new Date(start).toISOString()}`,
      ingressDetails,
      bqDetails: lastBq?.requestSummary,
      bqQuery: lastBq?.query,
      durationMs,
      retries: BQ_POLL_DELAYS_MS.length,
    };
  },
});

export function getInnblikkPipelineProbes(): Probe[] {
  const environment = (process.env.ENVIRONMENT ?? "").toLowerCase();
  if (environment === "prod" || environment === "production") {
    return [createPipelineProbe("innblikk-pipeline", ENVIRONMENT_CONFIG.prod)];
  }

  return [
    createPipelineProbe("innblikk-pipeline", ENVIRONMENT_CONFIG.dev),
    createPipelineProbe("innblikk-pipeline-test", ENVIRONMENT_CONFIG.test),
  ];
}
