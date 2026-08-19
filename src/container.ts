import { systemClock, type Clock } from "./domain/clock.js";
import { createFakeErpClient, type FakeErpClient } from "./erp/fake-erp-client.js";
import {
  createDlq,
  createQueue,
  type DeadLetterQueue,
  type Queue,
} from "./queue/index.js";
import { createStores, type Stores } from "./store/index.js";

export type Container = {
  stores: Stores;
  clock: Clock;
  queue: Queue;
  dlq: DeadLetterQueue;
  erp: FakeErpClient;
};

export function buildContainer(overrides: Partial<Container> = {}): Container {
  return {
    stores: overrides.stores ?? createStores(),
    clock: overrides.clock ?? systemClock,
    queue: overrides.queue ?? createQueue(),
    dlq: overrides.dlq ?? createDlq(),
    erp: overrides.erp ?? createFakeErpClient(),
  };
}
