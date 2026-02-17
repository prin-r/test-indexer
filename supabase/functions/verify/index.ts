import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { Connection, PublicKey } from "https://esm.sh/@solana/web3.js@1.95.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

// CLMM Program ID
const CLMM_PROGRAM_ID = new PublicKey(
  Deno.env.get("CLMM_PROGRAM_ID") ||
    "8pQAnGbHE3y7WoBYPY8tCoNoosTNV1LPUr5YtwSMDiXg",
);

interface PendingAction {
  id: number;
  signature: string;
  pool_id: string;
  signer: string;
  action_type: string;
}

interface VerifyRequest {
  include_failed?: boolean; // Also re-verify failed transactions
  signature?: string; // Re-verify a specific transaction
}

// Logger helper
const log = {
  info: (msg: string, data?: Record<string, unknown>) => {
    console.log(`[VERIFY] ${msg}`, data ? JSON.stringify(data) : "");
  },
  error: (msg: string, data?: Record<string, unknown>) => {
    console.error(`[VERIFY] ERROR: ${msg}`, data ? JSON.stringify(data) : "");
  },
  warn: (msg: string, data?: Record<string, unknown>) => {
    console.warn(`[VERIFY] WARN: ${msg}`, data ? JSON.stringify(data) : "");
  },
  debug: (msg: string, data?: Record<string, unknown>) => {
    console.log(`[VERIFY] DEBUG: ${msg}`, data ? JSON.stringify(data) : "");
  },
};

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

    log.info("Starting verification run", {
      rpc_url: rpcUrl,
      clmm_program: CLMM_PROGRAM_ID.toBase58(),
    });

    const connection = new Connection(rpcUrl, "confirmed");

    // Parse optional request body for retry options
    let options: VerifyRequest = {};
    try {
      if (req.method === "POST") {
        const contentType = req.headers.get("content-type");
        if (contentType?.includes("application/json")) {
          options = await req.json();
        }
      }
    } catch {
      // No body or invalid JSON - use defaults
    }

    const { include_failed = false, signature } = options;

    log.info("Verification options", {
      include_failed,
      signature: signature ? signature.slice(0, 20) + "..." : undefined,
    });

    // Build query based on options
    const batchSize = 10;
    let query = supabase
      .from("actions")
      .select("id, signature, pool_id, signer, action_type");

    // If specific signature provided, fetch only that one
    if (signature) {
      query = query.eq("signature", signature);
    } else {
      // Otherwise, filter by status
      if (include_failed) {
        query = query.in("status", ["pending", "failed"]);
      } else {
        query = query.eq("status", "pending");
      }
      query = query.order("created_at", { ascending: true }).limit(batchSize);
    }

    const { data: pendingActions, error: fetchError } = await query;

    if (fetchError) {
      log.error("Failed to fetch pending actions", {
        error: fetchError.message,
        code: fetchError.code,
      });
      return new Response(
        JSON.stringify({ error: "Failed to fetch pending actions" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    if (!pendingActions || pendingActions.length === 0) {
      log.info("No pending actions to verify");
      return new Response(
        JSON.stringify({
          message: "No pending actions to verify",
          processed: 0,
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    log.info(`Found ${pendingActions.length} pending actions to verify`);

    const results = {
      confirmed: 0,
      failed: 0,
      errors: [] as string[],
    };

    // Process each pending action
    for (const action of pendingActions as PendingAction[]) {
      const actionStartTime = Date.now();
      log.debug(`Processing action`, {
        id: action.id,
        signature: action.signature.slice(0, 20) + "...",
        action_type: action.action_type,
      });

      try {
        // Fetch transaction from chain
        log.debug(`Fetching transaction from RPC`, {
          signature: action.signature.slice(0, 20) + "...",
        });

        const tx = await connection.getTransaction(action.signature, {
          maxSupportedTransactionVersion: 0,
        });

        if (!tx) {
          log.warn(`Transaction not found on-chain`, {
            id: action.id,
            signature: action.signature,
          });
          await supabase
            .from("actions")
            .update({ status: "failed" })
            .eq("id", action.id);
          results.failed++;
          results.errors.push(`${action.signature}: Transaction not found`);
          continue;
        }

        // Check if transaction was successful
        if (tx.meta?.err) {
          log.warn(`Transaction failed on-chain`, {
            id: action.id,
            signature: action.signature,
            error: tx.meta.err,
          });
          await supabase
            .from("actions")
            .update({ status: "failed" })
            .eq("id", action.id);
          results.failed++;
          results.errors.push(
            `${action.signature}: Transaction failed on-chain`,
          );
          continue;
        }

        // Verify CLMM program was invoked
        const accountKeys =
          tx.transaction.message.staticAccountKeys ||
          (tx.transaction.message as any).accountKeys;

        const programInvoked = accountKeys.some((key: PublicKey) =>
          key.equals(CLMM_PROGRAM_ID),
        );

        if (!programInvoked) {
          log.warn(`CLMM program not invoked`, {
            id: action.id,
            signature: action.signature,
            expected_program: CLMM_PROGRAM_ID.toBase58(),
          });
          await supabase
            .from("actions")
            .update({ status: "failed" })
            .eq("id", action.id);
          results.failed++;
          results.errors.push(`${action.signature}: CLMM program not invoked`);
          continue;
        }

        // Verify signer matches
        const signers = accountKeys.slice(
          0,
          tx.transaction.message.header?.numRequiredSignatures || 1,
        );
        const txSigners = signers.map((key: PublicKey) => key.toBase58());
        const signerMatches = txSigners.includes(action.signer);

        if (!signerMatches) {
          log.warn(`Signer mismatch`, {
            id: action.id,
            signature: action.signature,
            expected_signer: action.signer,
            tx_signers: txSigners,
          });
          await supabase
            .from("actions")
            .update({ status: "failed" })
            .eq("id", action.id);
          results.failed++;
          results.errors.push(`${action.signature}: Signer mismatch`);
          continue;
        }

        // All checks passed - mark as confirmed
        const { error: updateError } = await supabase
          .from("actions")
          .update({
            status: "confirmed",
            slot: tx.slot,
            block_time: tx.blockTime
              ? new Date(tx.blockTime * 1000).toISOString()
              : null,
          })
          .eq("id", action.id);

        if (updateError) {
          log.error(`Failed to update action status`, {
            id: action.id,
            error: updateError.message,
          });
          results.errors.push(
            `${action.signature}: Failed to update - ${updateError.message}`,
          );
          continue;
        }

        const actionDuration = Date.now() - actionStartTime;
        log.info(`Verified and confirmed`, {
          id: action.id,
          signature: action.signature.slice(0, 20) + "...",
          slot: tx.slot,
          duration_ms: actionDuration,
        });

        results.confirmed++;
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        log.error(`Error verifying action`, {
          id: action.id,
          signature: action.signature,
          error: errorMessage,
        });
        results.errors.push(`${action.signature}: ${errorMessage}`);
      }
    }

    const totalDuration = Date.now() - startTime;
    log.info(`Verification run complete`, {
      processed: pendingActions.length,
      confirmed: results.confirmed,
      failed: results.failed,
      errors_count: results.errors.length,
      duration_ms: totalDuration,
    });

    return new Response(
      JSON.stringify({
        message: "Verification complete",
        processed: pendingActions.length,
        ...results,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (err) {
    const totalDuration = Date.now() - startTime;
    const errorMessage = err instanceof Error ? err.message : String(err);
    const errorStack = err instanceof Error ? err.stack : undefined;

    log.error(`Unexpected error`, {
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
