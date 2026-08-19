import { sellable, toBand, type AvailabilityBand } from "../domain/stock.js";
import type { Stores } from "../store/index.js";

export type ProductView = {
  sku: string;
  name: string;
  unitPriceCents: number;
  availability: AvailabilityBand;
};

export type ProductPage = {
  items: ProductView[];
  total: number;
  limit: number;
  offset: number;
};

// Projeção da vitrine: availability é a FAIXA de toBand(sellable), nunca a
// contagem exata — a faixa muda muito menos que o número, então TTL curto de
// cache acerta quase sempre, e onHand/reserved nunca saem daqui.
export function listProducts(stores: Stores, limit: number, offset: number): ProductPage {
  const all = stores.stock.all();
  const items = all.slice(offset, offset + limit).map((level) => ({
    sku: level.sku,
    name: level.name,
    unitPriceCents: level.unitPriceCents,
    availability: toBand(sellable(level)),
  }));
  return { items, total: all.length, limit, offset };
}
