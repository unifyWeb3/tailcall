// Entry of the bundled Vercel function apps/web/api/check.mjs (scripts/build-web.mjs).
import { makeHandler, type BaseRates } from "./check.js";

/** Replaced at build time with the resolved shadow calls per rule from ledger/shadow-spread.json. */
declare const __BASE_RATES__: BaseRates;

export default makeHandler(__BASE_RATES__);
