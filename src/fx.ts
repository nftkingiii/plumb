import { fetchJson, HttpError, iso, TtlCache, type Ctx } from "./core.ts";

// Live USD mid rates from independent public feeds. A feed whose own date is more than 36 hours old is left out
// (mirrors of daily files can stop updating). The answer is the median of the largest group of fresh feeds that agree
// within 0.5% (FX_NOW_* intents are compared at 50 bps), and it is refused unless that group has at least two feeds.
type Reading = { rate?: number; date?: number };
const day = (d: unknown): number | undefined => (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? Date.parse(d + "T23:59:59Z") : undefined);
const SOURCES: { name: string; url: string; read: (j: any, c: string) => Reading }[] = [
  { name: "coinbase", url: "https://api.coinbase.com/v2/exchange-rates?currency=USD", read: (j, c) => ({ rate: Number(j?.data?.rates?.[c]) }) },
  {
    name: "open.er-api.com",
    url: "https://open.er-api.com/v6/latest/USD",
    read: (j, c) => ({ rate: Number(j?.rates?.[c]), date: Number(j?.time_last_update_unix) * 1000 || undefined }),
  },
  {
    name: "fawazahmed0/currency-api",
    url: "https://latest.currency-api.pages.dev/v1/currencies/usd.min.json",
    read: (j, c) => ({ rate: Number(j?.usd?.[c.toLowerCase()]), date: day(j?.date) }),
  },
  {
    name: "frankfurter (ECB)",
    url: "https://api.frankfurter.dev/v1/latest?base=USD",
    read: (j, c) => ({ rate: Number(j?.rates?.[c]), date: day(j?.date) }),
  },
];
const MAX_AGE_MS = 36 * 3600 * 1000;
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
          if (r.status !== 200) return undefined;
          const { rate, date } = s.read(r.json, c);
          if (!rate || !Number.isFinite(rate) || rate <= 0) return undefined;
          if (date !== undefined && ctx.now() - date > MAX_AGE_MS) return undefined;
          return { source: s.name, rate };
        } catch {
          return undefined;
        }
      }),
    );
    const fresh = got.filter((x): x is { source: string; rate: number } => !!x).sort((a, b) => a.rate - b.rate);
    if (fresh.length < 2) throw new HttpError(503, "fx_sources_unavailable", { currency: c, answered: fresh.length });
    // largest run of sorted readings whose spread is within the limit; ties go to the tighter run
    let ok: typeof fresh = [];
    for (let i = 0; i < fresh.length; i++) {
      for (let j = fresh.length - 1; j > i; j--) {
        const run = fresh.slice(i, j + 1);
        if ((run[run.length - 1]!.rate - run[0]!.rate) / run[0]!.rate > MAX_SPREAD) continue;
        const spread = (g: typeof fresh) => g[g.length - 1]!.rate - g[0]!.rate;
        if (run.length > ok.length || (run.length === ok.length && spread(run) < spread(ok))) ok = run;
        break;
      }
    }
    if (ok.length < 2) throw new HttpError(502, "fx_sources_disagree", { currency: c, readings: fresh });
    const lo = ok[0]!.rate, hi = ok[ok.length - 1]!.rate;
    const mid = ok.length % 2 ? ok[(ok.length - 1) / 2]!.rate : (ok[ok.length / 2 - 1]!.rate + ok[ok.length / 2]!.rate) / 2;
    const body = {
      pair: `USD/${c}`,
      rate: Number(mid.toPrecision(8)),
      inverse_rate: Number((1 / mid).toPrecision(8)),
      quote: `1 USD = ${Number(mid.toPrecision(8))} ${c}`,
      sources: ok.map((x) => ({ source: x.source, rate: x.rate })),
      left_out: fresh.filter((x) => !ok.includes(x)).map((x) => x.source),
      spread_pct: Number((((hi - lo) / lo) * 100).toFixed(4)),
      as_of: iso(ctx.now()),
    };
    cache.set(c, body);
    return body;
  };
}
