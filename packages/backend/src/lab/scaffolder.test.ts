import sodium from 'libsodium-wrappers';
import {
  encryptGitHubSecret,
  github,
  readBusinessAppStatus,
} from './scaffolder';

it('encrypts the GitHub secret for the supplied public key', async () => {
  await sodium.ready;
  const keyPair = sodium.crypto_box_keypair();
  const publicKey = sodium.to_base64(
    keyPair.publicKey,
    sodium.base64_variants.ORIGINAL,
  );
  const encrypted = await encryptGitHubSecret('example-token', publicKey);
  const plaintext = sodium.crypto_box_seal_open(
    sodium.from_base64(encrypted, sodium.base64_variants.ORIGINAL),
    keyPair.publicKey,
    keyPair.privateKey,
  );
  expect(sodium.to_string(plaintext)).toBe('example-token');
});

describe('GitHub API response handling', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('accepts an empty 201 response when creating an Actions secret', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(null, { status: 201 }));

    await expect(
      github('test-token', '/test', { method: 'PUT', body: {} }),
    ).resolves.toBeUndefined();
  });

  it('returns JSON and rejects failed requests', async () => {
    const fetchMock = jest.spyOn(global, 'fetch');
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ sha: 'abc' }), { status: 200 }),
    );
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }));

    await expect(github('test-token', '/test')).resolves.toEqual({
      sha: 'abc',
    });
    await expect(github('test-token', '/test')).rejects.toThrow('HTTP 403');
  });
});

describe('business application status', () => {
  it('rejects invalid repository names before making requests', async () => {
    const request = jest.fn();

    await expect(
      readBusinessAppStatus('../secret', request),
    ).rejects.toThrow('Invalid repository');
    expect(request).not.toHaveBeenCalled();
  });

  it('returns a non-existent status after a 404', async () => {
    const request = jest.fn().mockResolvedValue({ status: 404, body: '' });

    await expect(readBusinessAppStatus('weather-api', request)).resolves.toEqual(
      {
        exists: false,
        syncStatus: null,
        revision: null,
        healthStatus: null,
        desiredReplicas: 1,
        availableReplicas: 0,
        generationReady: false,
        ready: false,
      },
    );
  });

  it('summarizes ready Argo CD and Deployment resources', async () => {
    const request = jest
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({
          status: {
            sync: { status: 'Synced', revision: 'abc123' },
            health: { status: 'Healthy' },
          },
        }),
      })
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({
          metadata: { generation: 3 },
          spec: { replicas: 2 },
          status: { observedGeneration: 3, availableReplicas: 2 },
        }),
      });

    await expect(readBusinessAppStatus('weather-api', request)).resolves.toEqual(
      {
        exists: true,
        syncStatus: 'Synced',
        revision: 'abc123',
        healthStatus: 'Healthy',
        desiredReplicas: 2,
        availableReplicas: 2,
        generationReady: true,
        ready: true,
      },
    );
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining(
        '/applications/business-weather-api',
      ),
    );
    expect(request).toHaveBeenCalledWith(
      '/apis/apps/v1/namespaces/business-apps/deployments/weather-api',
    );
  });
});
