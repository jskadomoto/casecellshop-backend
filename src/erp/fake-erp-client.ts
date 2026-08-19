import { err, ok, type Result } from "../domain/errors.js";
import type { Order } from "../domain/order.js";

export type ErpFailureKind = "TRANSIENT" | "PERMANENT";

export type ErpFailure = { kind: ErpFailureKind; message: string };

export type ErpInvoice = { invoiceId: string };

export type ErpConfig = {
  latencyMs: number;
  transientFailureRate: number;
  permanentFailureRate: number;
};

export type FakeErpClient = {
  invoice: (order: Order) => Promise<Result<ErpInvoice, ErpFailure>>;
  getConfig: () => ErpConfig;
  setConfig: (patch: Partial<ErpConfig>) => ErpConfig;
};

const DEFAULT_CONFIG: ErpConfig = {
  latencyMs: 0,
  transientFailureRate: 0,
  permanentFailureRate: 0,
};

// Devolve Result tipado em vez de lançar: o worker distingue os dois sabores
// de falha de forma exaustiva, sem try/catch com instanceof no meio. random e
// sleep são injetáveis para os testes serem determinísticos e não esperarem
// tempo de parede.
export function createFakeErpClient(
  initial: Partial<ErpConfig> = {},
  random: () => number = Math.random,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): FakeErpClient {
  let config: ErpConfig = { ...DEFAULT_CONFIG, ...initial };

  return {
    getConfig: () => ({ ...config }),
    setConfig: (patch) => {
      config = { ...config, ...patch };
      return { ...config };
    },
    async invoice(order) {
      await sleep(config.latencyMs);
      // Uma amostra só, com faixas contíguas: as taxas são independentes e o
      // teste determinístico controla o desfecho com um único valor.
      const roll = random();
      if (roll < config.permanentFailureRate) {
        return err({
          kind: "PERMANENT",
          message: `invoice rejected by erp validation for order ${order.id}`,
        });
      }
      if (roll < config.permanentFailureRate + config.transientFailureRate) {
        return err({ kind: "TRANSIENT", message: "erp unavailable (simulated timeout/5xx)" });
      }
      return ok({ invoiceId: `INV-${order.id}` });
    },
  };
}
