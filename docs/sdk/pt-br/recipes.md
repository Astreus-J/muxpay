# Receitas

Status: **Implementado**. Respostas curtas para as tarefas que você vai realmente fazer, cada uma uma função que dá para colar. Todo trecho presume um cliente chamado `muxpay`, criado como em [configuração](configuration.md). Onde o SDK ainda não tem método, a receita usa o [`muxpay.http.request`](configuration.md#a-camada-http-crua), que mantém a autenticação, os retries e os erros tipados. Programas mais longos estão em [exemplos](examples.md).

- [Cadastrar um cliente e dar um endereço a ele](#cadastrar-um-cliente-e-dar-um-endereço-a-ele)
- [Encontrar um cliente pelo seu próprio id](#encontrar-um-cliente-pelo-seu-próprio-id)
- [Mostrar um valor para uma pessoa](#mostrar-um-valor-para-uma-pessoa)
- [Ler o saldo de um cliente e o que está por trás dele](#ler-o-saldo-de-um-cliente-e-o-que-está-por-trás-dele)
- [Exportar os pagamentos de um período](#exportar-os-pagamentos-de-um-período)
- [Esperar um pagamento](#esperar-um-pagamento)
- [Ligar um pagamento a um explorador de blocos](#ligar-um-pagamento-a-um-explorador-de-blocos)
- [Achar os pagamentos que ninguém reivindicou](#achar-os-pagamentos-que-ninguém-reivindicou)
- [Dar um pagamento sem atribuição a um cliente](#dar-um-pagamento-sem-atribuição-a-um-cliente)
- [Estornar um pagamento](#estornar-um-pagamento)
- [Mover um saldo entre o pool sem atribuição e um cliente](#mover-um-saldo-entre-o-pool-sem-atribuição-e-um-cliente)
- [Ler o que um vault guarda](#ler-o-que-um-vault-guarda)
- [Conciliar um vault](#conciliar-um-vault)
- [Ler o log de entregas e reenviar](#ler-o-log-de-entregas-e-reenviar)
- [Rotacionar uma chave de API](#rotacionar-uma-chave-de-api)
- [Repetir uma chamada com segurança](#repetir-uma-chamada-com-segurança)
- [Testar o seu código](#testar-o-seu-código)

## Cadastrar um cliente e dar um endereço a ele

Crie o cliente e depois dê a ele um destino em um vault. Passe as suas próprias chaves de idempotência para que rodar isto duas vezes (um job repetido, um clique duplo) resulte em um cliente e um endereço só.

```ts
import type { Customer, Destination } from "@muxpay/sdk";

export async function onboard(accountId: string, name: string, vaultId: string): Promise<{ customer: Customer; destination: Destination }> {
  const customer = await muxpay.customers.create({ externalId: accountId, name }, { idempotencyKey: `customer-${accountId}` });
  const destination = await muxpay.destinations.create({ customerId: customer.id, vaultId, label: `account ${accountId}` }, { idempotencyKey: `destination-${accountId}` });
  return { customer, destination };
}
```

Mostre o `destination.wAddress` ao cliente, ou entregue-o ao sistema que vai pagá-lo. Se você quer um **endereço novo por fatura**, use uma chave por fatura (`destination-${invoiceId}`) e o `label` para o número da fatura, assim o destino de um pagamento diz qual fatura ele pagou.

## Encontrar um cliente pelo seu próprio id

A API ainda não tem filtro por `externalId`, então percorra a lista. Isso serve para alguns milhares de clientes; para mais que isso, mantenha uma tabela sua que ligue o `externalId` ao `id` do cliente, que você recebe quando o cria.

```ts
import type { Customer } from "@muxpay/sdk";

export async function findCustomerByExternalId(externalId: string): Promise<Customer | undefined> {
  for await (const customer of muxpay.customers.list({ limit: 100 })) {
    if (customer.externalId === externalId) return customer; // para de ler páginas aqui
  }
  return undefined;
}
```

Sair do laço mais cedo é seguro: o iterator só busca uma página quando precisa dela.

## Mostrar um valor para uma pessoa

Os valores são strings em unidades-base. Divida com inteiros, nunca com ponto flutuante, usando o `decimals` do asset:

```ts
export function formatAmount(amount: string, decimals: number): string {
  const negative = amount.startsWith("-");
  const digits = (negative ? amount.slice(1) : amount).padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

formatAmount("250000000", 7); // "25"
formatAmount("15000000", 7); // "1.5"
formatAmount("1", 7); // "0.0000001"
```

Para somar, comparar ou subtrair valores, use `BigInt(amount)`. Para fazer o caminho de volta, veja o `toBaseUnits` no [helper de envio](stellar.md#valores).

## Ler o saldo de um cliente e o que está por trás dele

```ts
export async function balanceReport(customerId: string): Promise<void> {
  const { balances } = await muxpay.customers.balances(customerId);
  const assets = new Map<string, number>();
  for await (const asset of muxpay.assets.list({ limit: 100 })) assets.set(asset.id, asset.decimals);

  for (const { assetId, amount } of balances) {
    console.log(assetId, amount, `(${assets.get(assetId) ?? "?"} decimals)`);
  }

  // Os pagamentos que formam o saldo, com a evidência na rede de cada um.
  for await (const payment of muxpay.payments.list({ customerId, status: "confirmed" })) {
    console.log(payment.occurredAt, payment.amount, payment.txHash);
  }
}
```

O saldo vem dos lançamentos do livro-razão, não da soma dos pagamentos, então um estorno ou um ajuste já está nele. Para explicar o efeito de um pagamento, o `muxpay.payments.postings(payment.id)` devolve os diários.

## Exportar os pagamentos de um período

O `from` é inclusivo e o `to` é exclusivo, então períodos consecutivos não se sobrepõem nem deixam buraco.

```ts
import type { Payment } from "@muxpay/sdk";

export async function paymentsOfMonth(year: number, month: number): Promise<Payment[]> {
  const from = new Date(Date.UTC(year, month - 1, 1)).toISOString();
  const to = new Date(Date.UTC(year, month, 1)).toISOString();
  const payments: Payment[] = [];
  for await (const payment of muxpay.payments.list({ from, to, limit: 100 })) payments.push(payment);
  return payments;
}
```

Numa exportação muito grande, escreva cada pagamento à medida que o lê, em vez de juntá-los: a memória fica então em uma página.

## Esperar um pagamento

Use um [webhook](webhooks.md) quando puder: ele avisa no instante em que o pagamento é lançado. Quando não puder (um script, um teste), faça polling dos pagamentos do cliente:

```ts
import type { Payment } from "@muxpay/sdk";

export async function waitForPayment(customerId: string, since: string, timeoutMs = 60_000): Promise<Payment> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for await (const payment of muxpay.payments.list({ customerId, from: since })) return payment;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`No payment for ${customerId} within ${timeoutMs} ms`);
}
```

O indexador lança um pagamento em poucos ledgers depois da transferência (um ledger fecha mais ou menos a cada 5 segundos), então faça polling a cada uns dois segundos e não mais rápido: cada consulta conta para o seu limite de requisições.

## Ligar um pagamento a um explorador de blocos

Um pagamento traz o hash da transação, então qualquer pessoa pode conferi-lo por conta própria. Para o Stellar Expert (a rede vai no caminho):

```ts
import type { Payment } from "@muxpay/sdk";

export function explorerUrl(payment: Payment, network: "testnet" | "public"): string {
  return `https://stellar.expert/explorer/${network}/tx/${payment.txHash}`;
}
```

## Achar os pagamentos que ninguém reivindicou

Uma transferência que chega a um vault sem um mux id conhecido nunca é descartada: ela é lançada como `unattributed` e espera um dono. Olhe para elas com regularidade, ou assine o `payment.unattributed`.

```ts
export async function unattributedReport(): Promise<void> {
  for await (const payment of muxpay.payments.list({ status: "unattributed" })) {
    console.log(payment.id, payment.amount, "from", payment.from ?? "a mint", "tx", payment.txHash);
  }
}
```

Causas típicas: quem pagou enviou para o endereço `C…` comum do vault em vez do `W…` de um cliente, ou um mux id que ninguém possui. O endereço `from` e o `txHash` são as suas pistas para achar quem pagou.

## Dar um pagamento sem atribuição a um cliente

Quando você souber de quem é, atribua. Isso exige uma chave `admin`, recebe um motivo (que vai para a trilha de auditoria) e responde com o pagamento, agora `confirmed` e sem destino. Um webhook `payment.confirmed` vem em seguida, com `destinationId: null`.

```ts
import type { Payment } from "@muxpay/sdk";

export async function assignPayment(paymentId: string, customerId: string, reason: string): Promise<Payment> {
  return muxpay.http.request<Payment>({
    method: "POST",
    path: `/payments/${encodeURIComponent(paymentId)}/assignment`,
    body: { customerId, reason },
    idempotencyKey: `assign-${paymentId}`,
  });
}
```

Erros: `NotFoundError` para um pagamento ou cliente desconhecido; `ConflictError` quando o pagamento não está `unattributed` ou o pool não tem mais o valor; `ValidationError` quando falta o motivo.

## Estornar um pagamento

Um estorno tira um pagamento do livro-razão: ele passa a `reversed` (definitivo), e o valor sai do cliente (ou do pool sem atribuição) para o que o vault **deve devolver** a quem pagou. O dinheiro continua no vault; estornar não envia nada na rede. Um webhook `payment.reversed` vem em seguida. Exige uma chave `admin` e um motivo.

```ts
import type { Payment } from "@muxpay/sdk";

export async function reversePayment(paymentId: string, reason: string): Promise<Payment> {
  return muxpay.http.request<Payment>({
    method: "POST",
    path: `/payments/${encodeURIComponent(paymentId)}/reversal`,
    body: { reason },
    idempotencyKey: `reverse-${paymentId}`,
  });
}
```

Erros: `NotFoundError`; `ConflictError` quando o pagamento já está estornado ou a conta que o guarda não tem mais o valor. Devolver o dinheiro a quem pagou é uma transferência sua, fora do MuxPay.

## Mover um saldo entre o pool sem atribuição e um cliente

Um ajuste muda **de quem** é o dinheiro, nunca quanto o vault guarda: o `credit_customer` tira do dinheiro sem atribuição do vault e dá ao cliente; o `debit_customer` devolve ao pool. Exige uma chave `admin` e um motivo.

```ts
export async function creditCustomer(input: { vaultId: string; assetId: string; customerId: string; amount: string; reason: string }): Promise<{ id: string }> {
  return muxpay.http.request<{ id: string }>({
    method: "POST",
    path: "/adjustments",
    body: { ...input, direction: "credit_customer" },
  });
}
```

O `amount` é uma string em unidades-base. A resposta é `201` com o ajuste; o `id` dele é o diário. `ConflictError` quando o lado que dá tem menos que o `amount`.

## Ler o que um vault guarda

A visão do livro-razão sobre um vault, por asset, com a parte sem atribuição separada:

```ts
import type { VaultBalances } from "@muxpay/sdk";

export async function vaultReport(vaultId: string): Promise<VaultBalances> {
  return muxpay.http.request<VaultBalances>({ method: "GET", path: `/vaults/${encodeURIComponent(vaultId)}/balances` });
}
```

Para cada asset: `total = attributed + unattributed + owedBack − outflows`. O `attributed` é o que foi creditado aos clientes, o `unattributed` espera um dono, o `owedBack` é o que os estornos separaram para ser devolvido, e o `outflows` é o que saiu do vault sem nenhum cliente por trás. O `total` pode ficar negativo quando saiu mais do que o livro-razão viu entrar, por exemplo dinheiro que já estava no vault antes de ele ser registrado.

## Conciliar um vault

Compare o livro-razão com a rede. A chamada consulta o nó da Stellar, então passa pelo limite de requisições rígido (10 por minuto por chave, por padrão); rode-a num agendamento, não a cada visualização de página.

```ts
interface Reconciliation {
  status: "matched" | "mismatch" | "in_flight";
  onChainBalance: string;
  subledgerBalance: string;
  difference: string; // onChain - livro-razão; acima de zero quando a rede guarda mais
  indexedLedger: number;
  chainLedger: number;
  lagLedgers: number;
  causes: ("unindexed_ledger" | "unattributed" | "clawback")[];
  webhookQueued: boolean;
}

export async function reconcile(vaultId: string, assetId: string): Promise<Reconciliation> {
  return muxpay.http.request<Reconciliation>({ method: "POST", path: "/reconciliations", body: { vaultId, assetId } });
}
```

| `status` | Significado | O que fazer |
|---|---|---|
| `matched` | O livro-razão concorda com a rede | Nada |
| `in_flight` | Eles divergem, mas o indexador está só alguns ledgers atrás (5 por padrão), então pode ser apenas ledgers ainda não aplicados | Pergunte de novo em alguns segundos. Nenhum webhook é enviado |
| `mismatch` | Eles divergem | Leia as `causes`: são candidatas, não provas. Um webhook `reconciliation.mismatch` entra na fila uma vez por ledger da rede e diferença |

`ValidationError` com `code: "asset_not_supported"` quer dizer que o vault não guarda aquele asset; `503` quer dizer que o nó não pôde ser alcançado.

## Ler o log de entregas e reenviar

Toda entrega de webhook é registrada com cada tentativa: o status que o seu endpoint respondeu, quanto tempo levou e por que falhou. Nunca o payload nem o corpo da sua resposta.

```ts
import type { Page } from "@muxpay/sdk";

interface WebhookDelivery {
  id: string;
  eventId: string;
  endpointId: string;
  status: "pending" | "delivered" | "failed";
  attemptCount: number;
  lastStatusCode: number | null;
  lastError: string | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  attempts: { attemptNumber: number; attemptedAt: string; statusCode: number | null; durationMs: number; error: string | null }[];
}

export async function failedDeliveries(endpointId: string): Promise<WebhookDelivery[]> {
  const page = await muxpay.http.request<Page<WebhookDelivery>>({ method: "GET", path: "/webhook-deliveries", query: { endpointId, status: "failed", limit: 100 } });
  return page.data;
}

export async function redeliver(deliveryId: string): Promise<WebhookDelivery> {
  // Mesmo id de evento e mesmos bytes; uma entrega `pending` ou um endpoint desabilitado dá ConflictError.
  return muxpay.http.request<WebhookDelivery>({ method: "POST", path: `/webhook-deliveries/${encodeURIComponent(deliveryId)}/redeliver` });
}
```

O `redeliver` exige o escopo `write` e passa pelo limite de requisições rígido. Como o seu receptor [deduplica pelo id do evento](webhooks.md#rodando-um-receptor-com-segurança), reenviar um evento que você já tratou não faz mal.

## Rotacionar uma chave de API

Crie a chave nova, troque o seu serviço para ela e depois revogue a antiga. A chamada que revoga precisa usar uma chave **diferente** da que ela revoga.

```ts
export async function rotateKey(oldKeyId: string): Promise<string> {
  const created = await muxpay.apiKeys.create({ scopes: ["read", "write"], expiresInDays: 90 });
  // 1. Guarde o created.key no seu cofre de segredos agora: ele só aparece uma vez.
  // 2. Faça o deploy do serviço com a chave nova e confira que funciona.
  // 3. Depois, revogue a chave antiga a partir de um cliente que use a nova (ou de outra chave admin):
  //    await newClient.apiKeys.revoke(oldKeyId);
  return created.key;
}
```

O [`apiKeys.list()`](api-reference.md#apikeys) mostra o `lastUsedAt` de cada chave, que diz quando nada mais usa a antiga.

## Repetir uma chamada com segurança

O SDK já repete uma chamada que falhou no caminho, com uma chave só. Para tornar uma chamada segura de repetir **depois**, a partir de um job que pode rodar duas vezes, de uma fila que reentrega ou de um usuário que clica duas vezes, dê a ela uma chave derivada daquilo de que ela trata:

```ts
export async function createCustomerOnce(orderId: string): Promise<string> {
  const customer = await muxpay.customers.create({ externalId: `order-${orderId}` }, { idempotencyKey: `create-customer-order-${orderId}` });
  return customer.id;
}
```

A API lembra uma chave por 24 horas. Nesse intervalo, a segunda chamada devolve a **primeira** resposta sem criar nada. A mesma chave com um corpo diferente é um `422` (`idempotency_key_reuse`), o que indica que algo mudou lá atrás. As regras estão [em configuração](configuration.md#idempotência).

## Testar o seu código

Três níveis, do mais barato ao mais real.

**1. Um `fetch` falso.** O cliente aceita um `fetch`, então um teste não precisa de rede nem de uma API rodando:

```ts
import { MuxPay } from "@muxpay/sdk";

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

export async function demo(): Promise<void> {
  const calls: { url: string; method: string | undefined }[] = [];
  const client = new MuxPay({
    baseUrl: "http://localhost:3000",
    apiKey: "test-key",
    maxRetries: 0,
    fetch: async (url, init) => {
      calls.push({ url, method: init.method });
      return jsonResponse(404, { type: "about:blank", title: "Not Found", status: 404, code: "not_found", detail: "Customer not found." }, { "x-request-id": "req-1" });
    },
  });

  await client.customers.get("0192f1b8-2222-7222-8222-222222222222").catch((error: unknown) => {
    console.log(error instanceof Error ? error.name : error); // "NotFoundError"
  });
  console.log(calls); // [{ url: "http://localhost:3000/v1/customers/0192f1b8-…", method: "GET" }]
}
```

Use `maxRetries: 0` nos testes, ou injete um `fetch` que falha uma vez e depois dá certo, para testar o seu tratamento de retries. Para testar um receptor de webhook, [assine um corpo](webhooks.md#testando-um-receptor) você mesmo.

**2. Uma API local.** O [quickstart](quickstart.md#parte-1-sua-própria-api-um-cliente-um-webhook) sobe uma API de verdade contra um banco descartável em poucos minutos. Ele não precisa de conta na blockchain até você querer que um pagamento chegue.

**3. Uma execução na testnet.** A [parte 2 do quickstart](quickstart.md#parte-2-um-pagamento-vindo-da-stellar-testnet) paga um destino na testnet da Stellar com o [helper de envio](stellar.md). Custa só XLM de testnet.

Os testes do próprio SDK estão em [`packages/sdk/src`](../../../packages/sdk/src): o `npx vitest run --project @muxpay/sdk` roda os testes unitários do SDK (o `npm test` roda os de todos os pacotes), e o `npm run test:contract` roda o SDK contra uma API de verdade e o confere com o snapshot do OpenAPI. Veja [contribuindo](contributing.md#testes).
