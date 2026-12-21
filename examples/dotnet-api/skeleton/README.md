# ${{ values.name }}

API Weather criada pelo Backstage. O código segue gitflow; a `main` representa
o que está em produção (`prd`). O ambiente `dev` está previsto, mas ainda não é
usado.

## Fluxo

```
feature/* → dev → release/* → PR para main → PR de deploy → Argo CD
                  hotfix/* ↗ (nasce da main)
```

1. `dev` roda apenas os testes.
2. `release/*` e `hotfix/*` rodam os testes e publicam a imagem no GHCR privado,
   uma única vez, identificada pelo commit.
3. Quando a release é mesclada na `main`, o workflow **Promover para prd**
   verifica o gate: o código da `main` (ignorando `deploy/`) deve ser idêntico ao
   da release. Se for, abre um PR para a `main` que altera só `deploy/prd/` com o
   digest da imagem. O merge desse PR é manual e o Argo CD sincroniza a `main`.
4. Hotfix: crie `hotfix/*` a partir da `main`, corrija, passe pelo mesmo fluxo e
   faça o back-merge para `dev`.
5. Rollback: reverta o commit de deploy na `main`.

A entrega inicial é automática: o Backstage executa o workflow **CI** na `main`
uma vez, e a CI grava `deploy/prd/` diretamente. Depois disso, o estado em
`deploy/bootstrap-state.json` impede qualquer outro deploy direto na `main`.

Cada Deployment registra o commit de origem e a execução da CI em annotations
(`gitops.labs/source-commit`, `gitops.labs/workflow-run`).

## Executar localmente

```sh
dotnet run --project src/WeatherApi
dotnet test tests/WeatherApi.Tests
```

A documentação interativa fica em `/swagger`; o endpoint de saúde é `/health`.
