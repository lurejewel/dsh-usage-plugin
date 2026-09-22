// Worker entry for the session-log scan.
//
// The scan reads and inflates every session artifact (~tens of MB, seconds of
// synchronous CPU + zlib work). Running it on the harness's own thread stalls
// the whole web server for that long — long enough that unrelated subsystems
// that probe the server over HTTP conclude it is down (dsh-remote's bridge
// watchdog uses a 2s upstream probe). So the scan lives here instead, and the
// request handler just awaits a message.
//
// Messages: payload is a plain array of [dayKey, bucket] pairs, because a Map
// does not survive structured cloning as a Map on every path we care about.
import { parentPort, workerData } from 'node:worker_threads';
import { scanAllSessions } from './usage-history.js';

try {
  const byDay = scanAllSessions(workerData.sessionRoot);
  parentPort.postMessage({ ok: true, entries: [...byDay] });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String((e && e.message) || e) });
}
