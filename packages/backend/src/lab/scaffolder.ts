import {
  createBackendModule,
  coreServices,
} from '@backstage/backend-plugin-api';
import {
  createTemplateAction,
  scaffolderActionsExtensionPoint,
} from '@backstage/plugin-scaffolder-node';
import sodium from 'libsodium-wrappers';
import { readFile } from 'node:fs/promises';
import https from 'node:https';

const organization = 'labs-guigsgbm';
const namespace = 'business-apps';
const serviceAccountPath = '/var/run/secrets/kubernetes.io/serviceaccount';
const repositoryPattern = /^[a-z]([-a-z0-9]{0,36}[a-z0-9])?$/;
const commitPattern = /^[a-f0-9]{40}$/;

function validateInput(repository: string, commit: string) {
  if (!repositoryPattern.test(repository) || !commitPattern.test(commit)) {
    throw new Error('Invalid repository or commit');
  }
}

export async function encryptGitHubSecret(
  token: string,
  publicKey: string,
): Promise<string> {
  await sodium.ready;
  const encrypted = sodium.crypto_box_seal(
    sodium.from_string(token),
    sodium.from_base64(publicKey, sodium.base64_variants.ORIGINAL),
  );
  return sodium.to_base64(encrypted, sodium.base64_variants.ORIGINAL);
}

export async function github<T>(
  token: string,
  path: string,
  options: { method?: string; body?: object; allow404?: boolean } = {},
): Promise<T | undefined> {
  const response = await fetch(`https://api.github.com${path}`, {
    method: options.method ?? 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404 && options.allow404) return undefined;
  if (!response.ok) {
    throw new Error(
      `GitHub request ${path} failed with HTTP ${response.status}`,
    );
  }
  const body = await response.text();
  return body ? (JSON.parse(body) as T) : undefined;
}

async function kubernetes(
  path: string,
): Promise<{ status: number; body: string }> {
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = process.env.KUBERNETES_SERVICE_PORT_HTTPS ?? '443';
  if (!host)
    throw new Error(
      'Backstage must run inside Kubernetes to wait for deployment',
    );
  const [token, ca] = await Promise.all([
    readFile(`${serviceAccountPath}/token`, 'utf8'),
    readFile(`${serviceAccountPath}/ca.crt`),
  ]);
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        host,
        port,
        path,
        ca,
        headers: { Authorization: `Bearer ${token}` },
        timeout: 15_000,
      },
      response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          body += chunk;
          if (body.length > 1_000_000)
            request.destroy(new Error('Kubernetes response too large'));
        });
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, body }),
        );
        response.on('error', reject);
      },
    );
    request.on('timeout', () =>
      request.destroy(new Error('Kubernetes request timed out')),
    );
    request.on('error', reject);
    request.end();
  });
}

type Application = {
  status?: {
    sync?: { status?: string; revision?: string };
    health?: { status?: string };
  };
};
type Deployment = {
  metadata?: { generation?: number };
  spec?: { replicas?: number };
  status?: { observedGeneration?: number; availableReplicas?: number };
};

function jsonResponse<T>(
  response: { status: number; body: string },
  label: string,
): T | undefined {
  if (response.status === 404) return undefined;
  if (response.status !== 200)
    throw new Error(`${label}: Kubernetes returned HTTP ${response.status}`);
  return JSON.parse(response.body) as T;
}

export const labScaffolderModule = createBackendModule({
  pluginId: 'scaffolder',
  moduleId: 'lab',
  register({ registerInit }) {
    registerInit({
      deps: {
        scaffolder: scaffolderActionsExtensionPoint,
        config: coreServices.rootConfig,
      },
      async init({ scaffolder, config }) {
        const getToken = () => {
          const githubConfig = config
            .getConfigArray('integrations.github')
            .find(item => item.getString('host') === 'github.com');
          const token = githubConfig?.getOptionalString('token');
          if (!token)
            throw new Error('GitHub integration token is not configured');
          return token;
        };
        scaffolder.addActions(
          createTemplateAction({
            id: 'lab:github:bootstrap',
            schema: {
              input: {
                repository: z => z.string(),
                commit: z => z.string(),
              },
            },
            async handler(ctx) {
              const { repository, commit } = ctx.input;
              validateInput(repository, commit);
              const token = getToken();
              const base = `/repos/${organization}/${repository}`;
              const key = await github<{ key: string; key_id: string }>(
                token,
                `${base}/actions/secrets/public-key`,
              );
              if (!key?.key || !key.key_id)
                throw new Error('Missing GitHub Actions public key');
              const encrypted = await encryptGitHubSecret(token, key.key);
              await github(token, `${base}/actions/secrets/LAB_GITHUB_TOKEN`, {
                method: 'PUT',
                body: {
                  encrypted_value: encrypted,
                  key_id: key.key_id,
                },
              });
              const branch = await github<{ object: { sha: string } }>(
                token,
                `${base}/git/ref/heads/dev`,
                { allow404: true },
              );
              if (branch && branch.object.sha !== commit) {
                throw new Error(
                  'Existing dev branch does not match the initial commit',
                );
              }
              if (!branch) {
                await github(token, `${base}/git/refs`, {
                  method: 'POST',
                  body: { ref: 'refs/heads/dev', sha: commit },
                });
              }
              ctx.logger.info(
                'Repository CI credentials and dev branch are ready',
              );
            },
          }),
          createTemplateAction({
            id: 'lab:deployment:wait',
            schema: {
              input: {
                repository: z => z.string(),
                commit: z => z.string(),
                workflowRunId: z => z.number().int().positive(),
              },
              output: {
                workflowUrl: z => z.string(),
                argoUrl: z => z.string(),
                accessCommand: z => z.string(),
              },
            },
            async handler(ctx) {
              const { repository, commit, workflowRunId } = ctx.input;
              validateInput(repository, commit);
              const token = getToken();
              const base = `/repos/${organization}/${repository}`;
              const deadline = Date.now() + 20 * 60_000;
              let phase = '';
              let deployedRevision: string | undefined;
              let workflowUrl: string | undefined;
              while (Date.now() < deadline) {
                const run = await github<{
                  status: string;
                  conclusion: string | null;
                  head_sha: string;
                  html_url: string;
                }>(token, `${base}/actions/runs/${workflowRunId}`);
                if (!run || run.head_sha !== commit) {
                  throw new Error(
                    'Pipeline does not match the generated commit',
                  );
                }
                workflowUrl = run.html_url;
                if (
                  run.status === 'completed' &&
                  run.conclusion !== 'success'
                ) {
                  throw new Error(
                    `Initial pipeline failed: ${run.conclusion}; ${workflowUrl}`,
                  );
                }
                if (run.status === 'completed') {
                  if (!deployedRevision) {
                    const head = await github<{
                      sha: string;
                      commit: { message: string };
                    }>(token, `${base}/commits/main`);
                    if (
                      !head ||
                      head.commit.message !==
                        `Deploy ${repository} from ${commit}`
                    ) {
                      throw new Error(
                        'Main does not contain the expected initial deployment commit',
                      );
                    }
                    deployedRevision = head.sha;
                  }
                  const appResponse = await kubernetes(
                    `/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/business-${repository}`,
                  );
                  const app = jsonResponse<Application>(
                    appResponse,
                    'Argo CD Application',
                  );
                  const deploymentResponse = await kubernetes(
                    `/apis/apps/v1/namespaces/${namespace}/deployments/${repository}`,
                  );
                  const deployment = jsonResponse<Deployment>(
                    deploymentResponse,
                    'Deployment',
                  );
                  const ready =
                    app?.status?.sync?.status === 'Synced' &&
                    app.status.sync.revision === deployedRevision &&
                    app.status.health?.status === 'Healthy' &&
                    deployment?.metadata?.generation !== undefined &&
                    deployment.status?.observedGeneration ===
                      deployment.metadata.generation &&
                    (deployment.status.availableReplicas ?? 0) >=
                      (deployment.spec?.replicas ?? 1);
                  if (ready) {
                    const health = await kubernetes(
                      `/api/v1/namespaces/${namespace}/services/http:${repository}:80/proxy/weatherforecast`,
                    );
                    if (health.status === 200) {
                      ctx.output('workflowUrl', workflowUrl);
                      ctx.output(
                        'argoUrl',
                        `https://localhost:8080/applications/argocd/business-${repository}`,
                      );
                      ctx.output(
                        'accessCommand',
                        `kubectl -n ${namespace} port-forward svc/${repository} 8081:80`,
                      );
                      return;
                    }
                    if (health.status === 401 || health.status === 403) {
                      throw new Error(
                        `Service health check denied: HTTP ${health.status}`,
                      );
                    }
                  }
                }
                const nextPhase =
                  run.status === 'completed'
                    ? 'Waiting for Argo CD and deployment'
                    : 'Waiting for CI';
                if (nextPhase !== phase) {
                  phase = nextPhase;
                  ctx.logger.info(`${phase}: ${workflowUrl}`);
                }
                await new Promise(resolve => setTimeout(resolve, 5_000));
              }
              throw new Error(
                `Timed out waiting for initial deployment; pipeline: ${
                  workflowUrl ?? workflowRunId
                }`,
              );
            },
          }),
        );
      },
    });
  },
});
