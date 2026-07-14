// Deterministic unit tests for the road NETWORK router (no live server needed):
//   npx tsx test/routing.ts
import { routeCaravan } from '../src/roadnet.ts';
import { haversineKm } from '../src/defs.ts';

let failures = 0;
const check = (cond: boolean, desc: string) => {
  console.log(`${cond ? '✅' : '❌'} ${desc}`);
  if (!cond) failures++;
};
const near = (path: { lat: number; lng: number }[], p: { lat: number; lng: number }, km: number) =>
  path.some((w) => haversineKm(w.lat, w.lng, p.lat, p.lng) < km);

const madrid = { lat: 40.42, lng: -3.7 };
const cuenca = { lat: 40.07, lng: -2.13 }; // roughly on the Madrid–Valencia line
const valencia = { lat: 39.47, lng: -0.38 };
const barcelona = { lat: 41.6, lng: 2.0 };

// 1) No roads → a direct route still works.
const direct = routeCaravan([], madrid, valencia);
check(direct.path.length >= 2 && direct.totalMs > 0, 'routes with no roads (direct fallback)');

// 2) Two roads sharing the Cuenca hub → a shipment REUSES both and is faster.
const chain = [
  { path: [madrid, cuenca], level: 2 },
  { path: [cuenca, valencia], level: 2 },
];
const viaHub = routeCaravan(chain, madrid, valencia);
check(viaHub.totalMs < direct.totalMs, 'network reuse: Madrid→Valencia via the road chain is faster than direct');
check(near(viaHub.path, cuenca, 30), 'the shipment travels through the shared Cuenca hub');

// 3) A road that is a long detour is correctly IGNORED (routing stays direct).
const detour = [
  { path: [madrid, barcelona], level: 2 },
  { path: [barcelona, valencia], level: 2 },
];
const viaDetour = routeCaravan(detour, madrid, valencia);
check(!near(viaDetour.path, barcelona, 60), 'a longer detour road is not forced — routing picks the faster line');

// 4) A branch road joins the network at the hub, so a third origin reaches the destination on roads.
const branch = [...chain, { path: [{ lat: 40.6, lng: -2.4 }, cuenca], level: 2 }];
const fromBranch = routeCaravan(branch, { lat: 40.6, lng: -2.4 }, valencia);
check(near(fromBranch.path, cuenca, 30), 'a branch road connects into the network at the shared hub');

console.log(failures === 0 ? '\nROUTING TESTS PASSED' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
