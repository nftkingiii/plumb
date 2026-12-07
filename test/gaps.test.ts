import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import type { Ctx } from "../src/core.ts";
import { parseCurrency } from "../src/fx.ts";

// Small hand-built upstream answers (shapes copied from the live APIs on 2026-12-07) for the four gap endpoints.
function ctxWith(routes: Record<string, unknown>): Ctx {
  return {
    fetch: async (url: string) => {
      const key = Object.keys(routes).find((k) => url.startsWith(k));
      if (!key) return new Response("not found", { status: 404 });
      const v = routes[key];
      if (v instanceof Response) return v;
      return new Response(JSON.stringify(v), { status: 200 });
    },
    now: () => Date.parse("2026-12-07T05:00:00Z"),
    sleep: async () => {},
    timeoutMs: 1000,
  };
}

const fxFeeds = (cb: number, er: number, fz: number) => ({
  "https://api.coinbase.com": { data: { rates: { SEK: String(cb) } } },
  "https://open.er-api.com": { rates: { SEK: er } },
  "https://cdn.jsdelivr.net": { usd: { sek: fz } },
});

test("currency parsing accepts codes, pairs in either order and names, and refuses non-USD pairs", () => {
  assert.equal(parseCurrency("SEK"), "SEK");
  assert.equal(parseCurrency("usd/sek"), "SEK");
  assert.equal(parseCurrency("SEK/USD"), "SEK");
  assert.equal(parseCurrency("Swedish krona"), "SEK");
  assert.throws(() => parseCurrency("EUR/SEK"));
  assert.throws(() => parseCurrency("banana"));
});

test("fx answers the median of agreeing feeds", async () => {
  const r = await createApp(ctxWith(fxFeeds(10.3884, 10.378, 10.3711)))("/fx", new URLSearchParams("currency=SEK"));
  assert.equal(r.status, 200);
  assert.equal(r.body.rate, 10.378);
  assert.equal(r.body.pair, "USD/SEK");
});

test("fx refuses when feeds disagree by more than 0.5%", async () => {
  const r = await createApp(ctxWith(fxFeeds(10.9, 10.378, 10.3711)))("/fx", new URLSearchParams("currency=SEK"));
  assert.equal(r.status, 502);
  assert.equal(r.body.error, "fx_sources_disagree");
});

test("fx refuses with fewer than two feeds", async () => {
  const feeds: Record<string, unknown> = fxFeeds(10.38, 10.378, 10.3711);
  delete feeds["https://open.er-api.com"];
  delete feeds["https://cdn.jsdelivr.net"];
  const r = await createApp(ctxWith(feeds))("/fx", new URLSearchParams("currency=SEK"));
  assert.equal(r.status, 503);
});

const pools = {
  data: [
    { chain: "Base", project: "aave-v3", symbol: "USDC", tvlUsd: 34905373, apyBase: 3.04493, apyReward: null, apy: 3.04493, poolMeta: null, pool: "v3" },
    { chain: "Base", project: "aave-v4", symbol: "USDC", tvlUsd: 2500851, apyBase: 2.3853, apyReward: 2.3886, apy: 4.7739, poolMeta: null, pool: "v4" },
    { chain: "Ethereum", project: "aave-v3", symbol: "USDC", tvlUsd: 50537777, apyBase: 3.43, apyReward: 2.03, apy: 5.46, poolMeta: "Umbrella", pool: "umb" },
    { chain: "Ethereum", project: "aave-v3", symbol: "USDC", tvlUsd: 466710156, apyBase: 3.43207, apyReward: null, apy: 3.43207, poolMeta: null, pool: "main" },
    { chain: "Ethereum", project: "aavegotchi", symbol: "USDC", tvlUsd: 1, apy: 9, poolMeta: null, pool: "x" },
  ],
};

test("yield takes the project's main, deepest market", async () => {
  const app = createApp(ctxWith({ "https://yields.llama.fi/pools": pools }));
  const r = await app("/yield", new URLSearchParams("project=aave-v3&symbol=USDC&chain=ethereum"));
  assert.equal(r.status, 200);
  assert.equal(r.body.pool_id, "main");
  assert.equal(r.body.supply_apy, 3.4321);
});

test("a family name spans versions and the deepest pool wins", async () => {
  const app = createApp(ctxWith({ "https://yields.llama.fi/pools": pools }));
  const r = await app("/yield", new URLSearchParams("project=Aave&symbol=USDC&chain=Base"));
  assert.equal(r.status, 200);
  assert.equal(r.body.project, "aave-v3");
});

test("a prefix shared by two different projects is refused", async () => {
  const app = createApp(ctxWith({ "https://yields.llama.fi/pools": pools }));
  const r = await app("/yield", new URLSearchParams("project=aave&symbol=USDC&chain=Ethereum"));
  assert.equal(r.status, 409);
});

const protocols = [
  { name: "Aave V3", slug: "aave-v3", parentProtocol: "parent#aave", chainTvls: { Ethereum: 10e9, Base: 3e8, borrowed: 5e9, "Ethereum-borrowed": 4e9 } },
  { name: "Aave V2", slug: "aave-v2", parentProtocol: "parent#aave", chainTvls: { Ethereum: 1e8 } },
  { name: "Uniswap V3", slug: "uniswap-v3", parentProtocol: "parent#uniswap", chainTvls: { Ethereum: 2e9 } },
];
const chains = [{ name: "Base", tvl: 3689869555, gecko_id: "base" }];

test("tvl resolves a protocol, a parent protocol and a chain, without non-chain keys", async () => {
  const app = createApp(ctxWith({ "https://api.llama.fi/protocols": protocols, "https://api.llama.fi/v2/chains": chains, "https://api.llama.fi/tvl/aave-v3": 12756156726, "https://api.llama.fi/tvl/aave": 13996847224 }));
  const a = await app("/tvl", new URLSearchParams("protocol=aave-v3"));
  assert.equal(a.body.tvl_usd, 12756156726);
  assert.deepEqual(a.body.chain_tvl_usd, { Ethereum: 1e10, Base: 3e8 });
  const b = await app("/tvl", new URLSearchParams("protocol=Aave"));
  assert.equal(b.body.kind, "parent_protocol");
  assert.equal(b.body.tvl_usd, 13996847224);
  const c = await app("/tvl", new URLSearchParams("protocol=Base"));
  assert.equal(c.body.kind, "chain");
  const d = await app("/tvl", new URLSearchParams("protocol=nonexistent"));
  assert.equal(d.status, 404);
});

test("holders reads Blockscout with Ethplorer beside it, and refuses other chains", async () => {
  const app = createApp(
    ctxWith({
      "https://eth.blockscout.com/api/v2/tokens/0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48": { symbol: "USDC", holders_count: "9632552" },
      "https://api.ethplorer.io/getTokenInfo/0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48": { holdersCount: 9240359 },
    }),
  );
  const r = await app("/holders", new URLSearchParams("token=USDC&chain=ethereum"));
  assert.equal(r.status, 200);
  assert.equal(r.body.holders_count, 9632552);
  assert.equal((r.body.cross_check as any).holders_count, 9240359);
  const b = await app("/holders", new URLSearchParams("token=USDC&chain=base"));
  assert.equal(b.status, 400);
});
