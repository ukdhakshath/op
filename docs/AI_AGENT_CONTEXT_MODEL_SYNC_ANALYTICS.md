# AI Agent Context Blueprint — Offline-First 3D Model Sync & 24-Hour Usage Analytics

> **How to use this document:** Upload this file to any AI coding agent when implementing or migrating the **3D Model Sync** and **Usage Analytics** subsystems in a new conversation or codebase. It contains the exact architecture, data schemas, API contracts, edge-case invariants, and verification rules required to reproduce the implementation accurately.

---

## 1. System Goal & Non-Negotiable Invariants

Build an **offline-first mobile sales enablement + cloud analytics** system with two coupled subsystems:
1. **3D Model Sync Engine**: Downloads, verifies, caches, and resolves 3D `.glb` assets (base product + accessories) for offline 3D and AR viewing.
2. **Usage Tracking, 24-Hour Batch Sync & Admin Analytics**: Tracks foreground sales activity offline in on-device SQLite, uploads once every 24 hours in a single idempotent batch, rolls up into **1 database item per salesperson per calendar day**, and serves an Admin Analytics Dashboard.

### Golden Rules (Must Never Be Violated)
1. **Strictly 1 analytics row/item per `(user_id, date)`**: Never store unbounded raw `usage_events` rows in the central database. Roll incoming batches directly into `daily_usage`.
2. **Foreground-only usage**: Pause session & feature timers immediately when the app goes to background. Background time is never counted.
3. **24-hour batched sync**: Production sync interval is **24 hours** (`86,400,000 ms`). Never stream real-time per-tap events over the network.
4. **Idempotent retries & zero double-counting**:
   - Every batch has a client-generated `batch_id` + server-computed `payload_sha256`. Retrying the same `batch_id` returns the stored receipt without re-applying metrics; reusing `batch_id` with different content returns `409 Conflict`.
   - Open sessions synced at `revision: 1` and later closed at `revision: 2` only add the **duration delta** (`new_ms - old_ms`) and never increment `sessions_count` twice.
   - Events are deduplicated by `event_id`; PDF exports are deduplicated by `details.export_id`.
5. **Server-enforced identity & ownership**: Roles (`admin` / `salesperson`), country, and subsidiary come strictly from the server `accounts` table. Every session in `POST /sync/batch` must match the authenticated salesperson's `user_id` (`403` otherwise).
6. **Strict 3D vs AR offline rules**:
   - **3D View**: Check persistent local storage first. If missing and online, preview remotely without marking the series `Ready offline`; if offline, show a clear offline prompt.
   - **AR View**: Use verified persistent local files **only** — zero network calls even when online.
7. **Atomic model downloads**: Download into temporary `.part` files, verify file completeness, then atomically rename to final path and update the local series manifest. Never leave partial/corrupted files marked valid.
8. **Safe local cleanup**: After server `200 OK` batch acknowledgement, delete only confirmed events and closed sessions from local SQLite. **Never** delete downloaded 3D models, saved accessory selections, PDF quotes, or `device_id`.

---

## 2. High-Level Architecture

```mermaid
flowchart LR
    subgraph Mobile["Mobile Client (React Native / Expo)"]
        Track["Session & Feature Tracker\n(Foreground-Only)"]
        LocalDB["On-Device SQLite\n(sessions, usage_events, sync_state)"]
        SyncEng["24-Hour Daily Sync Engine\n(Retry + Post-Ack Cleanup)"]
        ModelEng["3D Model Storage Engine\n(.part Atomic Download + Resolver)"]
    end

    subgraph Cloud["Serverless Backend (AWS SAM)"]
        API["API Gateway (HTTP API) +\nLambda (Node.js 22 / Express)"]
        DDB["Amazon DynamoDB\n(4 On-Demand Tables)"]
        S3["Amazon S3\n(Private AES-256 GLB Bucket)"]
    end

    Track --> LocalDB --> SyncEng
    SyncEng -->|"POST /sync/batch (HTTPS)"| API
    API -->|"TransactWriteItems"| DDB
    ModelEng -->|"GET /models/:id/manifest"| API
    API -->|"HeadObject + 1h Presigned URL"| S3
    S3 -.->|"Direct GLB Stream"| ModelEng
```

### Dual-Storage Repository Pattern (Backend)
Abstract all persistence behind an **async repository interface** so business logic (`authService`, `batchSync`, `analyticsService`, `app`) runs identically on:
- **Local SQLite (`sqliteRepo`)** — local development and fast unit/integration tests.
- **Amazon DynamoDB (`dynamoRepo`)** — production AWS Lambda deployment.

Required repository methods:
- Accounts: `getAccountById`, `getAccountByEmail`, `listAccounts`, `putAccountIfAbsent`
- Sessions: `createAuthSession`, `getAuthSessionWithAccount`, `revokeAuthSession`
- Sync & Daily Usage: `getSyncBatch`, `getLatestSyncBatch`, `countSyncBatches`, `getDailyUsage`, `listDailyUsageByRange`, `listDailyUsageAll`, `saveBatchAndDaysAtomic({ batch, days })`, `getStatus`

---

## 3. Database Schema (4 Tables — DynamoDB & SQLite)

### Table 1: `accounts`
- **Primary Key:** `user_id` (String, PK)
- **GSI (`EmailIndex`):** `email_lower` (String, PK) — case-insensitive login lookup
- **Fields:** `user_id`, `role` (`'admin' | 'salesperson'`), `email`, `email_lower`, `name`, `country`, `subsidiary`, `password_hash` (`scrypt$N$r$p$saltB64$hashB64`), `is_demo` (`0 | 1`), `enabled` (`0 | 1`), `created_at` (UTC ISO), `last_login_at` (UTC ISO | null)

### Table 2: `auth_sessions`
- **Primary Key:** `token_hash` (SHA-256 hex of bearer token)
- **TTL:** `ttl_epoch` (Unix seconds = `expires_at + 24h`) — auto-deleted by DynamoDB at zero cost
- **Fields:** `token_hash`, `user_id`, `role`, `created_at`, `expires_at`, `revoked_at` (UTC ISO | null), `ttl_epoch`

### Table 3: `daily_usage` (Core Analytics Table)
- **Primary Key:** `user_id` (PK) + `date` (SK, `YYYY-MM-DD` in `REPORTING_TIMEZONE`, e.g. `Asia/Kolkata`)
- **GSI (`DateIndex`):** `entity_type` (`'DAILY'`, PK) + `date_user` (`'${date}#${user_id}'`, SK) — enables scan-free date-range queries via `BETWEEN '${startDate}#' AND '${endDate}#\uffff'`
- **Scalar Metrics:**
  - `country`, `subsidiary`
  - `sessions_count`, `foreground_ms`
  - `view_3d_ms`, `view_3d_opens`
  - `config_ms`, `config_opens`, `config_changes`, `config_adds`, `config_removes`
  - `hotspot_ms`, `hotspot_opens`
  - `ar_ms`, `ar_opens`
  - `pdf_exports`, `product_views`
  - `last_activity_at` (UTC ISO), `updated_at` (UTC ISO)
- **Structured Maps (native DynamoDB Maps / JSON columns in SQLite):**
  - `products`: `{ [product_id]: { views, feature_ms, opens: { view_3d, configuration, hotspot, ar }, pdf_exports, configuration_changes } }`
  - `accessories`: `{ [accessory_id]: { changes, adds, removes } }`
  - `hotspots`: `{ [hotspot_id]: { opens, duration_ms } }`
  - `syncState`: `{ sessions: { [session_id]: { device_id, started_at, ended_at, revision, foreground_ms } }, eventIds: string[], exportIds: string[] }`

### Table 4: `sync_batches`
- **Primary Key:** `batch_id` (String, PK)
- **GSI (`LatestBatchIndex`):** `entity_type` (`'BATCH'`, PK) + `received_at` (SK, UTC ISO) — `ScanIndexForward: false, Limit: 1` for freshness metadata
- **Fields:** `batch_id`, `entity_type` (`'BATCH'`), `device_id`, `payload_sha256`, `received_at`, `response_json`
- **Atomicity:** Written together with all touched `daily_usage` items in a single DynamoDB `TransactWriteItems` call with `ConditionExpression: 'attribute_not_exists(batch_id)'`.

---

## 4. API Contracts

### 4.1 Authentication
- `POST /auth/login` — Body: `{ email, password }`. Returns `{ status: 'ok', data: { token, expires_at, role, account, user? | admin? } }`. Rate-limited (10 failures / 15 min per `ip|email` → `429`).
- `GET /auth/me` — Header: `Authorization: Bearer <token>`. Returns active profile & role.
- `POST /auth/logout` — Revokes token (`revoked_at = now`).

### 4.2 3D Model Sync
- `GET /models/:seriesId/manifest` (supports legacy aliases e.g. `BP-51C` → `BP-15C`):
  ```json
  {
    "status": "ok",
    "data": {
      "seriesId": "BP-15C",
      "name": "Sharp BP-15C",
      "storage": "s3",
      "totalFiles": 4,
      "totalBytes": 9850000,
      "allAvailable": true,
      "files": [
        {
          "key": "base",
          "role": "base",
          "accessoryId": null,
          "label": "Base printer (TU11)",
          "filename": "Base-Model-TU11.glb",
          "available": true,
          "sizeBytes": 2500000,
          "sha256": "<hex>",
          "downloadPath": "/models/BP-15C/files/Base-Model-TU11.glb",
          "downloadUrl": "https://<bucket>.s3.<region>.amazonaws.com/models/BP-15C/Base-Model-TU11.glb?X-Amz-..."
        }
      ]
    }
  }
  ```
- `GET /models/:seriesId/files/:filename` — Allowlisted by series manifest. On S3: returns `302` redirect to 1-hour presigned GET URL (`Cache-Control: no-store`). Locally: streams `model/gltf-binary`.

### 4.3 Daily Batch Sync (`POST /sync/batch`)
- **Auth:** `Authorization: Bearer <salesperson_token>` (admin tokens rejected with `401`).
- **Max Payload:** `4 MiB` (`413` if exceeded).
- **Request Schema:**
  ```json
  {
    "schema_version": 1,
    "batch_id": "uuid",
    "device_id": "stable-device-uuid",
    "created_at": "2026-12-07T06:00:00.000Z",
    "sessions": [
      {
        "session_id": "uuid",
        "user_id": "sp-in-001",
        "device_id": "stable-device-uuid",
        "started_at": "2026-12-07T05:30:00.000Z",
        "ended_at": "2026-12-07T05:45:00.000Z",
        "foreground_duration_ms": 420000,
        "revision": 2
      }
    ],
    "events": [
      {
        "event_id": "uuid",
        "session_id": "uuid",
        "event_type": "product_view | configuration_changed | hotspot_opened | feature_opened | feature_duration | pdf_exported",
        "feature": "product | view_3d | configuration | hotspot | ar | pdf",
        "product_id": "BP-15C",
        "occurred_at": "2026-12-07T05:35:00.000Z",
        "duration_ms": 0,
        "details": {}
      }
    ]
  }
  ```
- **Event `details` Validation Rules:**
  - `configuration_changed`: requires `feature: 'configuration'`, `product_id`, `{ accessory_id, action: 'add' | 'remove' }`
  - `hotspot_opened` or (`feature_duration` + `feature: 'hotspot'`): requires `product_id`, `{ hotspot_id }`
  - `pdf_exported`: requires `feature: 'pdf'`, `product_id`, `{ export_id }`
  - `feature_opened` / `feature_duration`: `feature` in `['view_3d', 'configuration', 'ar']`, requires `product_id`, `details: {}`
  - `duration_ms` must be `0` unless `event_type === 'feature_duration'`, and cannot exceed `occurred_at - session.started_at`.
- **Response (`200 OK`):**
  ```json
  {
    "status": "ok",
    "batch_id": "uuid",
    "received_at": "2026-12-07T06:00:01.000Z",
    "acknowledged_sessions": [{ "session_id": "uuid", "revision": 2 }],
    "acknowledged_event_ids": ["uuid"]
  }
  ```

### 4.4 Admin Analytics (`/admin/analytics/*`)
All routes require a valid **admin** bearer token.
- **Periods:** `last_7_days`, `last_30_days` (default), `this_quarter`, `this_year` — computed in `REPORTING_TIMEZONE` with inclusive start date and inclusive end date.
- **Scope Filters:** `period`, `country`, `subsidiary` (filters use each salesperson's current `accounts` assignment).
- **Endpoints:**
  - `GET /admin/analytics/filters` — available periods, countries, subsidiaries with eligible salesperson counts
  - `GET /admin/analytics/overview` — KPIs (`total_salespersons`, `active_salespersons`, `inactive_salespersons`, `adoption_percent`, `sessions`, `foreground_ms`, `average_usage_per_user_ms`, `average_usage_per_active_ms`, `average_session_ms`, `pdf_exports`, `product_views`), 4 feature totals, top 20 accessories, top 20 hotspots
  - `GET /admin/analytics/trend` — time-bucketed points (`granularity`: `day | week | month | quarter`)
  - `GET /admin/analytics/breakdown` — grouped by country and subsidiary
  - `GET /admin/analytics/salespersons` — searchable, filterable (`status: all|active|inactive`), sortable (`usage|sessions|last_activity|name`), paginated list with all-time `last_activity_at` and `last_login_at`
  - `GET /admin/analytics/salespersons/:userId` — single salesperson detail + top 10 products
  - `GET /admin/analytics/countries/:country` — country summary, features, and its salespersons
  - `GET /admin/analytics/products` — ranked by `engagement` (`feature_ms`), `views`, `pdf_exports`, or `opens`

---

## 5. Mobile Client Engines

### 5.1 3D Model Storage Engine (`modelStorageEngine`)
- **Storage layout:** `<documentDirectory>/models/<seriesId>/<filename>` + `manifest.json` + temporary `<filename>.part`.
- **Download flow (`downloadSeriesForeground`):**
  1. Deduplicate concurrent downloads per `seriesId`.
  2. Fetch `/models/:seriesId/manifest` and skip any local file whose byte size already matches `remote.sizeBytes`.
  3. For each missing file, download from `remote.downloadUrl || (apiBase + remote.downloadPath)` into `<filename>.part` using resumable transfer with `AbortSignal` support.
  4. Validate downloaded `.part` size; delete `.part` on error/cancel; atomically `moveAsync` to final destination and persist updated local `manifest.json`.
- **Resolution:**
  - `resolveModelsFor3D(seriesId, selectedAccessoryIds, { isOnline })`: Returns local URIs for downloaded files; for missing files returns remote URL if online (`usedRemote: true`), or `{ ok: false, code: 'offline_missing' }` if offline.
  - `resolveModelsForAR(seriesId, selectedAccessoryIds)`: Requires every needed file (base + selected accessories) to be locally valid; otherwise returns `{ ok: false, code: 'download_required' }`. Zero network requests.
- **Deletion (`deleteSeriesModels`):** Blocks if download is active; deletes only that series' `.glb`, `.part`, and `manifest.json`.

### 5.2 Daily Sync Engine (`dailySyncEngine`)
- **Production Config (`syncConfig`):**
  - `intervalMs`: `24 * 60 * 60 * 1000` (24 hours)
  - `retryDelaysMs`: `[60_000, 300_000, 900_000]` (1m, 5m, 15m)
  - `recoveryDelayMs`: `60 * 60 * 1000` (1 hour cooldown after 4 failed attempts, retaining the **same** `batch_id`)
  - `checkIntervalMs`: `30_000`, `requestTimeoutMs`: `15_000`, `leaseMs`: `90_000`
- **Sync Execution:**
  1. Acquire single-flight lease so foreground & background tasks never race.
  2. Build batch strictly for the currently authenticated `userId` (pending events + sessions where `revision > synced_revision`).
  3. Persist pending batch payload (`batch_id`) before sending so lost acknowledgements retry the exact same `batch_id`.
  4. On `200 OK`: delete acknowledged `usage_events`, delete closed `sessions` whose `revision <= ack.revision`, update `synced_revision` on still-open sessions, clear pending batch, and advance `next_sync_at` by `intervalMs`.

---

## 6. AWS SAM Infrastructure & CI/CD Blueprint

- **Compute:** `AWS::Serverless::Function` (`nodejs22.x`, `arm64`, 512 MB, 30s timeout) wrapping Express via `serverless-http`. Use a `Makefile` (`BuildMethod: makefile`) copying only `lambda.js`, `src/`, `package.json`, `package-lock.json` and running `cd "$(ARTIFACTS_DIR)" && npm ci --omit=dev`.
- **API:** `AWS::Serverless::HttpApi` with `StageName: $default` (routes match Express paths directly without stage prefix stripping) and CORS enabled.
- **Tables:** 4 `PAY_PER_REQUEST` DynamoDB tables with `DynamoDBCrudPolicy` per table.
- **Storage:** Private AES-256 `AWS::S3::Bucket` with `PublicAccessBlockConfiguration` (all 4 `true`), `GET`/`HEAD` CORS rule, and `S3ReadPolicy` for Lambda.
- **CI/CD (GitHub Actions):**
  1. Run full unit + integration tests (`node --test`).
  2. `sam validate` → `sam build` → `sam deploy --resolve-s3 --capabilities CAPABILITY_IAM --no-confirm-changeset --no-fail-on-empty-changeset`.
  3. Read CloudFormation outputs (`ApiEndpoint`, `ModelsBucketName`).
  4. Upload `backend/models/*.glb` to `s3://$MODELS_BUCKET/models/<seriesId>/<filename>` with `--content-type model/gltf-binary --metadata sha256=<hash>`.
  5. Smoke-test `GET /health` and `GET /models/<seriesId>/manifest`.

---

## 7. Required Verification Checklist (For Any Re-Implementation)

Before marking the feature complete, an AI agent must write and pass automated tests covering:
1. **4-Table Schema & Multi-Day Rollup**: Multiple sessions + open-to-closed revision updates on Day 1 produce **1 row** with exact delta duration; Day 2 creates a **2nd row** without altering Day 1.
2. **Idempotent Retries**: Resending the exact same `batch_id` returns the identical receipt with zero metric inflation; reusing `batch_id` with modified payload returns `409`.
3. **Auth & Ownership**: Salesperson B cannot upload Salesperson A's sessions (`403`); admin token cannot upload sync batches (`401`); salesperson token cannot read `/admin/analytics/*` (`401`); logout revokes token (`401`).
4. **DynamoDB Transaction & Query Parity**: End-to-end tests against a mock/real `DynamoDBDocumentClient` confirming `TransactWriteCommand`, `DateIndex`, `EmailIndex`, `LatestBatchIndex`, TTL epoch, and Admin Overview/Country/Salesperson totals.
5. **S3 Model Delivery & Offline Engine**: Manifest returns `downloadUrl` + `sha256`; file route returns `302` redirect to S3; mobile engine passes all 6 scenarios (download, resume/skip valid, cancel cleanup, 3D local-first + remote fallback, AR strict local-only, delete isolation).
6. **Post-Ack Local Cleanup**: Confirmed events & closed sessions are deleted locally; active sessions, PDF quotes, accessory selections, and `device_id` survive cleanup intact.
