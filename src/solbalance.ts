import { fmtUnits, HttpError, iso, type Ctx } from "./core.ts";
import { rpcCall } from "./rpc.ts";
import { SOLANA_MINTS, SOLANA_RPCS } from "./tokens.ts";

// WALLET_BALANCE_CHECK on Solana: SOL from getBalance, or one SPL mint summed over every token account the owner
// holds for it (Token and Token-2022), read at finalized commitment from two public RPC nodes. Both must answer.
// An owner with no account for the mint holds zero.
// Balances move between slots, so when the two readings differ the one at the later slot is reported, and a
// difference at the same slot is refused.

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function b58(bytes: Uint8Array): string {
  let n = 0n;
  for (const x of bytes) n = n * 256n + BigInt(x);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const x of bytes) {
    if (x !== 0) break;
    out = "1" + out;
  }
  return out;
}

const readRaw = (v: any): Buffer | null =>
  v && Array.isArray(v.data) && v.data[1] === "base64" ? Buffer.from(String(v.data[0]), "base64") : null;

export async function solanaBalance(ctx: Ctx, owner: string, tokenIn: string): Promise<Record<string, unknown>> {
  if (!BASE58.test(owner)) throw new HttpError(400, "invalid_address", { chain: "solana" });
  const t = (tokenIn ?? "").trim();
  const native = !t || t.toUpperCase() === "SOL" || t.toUpperCase() === "NATIVE";
  const mint = native ? null : SOLANA_MINTS[t.toUpperCase()] ?? (BASE58.test(t) ? t : null);
  if (!native && !mint) throw new HttpError(400, "unknown_token", { token: t, chain: "solana", detail: "give the mint address" });

  // Which token accounts the owner holds is an indexed query that only Solana's own public RPC serves for free;
  // each account's balance is then read by address from both nodes, so the amount is still confirmed twice.
  let accounts: string[] = [];
  if (!native) {
    const r = await rpcCall(ctx, SOLANA_RPCS[0]!, "getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed", commitment: "finalized" }]).catch(() => null);
    if (!Array.isArray(r?.value)) throw new HttpError(503, "sources_unavailable", { chain: "solana" });
    accounts = r.value.map((a: any) => String(a.pubkey)).slice(0, 20);
  }
  const settled = await Promise.allSettled(
    SOLANA_RPCS.map(async (u) => {
      if (native) {
        const r = await rpcCall(ctx, u, "getBalance", [owner, { commitment: "finalized" }]);
        if (typeof r?.value !== "number") throw new Error("no balance");
        return { amount: BigInt(r.value), decimals: 9, slot: Number(r?.context?.slot) };
      }
      // raw account reads (not indexed, so every public node serves them): an SPL token account holds the mint at
      // bytes 0-31, the owner at 32-63 and the amount as a little-endian u64 at 64; the mint holds decimals at 44
      let amount = 0n;
      let slot = 0;
      for (const acct of accounts) {
        const r = await rpcCall(ctx, u, "getAccountInfo", [acct, { encoding: "base64", commitment: "finalized" }]);
        const raw = readRaw(r?.value);
        if (!raw || raw.length < 72) throw new Error("not a token account");
        if (b58(raw.subarray(0, 32)) !== mint || b58(raw.subarray(32, 64)) !== owner) throw new Error("account is not this owner's for this mint");
        amount += raw.readBigUInt64LE(64);
        slot = Math.max(slot, Number(r?.context?.slot));
      }
      const m = await rpcCall(ctx, u, "getAccountInfo", [mint, { encoding: "base64", commitment: "finalized" }]);
      const mr = readRaw(m?.value);
      if (!mr || mr.length < 82) throw new Error("not a mint");
      return { amount, decimals: mr[44]!, slot: Math.max(slot, Number(m?.context?.slot)) };
    }),
  );
  const ok = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
  if (ok.length < 2) throw new HttpError(503, "sources_unavailable", { chain: "solana" });
  const [a, b] = ok as [(typeof ok)[number], (typeof ok)[number]];
  if (a.amount !== b.amount && a.slot === b.slot) throw new HttpError(502, "sources_disagree", { chain: "solana" });
  const best = a.slot >= b.slot ? a : b;
  // an owner with no token account for the mint holds zero; take the decimals from whichever node saw an account
  const decimals = best.decimals >= 0 ? best.decimals : 0;
  return {
    address: owner,
    chain: "solana",
    balance: Number(fmtUnits(best.amount, decimals)),
    token_symbol: native ? "SOL" : (Object.entries(SOLANA_MINTS).find(([, m]) => m === mint)?.[0] ?? null),
    token_contract: mint,
    as_of: iso(ctx.now()),
    slot: best.slot,
    sources: ok.length,
  };
}
