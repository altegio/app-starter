import type { Token } from '../platform/token.ts';
import type { Event } from '../state.ts';
import type { LocationStore } from '../store/index.ts';
/** At least once after durable intake, except an event of an earlier installation: skipped once the new
 * installation's creation event has arrived; before that, if the platform already shows the replacement,
 * this is called and location() and getLocationToken() refuse.
 * Use webhookId as an external idempotency key.
 * location() rechecks current state; deleted/unknown/pending installations cannot access data.
 * location() and getLocationToken() are bound to this event's installation and refuse after a reinstall.
 * getLocationToken() is for business data of this Location only; never use it for installation routes. */
export async function handleEvent(_input: { webhookId: string; event: Event; location: () => LocationStore; getLocationToken: () => Promise<Token> }): Promise<void> {
  // Add your application's work here. Never log event bodies or credentials.
}
