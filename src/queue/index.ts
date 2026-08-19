export type QueueEnvelope = {
  eventId: string;
  type: string;
  orderId: string;
  correlationId: string;
  occurredAtMs: number;
  attempt: number;
};

export type QueueHandler = (envelope: QueueEnvelope) => Promise<void> | void;

export type Queue = {
  publish: (envelope: QueueEnvelope) => void;
  publishDelayed: (envelope: QueueEnvelope, notBeforeMs: number) => void;
  subscribe: (
    handler: QueueHandler,
    onError?: (envelope: QueueEnvelope, error: unknown) => void,
  ) => void;
  drain: (nowMs: number) => Promise<number>;
  depth: () => number;
  readyDepth: (nowMs: number) => number;
};

// Fila em processo: array drenado por quem chama. Em produção um setInterval
// chama drain; nos testes, drain é chamado à mão com clock fake. Erro lançado
// pelo handler é bug de programação (falha de negócio o worker trata), então
// vai para o onError da inscrição e a drenagem continua nas mensagens
// seguintes. O onError acompanha o handler porque tratar o erro é do assinante;
// a fila em si não conhece log.
export function createQueue(): Queue {
  type Slot = { envelope: QueueEnvelope; notBeforeMs: number };
  const items: Slot[] = [];
  let handler: QueueHandler | undefined;
  let errorSink: ((envelope: QueueEnvelope, error: unknown) => void) | undefined;

  return {
    publish: (envelope) => void items.push({ envelope, notBeforeMs: 0 }),
    publishDelayed: (envelope, notBeforeMs) => void items.push({ envelope, notBeforeMs }),
    subscribe: (nextHandler, onError) => {
      if (handler !== undefined) {
        throw new Error("queue already has a subscriber");
      }
      handler = nextHandler;
      errorSink = onError;
    },
    // depth é o total na fila; readyDepth só o que está pronto para entrega.
    // A métrica queue_depth usa readyDepth: mensagem em backoff agendado não é
    // acúmulo, e contá-la dispararia alerta sem haver fila real.
    depth: () => items.length,
    readyDepth: (nowMs) => items.filter((slot) => slot.notBeforeMs <= nowMs).length,
    async drain(nowMs) {
      if (handler === undefined) return 0;
      const ready: Slot[] = [];
      const rest: Slot[] = [];
      for (const slot of items) {
        (slot.notBeforeMs <= nowMs ? ready : rest).push(slot);
      }
      // Esvazia antes de entregar: o handler pode reenfileirar (retry) durante
      // a entrega, e esses itens não devem ser processados nesta drenagem.
      items.length = 0;
      items.push(...rest);
      for (const slot of ready) {
        try {
          await handler(slot.envelope);
        } catch (error) {
          errorSink?.(slot.envelope, error);
        }
      }
      return ready.length;
    },
  };
}

export type DeadLetter = { envelope: QueueEnvelope; reason: string; deadAtMs: number };

export type DeadLetterQueue = {
  push: (letter: DeadLetter) => void;
  all: () => DeadLetter[];
  depth: () => number;
};

export function createDlq(): DeadLetterQueue {
  const letters: DeadLetter[] = [];
  return {
    push: (letter) => void letters.push(letter),
    all: () => [...letters],
    depth: () => letters.length,
  };
}
