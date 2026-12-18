# Altegio app starter

A small TypeScript starter for an Altegio Marketplace v3 application. It verifies
lifecycle webhooks, durably deduplicates events, separates Location data, and gives
you a safe place to add application behavior. Node **22.15+ (22.x)** and npm are
required. There are no runtime dependencies; SQLite and the test runner come with
Node. MIT; repository: `altegio/app-starter`.

## Start in three commands

```sh
npm install
cp .env.example .env
npm start
```

Between commands 2 and 3, open `.env` in your editor and fill `ALTEGIO_APP_ID` and
`ALTEGIO_WEBHOOK_SECRET` from Developer Hub yourself. Leave other settings blank
for the offline fake-token mode. Never paste secrets into chat. Node loads this
file into the environment; application settings have no other source. If npm's
default cache is unwritable, use `npm install --cache .npm-cache`.

For an entirely synthetic local demo, set app ID to a positive integer and generate
a temporary webhook key in your own shell with
`node -e "console.log('whsec_'+require('node:crypto').randomBytes(32).toString('base64'))"`.
Do not use synthetic events in the database used for a real installation check.

The server listens on `http://127.0.0.1:3000`. To check it:

```sh
npm test
npm run scan
npm run check -- --json
npm run send-test-event -- installation.created
npm run send-test-event -- negative.duplicate
npm run send-test-event -- --list
```

`npm run starter -- --help` lists commands. `send-event` is an alias for
`send-test-event`. For exactly one JSON object on stdout, use
`npm run --silent starter -- check --json` (or invoke `node` with the flags from
package.json). npm's normal script banners are not part of CLI JSON. Node may
mention a missing optional `.env` on stderr. Checks use a temporary SQLite file
and loopback HTTP server; they never modify the application's database.

## Run a real installation check

Use a **fresh database**, the real app's settings, and `ALTEGIO_TOKEN_MODE=live`.
Also fill `ALTEGIO_CLIENT_ID` and `ALTEGIO_CLIENT_SECRET`; use `clients:read` as the
requested scope and ensure the app has that grant. Restart after settings change.

Point a temporary public HTTPS tunnel at port 3000. One option is Cloudflare's
`cloudflared tunnel --url http://127.0.0.1:3000` (install it separately; this starter
does not install or launch tunnels). In Developer Hub set the application's
`webhook_url` to `https://YOUR-TUNNEL/webhooks/altegio`. Keep the tunnel and server
running, then install the app on your authorized test Location using its install
link. For this initial check **leave setup_url unset**: configuring it leaves the
installation pending, requiring authenticated activation. The status-only setup
page deliberately does not activate installations.

After `installation.created` arrives, run:

```sh
npm run probe -- 90211
```

Replace 90211 with your test Location. `probe` obtains a Location token through the
same token function as application code, then calls
`GET https://api.alteg.io/api/v3/locations/{id}/clients?limit=1`. Success prints only
`{"status":200,"scope":"clients:read","rows":1}` (rows may be zero). It prints no
token, secret, or client data. API errors print status/scope/zero rows and exit 1;
missing settings, inactive local installation, invalid responses and network
failures produce a safe reason and nonzero exit. In live mode the server also reads
the installation before handlers run and compares saved Locations with the platform
once a day (see [Contracts and state](#contracts-and-state));
`npm run starter -- reconcile` runs that comparison once and prints counts only.
Sample events (`send-test-event`) are meant for fake mode: in live mode the platform
reading decides the state after the sample, so use `--no-expect` there. A real production pass is **not**
claimed by this repository's offline tests. Platform deployment, v3 preview/access
flags, Location subscription, grants and acting-user permissions can still block it.

A Marketplace v3 application declares the places where Altegio opens its page in
a frame through the API: the actions that list and save the frame places of an
application, marked `preview` in the API description.
`/frames/client` is a page for the client tab. It has **not** been checked inside
Altegio: this starter's checks open it on your computer only. It checks the signature over the entire
query before the final `&signature=`, including `entity_type`, `entity_id`
when present and any custom parameters. It checks the link age and shows only
the local installation state or a refusal reason. A signed link can be copied.
Authenticate the person and check their access to the object and Location
before displaying any data or allowing changes.

If you replace `/frames/client`, post `{type:"iframe_ready",payload:null}` to the
exact ERP origin after `load` and keep repeating briefly (every 250 ms for 5 s).
Otherwise the ERP keeps the tab hidden. Redirecting to another host breaks the
origin check. `ALTEGIO_ERP_ORIGINS` entries are also message targets: use exact
origins, since a wildcard pattern can never receive a message.

Signed frame and user setup links carry the ERP page-load time: a card may open
hours later. `ALTEGIO_LINK_MAX_AGE_SECONDS` defaults to 43200 (12 hours back),
with at most 300 seconds in the future. Webhooks retain ±300 seconds. These pages
show no Location data; an app that shows data must authenticate the user itself
and choose its own window. Both pages send CSP `frame-ancestors` using
`ALTEGIO_ERP_ORIGINS` (comma/space-separated HTTPS origins, default
`https://app.alteg.io`). Webhooks accept at most eight signature candidates.

## Contracts and state

The five events are `installation.created`, `.deleted`, `.frozen`, `.unfrozen`,
`.paid`. Their JSON body has `type`, `created_at` (UTC seconds), and
`data: {marketplace_app_id, location_id}`. Verification uses **raw bytes**, before
JSON parsing: `v1,` plus base64 HMAC-SHA256 of `id.timestamp.raw_body`. The key is
the **base64-decoded portion after `whsec_`**, also used for setup/frame hex HMACs.
A client secret is a different credential and cannot be substituted.

Altegio accepts any 2xx. Delivery has eight attempts over 24 hours; retries keep
the event ID and body but use a fresh timestamp and the then-current secret.
The receiver permits ±300 seconds, rejects bodies over 64 KiB, ignores unknown
event types with 200, and acknowledges duplicates with 200 without reapplying them.
Inbox insertion, installation state, and a pending handler marker commit in one
SQLite transaction. An ID reused with a different body is acknowledged and warned
about without applying the new body.

State is derived from all accepted event facts, not delivery order. The latest
created event starts a generation; deletion wins a timestamp tie with creation.
Freeze/unfreeze facts before that generation are ignored; frozen wins their tie.
Ties set `uncertain` and close data access. Payment records a fact without activating
anything. Unknown installations fail closed. Reinstall creates a new generation;
old data remains on disk but is inaccessible. Frozen data is read-only. Deleted
data is inaccessible even through a previously obtained handle.

The platform's current state wins over event facts. In live mode, after events are
saved and acknowledged, the deferred stage reads
`GET /api/v3/marketplace_apps/{marketplace_app_id}/installations/{location_id}` with
the application token before their handlers run, and the Location takes that
`status` (`active`, `frozen`, `pending`; `404 installation_not_found` means deleted).
Before each handler the Location's state must be confirmed by a reading for its
current revision; a read happens only when it is not (the first event of a batch, or
a newer event saved since the last reading), so pending events of one Location
usually share one read. The read is skipped for a Location that is closed locally
(no creation event, or deleted), because a reading can never open it. `pending`
closes data access like an unknown state.

A reading counts only for the generation it was taken in and only until the next
accepted event of that Location, which triggers a new reading. If an event is saved
while a read is in flight, the reading is discarded and taken once more; if that one
is superseded too or fails, the handler stays pending and is taken again in a later
batch of the same drain, up to 3 times; after that a later drain starts by a timer
after 1 second that does not keep the process alive. A reading never opens a
Location that has no created event and never reopens a deleted generation. An
installation whose `installed_at` is more than 5 seconds after the generation's
`installation.created` event is a newer installation, so the generation is closed
until that installation's own creation event arrives. The 5 seconds exist because
`installed_at` and the event's `created_at` can come from the clocks of two platform
hosts, and closing a real installation for good on a clock difference is worse. It
leaves one case open: a replacement installed within those 5 seconds of the earlier
creation event, whose own creation event has not arrived yet, is bound to the
earlier generation. With a setup page `installed_at` is earlier than
`installation.created`, which is sent at activation, so that case binds normally. If the installation `id` changes within a
generation, the old installation is treated as deleted. A confirmed deletion or
replacement holds for the whole generation, whatever earlier events arrive later;
only a new creation event clears it. Readings are ordered by the time their read
started, also across processes sharing the database (the server and the
`reconcile` command): a result from a read that started before the latest saved
one is dropped. When the platform cannot be read, the event-derived state stays,
nothing is marked confirmed, and unknown and uncertain states keep failing closed.
`/setup` and `/frames/client` show the resulting state.

Because an event can be lost for good, the server also compares saved Locations
with `GET /api/v3/marketplace_apps/{marketplace_app_id}/installations`, following
every cursor until `has_more` is false (a repeated cursor stops it with an error),
at start and every 24 hours; the timer does not keep the process alive.
`npm run starter -- reconcile` runs the same comparison once. A saved Location
missing from the list is confirmed with a single read before it is closed. Listed
installations without a local created event, and deleted local generations, are
only counted (`unmatched`), never opened: wait for the platform's retry of
`installation.created` or reinstall. The result is `pass`, or `incomplete` when a
confirmation read failed (same counts; the command prints `ok:false` and exits 1,
the scheduled run logs a warning). In fake mode neither the reading nor the
comparison runs; both say so.

Known limits, both from keeping installations by the time of their creation event
rather than by the platform installation id. The API description asks to read the
current state on every event and act on it; this starter reads as described above
and skips Locations that are closed locally. So an installation that is on the
platform's list but whose `installation.created` never reached the app (lost, the
app deployed later, the database lost) stays closed and is counted as `unmatched`.
And a late `installation.deleted` of an earlier installation runs its handler while
a newer installation, whose creation event has not arrived, is still closed. The
`unmatched` count of `reconcile` is what to look at for both.

What was checked on production: on 2026-12-15, reads only, with a test application
and a temporary database, the application token was issued; the single read and the
list returned the same `active` installation; a Location without an installation
answered `installation_not_found` and was read as deleted; the server confirmed a
locally signed `installation.created`, dated at the time of the check, for the
installed Location as `active` and closed a creation event for a Location where the
app is not installed; a Location token was issued, the installation read after the
exchange matched, and one business-data read answered `200`; `reconcile` compared
and changed nothing. A bundled sample carries a fixed past date, so in live mode it
is closed for a real installation made after that date: the `installed_at` rule above.
Not checked on production: a list longer than one page, `429` answers, `frozen` and
`pending` installations, and a real delivery from Altegio to this code. Everything
else in this section is tested only with injected fake responses.

`/setup` accepts the canonical sorted unique `location_ids` list signed as
`setup.<ids>` (installation response, no expiry), and the newer app-page form
`setup.<ids>.<user_id>.<timestamp>` (enforces the link window). It displays only
connection states, without reading or changing Location data. `/frames/client`
uses the same webhook key for `frame.` followed by the raw query before the
final signature, without `?`. Preserve parameter order and percent encoding at
every proxy. Rebuilding the query with `URLSearchParams` breaks signatures.
The old three-field frame signature is rejected. See the [verification example](https://developer.alteg.io/en/developers/app-screens#check-the-link-on-your-server).

The reference vectors in `test/vectors.json` come from the test suite of the
Altegio platform: two vectors for its webhook signer and three link vectors for
its partner link signer. Those public test values are the only exact
secret-scan exceptions.

## Your application code and tokens

Add behavior to `src/app/handlers.ts`. A handler receives the event, webhook ID and
a guarded `location()` storage accessor and a Location-bound `getLocationToken()`. Use `location().get/put`; never bypass it.
Both are bound to the installation (generation) the event belongs to and check on
every access that it is still the current one; otherwise they refuse with
`installation_replaced`. A pending event of an earlier installation is marked done
without running its handler once the creation event of the new installation has
arrived. Before that, when the platform has already shown the replacement, the
handler is still called, and `location()` and `getLocationToken()` refuse.
Handlers run at least once after durable intake, except an event of an earlier
installation once the new installation's creation event has arrived; they may run
again after a crash. External
side effects must use the webhook ID as an idempotency key. A failed handler stays
pending and is retried on subsequent intake or restart. Run **one server process
per database**; this starter is not a distributed worker queue. Back up the SQLite
file and WAL together or use an SQLite-aware backup tool. No purge/retention policy
is automatically applied.

Two tokens, two kinds of call. The **Location token** (installation token) is for
business-data calls of one Location, such as
`/api/v3/locations/{location_id}/clients`; handlers get it through
`getLocationToken()`. The **application token** is for calls about the installation
itself, the `/api/v3/marketplace_apps/{marketplace_app_id}/installations` routes; only
`src/platform/installations.ts` requests it, and its helpers accept nothing else (a
Location token is refused by type and at run time). Handlers never receive it.

`tokenProvider(settings, store)` returns the single `getLocationToken(locationId)`
function. Both fake and live modes return `{accessToken, tokenType, scope,
expiresAt}` and refuse unknown, deleted, frozen or uncertain installations. In live
mode, after the exchange and before caching or returning the token, the provider
reads the installation again; the token is returned only when that installation is
the one bound to the current generation, otherwise it refuses with
`installation_replaced` and caches nothing (also when the read fails). Cache
entries are separated by Location and generation and expire 60 seconds before the
server TTL. The default platform TTL is 3600 seconds; the actual `expires_in` wins.
No refresh token: repeat client credentials after expiry. Only `src/platform/`
calls Altegio; tests inject transports. Never put returned tokens in logs or pages.

Live exchange is `POST https://api.alteg.io/oauth/token`, form-encoded
`grant_type=client_credentials`, `location_id`, optional `scope`, and
`resource=https://api.alteg.io/api/v3`, using HTTP Basic credentials only (never
also in the body); `getLocationToken` always supplies `location_id`.
`applicationTokenProvider(settings)` sends `grant_type=client_credentials` alone,
without `location_id`, scope or resource, and caches the token until 60 seconds
before `expires_in`; fake mode returns a placeholder without network. Installation tokens
are part of the released API, not a future placeholder.
Safe error codes include `invalid_request`, `invalid_client`, `unauthorized_client`,
`invalid_grant` (no active installation or resource/grants mismatch),
`invalid_scope`, `invalid_target`, `unsupported_grant_type`,
`temporarily_unavailable`, plus local `token_network`/`token_response` errors.
Remote error descriptions are never echoed. No production credentials are bundled.

## Environment settings

Settings are supplied through environment variables:

| Name | Default / purpose |
| --- | --- |
| ALTEGIO_APP_ID | Required positive Marketplace app ID |
| ALTEGIO_WEBHOOK_SECRET | Required `whsec_` secret, decoded key at least 24 bytes |
| ALTEGIO_LINK_MAX_AGE_SECONDS | 43200; signed link maximum age |
| ALTEGIO_ERP_ORIGINS | `https://app.alteg.io`; permitted frame ancestors |
| ALTEGIO_TOKEN_MODE | `fake`; set `live` for a real token |
| ALTEGIO_CLIENT_ID, ALTEGIO_CLIENT_SECRET | Required in live mode |
| ALTEGIO_SCOPE | Optional requested scopes; probe defaults to `clients:read` |
| ALTEGIO_LOCATION_ID | Empty; for test runs only, see below |
| FAKE_SCOPES | Empty; synthetic granted scopes in fake mode |
| HOST, PORT | `127.0.0.1`, `3000` |
| DATABASE_PATH | `./data/app.db` |
| CAPABILITY_MAP_URL | Step 3 of `https://developer.alteg.io/en/agents/start.md` by default. Override with a trusted compact Markdown URL. |

`ALTEGIO_LOCATION_ID` limits the process to one test Location. Events of other
Locations are still verified, saved and acknowledged, but their handlers stay
pending and do not run; the startup drain, the installation reading and comparison,
and Location token requests cover that Location only. The server logs
`server.location_restricted` at start and `npm run check` reports the limit. Work
of other Locations waits until the setting is unset and the server restarts. Use it
with a database of your own test run, not as access control.

API origin and endpoint paths are fixed in code. The receiver logs allowlisted
outcomes only, never raw errors, request bodies, query strings, tokens or secrets.

## Rotate the webhook secret

1. Rotate the **webhook secret** in Developer Hub. Altegio immediately uses it.
2. Replace `ALTEGIO_WEBHOOK_SECRET` in your local `.env` or hosting environment.
3. Stop and restart the server; editing `.env` alone does not reload the key.
4. Run `npm run check`, then send a sample to a separate local test database or
   verify the next authentic delivery on your real installation.

There is no old-key grace period. Old webhook signatures and setup/frame links
fail after restart. During the gap deliveries may fail; Altegio retries for up to
24 hours, signing each attempt with the current key. This is a retry window, not a
guarantee against outages or lost events. Client-secret rotation is separate and
also requires a restart to clear credentials and cached tokens.

## Checks, sample commands and agent rules

`AGENTS.md` is the agent entry point; `CLAUDE.md` references it. `npm test` performs
TypeScript checking and `node:test` tests, including actual CLI processes. A
preloaded socket guard rejects connections outside loopback, also in child CLIs;
live token/probe requests use injected response fakes. This is process-level
network restriction, not an OS network namespace. The guard itself is tested.

`check --only config|vectors|samples|rules` narrows checks. Exit codes: 0 success,
1 failed check, 2 invalid invocation, 3 configuration error, 4 sample target
unreachable, 5 sample response/effect mismatch. `reconcile` exits 1 when the
comparison failed or is `incomplete`. `--json` has schema version 1,
per-check IDs and pass/fail/skip statuses. `--verbose` is accepted for compatibility;
checks already emit individual outcomes. Sample delivery accepts `--location`,
`--url` and `--no-expect`; only loopback HTTP URLs are allowed, with no redirects.
By default the sender reads the same DATABASE_PATH as the server and checks installation state and durable
effect counts. In live mode the platform reading can settle the state after the
sample is compared, so a `state_mismatch` there names that cause: samples are meant
for fake mode, use `--no-expect` in live mode. For an instance using another database use `--no-expect`; HTTP
results alone do not prove the handler's work. Each invocation gets a fresh ID;
the duplicate sample reuses it for its two deliveries.

All five lifecycle samples and `negative.bad-signature`,
`negative.stale-timestamp`, `negative.future-timestamp`, `negative.duplicate` live
in `samples/events`. Their event dates are fixed; attempt timestamps are fresh.
For a meaningful lifecycle sequence send created, paid, frozen, unfrozen, deleted
in that order on a clean synthetic Location. Frozen/paid on an unknown Location
correctly leave its state unknown. The self-check tests this lifecycle in an
isolated database and checks actual handler invocation counts too.

`npm run scan` runs the same local secret-pattern scanner as CI. It checks source,
docs, fixtures and workflow files, with exact public-vector exceptions. It scans git-tracked files plus untracked files that git does not ignore, including
tracked environment files and is not a claim that arbitrary
secret formats are detectable. CI also runs tests and the self-check on every push
and PR.

The capability map must be fetched, not hand-authored:

```sh
npm run refresh-map
npm run refresh-map -- --check
```

The default source is the [coding agent guide](https://developer.alteg.io/en/agents/start.md).
Review the generated diff in `AGENTS.md` before committing it. A missing section,
HTTP error or content mismatch fails CI. Offline `check` verifies the block,
hash and size. Set `CAPABILITY_MAP_URL` only for a trusted standalone Markdown map.

### When the API changes

Run `npm run check:portal` to compare the frame example, token exchange,
installation reads, client probe and installation events with the published
portal. CI runs this on pushes, pull requests and daily. The check compares
the documented subset used here. It makes no authenticated API calls.

For an unpublished revision, run
`npm run check:portal -- /path/to/app-screens.md /path/to/openapi.json`
with the Business Management schema in JSON. For a signing change, get the
reference query and signature from the platform signer tests. Update the
fixture, HTTP cases and guide together. Run `npm test` before updating the
starter revision checked by the portal. Publish migration instructions before
a breaking change reaches users.
