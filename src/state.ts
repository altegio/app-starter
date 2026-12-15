export const eventTypes = ['installation.created','installation.paid','installation.frozen','installation.unfrozen','installation.deleted'] as const;
export type Event = { type: string; created_at: string; data: { marketplace_app_id: number; location_id: number } };
export type Installation = { state: 'unknown'|'active'|'frozen'|'pending'|'deleted'; generation: number; uncertain: boolean; paidAt: number; confirmed: boolean };
export function reduce(events: Event[]): Installation {
  const latest = (type: string) => Math.max(0, ...events.filter(e=>e.type === `installation.${type}`).map(e=>Date.parse(e.created_at)));
  const C = latest('created'), D = latest('deleted'), P = latest('paid');
  const frozen = latest('frozen'), unfrozen = latest('unfrozen');
  const F = Math.max(frozen, unfrozen);
  const uncertain = !!((C && C === D) || (C && F >= C && frozen && frozen === unfrozen));
  const state = !C && !D ? 'unknown' : D >= C ? 'deleted' : F >= C && frozen >= unfrozen ? 'frozen' : 'active';
  return { state, generation: C, uncertain, paidAt: P, confirmed: false };
}
