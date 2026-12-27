# Helper de envio

Status: **Implementado** (K-07). O `buildSacTransfer`, do `@muxpay/sdk/stellar`, monta a transação Stellar que paga um endereço `W…`, para que um programa possa pagar o destino de um cliente. Ele nunca assina e nunca guarda uma chave: quem paga assina a transação com a própria chave e a envia.

Isto é para **pagadores programáticos**: um serviço, um bot, um script de tesouraria. Uma pessoa pagando a partir de uma carteira não precisa de SDK, e se uma determinada carteira consegue pagar um endereço `W…` é decisão da carteira: nenhuma carteira foi executada nas nossas medições (seção 12 da [validação técnica](../../research/technical-validation.md)). A nossa posição está em [posicionamento competitivo](../../product/competitive-positioning.md).

```ts
import { Asset, Networks } from "@stellar/stellar-sdk";
import { buildSacTransfer } from "@muxpay/sdk/stellar";

const { transaction, xdr } = buildSacTransfer({
  source: payerPublicKey, // G…, a conta que paga e assina
  sequence: account.sequenceNumber(), // vindo do nó
  destination: destination.wAddress, // o endereço W… vindo de muxpay.destinations.create
  asset: new Asset("MUXUSD", issuerPublicKey),
  amount: 25_0000000n, // 25 unidades de um asset com 7 casas decimais, em unidades-base
  networkPassphrase: Networks.TESTNET,
});
```

## Instalação

O ponto de entrada importa o `@stellar/stellar-sdk`, uma **peer dependency opcional** (17.3.0 ou mais novo). Instale você mesmo, onde for usar o helper; o resto do SDK não precisa dele. Nas medições do R-04, a 17.3.0 e as mais novas pagaram um endereço `W…`, e a 17.2.1 e a 16.4.1 falharam ([validação técnica](../../research/technical-validation.md), seção 12).

```bash
npm install @stellar/stellar-sdk
```

## `buildSacTransfer(input)`

Monta uma transação sem assinatura, com uma operação `transfer` de Stellar Asset Contract para um endereço de contrato muxed `W…`. Ele envolve o `TransactionBuilder.addSacTransferOperation`.

| Campo | Tipo | Obrigatório | Significado |
|---|---|---|---|
| `source` | `string` | sim | O endereço **público** `G…` de quem paga. Uma chave secreta (`S…`) é recusada, e uma conta muxed também |
| `sequence` | `string` | sim | O número de sequência atual da conta, como string decimal. Pegue do nó (`getAccount`) |
| `destination` | `string` | sim | O endereço `W…` (CAP-84, SEP-23). Um endereço `C…` ou `G…` comum é recusado |
| `asset` | `Asset` | sim | O asset a enviar, um `Asset` do `@stellar/stellar-sdk`. Qualquer asset emitido ou o nativo |
| `amount` | `bigint \| string` | sim | Um inteiro positivo em **unidades-base**, de 1 a 2^63 − 1. Um `number` é recusado: ele perde precisão |
| `networkPassphrase` | `string` | sim | `Networks.TESTNET`, por exemplo. Não há padrão, então uma transação nunca é montada para a rede errada por acidente |
| `fee` | `string` | não | A taxa máxima por operação, em stroops. Padrão `BASE_FEE` (100) |
| `timeoutSeconds` | `number` | não | Por quanto tempo a transação continua válida. Padrão 120 |
| `sorobanFees` | `SorobanFees` | não | Limites de recursos e taxa, para sobrescrever os padrões do `addSacTransferOperation` |

Ele devolve `{ transaction, xdr }`:

| Campo | Significado |
|---|---|
| `transaction` | Uma `Transaction` do `@stellar/stellar-sdk` **sem assinaturas**. Chame `transaction.sign(keypair)` |
| `xdr` | A mesma transação, em XDR base64, ainda sem assinatura. Entregue a um assinador que trabalhe com XDR, como uma carteira ou um dispositivo de hardware |

Tudo é validado antes de qualquer coisa ser montada; uma recusa lança um [`SacTransferError`](#erros).

### Valores

Um valor é dado em **unidades-base** do asset: um número inteiro, sem ponto decimal. Um asset Stellar clássico tem 7 casas decimais, então 25 unidades são `250000000`. O `decimals` do asset está no registro de [`Asset`](api-reference.md#assets) que a API devolve. Converta com inteiros, não com ponto flutuante:

```ts
function toBaseUnits(value: string, decimals: number): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (match === null || (match[2] ?? "").length > decimals) throw new RangeError(`Not an amount with at most ${decimals} decimals: ${value}`);
  return BigInt(match[1] + (match[2] ?? "").padEnd(decimals, "0"));
}

toBaseUnits("25", 7); // 250000000n
toBaseUnits("0.5", 7); // 5000000n
```

## Pagando um destino, do começo ao fim

O helper monta; você assina e envia. Este é o programa que enviou os pagamentos de testnet da demonstração, reduzido aos passos.

```ts
import { Asset, Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { buildSacTransfer } from "@muxpay/sdk/stellar";

const server = new rpc.Server("https://soroban-testnet.stellar.org");
const payer = Keypair.fromSecret(process.env.PAYER_SECRET!); // vinda do seu cofre de segredos, mantida só durante esta chamada

// 1. O número de sequência vem do nó.
const account = await server.getAccount(payer.publicKey());

// 2. Monte. Nada foi assinado ainda.
const { transaction } = buildSacTransfer({
  source: payer.publicKey(),
  sequence: account.sequenceNumber(),
  destination, // o endereço W… do destino do cliente
  asset: new Asset("MUXUSD", issuerPublicKey),
  amount: 25_0000000n,
  networkPassphrase: Networks.TESTNET,
});

// 3. Assine com a chave de quem paga.
transaction.sign(payer);

// 4. Envie e espere o ledger.
const sent = await server.sendTransaction(transaction);
if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") throw new Error(`The node did not accept the payment: ${sent.status}`);

for (let attempt = 0; attempt < 30; attempt++) {
  const result = await server.getTransaction(sent.hash);
  if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    console.log("paid in ledger", result.ledger, "tx", sent.hash);
    break;
  }
  if (result.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error(`The payment ${sent.hash} failed on the network.`);
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
```

Depois disso o MuxPay vê: o indexador lê a transferência do ledger e lança um pagamento `confirmed` para o cliente dono daquele mux id, em geral em poucos ledgers, e o seu [webhook](webhooks.md) dispara. Leia com `muxpay.payments.list({ customerId })`.

O que o código acima pressupõe:

- A conta de quem paga precisa existir, ter o asset (uma trustline e um saldo, para um asset emitido) e ter XLM para a taxa.
- Os limites de recursos padrão do `addSacTransferOperation` são os que as execuções de testnet da demonstração usaram. Se uma transferência falhar por recursos, passe `sorobanFees`.
- A transação é válida por `timeoutSeconds` (120 por padrão). Se ela expirar antes de entrar num ledger, monte outra com uma **sequência nova**: não reenvie a antiga.
- Um `sendTransaction` respondendo `PENDING` quer dizer "aceita para um ledger", não "paga". Espere o `getTransaction` dizer `SUCCESS`.

### A chave

O helper recebe uma chave pública e devolve algo sem assinatura de propósito: o MuxPay nunca precisa do segredo de um cliente nem de quem paga. Como *você* guarda a chave de quem paga é decisão do seu projeto. Mantenha-a num gerenciador de segredos ou num serviço de assinatura, carregue-a só durante um pagamento e nunca a coloque num log ou num erro. As [notas de gestão de chaves](../../security/key-management.md) cobrem o resto.

Para assinar em outro lugar, passe o `xdr` ao assinador e envie o resultado assinado. Reconstrua a transação a partir do XDR assinado com `TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET)`.

## Erros

Uma recusa lança `SacTransferError`, um `MuxPayError` com um `code` estável. As mensagens nunca repetem a entrada recusada, então uma chave secreta passada por engano não é ecoada.

```ts
import { buildSacTransfer, SacTransferError } from "@muxpay/sdk/stellar";

try {
  buildSacTransfer({ /* … */ });
} catch (error) {
  if (error instanceof SacTransferError && error.code === "invalid_destination") {
    // o endereço não era um endereço de contrato muxed W…
  }
  throw error;
}
```

| `code` | Causa |
|---|---|
| `invalid_input` | A entrada não é um objeto |
| `invalid_source_account` | O `source` não é uma chave pública `G…`. Isso inclui uma chave secreta, que é recusada em vez de usada |
| `invalid_sequence` | O `sequence` não é uma string decimal não negativa de até 2^63 − 1 |
| `invalid_destination` | O `destination` não é um endereço de contrato muxed `W…` válido |
| `invalid_asset` | O `asset` não é um `Asset` do `@stellar/stellar-sdk` |
| `invalid_amount` | O `amount` não é um inteiro positivo de 1 a 2^63 − 1, como `bigint` ou string de dígitos |
| `invalid_network_passphrase` | A passphrase está vazia ou não é uma string |
| `invalid_fee` | O `fee` não é uma string decimal de 1 a 2^32 − 1 |
| `invalid_timeout` | O `timeoutSeconds` não é um número inteiro positivo |
| `invalid_transaction` | O `sorobanFees` não é um objeto, ou o Stellar SDK não conseguiu montar a transação (o `error.cause` traz o erro dele) |

## Fora do escopo

O helper não lê o nó, não estima taxas, não assina, não envia, não espera a confirmação e não faz retry. Ele também não monta uma transferência para um endereço `C…` ou `G…` comum: use o `TransactionBuilder` diretamente para esses. Ele suporta um asset clássico ou nativo por meio do seu SAC; um token Soroban próprio que não seja um SAC não é coberto.
