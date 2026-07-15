/**
 * Run metadata (research validity): every result must carry enough context to
 * know what it measured — two runs with different rules, speeds, or code are
 * never comparable, and without stamps nobody can tell.
 */
import { execSync } from 'node:child_process';
import { RULES_VERSION } from '../src/defs.ts';

export interface RunMeta {
  gitCommit: string;
  rulesVersion: number;
  nodeVersion: string;
  startedAt: string;
  /** Game speed of the target server (filled by harnesses that know it). */
  gameSpeed?: number;
  seed?: number;
}

export function runMeta(extra: Partial<RunMeta> = {}): RunMeta {
  let gitCommit = 'unknown';
  try {
    gitCommit = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    /* not a git checkout */
  }
  return {
    gitCommit,
    rulesVersion: RULES_VERSION,
    nodeVersion: process.version,
    startedAt: new Date().toISOString(),
    ...extra,
  };
}

/** Flatten for MLflow params (string values only). */
export function metaParams(meta: RunMeta): Record<string, string> {
  return Object.fromEntries(Object.entries(meta).map(([k, v]) => [`meta_${k}`, String(v)]));
}
