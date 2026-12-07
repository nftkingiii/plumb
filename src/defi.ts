import { fetchJson, HttpError, iso, TtlCache, type Ctx } from "./core.ts";

// TVL and lending/staking yields from DefiLlama's public API. Names are matched exactly (case and punctuation
// ignored) against DefiLlama's own protocol, chain and project names; anything ambiguous is refused, not guessed.

const LLAMA = "https://api.llama.fi";
const YIELDS = "https://yields.llama.fi/pools";
const NOT_CHAINS = new Set(["borrowed", "staking", "pool2", "vesting", "offers", "treasury", "doublecounted", "liquidstaking", "dcandlsoverlap"]);
const isChainKey = (k: string) => !k.includes("-") && !NOT_CHAINS.has(k.toLowerCase());
const norm = (s: string) => (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");

const CHAIN_ALIAS: Record<string, string> = {
  eth: "ethereum", mainnet: "ethereum", arb: "arbitrum", arbitrumone: "arbitrum", op: "optimism", matic: "polygon",
  bnb: "bsc", bnbchain: "bsc", binancesmartchain: "bsc", avax: "avalanche", avalanchecchain: "avalanche", sol: "solana",
};
export const chainKey = (s: string) => {
  const n = norm(s);
  return CHAIN_ALIAS[n] ?? n;
};

export function createDefi(ctx: Ctx) {
  const lists = new TtlCache<any>(600_000, ctx.now);
  const out = new TtlCache<Record<string, unknown>>(120_000, ctx.now);

  async function list(key: string, url: string): Promise<any> {
    const hit = lists.get(key);
    if (hit) return hit;
    const r = await fetchJson({ ...ctx, timeoutMs: Math.max(ctx.timeoutMs, 20_000) }, url);
    if (r.status !== 200 || !r.json) throw new HttpError(503, "defillama_unavailable");
    lists.set(key, r.json);
    return r.json;
  }

  /** TVL_LOOKUP: a protocol (or parent protocol such as "Aave"), or a whole chain ("Base"). */
  async function tvl(raw: string): Promise<Record<string, unknown>> {
    const q = (raw ?? "").trim();
    if (!q) throw new HttpError(400, "missing_protocol");
    const cached = out.get("tvl:" + norm(q));
    if (cached) return cached;
    const protocols: any[] = await list("protocols", `${LLAMA}/protocols`);
    const chains: any[] = await list("chains", `${LLAMA}/v2/chains`);
    const nq = norm(q);
    const byProto = protocols.filter((p) => norm(p.name) === nq || norm(p.slug) === nq);
    const parentHits = protocols.filter((p) => typeof p.parentProtocol === "string" && norm(p.parentProtocol.replace(/^parent#/, "")) === nq);
    const chain = chains.find((c) => norm(c.name) === chainKey(q) || norm(c.gecko_id ?? "") === nq);
    let body: Record<string, unknown>;
    if (byProto.length === 1) {
      const p = byProto[0];
      const r = await fetchJson({ ...ctx, timeoutMs: 15_000 }, `${LLAMA}/tvl/${p.slug}`);
      const v = Number(r.json);
      if (r.status !== 200 || !Number.isFinite(v)) throw new HttpError(503, "defillama_unavailable");
      const chainTvls = Object.fromEntries(Object.entries(p.chainTvls ?? {}).filter(([k, x]) => isChainKey(k) && typeof x === "number").map(([k, x]) => [k, Math.round(x as number)]));
      body = { protocol_or_chain: p.name, kind: "protocol", slug: p.slug, tvl_usd: Math.round(v), chain_tvl_usd: chainTvls };
    } else if (byProto.length === 0 && parentHits.length > 0) {
      const slug = parentHits[0].parentProtocol.replace(/^parent#/, "");
      const r = await fetchJson({ ...ctx, timeoutMs: 15_000 }, `${LLAMA}/tvl/${slug}`);
      const v = Number(r.json);
      if (r.status !== 200 || !Number.isFinite(v)) throw new HttpError(503, "defillama_unavailable");
      const chainTvls: Record<string, number> = {};
      for (const p of parentHits) for (const [k, x] of Object.entries(p.chainTvls ?? {})) if (isChainKey(k) && typeof x === "number") chainTvls[k] = Math.round((chainTvls[k] ?? 0) + x);
      body = { protocol_or_chain: q, kind: "parent_protocol", slug, versions: parentHits.map((p) => p.name), tvl_usd: Math.round(v), chain_tvl_usd: chainTvls };
    } else if (byProto.length === 0 && chain) {
      body = { protocol_or_chain: chain.name, kind: "chain", tvl_usd: Math.round(chain.tvl), chain_tvl_usd: { [chain.name]: Math.round(chain.tvl) } };
    } else if (byProto.length > 1) {
      throw new HttpError(409, "ambiguous_protocol", { candidates: byProto.slice(0, 10).map((p) => p.name) });
    } else throw new HttpError(404, "unknown_protocol", { protocol: q });
    body.source = "DefiLlama";
    body.as_of = iso(ctx.now());
    out.set("tvl:" + nq, body);
    return body;
  }

  /** CRYPTO_YIELD_RATE: the APY of one asset in one project on one chain (the deepest matching pool). */
  async function yieldRate(project: string, symbol: string, chain: string): Promise<Record<string, unknown>> {
    if (!project?.trim() || !symbol?.trim() || !chain?.trim()) throw new HttpError(400, "missing_params", { need: ["project", "symbol", "chain"] });
    const key = `y:${norm(project)}:${norm(symbol)}:${chainKey(chain)}`;
    const cached = out.get(key);
    if (cached) return cached;
    const data: any[] = (await list("pools", YIELDS))?.data;
    if (!Array.isArray(data)) throw new HttpError(503, "defillama_unavailable");
    const np = norm(project), ns = norm(symbol), nc = chainKey(chain);
    // "Aave" matches aave-v3 and aave-v2; prefer an exact project slug when there is one.
    let pools = data.filter((p) => norm(p.symbol) === ns && chainKey(p.chain) === nc && norm(p.project) === np);
    if (!pools.length) {
      const fam = data.filter((p) => norm(p.symbol) === ns && chainKey(p.chain) === nc && norm(p.project).startsWith(np));
      const projects = [...new Set(fam.map((p) => p.project as string))];
      // a family name ("Aave") spans versions (aave-v2, aave-v3, aave-v4); every version of one family is allowed and
      // the deepest main market wins below. Different families sharing a prefix are refused.
      const fams = new Set(projects.map((x) => x.replace(/-v\d+$/, "")));
      if (fams.size > 1) throw new HttpError(409, "ambiguous_project", { candidates: projects });
      pools = fam;
    }
    if (!pools.length) throw new HttpError(404, "no_matching_pool", { project, symbol, chain });
    // the project's main market: no pool label (poolMeta) first, then the deepest pool
    pools.sort((a, b) => Number(!!a.poolMeta) - Number(!!b.poolMeta) || (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0));
    const p = pools[0];
    if (typeof p.apy !== "number") throw new HttpError(404, "apy_not_published", { project: p.project, symbol: p.symbol, chain: p.chain });
    const body = {
      project: p.project,
      symbol: p.symbol,
      chain: p.chain,
      supply_apy: Number(p.apy.toFixed(4)),
      apy_base: typeof p.apyBase === "number" ? Number(p.apyBase.toFixed(4)) : null,
      apy_reward: typeof p.apyReward === "number" ? Number(p.apyReward.toFixed(4)) : null,
      pool_tvl_usd: Math.round(p.tvlUsd ?? 0),
      pool_id: p.pool,
      other_pools: pools.length - 1,
      unit: "percent per year",
      source: "DefiLlama yields",
      as_of: iso(ctx.now()),
    };
    out.set(key, body);
    return body;
  }

  return { tvl, yieldRate };
}
