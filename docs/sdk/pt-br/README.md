# SDK do MuxPay

Status: **Implementado** (K-01 a K-07). O SDK está publicado no npm como `@muxpay/sdk` (só testnet, sem auditoria). Esta é a referência do `@muxpay/sdk`: o que ele tem, como cada chamada se comporta e o que ela lança. Se você quer rodar algo primeiro, vá para o [quickstart](quickstart.md).

O `@muxpay/sdk` é um cliente TypeScript da [API do MuxPay](../../api/README.md), mais dois helpers que não dependem da API: um que verifica um webhook e outro que monta uma transferência Stellar sem assinatura para um endereço `W…`. Ele **não tem dependências em runtime** (ADR-0009): usa só o `fetch` e o `crypto` da plataforma.

```ts
import { MuxPay } from "@muxpay/sdk";

const muxpay = new MuxPay({ baseUrl: "https://api.example.com", apiKey: process.env.MUXPAY_API_KEY! });

const customer = await muxpay.customers.create({ externalId: "acme", name: "Acme" });
const destination = await muxpay.destinations.create({ customerId: customer.id, vaultId });
console.log(destination.wAddress); // W…: o endereço que esse cliente paga

for await (const payment of muxpay.payments.list({ customerId: customer.id })) {
  console.log(payment.status, payment.amount, payment.txHash);
}
```

## Conteúdo

| Página | O que tem nela |
|---|---|
| [Quickstart](quickstart.md) | De um checkout limpo até um cliente, seus saldos e um webhook verificado, com comandos para copiar |
| [Configuração](configuration.md) | As opções do cliente, timeouts, retries, chaves de idempotência, um `fetch` próprio e o aviso de navegador |
| [Referência da API](api-reference.md) | Cada recurso e método: assinatura, parâmetros, resultado, rota HTTP, escopo e os erros que ele pode lançar |
| [Erros](errors.md) | As classes de erro, os valores estáveis de `code`, quais falhas são repetidas e como tratar cada uma |
| [Webhooks](webhooks.md) | Como verificar uma entrega, o catálogo de eventos com payloads de exemplo, receptores para Node e frameworks comuns, rotação do segredo |
| [Helper de envio](stellar.md) | `buildSacTransfer`: pagar um endereço `W…` a partir de um programa, com os passos de assinatura e envio em volta |
| [Receitas](recipes.md) | Respostas curtas para tarefas comuns: cadastrar um cliente, ler saldos, tratar pagamentos sem atribuição, estornar, conciliar, testar o seu código |
| [Exemplos](examples.md) | Quatro programas completos: um checkout com webhook, um script de pagador, uma conciliação noturna, um extrato em CSV |
| [Solução de problemas](troubleshooting.md) | As mensagens que você vai encontrar e o que mudar, e um FAQ curto |
| [Contribuindo](contributing.md) | Como compilar, testar e estender o SDK, e as regras que ele segue |

## O que o cliente faz por você

| Comportamento | Detalhe |
|---|---|
| Autenticação | `Authorization: Bearer <key>` em toda chamada; a chave fica num campo privado e nunca aparece num erro |
| Id da requisição | Um `X-Request-Id` por chamada, o mesmo em cada retry; o id da própria API fica em `error.requestId` |
| Timeouts | `timeoutMs` por tentativa (10 s por padrão) |
| Retries | Erros de rede, timeouts, `429` e `5xx`, com backoff exponencial e jitter; `Retry-After` respeitado; nunca um `4xx` que não seja `429` |
| Idempotência | Um `Idempotency-Key` gerado em toda chamada que altera algo, reaproveitado em cada retry; ou a sua própria chave, se você passar uma |
| Paginação | Async iterators preguiçosos sobre páginas por cursor |
| Erros tipados | Uma classe para cada tipo de falha, com um `code` estável |
| Dados tipados | Toda requisição e resposta tem um tipo TypeScript |
| Verificação de webhook | Assinatura, janela contra replay, comparação em tempo constante e um evento tipado, numa chamada só |
| Envio seguro | Uma transferência Stellar sem assinatura para um endereço `W…`; o SDK nunca assina e nunca vê uma chave secreta |

Os detalhes de cada um estão em [configuração](configuration.md).

## Instalação e requisitos

```bash
npm install @muxpay/sdk
```

Ele precisa do **Node 24** (a versão em que é testado) ou de outro runtime com `fetch` global e o `randomUUID` da Web Crypto. As declarações TypeScript vêm junto, para `import` e para `require`. O ponto de entrada `@muxpay/sdk/stellar` também precisa do peer opcional `@stellar/stellar-sdk` 17.3.0 ou mais novo (`npm install @stellar/stellar-sdk`); nenhum outro precisa.

Para mexer no próprio SDK, use o workspace do repositório. A partir da raiz:

```bash
npm ci
npm run build:packages
```

Depois, dependa dele a partir de outro pacote do workspace (`"@muxpay/sdk": "*"`) e importe pelo nome.

## Três pontos de entrada

| Import | O que ele traz | Observações |
|---|---|---|
| `@muxpay/sdk` | `MuxPay` (o cliente), as classes de erro, os tipos de toda requisição e resposta | Carrega no navegador, mas veja o [aviso de navegador](configuration.md#rodando-em-um-navegador) |
| `@muxpay/sdk/webhooks` | `verifyWebhook`, `verifyWebhookSignature`, os tipos de evento e as constantes | Usa `node:crypto`, então é para servidores. É um ponto de entrada separado para que a raiz continue carregando no navegador |
| `@muxpay/sdk/stellar` | `buildSacTransfer`, `SacTransferError` | Precisa do `@stellar/stellar-sdk` 17.3.0 ou mais novo, uma peer dependency **opcional**: instale só se você usar esse ponto de entrada |

Os três funcionam com ES modules (`import`) e com CommonJS (`require`).

## O modelo em cinco linhas

- Um **cliente** (`customer`) é alguém de quem você recebe. O `externalId` é o seu próprio id para ele.
- Um **vault** é o contrato Soroban que recebe o dinheiro, e um **asset** é um Stellar Asset Contract (SAC) que o vault aceita. Os dois são registrados uma vez por um operador.
- Um **destino** (`destination`) dá a um cliente um endereço em um vault: um endereço `W…`, que é o vault mais um mux id. Quem consegue pagar um endereço `W…` está pagando aquele cliente.
- Um **pagamento** (`payment`) é uma transferência que o indexador leu da rede. Ele é `confirmed` (chegou a um destino, então pertence a um cliente), `unattributed` (chegou ao vault sem um destino conhecido) ou `reversed` (um administrador o tirou do livro-razão).
- Um **endpoint de webhook** é uma URL sua que o MuxPay chama quando um pagamento é lançado. Cada chamada é assinada; você a verifica com `verifyWebhook`.

A [visão do produto](../../product/vision.md) e a [visão geral da arquitetura](../../architecture/overview.md) explicam o porquê.

## Convenções que você vai ver em todo lugar

- **Valores são strings em unidades-base**, nunca números. `"250000000"` de um asset com 7 casas decimais são 25 unidades. Um `number` do JavaScript não comporta todos os valores que um asset Stellar pode ter, então a API e o SDK nunca usam um. Use `BigInt` para somar ou comparar; veja [mostrar um valor para uma pessoa](recipes.md#mostrar-um-valor-para-uma-pessoa).
- **Ids são UUIDs**, exceto o `muxId` (uma string de dígitos que não cabe num number do JavaScript) e os números de ledger de um vault (`registeredFromLedger`, uma string; ledgers têm 64 bits). O `ledger` de um pagamento é um number comum.
- **Datas e horas são strings ISO 8601** em UTC.
- **Listas são async iterables preguiçosos**: o `for await` percorre todas as páginas e mantém uma página na memória. O `.page()` lê exatamente uma. Veja [paginação](api-reference.md#paginação).
- **Toda chamada que altera algo leva um `Idempotency-Key`**, gerado para você, então uma chamada repetida não roda duas vezes. Veja [idempotência](configuration.md#idempotência).
- **As falhas são tipadas**: capture `MuxPayError` para qualquer coisa que o SDK lance e use `switch` em `error.code`, nunca na mensagem. Veja [erros](errors.md).

## Chaves de API e escopos

O cliente envia uma chave de API como `Authorization: Bearer`. Os escopos da chave decidem o que ela pode chamar:

| Escopo | O que a chave pode |
|---|---|
| `read` | Todo `GET` |
| `write` | Todo `POST`, `PATCH`, `PUT` e `DELETE` nos recursos do seu tenant |
| `admin` | As rotas de operador: registrar assets e vaults, gerenciar endpoints de webhook e chaves de API, corrigir o livro-razão. Ele vem **somando** a `read` ou `write`; um escopo não implica o outro |

Dê a cada serviço o menor conjunto de que ele precisa. Um dashboard que só mostra dados quer uma chave `read`; um receptor que nunca chama a API não quer nenhuma. [`apiKeys.current()`](api-reference.md#apikeys) diz a um cliente o que a própria chave dele pode fazer. A referência da API marca o escopo que cada método exige.

## O que o SDK não cobre

A API tem rotas que ainda não têm método: o relatório de saldos do vault, estorno e atribuição de pagamentos, ajustes, execuções de conciliação e o log de entregas de webhook. Elas são acessíveis pelo mesmo cliente com `muxpay.http.request(...)`, que mantém a autenticação, os retries e os erros tipados. As [receitas](recipes.md) mostram cada uma. O snapshot `docs/api/openapi.json` é a lista oficial de rotas.

O SDK também **não** é uma carteira e não guarda chaves. O helper de envio devolve uma transação sem assinatura; quem paga é que assina.

## Estabilidade

O SDK acompanha a versão maior da API (`v1`). Dentro dela, respostas e eventos de webhook só ganham campos, então ignore os campos que você não conhece. O pacote está na versão `0.x` e não foi publicado: até a primeira release os nomes ainda podem mudar, e o [changelog](../../../CHANGELOG.md) lista o que mudou. O desenho está na [arquitetura do SDK](../../architecture/sdk-architecture.md).

## O que foi verificado

O comportamento descrito nestas páginas é o do `packages/sdk` no commit em que a página foi escrita. Os testes unitários mockam o `fetch`; os testes de contrato (`npm run test:contract`) rodam o SDK contra uma API de verdade; o helper de envio também tem um teste na testnet, que paga um stroop a um endereço `W…` e precisa de uma conta de testnet financiada, que é sua (`npm run test:testnet`). Os exemplos em TypeScript destas páginas foram compilados contra o pacote já construído, e o comportamento de erros e retries que elas descrevem foi executado contra uma API de mentira. Os receptores de Express, Fastify e Next.js não foram executados: eles seguem a forma que a documentação de cada framework indica para ler o corpo bruto.
