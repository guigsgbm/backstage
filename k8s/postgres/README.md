# PostgreSQL Secret

Create a local environment file and set a strong password:

```sh
kubectl apply -f k8s/namespace.yaml
cp k8s/postgres/.env.example k8s/postgres/.env
openssl rand -base64 32
```

Put the generated password in `k8s/postgres/.env`, then create or update the
Kubernetes Secret:

```sh
kubectl create secret generic postgres-secrets \
  --namespace backstage \
  --from-env-file=k8s/postgres/.env \
  --dry-run=client -o yaml | kubectl apply -f -
```

The `.env` file is ignored by Git. The `postgres` Deployment uses this Secret
by name, so create it before applying the Deployment.
