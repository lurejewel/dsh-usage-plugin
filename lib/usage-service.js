// Off-event-loop usage history service.
//
// `GET /api/dsh-usage/stats` must never run the session scan on the server's
// thread: the scan is synchronous, takes seconds on a large history, and while
// it runs the whole harness web server is unresponsive. That is not just a
// latency problem — anything that health-checks the server over HTTP treats it
// as down (dsh-remote's bridge watchdog probes http://127.0.0.1:3080/ with a 2s
// timeout and kills the tunnel when it fails).
//
// So: scan in a worker thread, cache the result briefly, and de-duplicate
// concurrent requests onto one scan.
import { Worker } from 'node:worker_threads';
import { summarizeUsage } from './usage-history.js';

/** How long a completed scan may be reused. */
const CACHE_TTL_MS = 15_000;
/** Hard ceiling on one scan, so a wedged worker cannot leak forever. */
const SCAN_TIMEOUT_MS = 120_000;

let cache = null; // { at: number, entries: Array<[string, object]> }
let inflight = null; // Promise<Array<[string, object]>> for the scan in progress

/** Test seam: drop the cache and wait out any in-flight scan. */
export function resetUsageCache() {
  cache = null;
  inflight = null;
}

/** Test seam: override the cache TTL (0 disables reuse). */
export let cacheTtlMs = CACHE_TTL_MS;
export function setCacheTtlMs(ms) {
  cacheTtlMs = Number(ms) || 0;
}

/**
 * Run one scan inside a fresh worker thread and resolve its day entries.
 * The worker is terminated on completion, on error and on timeout — it exists
 * for exactly one scan, so a crash or a hang cannot poison later requests.
 */
export function scanInWorker(sessionRoot, timeoutMs = SCAN_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(new URL('./usage-scan-worker.js', import.meta.url), {
        workerData: { sessionRoot },
      });
    } catch (e) {
      reject(e);
      return;
    }
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      fn(arg);
    };
    const timer = setTimeout(
      () => finish(reject, new Error(`usage scan timed out after ${timeoutMs}ms`)),
      timeoutMs
    );
    timer.unref?.();
    worker.on('message', (msg) => {
      if (msg && msg.ok) finish(resolve, msg.entries);
      else finish(reject, new Error((msg && msg.error) || 'usage scan failed'));
    });
    worker.on('error', (e) => finish(reject, e));
    worker.on('exit', (code) => finish(reject, new Error(`usage scan worker exited with code ${code}`)));
  });
}

/**
 * Usage history for the stats route.
 *
 * `fresh` bypasses the cache (the panel's refresh button asks for it). Even a
 * fresh call may join a scan that is already running — the result of that scan
 * is by definition newer than its own start.
 */
export async function computeUsageHistoryAsync(sessionRoot, windowDays = 7, opts = {}) {
  const fresh = opts.fresh === true;
  const ttl = opts.cacheTtlMs === undefined ? cacheTtlMs : opts.cacheTtlMs;
  if (!fresh && cache !== null && Date.now() - cache.at < ttl) {
    return summarizeUsage(new Map(cache.entries), windowDays);
  }
  if (inflight === null) {
    inflight = scanInWorker(sessionRoot)
      .then((entries) => {
        cache = { at: Date.now(), entries };
        return entries;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return summarizeUsage(new Map(await inflight), windowDays);
}
