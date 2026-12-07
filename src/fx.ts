import { fetchJson, HttpError, iso, TtlCache, type Ctx } from "./core.ts";

// Live USD mid rates from three independent public feeds. The answer is the median, and it is refused unless at
// least two feeds answer and agree within 0.5% (FX_NOW_* intents are compared at 50 bps).
const SOURCES: { name: string; url: string; read: (j: any, c: string) => number | undefined }[] = [
  { name: "coinbase", url: "https://api.coinbase.com/v2/exchange-rates?currency=USD", read: (j, c) => Number(j?.data?.rates?.[c]) },
  { name: "open.er-api.com", url: "https://open.er-api.com/v6/latest/USD", read: (j, c) => Number(j?.rates?.[c]) },
  {
    name: "fawazahmed0/currency-api",
    url: "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json",
    read: (j, c) => Number(j?.usd?.[c.toLowerCase()]),
  },
];
const MAX_SPREAD = 0.005;

/** "SEK", "usd/sek", "SEK/USD", "Swedish krona" -> SEK. Only pairs against USD. */
export function parseCurrency(raw: string): string {
  const s = (raw ?? "").trim().toUpperCase().replace(/\s+/g, " ");
  const named: Record<string, string> = { "SWEDISH KRONA": "SEK", KRONA: "SEK", KRONOR: "SEK", EURO: "EUR", "CANADIAN DOLLAR": "CAD", YEN: "JPY", "BRITISH POUND": "GBP", POUND: "GBP" };
  if (named[s]) return named[s]!;
  const parts = s.split(/[\/\- ]+/).filter(Boolean);
  const codes = parts.filter((p) => /^[A-Z]{3}$/.test(p));
  const other = codes.filter((c) => c !== "USD");
  if (codes.length === 1 && other.length === 1) return other[0]!;
  if (codes.length === 2 && other.length === 1) return other[0]!;
  throw new HttpError(400, "invalid_currency", { detail: "give a 3-letter currency code quoted against USD, for example SEK or USD/SEK" });
}

export function createFx(ctx: Ctx) {
  const cache = new TtlCache<Record<string, unknown>>(30_000, ctx.now);
  return async function fx(raw: string): Promise<Record<string, unknown>> {
    const c = parseCurrency(raw);
    const hit = cache.get(c);
    if (hit) return hit;
    const got = await Promise.all(
      SOURCES.map(async (s) => {
        try {
          const r = await fetchJson(ctx, s.url);
          const v = r.status === 200 ? s.read(r.json, c) : undefined;
          return v && Number.isFinite(v) && v > 0 ? { source: s.name, rate: v } : undefined;
        } catch {
          return undefined;
        }
      }),
    );
    const ok = got.filter((x): x is { source: string; rate: number } => !!x).sort((a, b) => a.rate - b.rate);
    if (ok.length < 2) throw new HttpError(503, "fx_sources_unavailable", { currency: c, answered: ok.length });
    const lo = ok[0]!.rate, hi = ok[ok.length - 1]!.rate;
    if ((hi - lo) / lo > MAX_SPREAD) throw new HttpError(502, "fx_sources_disagree", { currency: c, readings: ok });
    const mid = ok.length % 2 ? ok[(ok.length - 1) / 2]!.rate : (ok[ok.length / 2 - 1]!.rate + ok[ok.length / 2]!.rate) / 2;
    const body = {
      pair: `USD/${c}`,
      rate: Number(mid.toPrecision(8)),
      inverse_rate: Number((1 / mid).toPrecision(8)),
      quote: `1 USD = ${Number(mid.toPrecision(8))} ${c}`,
      sources: ok.map((x) => ({ source: x.source, rate: x.rate })),
      spread_pct: Number((((hi - lo) / lo) * 100).toFixed(4)),
      as_of: iso(ctx.now()),
    };
    cache.set(c, body);
    return body;
  };
}
