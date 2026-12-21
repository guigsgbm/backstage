import sodium from 'libsodium-wrappers';
import { encryptGitHubSecret, github } from './scaffolder';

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
