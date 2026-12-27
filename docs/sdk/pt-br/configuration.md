# Configuração

Status: **Implementado** (K-02). Como criar o cliente e o que ele faz em cada chamada: timeouts, retries, chaves de idempotência e ids de requisição. A referência método a método está na [referência da API](api-reference.md).

## Criando o cliente

```ts
import { MuxPay } from "@muxpay/sdk";

const muxpay = new MuxPay({
  baseUrl: "https://api.example.com",
  apiKey: process.env.MUXPAY_API_KEY!,
  timeoutMs: 10_000,
  maxRetries: 2,
});
```

O `new MuxPay(options)` valida as opções na hora e lança um `MuxPayError` com uma mensagem que diz qual delas está errada. Nada vai para a rede até a primeira chamada. Crie **um cliente por chave de API** e reaproveite: ele não mantém conexão nem estado além das opções, então é seguro compartilhá-lo entre requisições.

| Opção | Tipo | Padrão | Significado |
|---|---|---|---|
| `apiKey` | `string` | obrigatória | A chave, enviada como `Authorization: Bearer <key>`. Não vazia, só ASCII visível (sem espaços nem caracteres de controle). Fica num campo privado e nunca aparece numa mensagem de erro |
| `baseUrl` | `string` | obrigatória | Onde a API está. **Não existe host padrão**. Só `https`, exceto `http://localhost`, `http://127.0.0.1` e `http://[::1]`. Sem credenciais, query string ou fragmento. Uma `/` no final é removida; um prefixo de caminho é mantido (`https://example.com/muxpay`) |
| `timeoutMs` | `number` | `10000` | Por **tentativa**, um número inteiro de 1 a 600000. Uma chamada que faz retry pode levar mais no total |
| `maxRetries` | `number` | `2` | Retries depois da primeira tentativa, um número inteiro de 0 a 10. `0` desliga o retry |
| `fetch` | `(input: string, init: RequestInit) => Promise<Response>` | `fetch` global | Troque para testes, um proxy ou um agente próprio |
| `dangerouslyAllowBrowser` | `boolean` | `false` | Silencia o [aviso de navegador](#rodando-em-um-navegador) |
| `warn` | `(message: string) => void` | `console.warn` | Para onde vai o aviso de navegador |

A chave de API é um segredo de servidor. Leia-a do seu cofre de segredos ou de uma variável de ambiente; nunca a escreva no código-fonte e nunca faça log do objeto de opções.

```ts
// Lança na construção, antes de qualquer requisição:
new MuxPay({ baseUrl: "http://api.example.com", apiKey }); // MuxPayError: baseUrl must use https; plain http is allowed only for localhost.
new MuxPay({ baseUrl: "https://api.example.com", apiKey: "" }); // MuxPayError: apiKey is required: …
new MuxPay({ baseUrl: "https://api.example.com", apiKey, maxRetries: 11 }); // MuxPayError: maxRetries must be a whole number from 0 to 10.
```

As mensagens de erro do SDK são em inglês, e os exemplos mostram o texto exato que ele lança.

## O que uma chamada faz

Toda chamada passa pelo `muxpay.http`, a camada HTTP do SDK, nesta ordem:

1. **Monta a requisição.** A URL é `<baseUrl>/v1<path>`; valores de query que são `undefined` ficam de fora. Um corpo é enviado como JSON.
2. **Adiciona os headers.** `Accept: application/json`, `Authorization`, um `X-Request-Id` (um UUID criado para esta chamada), `Content-Type` quando há corpo e um `Idempotency-Key` numa chamada que altera algo.
3. **Envia com um timeout.** Se nenhuma resposta chegar dentro de `timeoutMs`, a tentativa é abortada e conta como uma falha de conexão com `timedOut: true`.
4. **Lê a resposta.** Um `2xx` com corpo JSON devolve o corpo já interpretado. Um `204`, ou um corpo vazio, devolve `undefined`. Um corpo que não é JSON num `2xx` lança um `MuxPayError`. Qualquer outro status lança um [erro tipado da API](errors.md).
5. **Faz retry** onde é seguro, e então devolve ou lança.

O `X-Request-Id` é o mesmo em todo retry de uma chamada. Quando a API responde, ela manda o próprio `X-Request-Id`, e é ele que fica em `error.requestId`: cite-o quando pedir ajuda, porque ele localiza a requisição nos logs da API.

## Timeouts

O `timeoutMs` limita uma tentativa, não a chamada inteira. Com os valores padrão (10 s, 2 retries), uma chamada que sempre dá timeout leva até uns 30 s, mais as esperas entre as tentativas. Se você precisa de um teto rígido para uma chamada, dispute-a contra um timer seu, ou diminua o `maxRetries`.

O SDK ainda não tem um `AbortSignal` por chamada. Para cancelar uma chamada, pare de esperar por ela; a tentativa em andamento termina ou dá timeout sozinha.

## Retries

O SDK repete uma chamada quando ela falhou de um jeito que pode passar, e só quando repeti-la não pode causar dano.

| Falha | Repete? |
|---|---|
| Erro de rede (sem resposta) | Sim, se a chamada for **repetível** (veja abaixo) |
| Timeout | Sim, se for repetível |
| `5xx` | Sim, se for repetível |
| `429 Too Many Requests` | **Sempre**: a API recusou a chamada antes de executá-la |
| Qualquer outro `4xx` | Nunca. A requisição está errada; mandar de novo não muda isso |
| Um `2xx` cujo corpo não é JSON | Nunca |

Uma chamada é **repetível** quando é um `GET` ou quando leva um `Idempotency-Key`. O motivo: depois de um erro de rede ou de um timeout, a primeira tentativa pode já ter rodado. Repetir um `GET` é inofensivo, e repetir uma chamada com chave de idempotência é inofensivo porque a API reconhece a chave e responde com o primeiro resultado em vez de rodar de novo. Uma chamada que altera algo e **não** tem chave (veja `idempotencyKey: false` mais adiante) só é repetida depois de um `429`.

**A espera entre as tentativas** cresce de forma exponencial, com jitter: uma espera aleatória entre metade e a totalidade de `500 ms × 2^retry`, limitada a 8 s.

| Retry | Espera |
|---|---|
| 1º | 250 a 500 ms |
| 2º | 500 a 1000 ms |
| 3º | 1 a 2 s |
| 4º | 2 a 4 s |
| 5º em diante | 4 a 8 s |

Quando a API manda `Retry-After` (em segundos ou como uma data HTTP), o SDK espera esse tempo no lugar. Se ela pedir mais de **60 segundos**, o SDK não espera: lança o `RateLimitError` na hora, com `retryAfter` em segundos, e o seu código decide o que fazer.

Depois do último retry, o erro da última tentativa é lançado.

## Idempotência

Uma chamada com `POST`, `PATCH`, `PUT` ou `DELETE` leva um `Idempotency-Key`: um UUID que o SDK cria e **reaproveita em todo retry** daquela chamada. A API guarda a primeira resposta bem-sucedida sob a chave por 24 horas e responde uma repetição com essa mesma resposta (header `Idempotent-Replayed: true`), sem rodar de novo. Assim, um retry depois de uma resposta perdida não consegue criar dois clientes.

Passe a sua própria chave quando uma chamada **posterior**, talvez de outro processo, precisar ser reconhecida como a mesma operação. Uma chave tem de 1 a 255 caracteres ASCII visíveis.

```ts
const orderId = "1042";
await muxpay.customers.create(
  { externalId: `order-${orderId}`, name: `Order ${orderId}` },
  { idempotencyKey: `create-customer-order-${orderId}` },
);
```

O que a API faz com uma chave:

| Situação | Resultado |
|---|---|
| Primeira requisição com a chave | Roda; um `2xx` é guardado |
| Mesma chave, mesmo método, caminho e corpo | A resposta guardada de novo. Nada roda |
| Mesma chave, método, caminho ou corpo diferente | `422`, code `idempotency_key_reuse` |
| Mesma chave enquanto a primeira requisição ainda roda | `409`, code `conflict`. Tente de novo daqui a pouco |
| A primeira requisição falhou | Nada é guardado; a chave fica livre e o retry roda |
| 24 horas depois | A chave é esquecida; a próxima requisição roda como nova |

Cuidado com o caso do `409`: se uma tentativa dá timeout enquanto o servidor ainda trabalha nela, o retry do SDK usa a mesma chave e pode encontrar esse `409` (um `ConflictError`), embora a primeira tentativa ainda possa dar certo. Quando você precisar descobrir o que aconteceu, leia o recurso depois, em vez de repetir a escrita.

### Chamadas que recusam a chave

Três rotas **recusam** um `Idempotency-Key` com `400`, porque a resposta delas traz um segredo que aparece uma única vez, e uma cópia guardada o manteria por 24 horas: `webhookEndpoints.create`, `webhookEndpoints.rotateSecret` e `apiKeys.create`. O SDK não envia chave nelas (`idempotencyKey: false`) e, por isso, as repete **só depois de um `429`**: depois de um timeout, a primeira tentativa pode já ter criado um endpoint ou uma chave, e repetir a chamada poderia criar uma segunda. Se uma dessas chamadas falhar com um erro de conexão, liste o recurso antes de tentar de novo.

Pelo mesmo motivo, uma chamada que você faça com `muxpay.http.request` para uma rota dessas precisa de `idempotencyKey: false`.

## `fetch` próprio

O `fetch` é o único caminho do SDK até a rede, então é o lugar certo para um proxy, um agente TLS próprio, logs, tracing ou um dublê de teste. Ele recebe a URL final e um `RequestInit` (com `signal`, `headers`, `method` e `body`) e precisa devolver uma `Response`.

```ts
const muxpay = new MuxPay({
  baseUrl: "https://api.example.com",
  apiKey,
  fetch: async (input, init) => {
    const started = Date.now();
    const response = await fetch(input, init);
    console.log(init.method, new URL(input).pathname, response.status, `${Date.now() - started} ms`);
    return response;
  },
});
```

O header `Authorization` está em `init.headers`: não faça log dele. O SDK chama a sua função como uma função comum, nunca como método do cliente, então ela também funciona com o `fetch` de um navegador.

## Rodando em um navegador

A chave de API é um **segredo**. Numa página, qualquer pessoa consegue lê-la. O SDK detecta um navegador (um `window` e um `document` globais) e avisa uma vez por cliente, com este texto:

> MuxPay SDK: running in a browser exposes the API key to anyone who opens the page. Call the API from your server, or pass dangerouslyAllowBrowser: true if the key is meant to be public.

O certo é chamar a API a partir do seu servidor. Passe `dangerouslyAllowBrowser: true` só quando a chave realmente for pública, por exemplo uma chave só de `read` para uma demo pública, e nunca uma com `write` ou `admin`. O `warn` muda para onde a mensagem vai:

```ts
new MuxPay({ baseUrl, apiKey, warn: (message) => logger.warn(message) });
```

O ponto de entrada raiz carrega no navegador. O `@muxpay/sdk/webhooks` não (ele usa `node:crypto`), e um receptor de webhook também não faz sentido lá.

## A camada HTTP crua

O `muxpay.http` é o cliente que todo recurso usa. Use-o para uma rota que o SDK ainda não tem método. Ele mantém a autenticação, os retries, a idempotência e os erros tipados.

```ts
import type { VaultBalances } from "@muxpay/sdk";

const report = await muxpay.http.request<VaultBalances>({ method: "GET", path: `/vaults/${vaultId}/balances` });
```

| Campo | Significado |
|---|---|
| `method` | `GET`, `POST`, `PATCH`, `PUT` ou `DELETE` |
| `path` | Começa com `/` e é **relativo a `/v1`**: `/customers`, não `/v1/customers` |
| `query` | Um objeto de strings, numbers e booleans; valores `undefined` são ignorados |
| `body` | Qualquer valor que serialize para JSON |
| `idempotencyKey` | Uma chave sua, ou `false` para não enviar nenhuma (veja [acima](#chamadas-que-recusam-a-chave)). Ignorado num `GET` |

O parâmetro de tipo é uma promessa sua sobre o formato: o `http.request<T>` não valida a resposta. Codifique com `encodeURIComponent` um segmento de caminho que veio de fora, como os métodos dos recursos fazem. As [receitas](recipes.md) trazem cada rota que não tem método.

## Runtimes

O SDK usa só `fetch`, `AbortController`, `setTimeout` e `crypto.randomUUID`, então roda onde eles existirem: Node 24 e outros runtimes com os mesmos globais. O `@muxpay/sdk/webhooks` também precisa de `node:crypto` e `Buffer`. O runtime testado é o Node 24.
