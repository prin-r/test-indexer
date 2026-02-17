-- Migration: Create CLMM Indexer Tables
-- Description: Creates pools, actions, and pool_snapshots tables with indexes

-- ============================================================================
-- POOLS TABLE
-- ============================================================================
CREATE TABLE pools (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pool_id TEXT NOT NULL,
  amm_config TEXT NOT NULL,
  token_mint_0 TEXT NOT NULL,
  token_mint_1 TEXT NOT NULL,
  token_vault_0 TEXT NOT NULL,
  token_vault_1 TEXT NOT NULL,
  mint_decimals_0 SMALLINT NOT NULL,
  mint_decimals_1 SMALLINT NOT NULL,
  tick_spacing SMALLINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Constraints
  CONSTRAINT pools_pool_id_length CHECK (length(pool_id) = 44),
  CONSTRAINT pools_amm_config_length CHECK (length(amm_config) = 44),
  CONSTRAINT pools_token_mint_0_length CHECK (length(token_mint_0) BETWEEN 32 AND 44),
  CONSTRAINT pools_token_mint_1_length CHECK (length(token_mint_1) BETWEEN 32 AND 44)
);

-- Indexes for pools
CREATE UNIQUE INDEX pools_pool_id_idx ON pools (pool_id);
CREATE INDEX pools_token_pair_idx ON pools (token_mint_0, token_mint_1);

-- ============================================================================
-- ACTIONS TABLE
-- ============================================================================
CREATE TABLE actions (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  signature TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  signer TEXT NOT NULL,
  action_type TEXT NOT NULL,
  amount_0 BIGINT NOT NULL,
  amount_1 BIGINT NOT NULL,
  amount_usd DECIMAL(18,6),
  fee_amount BIGINT,
  sqrt_price_x64 NUMERIC(40,0),
  tick INTEGER,
  liquidity NUMERIC(40,0),
  slot BIGINT,
  block_time TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Constraints
  CONSTRAINT actions_signature_length CHECK (length(signature) = 88),
  CONSTRAINT actions_action_type_check CHECK (
    action_type IN ('swap', 'increase_liquidity', 'decrease_liquidity', 'collect_fee', 'collect_reward')
  ),
  CONSTRAINT actions_status_check CHECK (
    status IN ('pending', 'confirmed', 'failed')
  )
);

-- Indexes for actions
CREATE UNIQUE INDEX actions_signature_idx ON actions (signature);

-- Partial composite index for analytics (only confirmed transactions)
CREATE INDEX actions_pool_analytics_idx
  ON actions (pool_id, action_type, block_time DESC)
  WHERE status = 'confirmed';

-- Covering index for list queries
CREATE INDEX actions_pool_list_idx
  ON actions (pool_id, block_time DESC)
  INCLUDE (signature, signer, action_type, amount_usd);

-- User history lookups
CREATE INDEX actions_signer_idx ON actions (signer, block_time DESC);

-- ============================================================================
-- POOL SNAPSHOTS TABLE
-- ============================================================================
CREATE TABLE pool_snapshots (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pool_id TEXT NOT NULL,
  liquidity NUMERIC(40,0) NOT NULL,
  sqrt_price_x64 NUMERIC(40,0) NOT NULL,
  tick INTEGER NOT NULL,
  total_fees_token_0 BIGINT NOT NULL DEFAULT 0,
  total_fees_token_1 BIGINT NOT NULL DEFAULT 0,
  tvl_usd DECIMAL(18,6),
  volume_24h_usd DECIMAL(18,6),
  fees_24h_usd DECIMAL(18,6),
  snapshot_time TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes for pool_snapshots
CREATE INDEX pool_snapshots_pool_time_idx ON pool_snapshots (pool_id, snapshot_time DESC);
CREATE INDEX pool_snapshots_leaderboard_idx
  ON pool_snapshots (snapshot_time DESC)
  INCLUDE (pool_id, tvl_usd, volume_24h_usd);

-- ============================================================================
-- UPDATED_AT TRIGGER
-- ============================================================================
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER pools_updated_at
  BEFORE UPDATE ON pools
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();
