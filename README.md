# CaseCellShop — catálogo e checkout (PoC)

Prova de conceito executável das decisões de arquitetura que endereçam três problemas de produção da CaseCellShop: vitrine lenta (leitura batendo no ERP a cada acesso), overselling no checkout e faturamento lento amarrando a resposta ao cliente. Não é um e-commerce e não pretende ser; o valor está na clareza do mecanismo.

## Como rodar

```bash
npm install
npm run dev        # tsx watch src/main.ts — sobe em http://localhost:3000
npm run build      # tsc → dist/
npm start          # node dist/main.js
npm test           # vitest run
npm run test:cov   # vitest run --coverage; limiares no vitest.config.ts
npm run typecheck  # tsc --noEmit
```

| Variável | Default | Propósito |
| --- | --- | --- |
| `PORT` | `3000` | Porta do `listen` |
| `HOST` | `0.0.0.0` | Endereço de bind |
| `LOG_LEVEL` | `info` | Nível mínimo do pino |
| `NODE_ENV` | *(não definido)* | `production` desliga as rotas `_test`; qualquer outro valor (ou ausência) as habilita |

## Arquitetura

A requisição de checkout atravessa uma seção crítica **síncrona**: dedup de idempotência, decremento condicional de estoque, criação do pedido, reserva `HELD` e gravação do evento no outbox acontecem sem nenhum `await`, num único tick do event loop — é a ausência de ponto de suspensão que garante atomicidade, sem mutex. O cliente recebe `202` na hora, com `Location` apontando para o status; o faturamento vem depois. O relay move o outbox para a fila em processo; o worker consome, chama o ERP fake e resolve o pedido: sucesso confirma a reserva; falha transiente reagenda com backoff exponencial dentro de um orçamento menor que o TTL da reserva; falha permanente (ou orçamento esgotado) compensa — reserva `RELEASED`, estoque de volta — e a mensagem vai para a DLQ com o motivo. A vitrine lê a faixa de disponibilidade de um cache com single-flight, jitter e fallback stale, nunca a contagem exata e nunca o ERP diretamente. Persistência é `Map` em memória com o SQL equivalente de cada operação registrado neste README; observabilidade é `correlationId` em `AsyncLocalStorage` injetado em toda linha de log, mais métricas Prometheus em `/metrics`.

```
POST /checkout ──▶ ┌────────────────────────────────────────────┐ ──▶ 202 { orderId, PENDING }
                   │ seção crítica síncrona (sem await)         │     + Location: /orders/:id/status
                   │ idempotência → estoque (dec. condicional)  │
                   │ → pedido → reserva HELD → evento no outbox │
                   └─────────────────────┬──────────────────────┘
                                         │ outbox (durável antes do 202)
                                         ▼
                          relay (setInterval 50 ms, lote de 50)
                                         │
                                         ▼
      backoff (publishDelayed) ──▶ fila em processo
                  ▲                      │ drain (setInterval 50 ms)
                  │                      ▼
      transiente, tentativa < 3 ◀──── worker ────▶ ERP fake (invoice)
                                         │
                     ┌───────────────────┴──────────────────────┐
                     ▼                                          ▼
             ok: CONFIRMED                     permanente ou orçamento esgotado:
             (reserva CONFIRMED)               FAILED + DLQ (motivo registrado)
                                               compensação: reserva RELEASED,
                                               estoque devolvido
```

## Endpoints

Saídas reais, capturadas contra o servidor buildado (`npm run build && npm start`) com o seed padrão de 20 SKUs.

**`GET /health`**

```bash
curl -s http://localhost:3000/health
```

```json
{"status":"ok","uptime":1.968436396,"version":"0.1.0"}
```

**`GET /products`** — paginado, faixa de disponibilidade, nunca a contagem:

```bash
curl -s 'http://localhost:3000/products?limit=2'
```

```json
{"items":[{"sku":"CAP-0001","name":"Capa Silicone 1","unitPriceCents":2990,"availability":"LAST_UNITS"},{"sku":"CAP-0002","name":"Capa Transparente 2","unitPriceCents":3490,"availability":"LOW"}],"total":20,"limit":2,"offset":0}
```

**`POST /checkout`** — `202` com `Location`:

```bash
curl -si -X POST http://localhost:3000/checkout \
  -H 'content-type: application/json' -H 'idempotency-key: demo-key-0001' \
  -d '{"customerId":"cust-1","items":[{"sku":"CAP-0002","qty":1}]}'
```

```http
HTTP/1.1 202 Accepted
x-correlation-id: dc1a4877-c55f-470d-8785-4e23adea631d
location: /orders/b19ee6f9-38f8-4ee1-9493-10ee05f3a453/status
content-type: application/json; charset=utf-8

{"orderId":"b19ee6f9-38f8-4ee1-9493-10ee05f3a453","status":"PENDING"}
```

Replay com a mesma chave e o mesmo corpo devolve o **202 idêntico** (mesmo `orderId`, snapshot de quando a chave foi gravada). A mesma chave com corpo diferente é `422` em `problem+json`:

```json
{"type":"https://casecellshop.dev/problems/idempotency-payload-mismatch","title":"Idempotency Key Reuse","status":422,"correlationId":"a9075a2b-7c08-48db-8047-2395fddf0689","detail":"This Idempotency-Key was already used with a different request body"}
```

Estoque insuficiente é `409` — `CAP-0001` tem 3 em mãos, 1 de safety stock, então 2 vendíveis:

```bash
curl -si -X POST http://localhost:3000/checkout \
  -H 'content-type: application/json' -H 'idempotency-key: demo-key-0002' \
  -d '{"customerId":"cust-1","items":[{"sku":"CAP-0001","qty":50}]}'
```

```json
{"type":"https://casecellshop.dev/problems/no-stock","title":"Insufficient Stock","status":409,"correlationId":"63b7af82-580b-44c4-b4d3-a3da9f47b9eb","detail":"SKU CAP-0001 has only 2 sellable unit(s)"}
```

**`GET /orders/:orderId/status`**

```bash
curl -s http://localhost:3000/orders/b19ee6f9-38f8-4ee1-9493-10ee05f3a453/status
```

```json
{"orderId":"b19ee6f9-38f8-4ee1-9493-10ee05f3a453","status":"CONFIRMED","attempts":1,"totalCents":3490}
```

**`GET /metrics`** — texto Prometheus; recorte:

```bash
curl -s http://localhost:3000/metrics | grep -E '^(dlq_depth|queue_depth|erp_calls_total|checkout_requests_total)'
```

```
checkout_requests_total{outcome="accepted"} 3
checkout_requests_total{outcome="replay"} 2
checkout_requests_total{outcome="payload_mismatch"} 1
checkout_requests_total{outcome="no_stock"} 1
erp_calls_total{outcome="success"} 2
erp_calls_total{outcome="permanent_error"} 1
queue_depth 0
dlq_depth 1
```

**`GET /docs`** — Swagger UI (HTML); o documento OpenAPI sai em `/docs/json`:

```bash
curl -s http://localhost:3000/docs/json
```

```json
{"openapi":"3.0.3","info":{"title":"CaseCellShop catalog & checkout","version":"0.1.0"},"paths":{"/health":{},"/products":{},"/checkout":{},"/orders/{orderId}/status":{},"/_test/erp-config":{}, "...":"(recorte: rotas _test de erro omitidas)"}}
```

**`POST /_test/erp-config`** — só fora de produção; ajusta o ERP fake em runtime e devolve a config vigente:

```bash
curl -s -X POST http://localhost:3000/_test/erp-config \
  -H 'content-type: application/json' -d '{"permanentFailureRate":1}'
```

```json
{"latencyMs":0,"transientFailureRate":0,"permanentFailureRate":1}
```

<!-- Seções conceituais (Concorrência, Idempotência, Outbox, Resiliência, Cache, Observabilidade) entram aqui, antes de Limitações. -->

## Limitações (fora de escopo, com o equivalente de produção)

| Fora do PoC | Equivalente de produção |
| --- | --- |
| Autenticação | `customerId` no corpo é stub; OIDC/JWT no gateway |
| Pagamento | PSP com webhook e conciliação |
| Carrinho | serviço próprio ou sessão no front |
| Front-end | vitrine consumindo esta API |
| Deploy | container + orquestrador com healthcheck em `/health` |
| Banco de dados | Postgres; cada operação no `Map` tem o SQL equivalente registrado aqui |
| Docker | imagem Node slim multi-stage |
| Redis | cache distribuído no lugar do `Map` de cache em processo |
| OpenTelemetry | traces distribuídos; aqui só `correlationId` + métricas Prometheus |
| ORM / migração | SQL versionado por migração |
| Sincronizador com o ERP | CDC ou polling incremental alimentando réplica de leitura |
| Multi-tenant | isolamento por schema ou por linha com `tenant_id` |
| Circuit breaker no cliente do ERP | Breaker de três estados abrindo por taxa de erro numa janela deslizante, com half-open para sondar a recuperação |
| Rate limit | Na borda: gateway, CDN ou load balancer, com contador compartilhado |

## Circuit breaker e rate limit: por que um fica de fora e o outro é evolução

### Rate limit não pertence a este serviço

Rate limit é preocupação de borda. Ele fica no API gateway, na CDN ou no load balancer, onde existe visão do tráfego total e do cliente antes de ele chegar na aplicação.

Implementar aqui seria pior do que não ter: com N instâncias, cada uma teria seu próprio contador em memória e o limite efetivo viraria N vezes o configurado. Um limite que mente é mais perigoso que limite nenhum, porque alguém vai dimensionar capacidade contando com ele.

O que este serviço faz contra sobrecarga é outra coisa, e já está implementado: o `202` com fila absorve o pico sem cascatear. A fila cresce, a latência da resposta ao cliente não muda, e a degradação fica visível em `queue_depth` em vez de virar timeout. Isso é backpressure, e é a resposta arquitetural certa para o problema do enunciado.

Rate limit resolveria abuso e proteção de cota, que são problemas de borda e não estão no escopo destes três problemas.

### Circuit breaker é evolução real, e faltou por prazo

Diferente do rate limit, o breaker pertence a este serviço, no cliente do ERP. Ficou de fora por escopo, não por não caber no desenho.

O que já existe cobre o essencial: o retry classifica erro transitório de permanente, tem teto de 3 tentativas e orçamento total abaixo do TTL da reserva, então nada gira infinito e a compensação sempre acontece.

O que o breaker adiciona é economia sob falha prolongada. Com o ERP fora, o comportamento atual é cada pedido gastar suas 3 tentativas contra um serviço que não vai responder. Com centenas de pedidos por minuto, isso é a fila inteira queimando orçamento de retry e ocupando o worker com chamadas condenadas, além de somar latência de timeout a cada uma.

Com breaker: depois de um limiar de falhas numa janela, o circuito abre e as chamadas seguintes falham imediatamente, sem tocar a rede. O worker passa a reagendar rápido em vez de esperar timeout, e periodicamente um estado half-open deixa uma chamada passar para sondar se o ERP voltou. Se voltou, fecha; se não, reabre.

Onde ele entraria: como decorator em volta do `ErpClient`, na mesma fronteira que hoje o `FakeErpClient` ocupa. Nenhuma mudança no worker, porque a falha continua chegando como `Result` com `kind: 'TRANSIENT'`.

Interação com o orçamento de retry, que é o detalhe que importa: com o circuito aberto, o reagendamento precisa considerar o tempo até a próxima sondagem, senão as 3 tentativas se esgotam em segundos contra um circuito que não vai deixar nenhuma passar. O pedido falharia por breaker aberto e não por ERP indisponível, que é um diagnóstico pior.

Métricas que acompanhariam: um gauge de estado do circuito por dependência, e um contador de chamadas rejeitadas com o circuito aberto, separado de `erp_calls_total`, para não confundir "o ERP falhou" com "nem tentamos".

## Métricas

Extraídas de `src/obs/metrics.ts`; tudo num registry próprio, servido em `GET /metrics`. O registry também carrega as métricas default do Node (`collectDefaultMetrics`: event loop, heap, CPU).

| Métrica | Tipo | Labels | O que responde |
| --- | --- | --- | --- |
| `http_request_duration_seconds` | histogram | `method`, `route`, `status_class` | Latência por rota; `route` é o **padrão** da rota (`/orders/:orderId/status`), nunca o path resolvido; sem rota casada vira `unmatched` |
| `checkout_requests_total` | counter | `outcome` | Checkouts por desfecho de domínio: `accepted`, `replay`, `payload_mismatch`, `duplicate_sku`, `unknown_sku`, `no_stock` |
| `erp_calls_total` | counter | `outcome` | Chamadas de faturamento ao ERP: `success`, `transient_error`, `permanent_error` |
| `orders_processed_total` | counter | `result` | Entregas processadas pelo worker: `confirmed`, `retry_scheduled`, `failed`, `conflict`, `stale`, `duplicate` |
| `cache_hits_total` | counter | `key_type` | Hits por tipo de chave (prefixo antes do `:`) |
| `cache_misses_total` | counter | `key_type` | Execuções do loader — chamadas coalescidas pelo single-flight não contam |
| `cache_stale_served_total` | counter | — | Vezes que um valor expirado foi servido porque o loader falhou |
| `cache_age_seconds` | histogram | `key_type` | Idade real do valor servido no hit; buckets de 1 s a 30 min |
| `queue_depth` | gauge | — | Mensagens prontas para entrega (backoff agendado fica de fora) |
| `dlq_depth` | gauge | — | Mensagens estacionadas na DLQ |
| `outbox_pending` | gauge | — | Eventos que o relay ainda não publicou |

`sku`, `orderId` e `customerId` nunca viram label — só campo de log.

## Roteiro de demonstração em 5 minutos

Passos 2 a 6 pedem o servidor de pé num outro terminal: `npm run dev`.

**1. O par de concorrência** — a demonstração central do repositório:

```bash
npm test -- tests/concurrency.test.ts
```

Esperado: 2 testes verdes. O caso 1 (checkout real) dispara 100 requisições concorrentes contra 5 unidades vendíveis, em 10 rodadas — aceita **exatamente 5** em todas, com a invariante `confirmados + disponível == estoque inicial`. O caso 2, uma cópia com `await` entre a leitura e a escrita do estoque, oversella sob a mesma carga.

**2. Checkout devolvendo 202:**

```bash
curl -si -X POST http://localhost:3000/checkout \
  -H 'content-type: application/json' -H 'idempotency-key: demo-key-0001' \
  -d '{"customerId":"cust-1","items":[{"sku":"CAP-0002","qty":1}]}'
```

Esperado: `HTTP/1.1 202 Accepted`, corpo `{"orderId":"…","status":"PENDING"}` e header `Location: /orders/<orderId>/status`.

**3. Status do pedido** (o path veio no `Location`):

```bash
curl -s http://localhost:3000/orders/<orderId>/status
```

Esperado: `{"orderId":"…","status":"CONFIRMED","attempts":1,"totalCents":3490}` — o worker roda a cada 50 ms, então logo após o 202 já está `CONFIRMED`.

**4. ERP degradado, pedido em FAILED, estoque devolvido:**

```bash
curl -s -X POST http://localhost:3000/_test/erp-config \
  -H 'content-type: application/json' -d '{"permanentFailureRate":1}'

curl -s -X POST http://localhost:3000/checkout \
  -H 'content-type: application/json' -H 'idempotency-key: demo-key-0003' \
  -d '{"customerId":"cust-1","items":[{"sku":"CAP-0003","qty":5}]}'

curl -s http://localhost:3000/orders/<orderId>/status
```

Esperado no status: `"status":"FAILED"` com `"failureReason":"permanent validation error: invoice rejected by erp validation for order <orderId>"`. As 5 unidades eram **todo** o vendível de `CAP-0003`; a compensação devolveu o estoque, e a prova é recomprar as mesmas 5 unidades com o ERP restaurado:

```bash
curl -s -X POST http://localhost:3000/_test/erp-config \
  -H 'content-type: application/json' -d '{"permanentFailureRate":0}'

curl -s -X POST http://localhost:3000/checkout \
  -H 'content-type: application/json' -H 'idempotency-key: demo-key-0004' \
  -d '{"customerId":"cust-1","items":[{"sku":"CAP-0003","qty":5}]}'
```

Esperado: `202` — sem a compensação, seria `409`.

**5. Métricas contando a história:**

```bash
curl -s http://localhost:3000/metrics | grep -E '^(dlq_depth|erp_calls_total)'
```

Esperado:

```
erp_calls_total{outcome="success"} 2
erp_calls_total{outcome="permanent_error"} 1
dlq_depth 1
```

**6. Documentação viva:** abra `http://localhost:3000/docs` no navegador — o OpenAPI é gerado dos mesmos schemas que validam e serializam as rotas.

## Decisões e trade-offs

- Rotas `_test` (`/_test/boom`, `/_test/echo`) habilitadas só fora de produção, para exercitar 500 e 422 pela pipeline real (parser, validação, serialização e error handler) em vez de testar handlers isolados. Em produção elas não são registradas.
- Toda rota declara `response` para o sucesso e para `4xx`/`5xx` apontando para o `PROBLEM_SCHEMA`: no Fastify, schema de resposta é filtro (o `fast-json-stringify` remove campo não declarado, sem erro e sem log), não documentação. Exceção única: `GET /metrics` usa `schema: { hide: true }` porque a resposta é texto Prometheus, não JSON — um schema de string entregaria o payload ao serializador JSON.
- O id de correlação vindo do cliente só é aceito se casar com `[A-Za-z0-9_-]{8,64}`; fora disso cai para `randomUUID`. O valor termina em toda linha de log e num header de resposta, então valor arbitrário de cliente não entra.
- Requisição sem rota correspondente entra na métrica com `route="unmatched"`, nunca com o path cru: preserva a cardinalidade baixa do histograma.
- `npm run typecheck` cobre `src/` (o `rootDir`); os testes são exercitados pelo vitest em execução, sem segundo tsconfig.
- `disableRequestLogging` foi trocado pela forma nova `logController: new LogController({ disableRequestLogging: true })` porque o fastify 5.12 deprecou a opção de topo (FSTDEP023); o efeito é o mesmo e o log de acesso é o nosso.
- Dois fallbacks defensivos em `problem.ts` (`issue.message ?? 'invalid value'` e `STATUS_CODES[...] ?? 'Client Error'`) ficam contados como branch não coberto em vez de mascarados com `c8 ignore`: os limiares passam sem isso e o número fica honesto.
- A tradução de outcome de domínio em status HTTP acontece só na rota de checkout: o caso de uso devolve um union (`ACCEPTED`, `REPLAY`, `PAYLOAD_MISMATCH`, `UNKNOWN_SKU`, `NO_STOCK`) e não conhece HTTP. Cada erro tem `type` próprio em `https://casecellshop.dev/problems/*`.
- `AppDeps.container` é obrigatório, sem default interno: o composition root vive fora da camada HTTP, e produção e testes montam o app pelo MESMO caminho, `buildApp({ container: buildContainer() })`. O gancho de log para bug do handler da fila entra na inscrição (`subscribe(handler, onError)`), não na construção da fila — o container não sabe de log.
- SKU duplicado em `items` é 422 com type próprio, não soma implícita: duplicata é payload malformado do cliente, e somar em silêncio mascararia o bug de quem monta o carrinho — a intenção legítima se expressa num item só com qty maior. Ainda assim a validação opera sobre o agregado por SKU, então a garantia all-or-nothing do estoque não depende desse check de contrato.
- Dedup do worker por `eventId:tentativa`: dedup só por `eventId` bloquearia o próprio retry agendado, que é entrega nova legítima. O `Set` de dedup cresce sem limite; em produção seria uma tabela com TTL ou um cache com limite — num processo de vida curta como este PoC, o crescimento é irrelevante.
- Orçamento total de retry = metade do `RESERVATION_TTL_MS`, derivado da constante (nunca escrito à parte): o backoff exponencial d + 2d cabe inteiro no orçamento, então o sweeper nunca libera estoque de pedido ainda em faturamento.
- O ERP fake devolve `Result` tipado em vez de lançar, com `random` e `sleep` injetáveis e um único roll por chamada com faixas contíguas: o worker trata os dois sabores de falha exaustivamente e os testes são determinísticos, sem esperar relógio de parede.
- `queue_depth` mede só o que está pronto para entrega (`readyDepth`): mensagem em backoff agendado não é acúmulo e não deve disparar alerta. `outbox_pending` vigia o que o relay ainda não publicou, para excedente do lote não acumular em silêncio.
- Nos testes o app sobe com `startWorker: false` e os próprios testes dirigem `relayOutbox` e `drain` com clock fake; os `setInterval` reais existem só no processo de verdade e morrem no `onClose`.
- A guarda de produção de `POST /_test/erp-config` mora dentro do próprio `registerTestConfigRoute`, não em quem o chama: registrar essa rota em produção deixaria qualquer requisição derrubar o ERP.
- Em `/products`, preço, catálogo e disponibilidade compartilham um TTL único de minutos e a mesma entrada de cache, por simplicidade. Em produção seriam TTLs diferentes: preço/catálogo mudam raramente (minutos); disponibilidade muda a cada venda (segundos) — e a faixa existe justamente para o TTL curto acertar quase sempre.
- `cache_misses_total` conta execuções do loader: as chamadas coalescidas pelo single-flight não incrementam nada, então `hits/(hits+misses)` reflete o custo real no backend, não o número de requisições.
- No fallback stale, o cache relê a entrada depois da falha do loader em vez de usar a capturada antes dele: `invalidate` durante loader em voo vence o stale, senão o cache reintroduziria o dado que mandaram apagar. E o stale servido continua expirado — regravá-lo com TTL novo mascararia a degradação indefinidamente.
- O circuit breaker no cliente do ERP ficou de fora porque o retry classificado com teto já impede giro infinito; o ganho dele aparece sob falha prolongada com volume, que está fora do que este PoC demonstra. Rate limit não entrou porque é borda, não aplicação.
