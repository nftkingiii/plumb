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

// ctxWith's clock is 2026-12-07T05:00Z; feeds with a date carry a fresh one unless a test says otherwise
const fxFeeds = (cb: number, er: number, fz: number, fzDate = "2026-12-06") => ({
  "https://api.coinbase.com": { data: { rates: { SEK: String(cb) } } },
  "https://open.er-api.com": { rates: { SEK: er }, time_last_update_unix: Date.parse("2026-12-07T00:02:00Z") / 1000 },
  "https://latest.currency-api.pages.dev": { date: fzDate, usd: { sek: fz } },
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

test("fx leaves out one feed that strays and answers from the agreeing ones", async () => {
  const r = await createApp(ctxWith(fxFeeds(10.9, 10.378, 10.3711)))("/fx", new URLSearchParams("currency=SEK"));
  assert.equal(r.status, 200);
  assert.equal(r.body.rate, Number(((10.378 + 10.3711) / 2).toPrecision(8)));
  assert.deepEqual(r.body.left_out, ["coinbase"]);
});

test("fx leaves out a feed whose own date is stale (the node saw this as unreachable on 2026-12-16)", async () => {
  // the stale mirror alone was 0.8% off; without the date check every request was refused
  const r = await createApp(ctxWith(fxFeeds(10.5837, 10.5409, 10.5021, "2026-12-04")))("/fx", new URLSearchParams("currency=SEK"));
  assert.equal(r.status, 200);
  assert.equal((r.body.sources as any[]).length, 2);
  assert.ok(!(r.body.sources as any[]).some((x) => x.source.startsWith("fawaz")));
});

test("fx refuses when no two feeds agree within 0.5%", async () => {
  const r = await createApp(ctxWith(fxFeeds(10.9, 10.6, 10.3)))("/fx", new URLSearchParams("currency=SEK"));
  assert.equal(r.status, 502);
  assert.equal(r.body.error, "fx_sources_disagree");
});

test("fx refuses with fewer than two feeds", async () => {
  const feeds: Record<string, unknown> = fxFeeds(10.38, 10.378, 10.3711);
  delete feeds["https://open.er-api.com"];
  delete feeds["https://latest.currency-api.pages.dev"];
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
  const app = createApp(ctxWith({ "https://api.llama.fi/protocols": protocols, "https://api.llama.fi/v2/chains": chains, "https://api.llama.fi/tvl/aave-v3": 12756156726 }));
  const a = await app("/tvl", new URLSearchParams("protocol=aave-v3"));
  assert.equal(a.body.tvl_usd, 12756156726);
  // chain_tvl_usd is the intent's single number: null when no chain is named, never a per-chain map
  assert.equal(a.body.chain_tvl_usd, null);
  assert.deepEqual(a.body.tvl_by_chain, { Ethereum: 1e10, Base: 3e8 });
  const b = await app("/tvl", new URLSearchParams("protocol=Aave"));
  assert.equal(b.body.kind, "parent_protocol");
  assert.equal(b.body.tvl_usd, 1e10 + 3e8 + 1e8); // sum of the family's members
  assert.equal(b.body.chain_tvl_usd, null);
  const c = await app("/tvl", new URLSearchParams("protocol=Base"));
  assert.equal(c.body.kind, "chain");
  const d = await app("/tvl", new URLSearchParams("protocol=nonexistent"));
  assert.equal(d.status, 404);
});

test("tvl on a named chain answers that chain's value as a number", async () => {
  const app = createApp(ctxWith({ "https://api.llama.fi/protocols": protocols, "https://api.llama.fi/v2/chains": chains, "https://api.llama.fi/tvl/aave-v3": 12756156726 }));
  const r = await app("/tvl", new URLSearchParams("protocol=Aave V3 on Base"));
  assert.equal(r.status, 200);
  assert.equal(r.body.tvl_usd, 3e8);
  assert.equal(r.body.chain_tvl_usd, 3e8);
  assert.equal(r.body.protocol_total_tvl_usd, 12756156726);
});

// Names the node actually sent on 14-15 Dec that were refused, against DefiLlama's real family layout.
const families = [
  { name: "Kamino Lend", slug: "kamino-lend", parentProtocol: "parent#kamino-finance", tvl: 869855430, chainTvls: { Solana: 869855430 } },
  { name: "Kamino Liquidity", slug: "kamino-liquidity", parentProtocol: "parent#kamino-finance", tvl: 51426770, chainTvls: { Solana: 51426770 } },
  { name: "Sky Lending", slug: "sky-lending", parentProtocol: "parent#maker", tvl: 4096928853, chainTvls: { Ethereum: 4096928853 } },
  { name: "Sky RWA", slug: "sky-rwa", parentProtocol: "parent#maker", tvl: 76130765, chainTvls: { Ethereum: 76130765 } },
  { name: "Skydrome", slug: "skydrome", tvl: 41276, chainTvls: { Scroll: 41276 } },
  { name: "Vertex Perps", slug: "vertex-perps", parentProtocol: "parent#Edge", tvl: 50, chainTvls: { Arbitrum: 50 } },
  { name: "Vertex AMM", slug: "vertex-amm", parentProtocol: "parent#Edge", tvl: 0, chainTvls: {} },
  { name: "Blitz Perps", slug: "blitz-perps", parentProtocol: "parent#Edge", tvl: 7, chainTvls: {} },
];

test("tvl answers family names the node asked for and we used to refuse", async () => {
  const app = createApp(ctxWith({ "https://api.llama.fi/protocols": families, "https://api.llama.fi/v2/chains": chains }));
  const k = await app("/tvl", new URLSearchParams("protocol=Kamino Finance"));
  assert.equal(k.status, 200);
  assert.equal(k.body.tvl_usd, 869855430 + 51426770);
  const s = await app("/tvl", new URLSearchParams("protocol=Sky"));
  assert.equal(s.status, 200);
  assert.equal(s.body.tvl_usd, 4096928853 + 76130765); // Skydrome is a different protocol, not a "Sky" product
  const v = await app("/tvl", new URLSearchParams("protocol=Vertex Protocol"));
  assert.equal(v.status, 200);
  assert.equal(v.body.tvl_usd, 50); // only the Vertex products, not Blitz in the same family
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
  assert.equal(r.body.cross_check_count, 9240359);
  assert.ok(!JSON.stringify(r.body).includes("{\"source"), "no nested object carries a second holders_count");
  const b = await app("/holders", new URLSearchParams("token=USDC&chain=base"));
  assert.equal(b.status, 400);
});

// Token symbols the node asked for on 14-15 Dec that our own table did not know.
import { checkSymbol, createTokenList } from "../src/tokenlist.ts";

const lists = {
  "https://tokens.uniswap.org": {
    tokens: [
      { chainId: 10, symbol: "WBTC", address: "0x68f180fcCe6836688e9084f035309E29Bf0A2095" },
      { chainId: 10, symbol: "WLD", address: "0xdC6fF44d5d932Cbd77B52E5612Ba0529DC6226F1" },
      { chainId: 10, symbol: "DUP", address: "0x1111111111111111111111111111111111111111" },
      { chainId: 10, symbol: "DUP", address: "0x2222222222222222222222222222222222222222" },
    ],
  },
  "https://api.coingecko.com": [
    { id: "gatechain-token", symbol: "gt", name: "Gate", platforms: { ethereum: "0xe66747a101bff2dba3697199dcce5b743b454759" } },
  ],
};

test("token symbols outside our table resolve from public lists, by symbol or exact name", async () => {
  const resolve = createTokenList(ctxWith(lists));
  assert.equal((await resolve("optimism", 10, "WBTC"))?.address, "0x68f180fcCe6836688e9084f035309E29Bf0A2095");
  assert.equal((await resolve("optimism", 10, "wld"))?.via, "uniswap");
  const gate = await resolve("ethereum", 1, "Gate");
  assert.equal(gate?.address.toLowerCase(), "0xe66747a101bff2dba3697199dcce5b743b454759");
  assert.equal(gate?.byName, true);
  assert.equal(await resolve("optimism", 10, "NOTATOKEN"), null);
});

test("a symbol listed at two contracts is refused, and a list match must agree with the contract's own symbol", async () => {
  const resolve = createTokenList(ctxWith(lists));
  await assert.rejects(resolve("optimism", 10, "DUP"), (e: any) => e.status === 409);
  const r = (await resolve("optimism", 10, "WBTC"))!;
  assert.doesNotThrow(() => checkSymbol("WBTC", r, "WBTC"));
  assert.throws(() => checkSymbol("WBTC", r, "FAKE"), (e: any) => e.status === 409);
});

test("solana balance: SPL accounts listed once, each read raw from both nodes and checked against owner and mint", async () => {
  const owner = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const acct = "2ocS3orPq3jyszjsJ4NozKWyhdotr3csDjAizmkj65aH";
  const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const decode = (s: string) => {
    let n = 0n;
    for (const c of s) n = n * 58n + BigInt(ALPHA.indexOf(c));
    const out = Buffer.alloc(32);
    for (let i = 31; i >= 0; i--) { out[i] = Number(n & 255n); n >>= 8n; }
    return out;
  };
  const tokenAcct = (who: string, amount: bigint) => {
    const b = Buffer.alloc(165);
    decode(mint).copy(b, 0);
    decode(who).copy(b, 32);
    b.writeBigUInt64LE(amount, 64);
    return b.toString("base64");
  };
  const mintAcct = () => { const b = Buffer.alloc(82); b[44] = 6; b[45] = 1; return b.toString("base64"); };
  const make = (accountOwner: string, list = true): Ctx => ({
    fetch: async (_url: string, init?: RequestInit) => {
      const { method, params } = JSON.parse(String(init?.body));
      const ctx = { slot: 100 };
      if (method === "getTokenAccountsByOwner") return Response.json({ result: list ? { context: ctx, value: [{ pubkey: acct }] } : null });
      if (method === "getAccountInfo" && params[0] === acct) return Response.json({ result: { context: ctx, value: { data: [tokenAcct(accountOwner, 1195500786n), "base64"] } } });
      if (method === "getAccountInfo" && params[0] === mint) return Response.json({ result: { context: ctx, value: { data: [mintAcct(), "base64"] } } });
      if (method === "getBalance") return Response.json({ result: { context: ctx, value: 67295815850 } });
      return Response.json({ error: { code: -1, message: "unexpected" } });
    },
    now: () => Date.parse("2026-12-15T18:00:00Z"),
    sleep: async () => {},
    timeoutMs: 1000,
  });
  const q = (t: string) => new URLSearchParams({ address: owner, chain: "Solana", token: t });
  const r = await createApp(make(owner))("/balance", q("USDC"));
  assert.equal(r.status, 200);
  assert.equal(r.body.balance, 1195.500786);
  assert.equal(r.body.token_symbol, "USDC");
  assert.equal(r.body.sources, 2);
  assert.match(String(r.body.answer), /holds 1,195\.500786 USDC on solana at slot 100/);
  const sol = await createApp(make(owner))("/balance", q(""));
  assert.equal(sol.body.balance, 67.29581585);
  assert.equal(sol.body.token_symbol, "SOL");
  // a listed account that belongs to someone else is never counted
  const wrong = await createApp(make("vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg"))("/balance", q("USDC"));
  assert.equal(wrong.status, 503);
  const bad = await createApp(make(owner))("/balance", new URLSearchParams({ address: "0xabc", chain: "solana" }));
  assert.equal(bad.status, 400);
});

test("tx: a node that pruned an old receipt does not outvote two nodes that return the same receipt", async () => {
  const hash = "0x5c504ed432cb51138bcf09aa5e8a410dd4a1e204ef84bfed1be16dfba1b22060";
  const tx = { hash, from: "0xa1e4380a3b1f749673e270229993ee55f35663b4", to: "0x5df9b87991262f6ba471f09758cde1c0fc1de734", value: "0x7a69" };
  const rc = { transactionHash: hash, status: "0x1", blockNumber: "0xb443", blockHash: "0x4e3a3754410177e6937ef1f84bba68ea139e8d1a2258c5f85db9f1cd715a1bdd", contractAddress: null };
  const make = (pruned: string[], other?: { url: string; status: string }): Ctx => ({
    fetch: async (url: string, init?: RequestInit) => {
      const { method } = JSON.parse(String(init?.body));
      const has = !pruned.includes(url);
      if (method === "eth_getTransactionByHash") return Response.json({ result: has ? tx : null });
      const status = other && other.url === url ? other.status : "0x1";
      return Response.json({ result: has ? { ...rc, status } : null });
    },
    now: () => Date.parse("2026-12-16T09:00:00Z"),
    sleep: async () => {},
    timeoutMs: 1000,
  });
  const q = new URLSearchParams({ tx_hash: hash, chain: "ethereum" });
  const r = await createApp(make(["https://eth.drpc.org"]))("/tx", q);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, "confirmed");
  assert.equal(r.body.sources, 2);
  assert.equal(r.body.nodes_without_receipt, 1);
  // two nodes with receipts that differ are still refused
  const d = await createApp(make([], { url: "https://eth.drpc.org", status: "0x0" }))("/tx", q);
  assert.equal(d.status, 502);
  // one of the first nodes holds the receipt: the remaining nodes are asked for a second copy
  const one = await createApp(make(["https://eth.drpc.org", "https://rpc.mevblocker.io"]))("/tx", q);
  assert.equal(one.status, 200);
  assert.equal(one.body.sources, 2);
  // a lone receipt that no other node confirms is not enough to overrule the others
  const alone = await createApp(
    make(["https://eth.drpc.org", "https://rpc.mevblocker.io", "https://eth-mainnet.public.blastapi.io", "https://cloudflare-eth.com"]),
  )("/tx", q);
  assert.equal(alone.status, 502);
});
