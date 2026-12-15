import { fetchJson, HttpError, normalizeAddress, TtlCache, type Ctx } from "./core.ts";
import { TOKENS } from "./tokens.ts";

// Symbol (or name) to contract address on one EVM chain, for symbols outside our own checked table.
// Order: our table (each entry verified on-chain) -> the Uniswap default token list -> CoinGecko's coin list
// with platform addresses. A symbol that maps to two different contracts on that chain is refused, not guessed.
// Callers still read the contract's own symbol() on-chain and refuse a mismatch (see `checkSymbol`).

const UNISWAP = "https://tokens.uniswap.org";
const COINGECKO = "https://api.coingecko.com/api/v3/coins/list?include_platform=true";

/** our chain key -> CoinGecko platform id */
const CG_PLATFORM: Record<string, string> = {
  ethereum: "ethereum", base: "base", arbitrum: "arbitrum-one", optimism: "optimistic-ethereum", polygon: "polygon-pos",
  bsc: "binance-smart-chain", avalanche: "avalanche", gnosis: "xdai", linea: "linea", scroll: "scroll", zksync: "zksync",
  celo: "celo", mantle: "mantle",
};

export interface Resolved {
  address: string;
  via: "table" | "uniswap" | "coingecko";
  /** true when the input matched the token's name, not its symbol ("Gate" -> GT) */
  byName: boolean;
}

export function createTokenList(ctx: Ctx) {
  const lists = new TtlCache<any>(6 * 3600_000, ctx.now);

  async function load(key: string, url: string): Promise<any | null> {
    const hit = lists.get(key);
    if (hit) return hit;
    try {
      const r = await fetchJson({ ...ctx, timeoutMs: Math.max(ctx.timeoutMs, 20_000) }, url);
      if (r.status !== 200 || !r.json) return null;
      lists.set(key, r.json);
      return r.json;
    } catch {
      return null;
    }
  }

  const one = (addrs: string[]): string | null | "ambiguous" => {
    const u = [...new Set(addrs.map((a) => a.toLowerCase()))];
    return u.length === 1 ? u[0]! : u.length > 1 ? "ambiguous" : null;
  };

  return async function resolve(chainKey: string, chainId: number, raw: string): Promise<Resolved | null> {
    const sym = raw.trim().toUpperCase();
    const own = TOKENS[chainKey]?.[sym];
    if (own) return { address: own, via: "table", byName: false };

    const uni = await load("uniswap", UNISWAP);
    if (Array.isArray(uni?.tokens)) {
      const a = one(uni.tokens.filter((t: any) => t.chainId === chainId && String(t.symbol).toUpperCase() === sym).map((t: any) => t.address));
      if (a === "ambiguous") throw new HttpError(409, "ambiguous_token_symbol", { token: raw, chain: chainKey, detail: "give the contract address" });
      if (a) return { address: normalizeAddress(a), via: "uniswap", byName: false };
    }

    const platform = CG_PLATFORM[chainKey];
    const cg = platform ? await load("coingecko", COINGECKO) : null;
    if (Array.isArray(cg)) {
      const on = cg.filter((c: any) => typeof c?.platforms?.[platform!] === "string" && /^0x[0-9a-fA-F]{40}$/.test(c.platforms[platform!]));
      const bySym = one(on.filter((c: any) => String(c.symbol).toUpperCase() === sym).map((c: any) => c.platforms[platform!]));
      if (bySym === "ambiguous") throw new HttpError(409, "ambiguous_token_symbol", { token: raw, chain: chainKey, detail: "give the contract address" });
      if (bySym) return { address: normalizeAddress(bySym), via: "coingecko", byName: false };
      const lname = raw.trim().toLowerCase();
      const byName = one(on.filter((c: any) => String(c.name).toLowerCase() === lname).map((c: any) => c.platforms[platform!]));
      if (byName === "ambiguous") throw new HttpError(409, "ambiguous_token_name", { token: raw, chain: chainKey, detail: "give the contract address" });
      if (byName) return { address: normalizeAddress(byName), via: "coingecko", byName: true };
    }
    return null;
  };
}

/** A list match must be confirmed by the contract itself: its on-chain symbol() must equal the symbol asked for. */
export function checkSymbol(asked: string, r: Resolved, onchainSymbol: string | undefined): void {
  if (r.via === "table" || r.byName) return;
  if ((onchainSymbol ?? "").trim().toUpperCase() !== asked.trim().toUpperCase()) {
    throw new HttpError(409, "token_symbol_mismatch", { asked, contract: r.address, onchain_symbol: onchainSymbol ?? null });
  }
}
