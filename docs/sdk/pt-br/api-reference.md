# Referência da API

Status: **Implementado** (K-03, K-04). Todos os recursos e métodos do `@muxpay/sdk`. Cada método indica a rota HTTP que chama, o [escopo](README.md#chaves-de-api-e-escopos) de que a chave precisa e os erros que vale tratar. Falhas que não estão listadas aqui (`401`, `403`, `429`, `5xx`, uma falha de conexão) podem acontecer em qualquer chamada; veja [erros](errors.md). O contrato no nível das rotas está na [referência da API](../../api/README.md) e no seu [snapshot OpenAPI](../../api/openapi.json).

```ts
import { MuxPay } from "@muxpay/sdk";

const muxpay = new MuxPay({ baseUrl: "https://api.example.com", apiKey: process.env.MUXPAY_API_KEY! });
```

| Propriedade | Recurso | Métodos |
|---|---|---|
| `muxpay.customers` | [Clientes](#clientes) | `create`, `list`, `get`, `update`, `balances` |
| `muxpay.destinations` | [Destinos](#destinos) | `create`, `list`, `get` |
| `muxpay.payments` | [Pagamentos](#pagamentos) | `list`, `get`, `postings` |
| `muxpay.vaults` | [Vaults](#vaults) | `register`, `list`, `get`, `enableAsset` |
| `muxpay.assets` | [Assets](#assets) | `register`, `list` |
| `muxpay.webhookEndpoints` | [Endpoints de webhook](#endpoints-de-webhook) | `create`, `list`, `rotateSecret`, `disable` |
| `muxpay.apiKeys` | [Chaves de API](#apikeys) | `current`, `list`, `create`, `revoke` |
| `muxpay.http` | [A camada HTTP](configuration.md#a-camada-http-crua) | `request` |

## Paginação

Cinco listas são paginadas: clientes, destinos, pagamentos, vaults e assets. Cada `list()` devolve um `Paginated<Item>`, que é ao mesmo tempo um async iterable e um objeto com um método `page()`.

```ts
// Todos os itens, em todas as páginas. Uma página fica na memória por vez; a próxima é buscada quando você precisa dela.
for await (const payment of muxpay.payments.list({ status: "confirmed", limit: 100 })) {
  handle(payment);
}

// Exatamente uma página.
const first = await muxpay.payments.list({ limit: 25 }).page();
console.log(first.data.length, first.nextCursor); // nextCursor é null na última página

// A página seguinte.
if (first.nextCursor !== null) {
  const second = await muxpay.payments.list({ limit: 25 }).page({ cursor: first.nextCursor });
}
```

| Opção | Significado |
|---|---|
| `limit` | Tamanho da página, de 1 a 100. O padrão da API é 20. Menos páginas, e maiores, significam menos chamadas |
| `cursor` | Um cursor opaco, vindo do `nextCursor` de uma página anterior. Começa a iterar dali, em vez de começar do início |

- As listas vêm **da mais antiga para a mais nova** (por id, que é a ordem de criação). Um item novo criado enquanto você itera aparece no final, então o laço o vê se ainda não tiver terminado.
- O cursor é opaco. Guarde-o se quiser retomar depois, mas nunca monte um.
- Os filtros vão em toda requisição de página, então valem durante a iteração inteira.
- O `page(options)` sobrescreve o `limit` ou o `cursor` que o `list()` recebeu.
- Iterar duas vezes envia as requisições duas vezes: um `Paginated` é uma receita, não um cache. Junte tudo num array se precisar dos itens de novo:

  ```ts
  const all = [];
  for await (const customer of muxpay.customers.list({ limit: 100 })) all.push(customer);
  ```

O `webhookEndpoints.list()` e o `apiKeys.list()` devolvem **um objeto só**, com um array `data` e sem cursor; são poucos.

## Clientes

Um cliente é alguém de quem você recebe.

```ts
interface Customer {
  id: string; // UUID
  externalId: string | null; // o seu próprio id; único por tenant
  name: string | null;
  metadata: Record<string, unknown>; // objeto JSON livre
  createdAt: string; // ISO 8601
}
```

### `customers.create(input, options?)`

`POST /customers`, escopo `write`. Devolve o novo `Customer`.

| Entrada | Tipo | Observações |
|---|---|---|
| `externalId` | `string?` | De 1 a 255 caracteres. **Único** entre os seus clientes |
| `name` | `string?` | De 1 a 255 caracteres |
| `metadata` | `object?` | Qualquer objeto JSON |

As strings não podem conter o caractere NUL (`U+0000`). Todo campo é opcional, mas um cliente que você não consegue identificar depois serve de pouco: defina o `externalId`.

Erros: `ConflictError` (`conflict`) quando o `externalId` já está em uso; `ValidationError` (`validation_failed`) para um campo inválido, com os campos em `error.problem.errors`.

```ts
const customer = await muxpay.customers.create({
  externalId: "acct_1042",
  name: "Acme Ltd",
  metadata: { plan: "pro" },
});
```

### `customers.list(params?)`

`GET /customers`, escopo `read`. Um [`Paginated<Customer>`](#paginação); `params` é `{ limit?, cursor? }`.

### `customers.get(id)`

`GET /customers/{id}`, escopo `read`. Devolve o `Customer`. `NotFoundError` para um id desconhecido ou de outro tenant. Para achar um cliente pelo seu próprio id, use [esta receita](recipes.md#encontrar-um-cliente-pelo-seu-próprio-id): a API ainda não tem um filtro por `externalId`.

### `customers.update(id, input, options?)`

`PATCH /customers/{id}`, escopo `write`. Devolve o `Customer` atualizado. Ele muda só os campos que você nomear. `null` limpa o `externalId` ou o `name`. O `metadata` é **substituído por inteiro**, não mesclado: leia, altere e mande tudo de volta. É preciso informar pelo menos um campo.

Erros: `NotFoundError`; `ConflictError` quando o novo `externalId` já está ocupado; `ValidationError`.

### `customers.balances(customerId)`

`GET /customers/{id}/balances`, escopo `read`. O que o cliente tem por asset, lido dos lançamentos do livro-razão (e não recalculado a partir dos pagamentos).

```ts
interface Balances {
  customerId: string;
  balances: { assetId: string; amount: string }[]; // uma entrada por asset em que o cliente recebeu crédito
}
```

Um cliente sem pagamentos tem `balances` vazio. Um pagamento estornado sai do saldo. Pagamentos sem atribuição não pertencem a nenhum cliente e não aparecem aqui. `NotFoundError` para um cliente desconhecido.

## Destinos

Um destino é o endereço `W…` que um cliente paga: um cliente em um vault, com o seu próprio mux id.

```ts
interface Destination {
  id: string;
  customerId: string;
  vaultId: string;
  muxId: string; // de 1 a 2^64 - 1, como string
  wAddress: string; // o endereço W… para o qual quem paga envia
  label: string | null; // uma anotação sua, por exemplo o número de uma fatura; nunca vai para a rede
  createdAt: string;
}
```

### `destinations.create(input, options?)`

`POST /destinations`, escopo `write`. Aloca o próximo mux id do vault e devolve o `Destination`, com o seu `wAddress`.

| Entrada | Tipo | Observações |
|---|---|---|
| `customerId` | `string` | Obrigatório |
| `vaultId` | `string` | Obrigatório. O vault precisa estar `verified` |
| `label` | `string?` | De 1 a 255 caracteres |

Erros: `NotFoundError` quando o cliente ou o vault não é seu; `ValidationError` com `code: "vault_not_verified"` quando o vault não está verificado (o indexador não veria os pagamentos feitos a ele); `ConflictError` quando o vault não tem mais mux ids livres.

Toda chamada aloca um endereço **novo**, então um cliente pode ter vários (um por fatura, por exemplo). A chamada só é idempotente por meio da chave: passe `idempotencyKey` se você puder repeti-la e quiser receber o mesmo endereço de volta.

```ts
const invoiceId = "2026-114";
const destination = await muxpay.destinations.create(
  { customerId: customer.id, vaultId, label: `invoice ${invoiceId}` },
  { idempotencyKey: `destination-invoice-${invoiceId}` },
);
console.log(destination.wAddress);
```

### `destinations.list(params?)`

`GET /destinations`, escopo `read`. Um `Paginated<Destination>`. `params` é `{ customerId?, vaultId?, limit?, cursor? }`.

### `destinations.get(id)`

`GET /destinations/{id}`, escopo `read`. `NotFoundError` para um id desconhecido ou de outro tenant.

## Pagamentos

Um pagamento é uma transferência para dentro de um vault que o indexador leu da rede. Quem cria os pagamentos é o indexador, nunca você.

```ts
type PaymentStatus = "confirmed" | "unattributed" | "reversed";

interface Payment {
  id: string;
  status: PaymentStatus;
  customerId: string | null; // null enquanto não tem atribuição
  destinationId: string | null; // null enquanto não tem atribuição, e num pagamento atribuído à mão
  vaultId: string;
  assetId: string;
  amount: string; // unidades-base
  from: string | null; // o endereço de quem enviou; null num mint
  txHash: string; // evidência na rede: a transação
  ledger: number; // evidência na rede: o ledger em que ela fechou
  eventId: string; // evidência na rede: o evento do contrato
  occurredAt: string; // quando o ledger fechou
}
```

`txHash`, `ledger` e `eventId` são a evidência: com eles qualquer pessoa acha a transferência num explorador de blocos. Veja [o objeto de pagamento](../../api/README.md#payment-object-shape).

### `payments.list(params?)`

`GET /payments`, escopo `read`. Um `Paginated<Payment>`, do mais antigo para o mais novo. Todos os filtros são opcionais e se combinam com AND.

| Parâmetro | Tipo | Significado |
|---|---|---|
| `customerId` | `string` | Pagamentos deste cliente |
| `status` | `PaymentStatus` | `confirmed`, `unattributed` ou `reversed` |
| `assetId` | `string` | Um asset |
| `vaultId` | `string` | Um vault |
| `from` | `string` | `occurredAt` a partir deste momento (**inclusivo**). ISO 8601 com hora e um `Z` ou um offset |
| `to` | `string` | `occurredAt` antes deste momento (**exclusivo**) |
| `limit`, `cursor` | | Veja [paginação](#paginação) |

O `from` precisa ser anterior ao `to`, ou a chamada falha com `ValidationError`. Usar o mesmo valor como `to` de uma chamada e `from` da seguinte divide um período sem buraco e sem sobreposição.

```ts
// Tudo o que chegou em dezembro de 2026 e ainda não tem dono.
for await (const payment of muxpay.payments.list({
  status: "unattributed",
  from: "2026-12-01T00:00:00Z",
  to: "2027-01-01T00:00:00Z",
})) {
  console.log(payment.id, payment.amount, payment.from);
}
```

### `payments.get(id)`

`GET /payments/{id}`, escopo `read`. Devolve o `Payment` com a sua evidência na rede. `NotFoundError` para um id desconhecido ou de outro tenant.

### `payments.postings(id)`

`GET /payments/{id}/postings`, escopo `read`. Os lançamentos do livro-razão que registram o pagamento: o diário dele e, depois, o diário de um estorno ou de um ajuste que veio em seguida. É assim que você mostra **por que** um saldo é o que é.

```ts
interface PaymentPostings {
  paymentId: string;
  journals: {
    id: string;
    kind: "payment" | "reversal" | "adjustment";
    createdAt: string;
    postings: {
      id: string; // número de sequência, como string decimal
      account: { id: string; type: AccountType; vaultId: string | null; customerId: string | null };
      assetId: string;
      amount: string; // com sinal, em unidades-base
    }[];
  }[]; // do mais antigo para o mais novo
}

type AccountType = "vault_holdings" | "customer" | "unattributed" | "vault_outflows" | "reversal_payable";
```

Os valores são strings decimais com sinal: positivo **debita** a conta, negativo **credita** a conta, e os lançamentos de um diário somam zero. O tipo `AccountType` não é exportado pela raiz do SDK; use `PaymentPostings["journals"][number]["postings"][number]["account"]["type"]` se precisar dele.

## Vaults

Um vault é o contrato Soroban que guarda o dinheiro. Um vault é registrado uma vez, por um operador, com uma chave `admin`.

```ts
interface Vault {
  id: string;
  network: "testnet" | "mainnet";
  contractId: string; // C…
  wasmHash: string; // 64 caracteres hexadecimais
  status: "pending" | "verified" | "disabled"; // só um vault verified é acompanhado pelo indexador
  registeredFromLedger: string | null; // uma string: ledgers têm 64 bits
  createdAt: string;
  assets: { assetId: string; enabled: boolean }[];
}
```

### `vaults.register(input, options?)`

`POST /vaults`, escopos `write` e `admin`, limite de requisições rígido. Registra um vault e devolve o `Vault`. Entrada: `{ network, contractId }`. O contrato precisa rodar um código Wasm cujo hash o deploy permita (`MUXPAY_VAULT_WASM_HASHES`).

Erros: `ValidationError` com `code: "vault_not_verified"` quando o endereço não tem contrato, não é código Wasm ou o hash dele não é permitido; `ConflictError` quando outro tenant já registrou o contrato; `MuxPayApiError` com status `503` quando o nó não pode ser alcançado. Registrar um vault que você já registrou o devolve de novo.

### `vaults.list(params?)`

`GET /vaults`, escopo `read`. Um `Paginated<Vault>`, com os assets que cada vault guarda.

### `vaults.get(id)`

`GET /vaults/{id}`, escopo `read`. `NotFoundError` para um id desconhecido ou de outro tenant.

### `vaults.enableAsset(vaultId, asset, options?)`

`POST /vaults/{id}/assets`, escopos `write` e `admin`. Permite que um vault guarde um asset; **sem isso o indexador ignora as transferências desse asset para o vault**. `asset` é o id do asset, ou `{ assetId }`. Devolve `{ vaultId, assetId, enabled }`. Habilitar de novo o deixa habilitado.

```ts
await muxpay.vaults.enableAsset(vault.id, asset.id);
await muxpay.vaults.enableAsset(vault.id, { assetId: asset.id }); // a mesma chamada
```

Erros: `NotFoundError` para um vault de outro tenant ou um asset desconhecido; `ConflictError` quando o vault está desabilitado; `ValidationError` com `code: "asset_not_supported"` quando o asset é de uma rede diferente da do vault.

O relatório por asset do que um vault guarda ainda não tem método: veja [a receita do relatório do vault](recipes.md#ler-o-que-um-vault-guarda).

## Assets

Um asset é um Stellar Asset Contract (SAC). Os assets são da rede, não de um tenant: registrar um SAC que alguém já registrou devolve o registro existente.

```ts
interface Asset {
  id: string;
  network: "testnet" | "mainnet";
  sacContractId: string; // C…
  code: string; // "XLM" para o asset nativo
  issuer: string | null; // null para o asset nativo
  decimals: number; // quantas casas decimais as unidades-base têm; 7 num asset Stellar clássico
}
```

### `assets.register(input, options?)`

`POST /assets`, escopos `write` e `admin`, limite de requisições rígido. Entrada: `{ network, sacContractId }`. O código, o emissor e as casas decimais são lidos da rede. Devolve o `Asset`.

Erros: `ValidationError` com `code: "asset_not_supported"` quando o endereço não tem contrato, não é um SAC ou não pode ser lido; `MuxPayApiError` com status `503` quando o nó não pode ser alcançado.

### `assets.list(params?)`

`GET /assets`, escopo `read`. Um `Paginated<Asset>`: os assets da rede deste deploy, os mesmos para todos os tenants.

## Endpoints de webhook

As URLs que o MuxPay chama quando algo acontece. Todo método exige uma chave `admin`, passa pelo limite de requisições rígido (10 por minuto por chave, por padrão) e **não envia `Idempotency-Key`**; veja [chamadas que recusam a chave](configuration.md#chamadas-que-recusam-a-chave).

```ts
interface WebhookEndpoint {
  id: string;
  url: string;
  events: WebhookEventType[]; // "payment.confirmed" | "payment.unattributed" | "payment.reversed" | "reconciliation.mismatch"
  status: "active" | "disabled";
  createdAt: string;
  disabledAt: string | null;
}
```

### `webhookEndpoints.create(input)`

`POST /webhook-endpoints`, escopos `write` e `admin`. Entrada: `{ url, events }`, com pelo menos um evento e nenhum repetido. Devolve o endpoint **com o seu segredo de assinatura, mostrado só agora**.

```ts
const endpoint = await muxpay.webhookEndpoints.create({
  url: "https://shop.example.com/hooks/muxpay",
  events: ["payment.confirmed", "payment.unattributed", "payment.reversed"],
});
saveSecret(endpoint.id, endpoint.secret); // whsec_…: guarde no seu cofre de segredos agora; ele não pode ser lido de novo
```

A URL precisa ser `https` e não pode apontar para um endereço privado, de loopback ou link-local (a API a recusa com `ValidationError`). Um endpoint recebe os eventos que acontecem **depois** de ele ser criado, nunca os anteriores.

### `webhookEndpoints.list()`

`GET /webhook-endpoints`, escopos `read` e `admin`. Devolve `{ data: WebhookEndpoint[] }`, do mais antigo para o mais novo, com os endpoints desabilitados incluídos. Nunca um segredo.

### `webhookEndpoints.rotateSecret(id)`

`POST /webhook-endpoints/{id}/rotate-secret`, escopos `write` e `admin`. Emite um segredo novo, devolvido uma vez só. O segredo antigo continua sendo usado na assinatura, em paralelo, até `previousSecretExpiresAt` (24 horas por padrão), para você trocar sem perder nenhuma entrega. Veja [rotacionando um segredo](webhooks.md#rotacionando-um-segredo).

```ts
interface RotatedWebhookEndpoint extends WebhookEndpoint {
  secret: string; // o novo segredo
  previousSecretExpiresAt: string | null; // null quando o deploy não tem sobreposição
}
```

Erros: `NotFoundError`; `ConflictError` quando o endpoint está desabilitado.

### `webhookEndpoints.disable(id, options?)`

`DELETE /webhook-endpoints/{id}`, escopos `write` e `admin`. Para as entregas e devolve o endpoint com `status: "disabled"`. Desabilitar um endpoint já desabilitado é inofensivo. O registro permanece, então o log de entregas mantém o histórico.

## `apiKeys`

As chaves do seu próprio tenant. O `current` precisa só de `read`; os outros precisam de `admin`.

```ts
interface ApiKey {
  id: string;
  prefix: string; // a parte pública da chave, 12 caracteres hexadecimais; nunca basta para usá-la
  scopes: ("read" | "write" | "admin")[];
  status: "active" | "revoked" | "expired";
  createdAt: string;
  lastUsedAt: string | null; // atualizado no máximo uma vez por minuto
  expiresAt: string | null;
  revokedAt: string | null;
}
```

### `apiKeys.current()`

`GET /api-keys/current`, escopo `read`. Devolve `{ id, scopes }` da chave que faz a chamada. Use para se recusar a iniciar um serviço cuja chave pode mais do que deveria.

```ts
const { scopes } = await muxpay.apiKeys.current();
if (scopes.includes("admin")) throw new Error("This service must not run with an admin key.");
```

### `apiKeys.list()`

`GET /api-keys`, escopos `read` e `admin`. Devolve `{ data: ApiKey[] }`, do mais antigo para o mais novo, com as chaves revogadas e expiradas incluídas. Nunca uma chave nem um hash.

### `apiKeys.create(input)`

`POST /api-keys`, escopos `write` e `admin`. Entrada: `{ scopes, expiresInDays? }`: pelo menos um escopo, nenhum repetido; `expiresInDays` de 1 a 365 (omita para uma chave que nunca expira, o que você deve evitar). Devolve o `ApiKey` mais o `key`: a chave completa, **mostrada só agora**. Só um hash dela é guardado.

```ts
const created = await muxpay.apiKeys.create({ scopes: ["read"], expiresInDays: 90 });
saveSecret("reporting-key", created.key);
```

### `apiKeys.revoke(id, options?)`

`DELETE /api-keys/{id}`, escopos `write` e `admin`. Revoga a chave na hora e a devolve com `status: "revoked"`. Uma segunda chamada não muda nada. Erros: `NotFoundError` para um id desconhecido; `ConflictError` quando a chave que você está revogando é **a que faz a chamada** (uma chave não pode cortar a própria sessão).

## Tipos

O ponto de entrada raiz reexporta os tipos de toda requisição e resposta, então você raramente precisa escrever um à mão:

```ts
import type { Customer, Payment, Destination, Vault, Asset, Balances, PaymentPostings, WebhookEndpoint, ApiKey } from "@muxpay/sdk";
import type { CreateCustomerInput, UpdateCustomerInput, CreateDestinationInput, RegisterVaultInput, RegisterAssetInput } from "@muxpay/sdk";
import type { Page, PageRequest, Paginated, ListPaymentsParams, ListDestinationsParams, MutationOptions } from "@muxpay/sdk";
```

`MutationOptions` é `{ idempotencyKey?: string }`, o último argumento opcional de todo método que altera algo e envia uma chave. `ListPaymentsParams` e `ListDestinationsParams` são os filtros mais as opções de página.

Os formatos vêm do pacote `@muxpay/shared`, onde schemas Zod os definem; o SDK pega só os tipos, então nenhum Zod vai no seu bundle.
