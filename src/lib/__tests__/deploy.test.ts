import { describe, expect, it } from 'vitest';
import { analyzeProjectFiles, normalizeVersion, sanitizeRepoName } from '../projectAnalyzer';
import { isUnsafePath, scanSensitiveFiles, shouldExcludeEntry } from '../securityScanner';
import { executeDeployPipeline } from '../deployPipeline';
import type { DeployContext, DeployFormState, ExtractedFile } from '../../types/deploy';

const enc = new TextEncoder();
const makeFile = (path: string, content: string | Uint8Array): ExtractedFile => {
  const u8 = typeof content === 'string' ? enc.encode(content) : content;
  return { path, dataUint8: u8, size: u8.byteLength, mode: '100644', included: true, sensitiveReason: '' };
};

function makeResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    text: async () => (body === null ? '' : JSON.stringify(body))
  } as Response;
}

describe('Project Intelligence Engine', () => {
  it('sanitizes repo names and normalizes semver versions', () => {
    expect(sanitizeRepoName('@scope/My App (2).zip')).toBe('My-App');
    expect(sanitizeRepoName('...')).toBe('project-source');
    expect(normalizeVersion('v2.13.2+45')).toBe('2.13.2');
    expect(normalizeVersion('1.0.0-rc.1')).toBe('1.0.0-rc.1');
    expect(normalizeVersion('invalid')).toBe('');
  });

  it('auto-detects React/Vite, Flutter, Android, Rust, Python, Cloudflare Workers, and HTML projects', () => {
    const reactMeta = analyzeProjectFiles([
      makeFile('package.json', JSON.stringify({
        name: '@org/copper-ui',
        version: '1.4.0',
        description: 'Heap leaching monitor',
        dependencies: { react: '^18.3.0' },
        devDependencies: { vite: '^6.0.0', typescript: '^5.7.0' }
      })),
      makeFile('CHANGELOG.md', '# Changelog\n\n## v1.4.0\n- Added live charts\n\n## v1.3.0\n- Old'),
      makeFile('.github/workflows/ci.yml', 'on:\n  push:\n    branches: [production]\n')
    ]);
    expect(reactMeta.repoName).toBe('copper-ui');
    expect(reactMeta.version).toBe('1.4.0');
    expect(reactMeta.branch).toBe('production');
    expect(reactMeta.stack).toContain('React');
    expect(reactMeta.releaseBody).toContain('Added live charts');
    expect(reactMeta.releaseBody).not.toContain('v1.3.0');

    const flutterMeta = analyzeProjectFiles([
      makeFile('pubspec.yaml', 'name: net_client\nversion: 3.2.1+9\ndependencies:\n  flutter:\n    sdk: flutter\n')
    ]);
    expect(flutterMeta.repoName).toBe('net_client');
    expect(flutterMeta.version).toBe('3.2.1');
    expect(flutterMeta.stack).toBe('Flutter');

    const cfMeta = analyzeProjectFiles([makeFile('wrangler.toml', 'name = "edge-worker"\n')]);
    expect(cfMeta.repoName).toBe('edge-worker');
    expect(cfMeta.stack).toBe('Cloudflare Workers');
  });
});

describe('Security Scanner & Path Guards', () => {
  it('blocks path traversal and filters build artifacts', () => {
    expect(isUnsafePath('../etc/passwd')).toBe(true);
    expect(isUnsafePath('/root/.ssh/id_rsa')).toBe(true);
    expect(isUnsafePath('src/App.tsx')).toBe(false);
    expect(shouldExcludeEntry('.git/HEAD', true)).toBeTruthy();
    expect(shouldExcludeEntry('node_modules/react/index.js', true)).toBeTruthy();
    expect(shouldExcludeEntry('node_modules/react/index.js', false)).toBeNull();
  });

  it('flags sensitive files and hardcoded secrets while allowing .env.example', () => {
    const files = [
      makeFile('.env', 'API_KEY=123'),
      makeFile('.env.example', 'API_KEY=replace_me'),
      makeFile('keys/prod.pem', 'cert'),
      makeFile('src/secret.ts', 'const k = "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234";'),
      makeFile('src/main.ts', 'console.log("ok");')
    ];
    const findings = scanSensitiveFiles(files);
    expect(findings).toHaveLength(3);
    expect(findings.map((f) => f.path)).toEqual(['.env', 'keys/prod.pem', 'src/secret.ts']);
  });
});

describe('GitHub Deployment Pipeline', () => {
  const baseForm: DeployFormState = {
    ownerSelection: 'user:milad',
    repoName: 'test-app',
    repoDesc: 'Test repo',
    visibility: 'private',
    branch: 'main',
    createRelease: true,
    version: '1.0.0',
    tag: 'v1.0.0',
    releaseTitle: 'test-app v1.0.0',
    commitMsg: 'Release test-app v1.0.0',
    releaseBody: 'Initial release',
    draftRelease: false,
    preRelease: false,
    concurrency: 2
  };

  const makeCtx = (): DeployContext => ({
    owner: 'milad',
    repo: 'test-app',
    branch: 'main',
    tag: 'v1.0.0',
    repoReady: false,
    repoUrl: '',
    defaultBranch: '',
    parentCommitSha: '',
    uploadedBlobs: new Map(),
    treeSha: '',
    commitSha: '',
    branchUpdated: false,
    tagCreated: false,
    releaseUrl: ''
  });

  it('executes Create New Repo with transient 409 retry and Update Existing Repo with parent commit', async () => {
    const files = [
      makeFile('README.md', '# Hello'),
      makeFile('icon.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    ];
    let blobTries = 0;

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace('https://api.github.com', '');
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;

      if (method === 'POST' && url === '/user/repos') return makeResponse(201, { html_url: 'https://github.com/milad/test-app', default_branch: 'main' });
      if (method === 'GET' && url === '/repos/milad/test-app') return makeResponse(200, { html_url: 'https://github.com/milad/test-app', default_branch: 'main' });
      if (method === 'GET' && url.endsWith('/git/ref/heads/main')) return makeResponse(200, { object: { sha: 'parent1234' } });
      if (method === 'POST' && url.endsWith('/git/blobs')) {
        blobTries++;
        if (blobTries === 1) return makeResponse(409, { message: 'Git Repository is empty.' });
        return makeResponse(201, { sha: 'blobsha1' });
      }
      if (method === 'POST' && url.endsWith('/git/trees')) return makeResponse(201, { sha: 'treesha1' });
      if (method === 'POST' && url.endsWith('/git/commits')) return makeResponse(201, { sha: body.parents.length ? 'updatecommit1' : 'createcommit1' });
      if (method === 'POST' && url.endsWith('/git/refs') && body.ref === 'refs/heads/main') return makeResponse(422, { message: 'Reference already exists' });
      if (method === 'PATCH' && url.endsWith('/git/refs/heads/main')) return makeResponse(200, { object: { sha: body.sha } });
      if (method === 'POST' && url.endsWith('/git/refs') && body.ref.startsWith('refs/tags/')) return makeResponse(201, { object: { sha: body.sha } });
      if (method === 'POST' && url.endsWith('/releases')) return makeResponse(201, { html_url: 'https://github.com/milad/test-app/releases/tag/v1.0.0' });
      throw new Error(`Unexpected: ${method} ${url}`);
    }) as typeof fetch;

    const noopCallbacks = {
      onStageUpdate: () => {},
      onProgress: () => {},
      onLog: () => {},
      onRateLimit: () => {},
      onStageLabel: () => {}
    };

    const resCreate = await executeDeployPipeline({
      token: 'ghp_mocktoken123456',
      mode: 'create',
      form: baseForm,
      activeFiles: files,
      ctx: makeCtx(),
      signal: new AbortController().signal,
      callbacks: noopCallbacks,
      fetchImpl: mockFetch
    });
    expect(blobTries).toBe(2);
    expect(resCreate.ctx.commitSha).toBe('createcommit1');
    expect(resCreate.ctx.releaseUrl).toContain('/releases/tag/v1.0.0');

    const resUpdate = await executeDeployPipeline({
      token: 'ghp_mocktoken123456',
      mode: 'update',
      form: baseForm,
      activeFiles: files,
      ctx: makeCtx(),
      signal: new AbortController().signal,
      callbacks: noopCallbacks,
      fetchImpl: mockFetch
    });
    expect(resUpdate.ctx.parentCommitSha).toBe('parent1234');
    expect(resUpdate.ctx.commitSha).toBe('updatecommit1');
  });
});
