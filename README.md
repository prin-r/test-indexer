# CLMM Indexer API

REST API to index and query Raydium CLMM protocol data (Volume, APR, Fees) using Supabase.

## Project Structure

```
indexer/
├── .env.example              # Environment variables template
├── package.json              # Node.js dependencies
├── README.md                 # This file
└── supabase/
    ├── config.toml           # Supabase local config
    ├── functions/
    │   ├── ingest/           # Transaction ingestion endpoint
    │   │   └── index.ts      # POST /functions/v1/ingest
    │   └── verify/           # On-chain verification worker
    │       └── index.ts      # Verifies pending transactions
    └── migrations/
        ├── 20240217000001_create_tables.sql      # Schema (pools, actions, pool_snapshots)
        ├── 20240217000002_rls_policies.sql       # Row Level Security policies
        └── 20240217000003_analytics_functions.sql # SQL functions (volume, APR, stats)
```

## Tech Stack

| Layer      | Technology              |
| ---------- | ----------------------- |
| Runtime    | Deno (Edge Functions)   |
| Database   | Supabase (PostgreSQL)   |
| API        | Supabase Edge Functions |
| Blockchain | @solana/web3.js         |

## Architecture Flow

The indexer uses a multi-phase pattern for reliability, fast UX, and analytics:

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              INDEXER FLOW                                   │
└─────────────────────────────────────────────────────────────────────────────┘

  User performs swap on frontend
              │
              ▼
  ┌───────────────────────────────────────┐
  │         POST /ingest                  │  ◄── Instant (~50ms)
  │  • Validate request format            │
  │  • Insert to DB with status: pending  │
  │  • Return success immediately         │
  └───────────────────────────────────────┘
              │
              ▼
  ┌───────────────────────────────────────┐
  │      Frontend UI Updates              │  ◄── Optimistic update
  │  • Show transaction in history        │
  │  • Update volume/stats (pending)      │
  └───────────────────────────────────────┘


┌─────────────────────────────────────────────────────────────────────────────┐
│                           BACKGROUND WORKERS                                │
└─────────────────────────────────────────────────────────────────────────────┘

  ┌─────────────────────────────────────────────────────────────────────────┐
  │  Manual / External Cron (every 1 min)                                   │
  │         │                                                               │
  │         ▼                                                               │
  │  ┌───────────────────────────────────────┐                              │
  │  │         POST /verify                  │  ◄── Verify transactions     │
  │  │  • Fetch pending actions from DB      │                              │
  │  │  • For each pending action:           │                              │
  │  │    ├─ getTransaction(signature)       │                              │
  │  │    ├─ Check tx exists & succeeded     │                              │
  │  │    ├─ Verify CLMM program invoked     │                              │
  │  │    ├─ Verify signer matches           │                              │
  │  │    └─ Update status & block_time      │                              │
  │  └───────────────────────────────────────┘                              │
  │                    │                                                    │
  │                    ▼                                                    │
  │       status: confirmed ✓ or failed ✗                                   │
  └─────────────────────────────────────────────────────────────────────────┘

  ┌─────────────────────────────────────────────────────────────────────────┐
  │  pg_cron (every 1 hour)                                                 │
  │         │                                                               │
  │         ▼                                                               │
  │  ┌───────────────────────────────────────┐                              │
  │  │         POST /snapshot                │  ◄── Pool analytics          │
  │  │  • Fetch all pools from DB            │                              │
  │  │  • For each pool:                     │                              │
  │  │    ├─ Get pool state (liquidity,tick) │                              │
  │  │    ├─ Get vault balances from RPC     │                              │
  │  │    ├─ Fetch prices from Jupiter API   │                              │
  │  │    ├─ Calculate TVL                   │                              │
  │  │    ├─ Aggregate 24h volume/fees       │                              │
  │  │    └─ Insert into pool_snapshots      │                              │
  │  └───────────────────────────────────────┘                              │
  │                    │                                                    │
  │                    ▼                                                    │
  │       pool_snapshots table updated                                      │
  └─────────────────────────────────────────────────────────────────────────┘
```

### Why Two Steps?

| Aspect      | `ingest`                            | `verify`                           |
| ----------- | ----------------------------------- | ---------------------------------- |
| **Purpose** | Receive transactions from frontend  | Confirm transactions on-chain      |
| **Trigger** | Called by frontend after user swaps | Manual or external cron            |
| **Speed**   | Instant (~50ms)                     | Slower (RPC calls)                 |
| **Status**  | Creates record as `pending`         | Updates to `confirmed` or `failed` |

**Benefits:**

1. **Fast UX** - User sees immediate feedback without waiting for RPC
2. **Anti-spoofing** - `verify` confirms the transaction actually happened on-chain
3. **Reliability** - If RPC is slow/down, `ingest` still works; `verify` retries later

## Quick Start

### 1. Install Dependencies

```bash
cd indexer
npm install
```

### 2. Configure Environment

```bash
cp .env.example .env
```

Edit `.env` with your credentials:

```env
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_ANON_KEY=your-anon-key
SUPABASE_SERVICE_ROLE_KEY=your-service-role-key
CLMM_PROGRAM_ID=CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK
```

### 3. Link Supabase Project

```bash
npx supabase link --project-ref YOUR_PROJECT_REF
```

### 4. Deploy Database Migrations

```bash
# Push migrations to remote
npx supabase db push

# Or reset local database (for development)
npx supabase db reset
```

### 5. Set Edge Function Environment Variables

Edge Functions need environment variables set via Supabase secrets:

```bash
# Set RPC endpoint and program ID (required)
npx supabase secrets set SOLANA_RPC_URL=https://mainnet-rpc.solayer.org
npx supabase secrets set CLMM_PROGRAM_ID=8pQAnGbHE3y7WoBYPY8tCoNoosTNV1LPUr5YtwSMDiXg

# Verify secrets are set
npx supabase secrets list
```

> **Note:** `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are automatically available in Edge Functions - you don't need to set them.

### 6. Deploy Edge Functions

```bash
# Deploy all functions
npx supabase functions deploy

# Or deploy individually
npx supabase functions deploy ingest
npx supabase functions deploy verify
```

## API Reference

### POST `/functions/v1/ingest`

Submit a transaction for indexing (optimistic, pending verification).

**Request:**

```bash
curl -X POST https://your-project.supabase.co/functions/v1/ingest \
  -H "Content-Type: application/json" \
  -d '{
    "signature": "5KtPn1LvLo...88chars",
    "pool_id": "8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj",
    "signer": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
    "action_type": "swap",
    "amount_0": "1000000000",
    "amount_1": "500000",
    "amount_usd": 150.50
  }'
```

**Response:**

```json
{
  "success": true,
  "id": 123,
  "status": "pending"
}
```

**Action Types:**

- `swap`
- `increase_liquidity`
- `decrease_liquidity`
- `collect_fee`
- `collect_reward`

### POST `/functions/v1/verify`

Trigger verification of pending transactions (call via cron or manually).

**Request (optional body for retry):**

```bash
# Standard verification (pending only)
curl -X POST https://your-project.supabase.co/functions/v1/verify \
  -H "Authorization: Bearer YOUR_SERVICE_ROLE_KEY"

# Re-verify failed transactions
curl -X POST https://your-project.supabase.co/functions/v1/verify \
  -H "Authorization: Bearer YOUR_SERVICE_ROLE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"include_failed": true}'

# Re-verify a specific transaction
curl -X POST https://your-project.supabase.co/functions/v1/verify \
  -H "Authorization: Bearer YOUR_SERVICE_ROLE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"signature": "5KtPn1LvLo...88chars"}'
```

**Options:**

| Parameter        | Type    | Description                                      |
| ---------------- | ------- | ------------------------------------------------ |
| `include_failed` | boolean | Also re-verify transactions with `failed` status |
| `signature`      | string  | Re-verify a specific transaction by signature    |

**Response:**

```json
{
  "message": "Verification complete",
  "processed": 10,
  "confirmed": 8,
  "failed": 2,
  "errors": ["sig123: Transaction not found"]
}
```

### POST `/functions/v1/snapshot`

Capture TVL and volume snapshots for all pools. Called hourly via pg_cron or manually.

**Request:**

```bash
curl -X POST https://your-project.supabase.co/functions/v1/snapshot \
  -H "Authorization: Bearer YOUR_SERVICE_ROLE_KEY"
```

**Response:**

```json
{
  "message": "Snapshot complete",
  "processed": 2,
  "errors": [],
  "snapshots": [
    {
      "pool_id": "8zGP1YWtkHFAiccRgoEeZgcH85CKnC2bcJVWUuigKJxV",
      "tvl_usd": 15000.5,
      "volume_24h": 5000.0,
      "fees_24h": 15.0
    }
  ],
  "duration_ms": 1250
}
```

**What it does:**

1. Fetches all pools from database
2. Gets vault balances from Solana RPC
3. Fetches token prices from Jupiter API
4. Calculates TVL = (vault_0_balance × price_0) + (vault_1_balance × price_1)
5. Aggregates 24h volume/fees from confirmed actions
6. Inserts snapshot into `pool_snapshots` table

### GET `/rest/v1/rpc/get_pool_stats`

Get aggregated pool analytics.

```bash
curl "https://your-project.supabase.co/rest/v1/rpc/get_pool_stats?p_pool_id=8sLbNZoA...&p_period=24h" \
  -H "apikey: YOUR_ANON_KEY"
```

**Response:**

```json
{
  "pool_id": "8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj",
  "period": "24h",
  "volume_usd": 125000.5,
  "fees_usd": 375.0,
  "tvl_usd": 500000.0,
  "apr": 27.38,
  "swap_count": 1250,
  "unique_traders": 89
}
```

**Periods:** `24h`, `7d`, `30d`

### GET `/rest/v1/pools`

List all indexed pools (auto-generated by PostgREST).

```bash
curl "https://your-project.supabase.co/rest/v1/pools" \
  -H "apikey: YOUR_ANON_KEY"
```

### GET `/rest/v1/rpc/get_actions_paginated`

Get transaction history with cursor-based pagination.

```bash
curl "https://your-project.supabase.co/rest/v1/rpc/get_actions_paginated?p_pool_id=8sLbNZoA...&p_limit=50" \
  -H "apikey: YOUR_ANON_KEY"
```

## Database Schema

### `pools`

Stores CLMM pool metadata.

| Column            | Type     | Description                  |
| ----------------- | -------- | ---------------------------- |
| `id`              | BIGINT   | Primary key                  |
| `pool_id`         | TEXT     | Pool state pubkey (44 chars) |
| `amm_config`      | TEXT     | AMM config account           |
| `token_mint_0`    | TEXT     | First token mint             |
| `token_mint_1`    | TEXT     | Second token mint            |
| `token_vault_0`   | TEXT     | First token vault            |
| `token_vault_1`   | TEXT     | Second token vault           |
| `mint_decimals_0` | SMALLINT | Decimals for token_0         |
| `mint_decimals_1` | SMALLINT | Decimals for token_1         |
| `tick_spacing`    | SMALLINT | Pool tick spacing            |

### `actions`

Stores swap and liquidity transactions.

| Column        | Type          | Description                      |
| ------------- | ------------- | -------------------------------- |
| `id`          | BIGINT        | Primary key                      |
| `signature`   | TEXT          | Solana tx signature (88 chars)   |
| `pool_id`     | TEXT          | Reference to pool                |
| `signer`      | TEXT          | User wallet                      |
| `action_type` | TEXT          | swap, increase_liquidity, etc.   |
| `amount_0`    | BIGINT        | Token 0 amount (raw)             |
| `amount_1`    | BIGINT        | Token 1 amount (raw)             |
| `amount_usd`  | DECIMAL(18,6) | USD value at tx time             |
| `status`      | TEXT          | pending, confirmed, failed       |
| `slot`        | BIGINT        | Solana slot (after verification) |
| `block_time`  | TIMESTAMPTZ   | Block timestamp                  |

### `pool_snapshots`

Stores periodic pool state for analytics.

| Column           | Type          | Description        |
| ---------------- | ------------- | ------------------ |
| `id`             | BIGINT        | Primary key        |
| `pool_id`        | TEXT          | Reference to pool  |
| `tvl_usd`        | DECIMAL(18,6) | Total value locked |
| `volume_24h_usd` | DECIMAL(18,6) | 24h volume         |
| `fees_24h_usd`   | DECIMAL(18,6) | 24h fees           |
| `snapshot_time`  | TIMESTAMPTZ   | Snapshot timestamp |

## Local Development

### Start Local Supabase

```bash
npx supabase start
```

This starts:

- PostgreSQL on `localhost:54322`
- API on `localhost:54321`
- Studio on `localhost:54323`

### Serve Edge Functions Locally

```bash
npx supabase functions serve
```

Functions available at `http://localhost:54321/functions/v1/`

### Run Migrations Locally

```bash
npx supabase db reset
```

## Setting Up Cron Jobs (pg_cron)

Both `verify` and `snapshot` functions should run periodically via pg_cron.

### 1. Enable Required Extensions

Run this in Supabase SQL Editor:

```sql
-- Enable pg_cron and pg_net
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;
```

### 2. Schedule Verify (Every Minute)

```sql
SELECT cron.schedule(
  'verify-pending-actions',
  '* * * * *',
  $$
  SELECT net.http_post(
    url := 'https://ktawptafneuzhdnnxcdq.supabase.co/functions/v1/verify',
    headers := '{"Authorization": "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imt0YXdwdGFmbmV1emhkbm54Y2RxIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc3MTMzNDAwNSwiZXhwIjoyMDg2OTEwMDA1fQ.VngoJUH-u4tmrkK90qQ7y_wYjvzHnGCQZyp0i1FQuyY", "Content-Type": "application/json"}'::jsonb
  );
  $$
);
```

### 3. Schedule Snapshot (Every Hour)

```sql
SELECT cron.schedule(
  'pool-snapshots-hourly',
  '0 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://ktawptafneuzhdnnxcdq.supabase.co/functions/v1/snapshot',
    headers := '{"Authorization": "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imt0YXdwdGFmbmV1emhkbm54Y2RxIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc3MTMzNDAwNSwiZXhwIjoyMDg2OTEwMDA1fQ.VngoJUH-u4tmrkK90qQ7y_wYjvzHnGCQZyp0i1FQuyY", "Content-Type": "application/json"}'::jsonb
  );
  $$
);
```

### 4. Manage Cron Jobs

```sql
-- View all scheduled jobs
SELECT * FROM cron.job;

-- View recent job runs
SELECT * FROM cron.job_run_details ORDER BY start_time DESC LIMIT 20;

-- Unschedule a job
SELECT cron.unschedule('verify-pending-actions');
SELECT cron.unschedule('pool-snapshots-hourly');
```

### Alternative: External Cron (GitHub Actions)

```yaml
name: Indexer Cron Jobs
on:
  schedule:
    - cron: "* * * * *" # Every minute for verify
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: |
          curl -X POST ${{ secrets.SUPABASE_URL }}/functions/v1/verify \
            -H "Authorization: Bearer ${{ secrets.SUPABASE_SERVICE_ROLE_KEY }}"
```

## Frontend Integration

```typescript
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// After successful swap transaction
async function onSwapSuccess(
  signature: string,
  poolId: string,
  amounts: SwapAmounts,
) {
  const response = await fetch(`${SUPABASE_URL}/functions/v1/ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      signature,
      pool_id: poolId,
      signer: wallet.publicKey.toString(),
      action_type: "swap",
      amount_0: amounts.amount0.toString(),
      amount_1: amounts.amount1.toString(),
      amount_usd: amounts.usdValue,
    }),
  });

  return response.json();
}

// Fetch pool stats
async function getPoolStats(poolId: string, period = "24h") {
  const { data, error } = await supabase.rpc("get_pool_stats", {
    p_pool_id: poolId,
    p_period: period,
  });

  return data;
}

// Fetch transaction history
async function getTransactionHistory(poolId: string, limit = 50) {
  const { data, error } = await supabase.rpc("get_actions_paginated", {
    p_pool_id: poolId,
    p_limit: limit,
  });

  return data;
}
```

## Environment Variables

| Variable                    | Required | Description                           |
| --------------------------- | -------- | ------------------------------------- |
| `SOLANA_RPC_URL`            | Yes      | Solana RPC endpoint                   |
| `SUPABASE_URL`              | Yes      | Supabase project URL                  |
| `SUPABASE_ANON_KEY`         | Yes      | Supabase anonymous key (public)       |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes      | Supabase service role key (secret)    |
| `CLMM_PROGRAM_ID`           | No       | CLMM program ID (defaults to mainnet) |

## Troubleshooting

### "Transaction not found" in verification

- Transaction might not be confirmed yet. The verify worker will retry on next run.
- Transaction might be too old (>1 day on some RPC providers).

### RLS policy errors

- Ensure you're using the service role key for write operations.
- Check that migrations were applied: `npx supabase db push`

### Edge Function timeout

- Default timeout is 150 seconds. For long operations, consider batching.
- Check RPC rate limits if verification is slow.

## License

MIT
