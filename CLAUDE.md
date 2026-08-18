# CLAUDE.md

## O que é este projeto

Serviço de catálogo e checkout da CaseCellShop, varejista de capinhas de celular em hipercrescimento.

Este repositório é uma **prova de conceito executável**. Ele existe para demonstrar, rodando, as decisões de arquitetura que endereçam três problemas de produção. Não é um e-commerce e não pretende ser.

## Princípios desta prova de conceito

O valor daqui está na clareza do mecanismo, não na quantidade de camadas. Isso não é atalho, é o critério de projeto.

1. **Simplicidade explicada vence abstração bem feita.** Uma solução direta com o trade-off registrado no README é melhor do que uma indireção elegante que ninguém consegue defender numa code review.
2. **Sem abstração especulativa.** Nada de interface com uma implementação só, camada que apenas repassa chamada, ou generic que não é usado duas vezes.
3. **Fatia vertical por vez**, funcionando ponta a ponta e com teste junto, antes de começar a próxima. Nunca deixe fatia pela metade.
4. **Implemente direto.** Não proponha plano nem peça aval, exceto quando a tarefa contradiz algo deste arquivo.
5. **Zero dependência além da lista.** Se achar que falta uma, resolva à mão e me diga em uma linha.
6. Se o escopo de uma tarefa crescer além do descrito aqui, **pare e avise** em vez de continuar.

### 7. Investigação vira teste, nunca script

**Não crie arquivos fora de `src/` e `tests/`.** Nada em `scratchpad`, nada em `/tmp`, nada de `probe-*`, `repro-*`, `check-*`, `stress-*` na raiz do repositório.

Se precisa verificar como algo se comporta, escreva o caso em `tests/` com `expect()` e rode `npm test`. Comportamento que vale investigar vale ficar coberto; comportamento que não vale ficar coberto não vale investigar.

Três sinais de que você saiu do caminho, e em qualquer um deles **pare e me pergunte**:

* está filtrando a saída com `grep` ou `tail` para conseguir ler o resultado. Isso é inspeção visual, não medição. Teste com asserção não precisa de filtro.
* está editando o próprio script de investigação, ou criando a segunda versão dele (`stress2`, `probe-fix`). Você está depurando a sonda, não o código.
* está contornando resolução de módulo com `--prefix`, cópia de arquivo ou troca de extensão. O lugar certo do arquivo é dentro do projeto.

Se um teste falhar e a causa não estiver clara em dois minutos de leitura, **pare e me diga o que falhou**. Não abra investigação paralela.

## Os três problemas

1. **Vitrine lenta.** A leitura bate no ERP a cada acesso, então a carga cresce proporcional ao tráfego.
2. **Overselling.** Clientes compram item sem estoque no checkout.
3. **Checkout frágil.** O faturamento no ERP é lento e a resposta ao cliente está amarrada a ele.

O ERP é fonte de verdade de estoque, preço e faturamento, com acesso somente leitura e sem permissão para alterar rotinas, tabelas ou código.

## Stack

Node 22, TypeScript, ESM, Fastify, Vitest, tsx.

Dependências: `fastify`, `@fastify/swagger`, `@fastify/swagger-ui`, `prom-client`, `pino`. Dev: `typescript`, `tsx`, `vitest`, `@types/node`. Nada mais.

Schema das rotas em **JSON Schema puro** do Fastify, não zod. O tipo do body é escrito à mão. Uma fonte só de verdade para validação, serialização e OpenAPI, sem camada de inferência no meio.

**Persistência: `Map` em memória.** Sem banco, sem Docker, sem ORM. Mantém visível o mecanismo de atomicidade que este PoC existe para demonstrar, e o README registra o SQL equivalente de cada operação.

`npm install && npm run dev` sobe tudo.

## Decisões travadas

**Seção crítica síncrona.** A função que faz dedup de idempotência, reserva estoque, cria o pedido e enfileira o evento é inteiramente síncrona. **Nenhum `await` dentro dela.** É a ausência de ponto de suspensão que garante atomicidade no event loop. Se precisar de um `await` ali, pare e me pergunte. Não resolva com mutex.

**Estoque.** `available = onHand - safetyStock - reserved`, com os três campos separados para distinguir divergência real de reserva em voo. Decremento condicional: verifica e muta na mesma operação, nunca read-then-write. SQL equivalente, para o README:

```sql
UPDATE stock SET reserved = reserved + :qty
 WHERE sku = :sku AND (on_hand - safety_stock - reserved) >= :qty;
```

**Reserva.** Registro durável com `HELD`, `CONFIRMED`, `RELEASED`, TTL de 15 min e `expiresAt`. Expiração preguiçosa na própria transação. Nunca vive em cache.

**Checkout.** `POST /checkout` responde **202** com `{ orderId, status }` e header `Location`. N itens, all-or-nothing: valida os N antes de mutar qualquer um. Preço snapshot do catálogo, gravado na linha do pedido. `customerId` no corpo, stub explícito de autenticação.

**Pedido.** `PENDING → PROCESSING → CONFIRMED | FAILED`, com as transições numa tabela de dados e não em `if/else`. Falha definitiva compensa: reserva vai a `RELEASED` e o estoque é devolvido.

**Fila.** Em processo, array mais `setInterval`. Worker chama o ERP fake. Retry com backoff, teto de 3 tentativas, e orçamento total de retry **abaixo do TTL da reserva**, para o sweeper nunca liberar estoque de pedido ainda em faturamento. Falha definitiva vai para DLQ com o motivo registrado. Limpe os intervalos no `onClose`, senão os testes penduram.

**Idempotência.** Header `Idempotency-Key` obrigatório, escopo por `customerId`, fingerprint do corpo. Replay com mesmo corpo devolve **202 idêntico**, com o mesmo `orderId`. Corpo diferente é 422. Falha de negócio não grava a chave, para não bloquear retry legítimo. No worker, dedup por `eventId`, porque fila é entrega ao menos uma vez.

**Cache.** Um `getOrSet(key, ttlMs, loader)` concentrando quatro comportamentos: hit medindo `cache_age_seconds`, single-flight por chave, jitter no TTL, e fallback para valor stale quando o loader falha. TTL de catálogo em minutos, de disponibilidade em segundos.

**Disponibilidade em faixa, nunca número exato:** `OUT_OF_STOCK` (0), `LAST_UNITS` (1 a 3), `LOW` (4 a 10), `AVAILABLE` (acima de 10). A faixa muda muito menos que a contagem, então TTL curto acerta quase sempre.

**Observabilidade.** `correlationId` gerado no `genReqId`, guardado em `AsyncLocalStorage` chamando a continuação dentro do `run` (nunca `enterWith`), e injetado em toda linha pelo `mixin` do pino. Métricas via `prom-client` num registry próprio, expostas em `/metrics`. O label de rota usa o **padrão** da rota (`request.routeOptions.url`), nunca o path resolvido. **`sku` e `orderId` nunca viram label de métrica**, só campo de log.

**Erros** em `application/problem+json`, sempre com `correlationId` no corpo. Toda rota declara `response` para o status de sucesso **e para `'4xx'` e `'5xx'`**, apontando para o mesmo `PROBLEM_SCHEMA`, que precisa listar `type`, `title`, `status`, `detail`, `correlationId` e `errors`.

Motivo, para não ser reinvestigado: o `fast-json-stringify` **remove do payload qualquer campo que o schema não declare**, sem erro e sem log. Schema de resposta no Fastify não é documentação, é filtro. Um `PROBLEM_SCHEMA` sem `errors` faria a resposta 422 perder o array de erros de campo silenciosamente.

## Endpoints

`GET /products`, `POST /checkout`, `GET /orders/:orderId/status`, `GET /health`, `GET /metrics`, `GET /docs`.

Mais `POST /_test/erp-config`, habilitado só em dev, para reproduzir degradação e falha do ERP sem recompilar.

## Testes obrigatórios

**O par de concorrência.** Duas implementações lado a lado no mesmo arquivo: o checkout real, com N requisições concorrentes no mesmo SKU, sem overselling; e uma versão ingênua com `await` entre a leitura e a escrita do estoque, causando overselling. É o que transforma a regra central deste repositório de afirmação em demonstração.

Mais: invariante `confirmados + disponivel == estoque_inicial`; replay de idempotência e corpo divergente; 422 de validação chegando com `errors[]` preenchido; 500 devolvendo `problem+json` sem vazar a mensagem interna; miss seguido de hit e single-flight no cache; compensação com o ERP falhando.

## Fora de escopo

Autenticação, pagamento, carrinho, front-end, deploy, banco de dados, Docker, Redis, OpenTelemetry, ORM, migração, sincronizador com o ERP, multi-tenant. Não implemente nada disso, mesmo que pareça natural.

Cada item desta lista vira uma linha na seção de limitações do README, com o equivalente de produção ao lado.

## Commits

Título e nada mais, uma linha, em inglês, no formato `tipo(escopo): descrição`, sem rodapé de atribuição. Um contexto por commit: se o diff mistura duas preocupações, são dois commits.

Tipos: `feat`, `fix`, `refactor`, `test`, `docs`, `chore`, `build`.
Escopos: `checkout`, `stock`, `cache`, `queue`, `worker`, `http`, `obs`, `domain`, `docs`, `build`.

## Pronto quando

* Compila sem erro de tipo (`npm run typecheck`)
* `npm run test:cov` passa nos limiares configurados no `vitest.config.ts`
* Log estruturado com `correlationId` no caminho novo
* Uma linha em "Decisões e trade-offs" no README quando a tarefa envolveu escolha

### Cobertura

Os limiares vivem no `vitest.config.ts` e são a fonte de verdade. Não os
consulte de memória e **nunca os altere para fazer a suíte passar**. Se você
acha que um limiar está errado, pare e me diga.

Toda fatia termina com `npm run test:cov` verde. Fatia que baixa a cobertura
não está pronta, mesmo com todos os testes passando.

Quando faltar cobertura, na ordem:

1. **Escreva o teste que exercita o caminho, com asserção sobre o
   comportamento.** Ramo descoberto em tratamento de erro é caminho de erro que
   nunca executou, que é justamente onde bug se esconde.
2. Se o caminho for **genuinamente inalcançável** (fallback defensivo que o
   TypeScript não consegue provar impossível), marque com
   `/* c8 ignore next -- motivo */` e o motivo escrito. Excluir com
   justificativa é resposta legítima; teste artificial não é.
3. Se não for nem um nem outro, **pare e me pergunte**.

Proibido: teste que executa a linha sem asseverar nada só para subir o número;
`expect(true).toBe(true)`; asserção só de status code quando o que importa é o
corpo; e alterar `include`, `exclude` ou `thresholds` sem eu pedir.

Branch coverage vale mais que line coverage aqui. Um arquivo com 100% de linhas
e 60% de branches tem caminhos de decisão inteiros nunca executados.