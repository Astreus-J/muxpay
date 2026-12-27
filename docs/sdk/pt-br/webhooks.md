# Webhooks

Status: **Implementado** (K-06). Como um receptor seu verifica o que o MuxPay envia, o que os eventos contêm e como rodar um receptor com segurança. O desenho está em [segurança de webhooks](../../security/webhook-security.md) e no [ADR-0012](../../architecture/decisions/0012-webhook-delivery.md); esta página é o lado do receptor.

```ts
import { verifyWebhook } from "@muxpay/sdk/webhooks";

// `body` é o corpo da requisição exatamente como chegou (um Buffer, um Uint8Array ou uma string).
const event = verifyWebhook(body, request.headers["muxpay-signature"], process.env.MUXPAY_WEBHOOK_SECRET!);

if (event.type === "payment.confirmed") credit(event.data.customerId, event.data.amount);
```

## Como uma entrega se parece

O MuxPay envia um `POST` HTTP com corpo JSON para a URL de um [endpoint](api-reference.md#endpoints-de-webhook) ativo que assinou aquele tipo de evento.

| Header | Valor |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `MuxPay-Webhooks/1` |
| `MuxPay-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256>` (um segundo `v1` durante uma [rotação](#rotacionando-um-segredo)) |
| `MuxPay-Event-Id` | O `id` do evento (`evt_…`), o mesmo em toda tentativa |
| `MuxPay-Delivery-Attempt` | `1` na primeira tentativa, depois `2`, e assim por diante |

A assinatura cobre `"<t>.<raw body>"` com o segredo do endpoint, então qualquer mudança nos bytes a quebra. O `t` é a hora **desta tentativa**, não a do evento.

## Verificando uma entrega

Duas funções, ambas do `@muxpay/sdk/webhooks`:

| Função | O que faz | Devolve |
|---|---|---|
| `verifyWebhook(body, header, secret, options?)` | Confere a assinatura, depois interpreta o corpo e confere se ele é um evento do catálogo | O `WebhookEvent`, tipado pelo seu `type` |
| `verifyWebhookSignature(body, header, secret, options?)` | Confere só a assinatura | Nada; lança em caso de falha |

| Argumento | Tipo | Significado |
|---|---|---|
| `body` | `string \| Uint8Array` | O corpo **bruto**. Nunca `JSON.stringify(parsedBody)`: serializar de novo muda os bytes |
| `header` | `string \| null \| undefined` | O valor de `MuxPay-Signature` |
| `secret` | `string` | O segredo do endpoint, `whsec_…`, usado inteiro, como UTF-8 |
| `options.toleranceSeconds` | `number` | Quão longe de agora a hora da assinatura pode estar, para qualquer lado. Padrão **300** |
| `options.now` | `Date` | O relógio, para testes |

O que o `verifyWebhook` confere, em ordem:

1. O corpo é uma string ou bytes (`raw_body_required`) e o segredo é uma string não vazia (`invalid_secret`).
2. O header é `t=<digits>,v1=<64 hex>` com pelo menos um `v1` (`malformed_header`). Outras partes `chave=valor` são ignoradas, então um esquema novo de assinatura pode ser adicionado depois sem quebrar você.
3. A hora está dentro da tolerância (`timestamp_out_of_tolerance`). Isso impede que uma requisição capturada seja reenviada mais tarde (replay).
4. **Algum** `v1` bate com o HMAC de `"<t>.<body>"`, comparado em tempo constante (`no_matching_signature`).
5. O corpo é JSON em UTF-8 com um `id` string, um `type` que está no catálogo e um objeto `data` (senão, `MuxPayWebhookEventError`).

Uma falha de 1 a 4 lança [`MuxPaySignatureError`](errors.md#muxpaysignatureerror) com aquele `code`; no 5, `MuxPayWebhookEventError`. Nenhuma das mensagens contém o corpo, o segredo nem uma assinatura. Os campos de `data` **não** são validados de novo: são os que a API documenta, e você deve ler só os que precisa.

O `verifyWebhook` é uma função pura: não faz I/O e não precisa de cliente nem de chave de API.

### O corpo bruto

Esta é a única regra que quebra receptores. A assinatura é sobre os bytes que o MuxPay enviou. Um framework que interpreta o JSON antes de o seu handler rodar entrega um objeto, e o `JSON.stringify` desse objeto **não** são os mesmos bytes (ordem das chaves, espaçamento, formatação de números). Configure a rota para entregar o corpo bruto, como nos [receptores abaixo](#receptores).

## Eventos

Quatro tipos. O `data` dos três primeiros é o [objeto de pagamento](api-reference.md#pagamentos), campo por campo.

| `type` | Quando | `data` |
|---|---|---|
| `payment.confirmed` | Um pagamento foi lançado para um cliente (chegou a um dos destinos dele, ou um administrador o [atribuiu](recipes.md#dar-um-pagamento-sem-atribuição-a-um-cliente)) | Pagamento, `status: "confirmed"`, `customerId` preenchido. O `destinationId` é `null` num pagamento atribuído à mão |
| `payment.unattributed` | Uma transferência chegou a um vault sem destino conhecido | Pagamento, `status: "unattributed"`, `customerId` e `destinationId` `null` |
| `payment.reversed` | Um administrador [estornou](recipes.md#estornar-um-pagamento) um pagamento | Pagamento, `status: "reversed"`. Mantém o cliente e o destino que tinha, ou `null` quando nunca teve |
| `reconciliation.mismatch` | Uma [conciliação](recipes.md#conciliar-um-vault) achou que a rede e o livro-razão divergem | O vault, o asset, os dois saldos, a diferença, os dois ledgers e as causas candidatas |

O envelope é o mesmo para todos:

```json
{
  "id": "evt_01J9Z6QK3M8D2V7B4C5F6G7H8A",
  "type": "payment.confirmed",
  "api_version": "v1",
  "created_at": "2026-12-17T14:03:12Z",
  "data": {
    "id": "0192f1c0-6666-7666-8666-666666666666",
    "status": "confirmed",
    "customerId": "0192f1b8-2222-7222-8222-222222222222",
    "destinationId": "0192f1bd-3333-7333-8333-333333333333",
    "vaultId": "0192f1a1-4444-7444-8444-444444444444",
    "assetId": "0192f19e-5555-7555-8555-555555555555",
    "amount": "250000000",
    "from": "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H",
    "txHash": "5f2a9c3e1d4b6a8c0e2f4a6b8c0d2e4f6a8b0c2d4e6f8a0b2c4d6e8f0a2b4c6d",
    "ledger": 6314334,
    "eventId": "0027119858026061824-0000000000",
    "occurredAt": "2026-12-17T14:03:11Z"
  }
}
```

Um `reconciliation.mismatch`:

```json
{
  "id": "evt_01J9Z6QK3M8D2V7B4C5F6G7H8C",
  "type": "reconciliation.mismatch",
  "api_version": "v1",
  "created_at": "2026-12-17T14:10:00Z",
  "data": {
    "vaultId": "0192f1a1-4444-7444-8444-444444444444",
    "assetId": "0192f19e-5555-7555-8555-555555555555",
    "onChainBalance": "1000000000",
    "subledgerBalance": "900000000",
    "difference": "100000000",
    "indexedLedger": 6314400,
    "chainLedger": 6314405,
    "causes": ["unindexed_ledger"]
  }
}
```

A `difference` é `onChainBalance − subledgerBalance`, nunca zero. As `causes` são candidatas, não provas: `unindexed_ledger`, `unattributed`, `clawback`; pode ser vazia. Os fixtures completos, que os testes usam, estão em [`packages/shared/fixtures/webhooks`](../../../packages/shared/fixtures/webhooks).

### Eventos tipados

O `verifyWebhook` devolve um `WebhookEvent`, uma união discriminada por `type`. Estreite pelo `type` e o TypeScript passa a conhecer o `data`:

```ts
import { verifyWebhook, type WebhookEvent } from "@muxpay/sdk/webhooks";

function handle(event: WebhookEvent): void {
  switch (event.type) {
    case "payment.confirmed":
      event.data.customerId; // string
      break;
    case "payment.unattributed":
      event.data.customerId; // null
      break;
    case "payment.reversed":
      event.data.customerId; // string | null
      break;
    case "reconciliation.mismatch":
      event.data.difference; // string
      break;
    default: {
      const unreachable: never = event; // um tipo novo adicionado ao catálogo deixa de compilar aqui
      throw new Error(`Unhandled event ${(unreachable as { type: string }).type}`);
    }
  }
}
```

Os helpers exportados são `WEBHOOK_EVENT_TYPES`, `WEBHOOK_SIGNATURE_HEADER` (`"MuxPay-Signature"`) e `WEBHOOK_SIGNATURE_TOLERANCE_SECONDS` (300). Os tipos de evento são `PaymentConfirmedEvent`, `PaymentUnattributedEvent`, `PaymentReversedEvent`, `ReconciliationMismatchEvent`, com os respectivos tipos `…Data`.

**Campos novos são aditivos** dentro de `api_version: "v1"`: ignore os campos que você não conhece. Um **tipo de evento novo** não é: o `verifyWebhook` recusa um tipo que não conhece com um `MuxPayWebhookEventError`, então um receptor nunca age sobre algo que não planejou. Atualize o SDK quando você assinar um tipo novo.

## Receptores

Todo receptor faz as mesmas quatro coisas: lê o corpo bruto, verifica, guarda e responde `2xx`.

### Node `http` (o testado)

Este é o [`examples/webhook-receiver.mjs`](../../../packages/sdk/examples/webhook-receiver.mjs), que os testes do SDK executam:

```js
import { createServer } from "node:http";
import { MuxPaySignatureError, MuxPayWebhookEventError, verifyWebhook, WEBHOOK_SIGNATURE_HEADER } from "@muxpay/sdk/webhooks";

const secret = process.env.MUXPAY_WEBHOOK_SECRET;

createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks); // os bytes, intocados
    try {
      const event = verifyWebhook(body, request.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()], secret);
      // guarde o evento aqui e depois responda
      response.writeHead(200).end();
    } catch (error) {
      if (!(error instanceof MuxPaySignatureError || error instanceof MuxPayWebhookEventError)) throw error;
      response.writeHead(400).end();
    }
  });
}).listen(4000, "127.0.0.1");
```

### Express

Monte o parser bruto **só nesta rota**, antes de qualquer `express.json()`:

```ts
import express from "express";
import { verifyWebhook, MuxPaySignatureError, MuxPayWebhookEventError } from "@muxpay/sdk/webhooks";

const app = express();

app.post("/hooks/muxpay", express.raw({ type: "application/json" }), (req, res) => {
  try {
    const event = verifyWebhook(req.body as Buffer, req.header("muxpay-signature"), process.env.MUXPAY_WEBHOOK_SECRET!);
    enqueue(event); // guarde; faça o trabalho depois
    res.sendStatus(200);
  } catch (error) {
    if (error instanceof MuxPaySignatureError || error instanceof MuxPayWebhookEventError) return void res.sendStatus(400);
    throw error;
  }
});
```

### Fastify

Mantenha o corpo bruto com um parser de content-type para esta rota:

```ts
import Fastify from "fastify";
import { verifyWebhook } from "@muxpay/sdk/webhooks";

const app = Fastify();
app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

app.post("/hooks/muxpay", async (request, reply) => {
  const event = verifyWebhook(request.body as Buffer, request.headers["muxpay-signature"] as string | undefined, process.env.MUXPAY_WEBHOOK_SECRET!);
  enqueue(event);
  return reply.code(200).send();
});
```

Registrar o parser na aplicação muda todas as rotas JSON; ponha o receptor num plugin próprio para restringir o efeito.

### Next.js (App Router, runtime Node)

```ts
import { verifyWebhook } from "@muxpay/sdk/webhooks";

export const runtime = "nodejs"; // o verifyWebhook precisa do node:crypto

export async function POST(request: Request): Promise<Response> {
  const body = await request.text(); // o corpo bruto, como string
  try {
    const event = verifyWebhook(body, request.headers.get("muxpay-signature"), process.env.MUXPAY_WEBHOOK_SECRET!);
    await enqueue(event);
    return new Response(null, { status: 200 });
  } catch {
    return new Response(null, { status: 400 });
  }
}
```

Os trechos de Express, Fastify e Next.js seguem a API que a documentação de cada framework indica para ler o corpo bruto; só o receptor em Node `http` é executado pelos testes do SDK. Confira o padrão contra a versão do framework que você usa.

## Rodando um receptor com segurança

- **Verifique antes de qualquer outra coisa.** Não interprete, não faça log e não aja sobre um corpo que não foi verificado. Responda `400` a um que falhou, com o corpo vazio.
- **Responda rápido, trabalhe depois.** O MuxPay espera **10 segundos** por um `2xx`; uma resposta mais lenta é uma falha e é repetida. Guarde o evento (uma linha no banco, uma mensagem numa fila) e responda; faça o trabalho depois.
- **Seja idempotente.** A entrega é **pelo menos uma vez**: o mesmo evento pode chegar duas vezes (um retry depois que o seu `2xx` se perdeu, ou um reenvio manual). Guarde o `id` do evento (ou o header `MuxPay-Event-Id`) numa tabela com restrição de unicidade e ignore um que você já viu. O `id` é o mesmo em toda tentativa.
- **Não dependa da ordem.** Os eventos podem chegar fora de ordem, principalmente depois de retries. Um `payment.reversed` pode chegar antes do `payment.confirmed` que foi repetido. Use `data.status` e `data.id`, não a ordem de chegada.
- **Responda `2xx` só quando for seguro.** Qualquer outra coisa, inclusive `3xx` (redirecionamentos não são seguidos), é repetida. Não responda `2xx` para depois falhar ao guardar o evento.
- **Não responda `410` por acidente.** O `410 Gone` diz ao MuxPay que o endpoint não existe mais: ele **desabilita** o endpoint e para de enviar.
- **Em ações de alto valor, pergunte à API.** Antes de enviar uma mercadoria contra um pagamento, confirme-o com `muxpay.payments.get(event.data.id)`, uma chamada autenticada, em vez de confiar só no webhook.
- **Mantenha o segredo fora do código.** Leia o `whsec_…` do seu cofre de segredos. Um segredo pertence a um endpoint.

### O que o MuxPay faz quando você não responde `2xx`

Ele tenta de novo num cronograma: 10 segundos, 1 minuto, 5 minutos, 30 minutos, 2 horas, 6 horas, 12 horas e 24 horas depois da falha, cada espera com jitter de ±20 %. São nove tentativas em cerca de dois dias. Depois da última, a entrega fica `failed`; ela permanece no log de entregas, e um administrador pode [reenviá-la](recipes.md#ler-o-log-de-entregas-e-reenviar) com o mesmo id de evento e os mesmos bytes.

## Rotacionando um segredo

```ts
const rotated = await muxpay.webhookEndpoints.rotateSecret(endpoint.id);
saveSecret(endpoint.id, rotated.secret); // o novo, mostrado uma vez só
```

Por 24 horas, por padrão (o `previousSecretExpiresAt` diz quando), toda entrega leva **dois** valores `v1`, um por segredo: `t=…,v1=<novo>,v1=<antigo>`. O `verifyWebhook` aceita uma correspondência com qualquer um dos dois, então troque o segredo com que você verifica **quando quiser dentro dessa janela** e nenhuma entrega se perde:

1. Chame o `rotateSecret` e guarde o segredo novo.
2. Faça o deploy do seu receptor com o segredo novo. As entregas assinadas com os dois continuam verificando.
3. Espere o `previousSecretExpiresAt`: dali em diante só a assinatura nova é enviada.

Uma rotação que você inicia com a janela aberta substitui o segredo mais antigo: só o atual e o imediatamente anterior são assinados.

## Testando um receptor

Assine um corpo com um segredo que você escolher e envie:

```ts
import { createHmac } from "node:crypto";

function sign(body: string, secret: string, at = Math.floor(Date.now() / 1000)): string {
  const v1 = createHmac("sha256", secret).update(`${at}.${body}`).digest("hex");
  return `t=${at},v1=${v1}`;
}

const body = JSON.stringify({ id: "evt_test_1", type: "payment.confirmed", api_version: "v1", created_at: new Date().toISOString(), data: { /* … */ } });
const header = sign(body, "whsec_test_only");
// faça um POST do corpo com o header "MuxPay-Signature: <header>" para o seu receptor
```

O repositório traz um emissor pronto: o [`webhook-test-delivery.mjs`](../../../packages/sdk/examples/webhook-test-delivery.mjs) assina um `payment.confirmed` de exemplo e o envia a um receptor local, e a opção `--tamper` altera o corpo depois de assinar, para você ver uma rejeição. O [quickstart](quickstart.md#parte-1-sua-própria-api-um-cliente-um-webhook) roda os dois. Para vetores de teste de assinatura em qualquer linguagem, veja o [`signature-vectors.json`](../../../packages/shared/fixtures/webhooks/signature-vectors.json).

## Escrevendo um verificador em outra linguagem

O algoritmo são duas linhas: o header é `t=<unix>,v1=<hex>`, e `v1 = hex(HMAC-SHA256(secret, "<t>.<raw body>"))`, com o segredo usado inteiro, prefixo `whsec_` incluído, como bytes UTF-8. Compare em tempo constante, rejeite se `|now − t| > 300` e aceite se **algum** `v1` bater. O arquivo de vetores tem casos para os limites da tolerância, um corpo alterado, o segredo errado, uma rotação e headers malformados.
