/**
 * Every filing guide, by obligation key. Pure — safe to import from the task
 * screen and from the completion route, which is the point: both read the
 * amount due from the same function.
 *
 * `lib/tax/guides.test.ts` fails if a registered party template has no guide,
 * so a new filing cannot ship without the steps to file it.
 */
import type { FilingGuide } from "./filingGuide";
import { ncDorSalesUseGuide } from "./parties/ncDorSalesUse/guide";
import { ncDorBeerExciseGuide } from "./parties/ncDorBeerExcise/guide";
import { wakeCountyFoodBeverageGuide } from "./parties/wakeCountyFoodBeverage/guide";
import { wakeCountyBeerWineGuide } from "./parties/wakeCountyBeerWine/guide";
import { ttbBeerExciseGuide } from "./parties/ttbBeerExcise/guide";

const GUIDES: FilingGuide[] = [
  ncDorSalesUseGuide,
  ncDorBeerExciseGuide,
  wakeCountyFoodBeverageGuide,
  wakeCountyBeerWineGuide,
  ttbBeerExciseGuide,
];

const BY_KEY = new Map(GUIDES.map((g) => [g.key, g]));

export function getFilingGuide(key: string): FilingGuide | undefined {
  return BY_KEY.get(key);
}

export function listFilingGuides(): FilingGuide[] {
  return GUIDES;
}
