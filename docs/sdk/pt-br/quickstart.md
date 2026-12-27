# Quickstart do SDK

Status: **Implementado** na parte 1 (K-06). A parte 2 precisa de um vault na testnet da Stellar e segue o [runbook de deploy](../../operations/deployment.md).

De um checkout limpo até um cliente, seus saldos, seus pagamentos e um webhook verificado, com o `@muxpay/sdk`. A [documentação do SDK](README.md) tem a referência completa. A parte 1 não precisa de conta na blockchain e leva uns quinze minutos, a maior parte no `npm ci`. Todos os comandos rodam a partir da raiz do repositório.

Nada aqui usa uma chave real: os valores abaixo são os placeholders do `.env.example`, e a chave de API é criada na sua máquina no passo 3. Nunca faça commit de um arquivo `.env`.

## Parte 1: sua própria API, um cliente, um webhook

**Você precisa de:** Node 24 (`.nvmrc`), npm, Docker com Compose.

1. **Instale e compile.**

   ```bash
   npm ci
   npm run build:packages
   npm run build -w @muxpay/api
   ```

2. **Suba o banco de dados e rode as migrations.** Nada carrega o `.env` sozinho, a não ser o Docker Compose; então todo shell que rodar a API ou as ferramentas dela precisa carregá-lo antes.

   ```bash
   cp .env.example .env
   docker compose up -d --wait postgres redis
   set -a; . ./.env; set +a
   npm run db:migrate -w @muxpay/api
   ```

3. **Crie um tenant e a chave de API dele.** A chave é impressa uma vez só, na última linha; guarde-a numa variável do shell e nunca num arquivo que você vá commitar.

   ```bash
   export MUXPAY_API_KEY=$(node apps/api/dist/cli/seed-tenant.js --name quickstart --scopes read,write,admin --operator me | tail -n 1)
   ```

4. **Inicie a API** num segundo terminal (carregue o `.env` lá também: `set -a; . ./.env; set +a`).

   ```bash
   npm run start:api -w @muxpay/api
   ```

   `curl -s localhost:3000/health/live` responde `{"status":"ok"}` quando ela está de pé. O indexador ainda não é necessário: ele lê a rede, e a parte 1 não lê.

5. **Rode o exemplo.**

   ```bash
   node packages/sdk/examples/quickstart.mjs
   ```

   Ele cria o cliente `quickstart-alice` (numa segunda execução, ele o encontra de novo), imprime os saldos (nenhum ainda) e os pagamentos (nenhum ainda) e mostra um erro tipado. O [`quickstart.mjs`](../../../packages/sdk/examples/quickstart.mjs) é o programa inteiro; este é o núcleo dele:

   ```js
   import { MuxPay } from "@muxpay/sdk";

   const muxpay = new MuxPay({ baseUrl: "http://localhost:3000", apiKey: process.env.MUXPAY_API_KEY });

   const customer = await muxpay.customers.create({ externalId: "quickstart-alice", name: "Alice" });
   const { balances } = await muxpay.customers.balances(customer.id);
   for await (const payment of muxpay.payments.list({ customerId: customer.id })) {
     console.log(payment.id, payment.status, payment.amount, payment.txHash);
   }
   ```

6. **Receba um webhook.** Inicie o receptor num terceiro terminal, com o segredo que você vai registrar. O segredo é você quem escolhe, para este teste local; um endpoint de verdade recebe o dele da API no passo 7.

   ```bash
   MUXPAY_WEBHOOK_SECRET=whsec_quickstart_local_only node packages/sdk/examples/webhook-receiver.mjs
   ```

   Mande a ele, a partir do primeiro terminal, uma entrega de exemplo assinada, e depois outra cujo corpo foi alterado depois da assinatura:

   ```bash
   MUXPAY_WEBHOOK_SECRET=whsec_quickstart_local_only node packages/sdk/examples/webhook-test-delivery.mjs
   MUXPAY_WEBHOOK_SECRET=whsec_quickstart_local_only node packages/sdk/examples/webhook-test-delivery.mjs --tamper
   ```

   O receptor imprime `ACCEPTED evt_sample_… payment.confirmed …` para a primeira e `REJECTED no_matching_signature` para a segunda. O receptor é o [`webhook-receiver.mjs`](../../../packages/sdk/examples/webhook-receiver.mjs); o núcleo dele é uma chamada só:

   ```js
   import { verifyWebhook } from "@muxpay/sdk/webhooks";

   // `body` é o corpo da requisição exatamente como chegou (um Buffer ou uma string), nunca JSON.stringify(parsedBody).
   const event = verifyWebhook(body, request.headers["muxpay-signature"], process.env.MUXPAY_WEBHOOK_SECRET);
   if (event.type === "payment.confirmed") credit(event.data.customerId, event.data.amount);
   ```

   O `verifyWebhook` lança `MuxPaySignatureError` (com um `code`) quando a assinatura, o timestamp (300 segundos para qualquer lado) ou o header está errado, e `MuxPayWebhookEventError` quando o corpo está assinado mas não é um evento do catálogo. Responda `2xx` quando o evento estiver guardado com segurança; qualquer outra coisa é entregue de novo. Veja a [segurança de webhooks](../../security/webhook-security.md).

7. **Registre o endpoint** para que a API entregue eventos reais a ele. A resposta traz o segredo do endpoint **uma única vez**; a partir daí, use-o como `MUXPAY_WEBHOOK_SECRET`.

   ```js
   const endpoint = await muxpay.webhookEndpoints.create({ url: "https://your-host.example/muxpay", events: ["payment.confirmed"] });
   console.log(endpoint.secret); // whsec_..., mostrado só agora
   ```

   A API recusa uma URL que não seja `https` ou que aponte para um endereço privado ou local (proteção contra SSRF). Para um receptor na sua própria máquina, como o do passo 6, defina `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` no ambiente da API, só em desenvolvimento.

Quando terminar: pare a API e o receptor com Ctrl-C, e `docker compose down -v` apaga o banco.

## Parte 2: um pagamento vindo da Stellar (testnet)

Um cliente paga enviando o asset para um endereço `W…` que a API aloca em um vault. Isso exige um contrato de vault e um asset na testnet, que custam XLM de testnet do Friendbot e alguns minutos:

1. Siga os passos 4 a 6 do [runbook de deploy](../../operations/deployment.md#steps-f-06-c-05-c-06-dm-01-dm-02-and-dm-03-are-done) (contas de testnet, deploy do vault, API e indexador iniciados com o hash do Wasm do vault autorizado) e registre o asset e o vault (o `node scripts/demo/setup.ts` faz os dois e cria três clientes).
2. Rode o quickstart com um vault: `MUXPAY_VAULT_ID=<the vault id> node packages/sdk/examples/quickstart.mjs`. Ele aloca um destino e imprime o endereço `W…` do cliente.
3. Pague esse endereço. O `@muxpay/sdk/stellar` monta a transação (ele nunca assina e nunca vê uma chave secreta), e o `node scripts/demo/run.ts` envia três pagamentos a partir das contas de demonstração. O indexador registra o pagamento em poucos ledgers; o `node scripts/demo/feed.ts` mostra o pagamento chegando, e as linhas de saldos e pagamentos do quickstart se preenchem.

## O que o SDK tem, e o que não tem

Recursos: `customers`, `destinations`, `payments` (com paginação por async iterator e filtros), `vaults`, `assets` e `webhookEndpoints`; erros tipados; retries e chaves de idempotência; `buildSacTransfer` (`@muxpay/sdk/stellar`); `verifyWebhook` (`@muxpay/sdk/webhooks`). Ele ainda não tem método para estorno e atribuição de pagamentos, ajustes ou conciliações: essas rotas estão na [referência da API](../../api/README.md) e podem ser chamadas com `muxpay.http.request(...)`. Os detalhes por recurso estão no [README do SDK](../../../packages/sdk/README.md). O SDK é um pacote de workspace deste repositório e não está publicado no npm.

## O que foi verificado

O `packages/sdk/src/package.test.ts` roda todos os exemplos desta página contra o pacote já construído e uma API de mentira (os três programas, entregas aceitas e recusadas, uma chave ou segredo faltando), e o `npm run test:contract` roda o SDK contra a API de verdade. Os passos 1 a 6 da parte 1, e o registro de um endpoint `https` no passo 7, foram executados uma vez a partir de um clone limpo pela pessoa que os escreveu, em 25/12/2026 (dependências vindas do cache offline do npm, e outras portas de host para Postgres, Redis e a API, para não colidir com outros projetos naquela máquina); o registro de um endpoint `http` local e a parte 2 não foram executados a partir desta página. O critério de aceite do K-06 pede uma execução por alguém que não os escreveu, e isso ainda não aconteceu.
