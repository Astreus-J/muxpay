# Erros

Status: **Implementado** (K-01, K-02). O que o SDK lança, o que cada erro carrega e como tratá-lo. Regras práticas: capture `MuxPayError` para qualquer coisa que o SDK lance, capture uma subclasse para um tipo de falha e **use `switch` em `error.code`, nunca em `error.message`**. As mensagens são para pessoas e podem mudar; os codes são estáveis.

## A hierarquia

```
MuxPayError                          qualquer coisa que o SDK lança
├── MuxPayApiError                   a API respondeu com um status de erro
│   ├── AuthenticationError          401
│   ├── PermissionError              403
│   ├── NotFoundError                404
│   ├── ConflictError                409
│   ├── ValidationError              code validation_failed (400), e todo 422
│   └── RateLimitError               429, com retryAfter
├── MuxPayConnectionError            sem resposta: falha de rede ou timeout
├── MuxPaySignatureError             um webhook não passou na verificação (@muxpay/sdk/webhooks)
│   └── MuxPayWebhookEventError      um corpo assinado que não é um evento (classe separada, mesma base)
└── SacTransferError                 o helper de envio recusou a entrada (@muxpay/sdk/stellar)
```

O `MuxPayWebhookEventError` estende `MuxPayError`, e não `MuxPaySignatureError`: a assinatura estava certa, o corpo é que não era um evento. Todas as classes definem `name` como o nome da própria classe, então `error.name` é seguro em logs. Importe cada uma do ponto de entrada que a exporta: os erros da API vêm de `@muxpay/sdk`, os de webhook de `@muxpay/sdk/webhooks`, e `SacTransferError` de `@muxpay/sdk/stellar`. O `MuxPaySignatureError` é exportado tanto pela raiz quanto por `/webhooks`.

Um erro que não estende `MuxPayError` é um bug no seu código ou no SDK, não uma falha da chamada: deixe-o subir. Duas exceções são propositais: o `RangeError` que o `verifyWebhook` lança para um `toleranceSeconds` ou `now` inválido, e um `TypeError` comum vindo do seu próprio `fetch`.

## `MuxPayApiError` e suas subclasses

Lançado quando a API responde com um status fora de `2xx`.

| Propriedade | Tipo | Significado |
|---|---|---|
| `status` | `number` | O status HTTP |
| `code` | `ApiErrorCode` | O code de erro estável da API. Sem um corpo de problema, ele é derivado do status, do mesmo jeito que a API faz |
| `message` | `string` | O `detail` do problema; se não houver, o `title`; se não houver, uma linha genérica. Para pessoas |
| `requestId` | `string \| undefined` | O `X-Request-Id` da API. Cite-o quando pedir ajuda |
| `problem` | `ProblemDetails \| undefined` | O corpo RFC 9457 inteiro: `type`, `title`, `status`, `detail`, `code`, `requestId` e, em validação, `errors` |

O `RateLimitError` acrescenta `retryAfter: number | undefined`, em **segundos**.

### Qual classe para qual resposta

| Resposta | Classe | `code` típico |
|---|---|---|
| `400` com `validation_failed` | `ValidationError` | `validation_failed`, com `problem.errors` |
| `400` sem ele (JSON malformado, um cursor inválido) | `MuxPayApiError` | `bad_request` |
| `401` | `AuthenticationError` | `unauthorized` |
| `403` | `PermissionError` | `forbidden` |
| `404` | `NotFoundError` | `not_found` |
| `409` | `ConflictError` | `conflict` |
| `413`, `415` | `MuxPayApiError` | `payload_too_large`, `unsupported_media_type` |
| `422` | `ValidationError` | `vault_not_verified`, `asset_not_supported`, `idempotency_key_reuse` |
| `429` | `RateLimitError` | `rate_limited` |
| `500` | `MuxPayApiError` | `internal_error` |
| `503` | `MuxPayApiError` | `service_unavailable` |

Repare na linha do `422`: um `ValidationError` é **qualquer** `422`, além de um `validation_failed`. Um vault não verificado é um `ValidationError` com `code: "vault_not_verified"`. Então teste a classe para saber que "a requisição foi recusada", e o `code` para saber "por quê".

### Os codes

| `code` | Status | Significado | O que fazer |
|---|---|---|---|
| `validation_failed` | 400 | O corpo, a query, o caminho ou um header é inválido | Corrija a requisição. `problem.errors` lista cada campo: `{ path, code, message }` |
| `bad_request` | 400 | JSON malformado, ou um cursor inválido | Corrija a requisição; não reaproveite um cursor que você montou |
| `unauthorized` | 401 | A chave está ausente, errada, revogada ou expirada | Confira a chave. Não repita |
| `forbidden` | 403 | A chave não tem o escopo que a chamada exige | Use uma chave com o escopo (veja a [referência](api-reference.md)) |
| `not_found` | 404 | O registro não existe, **ou pertence a outro tenant** (a API não diz qual dos dois) | Confira o id |
| `conflict` | 409 | Um `externalId` duplicado; uma chamada com a mesma chave de idempotência ainda em andamento; um vault sem mux ids; um endpoint ou vault desabilitado; uma correção no estado errado | Leia a mensagem; com frequência, leia o recurso e decida |
| `payload_too_large` | 413 | O corpo é grande demais | Envie menos |
| `unsupported_media_type` | 415 | O corpo não era JSON | Só acontece por um `fetch` próprio |
| `idempotency_key_reuse` | 422 | A chave já foi usada antes com outro método, caminho ou corpo | Use uma chave nova para uma operação nova |
| `vault_not_verified` | 422 | O vault não está `verified` (ou o hash do Wasm dele não é permitido) | Fale com o operador; veja [solução de problemas](troubleshooting.md#vault_not_verified) |
| `asset_not_supported` | 422 | Não é um SAC, não há contrato, ou o asset está numa rede diferente da do vault | Confira o id do contrato e a rede |
| `rate_limited` | 429 | Requisições demais | Espere `retryAfter` segundos (o SDK já tentou de novo) |
| `internal_error` | 500 | Uma falha do lado da API | Tente mais tarde; informe o `requestId` |
| `service_unavailable` | 503 | A API não alcança o que precisa (o banco de dados ou o nó da Stellar) | Tente mais tarde |

Os codes são a constante `API_ERROR_CODES` do `@muxpay/shared`; um teste na API mantém as duas listas iguais.

### Erros de campo

```ts
import { ValidationError } from "@muxpay/sdk";

try {
  await muxpay.customers.create({ name: "" });
} catch (error) {
  if (error instanceof ValidationError && error.code === "validation_failed") {
    for (const field of error.problem?.errors ?? []) {
      console.log(field.path, field.code, field.message); // por exemplo "name too_small …"
    }
  }
}
```

## `MuxPayConnectionError`

Nenhuma resposta chegou: a rede falhou, o nome não resolveu, a conexão caiu ou a requisição deu timeout.

| Propriedade | Significado |
|---|---|
| `timedOut` | `true` quando o `timeoutMs` acabou |
| `cause` | O erro que o `fetch` lançou, para os seus logs. Não o mostre a um usuário: ele pode revelar a sua rede |

Quando você o vê, o SDK já tentou de novo (onde a chamada é [repetível](configuration.md#retries)). Depois de um erro de conexão numa chamada que **altera algo**, a primeira tentativa pode ter rodado: não presuma que não rodou. Com a chave de idempotência gerada, repetir a chamada é seguro, mas só dentro da mesma chamada do SDK. Entre chamadas diferentes, use o seu próprio `idempotencyKey` ou leia o recurso antes.

## `MuxPaySignatureError`

Um webhook não passou na verificação. O `code` dele é um destes:

| `code` | Causa |
|---|---|
| `raw_body_required` | Você passou algo que não é string nem bytes: em geral, um objeto já interpretado. Passe o corpo exatamente como chegou |
| `invalid_secret` | O segredo está vazio ou não é uma string |
| `malformed_header` | O header `MuxPay-Signature` está ausente, grande demais ou não tem o formato `t=…,v1=…` |
| `timestamp_out_of_tolerance` | A hora da assinatura está a mais de 300 segundos de agora: um replay, ou um relógio errado do seu lado |
| `no_matching_signature` | Nenhum `v1` bate com este corpo e este segredo: o segredo errado, ou o corpo foi alterado |

Responda `400` a esses casos. Veja [webhooks](webhooks.md#verificando-uma-entrega). A mensagem nunca contém o corpo, o segredo nem uma assinatura.

O `MuxPayWebhookEventError` é lançado pelo `verifyWebhook` (e não pelo `verifyWebhookSignature`) quando a assinatura está certa e o corpo não é um evento do [catálogo](webhooks.md#eventos): não é JSON em UTF-8, falta `id`, `type` ou `data`, ou o tipo é um que o SDK não conhece.

## `SacTransferError`

Lançado pelo `buildSacTransfer` antes de montar qualquer coisa. O `code` dele é um entre `invalid_input`, `invalid_source_account`, `invalid_sequence`, `invalid_destination`, `invalid_asset`, `invalid_amount`, `invalid_network_passphrase`, `invalid_fee`, `invalid_timeout` e `invalid_transaction`. Uma mensagem nunca repete a entrada recusada, então uma chave secreta passada por engano não é ecoada. Veja o [helper de envio](stellar.md#erros).

## Padrões

Trate o que é específico e deixe o resto subir:

```ts
import { MuxPayApiError, MuxPayConnectionError, MuxPayError, NotFoundError, RateLimitError } from "@muxpay/sdk";
import type { Payment } from "@muxpay/sdk";

export async function findPayment(id: string): Promise<Payment | null> {
  try {
    return await muxpay.payments.get(id);
  } catch (error) {
    if (error instanceof NotFoundError) return null; // um "não" esperado
    if (error instanceof RateLimitError) throw new TryAgainLater(error.retryAfter ?? 60);
    if (error instanceof MuxPayConnectionError) throw new TryAgainLater(30); // o SDK já tentou de novo
    if (error instanceof MuxPayApiError) logger.error({ name: error.name, code: error.code, status: error.status, requestId: error.requestId });
    else if (error instanceof MuxPayError) logger.error({ name: error.name });
    throw error;
  }
}
```

Use o `code` quando uma classe cobre várias causas:

```ts
import { ConflictError } from "@muxpay/sdk";

try {
  await muxpay.customers.create({ externalId });
} catch (error) {
  if (!(error instanceof ConflictError)) throw error;
  // 409 conflict: esse externalId já existe, ou a mesma chave de idempotência ainda está em andamento. Leia o cliente:
  const existing = await findCustomerByExternalId(externalId); // veja as receitas
  if (existing === undefined) throw error; // é o segundo caso: tente de novo daqui a pouco
}
```

Não faça log do `error.problem` às cegas, em nível alto, numa aplicação multi-tenant: ele pode citar um campo que você enviou. O `code`, o `status` e o `requestId` são sempre seguros.

### Nunca ponha isto num log ou numa mensagem

A chave de API, o segredo de um webhook (`whsec_…`), um `key` criado (`mpk_…`), o corpo de um webhook ou o header `Authorization` de uma requisição. Os erros do próprio SDK nunca os contêm; um erro que você monte a partir da requisição pode conter.
