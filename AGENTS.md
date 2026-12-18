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
  must not show or change Location data. A frame signs the full raw query,
  including the entity ID when present. Check object access separately.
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

Run `npm run refresh-map` to fetch the path guide. Review changes before
committing. Run `npm run refresh-map -- --check` to compare it with the portal.

<!-- altegio:capability-map:start source=https://developer.alteg.io/en/agents/start.md sha256=f31bf9e5c214bf4715a16b9ffced002681cf471451bbde1bbd9c6516bb243988 -->
### Step 3. Choose the path

For several businesses, build an app. For one business, **a personal API key** is enough only when all three are true:

- The result is for the person alone: the script only reads data and reports. It sends a report or a notice to the person or to a chat they name, their team's chat included, or saves a file they keep. A request that does not say who gets the result means the person.
- The script runs on a schedule or when the person starts it.
- It needs no screen of its own inside Altegio.


The key acts as that person and lasts 15 to 360 days. Follow [Personal API key](https://developer.alteg.io/en/b2b-v3/personal-api-key.md).

A script that feeds a system the business works in, such as a CRM or a shared sheet, or changes data in Altegio with no one present, is an app: the business then depends on it, and a personal API key stops when it expires or that person leaves.

**Everything else is an app.** Add only the app features the answers call for:

- **It reads or changes business data on its own:** [business data](https://developer.alteg.io/en/developers/apis.md) with an [installation token](https://developer.alteg.io/en/developers/installation-token.md), the app's key to the data of one Location.
- **Something happens in the salon:** [webhooks](https://developer.alteg.io/en/developers/webhooks.md).
- **It shows its own screen inside Altegio:** [Screens inside Altegio](https://developer.alteg.io/en/developers/surfaces.md).
- **Team members sign in to the person's site or tool with their Altegio accounts:** [Team member OAuth](https://developer.alteg.io/en/b2b-v3/sign-in-with-altegio.md).
- **Other businesses install it:** the app must receive [installation events](https://developer.alteg.io/en/b2b-v3/installation-events.md) at a public address.


Where the code runs depends on what starts it. Choose the smallest place that fits:

| What starts it | Where the code runs |
|  --- | --- |
| The person starts it | Nothing to host: their own computer |
| A time comes | A schedule: a job that runs at set times |
| Something happens in the salon | A server for the setup page. The same server or a worker, a small program at a public address, receives the webhooks |
| Something happens in another system | A worker receives them, or a schedule checks for new ones |
| A team member opens a screen | A server: the pages and their data |


These rules come from [Your path](https://developer.alteg.io/en/developers/what-to-build.md#your-path). Re-read it when two answers point to different paths.
<!-- altegio:capability-map:end -->

API reference: https://developer.alteg.io/_bundle/en/b2b-v3/openapi.yaml
