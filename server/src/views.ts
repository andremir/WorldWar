/**
 * Per-viewer masking of owner-complete entity views (2c gateway side).
 * The sim publishes armies/caravans with their private fields included once;
 * each gateway strips them for sessions that don't own the entity. Everything
 * else (cities, nodes, roads) is public as-is.
 */
import type { ArmyView, CaravanView } from '../../shared/types.ts';

export function maskArmy(a: ArmyView, viewerId: string): ArmyView {
  if (a.ownerId === viewerId) return a;
  if (a.units === undefined) return a;
  const { units: _units, ...pub } = a;
  return pub;
}

export function maskCaravan(c: CaravanView, viewerId: string): CaravanView {
  if (c.ownerId === viewerId) return c;
  if (c.cargo === undefined && c.escort === undefined) return c;
  const { cargo: _cargo, escort: _escort, ...pub } = c;
  return pub;
}
