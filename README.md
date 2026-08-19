# CaseCellShop — catálogo e checkout (PoC)

Prova de conceito executável das decisões de arquitetura que endereçam três problemas de produção da CaseCellShop: vitrine lenta (leitura batendo no ERP a cada acesso), overselling no checkout e faturamento lento amarrando a resposta ao cliente. Não é um e-commerce e não pretende ser; o valor está na clareza do mecanismo.

## Rodando

```bash
npm install && npm run dev   # sobe em http://localhost:3000
npm test                     # suíte vitest
npm run typecheck            # tsc --noEmit
npm run build && npm start   # build para dist/ e execução
```

Endpoints: `GET /products`, `POST /checkout`, `GET /orders/:orderId/status`, `GET /health`, `GET /metrics`, `GET /docs` (OpenAPI em `/docs/json`). Fora de produção existem também `POST /_test/erp-config`, que ajusta latência e taxa de falha do ERP fake em runtime, e `GET /_test/boom`, `GET /_test/boom-string`, `GET /_test/app-error` e `POST /_test/echo`, usados pelos testes de contrato de erro.

## Fatias

- **Fundação:** app Fastify com `correlationId` por requisição em `AsyncLocalStorage`, log NDJSON estruturado com pino, erros em `application/problem+json`, métricas prom-client em registry próprio exposto em `/metrics`, e OpenAPI gerado dos próprios schemas das rotas.
- **Checkout e pedidos:** domínio puro (estoque, reserva, pedido com tabela de transições), caso de uso síncrono de checkout com idempotência e outbox, e a camada HTTP traduzindo outcome em status.
- **Fila e worker:** outbox → relay → fila em processo → worker com retry/backoff, DLQ e compensação; ERP fake com latência e taxa de falha configuráveis em runtime via `POST /_test/erp-config`.
- **Vitrine e cache:** `GET /products` paginado servindo a faixa de disponibilidade (nunca a contagem), atrás de um `getOrSet` com single-flight, jitter de TTL, idade real medida em `cache_age_seconds` e fallback stale quando o loader falha.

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
