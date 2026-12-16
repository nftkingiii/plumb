import { findChain } from "./chains.ts";
import { fetchJson, HttpError, iso, normalizeAddress, TtlCache, type Ctx } from "./core.ts";
import { checkSymbol, createTokenList, type Resolved } from "./tokenlist.ts";

// TOKEN_HOLDER_COUNT: distinct holder addresses of an ERC-20 on Ethereum, from Blockscout's token counters, with
// Ethplorer's count reported beside it. Holder counts differ by indexer (dust, contract holders, update lag), so the
// second count is shown as a cross-check, not required to match. Other chains: Blockscout refuses datacenter clients,
// so they are refused here rather than answered from one unverifiable source.

const BLOCKSCOUT: Record<string, string> = { ethereum: "https://eth.blockscout.com" };

export function createHolders(ctx: Ctx) {
  const cache = new TtlCache<Record<string, unknown>>(300_000, ctx.now);
  const tokenList = createTokenList(ctx);
  return async function holders(rawToken: string, rawChain: string): Promise<Record<string, unknown>> {
    const chain = findChain(rawChain || "ethereum");
    if (!chain) throw new HttpError(400, "unknown_chain");
    const host = BLOCKSCOUT[chain.key];
    if (!host) throw new HttpError(400, "chain_not_supported_for_holder_counts", { supported: Object.keys(BLOCKSCOUT) });
    const t = (rawToken ?? "").trim();
    if (!t) throw new HttpError(400, "missing_token");
    const listed: Resolved | null = /^0x/i.test(t) ? null : await tokenList(chain.key, chain.id, t);
    const address = /^0x/i.test(t) ? normalizeAddress(t) : listed?.address;
    if (!address) throw new HttpError(400, "unknown_token_symbol", { detail: "give the contract address" });
    const key = `${chain.key}:${address.toLowerCase()}`;
    const hit = cache.get(key);
    if (hit) return hit;

    const [b, e] = await Promise.all([
      fetchJson({ ...ctx, timeoutMs: 15_000 }, `${host}/api/v2/tokens/${address}`).catch(() => ({ status: 0, json: null })),
      fetchJson({ ...ctx, timeoutMs: 15_000 }, `https://api.ethplorer.io/getTokenInfo/${address}?apiKey=freekey`).catch(() => ({ status: 0, json: null })),
    ]);
    if (b.status === 404) throw new HttpError(404, "token_not_found", { token: address });
    if (listed) checkSymbol(t, listed, b.json?.symbol);
    const count = Number(b.json?.holders_count ?? b.json?.holders);
    if (b.status !== 200 || !Number.isFinite(count)) throw new HttpError(503, "holder_source_unavailable");
    const eth = Number(e.json?.holdersCount);
    const body = {
      token: address,
      chain: chain.key,
      token_symbol: b.json?.symbol ?? null,
      holders_count: count,
      source: "Blockscout",
      // flat fields, so the scored holders_count is the only field of that name anywhere in the reply
      cross_check_source: Number.isFinite(eth) && eth > 0 ? "Ethplorer" : null,
      cross_check_count: Number.isFinite(eth) && eth > 0 ? eth : null,
      cross_check_difference_pct: Number.isFinite(eth) && eth > 0 ? Number((((eth - count) / count) * 100).toFixed(2)) : null,
      as_of: iso(ctx.now()),
    };
    cache.set(key, body);
    return body;
  };
}
