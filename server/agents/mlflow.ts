/**
 * Minimal MLflow tracking client over its REST API — no Python in this repo.
 * Point MLFLOW_TRACKING_URI at a tracking server (default: the shared server on
 * the Mac mini, tailnet only; `http://localhost:5000` for a local `mlflow ui`,
 * though macOS AirPlay Receiver also uses port 5000). Every method degrades to a
 * no-op (with one warning) when the server is unreachable, so harnesses run
 * fine without MLflow and log automatically when it's up.
 */

export class Mlflow {
  private base: string;
  private dead = false;
  private warned = false;

  constructor(base = process.env.MLFLOW_TRACKING_URI ?? 'https://minis-mac-mini.tail43dd46.ts.net:5443') {
    this.base = base.replace(/\/$/, '');
  }

  private async call<T>(path: string, body?: unknown, method = 'POST'): Promise<T | null> {
    if (this.dead) return null;
    try {
      const res = await fetch(`${this.base}/api/2.0/mlflow/${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(4000),
      });
      // 404 is a NORMAL answer (e.g. get-by-name before the experiment exists)
      // and 400 carries an MLflow error body — only transport-level failures
      // should disable tracking.
      if (!res.ok && res.status !== 400 && res.status !== 404) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as T;
    } catch (err) {
      if (!this.warned) {
        console.log(`[mlflow] tracking disabled (${err instanceof Error ? err.message : err}) — set MLFLOW_TRACKING_URI or run \`mlflow ui\``);
        this.warned = true;
      }
      this.dead = true;
      return null;
    }
  }

  /** Get-or-create an experiment; returns its id (or null when disabled). */
  async experiment(name: string): Promise<string | null> {
    const found = await this.call<{ experiment?: { experiment_id: string } }>(
      `experiments/get-by-name?experiment_name=${encodeURIComponent(name)}`,
      undefined,
      'GET',
    );
    if (found?.experiment) return found.experiment.experiment_id;
    const created = await this.call<{ experiment_id?: string }>('experiments/create', { name });
    return created?.experiment_id ?? null;
  }

  async startRun(experimentName: string, runName: string, params: Record<string, unknown>): Promise<string | null> {
    const expId = await this.experiment(experimentName);
    if (!expId) return null;
    const run = await this.call<{ run?: { info: { run_id: string } } }>('runs/create', {
      experiment_id: expId,
      run_name: runName,
      start_time: Date.now(),
      tags: [{ key: 'mlflow.runName', value: runName }],
    });
    const runId = run?.run?.info.run_id ?? null;
    if (runId && Object.keys(params).length) {
      await this.call('runs/log-batch', {
        run_id: runId,
        params: Object.entries(params).map(([key, value]) => ({ key, value: String(value) })),
      });
    }
    return runId;
  }

  async logMetrics(runId: string | null, metrics: Record<string, number>, step = 0) {
    if (!runId) return;
    const timestamp = Date.now();
    await this.call('runs/log-batch', {
      run_id: runId,
      metrics: Object.entries(metrics)
        .filter(([, v]) => Number.isFinite(v))
        .map(([key, value]) => ({ key, value, timestamp, step })),
    });
  }

  async endRun(runId: string | null, status: 'FINISHED' | 'FAILED' = 'FINISHED') {
    if (!runId) return;
    await this.call('runs/update', { run_id: runId, status, end_time: Date.now() });
  }
}
