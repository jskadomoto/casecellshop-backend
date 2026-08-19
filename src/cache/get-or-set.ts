import type { Clock } from "../domain/clock.js";

export type CacheMetrics = {
  hits: { inc: (labels: { key_type: string }) => void };
  misses: { inc: (labels: { key_type: string }) => void };
  staleServed: { inc: () => void };
  ageSeconds: { observe: (labels: { key_type: string }, ageSeconds: number) => void };
};

export type CacheLog = {
  warn: (fields: Record<string, unknown>, msg: string) => void;
};

export type CacheDeps = {
  clock: Clock;
  metrics: CacheMetrics;
  log: CacheLog;
  // Recebe o TTL configurado e devolve o efetivo; injetável para o teste da
  // faixa de expiração ser determinístico.
  jitter?: (ttlMs: number) => number;
};

export type Cache = {
  getOrSet: <T>(key: string, ttlMs: number, loader: () => Promise<T>) => Promise<T>;
  invalidate: (key: string) => void;
};

// Jitter default de ±10%: chaves gravadas juntas não expiram em bloco, então um
// pico de tráfego não vira um pico de misses simultâneos no loader.
function defaultJitter(ttlMs: number): number {
  return ttlMs * (0.9 + Math.random() * 0.2);
}

// key_type é o prefixo da chave até o primeiro ':'. Ele vira label de métrica,
// então nunca pode carregar sku nem qualquer valor de alta cardinalidade.
function keyTypeOf(key: string): string {
  const separator = key.indexOf(":");
  return separator === -1 ? key : key.slice(0, separator);
}

export function createCache(deps: CacheDeps): Cache {
  const { clock, metrics, log } = deps;
  const jitter = deps.jitter ?? defaultJitter;

  type Entry = { value: unknown; storedAtMs: number; expiresAtMs: number };
  const entries = new Map<string, Entry>();
  // Single-flight: N misses concorrentes na mesma chave compartilham UMA
  // execução do loader através da promise em voo.
  const inFlight = new Map<string, Promise<unknown>>();

  async function getOrSet<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
    const nowMs = clock.nowMs();
    const keyType = keyTypeOf(key);

    const entry = entries.get(key);
    if (entry !== undefined && entry.expiresAtMs > nowMs) {
      metrics.hits.inc({ key_type: keyType });
      // Idade REAL do valor entregue, não o TTL configurado: é a métrica que
      // responde "melhorei performance às custas de dado velho?"
      metrics.ageSeconds.observe({ key_type: keyType }, (nowMs - entry.storedAtMs) / 1000);
      return entry.value as T;
    }

    const flying = inFlight.get(key);
    if (flying !== undefined) {
      return flying as Promise<T>;
    }

    // misses conta execuções do loader; chamadas coalescidas pelo
    // single-flight não incrementam nada.
    metrics.misses.inc({ key_type: keyType });
    const load = (async () => {
      try {
        const value = await loader();
        const storedAtMs = clock.nowMs();
        entries.set(key, { value, storedAtMs, expiresAtMs: storedAtMs + jitter(ttlMs) });
        return value;
      } catch (error) {
        // Relê a entrada em vez de usar a capturada antes do loader: um
        // invalidate durante o loader em voo precisa vencer o fallback stale,
        // senão o cache reintroduz exatamente o dado que mandaram apagar.
        const stale = entries.get(key);
        if (stale !== undefined) {
          metrics.staleServed.inc();
          log.warn(
            {
              key_type: keyType,
              staleAgeSeconds: (clock.nowMs() - stale.storedAtMs) / 1000,
              err: error,
            },
            "cache loader failed, serving stale value",
          );
          return stale.value;
        }
        throw error;
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, load);
    return load as Promise<T>;
  }

  return {
    getOrSet,
    // Sem endpoint público por enquanto; existe para a fatia que precisar
    // derrubar uma chave (ex.: sincronização com o ERP).
    invalidate: (key) => void entries.delete(key),
  };
}
