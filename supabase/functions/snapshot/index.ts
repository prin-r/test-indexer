import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { Connection, PublicKey } from "https://esm.sh/@solana/web3.js@1.95.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

interface Pool {
  pool_id: string;
  token_mint_0: string;
  token_mint_1: string;
  token_vault_0: string;
  token_vault_1: string;
  mint_decimals_0: number;
  mint_decimals_1: number;
}

interface TokenPrice {
  [mint: string]: number;
}

// Logger helper
const log = {
  info: (msg: string, data?: Record<string, unknown>) => {
    console.log(`[SNAPSHOT] ${msg}`, data ? JSON.stringify(data) : "");
  },
  error: (msg: string, data?: Record<string, unknown>) => {
    console.error(`[SNAPSHOT] ERROR: ${msg}`, data ? JSON.stringify(data) : "");
  },
  debug: (msg: string, data?: Record<string, unknown>) => {
    console.log(`[SNAPSHOT] DEBUG: ${msg}`, data ? JSON.stringify(data) : "");
  },
};

// Fetch token prices from Jupiter API
async function fetchTokenPrices(mints: string[]): Promise<TokenPrice> {
  const prices: TokenPrice = {};

  if (mints.length === 0) return prices;

  try {
    const uniqueMints = [...new Set(mints)];
    const mintsParam = uniqueMints.join(",");

    const response = await fetch(
      `https://api.jup.ag/price/v2?ids=${mintsParam}`
    );

    if (!response.ok) {
      log.error("Jupiter API error", { status: response.status });
      return prices;
    }

    const data = await response.json();

    for (const mint of uniqueMints) {
      if (data.data?.[mint]?.price) {
        prices[mint] = data.data[mint].price;
      }
    }

    log.debug("Fetched prices", { count: Object.keys(prices).length });
  } catch (err) {
    log.error("Failed to fetch prices", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return prices;
}

// Fetch token account balance
async function getTokenBalance(
  connection: Connection,
  vaultAddress: string
): Promise<bigint> {
  try {
    const pubkey = new PublicKey(vaultAddress);
    const accountInfo = await connection.getAccountInfo(pubkey);

    if (!accountInfo) {
      return BigInt(0);
    }

    // SPL Token account data layout: amount is at offset 64, 8 bytes
    const data = accountInfo.data;
    if (data.length >= 72) {
      const amount = data.slice(64, 72);
      return BigInt(
        new DataView(amount.buffer, amount.byteOffset, 8).getBigUint64(0, true)
      );
    }

    return BigInt(0);
  } catch (err) {
    log.error("Failed to get token balance", {
      vault: vaultAddress,
      error: err instanceof Error ? err.message : String(err),
    });
    return BigInt(0);
  }
}

interface PoolState {
  liquidity: bigint;
  sqrtPriceX64: bigint;
  tickCurrent: number;
  totalFeesToken0: bigint;
  totalFeesToken1: bigint;
}

// Fetch pool state from on-chain account
async function getPoolState(
  connection: Connection,
  poolId: string
): Promise<PoolState | null> {
  try {
    const pubkey = new PublicKey(poolId);
    const accountInfo = await connection.getAccountInfo(pubkey);

    if (!accountInfo || accountInfo.data.length < 500) {
      return null;
    }

    const data = accountInfo.data;

    // PoolState layout offsets (after 8-byte discriminator):
    // bump: 1 byte at offset 8
    // amm_config: 32 bytes at offset 9
    // owner: 32 bytes at offset 41
    // token_mint_0: 32 bytes at offset 73
    // token_mint_1: 32 bytes at offset 105
    // token_vault_0: 32 bytes at offset 137
    // token_vault_1: 32 bytes at offset 169
    // observation_key: 32 bytes at offset 201
    // mint_decimals_0: 1 byte at offset 233
    // mint_decimals_1: 1 byte at offset 234
    // tick_spacing: 2 bytes at offset 235
    // liquidity: 16 bytes (u128) at offset 237
    // sqrt_price_x64: 16 bytes (u128) at offset 253
    // tick_current: 4 bytes (i32) at offset 269
    // ... more fields
    // total_fees_token_0: 8 bytes (u64) at offset 453
    // total_fees_token_1: 8 bytes (u64) at offset 461

    const liquidityBytes = data.slice(237, 253);
    const sqrtPriceBytes = data.slice(253, 269);
    const tickBytes = data.slice(269, 273);
    const totalFeesToken0Bytes = data.slice(453, 461);
    const totalFeesToken1Bytes = data.slice(461, 469);

    // Read u128 as two u64s (little-endian)
    const liquidityLow = new DataView(
      liquidityBytes.buffer,
      liquidityBytes.byteOffset,
      8
    ).getBigUint64(0, true);
    const liquidityHigh = new DataView(
      liquidityBytes.buffer,
      liquidityBytes.byteOffset + 8,
      8
    ).getBigUint64(0, true);
    const liquidity = liquidityLow + (liquidityHigh << BigInt(64));

    const sqrtPriceLow = new DataView(
      sqrtPriceBytes.buffer,
      sqrtPriceBytes.byteOffset,
      8
    ).getBigUint64(0, true);
    const sqrtPriceHigh = new DataView(
      sqrtPriceBytes.buffer,
      sqrtPriceBytes.byteOffset + 8,
      8
    ).getBigUint64(0, true);
    const sqrtPriceX64 = sqrtPriceLow + (sqrtPriceHigh << BigInt(64));

    const tickCurrent = new DataView(
      tickBytes.buffer,
      tickBytes.byteOffset,
      4
    ).getInt32(0, true);

    const totalFeesToken0 = new DataView(
      totalFeesToken0Bytes.buffer,
      totalFeesToken0Bytes.byteOffset,
      8
    ).getBigUint64(0, true);

    const totalFeesToken1 = new DataView(
      totalFeesToken1Bytes.buffer,
      totalFeesToken1Bytes.byteOffset,
      8
    ).getBigUint64(0, true);

    return {
      liquidity,
      sqrtPriceX64,
      tickCurrent,
      totalFeesToken0,
      totalFeesToken1,
    };
  } catch (err) {
    log.error("Failed to get pool state", {
      pool_id: poolId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

serve(async (req) => {
  const startTime = Date.now();

  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    // Create Supabase client
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // Create Solana connection
    const rpcUrl =
      Deno.env.get("SOLANA_RPC_URL") || "https://mainnet-rpc.solayer.org";

    log.info("Starting snapshot run", { rpc_url: rpcUrl });

    const connection = new Connection(rpcUrl, "confirmed");

    // Fetch all pools
    const { data: pools, error: poolsError } = await supabase
      .from("pools")
      .select(
        "pool_id, token_mint_0, token_mint_1, token_vault_0, token_vault_1, mint_decimals_0, mint_decimals_1"
      );

    if (poolsError) {
      log.error("Failed to fetch pools", { error: poolsError.message });
      return new Response(JSON.stringify({ error: "Failed to fetch pools" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (!pools || pools.length === 0) {
      log.info("No pools to snapshot");
      return new Response(
        JSON.stringify({ message: "No pools to snapshot", processed: 0 }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    log.info(`Found ${pools.length} pools to snapshot`);

    // Collect all unique token mints for price fetching
    const allMints = pools.flatMap((p: Pool) => [
      p.token_mint_0,
      p.token_mint_1,
    ]);
    const prices = await fetchTokenPrices(allMints);

    const results = {
      processed: 0,
      skipped: 0,
      errors: [] as string[],
      snapshots: [] as {
        pool_id: string;
        tvl_usd: number;
        volume_24h: number;
        fees_24h: number;
      }[],
    };

    // Process each pool
    for (const pool of pools as Pool[]) {
      try {
        // Get pool state from chain
        const poolState = await getPoolState(connection, pool.pool_id);

        if (!poolState) {
          log.error("Failed to get pool state", { pool_id: pool.pool_id });
          results.errors.push(`${pool.pool_id}: Failed to get pool state`);
          continue;
        }

        // Get vault balances
        const [balance0, balance1] = await Promise.all([
          getTokenBalance(connection, pool.token_vault_0),
          getTokenBalance(connection, pool.token_vault_1),
        ]);

        // Get prices
        const price0 = prices[pool.token_mint_0] || 0;
        const price1 = prices[pool.token_mint_1] || 0;

        // Calculate TVL
        const amount0 = Number(balance0) / Math.pow(10, pool.mint_decimals_0);
        const amount1 = Number(balance1) / Math.pow(10, pool.mint_decimals_1);

        const tvl0 = amount0 * price0;
        const tvl1 = amount1 * price1;
        const tvlUsd = tvl0 + tvl1;

        // Get 24h volume and fees from confirmed actions
        const { data: volumeData } = await supabase
          .from("actions")
          .select("amount_usd")
          .eq("pool_id", pool.pool_id)
          .eq("action_type", "swap")
          .eq("status", "confirmed")
          .gte(
            "block_time",
            new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
          );

        const volume24h =
          volumeData?.reduce((sum: number, a: { amount_usd: number | null }) => sum + (a.amount_usd || 0), 0) || 0;
        const fees24h = volume24h * 0.003; // 0.3% fee

        // Insert snapshot with pool state data
        const { error: insertError } = await supabase
          .from("pool_snapshots")
          .insert({
            pool_id: pool.pool_id,
            liquidity: poolState.liquidity.toString(),
            sqrt_price_x64: poolState.sqrtPriceX64.toString(),
            tick: poolState.tickCurrent,
            total_fees_token_0: poolState.totalFeesToken0.toString(),
            total_fees_token_1: poolState.totalFeesToken1.toString(),
            tvl_usd: tvlUsd,
            volume_24h_usd: volume24h,
            fees_24h_usd: fees24h,
          });

        if (insertError) {
          log.error("Failed to insert snapshot", {
            pool_id: pool.pool_id,
            error: insertError.message,
          });
          results.errors.push(`${pool.pool_id}: ${insertError.message}`);
          continue;
        }

        log.info("Snapshot created", {
          pool_id: pool.pool_id,
          liquidity: poolState.liquidity.toString(),
          tick: poolState.tickCurrent,
          tvl_usd: tvlUsd.toFixed(2),
          volume_24h: volume24h.toFixed(2),
          fees_24h: fees24h.toFixed(2),
          balance_0: amount0.toFixed(6),
          balance_1: amount1.toFixed(6),
          price_0: price0,
          price_1: price1,
        });

        results.snapshots.push({
          pool_id: pool.pool_id,
          tvl_usd: tvlUsd,
          volume_24h: volume24h,
          fees_24h: fees24h,
        });

        results.processed++;
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        log.error("Error processing pool", {
          pool_id: pool.pool_id,
          error: errorMessage,
        });
        results.errors.push(`${pool.pool_id}: ${errorMessage}`);
      }
    }

    const totalDuration = Date.now() - startTime;
    log.info("Snapshot run complete", {
      processed: results.processed,
      skipped: results.skipped,
      errors_count: results.errors.length,
      duration_ms: totalDuration,
    });

    return new Response(
      JSON.stringify({
        message: "Snapshot complete",
        processed: results.processed,
        errors: results.errors,
        snapshots: results.snapshots,
        duration_ms: totalDuration,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  } catch (err) {
    const totalDuration = Date.now() - startTime;
    const errorMessage = err instanceof Error ? err.message : String(err);
    const errorStack = err instanceof Error ? err.stack : undefined;

    log.error("Unexpected error", {
      error: errorMessage,
      stack: errorStack,
      duration_ms: totalDuration,
    });

    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
