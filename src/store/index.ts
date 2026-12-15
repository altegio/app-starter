import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { eventTypes, reduce } from '../state.ts';
import type { Event, Installation } from '../state.ts';
import { SafeError } from '../errors.ts';
/** `installed_at` and the event's `created_at` can come from the clocks of two platform hosts. An installation counts
 * as made after the generation's creation event only when it is more than this much later. */
export const INSTALLED_AFTER_CREATION_TOLERANCE_MS = 5000;
export class Store {
  #db: DatabaseSync;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), {recursive:true, mode:0o700});
    this.#db = new DatabaseSync(path);
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, location INTEGER, body TEXT, hash TEXT, status TEXT, handler TEXT);
      CREATE TABLE IF NOT EXISTS installations (location INTEGER PRIMARY KEY, state TEXT);
      CREATE TABLE IF NOT EXISTS location_data (location INTEGER, generation INTEGER, key TEXT, value TEXT, PRIMARY KEY(location,generation,key));
      CREATE TABLE IF NOT EXISTS platform (location INTEGER PRIMARY KEY, generation INTEGER, events INTEGER, status TEXT, installation INTEGER, started INTEGER);
      CREATE INDEX IF NOT EXISTS inbox_location ON inbox(location, status);`);
    if (!this.#db.prepare('PRAGMA table_info(platform)').all().some(c=>c.name === 'started')) this.#db.exec('ALTER TABLE platform ADD COLUMN started INTEGER');
  }
  close() { this.#db.close(); }
  #accepted(location: number) { return this.#db.prepare("SELECT body FROM inbox WHERE location=? AND status='accepted'").all(location).map(r=>JSON.parse(String(r.body)) as Event); }
  #revision(location: number) {
    const row = this.#db.prepare('SELECT state FROM installations WHERE location=?').get(location);
    const base: Installation = row ? {...JSON.parse(String(row.state)), confirmed:false} : reduce([]);
    return { base, events: Number(this.#db.prepare("SELECT count(*) AS n FROM inbox WHERE location=? AND status='accepted'").get(location)!.n) };
  }
  /** Event-derived state, replaced by a platform reading taken after the latest accepted event of the same generation.
   * A confirmed deletion or replacement holds for the whole generation; only a new creation clears it.
   * A reading never reopens a deleted generation and never opens a Location without a created event. */
  state(location: number): Installation {
    const {base, events} = this.#revision(location);
    const row = this.#db.prepare('SELECT generation, events, status FROM platform WHERE location=?').get(location);
    if (!row || !base.generation || Number(row.generation) !== base.generation) return base;
    if (row.status === 'deleted') return {...base, state: 'deleted', uncertain: false, confirmed: true};
    if (Number(row.events) !== events) return base;
    if (base.state === 'deleted') return base;
    return {...base, state: String(row.status) as Installation['state'], uncertain: false, confirmed: true};
  }
  /** Capture before a platform read; `startedAt` orders readings across processes sharing the database. */
  revision(location: number, startedAt = Date.now()) { const {base, events} = this.#revision(location); return {generation: base.generation, events, startedAt}; }
  /** Platform installation id bound to the current generation, if a reading bound one. */
  installationId(location: number): number | null {
    const row = this.#db.prepare('SELECT generation, status, installation FROM platform WHERE location=?').get(location);
    return row && Number(row.generation) === this.#revision(location).base.generation && row.status !== 'deleted' && row.installation !== null ? Number(row.installation) : null;
  }
  /** Saves a platform reading taken at `revision`. Discarded when an event was accepted meanwhile, or when a reading
   * that started later was already saved. An installation made more than the tolerance after this generation's creation event is another
   * installation: the generation is closed as deleted until the new creation event arrives. */
  observe(location: number, revision: {generation: number; events: number; startedAt: number}, reading: {status: 'active'|'frozen'|'pending'|'deleted'; id: number|null; installedAt?: number|null}): boolean {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const now = this.#revision(location);
      const row = this.#db.prepare('SELECT generation, status, installation, started FROM platform WHERE location=?').get(location);
      if (!now.base.generation || now.base.generation !== revision.generation || now.events !== revision.events || (row && row.started !== null && revision.startedAt < Number(row.started))) { this.#db.exec('COMMIT'); return false; }
      const previous = row && Number(row.generation) === revision.generation ? row : undefined;
      const known = previous && previous.installation !== null ? Number(previous.installation) : null;
      const later = reading.status !== 'deleted' && typeof reading.installedAt === 'number' && reading.installedAt - revision.generation > INSTALLED_AFTER_CREATION_TOLERANCE_MS;
      const replaced = previous?.status === 'deleted' || later || (known !== null && reading.id !== null && reading.id !== known);
      this.#db.prepare('INSERT OR REPLACE INTO platform VALUES (?,?,?,?,?,?)').run(location, revision.generation, revision.events, replaced ? 'deleted' : reading.status, known ?? (later ? null : reading.id), revision.startedAt);
      this.#db.exec('COMMIT'); return true;
    } catch (e) { this.#db.exec('ROLLBACK'); throw e; }
  }
  locations(): number[] { return this.#db.prepare('SELECT location FROM installations ORDER BY location').all().map(r=>Number(r.location)); }
  /** Generation an event belongs to: the latest accepted creation at or before it. */
  generationOf(event: Event): number { const at = Date.parse(event.created_at); return reduce(this.#accepted(event.data.location_id).filter(e=>Date.parse(e.created_at) <= at)).generation; }
  receive(id: string, event: Event, raw: Buffer) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const hash = createHash('sha256').update(raw).digest('hex');
      const existing = this.#db.prepare('SELECT hash FROM inbox WHERE id=?').get(id);
      if (existing) { this.#db.exec('COMMIT'); return {status:'duplicate', reused: existing.hash !== hash}; }
      const known = (eventTypes as readonly string[]).includes(event.type), status = known ? 'accepted' : 'ignored';
      this.#db.prepare('INSERT INTO inbox VALUES (?,?,?,?,?,?)').run(id,event.data.location_id,JSON.stringify(event),hash,status,known?'pending':'done');
      if (known) {
        this.#db.prepare('INSERT OR REPLACE INTO installations VALUES (?,?)').run(event.data.location_id, JSON.stringify(reduce(this.#accepted(event.data.location_id))));
      }
      this.#db.exec('COMMIT'); return {status, reused:false};
    } catch (e) { this.#db.exec('ROLLBACK'); throw e; }
  }
  preview(event: Event): Installation { return reduce([...this.#accepted(event.data.location_id),event]); }
  pending() { return this.#db.prepare("SELECT id, body FROM inbox WHERE handler='pending'").all().map(r=>({id:String(r.id), event:JSON.parse(String(r.body)) as Event})); }
  done(id: string) { this.#db.prepare("UPDATE inbox SET handler='done' WHERE id=?").run(id); }
  stats(location: number) { return { ...this.state(location), effects: Number(this.#db.prepare("SELECT count(*) AS n FROM inbox WHERE location=? AND status='accepted'").get(location)!.n) }; }
  /** With `installation`, every access also requires that generation to be the current one. */
  forLocation(location: number, installation?: number) {
    const generation = installation ?? this.state(location).generation;
    const guard = (write = false) => {
      const s = this.state(location);
      if (s.state === 'deleted') throw new SafeError('location_deleted');
      if (installation !== undefined && s.generation !== installation) throw new SafeError('installation_replaced');
      if (s.uncertain || (s.state !== 'active' && s.state !== 'frozen') || s.generation !== generation) throw new SafeError('location_state_unknown');
      if (write && s.state !== 'active') throw new SafeError('location_frozen');
    };
    guard();
    return {
      get: (key: string) => { guard(); const row = this.#db.prepare('SELECT value FROM location_data WHERE location=? AND generation=? AND key=?').get(location,generation,key); return row ? JSON.parse(String(row.value)) : undefined; },
      put: (key: string, value: unknown) => { guard(true); this.#db.prepare('INSERT OR REPLACE INTO location_data VALUES (?,?,?,?)').run(location,generation,key,JSON.stringify(value)); }
    };
  }
}
export type LocationStore = ReturnType<Store['forLocation']>;
