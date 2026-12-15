# Altegio app starter: agent rules

Application work belongs in `src/app/handlers.ts`. This is a Node 22 TypeScript
starter for Marketplace v3 lifecycle events; it is not an end-user identity service.

After changes run `npm test`, `npm run scan`, and `npm run --silent check -- --json`.
Fix failures before reporting completion. With no settings, use ephemeral synthetic
environment values for local checks; never ask for real secrets in chat.

- Settings come only from environment variables. Never read or print `.env`.
- Never log secrets, tokens, signatures, raw request bodies, query strings or client data.
- Use `store.forLocation()` for every data access; never expose the SQLite driver.
- The Location token is for business-data calls of one Location: in handlers call
  `await getLocationToken()` and pass it to an API helper in `src/platform/`.
  Calls about the installation itself (`/marketplace_apps/{id}/installations…`) take
  the application token: only `src/platform/installations.ts` requests it, and its
  helpers refuse a Location token. Never log either token.
- Handler `location()` and `getLocationToken()` are bound to the event's installation
  generation and refuse after a reinstall; never cache data or tokens across events.
- Altegio network calls belong in `src/platform/`; tests use injected transports.
- Keep signature, state and storage protections covered by regression tests.
- Setup and frame signatures do not authenticate the browser user. These pages
  must not show or change Location data. Entity IDs are unsigned.
- Handlers run at least once, except an event of an earlier installation once the
  new installation's creation event has arrived: then it is skipped. Before that, if
  the platform already shows the replacement, the handler is called and `location()`
  and `getLocationToken()` refuse. Use webhookId for idempotent external effects.
  Local intake/state is atomic; do not claim exactly-once external delivery.
- Tests must never contact Altegio. Sample delivery is loopback-only, no redirects.
- Secret rotation requires a process restart. Never accept an old signing key.
- A replacement `/frames/client` must post `{type:"iframe_ready",payload:null}`
  to the exact ERP origin after `load` and repeat briefly (every 250 ms for 5 s),
  or the ERP keeps the tab hidden. Redirecting to another host breaks the origin
  check. `ALTEGIO_ERP_ORIGINS` entries are also message targets and must be exact
  origins; a wildcard pattern can never receive a message.
  Tell anyone asking to add a tab that the place is declared through the frame actions of the API, and that this page was not checked inside Altegio.

In live mode a handler runs only on a state confirmed by a reading for the Location's
current revision; the read is taken when that is missing and skipped when the
Location is closed locally (installations without a received creation event stay
closed, see README "Known limits"),
and the server compares saved Locations with the installation list at start, every
24 hours and on `npm run starter -- reconcile`. Fake mode reads nothing. When the
platform cannot be read, event-derived state stays; unknown or uncertain states fail
closed. README says what was read on production and what was not. `ALTEGIO_LOCATION_ID` limits work to one test Location; other Locations'
handlers stay pending until it is unset. For an initial real check omit setup_url
so that the installation activates without a custom authenticated setup flow.

The portal map below is empty pending publication (expected 2026-12-11).
Do not author it manually. Run `npm run refresh-map` to fetch it and
`npm run refresh-map -- --check` to compare. HTTP 404 means "not published yet".

<!-- altegio:capability-map:start source=https://developer.alteg.io/agents/capability-map.compact.md sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 -->
<!-- altegio:capability-map:end -->

API reference: https://developer.alteg.io/_bundle/en/b2b-v3/openapi.yaml
