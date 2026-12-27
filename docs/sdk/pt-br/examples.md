# Exemplos

Status: **Implementado**. Quatro programas pequenos que fazem, cada um, um trabalho inteiro, em TypeScript e sem framework além do Node, para você ler de cima a baixo e copiar o que mais se parece com o seu. As [receitas](recipes.md) têm as respostas de uma função só; o [quickstart](quickstart.md) tem os programas que vêm em `packages/sdk/examples` e que os testes executam.

Os quatro leem a configuração do ambiente (`MUXPAY_API_URL`, `MUXPAY_API_KEY` e assim por diante) e nunca imprimem uma chave nem um segredo. São exemplos: guardam o estado na memória e não têm autenticação própria; um serviço que você vá colocar no ar precisa das duas coisas.

## 1. Um checkout: um destino por pedido, um webhook que o marca como pago

O formato da maioria das integrações. O `POST /orders` cria um cliente e um endereço para um pedido e mostra o endereço a pagar; o webhook marca o pedido como pago quando um pagamento confirmado chega a esse endereço.

```ts
import { createServer } from "node:http";
import { MuxPay } from "@muxpay/sdk";
import { MuxPaySignatureError, MuxPayWebhookEventError, verifyWebhook } from "@muxpay/sdk/webhooks";

const muxpay = new MuxPay({ baseUrl: process.env.MUXPAY_API_URL!, apiKey: process.env.MUXPAY_API_KEY! });
const vaultId = process.env.MUXPAY_VAULT_ID!;
const webhookSecret = process.env.MUXPAY_WEBHOOK_SECRET!;

type Order = { id: string; customerId: string; destinationId: string; address: string; paidAmount: string | null };
const orders = new Map<string, Order>(); // id do pedido -> pedido. Um serviço de verdade guarda isso no banco de dados
const orderByDestination = new Map<string, string>();
const seenEvents = new Set<string>(); // um serviço de verdade guarda isso numa tabela com restrição de unicidade

async function readBody(request: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

createServer(async (request, response) => {
  try {
    if (request.method === "POST" && request.url === "/orders") {
      const id = crypto.randomUUID();
      // Um cliente e um endereço por pedido; as chaves fazem uma requisição repetida devolver os mesmos.
      const customer = await muxpay.customers.create({ externalId: `order-${id}` }, { idempotencyKey: `customer-${id}` });
      const destination = await muxpay.destinations.create({ customerId: customer.id, vaultId, label: `order ${id}` }, { idempotencyKey: `destination-${id}` });
      orders.set(id, { id, customerId: customer.id, destinationId: destination.id, address: destination.wAddress, paidAmount: null });
      orderByDestination.set(destination.id, id);
      response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ orderId: id, payTo: destination.wAddress }));
      return;
    }

    if (request.method === "POST" && request.url === "/hooks/muxpay") {
      const body = await readBody(request); // os bytes brutos
      let event;
      try {
        const signature = request.headers["muxpay-signature"];
        event = verifyWebhook(body, typeof signature === "string" ? signature : undefined, webhookSecret);
      } catch (error) {
        if (error instanceof MuxPaySignatureError || error instanceof MuxPayWebhookEventError) return void response.writeHead(400).end();
        throw error;
      }
      if (seenEvents.has(event.id)) return void response.writeHead(200).end(); // já tratado
      seenEvents.add(event.id);

      if (event.type === "payment.confirmed" && event.data.destinationId !== null) {
        const orderId = orderByDestination.get(event.data.destinationId);
        const order = orderId === undefined ? undefined : orders.get(orderId);
        if (order !== undefined) order.paidAmount = event.data.amount; // unidades-base; compare com o preço como BigInt
      }
      response.writeHead(200).end();
      return;
    }

    response.writeHead(404).end();
  } catch (error) {
    console.error("request failed", error instanceof Error ? error.name : error);
    response.writeHead(500).end();
  }
}).listen(Number(process.env.PORT ?? 8080), "127.0.0.1");
```

O que observar: o id do pedido é a chave de idempotência, então uma requisição repetida nunca cria um segundo endereço; o handler do webhook verifica antes de fazer qualquer coisa, deduplica pelo `id` do evento e só responde `2xx` depois de registrar o evento; e o pedido é encontrado pelo `destinationId`, que é exato, e não por adivinhação a partir do valor ou de quem enviou. Para ter certeza de um pagamento antes de enviar a mercadoria, confirme com `muxpay.payments.get(event.data.id)`.

## 2. Um pagador: pagar um destino a partir de um script

O que um job de tesouraria ou um harness de testes faz: paga o endereço de um cliente a partir de uma conta que ele controla. Usa o [helper de envio](stellar.md) e assina com a própria chave.

```ts
import { Asset, Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { MuxPay } from "@muxpay/sdk";
import { buildSacTransfer } from "@muxpay/sdk/stellar";

const muxpay = new MuxPay({ baseUrl: process.env.MUXPAY_API_URL!, apiKey: process.env.MUXPAY_API_KEY! });
const server = new rpc.Server(process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org");

async function pay(destinationId: string, amount: bigint): Promise<string> {
  const destination = await muxpay.destinations.get(destinationId);
  const payer = Keypair.fromSecret(process.env.PAYER_SECRET!); // vinda do seu cofre de segredos; nunca faça log dela

  const account = await server.getAccount(payer.publicKey());
  const { transaction } = buildSacTransfer({
    source: payer.publicKey(),
    sequence: account.sequenceNumber(),
    destination: destination.wAddress,
    asset: new Asset(process.env.ASSET_CODE!, process.env.ASSET_ISSUER!),
    amount,
    networkPassphrase: Networks.TESTNET,
  });
  transaction.sign(payer);

  const sent = await server.sendTransaction(transaction);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") throw new Error(`The node did not accept the payment: ${sent.status}`);
  for (let attempt = 0; attempt < 30; attempt++) {
    const result = await server.getTransaction(sent.hash);
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return sent.hash;
    if (result.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error(`The payment ${sent.hash} failed on the network.`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`The payment ${sent.hash} was not in a ledger after 30 s.`);
}

const hash = await pay(process.argv[2]!, BigInt(process.argv[3]!));
console.log("paid, tx", hash);
```

Rode com `node pay.ts <id do destino> <valor em unidades-base>`. O destino vem do MuxPay, então o programa nunca digita um endereço à mão. O valor é um `BigInt` em unidades-base.

## 3. Uma checagem noturna: conciliar todos os vaults e dizer o que está errado

Rode a partir de um agendador. Para cada vault e cada asset que o vault guarda, ele pergunta se o livro-razão bate com a rede, e sai com código diferente de zero numa divergência, para o agendador poder alertar.

```ts
import { MuxPay } from "@muxpay/sdk";

const muxpay = new MuxPay({ baseUrl: process.env.MUXPAY_API_URL!, apiKey: process.env.MUXPAY_API_KEY! });

interface Reconciliation {
  status: "matched" | "mismatch" | "in_flight";
  difference: string;
  lagLedgers: number;
  causes: string[];
}

let failures = 0;
for await (const vault of muxpay.vaults.list({ limit: 100 })) {
  if (vault.status !== "verified") continue;
  for (const { assetId, enabled } of vault.assets) {
    if (!enabled) continue;
    let run = await muxpay.http.request<Reconciliation>({ method: "POST", path: "/reconciliations", body: { vaultId: vault.id, assetId } });
    if (run.status === "in_flight") {
      await new Promise((resolve) => setTimeout(resolve, 15_000)); // o indexador está uns ledgers atrás: dê tempo a ele
      run = await muxpay.http.request<Reconciliation>({ method: "POST", path: "/reconciliations", body: { vaultId: vault.id, assetId } });
    }
    console.log(vault.id, assetId, run.status, `difference ${run.difference}`, `lag ${run.lagLedgers}`, run.causes.join(",") || "no cause found");
    if (run.status !== "matched") failures += 1;
  }
}
process.exitCode = failures === 0 ? 0 : 1;
```

Cada execução consulta o nó da Stellar e conta para o limite de requisições rígido (10 por minuto por chave, por padrão), então um deploy com muitos pares de vault e asset precisa espaçar as execuções. O webhook `reconciliation.mismatch` é a outra forma de saber de uma diferença, sem polling.

## 4. Um extrato mensal: exportar os pagamentos de um cliente para CSV

Lê os pagamentos página por página, então a memória fica em uma página, não importa quantos sejam.

```ts
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { MuxPay } from "@muxpay/sdk";

const muxpay = new MuxPay({ baseUrl: process.env.MUXPAY_API_URL!, apiKey: process.env.MUXPAY_API_KEY! });

const [customerId, year, month] = [process.argv[2]!, Number(process.argv[3]), Number(process.argv[4])];
const from = new Date(Date.UTC(year, month - 1, 1)).toISOString();
const to = new Date(Date.UTC(year, month, 1)).toISOString(); // exclusivo: o primeiro instante do mês seguinte

// As casas decimais de cada asset, para imprimir os valores do jeito que uma pessoa lê.
const decimals = new Map<string, number>();
for await (const asset of muxpay.assets.list({ limit: 100 })) decimals.set(asset.id, asset.decimals);

function format(amount: string, places: number): string {
  const digits = amount.padStart(places + 1, "0");
  const fraction = digits.slice(digits.length - places).replace(/0+$/, "");
  return digits.slice(0, digits.length - places) + (fraction === "" ? "" : `.${fraction}`);
}

const out = createWriteStream(`statement-${customerId}-${year}-${String(month).padStart(2, "0")}.csv`);
out.write("occurred_at,status,asset_id,amount,from,tx_hash,ledger\n");
let rows = 0;
for await (const payment of muxpay.payments.list({ customerId, from, to, limit: 100 })) {
  const amount = format(payment.amount, decimals.get(payment.assetId) ?? 0);
  if (!out.write([payment.occurredAt, payment.status, payment.assetId, amount, payment.from ?? "", payment.txHash, payment.ledger].join(",") + "\n")) await once(out, "drain");
  rows += 1;
}
out.end();
await once(out, "close");
console.log(`${rows} payment(s) written`);
```

Toda linha traz o hash da transação e o ledger, então quem lê o extrato pode conferir cada linha num explorador de blocos sem precisar perguntar a você.
