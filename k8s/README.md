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
GitHub OAuth login in `k8s/backstage/.env`. `GITHUB_TOKEN` is only needed if
you enable the GitHub SCM integration.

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
these Secrets by name, so create them before applying the deployments.
