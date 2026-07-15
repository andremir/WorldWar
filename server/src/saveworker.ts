/**
 * Snapshot worker (Option A+ 2d): JSON-serializes and writes the world
 * snapshot off the sim thread. The world arrives via structured clone
 * (native, far cheaper than stringify); the atomic tmp+rename write pattern
 * matches the old in-process saver.
 */
import { parentPort } from 'node:worker_threads';
import { rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

parentPort!.on('message', async ({ world, file }: { world: unknown; file: string }) => {
  try {
    await writeFile(file + '.tmp', JSON.stringify(world));
    // Keep the previous good snapshot as .bak — recovery's second candidate.
    if (existsSync(file)) await rename(file, file + '.bak');
    await rename(file + '.tmp', file);
    parentPort!.postMessage({ ok: true });
  } catch (err) {
    parentPort!.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});
