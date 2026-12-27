# Solução de problemas

Status: **Implementado**. As mensagens e os sintomas que você tem mais chance de encontrar, com o que os causa e o que mudar. Os erros são explicados classe por classe em [erros](errors.md). Quando pedir ajuda, informe o `code` do erro, o `status` e o `requestId`, nunca a chave de API nem um segredo. As mensagens de erro do SDK são em inglês, então os títulos abaixo trazem o texto exato que você vai ver.

## Configurando o cliente

### `baseUrl must use https; plain http is allowed only for localhost.`

O cliente se recusa a enviar uma chave por uma conexão sem criptografia. Use uma URL `https://`. Para uma API local, `http://localhost:3000`, `http://127.0.0.1:3000` e `http://[::1]:3000` são aceitos; um nome local como `http://api.test` não é.

### `baseUrl must not contain credentials, a query or a fragment.`

Coloque só a origem, e um prefixo de caminho se a sua API estiver atrás de um: `https://api.example.com` ou `https://example.com/muxpay`. Não acrescente `/v1`: o SDK acrescenta, e um caminho que você passa ao `http.request` é relativo a ele.

### `apiKey is required: …`

A chave está vazia, ausente (`process.env.MUXPAY_API_KEY` é `undefined`) ou tem um espaço ou um caractere de controle, geralmente uma quebra de linha no final, vinda de um arquivo. Faça `apiKey.trim()` quando a ler de um arquivo.

### `No fetch is available: pass one in the fetch option.`

O runtime não tem `fetch` global. Use o Node 24, ou passe o seu em `fetch`.

### `Cannot find module '@muxpay/sdk/stellar'` ou `…/webhooks`

Duas causas. O pacote não foi compilado: rode `npm run build:packages` na raiz do repositório. Ou o caminho do import não é um dos três pontos de entrada (`@muxpay/sdk`, `@muxpay/sdk/webhooks`, `@muxpay/sdk/stellar`): o mapa de `exports` recusa qualquer outro caminho, como `@muxpay/sdk/dist/...`, com `ERR_PACKAGE_PATH_NOT_EXPORTED`.

### `Cannot find package '@stellar/stellar-sdk'` no ponto de entrada `/stellar`

É uma peer dependency opcional. Instale o `@stellar/stellar-sdk` 17.3.0 ou mais novo no seu projeto.

### Um aviso sobre rodar em um navegador

A chave ficaria pública. Chame a API a partir do seu servidor. Veja [rodando em um navegador](configuration.md#rodando-em-um-navegador).

## Chamadas que falham

### `AuthenticationError`, status 401, code `unauthorized`

A chave está errada, revogada ou expirada, ou pertence a outro deploy. Confira com o `muxpay.apiKeys.list()`, a partir de uma chave que possa chamá-lo; uma chave revogada ou expirada mostra o seu `status`. Uma chave aparece uma vez, na criação: se você a perdeu, crie uma nova.

### `PermissionError`, status 403, code `forbidden`

A chave não tem um escopo. O `GET` precisa de `read`, as alterações precisam de `write`, e as rotas de operador precisam de `admin` **também**. Uma chave só com `admin` não consegue ler, e uma com `read` e `write` não consegue registrar um vault. Veja [o escopo que cada método exige](api-reference.md) e o que a sua chave tem:

```ts
console.log((await muxpay.apiKeys.current()).scopes);
```

### `NotFoundError`, status 404, mas o registro existe

A API dá a mesma resposta para "esse id não existe" e "esse id pertence a outro tenant", para que um tenant nunca descubra o que existe em outro lugar. Confira se o id veio do mesmo tenant, e do mesmo deploy, da chave.

### `ConflictError`, status 409

Tem vários significados; leia o `error.message`:

- *A customer with this externalId already exists.* Encontre o que já existe ([receita](recipes.md#encontrar-um-cliente-pelo-seu-próprio-id)).
- *The vault has no mux ids left.* Aloque em outro vault.
- *Webhook endpoint is disabled*, *vault disabled*: recrie ou habilite de novo.
- Uma correção no estado errado: o pagamento já está estornado, ou não está `unattributed`.
- *Revoking the key making the request.* Use outra chave admin.
- O mesmo `Idempotency-Key` ainda está rodando na primeira requisição. Espere um instante e leia o recurso antes de repetir: a primeira chamada pode dar certo.

### `ValidationError`

Olhe o `error.code`. Com `validation_failed` (HTTP 400), o `error.problem.errors` lista os campos: `{ path, code, message }`. Com outro code, é uma recusa de domínio (HTTP 422):

#### `vault_not_verified`

O vault não está `verified`: o contrato dele não é código Wasm, ou o hash do Wasm não está na lista de permitidos do deploy (`MUXPAY_VAULT_WASM_HASHES`), ou o endereço não tem contrato. Quem resolve é o operador. Veja o `muxpay.vaults.get(id)`: só um vault com `status: "verified"` pode receber destinos, e só um vault verificado é acompanhado pelo indexador.

#### `asset_not_supported`

O endereço não é um Stellar Asset Contract, não tem contrato nenhum, não pôde ser lido, ou está em uma rede diferente da do vault. Confira a `network` e o `sacContractId` (ele começa com `C`).

#### `idempotency_key_reuse`

Você usou o mesmo `idempotencyKey` para um método, caminho ou corpo diferente. Uma chave nomeia **uma** operação: derive-a daquilo de que a operação trata (`create-customer-order-1042`), não de um contador que você zera.

### `RateLimitError`, status 429

O limite da API foi atingido (por padrão, 120 requisições por minuto por chave, e 10 por minuto nas rotas de operador; o operador pode mudar isso). O SDK já esperou e tentou de novo. Se ainda assim chegar, desacelere ou agrupe: use um `limit` maior nas listas e não faça polling mais rápido que a cada uns dois segundos. O `error.retryAfter` diz quantos segundos esperar.

### `MuxPayConnectionError`

Nenhuma resposta voltou.

- `timedOut: true`: a API não respondeu dentro de `timeoutMs` (10 s por padrão), em todas as tentativas. Confira se a API está de pé (`curl <baseUrl>/health/live`) e só então aumente o `timeoutMs`, se a chamada for lenta por natureza.
- `timedOut: false`: a conexão falhou. Leia o `error.cause`: `ECONNREFUSED` é uma porta em que ninguém escuta (a API está rodando, e o `baseUrl` está com a porta certa?); `ENOTFOUND` é um nome que não resolve; um erro de TLS é um certificado em que o seu runtime não confia.

### `The MuxPay API answered 200 with a body that is not JSON.`

Algo que não é a API respondeu: um proxy, uma página de login, uma página de erro de CDN. Confira o `baseUrl`; abra-o num navegador com `/health/live` no final.

### `MuxPayError: path must start with /.`

Você passou um caminho como `customers` ao `http.request`. Escreva `/customers`.

### `MuxPayError: idempotencyKey must be 1 to 255 visible ASCII characters.`

A chave tem um espaço, uma quebra de linha ou um caractere fora do ASCII imprimível. Use letras, dígitos e `-_:.`.

### `503`, code `service_unavailable`

A API não conseguiu alcançar o que precisa: o banco de dados ou o nó da Stellar. É temporário. Se for em `vaults.register` ou `assets.register`, é o nó. Tente de novo daqui a pouco.

### Um `500`, code `internal_error`

Uma falha do lado da API. Tente uma vez de novo; se persistir, envie o `requestId` a quem opera a API.

## Pagamentos

### Um pagamento foi feito e não aparece

Siga em ordem:

1. **Qual endereço foi pago?** Abra a transação num explorador. Um pagamento ao endereço `C…` comum do vault, ou ao `W…` de outro vault, não é deste cliente. Transferências para o `C…` comum chegam como `unattributed` ([receita](recipes.md#achar-os-pagamentos-que-ninguém-reivindicou)).
2. **O asset está habilitado no vault?** `muxpay.vaults.get(id)`: o asset precisa estar em `assets` com `enabled: true`. Senão, o indexador ignora as transferências dele para aquele vault ([`enableAsset`](api-reference.md#vaultsenableassetvaultid-asset-options)).
3. **O vault está `verified`?** Só um vault verificado é acompanhado.
4. **O indexador está rodando, e quão atrás ele está?** O `GET /health/ready` informa o atraso dele. Um pagamento normalmente aparece em poucos ledgers depois da transferência. [Conciliar](recipes.md#conciliar-um-vault) mostra o `lagLedgers`.
5. **A transação deu certo?** Uma transação que falhou na rede não moveu nada.
6. **Foi antes de o indexador começar a ler?** O indexador começa no `INDEXER_START_LEDGER` (ou no último ledger menos uma margem) na primeira execução; uma transferência de antes disso não é lançada, então fundos que já estavam no vault antes aparecem numa [conciliação](recipes.md#conciliar-um-vault) como um saldo na rede que o livro-razão não tem. Veja a [arquitetura do indexador](../../architecture/indexer-architecture.md).

### O saldo não bate com o que eu espero

Leia-o a partir do livro-razão: o `muxpay.payments.postings(paymentId)` de cada pagamento mostra os diários. Um estorno ou um ajuste explica a maior parte das diferenças. Um pagamento `reversed` não está no saldo do cliente, e um `unattributed` nunca esteve.

### O `payment.amount` está errado por um fator de dez milhões

São unidades-base. `250000000` de um asset com 7 casas decimais é 25. Veja [mostrar um valor para uma pessoa](recipes.md#mostrar-um-valor-para-uma-pessoa).

### `RangeError: The number … cannot be converted to a BigInt` ou perda de precisão

Você converteu um valor por um `number` do JavaScript. Mantenha-o como string e use `BigInt(amount)`.

## Webhooks

### `MuxPaySignatureError: no_matching_signature`

De longe, a causa mais comum é o corpo: o seu framework o interpretou e você verificou `JSON.stringify(parsed)`. Verifique os bytes brutos ([o corpo bruto](webhooks.md#o-corpo-bruto)). Depois: o segredo é de outro endpoint, ou o antigo, depois de uma rotação (use o que o `rotateSecret` devolveu), ou um proxy reescreveu o corpo (compressão, espaços em branco). Faça log do tamanho do corpo que você verifica e compare com o `Content-Length` da entrega; nunca faça log do corpo.

### `MuxPaySignatureError: timestamp_out_of_tolerance`

A hora da assinatura está a mais de 5 minutos do seu relógio. Ou o relógio do seu servidor está errado (use NTP), ou é um **replay** de uma requisição capturada, ou um retry que a sua fila segurou por tempo demais: verifique quando a requisição chega e só depois ponha na fila.

### `MuxPaySignatureError: malformed_header`

O header está ausente ou ilegível. Confira o nome: o Node o converte para minúsculas (`request.headers["muxpay-signature"]`), e alguns proxies removem headers que não conhecem. Não passe o objeto de headers inteiro.

### `MuxPaySignatureError: raw_body_required`

Você passou um objeto. Passe a string ou o `Buffer`.

### `MuxPayWebhookEventError: Unknown webhook event type`

A assinatura estava certa e o tipo é novo para esta versão do SDK. Atualize o SDK, ou responda `2xx` para os tipos que você não trata: um `400` faz o MuxPay repetir por dois dias.

### Nenhuma entrega chega

1. **O endpoint está `active` e assinou o tipo?** `muxpay.webhookEndpoints.list()`. Um endpoint recebe os eventos que acontecem **depois** de ele ser criado, nunca os anteriores.
2. **A URL é permitida?** Precisa ser `https` e pública. Um receptor local precisa de `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` na API, só em desenvolvimento.
3. **O worker está rodando?** As entregas são enviadas por um worker, não pelo processo da API.
4. **O que o log de entregas diz?** `GET /v1/webhook-deliveries?endpointId=…` ([receita](recipes.md#ler-o-log-de-entregas-e-reenviar)): o status que o seu endpoint respondeu, quanto tempo levou e por que falhou.
5. **Você respondeu `410`?** Isso desabilita o endpoint.

### O mesmo evento chega duas vezes

É esperado: a entrega é pelo menos uma vez. Deduplique pelo `id` do evento ([rodando um receptor com segurança](webhooks.md#rodando-um-receptor-com-segurança)).

## Helper de envio

### `SacTransferError: invalid_destination`

O destino não é um endereço de contrato muxed `W…`. Um endereço `C…` comum do vault é recusado de propósito, porque uma transferência para ele não leva nenhum cliente; use o `wAddress` do cliente.

### `SacTransferError: invalid_amount`

Foi passado um `number`, ou o valor é zero, negativo ou tem ponto decimal. Passe um `bigint` ou uma string de dígitos em unidades-base.

### A transação foi montada, mas a rede a recusa

Olhe o resultado do `sendTransaction`: o `ERROR` traz um `errorResult`. As causas usuais são uma conta de quem paga sem o asset ou sem XLM para a taxa, um número de sequência desatualizado (leia de novo com o `getAccount` logo antes de montar), uma transação que expirou (`timeoutSeconds`) e a passphrase da rede errada.

### Qual versão do `@stellar/stellar-sdk`?

A 17.3.0 ou mais nova. Nas medições do R-04, a 17.2.1 e a 16.4.1 não conseguiram pagar um endereço `W…`, porque o `Address` delas o rejeita.

## FAQ

**Posso usar o SDK num navegador?** O ponto de entrada raiz carrega, mas a chave ficaria pública. Não faça isso.

**Funciona com CommonJS?** Sim: o `require("@muxpay/sdk")` funciona, com declarações.

**Dá para cancelar uma chamada?** Ainda não; não há `AbortSignal` por chamada. Pare de esperar por ela.

**Posso mudar o timeout de uma chamada só?** Ainda não; o `timeoutMs` vale para o cliente. Crie um segundo cliente com outro timeout para as rotas lentas (a conciliação conversa com o nó da Stellar).

**Posso registrar as requisições em log?** Sim, envolva o `fetch` ([`fetch` próprio](configuration.md#fetch-próprio)). Não faça log do header `Authorization`.

**Onde acho uma rota que não tem método?** As [receitas](recipes.md) mostram as que existem; a lista completa é o [snapshot OpenAPI](../../api/openapi.json).

**Está publicado no npm?** Está: `npm install @muxpay/sdk` ([instalação e requisitos](README.md#instalação-e-requisitos)). Só testnet.

**O SDK foi auditado, ou está pronto para a mainnet?** Não. É um MVP de hackathon para a testnet da Stellar, e não foi auditado.
