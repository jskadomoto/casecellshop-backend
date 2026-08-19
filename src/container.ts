import { systemClock, type Clock } from "./domain/clock.js";
import { createStores, type Stores } from "./store/index.js";

export type Container = { stores: Stores; clock: Clock };

export function buildContainer(overrides: Partial<Container> = {}): Container {
  return {
    stores: overrides.stores ?? createStores(),
    clock: overrides.clock ?? systemClock,
  };
}
