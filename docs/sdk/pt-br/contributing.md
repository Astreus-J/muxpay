# Contribuindo com o SDK

Status: **Implementado**. Para quem altera o `packages/sdk`: como compilar e testar, as regras que ele precisa manter e o que atualizar quando você adiciona algo. As regras do repositório inteiro (inglês, Conventional Commits, gitflow, segredos) estão em [convenções](../../development/conventions.md) e valem aqui também.

## Preparação

A partir da raiz do repositório, com o Node 24 (`.nvmrc`):

```bash
npm ci
npm run build:packages
```

O `build:packages` compila o `@muxpay/shared`, o `@muxpay/stellar` e o `@muxpay/sdk`, nessa ordem. O SDK importa tipos do `@muxpay/shared`, então uma mudança lá exige uma nova compilação antes de o SDK enxergá-la.

## Estrutura

| Caminho | O que é |
|---|---|
| `packages/sdk/src/client.ts` | `MuxPay`, a classe que liga os recursos a um único `HttpClient` |
| `packages/sdk/src/http.ts` | `HttpClient`: autenticação, timeouts, retries, idempotência, mapeamento de erros |
| `packages/sdk/src/errors.ts` | A hierarquia de erros e o `apiErrorFor` |
| `packages/sdk/src/resources/` | Um arquivo por recurso, mais o `pagination.ts` e o `options.ts` |
| `packages/sdk/src/webhooks/` | `verifyWebhook` e companhia: o ponto de entrada `@muxpay/sdk/webhooks` |
| `packages/sdk/src/stellar/` | `buildSacTransfer`: o ponto de entrada `@muxpay/sdk/stellar` |
| `packages/sdk/src/index.ts` | O ponto de entrada raiz: o que é exportado |
| `packages/sdk/examples/` | Programas que os testes executam contra o pacote compilado |
| `packages/shared/` | Os schemas Zod e os tipos da API, o assinador de webhook e os fixtures |

As duas compilações saem do `npm run build -w @muxpay/sdk`: ES modules em `dist/esm` e CommonJS em `dist/cjs` (um `package.json` com `"type": "commonjs"` é escrito lá, para o Node ler o sistema de módulos certo).

## Testes

| Comando | O que roda | Precisa de |
|---|---|---|
| `npm test` | Os testes unitários de todos os pacotes, com `fetch` mockado | Nada |
| `npx vitest run --project @muxpay/sdk` | Só os testes unitários do SDK | Nada |
| `npm run test:contract` | O SDK contra uma API e um banco **de verdade**, e a API contra o snapshot do OpenAPI | Docker (Postgres e Redis) |
| `npm run test:testnet` | O helper de envio paga um stroop a um endereço `W…` na testnet da Stellar | Uma conta de testnet financiada, sua (`MUXPAY_TESTNET_PAYER_SECRET`, nunca commitada) |

O `src/package.test.ts` roda os exemplos de `packages/sdk/examples` contra o pacote **compilado**, tanto em ESM quanto em CJS. Ele também confere as regras abaixo que dá para conferir a partir dos arquivos compilados: nenhuma dependência em runtime, uma raiz autocontida, e `node:crypto` só dentro do ponto de entrada de webhooks. Compile antes de rodá-lo.

Rode também, antes de fazer push:

```bash
npm run typecheck
npm run lint
npm run format:check
npm run check:docs
```

## Regras que o SDK mantém

- **Nenhuma dependência em runtime** (ADR-0009). Não adicione uma em `dependencies`, no `packages/sdk/package.json`. O `fetch` e o `crypto` da plataforma são a caixa de ferramentas inteira. O `@stellar/stellar-sdk` continua sendo uma dependência *peer opcional*, importada só dentro de `src/stellar/`.
- **A raiz precisa carregar no navegador.** Nada no grafo de imports da raiz pode importar módulos `node:*`. É por isso que o `verifyWebhook` é um ponto de entrada separado.
- **Os tipos vêm do `@muxpay/shared`, só como tipos**, apagados na compilação. Não importe os valores de runtime dele (schemas Zod) na raiz do SDK.
- **Uma chave ou um segredo nunca aparece numa mensagem de erro nem num log.** Os testes de webhook conferem que o corpo, o segredo e uma assinatura não aparecem no que é lançado; mantenha isso verdadeiro para qualquer erro que você adicionar.
- **Os retries são seguros ou não existem.** Uma chamada que altera algo só é repetida depois de uma falha de conexão quando leva uma chave de idempotência. Veja [configuração](configuration.md#retries).
- **Valores são strings ou `bigint`, nunca `number`.**
- **Use `switch` no `code`, não na mensagem**, para que uma mensagem possa ser melhorada sem quebrar ninguém.

## Adicionando um método a um recurso

1. Adicione o método à classe do recurso em `src/resources/<name>.ts`, com um comentário de documentação. Use `mutationOptions(options)` numa chamada que altera algo, e `idempotencyKey: false` numa rota que recusa o header.
2. Pegue os tipos de entrada e de retorno do `@muxpay/shared`. Se o schema da rota ainda não estiver lá, adicione-o lá primeiro (a API usa o mesmo schema, então os dois não conseguem divergir).
3. Exporte qualquer tipo novo a partir do `src/index.ts`.
4. Adicione um teste unitário em `src/resources/resources.test.ts`: o caminho, o método, a query, o corpo, o header de idempotência e um caso de erro.
5. Adicione a rota ao teste de contrato (`apps/api/src/testing/sdk-contract.integration.test.ts`) para que o SDK seja conferido contra a API de verdade.
6. Documente na [referência da API](api-reference.md): assinatura, rota, escopo, erros e um exemplo. Adicione uma linha ao `CHANGELOG.md`, em `[Unreleased]`.

## Adicionando um recurso

Crie o `src/resources/<name>.ts`, exporte a classe em `src/resources/index.ts`, construa-a no construtor do `MuxPay` com `this.http` e adicione uma propriedade `readonly` com um comentário de documentação. Depois, os passos 3 a 6 acima e uma linha na tabela do topo da [referência da API](api-reference.md).

## Adicionando um tipo de evento de webhook

O catálogo é definido no `@muxpay/shared` (`WEBHOOK_EVENT_TYPES`, os schemas Zod, um fixture em `packages/shared/fixtures/webhooks`). O SDK tem uma lista própria em `src/webhooks/verify.ts`, para poder recusar um tipo para o qual não foi construído; ela precisa conter os mesmos tipos. Atualize as duas, os tipos exportados em `src/webhooks/index.ts`, a documentação dos receptores ([webhooks](webhooks.md#eventos)) e a [tabela de eventos](../../api/README.md#webhook-events-mvp) da API. Um tipo novo é uma mudança que os receptores precisam aceitar de forma explícita: um SDK que não o conhece recusa o evento de propósito.

## Mudando o comportamento

O SDK acompanha a versão maior da API. Dentro da `v1`, as mudanças são aditivas: um método novo, um campo opcional, um `code` de erro novo. Não remova nem renomeie um nome exportado, não mude o tipo de um campo e não mude quando algo é repetido sem uma versão maior, e registre no changelog se tiver de fazer isso. Um `code` novo só é seguro se quem chama usa `switch` no `code` com um ramo padrão, o que a documentação pede que façam.

## Atualizando a documentação

A documentação do SDK existe em dois idiomas, com as mesmas páginas, títulos, tabelas e blocos de código na mesma ordem: o inglês em `docs/sdk/*.md` e o português em `docs/sdk/pt-br/*.md`. Mudou uma, mude a outra na mesma pull request. O português é escrito, não traduzido palavra por palavra: mantenha o código, os identificadores, as rotas, os codes de erro e os campos JSON como estão, e deixe em inglês os termos que quem desenvolve diz em inglês (webhook, vault, endpoint). Depois rode `npm run build:site`, que gera as páginas do site em `apps/landing/docs` e `apps/landing/pt-br/docs`, e faça commit delas junto; o `npm run check:site` roda no CI e falha se alguma estiver desatualizada ou se um link não levar a lugar nenhum.

## Pull requests

Branch `feature/<issue>-<slug>` a partir da `develop`; título `type(sdk): description`, em inglês, um escopo só, no máximo 100 caracteres (`feat(sdk): add a vaults balances method`); referencie a issue (`Closes #n`). O CI precisa estar verde: `audit`, `docker`, `docs-and-structure`, `lint`, `pr-title`, `sdk-contract`, `secrets`, `test` e `typecheck`. As PRs para a `develop` entram por squash; a `main` e as releases seguem o [ADR-0014](../../architecture/decisions/0014-git-workflow.md).
