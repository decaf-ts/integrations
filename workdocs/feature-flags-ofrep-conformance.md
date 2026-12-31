# OFREP 0.4 conformance report — `@decaf-ts/integrations` feature flags

- **Task:** SAA-6201 — Feature-flags plan **T5.2** (implementation child of SAA-6145, originating SAA-6150)
- **Date:** 2026-12-30
- **Specification:** OpenFeature Remote Evaluation Protocol (OFREP) **0.4.0** — `service/openapi.yaml` (`info.version: 0.4.0`) from `open-feature/protocol`
- **Provider under test:** `integrations/src/feature-flags/providers/OfrepProvider.ts` (with `integrations/src/feature-flags/OfrepEventStreams.ts` for `eventStreams`, delivered by T4.2/SAA-6196)
- **Harness:** spec-faithful in-process HTTP OFREP 0.4 server (`node:http`, bound to `127.0.0.1:0`) under `integrations/tests/helpers/ofrep/server.ts` with fixtures under `integrations/tests/fixtures/ofrep/`, exercised over real HTTP `fetch` (no mocked `fetch`), authored and run by Tester via child issue SAA-6226 (`integrations/tests/integration/ofrep-conformance.integration.test.ts`)
- **Layout note:** the conformance suite lives at `integrations/tests/integration/ofrep-conformance.integration.test.ts`. `integrations` is classified `non-ui` with `allowedVariants: ["playwright"]` in `test-layout.config.json`, so `npm run validate:test-layout` rejects an unclassified `tests/contract/` category; `tests/integration/*.test.ts` is the compliant equivalent of the planned `tests/contract/ofrep-conformance*.test.ts`.

## Overall result

**PASS** — Tester child **SAA-6226** ran the OFREP 0.4 conformance suite against a real in-process `node:http` OFREP 0.4 stub on `127.0.0.1:0` using real `fetch` (no mocked `fetch`): **1 suite / 45 tests passed, 0 failed** (1.419 s). Existing OFREP regression suites: **3 suites / 42 tests passed, 0 failed** (1.434 s). No production defects were found; `integrations/src/**` needed no further changes after the Back-End conformance pass.

| # | Area | Tests | Result |
| --- | --- | --- | --- |
| 1 | Endpoints/transport: single `POST /ofrep/v1/evaluate/flags/{key}`, bulk `POST /ofrep/v1/evaluate/flags`, `{context}` verbatim, URL-encoded space/slash key, `Content-Type`/`Accept`, custom headers | 2 | PASS |
| 2 | Types: boolean/string/integer exact/float/object via typed single resolvers and bulk `snapshot()`, all spec reasons, mixed success/failure, `TYPE_MISMATCH` default, object rejects arrays/string/null | 6 | PASS |
| 3 | Field mapping: `errorDetails`→`errorMessage`, `metadata`→`flagMetadata` on single 200 failure items, bulk failure items, 400/404/500 bodies; known `errorCode` preservation and unknown→`GENERAL` | 5 | PASS |
| 4 | Statuses: 403/401→`GENERAL` no retry; 404→`FLAG_NOT_FOUND`; 400 invalid-context + payload `TARGETING_KEY_MISSING`/`PARSE_ERROR`/`GENERAL`; 429 retried then succeeds (`Retry-After` ignored — D4) and final `GENERAL`; 500 mapping + retry; single timeout default+`GENERAL`; bulk timeout rejects | 11 | PASS |
| 5 | ETag/304: store/send verbatim, 304→`CACHED` retains validator, config change new ETag+values, `refresh()`/unconditional omit `If-None-Match`, 200 without ETag clears validator | 4 | PASS |
| 6 | Robustness: malformed JSON single/bulk, malformed single 200 schema, malformed bulk 200 schema cache preservation, 500 outage no stale cache + 304 `CACHED`, bulk 400 message includes code/details, bulk 500 message includes status/details | 6 | PASS |
| 7 | `codeDefaultFlag`: single default+`DEFAULT`, bulk value-less `DEFAULT` entry (no engine-level assertion — D1) | 2 | PASS |
| 8 | `eventStreams`: polling exposes bulk/single without SSE, `none` never connects, endpoint + base-origin fallback, malformed/unknown/duplicate ignored, default/min inactivity, real SSE `refetchEvaluation` with query metadata + refresh + `onInvalidation`/`subscribe`, malformed/unknown SSE frames ignored, reconnect `Last-Event-ID` + unconditional fetch, `stop()`/`shutdown()` abort + listeners cleared, no token leakage in `onError` | 9 | PASS |
| 9 | Layout: suite under `tests/integration/*.test.ts`; helpers/fixtures under `tests/`; no `.spec.ts`, sibling `test/`, or tests under `src/`; validator shows no `integrations` errors | validator | PASS (`integrations` clean; unrelated pre-existing `harness` baseline failures) |

## Conformance fixes landed in this task

Only `integrations/src/feature-flags/providers/OfrepProvider.ts` was edited (mutation-scope compliant):

1. **HTTP error payload mapping.** Single `400`/`401`/`403`/`404`/`429`/`500` and bulk non-2xx responses now read an optional JSON error body and map `errorDetails` → `errorMessage` and `metadata` → `flagMetadata`; `400` uses the payload `errorCode` when present (mapped through the OpenFeature error-code table) and otherwise `INVALID_CONTEXT`; `404` remains `FLAG_NOT_FOUND`; `500` `errorDetails` replaces the generic HTTP message when present. Bulk thrown errors retain their original prefixes (`rejected the evaluation context`, `failed with HTTP <status>`) and append server `errorCode`/`errorDetails`.
2. **`codeDefaultFlag`.** A successful evaluation object without a `value` property and without `errorCode` (the OFREP 0.4 code-default shape) is no longer treated as a type mismatch: single evaluation returns the caller default with `reason: "DEFAULT"` (preserving `variant` and `flagMetadata`); bulk snapshot entries carry `value: undefined, reason: "DEFAULT"`.
3. **Malformed single responses.** A 200 single response that is not a JSON object or lacks a string `key` now yields `PARSE_ERROR` with the caller default instead of throwing out of the provider.
4. **Bulk response validation.** A 200 bulk response must be a JSON object containing a `flags` array whose entries are objects with a string `key`; otherwise `snapshot()` rejects with a parse error and does not poison the cached snapshot. `flags` is required by the OFREP 0.4 schema.
5. **ETag lifecycle.** The ETag is captured only from a validated 200 bulk response and is cleared when that response omits `ETag` (no stale validator is replayed on the next conditional request).

## Deliberate deviations and limits

| # | Spec area | Provider behavior | Rationale / owner |
| --- | --- | --- | --- |
| D1 | `codeDefaultFlag` through `FeatureFlagEngine` | `OfrepProvider.single` returns the caller default with `reason: "DEFAULT"` and `snapshot()` records `value: undefined, reason: "DEFAULT"`. `FeatureFlagEngine`'s typed getters coerce a value-less detail to `TYPE_MISMATCH` with the caller default (engine source is outside T5.2 mutation scope). | Fail-closed caller default is preserved; direct provider evaluation is OFREP-conformant. Engine-level handling of value-less `DEFAULT` details is a known follow-up. |
| D2 | Bulk top-level `metadata` | Accepted and ignored; flag-level `metadata` is mapped to `flagMetadata`. | No public provider surface for flag-set metadata; not required by T5.2 acceptance. |
| D3 | `401` / `403` error codes | Mapped to OpenFeature `GENERAL` with `errorMessage: "OFREP HTTP 401|403"` (or server `errorDetails`). | OpenFeature has no auth-specific error code; fail-closed default returned, no retry. |
| D4 | `429` `Retry-After` | Header is not parsed; retries use configured `retries` and `retryDelayMs` linear backoff, then fail with `GENERAL`. | Avoids hidden long sleeps in provider calls; retry count is explicit configuration. |
| D5 | SSE transport and inactivity | `changeDetection: "sse"` is opt-in per Q8; default `"polling"` parses and exposes `eventStreams` while refresh is driven by runtime/scheduler polling. `inactivityDelaySec` closes the stream after client inactivity; resuming requires a subsequent evaluation/refresh (no browser-visibility auto-resume). | Q8 decision (polling baseline, opt-in SSE); no browser API dependency in the provider. |
| D6 | SSE server `retry:` field | Parsed by `OfrepSseFrameParser` but reconnect delay uses configured `eventStreamReconnectDelayMs` with exponential backoff. | Bounded reconnect behavior; avoids an unbounded server-controlled delay. |
| D7 | SSE-triggered re-fetch headers | Re-fetch includes `flagConfigEtag` / `flagConfigLastModified` query metadata and also sends `If-None-Match` when a prior ETag is cached; the server may answer 304, yielding server-validated `CACHED`. Reconnect after stream loss performs an unconditional re-fetch with neither header nor query metadata. | Spec defines the query metadata; conditional header reuse is server-validated. |
| D8 | `eventStreams` on single response | Accepted when present even though the 0.4 schema defines `eventStreams` only on bulk responses. | Forward-compatible extension required by T4.2; unknown stream types are ignored. |
| D9 | Missing success `reason` / unknown `errorCode` | Missing `reason` defaults to `STATIC`; an unrecognized `errorCode` maps to `GENERAL`. | Tolerant parsing of non-conformant servers without breaking fail-closed defaults. |
| D10 | SSE stream URLs | Treated as opaque and never emitted in error messages. | Spec requires URLs (which may carry credentials) not be logged/persisted. |

## Conformance matrix

Status legend: **PASS** (verified by the Tester suite), **PASS (Dn)** (verified with the documented deviation above).

### 1. Endpoints and transport

| ID | OFREP 0.4 requirement | Expected provider behavior | Status |
| --- | --- | --- | --- |
| E1 | `POST /ofrep/v1/evaluate/flags/{key}`, JSON body `{ context }`, required context | Sends `POST`, `Content-Type: application/json`, `Accept: application/json`, body `{ context }`; URL-encodes the flag key | PASS |
| E2 | `POST /ofrep/v1/evaluate/flags`, JSON body `{ context }` (bulk) | `snapshot()` sends the same body to the bulk endpoint; `refresh()` is unconditional | PASS |
| E3 | Context object is forwarded verbatim (targetingKey + custom attributes) | Request body `context` equals the supplied evaluation context | PASS |
| E4 | Custom provider headers supported | Configured `headers` merged into every evaluation request | PASS |

### 2. Types

| ID | OFREP 0.4 requirement | Expected provider behavior | Status |
| --- | --- | --- | --- |
| T1 | Boolean flag value | `resolveBooleanEvaluation` returns boolean value, `reason`, `variant`, `flagMetadata` | PASS |
| T2 | String flag value | `resolveStringEvaluation` returns string | PASS |
| T3 | Integer flag value (`integer` schema) | `resolveNumberEvaluation` returns the exact integer | PASS |
| T4 | Float flag value (`number`, format float) | `resolveNumberEvaluation` returns the float | PASS |
| T5 | Object flag value (`additionalProperties`) | `resolveObjectEvaluation` returns the object | PASS |
| T6 | Bulk returns all types, mixed success/failure items | `snapshot()` maps every `flags[]` entry by key, keeping per-flag errors | PASS |

### 3. Field mapping

| ID | OFREP 0.4 requirement | Expected provider behavior | Status |
| --- | --- | --- | --- |
| M1 | `evaluationFailure.errorDetails` → `errorMessage` | Single 200 failure item maps `errorDetails` to `errorMessage` and returns the caller default | PASS |
| M2 | `metadata` → `flagMetadata` on success/failure items | `flagMetadata` preserved on success and failure items (single and bulk) | PASS |
| M3 | HTTP 400/404/500 body `errorDetails` / `metadata` | `errorMessage`/`flagMetadata` populated from the optional error body | PASS |
| M4 | Failure item `errorCode` (`PARSE_ERROR`, `TARGETING_KEY_MISSING`, `INVALID_CONTEXT`, `GENERAL`, `FLAG_NOT_FOUND`) | Error code mapped/preserved; unknown values map to `GENERAL` | PASS |

### 4. HTTP status handling

| ID | OFREP 0.4 requirement | Expected provider behavior | Status |
| --- | --- | --- | --- |
| S1 | `404` flag not found | `FLAG_NOT_FOUND` with caller default; `errorDetails`/`metadata` applied | PASS |
| S2 | `400` invalid context / malformed request | `INVALID_CONTEXT` (or payload `errorCode`) with caller default; bulk rejects with error details | PASS |
| S3 | `401` unauthorized | `GENERAL`, caller default, no retry | PASS |
| S4 | `403` forbidden | `GENERAL`, caller default, no retry | PASS |
| S5 | `429` rate limit | Retried when `retries > 0`; final `GENERAL`; bulk rejects (`Retry-After` ignored — D4) | PASS (D4) |
| S6 | `500` internal error | Retried when `retries > 0`; final `GENERAL` with `errorDetails`; bulk rejects | PASS |
| S7 | Timeout (single) | Aborts via `AbortController` after `timeoutMs`; caller default + `GENERAL` | PASS |
| S8 | Timeout (bulk) | `snapshot()` rejects; no stale cache served | PASS |

### 5. ETag / caching

| ID | OFREP 0.4 requirement | Expected provider behavior | Status |
| --- | --- | --- | --- |
| C1 | Bulk 200 returns `ETag` | ETag stored; next bulk request carries `If-None-Match` verbatim | PASS |
| C2 | Matching `If-None-Match` → `304` with no body | Cached flags returned with `reason: "CACHED"`; ETag retained; no re-fetch side effects | PASS |
| C3 | Changed flags → new `ETag` and 200 body | New snapshot replaces cache; next conditional request uses the new ETag | PASS |
| C4 | Unconditional refresh | `refresh()` omits `If-None-Match` and succeeds with 200 | PASS |
| C5 | 200 without `ETag` | Validator cleared so a stale ETag is not replayed (fix #5) | PASS |

### 6. Responses robustness

| ID | OFREP 0.4 requirement | Expected provider behavior | Status |
| --- | --- | --- | --- |
| R1 | Malformed JSON on single/bulk | Single `PARSE_ERROR` with caller default; bulk rejects `not valid JSON`; cache unchanged | PASS |
| R2 | Malformed success schema (non-object, missing key, bulk missing `flags`/bad item) | Single `PARSE_ERROR`; bulk rejects with parse error; cache unchanged (fixes #3/#4) | PASS |
| R3 | `codeDefaultFlag` (no `value` property) | Single returns caller default with `reason: "DEFAULT"`; bulk entry is value-less `DEFAULT` (fix #2; engine-level behavior is D1) | PASS (D1) |
| R4 | Type mismatch (e.g. boolean requested from string value) | `TYPE_MISMATCH` with caller default | PASS |

### 7. `eventStreams` (after T4.2, Q8)

| ID | OFREP 0.4 / Q8 requirement | Expected provider behavior | Status |
| --- | --- | --- | --- |
| V1 | Bulk response `eventStreams` parsed (default polling) | `provider.eventStreams` exposes `{type:"sse", url, inactivityDelaySec}` (default 120, min 1) | PASS |
| V2 | `endpoint` form (`origin` + `requestUri`, base-origin fallback) and duplicates/unknown/malformed entries | Resolved URL constructed correctly; unknown types/malformed/duplicate entries ignored | PASS |
| V3 | Polling baseline does not open SSE | Default/`polling` and `none` never call the stream fetch | PASS |
| V4 | Opt-in SSE connects with `Accept: text/event-stream`, consumes `refetchEvaluation` data | Real SSE stream receives event; bulk re-fetch carries `flagConfigEtag`/`flagConfigLastModified`; invalidation listener/subscription fires | PASS |
| V5 | Unknown SSE event types and malformed JSON ignored for forward compatibility | Provider stays connected; later valid event still triggers re-fetch | PASS |
| V6 | Reconnect semantics | Stream loss triggers reconnection with `Last-Event-ID`; reconnect performs unconditional re-fetch (no `If-None-Match`, no SSE query params) | PASS |
| V7 | `inactivityDelaySec` and shutdown | Inactivity closes connection after delay; `shutdown()`/`stop()` aborts stream and clears listeners (resume is explicit — D5) | PASS (D5, D6) |
| V8 | Stream URL sensitivity | URLs with query tokens never appear in error messages/logs | PASS |

## Verification evidence

Run in `/workspaces/decaf-ts/integrations` unless noted (Tester run on child **SAA-6226**, 2026-12-30):

1. `npx eslint tests/integration/ofrep-conformance.integration.test.ts tests/helpers/ofrep tests/fixtures/ofrep` — **PASS** (no output).
2. `NODE_OPTIONS="--experimental-vm-modules" npx jest --watchman=false --runInBand tests/integration/ofrep-conformance.integration.test.ts` — **PASS: 1 suite passed, 45 tests passed, 0 failed** (1.419 s).
3. `NODE_OPTIONS="--experimental-vm-modules" npx jest --watchman=false --runInBand tests/unit/feature-flags-ofrep-event-streams.test.ts tests/unit/feature-flags-ofrep-runtime.test.ts tests/unit/feature-flags-providers.test.ts` — **PASS: 3 suites passed, 42 tests passed, 0 failed** (1.434 s).
4. `npx tsc --noEmit -p tsconfig.json` — **PASS** (no output).
5. `npm run build` — **PASS** (only pre-existing external/circular warnings).
6. From `/workspaces/decaf-ts`: `npm run validate:test-layout` — **FAILED on unrelated pre-existing harness workspace violations** (12 missing classifications under `harness/*`, 3 classified non-discovered packages, `.spec.ts` files under `harness/plugins/*/src`). **Zero errors mention `integrations`**; the new suite has no `.spec.ts`, no sibling `test/`, and no test files under `src/`.

Back-End dev checks on `integrations/src/feature-flags/providers/OfrepProvider.ts`: `npx eslint src/feature-flags/providers/OfrepProvider.ts` PASS; `npx tsc --noEmit -p tsconfig.json` PASS; `npm run build` PASS (pre-existing warnings only).

### Added test assets (SAA-6226)
- `integrations/tests/integration/ofrep-conformance.integration.test.ts`
- `integrations/tests/helpers/ofrep/server.ts`
- `integrations/tests/fixtures/ofrep/flags.fixture.ts`
- `integrations/tests/fixtures/ofrep/context.fixture.ts`

All servers/providers are torn down in `afterEach`; no labeled resources remain. No production source files were edited by the Tester.

## Confidence

**High** — all 45 conformance tests and 42 OFREP regression tests pass against real local HTTP, and lint, typecheck, and build pass. The only non-zero command is the workspace layout validator, whose failures are isolated to unrelated pre-existing `harness` paths and mention no `integrations` files.
