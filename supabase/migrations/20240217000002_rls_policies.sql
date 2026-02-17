-- Migration: Row Level Security Policies
-- Description: Enable RLS and create access policies

-- ============================================================================
-- ENABLE RLS
-- ============================================================================
ALTER TABLE pools ENABLE ROW LEVEL SECURITY;
ALTER TABLE actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pool_snapshots ENABLE ROW LEVEL SECURITY;

-- ============================================================================
-- PUBLIC READ ACCESS
-- ============================================================================
CREATE POLICY "Public read pools"
  ON pools FOR SELECT
  USING (true);

CREATE POLICY "Public read actions"
  ON actions FOR SELECT
  USING (true);

CREATE POLICY "Public read snapshots"
  ON pool_snapshots FOR SELECT
  USING (true);

-- ============================================================================
-- SERVICE ROLE WRITE ACCESS
-- Using (SELECT auth.role()) for performance - called once, not per row
-- ============================================================================
CREATE POLICY "Service write pools"
  ON pools FOR ALL
  USING ((SELECT auth.role()) = 'service_role');

CREATE POLICY "Service write actions"
  ON actions FOR ALL
  USING ((SELECT auth.role()) = 'service_role');

CREATE POLICY "Service write snapshots"
  ON pool_snapshots FOR ALL
  USING ((SELECT auth.role()) = 'service_role');
