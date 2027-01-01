import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { s3Delete, s3Get, s3GetToFile, s3List, s3Put, s3PutFile, s3Request, s3Test } from '../../src/lib/s3.js';

const CFG = {
  endpoint: 'https://s3.example.com',
  region: 'eu-central-1',
  bucket: 'backups',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'secret',
};

const fetchMock = vi.hoisted(() => vi.fn());

describe('s3Request signing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it.each([{ ifMatch: '"previous-etag"' } as const, { ifNoneMatch: '*' } as const])('signs index write preconditions %j', async (condition) => {
    fetchMock.mockResolvedValue(new Response('', { headers: { etag: '"next"' } })); vi.stubGlobal('fetch', fetchMock);
    await s3Request(CFG, 'PUT', 'head', 'data', undefined, undefined, undefined, condition);
    const headers = fetchMock.mock.calls[0]![1].headers as Record<string, string>;
    const name = 'ifMatch' in condition ? 'if-match' : 'if-none-match';
    expect(headers[name]).toBe('ifMatch' in condition ? condition.ifMatch : condition.ifNoneMatch);
    expect(headers.authorization).toContain(`SignedHeaders=content-type;host;${name};x-amz-content-sha256;x-amz-date`);
  });

  it('refuses write preconditions on a read without sending a request', async () => {
    vi.stubGlobal('fetch', fetchMock);
    await expect(s3Request(CFG, 'GET', 'head', undefined, undefined, undefined, undefined, { ifNoneMatch: '*' })).rejects.toThrow(/require PUT/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a SigV4-signed path-style request', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);

    await s3Request(CFG, 'PUT', 'prefix/backup.enc', 'data', 'text/plain');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe('https://s3.example.com/backups/prefix/backup.enc');
    expect(init.method).toBe('PUT');

    const headers = init.headers as Record<string, string>;
    expect(headers['host']).toBe('s3.example.com');
    expect(headers['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/);
    // The payload hash is the sha256 hex of the body ("data").
    expect(headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(headers['authorization']).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-central-1\/s3\/aws4_request, SignedHeaders=(content-type;)?host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    if (init.method === 'PUT') expect(headers['content-type']).toBe('text/plain');
  });

  it('uri-encodes keys with special characters', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    await s3Request(CFG, 'GET', 'a b/c+d');
    const [url] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(decodeURIComponent(url.pathname)).toBe('/backups/a b/c+d');
    expect(url.pathname).not.toBe('/backups/a b/c+d');
  });

  it('percent-encodes reserved characters (!\'()*) in keys', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    await s3Request(CFG, 'GET', "a!b'c(d)e*f");
    const [url] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toContain('a%21b%27c%28d%29e%2Af');
  });
});

describe('s3Put/Get/Delete/Test', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it('s3Put throws with the body on failure', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403, text: async () => 'AccessDenied' });
    vi.stubGlobal('fetch', fetchMock);
    await expect(s3Put(CFG, 'k', 'x')).rejects.toThrow('S3 upload failed (403)');
  });

  it('s3Get returns bytes', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode('hello').buffer });
    vi.stubGlobal('fetch', fetchMock);
    const bytes = await s3Get(CFG, 'k');
    expect(bytes.toString()).toBe('hello');
  });

  it('s3Get throws on failure', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) });
    vi.stubGlobal('fetch', fetchMock);
    await expect(s3Get(CFG, 'missing')).rejects.toThrow('S3 download failed (404)');
  });

  it.each(['object', 'probe'])('F2505/F2506 checks the DELETE response for %s', async (target) => {
    vi.stubGlobal('fetch', fetchMock);
    const remove = (response: Response) => {
      if (target === 'probe') fetchMock.mockResolvedValueOnce(new Response(''));
      fetchMock.mockResolvedValueOnce(response);
      return target === 'probe' ? s3Test(CFG) : s3Delete(CFG, 'key');
    };
    await expect(remove(new Response(null, { status: 204 }))).resolves.toBeUndefined();
    await expect(remove(new Response('', { status: 404 }))).resolves.toBeUndefined();
    await expect(remove(new Response('<html>Sign in</html>'))).rejects.toThrow('web page');
    await expect(remove(new Response('  <!DOCTYPE html>'))).rejects.toThrow('web page');
  });

  it('s3Delete tolerates 404 but not 403', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    await expect(s3Delete(CFG, 'gone')).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, text: async () => '' });
    await expect(s3Delete(CFG, 'locked')).rejects.toThrow('S3 delete failed (403)');
  });

  it.each(['<!DOCTYPE html><html><body>Sign in</body></html>', '\n<html lang="en">'])('a web page that answers 200 is not an upload: %s', async (page) => {
    fetchMock.mockImplementation(async () => new Response(page, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(s3Put(CFG, 'k', 'x')).rejects.toThrow('a web page answered in place of the storage');
    await expect(s3Test(CFG)).rejects.toThrow('a web page answered in place of the storage');
  });

  it('a storage that answers an upload with XML is believed', async () => {
    fetchMock.mockImplementation(async () => new Response('<?xml version="1.0"?><PutObjectResult/>', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(s3Put(CFG, 'k', 'x')).resolves.toBeUndefined();
  });

  it('s3Test PUTs and DELETEs a marker', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    await s3Test(CFG);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[0] as unknown[])[1]).toMatchObject({ method: 'PUT' });
    expect((fetchMock.mock.calls[1] as unknown[])[1]).toMatchObject({ method: 'DELETE' });
  });

  it('sends Buffer bodies as bytes and string bodies as strings', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    await s3Put(CFG, 'k1', Buffer.from('bytes-body'));
    expect((fetchMock.mock.calls[0] as [URL, RequestInit])[1].body).toBeInstanceOf(Uint8Array);
    await s3Put(CFG, 'k2', 'string-body');
    expect((fetchMock.mock.calls[1] as [URL, RequestInit])[1].body).toBe('string-body');
  });

  it('sends no body for GET/DELETE/HEAD', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0), text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    await s3Get(CFG, 'k');
    await s3Delete(CFG, 'k');
    expect(((fetchMock.mock.calls[0] as [URL, RequestInit])[1].body)).toBeUndefined();
  });
});

describe('s3PutFile / s3GetToFile (streamed transfers)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it('s3PutFile single-PUTs a small file below the multipart threshold', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    const file = path.join(tmpdir(), `s3-small-${Date.now()}`);
    writeFileSync(file, 'tiny-payload');

    await s3PutFile(CFG, 'k/small', file);

    // One request, and the FULL bytes travel as the body.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = (fetchMock.mock.calls[0] as [URL, RequestInit])[1].body as Uint8Array;
    expect(Buffer.from(body).toString()).toBe('tiny-payload');
    rmSync(file, { force: true });
  });

  it('s3PutFile runs a bounded multipart upload and completes with the collected ETags', async () => {
    // Inject tiny sizes so a 12-byte file drives the full multipart machine:
    // initiate → 3 parts → complete.
    const initiate = { ok: true, status: 200, text: async () => '<UploadId>up-123</UploadId>', headers: new Headers() };
    const part = { ok: true, status: 200, text: async () => '', headers: new Headers({ etag: '"part-etag-1"' }) };
    const done = { ok: true, status: 200, text: async () => '<CompleteMultipartUploadResult/>', headers: new Headers() };
    fetchMock
      .mockResolvedValueOnce(initiate)
      .mockResolvedValueOnce(part)
      .mockResolvedValueOnce(part)
      .mockResolvedValueOnce(part)
      .mockResolvedValueOnce(done);
    vi.stubGlobal('fetch', fetchMock);

    const file = path.join(tmpdir(), `s3-mpu-${Date.now()}`);
    writeFileSync(file, Buffer.from('aaabbbcccddd'));

    await s3PutFile(CFG, 'k/big', file, { partSize: 4, threshold: 10 });

    expect(fetchMock).toHaveBeenCalledTimes(5);
    const [initUrl] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(initUrl.search).toBe('?uploads=');
    // Parts 1 and 2 are full 4-byte chunks; part 3 carries the remaining 4.
    const part1 = (fetchMock.mock.calls[1] as [URL, RequestInit]);
    expect((part1[0] as URL).search).toContain('partNumber=1');
    expect((part1[0] as URL).search).toContain('uploadId=up-123');
    expect(Buffer.from(part1[1].body as Uint8Array).toString()).toBe('aaab');
    const complete = (fetchMock.mock.calls[4] as [URL, RequestInit]);
    expect((complete[0] as URL).search).toBe('?uploadId=up-123');
    expect(complete[1].body).toContain('<PartNumber>3</PartNumber>');
    expect(String(complete[1].body)).toContain('part-etag-1');
    rmSync(file, { force: true });
  });

  it('s3PutFile aborts the multipart upload when a part fails', async () => {
    const initiate = { ok: true, status: 200, text: async () => '<UploadId>up-x</UploadId>', headers: new Headers() };
    const failPart = { ok: false, status: 500, text: async () => 'boom', headers: new Headers() };
    const abort = { ok: true, status: 204, text: async () => '', headers: new Headers() };
    fetchMock.mockResolvedValueOnce(initiate).mockResolvedValueOnce(failPart).mockResolvedValueOnce(abort);
    vi.stubGlobal('fetch', fetchMock);

    const file = path.join(tmpdir(), `s3-abort-${Date.now()}`);
    writeFileSync(file, Buffer.from('aaabbbcccddd'));

    await expect(s3PutFile(CFG, 'k/big', file, { partSize: 4, threshold: 10 })).rejects.toThrow('S3 multipart part 1/3 failed (500)');
    // The third request is the DELETE ?uploadId= abort call.
    const [abortUrl, abortInit] = fetchMock.mock.calls[2] as [URL, RequestInit];
    expect(abortInit.method).toBe('DELETE');
    expect((abortUrl as URL).search).toBe('?uploadId=up-x');
    rmSync(file, { force: true });
  });

  it('s3PutFile surfaces an initiate failure', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, text: async () => 'AccessDenied' } as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);
    const file = path.join(tmpdir(), `s3-init-${Date.now()}`);
    writeFileSync(file, Buffer.from('aaabbbcccddd'));
    await expect(s3PutFile(CFG, 'k/big', file, { partSize: 4, threshold: 10 })).rejects.toThrow('S3 multipart initiate failed (403)');
    rmSync(file, { force: true });
  });

  it('s3PutFile surfaces a malformed initiate response (no UploadId)', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '<Error>nope</Error>', headers: new Headers() } as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);
    const file = path.join(tmpdir(), `s3-noid-${Date.now()}`);
    writeFileSync(file, Buffer.from('aaabbbcccddd'));
    await expect(s3PutFile(CFG, 'k/big', file, { partSize: 4, threshold: 10 })).rejects.toThrow('returned no UploadId');
    rmSync(file, { force: true });
  });

  it('s3PutFile surfaces a failed complete call', async () => {
    const initiate = { ok: true, status: 200, text: async () => '<UploadId>up-y</UploadId>', headers: new Headers() };
    const part = { ok: true, status: 200, text: async () => '', headers: new Headers({ etag: '"e1"' }) };
    const done = { ok: false, status: 400, text: async () => 'MalformedXML', headers: new Headers() };
    fetchMock.mockResolvedValueOnce(initiate).mockResolvedValueOnce(part).mockResolvedValueOnce(part).mockResolvedValueOnce(part).mockResolvedValueOnce(done);
    vi.stubGlobal('fetch', fetchMock);
    const file = path.join(tmpdir(), `s3-done-${Date.now()}`);
    writeFileSync(file, Buffer.from('aaabbbcccddd'));
    await expect(s3PutFile(CFG, 'k/big', file, { partSize: 4, threshold: 10 })).rejects.toThrow('S3 multipart complete failed (400)');
    rmSync(file, { force: true });
  });

  // r312 regression: S3 can answer CompleteMultipartUpload with HTTP 200 and
  // an <Error> document (the status line goes out before the assembly
  // finishes). That must reject — otherwise backupRemote records a remoteKey
  // for an object that does not exist — and the upload must be aborted.
  it('s3PutFile rejects and aborts when complete returns 200 with an <Error> body (r312)', async () => {
    const initiate = { ok: true, status: 200, text: async () => '<UploadId>up-z</UploadId>', headers: new Headers() };
    const part = { ok: true, status: 200, text: async () => '', headers: new Headers({ etag: '"e1"' }) };
    const done = {
      ok: true,
      status: 200,
      text: async () =>
        '<?xml version="1.0" encoding="UTF-8"?>\n\n<Error><Code>InternalError</Code><Message>We encountered an internal error. Please try again.</Message></Error>',
      headers: new Headers(),
    };
    const abort = { ok: true, status: 204, text: async () => '', headers: new Headers() };
    fetchMock
      .mockResolvedValueOnce(initiate)
      .mockResolvedValueOnce(part)
      .mockResolvedValueOnce(part)
      .mockResolvedValueOnce(part)
      .mockResolvedValueOnce(done)
      .mockResolvedValueOnce(abort);
    vi.stubGlobal('fetch', fetchMock);
    const file = path.join(tmpdir(), `s3-done200-${Date.now()}`);
    writeFileSync(file, Buffer.from('aaabbbcccddd'));
    await expect(s3PutFile(CFG, 'k/big', file, { partSize: 4, threshold: 10 })).rejects.toThrow(/S3 multipart complete failed \(200[\s\S]*InternalError/);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    const [abortUrl, abortInit] = fetchMock.mock.calls[5] as [URL, RequestInit];
    expect(abortInit.method).toBe('DELETE');
    expect((abortUrl as URL).search).toBe('?uploadId=up-z');
    rmSync(file, { force: true });
  });

  it('s3GetToFile pipes the response body to disk without buffering', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('streamed-'));
          controller.enqueue(new TextEncoder().encode('bytes'));
          controller.close();
        },
      }),
    } as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);

    const target = path.join(tmpdir(), `s3-get-${Date.now()}`);
    await s3GetToFile(CFG, 'k', target);
    expect(readFileSync(target, 'utf8')).toBe('streamed-bytes');
    rmSync(target, { force: true });
  });

  it('bounds streamed downloads and exposes the response ETag at the exact byte limit', async () => {
    vi.stubGlobal('fetch', fetchMock);
    const target = path.join(tmpdir(), `s3-bound-${Date.now()}`), response = vi.fn();
    fetchMock.mockResolvedValueOnce(new Response('1234', { headers: { etag: 'opaque' } }));
    await s3GetToFile(CFG, 'k', target, undefined, { maxBytes: 4, onResponse: response });
    expect(readFileSync(target, 'utf8')).toBe('1234');
    expect(response.mock.calls[0]![0].headers.get('etag')).toBe('opaque');
    fetchMock.mockResolvedValueOnce(new Response('12345'));
    await expect(s3GetToFile(CFG, 'k', target, undefined, { maxBytes: 4 })).rejects.toThrow(/size|limit|exceed/i);
    expect(existsSync(target)).toBe(false);
  });

  it('r188: a slow download that keeps making progress is not cut off', async () => {
    let n = 0;
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      body: new ReadableStream({
        async pull(controller) {
          await new Promise((r) => setTimeout(r, 30));
          if (n++ < 6) controller.enqueue(new TextEncoder().encode('x'));
          else controller.close();
        },
      }),
    } as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);
    const target = path.join(tmpdir(), `s3-slow-${Date.now()}`);
    // ~210 ms in total, well past the 80 ms stall limit — but never idle that long.
    await s3GetToFile(CFG, 'k', target, 80);
    expect(readFileSync(target, 'utf8')).toBe('xxxxxx');
    rmSync(target, { force: true });
  });

  it('r188: a download that stops sending bytes is aborted', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial'));
          // …and then nothing, forever.
        },
      }),
    } as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);
    await expect(s3GetToFile(CFG, 'k', path.join(tmpdir(), `s3-stall-${Date.now()}`), 60)).rejects.toThrow();
  });

  it('F848: a stream that fails mid-body leaves no partial file; a 404 keeps an existing one', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial'));
          controller.error(new Error('terminated'));
        },
      }),
    } as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);
    const target = path.join(tmpdir(), `s3-partial-${Date.now()}`);
    writeFileSync(target, 'stale');
    await expect(s3GetToFile(CFG, 'k', target)).rejects.toThrow('terminated');
    expect(existsSync(target)).toBe(false);

    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 } as unknown as Response);
    writeFileSync(target, 'precious');
    await expect(s3GetToFile(CFG, 'k', target)).rejects.toThrow('S3 download failed (404)');
    expect(readFileSync(target, 'utf8')).toBe('precious');
    rmSync(target, { force: true });
  });

  it('s3GetToFile throws on failure and handles an empty body', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 } as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);
    await expect(s3GetToFile(CFG, 'missing', path.join(tmpdir(), 'x'))).rejects.toThrow('S3 download failed (404)');

    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, body: null } as unknown as Response);
    const target = path.join(tmpdir(), `s3-empty-${Date.now()}`);
    await s3GetToFile(CFG, 'k', target);
    expect(readFileSync(target, 'utf8')).toBe('');
    rmSync(target, { force: true });
  });
});

describe('s3List (panel self-backup listing)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  const page = (contents: string, more?: string) =>
    `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>${more ? 'true' : 'false'}</IsTruncated>${contents}` +
    `${more ? `<NextContinuationToken>${more}</NextContinuationToken>` : ''}</ListBucketResult>`;
  const obj = (key: string, size: number) =>
    `<Contents><Key>${key}</Key><LastModified>2026-10-08T03:00:00.000Z</LastModified><Size>${size}</Size></Contents>`;

  it('signs a ListObjectsV2 query on the bucket, follows continuation tokens and decodes keys', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => page(obj('nd/panel-backups/a&amp;b.ndpb', 10), 'tok/1') })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => page(obj('nd/panel-backups/c.ndpb', 20)) });
    vi.stubGlobal('fetch', fetchMock);
    const out = await s3List(CFG, 'nd/panel-backups/');
    expect(out).toEqual([
      { key: 'nd/panel-backups/a&b.ndpb', sizeBytes: 10, lastModified: '2026-10-08T03:00:00.000Z' },
      { key: 'nd/panel-backups/c.ndpb', sizeBytes: 20, lastModified: '2026-10-08T03:00:00.000Z' },
    ]);
    const [first] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(first.pathname).toBe('/backups/');
    expect(first.searchParams.get('list-type')).toBe('2');
    expect(first.searchParams.get('prefix')).toBe('nd/panel-backups/');
    const [second] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(second.searchParams.get('continuation-token')).toBe('tok/1');
  });

  it('throws with the response body when the listing is refused', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403, text: async () => '<Error><Code>AccessDenied</Code></Error>' });
    vi.stubGlobal('fetch', fetchMock);
    await expect(s3List(CFG, 'nd/')).rejects.toThrow(/S3 list failed \(403\).*AccessDenied/);
  });
});
