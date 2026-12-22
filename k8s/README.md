# Kubernetes Secrets

Secret values are kept in local `.env` files, not in Kubernetes YAML committed
to the repository. Create the namespace and local files:

```sh
kubectl apply -f k8s/backstage/namespace.yaml
test -f k8s/postgres/.env || cp k8s/postgres/.env.example k8s/postgres/.env
test -f k8s/backstage/.env || cp k8s/backstage/.env.example k8s/backstage/.env
openssl rand -base64 32
```

Put the generated password in `k8s/postgres/.env`. If that file already exists,
preserve its password and ensure it also has `POSTGRES_HOST=postgres` and
`POSTGRES_PORT=5432`. Set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` for
GitHub OAuth login in `k8s/backstage/.env`.

Create or update both Kubernetes Secrets before deploying the workloads:

```sh
kubectl create secret generic postgres-secrets \
  --namespace backstage \
  --from-env-file=k8s/postgres/.env \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic backstage-secrets \
  --namespace backstage \
  --from-env-file=k8s/backstage/.env \
  --dry-run=client -o yaml | kubectl apply -f -
```

The `.env` files are ignored by Git. `POSTGRES_HOST=postgres` resolves to the
PostgreSQL Service inside the `backstage` namespace. The workloads reference
these Secrets by name, so create them before Argo CD syncs the `backstage`
Application. The Deployments, Services, volume and RBAC are versioned in
`k8s-platform/clusters/minikube/backstage` and `.../apps`, not in this repository.

## Business application lab

The .NET template requires Backstage to run in the cluster and creates private
repositories in `labs-guigsgbm`. Use a lab-only GitHub classic PAT with `repo`
and `workflow` permissions, organization access, and permission to create
repositories and pull requests. The same PAT is installed as an Actions secret
in every generated repository. Anyone able to change a workflow there can use
all of that PAT's permissions. Do not use this design for production; use a
scoped GitHub App or service identity instead. The Backstage allow-all policy
and guest login also make this setup suitable only for a trusted lab.

Store the PAT in a private local file with no trailing newline, then create
the Secret referenced by the Backstage Deployment:

```sh
kubectl -n backstage create secret generic backstage-github-token \
  --from-file=GITHUB_TOKEN=PAT_FILE
```

## Acesso MCP pela IDE

O acesso MCP usa um token estático somente para este laboratório. Gere e crie o
Secret no cluster sem colocar o valor no Git:

```sh
openssl rand -hex 32
read -rsp 'Cole o token gerado: ' MCP_TOKEN && echo
kubectl -n backstage create secret generic backstage-mcp-token \
  --from-literal=MCP_TOKEN="$MCP_TOKEN"
unset MCP_TOKEN
```

Guarde o valor gerado no gerenciador de senhas antes de descartar a saída do
terminal. Mantenha o Secret ao aplicar a Deployment. Para usar o servidor definido em
`.vscode/mcp.json`, encaminhe a porta do Service e informe o mesmo token quando
o VS Code solicitar:

```sh
kubectl -n backstage port-forward svc/backstage 7007:7007
```

O token cria um principal de serviço, portanto as tasks não ficam associadas a
um usuário Backstage. A allowlist do MCP limita as tools ao catálogo, à execução
de templates e à leitura de tasks e status. Ela não substitui a autorização das
APIs REST: qualquer pessoa com o token pode acessar diretamente os plugins
permitidos em `backend.auth.externalAccess`. Use o token apenas por
port-forward, não exponha o endpoint publicamente e troque o Secret se ele
vazar.

O servidor expõe somente a lista necessária de ações. O fluxo esperado é pedir
ao agente para consultar o template `dotnet-weather-api`, executá-lo e
acompanhar a task até `completed` ou `failed`.

The namespace and restricted Backstage roles are versioned in
`k8s-platform/clusters/minikube/apps` for the root Argo Application to sync.
The updated Backstage Deployment and a rebuilt image with the new module must
be deployed before the template can be used.

Argo CD needs separate credentials for repository discovery and cloning. Save
the PAT in a private local file, with no trailing newline, and substitute its
path for `PAT_FILE` below. Never commit that file.

```sh
kubectl -n argocd create secret generic business-apps-github \
  --from-file=token=PAT_FILE
kubectl -n argocd create secret generic business-apps-repo-creds \
  --from-literal=url=https://github.com/labs-guigsgbm \
  --from-literal=username=git \
  --from-file=password=PAT_FILE
kubectl -n argocd label secret business-apps-repo-creds \
  argocd.argoproj.io/secret-type=repo-creds
```

For private GHCR images, use a classic PAT with `read:packages` and access to
the organization's packages. Create an isolated Docker configuration and
provide its path as `DOCKER_CONFIG_DIR` and the token file as `GHCR_PAT_FILE`:

```sh
mkdir -m 700 DOCKER_CONFIG_DIR
docker --config DOCKER_CONFIG_DIR login ghcr.io -u GITHUB_USERNAME \
  --password-stdin < GHCR_PAT_FILE
kubectl -n business-apps create secret generic ghcr-pull \
  --type=kubernetes.io/dockerconfigjson \
  --from-file=.dockerconfigjson=DOCKER_CONFIG_DIR/config.json
```

Remove the temporary Docker configuration securely afterwards. Rotate the
Backstage, Argo and registry secrets when their respective tokens change.
Check that organization policies allow Actions, private packages and Actions
to create pull requests. The initial automatic commit requires `main` to allow
the lab identity to push; branch protection can block it.

The shared AppProject and ApplicationSet also live in `k8s-platform` under
`clusters/minikube/apps`. Commit and sync those resources after creating their
credentials. Their absence prevents discovery. Each generated repository follows
gitflow and has a single deployed environment, `prd`; `dev` exists as a branch
but has no Argo CD environment yet. The first deployment is automatic: the
Backstage template runs the `CI` workflow on `main` once, which publishes the
image and writes `deploy/prd/`. Afterwards `release/*` and `hotfix/*` publish
an immutable image. When one is merged into `main`, the `Promover para prd`
workflow checks that the code on `main` (ignoring `deploy/`) equals the release
commit, finds the image by that commit and opens a deployment PR that changes
only `deploy/prd/`. Merging that PR is manual and Argo CD syncs `main`.

If scaffolding fails after creating the repository, inspect its Actions run,
the Argo Application and the Backstage task log before retrying. Do not create
another repository with the same name or reset `deploy/bootstrap-state.json`:
the `pending` to `complete` transition protects the one-time automatic deploy.
Use `workflow_dispatch` on `main` for the initial run, or on `Promover para prd`
with the release commit, for recovery after correcting the cause.

## Publicar e atualizar o Backstage

O Backstage é uma Application do Argo CD (`backstage`), que lê
`k8s-platform/clusters/minikube/backstage`. A imagem é construída no GitHub Actions
(`Publicar imagem do Backstage`) e publicada em `ghcr.io/guigsgbm/backstage`, com a
tag igual ao commit. O pacote deve ser **público** para o cluster baixar a imagem sem
credencial; o repositório é público e a imagem só contém código versionado.

Depois de cada publicação, o job `bump` abre um PR no `k8s-platform` alterando
`newTag` em `kustomization.yaml`. O merge manual do PR é o deploy: o Argo CD
sincroniza e o Deployment é atualizado. Alterações feitas direto no cluster são
revertidas pelo `selfHeal`.

Configuração única: crie o Secret `K8S_PLATFORM_TOKEN` no repositório
`guigsgbm/backstage` com um PAT que possa abrir PRs no `k8s-platform`:

```sh
gh secret set K8S_PLATFORM_TOKEN -R guigsgbm/backstage < PAT_FILE
```

Sem esse Secret, o job apenas avisa e a tag precisa ser alterada manualmente.
