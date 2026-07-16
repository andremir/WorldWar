/**
 * Sim ⇄ gateway IPC protocol (Option A+ 2c).
 *
 * The primary process runs the simulation; N forked gateway processes own the
 * client WebSockets. The primary accepts TCP connections and hands the raw
 * sockets to gateways round-robin, so everything still lives on one port with
 * no external broker. Messages below flow over the fork() IPC channel
 * ('advanced' serialization = structured clone, no JSON escaping cost).
 *
 * Trust model: gateways are our own processes — the sim trusts the playerId
 * they attach to actions. Gateways verify Firebase ID tokens before ever
 * mapping a socket to a playerId.
 */
import type { AdminStatsMsg, ClientMsg, LeaderboardMsg, StateMsg } from '../../shared/types.ts';

/** The per-player block of a state push ("me"). */
export type MeBlock = StateMsg['me'];

/**
 * One world publication. Entity views are OWNER-COMPLETE (armies carry units,
 * caravans carry cargo/escort); the gateway strips private fields for
 * non-owner viewers (see maskArmy/maskCaravan in views.ts).
 */
export interface Pub {
  t: 'pub';
  now: number;
  playerCount: number;
  world: StateMsg['world'];
  /** me-blocks for every player currently online anywhere. */
  me: Record<string, MeBlock>;
}

export type GwToSim =
  // Gateway finished booting; the primary starts accepting once all are ready.
  | { t: 'gwReady' }
  // Periodic self-report for the primary's /stats endpoint.
  | { t: 'gwStats'; rssMb: number }
  // A socket authenticated as a (possibly new) identity. `name` is only used
  // to create a brand-new empire.
  | { t: 'login'; reqId: number; sid: string; uid: string; email: string | null; name: string | null }
  // The socket closed or switched identity — bank session stats.
  | { t: 'sessionEnd'; sid: string }
  // Exposure logging for the research ledger (what could this player see).
  | { t: 'viewLog'; sid: string; playerId: string; view: { minLat: number; minLng: number; maxLat: number; maxLng: number } | null }
  // Exact exposure: entity ids delivered to this session for the FIRST time
  // (per cache lifetime) — the raw edges information diffusion runs on.
  | { t: 'exposure'; playerId: string; ids: string[] }
  | { t: 'act'; reqId: number; sid: string; playerId: string; msg: ClientMsg }
  | { t: 'leaderboard'; reqId: number; playerId: string }
  | { t: 'adminStats'; reqId: number; email: string | null };

export type SimToGw =
  | Pub
  | {
      t: 'loginRes';
      reqId: number;
      ok: boolean;
      needName?: boolean;
      error?: string;
      playerId?: string;
      name?: string;
      email?: string | null;
      /** Fresh me-block so the first snapshot doesn't wait for the next pub. */
      me?: MeBlock;
    }
  | {
      t: 'actRes';
      reqId: number;
      ok: boolean;
      error?: string;
      now?: number;
      me?: MeBlock;
      /** Owner-complete views of entities this action may have created/changed. */
      own?: { armies: StateMsg['world']['armies']; caravans: StateMsg['world']['caravans'] };
      /** Full road list, present only when the action changed roads. */
      roads?: StateMsg['world']['roads'];
    }
  | { t: 'adminStatsRes'; reqId: number; ok: boolean; error?: string; data?: AdminStatsMsg }
  | ({ t: 'leaderboardRes'; reqId: number } & Omit<LeaderboardMsg, 'type'>);
