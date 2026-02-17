-- Migration: Analytics Functions
-- Description: SQL functions for volume, fees, APR calculations

-- ============================================================================
-- GET POOL VOLUME (24h)
-- ============================================================================
CREATE OR REPLACE FUNCTION get_pool_volume_24h(p_pool_id TEXT)
RETURNS DECIMAL
LANGUAGE SQL
STABLE
AS $$
  SELECT COALESCE(SUM(amount_usd), 0)
  FROM actions
  WHERE pool_id = p_pool_id
    AND action_type = 'swap'
    AND status = 'confirmed'
    AND block_time >= NOW() - INTERVAL '24 hours';
$$;

-- ============================================================================
-- GET POOL FEES (24h)
-- ============================================================================
CREATE OR REPLACE FUNCTION get_pool_fees_24h(p_pool_id TEXT)
RETURNS DECIMAL
LANGUAGE SQL
STABLE
AS $$
  SELECT COALESCE(SUM(amount_usd * 0.003), 0) -- 0.3% fee rate
  FROM actions
  WHERE pool_id = p_pool_id
    AND action_type = 'swap'
    AND status = 'confirmed'
    AND block_time >= NOW() - INTERVAL '24 hours';
$$;

-- ============================================================================
-- GET POOL APR
-- APR = (Total Fees / TVL) * (365 / Period Days) * 100
-- ============================================================================
CREATE OR REPLACE FUNCTION get_pool_apr(p_pool_id TEXT, period_days INTEGER DEFAULT 7)
RETURNS DECIMAL
LANGUAGE SQL
STABLE
AS $$
  SELECT
    CASE WHEN tvl_usd > 0 THEN
      (fees_total / tvl_usd) * (365.0 / period_days) * 100
    ELSE 0 END
  FROM (
    SELECT
      COALESCE(SUM(amount_usd * 0.003), 0) as fees_total,
      (SELECT tvl_usd FROM pool_snapshots WHERE pool_id = p_pool_id ORDER BY snapshot_time DESC LIMIT 1) as tvl_usd
    FROM actions
    WHERE pool_id = p_pool_id
      AND action_type = 'swap'
      AND status = 'confirmed'
      AND block_time >= NOW() - (period_days || ' days')::INTERVAL
  ) stats;
$$;

-- ============================================================================
-- GET POOL STATS (Combined analytics)
-- ============================================================================
CREATE OR REPLACE FUNCTION get_pool_stats(
  p_pool_id TEXT,
  p_period TEXT DEFAULT '24h'
)
RETURNS TABLE (
  pool_id TEXT,
  period TEXT,
  volume_usd DECIMAL,
  fees_usd DECIMAL,
  tvl_usd DECIMAL,
  apr DECIMAL,
  swap_count BIGINT,
  unique_traders BIGINT
)
LANGUAGE SQL
STABLE
AS $$
  WITH period_interval AS (
    SELECT
      CASE p_period
        WHEN '24h' THEN INTERVAL '24 hours'
        WHEN '7d' THEN INTERVAL '7 days'
        WHEN '30d' THEN INTERVAL '30 days'
        ELSE INTERVAL '24 hours'
      END as val,
      CASE p_period
        WHEN '24h' THEN 1
        WHEN '7d' THEN 7
        WHEN '30d' THEN 30
        ELSE 1
      END as days
  ),
  stats AS (
    SELECT
      COALESCE(SUM(a.amount_usd), 0) as volume,
      COALESCE(SUM(a.amount_usd * 0.003), 0) as fees,
      COUNT(*) as swaps,
      COUNT(DISTINCT a.signer) as traders
    FROM actions a, period_interval p
    WHERE a.pool_id = p_pool_id
      AND a.action_type = 'swap'
      AND a.status = 'confirmed'
      AND a.block_time >= NOW() - p.val
  ),
  latest_snapshot AS (
    SELECT tvl_usd
    FROM pool_snapshots
    WHERE pool_id = p_pool_id
    ORDER BY snapshot_time DESC
    LIMIT 1
  )
  SELECT
    p_pool_id,
    p_period,
    s.volume,
    s.fees,
    COALESCE(ls.tvl_usd, 0),
    CASE WHEN COALESCE(ls.tvl_usd, 0) > 0 THEN
      (s.fees / ls.tvl_usd) * (365.0 / pi.days) * 100
    ELSE 0 END,
    s.swaps,
    s.traders
  FROM stats s, period_interval pi
  LEFT JOIN latest_snapshot ls ON true;
$$;

-- ============================================================================
-- GET ACTIONS WITH PAGINATION (Cursor-based)
-- ============================================================================
CREATE OR REPLACE FUNCTION get_actions_paginated(
  p_pool_id TEXT DEFAULT NULL,
  p_signer TEXT DEFAULT NULL,
  p_action_type TEXT DEFAULT NULL,
  p_limit INTEGER DEFAULT 50,
  p_cursor_time TIMESTAMPTZ DEFAULT NULL,
  p_cursor_id BIGINT DEFAULT NULL
)
RETURNS TABLE (
  id BIGINT,
  signature TEXT,
  pool_id TEXT,
  signer TEXT,
  action_type TEXT,
  amount_0 BIGINT,
  amount_1 BIGINT,
  amount_usd DECIMAL,
  block_time TIMESTAMPTZ,
  status TEXT
)
LANGUAGE SQL
STABLE
AS $$
  SELECT
    a.id,
    a.signature,
    a.pool_id,
    a.signer,
    a.action_type,
    a.amount_0,
    a.amount_1,
    a.amount_usd,
    a.block_time,
    a.status
  FROM actions a
  WHERE
    (p_pool_id IS NULL OR a.pool_id = p_pool_id)
    AND (p_signer IS NULL OR a.signer = p_signer)
    AND (p_action_type IS NULL OR a.action_type = p_action_type)
    AND (
      p_cursor_time IS NULL
      OR (a.block_time, a.id) < (p_cursor_time, p_cursor_id)
    )
  ORDER BY a.block_time DESC, a.id DESC
  LIMIT p_limit;
$$;
