// Export an episode's action log as JSONL for offline analysis / imitation
// learning. The WAL already records every accepted action with its timestamp
// and (with the seeded RNG) fully determines the episode.
//
//   node agents/export-episode.mjs <world.json> <wal.log> [out.jsonl]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const [worldFile, walFile, outFile = 'episode.jsonl'] = process.argv.slice(2);
if (!worldFile || !walFile) {
  console.error('usage: node agents/export-episode.mjs <world.json> <wal.log> [out.jsonl]');
  process.exit(1);
}

const world = JSON.parse(readFileSync(worldFile, 'utf8'));
const players = Object.fromEntries(
  Object.values(world.players).map((p) => [p.id, { name: p.name, uid: p.uid, cities: p.cityIds.length }]),
);

const lines = [JSON.stringify({ kind: 'meta', exportedAt: new Date().toISOString(), players, rngState: world.rngState })];
let count = 0;
for (const f of [walFile + '.prev', walFile]) {
  if (!existsSync(f)) continue;
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      lines.push(JSON.stringify({ kind: e.k, seq: e.q, t: e.t, playerId: e.p ?? null, action: e.m ?? e.u ?? null }));
      count++;
    } catch {
      /* torn tail line */
    }
  }
}
writeFileSync(outFile, lines.join('\n') + '\n');
console.log(`${count} actions from ${Object.keys(players).length} players → ${outFile}`);
