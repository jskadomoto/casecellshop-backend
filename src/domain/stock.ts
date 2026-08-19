import { DomainError, err, ok, type Result } from "./errors.js";

export type StockLevel = {
  sku: string;
  name: string;
  unitPriceCents: number;
  onHand: number;
  safetyStock: number;
  reserved: number;
};

export function available(level: StockLevel): number {
  return level.onHand - level.safetyStock - level.reserved;
}

export function sellable(level: StockLevel): number {
  return Math.max(0, available(level));
}

export function tryReserve(level: StockLevel, qty: number): Result<StockLevel> {
  if (qty <= 0 || sellable(level) < qty) {
    return err(
      new DomainError("INSUFFICIENT_STOCK", {
        sku: level.sku,
        qty,
        available: sellable(level),
      }),
    );
  }
  return ok({ ...level, reserved: level.reserved + qty });
}

export function releaseReserved(level: StockLevel, qty: number): StockLevel {
  return { ...level, reserved: Math.max(0, level.reserved - qty) };
}

export type AvailabilityBand =
  | "OUT_OF_STOCK"
  | "LAST_UNITS"
  | "LOW"
  | "AVAILABLE";
export type BandThresholds = { lastUnits: number; low: number };

export const DEFAULT_THRESHOLDS: BandThresholds = { lastUnits: 3, low: 10 };

export function toBand(
  sellableQty: number,
  thresholds: BandThresholds = DEFAULT_THRESHOLDS,
): AvailabilityBand {
  if (sellableQty <= 0) return "OUT_OF_STOCK";
  if (sellableQty <= thresholds.lastUnits) return "LAST_UNITS";
  if (sellableQty <= thresholds.low) return "LOW";
  return "AVAILABLE";
}
