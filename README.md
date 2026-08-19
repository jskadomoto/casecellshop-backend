# CaseCellShop — catálogo e checkout (PoC)

Prova de conceito executável das decisões de arquitetura que endereçam três problemas de produção da CaseCellShop: vitrine lenta (leitura batendo no ERP a cada acesso), overselling no checkout e faturamento lento amarrando a resposta ao cliente. Não é um e-commerce e não pretende ser; o valor está na clareza do mecanismo.

## Rodando

```bash
npm install && npm run dev   # sobe em http://localhost:3000
npm test                     # suíte vitest
npm run typecheck            # tsc --noEmit
npm run build && npm start   # build para dist/ e execução
```

Endpoints desta fatia: `GET /health`, `GET /metrics`, `GET /docs` (OpenAPI em `/docs/json`). Fora de produção existem também `GET /_test/boom`, `GET /_test/boom-string`, `GET /_test/app-error` e `POST /_test/echo`, usados pelos testes de contrato de erro.

## Fatias

- **Fundação (esta):** app Fastify com `correlationId` por requisição em `AsyncLocalStorage`, log NDJSON estruturado com pino, erros em `application/problem+json`, métricas prom-client em registry próprio exposto em `/metrics`, e OpenAPI gerado dos próprios schemas das rotas.

## Decisões e trade-offs

- Rotas `_test` (`/_test/boom`, `/_test/echo`) habilitadas só fora de produção, para exercitar 500 e 422 pela pipeline real (parser, validação, serialização e error handler) em vez de testar handlers isolados. Em produção elas não são registradas.
- Toda rota declara `response` para o sucesso e para `4xx`/`5xx` apontando para o `PROBLEM_SCHEMA`: no Fastify, schema de resposta é filtro (o `fast-json-stringify` remove campo não declarado, sem erro e sem log), não documentação. Exceção única: `GET /metrics` usa `schema: { hide: true }` porque a resposta é texto Prometheus, não JSON — um schema de string entregaria o payload ao serializador JSON.
- O id de correlação vindo do cliente só é aceito se casar com `[A-Za-z0-9_-]{8,64}`; fora disso cai para `randomUUID`. O valor termina em toda linha de log e num header de resposta, então valor arbitrário de cliente não entra.
- Requisição sem rota correspondente entra na métrica com `route="unmatched"`, nunca com o path cru: preserva a cardinalidade baixa do histograma.
- `npm run typecheck` cobre `src/` (o `rootDir`); os testes são exercitados pelo vitest em execução, sem segundo tsconfig.
- `disableRequestLogging` foi trocado pela forma nova `logController: new LogController({ disableRequestLogging: true })` porque o fastify 5.12 deprecou a opção de topo (FSTDEP023); o efeito é o mesmo e o log de acesso é o nosso.
- Dois fallbacks defensivos em `problem.ts` (`issue.message ?? 'invalid value'` e `STATUS_CODES[...] ?? 'Client Error'`) ficam contados como branch não coberto em vez de mascarados com `c8 ignore`: os limiares passam sem isso e o número fica honesto.
- A tradução de outcome de domínio em status HTTP acontece só na rota de checkout: o caso de uso devolve um union (`ACCEPTED`, `REPLAY`, `PAYLOAD_MISMATCH`, `UNKNOWN_SKU`, `NO_STOCK`) e não conhece HTTP. Cada erro tem `type` próprio em `https://casecellshop.dev/problems/*`.
- `AppDeps.container` é opcional com default `buildContainer()`: `buildApp()` sem deps continua válido para dev e para os testes de gating; `main.ts` passa o container explicitamente.
- SKU duplicado em `items` é 422 com type próprio, não soma implícita: duplicata é payload malformado do cliente, e somar em silêncio mascararia o bug de quem monta o carrinho — a intenção legítima se expressa num item só com qty maior. Ainda assim a validação opera sobre o agregado por SKU, então a garantia all-or-nothing do estoque não depende desse check de contrato.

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
