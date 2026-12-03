/** Read-only check of the public feeds the oracle uses: `pnpm --filter @unwicked/keeper exec tsx scripts/smoke-oracle.ts SOL`. */
import { OracleSource, PacedHttp, blendVol, realisedVolAnnualised } from "../src/oracle.js";

const symbol = process.argv[2] ?? "SOL";
const src = new OracleSource("https://perp-api.phoenix.trade", "https://www.deribit.com/api/v2", new PacedHttp(1000));
const now = Date.now();
const closes = await src.hourlyCloses(symbol, now);
const rv = realisedVolAnnualised(closes);
const iv = await src.atmIv(symbol, now);
const funding = await src.fundingPpm(symbol, now);
console.log({ symbol, candles: closes.length, realised: rv, deribitIv: iv, blended: blendVol(rv, iv), fundingPpmPerHour: funding });
