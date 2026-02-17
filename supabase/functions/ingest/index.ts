import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

// Validation helpers
const isValidSignature = (sig: string): boolean =>
  typeof sig === "string" && sig.length === 88;

const isValidPubkey = (key: string): boolean =>
  typeof key === "string" && key.length >= 32 && key.length <= 44;

const VALID_ACTION_TYPES = [
  "swap",
  "increase_liquidity",
  "decrease_liquidity",
  "collect_fee",
  "collect_reward",
] as const;

type ActionType = (typeof VALID_ACTION_TYPES)[number];

interface IngestRequest {
  signature: string;
  pool_id: string;
  signer: string;
  action_type: ActionType;
  amount_0: string;
  amount_1: string;
  amount_usd?: number;
}

// Logger helper
const log = {
  info: (msg: string, data?: Record<string, unknown>) => {
    console.log(`[INGEST] ${msg}`, data ? JSON.stringify(data) : "");
  },
  error: (msg: string, data?: Record<string, unknown>) => {
    console.error(`[INGEST] ERROR: ${msg}`, data ? JSON.stringify(data) : "");
  },
  warn: (msg: string, data?: Record<string, unknown>) => {
    console.warn(`[INGEST] WARN: ${msg}`, data ? JSON.stringify(data) : "");
  },
};

serve(async (req) => {
  const startTime = Date.now();

  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    // Only accept POST
    if (req.method !== "POST") {
      log.warn("Method not allowed", { method: req.method });
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Parse request body
    const body: IngestRequest = await req.json();

    log.info("Received ingest request", {
      signature: body.signature?.slice(0, 20) + "...",
      pool_id: body.pool_id,
      signer: body.signer,
      action_type: body.action_type,
      amount_0: body.amount_0,
      amount_1: body.amount_1,
    });

    // Validate required fields
    if (!body.signature || !isValidSignature(body.signature)) {
      log.warn("Invalid signature format", {
        signature: body.signature,
        length: body.signature?.length,
      });
      return new Response(
        JSON.stringify({
          error: "Invalid signature format (expected 88 chars)",
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    if (!body.pool_id || !isValidPubkey(body.pool_id)) {
      log.warn("Invalid pool_id format", { pool_id: body.pool_id });
      return new Response(JSON.stringify({ error: "Invalid pool_id format" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (!body.signer || !isValidPubkey(body.signer)) {
      log.warn("Invalid signer format", { signer: body.signer });
      return new Response(JSON.stringify({ error: "Invalid signer format" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (!body.action_type || !VALID_ACTION_TYPES.includes(body.action_type)) {
      log.warn("Invalid action_type", { action_type: body.action_type });
      return new Response(
        JSON.stringify({
          error: `Invalid action_type. Must be one of: ${VALID_ACTION_TYPES.join(", ")}`,
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Parse amounts
    const amount0 = BigInt(body.amount_0 || "0");
    const amount1 = BigInt(body.amount_1 || "0");

    // Create Supabase client with service role
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // Insert action record
    const { data, error } = await supabase
      .from("actions")
      .insert({
        signature: body.signature,
        pool_id: body.pool_id,
        signer: body.signer,
        action_type: body.action_type,
        amount_0: amount0.toString(),
        amount_1: amount1.toString(),
        amount_usd: body.amount_usd || null,
        status: "pending",
      })
      .select("id")
      .single();

    if (error) {
      // Handle duplicate signature
      if (error.code === "23505") {
        log.warn("Duplicate transaction", { signature: body.signature });
        return new Response(
          JSON.stringify({ error: "Transaction already indexed" }),
          {
            status: 409,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      log.error("Database insert failed", {
        error: error.message,
        code: error.code,
      });
      return new Response(
        JSON.stringify({ error: "Failed to index transaction" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const duration = Date.now() - startTime;
    log.info("Successfully indexed transaction", {
      id: data.id,
      signature: body.signature.slice(0, 20) + "...",
      action_type: body.action_type,
      duration_ms: duration,
    });

    return new Response(
      JSON.stringify({
        success: true,
        id: data.id,
        status: "pending",
      }),
      {
        status: 201,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (err) {
    const duration = Date.now() - startTime;
    log.error("Unexpected error", {
      error: err.message,
      stack: err.stack,
      duration_ms: duration,
    });
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
