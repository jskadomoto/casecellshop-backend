# PROMPTS

Registro das interações com o agente durante a implementação. Cada entrada segue o formato: contexto passado, o que veio, o que aceitei, o que rejeitei e por quê.

## 1. Checkout / SKU duplicado

- **Contexto passado:** etapa 3, com domínio, stores, casos de uso e container escritos por mim e a regra "Se algo no que eu escrevi estiver inconsistente com o resto do repositório, pare e me diga antes de mudar".
- **O que veio:** o agente parou e reportou em vez de corrigir por conta: a validação era por item e a mutação era cumulativa, então dois itens com o mesmo SKU passavam na validação e a segunda reserva podia falhar no meio do loop, vazando a primeira — quebra do all-or-nothing. Apresentou três opções: (a) outcome `DUPLICATE_SKU` com 422, (b) agregação por SKU antes da validação, (c) compensar no segundo loop.
- **O que aceitei:** o reporte em si, e as opções (a) e (b) juntas — meu prompt: "Vá com (a) e (b) juntas, não são alternativas."
- **O que rejeitei e por quê:** a opção (c), porque rollback manual dentro da seção crítica é exatamente o que a validação em duas passadas existe para evitar. Além disso, (a) sozinha seria um check de contrato que alguém pode remover depois; (b) é o que restaura a garantia estruturalmente.

## 2. Cache / stale capturado antes do loader

- **Contexto passado:** etapa 5, spec do `getOrSet` com os quatro comportamentos (hit com idade real, single-flight, jitter, fallback stale).
- **O que veio:** implementação em que o fallback stale usava a entrada capturada **antes** de chamar o loader.
- **O que aceitei:** o restante do cache como veio.
- **O que rejeitei e por quê:** o entry capturado — `invalidate` durante loader em voo faria o catch servir exatamente o dado que mandaram apagar. Meu prompt: "O entry usado no fallback stale é capturado antes do loader... no catch, releia `entries.get(key)`... Se a releitura devolver undefined, propague o erro." Corrigido com teste de invalidate no meio do voo.

## 3. Fundação / response schema em GET /metrics

- **Contexto passado:** etapa 1, com a regra de que toda rota declara `response` para o sucesso e para `4xx`/`5xx` apontando para o `PROBLEM_SCHEMA`.
- **O que veio:** a rota `GET /metrics` com `response: { 200: { type: 'string' }, ...problemResponses('4xx','5xx') }`, aplicando a regra geral também ali.
- **O que aceitei:** as demais rotas com `PROBLEM_SCHEMA` em `4xx`/`5xx` — a regra continua valendo para todo o resto.
- **O que rejeitei e por quê:** o schema de string. Meu prompt: "A rota GET /metrics tem response schema declarado? Se tiver algo como `{ 200: { type: 'string' } }`, remova e use `schema: { hide: true }`. O fast-json-stringify serializaria o texto Prometheus como string JSON, com aspas e quebras escapadas, e quebraria qualquer scraper. Se já estiver hidden, não mexa." O `hide: true` ainda tira do OpenAPI uma rota que não tem o que fazer lá. Ficou registrada no README como a única exceção à regra de contrato, com comentário no código para ninguém reintroduzir.

## 4. Rota /_test/erp-config / guarda de produção

- **Contexto passado:** etapa 4, rota de configuração do ERP fake para reproduzir degradação e falha em runtime, sem recompilar.
- **O que veio:** `registerTestConfigRoute` registrando a rota incondicionalmente, com um comentário no topo dizendo "habilitada só fora de produção". Nenhuma verificação de `NODE_ENV` dentro da função: a garantia dependia inteiramente de quem chamasse lembrar de envolver a chamada num `if`.
- **O que aceitei:** o schema do corpo, com `minProperties: 1` e limites por campo, e o handler.
- **O que rejeitei e por quê:** o comentário sem código por trás. Meu prompt: "A guarda vai DENTRO de `registerTestConfigRoute`, não em quem chama: se `process.env.NODE_ENV === 'production'`, retorne sem registrar nada e logue um info dizendo que a rota foi omitida. Assim a garantia não depende de quem compõe o app lembrar dela." O risco concreto era a rota subir em produção e qualquer requisição derrubar o ERP ajustando a taxa de falha para 1. Comentário que promete o que o código não cumpre é pior que comentário nenhum, porque quem lê para de verificar. Coberto por teste com `NODE_ENV=production` asseverando 404 em problem+json.

## 5. Etapa 4b / reversão do container

- **Contexto passado:** o app montado com `buildApp({ container: buildContainer() })` desde a etapa 3.
- **O que veio:** para ligar o log de erro do handler da fila, o agente montou um container default dentro do `buildApp`, tornando `AppDeps.container` opcional.
- **O que aceitei:** a necessidade do gancho de log em si.
- **O que rejeitei e por quê:** o default interno põe o composition root dentro da camada HTTP e faz produção e testes montarem o app por caminhos diferentes — sendo o menos exercitado o que roda de verdade. Meu prompt: "A divergência do container precisa voltar... `subscribe: (handler, onError?)`... buildContainer volta a não saber de log; main.ts volta a chamar `buildApp({ container: buildContainer() })`; AppDeps.container volta a ser obrigatório, sem default interno."

## 6. Fila / depth contra readyDepth na métrica

- **Contexto passado:** etapa 4, fila em processo com `publishDelayed` para backoff e gauge `queue_depth`.
- **O que veio:** o gauge alimentado pelo `depth()` total da fila.
- **O que aceitei:** a fila em si — o código funcionava; o bug era de métrica, não de código.
- **O que rejeitei e por quê:** contar mensagem em backoff agendado como `queue_depth` faria alerta disparar sem haver acúmulo real — mensagem esperando a própria janela de retry não é fila crescendo. `depth` continua como total; `readyDepth(nowMs)` alimenta o gauge.

## 7. Relay / teste protegendo a ordem de publicação

- **Contexto passado:** etapa 4, relay do outbox com a ordem publish antes de `markPublished` (pior caso é redelivery, que o dedup do worker absorve).
- **O que veio:** a ordem já estava certa no código; o que faltava era TESTE — a fila em memória nunca falha no publish, então nada impedia inverter a ordem num refactor futuro sem nenhum teste quebrar.
- **O que aceitei:** o relay como estava.
- **O que rejeitei e por quê:** a ausência de proteção. Exigi um teste com uma fila cujo `publish` lança, asseverando que o evento continua não publicado no outbox — a inversão da ordem passaria a perder o evento e o teste pega isso.

## 8. ERP fake / dois sorteios distorcendo as taxas

- **Contexto passado:** etapa 4, ERP fake com `latencyMs`, `transientFailureRate` e `permanentFailureRate` configuráveis.
- **O que veio:** cada `invoice` consumia dois valores do gerador — um sorteio para falha permanente, outro para transiente.
- **O que aceitei:** o contrato `Result` tipado em vez de exceção.
- **O que rejeitei e por quê:** com permanent 0.1 e transient 0.1, a chance real de transiente era 10% dos 90% restantes, não 10% — as taxas não eram independentes como os nomes sugeriam. E dois sorteios por chamada tornam confuso qualquer teste com gerador determinístico. Corrigido para um roll único com faixas contíguas (`roll < permanent`; `roll < permanent + transient`; senão sucesso), mais `sleep` injetável para teste determinístico.

## 9. Products / verificar a config do Ajv antes de afirmar

- **Contexto passado:** etapa 5, rota `GET /products` com defaults de `limit`/`offset` no schema e comentário atribuindo o preenchimento ao `useDefaults` do Ajv. Entrada de PROCESSO: a correção foi sobre como afirmar comportamento, não sobre código errado.
- **O que veio:** o comentário afirmando o comportamento sem evidência da configuração real.
- **O que aceitei:** a rota e o cache por `limit`/`offset`.
- **O que rejeitei e por quê:** afirmação de comportamento de biblioteca sem conferir — meu prompt: "Confirme lendo a configuração do Ajv [...] Se estiver ligado, adicione um teste que prova [que a requisição sem query compartilha a entrada de cache com os defaults explícitos]. Se estiver desligado, me diga antes de mudar qualquer coisa." O agente leu a configuração instalada, confirmou `useDefaults: true`, escreveu o teste — e reportou que `removeAdditional` também está ligado (query desconhecida é removida em silêncio em vez de virar 422), em vez de alterar a configuração por conta.

## 10. Fundação / teste de correlação amarrando requisição à linha de log

- **Contexto passado:** etapa 1, teste de 20 requisições concorrentes provando o isolamento do `AsyncLocalStorage`.
- **O que veio:** um teste que comparava o CONJUNTO de correlationIds das respostas com o conjunto presente nos logs.
- **O que aceitei:** a carga concorrente e a leitura dos logs reais capturados.
- **O que rejeitei e por quê:** o teste passava mas provava menos do que dizia — comparando conjuntos, ele aprovaria mesmo com dois ids trocados entre si, que é exatamente a falha de AsyncLocalStorage que ele deveria pegar. Corrigido para cada requisição mandar um path distinto e a asserção amarrar aquele correlationId àquela linha de log específica.

## Outras correções

Correções menores, registradas de forma resumida:

- **Cobertura:** regras substituindo o "Pronto quando" do CLAUDE.md; cada gap de cobertura auditado e explicado antes de qualquer teste novo ser aceito.
- **Fila / lote de correções:** poison message isolada com try/catch por mensagem + `onError` na inscrição; segundo `subscribe` lança; `deadAtMs` vindo do Clock, não de `Date.now()`.
- **Worker:** dedup por `eventId:tentativa` (só `eventId` bloquearia o retry legítimo); orçamento de retry derivado de `RESERVATION_TTL_MS` com guarda contra divisão degenerada.
- **Testes de fila / poison:** poison na primeira posição do lote provava de menos; movida para o meio.
- **Testes / higiene:** `close` no fim do teste vaza app em caso de falha — `afterEach` em todos; e2e do caminho de falha via `/_test/erp-config` acrescentado como roteiro da demonstração.
- **Testes de cache:** resíduo `cache: _` removido (e constatado `noUnusedLocals` desligado no tsconfig); margem do teste de jitter além do teto real; terceiro ato `'recovered'` provando que stale servido não é regravado com TTL novo.
- **Investigação vira teste:** proibição de scripts de sonda em `/tmp` ou scratchpad, acrescentada ao CLAUDE.md depois de uma sequência de investigações fora do repositório. Comportamento a verificar vira caso em `tests/` com asserção; se a causa de uma falha não estiver clara, o agente para e reporta em vez de abrir investigação paralela.
- **Etapa final / README:** a proposta de restruturação recebeu de volta a seção "Circuit breaker e rate limit" com os argumentos ditados e duas linhas novas em Limitações.