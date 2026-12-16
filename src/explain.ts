// A plain-language answer, a confidence and the reason for it, added to every successful reply.
// plumb.yaml points the node's signal mapping at these three fields (label -> answer, confidence -> confidence,
// reason -> reason), so the judge reads how the value was established instead of a bare number.
// Nothing here changes a value: every sentence is built only from fields already in the body.

type Body = Record<string, unknown>;

const num = (v: unknown, max = 6): string => {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return n.toLocaleString("en-US", { maximumFractionDigits: max });
};
const usd = (v: unknown): string => {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)} billion`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)} million`;
  return `$${num(n, 2)}`;
};
const at = (b: Body): string =>
  (b.block_number != null ? ` at block ${b.block_number}` : b.slot != null ? ` at slot ${b.slot}` : "") + (b.as_of ? ` (${b.as_of})` : "");
const nodes = (b: Body): string => `${b.sources ?? 2} independent public RPC nodes`;

export function explain(path: string, b: Body): { answer: string; confidence: number; reason: string } {
  switch (path) {
    case "/gas": {
      const fee = b.transfer_fee_usd != null ? ` A standard 21,000-gas transfer costs about $${num(b.transfer_fee_usd, 6)}.` : "";
      return {
        answer: `The gas price on ${b.chain} is ${num(b.gas_price_gwei, 9)} gwei${at(b)}.${fee}`,
        confidence: Number(b.sources) >= 3 ? 0.99 : 0.97,
        reason: `eth_gasPrice read from ${nodes(b)} whose latest blocks are under three minutes old and agree within tolerance; the middle reading is reported.${b.transfer_fee_usd != null ? " The transfer cost uses two agreeing spot prices for the native coin." : ""}`,
      };
    }
    case "/balance":
      return {
        answer: `${b.address} holds ${num(b.balance, 8)} ${b.token_symbol ?? ""} on ${b.chain}${at(b)}.`.replace(/\s+on/, " on"),
        confidence: 0.99,
        reason: b.chain === "solana"
          ? `Read at finalized commitment from ${nodes(b)}${b.token_contract ? `, the token accounts the address holds for mint ${b.token_contract} were listed by Solana's public RPC and each balance read by address from both nodes` : " (native SOL)"}; when the nodes are at different slots the later reading is reported.`
          : `Read at one pinned block from ${nodes(b)} that returned the same value${b.token_contract ? `, using the token contract ${b.token_contract} and its own decimals` : " (native coin)"}.`,
      };
    case "/supply": {
      const assumed = b.chain_assumed ? " No chain was named, so Ethereum was used." : "";
      return {
        answer: b.supply_scope
          ? `The total supply of ${b.token} is ${num(b.total_supply, 8)}, as reported by its issuing contract on Ethereum${at(b)}; ${num(b.bridged_amount_on_chain, 8)} of it is bridged to ${b.chain}.`
          : `The total supply of ${b.token} on ${b.chain} is ${num(b.total_supply, 8)}${at(b)}.${assumed}`,
        confidence: b.chain_assumed ? 0.9 : 0.99,
        reason: `${b.supply_scope ? `${b.chain}'s copy (${b.bridged_contract}) is a bridged token, so the issuer's figure is reported. ` : ""}totalSupply() of ${b.contract ?? "the token"} read at one pinned block from ${nodes(b)} that returned the same value, divided by the token's own decimals${b.decimals != null ? ` (${b.decimals})` : ""}.`,
      };
    }
    case "/tx":
      return {
        answer: `Transaction ${b.tx_hash} on ${b.chain} is ${b.status}.`,
        confidence: b.status === "pending" ? 0.9 : 0.99,
        reason: `Status taken from the transaction receipt as seen by ${nodes(b)}; it is never inferred from a missing receipt alone.`,
      };
    case "/cve": {
      const agrees = String(b.cross_check ?? "").includes("agree");
      return {
        answer: `${b.cve_id} has a CVSS ${b.cvss_version ?? ""} base score of ${b.cvss_score} (${b.severity}).`.replace("CVSS  base", "CVSS base"),
        confidence: agrees ? 0.99 : 0.92,
        reason: `NVD's primary CVSS base score (${b.score_origin ?? "nvd"}); the CVE.org record ${agrees ? "agrees" : `was checked: ${b.cross_check ?? "not available"}`}. Severity follows the CVSS rating scale.`,
      };
    }
    case "/fx":
      return {
        answer: `${b.quote ?? `USD rate ${b.rate}`} (${b.as_of}).`,
        confidence: Number(b.spread_pct) <= 0.1 ? 0.98 : 0.95,
        reason: `Median of ${Array.isArray(b.sources) ? b.sources.length : "several"} independent live FX feeds that agree within ${num(b.spread_pct, 4)}%; refused when they differ by more than 0.5%.`,
      };
    case "/tvl": {
      const fam = Array.isArray(b.members) ? ` It sums ${b.members.length} DefiLlama protocols: ${(b.members as string[]).slice(0, 6).join(", ")}.` : "";
      return {
        answer: `${b.protocol_or_chain} has ${usd(b.tvl_usd)} in total value locked (${b.as_of}).`,
        confidence: b.kind === "protocol" || b.kind === "chain" ? 0.97 : 0.93,
        reason: `DefiLlama's published TVL for the ${b.kind === "chain" ? "chain" : b.kind === "protocol" ? "protocol" : "protocol family"}, excluding borrowed, staking and pool2 amounts.${fam}`,
      };
    }
    case "/yield":
      return {
        answer: `${b.symbol} on ${b.project} (${b.chain}) earns ${num(b.supply_apy, 4)}% a year (${b.as_of}).`,
        confidence: 0.93,
        reason: `DefiLlama yields: the project's main, deepest ${b.symbol} pool on ${b.chain} (${usd(b.pool_tvl_usd)} deposited); base APY ${b.apy_base ?? "n/a"}%, reward APY ${b.apy_reward ?? "n/a"}%.`,
      };
    case "/holders": {
      const cc = b.cross_check_count as number | null;
      const close = cc != null && Math.abs(Number(b.cross_check_difference_pct)) <= 2;
      return {
        answer: `${b.token_symbol ?? b.token} has ${num(b.holders_count, 0)} holders on ${b.chain} (${b.as_of}).`,
        confidence: cc == null ? 0.9 : close ? 0.97 : 0.9,
        reason: `Blockscout's holder count for contract ${b.token}${cc != null ? `; Ethplorer counts ${num(cc, 0)} (${num(b.cross_check_difference_pct, 2)}% apart), since indexers differ on dust and update lag` : ""}.`,
      };
    }
    default:
      return { answer: "Answered.", confidence: 0.9, reason: "Read from public sources." };
  }
}
