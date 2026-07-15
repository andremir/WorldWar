// Write-ahead log for accepted mutations (Option A+ step 2a).
//
// Every accepted player action is appended here BEFORE the client is told it
// succeeded is not required for a game (we append right after applying), but
// every entry is flushed to disk within one queue drain, so a crash loses at
// most the last in-flight append — in practice zero accepted actions.
//
// Recovery = load the latest snapshot (world.json), then replay all entries
// with seq > world.walSeq in order. Replay is deterministic because all game
// randomness flows through the world's seeded PRNG and every entry carries the
// original timestamp (`t`) it was applied at.
//
// Rotation: when a snapshot save succeeds, the current log becomes `.prev` and
// a fresh log starts. Recovery reads `.prev` + current and filters by seq, so
// a crash at any point in that sequence stays safe.
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import * as fsp from 'node:fs/promises';

export interface WalEntry {
  /** Monotonic sequence number (matches world.walSeq). */
  q: number;
  /** Server timestamp the mutation was applied at. */
  t: number;
  /** 'act' = player action; 'newp' = player created at sign-in. */
  k: 'act' | 'newp';
  /** Player id ('act'). */
  p?: string;
  /** The client message ('act'). */
  m?: unknown;
  /** New player identity ('newp'). */
  u?: { uid: string; email: string | null; name: string };
}

export class Wal {
  private queue: { line: string; resolve: () => void; reject: (e: Error) => void }[] = [];
  private flushing = false;
  /** fdatasync each batch (guards power loss, not just process death). */
  private fsync = process.env.WAL_FSYNC !== '0';

  constructor(
    private file: string,
    private prevFile = file + '.prev',
  ) {}

  /**
   * Append an entry; the promise resolves only once the entry is ON DISK
   * (group commit: all entries queued during one drain share a single
   * write+fdatasync). Callers must await before acknowledging the action.
   */
  append(entry: WalEntry): Promise<void> {
    return new Promise((resolve, reject) => {
      this.queue.push({ line: JSON.stringify(entry) + '\n', resolve, reject });
      void this.flush();
    });
  }

  private async flush() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.queue.length) {
        const batch = this.queue.splice(0);
        try {
          const fh = await fsp.open(this.file, 'a');
          try {
            await fh.write(batch.map((b) => b.line).join(''));
            if (this.fsync) await fh.datasync();
          } finally {
            await fh.close();
          }
          for (const b of batch) b.resolve();
        } catch (err) {
          console.error('WAL append failed:', err);
          for (const b of batch) b.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  /** Synchronous append for the shutdown path. */
  appendSync(entry: WalEntry) {
    appendFileSync(this.file, JSON.stringify(entry) + '\n');
  }

  /**
   * Called after a snapshot save succeeds: entries folded into the snapshot are
   * no longer needed, so the current log becomes `.prev` (replacing the old one).
   */
  rotate() {
    try {
      if (existsSync(this.prevFile)) rmSync(this.prevFile);
      if (existsSync(this.file)) renameSync(this.file, this.prevFile);
    } catch (err) {
      console.error('WAL rotate failed:', err);
    }
  }

  /** All entries with seq > afterSeq, in order (reads .prev then current). */
  recover(afterSeq: number): WalEntry[] {
    const out: WalEntry[] = [];
    for (const f of [this.prevFile, this.file]) {
      if (!existsSync(f)) continue;
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as WalEntry;
          if (e.q > afterSeq) out.push(e);
        } catch {
          // A torn final line from a crash mid-append is expected; skip it.
        }
      }
    }
    out.sort((a, b) => a.q - b.q);
    return out;
  }
}
