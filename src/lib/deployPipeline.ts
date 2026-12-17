import type {
  DeployContext,
  DeployFormState,
  DeployMode,
  ExtractedFile,
  LogLevel,
  PipelineStageName,
  StageState
} from '../types/deploy';
import {
  githubRequest,
  githubRequestWithRetry,
  sleepWithAbort,
  type GitHubApiError
} from './githubApi';
import { tryDecodeUtf8, uint8ToBase64 } from './securityScanner';

export interface PipelineCallbacks {
  onStageUpdate: (name: PipelineStageName, patch: Partial<StageState>) => void;
  onProgress: (percent: number, done: number, total: number) => void;
  onLog: (message: string, level: LogLevel, stage: string) => void;
  onRateLimit: (remaining: string, limit: string) => void;
  onStageLabel: (label: string) => void;
}

export async function executeDeployPipeline(params: {
  token: string;
  mode: DeployMode;
  form: DeployFormState;
  activeFiles: ExtractedFile[];
  ctx: DeployContext;
  signal: AbortSignal;
  callbacks: PipelineCallbacks;
  fetchImpl?: typeof fetch;
}): Promise<{ ctx: DeployContext; durationMs: number }> {
  const { token, mode, form, activeFiles, ctx, signal, callbacks } = params;
  const fetchImpl = params.fetchImpl ?? fetch;
  const isUpdateMode = mode === 'update';
  const [ownerType, ownerLogin] = form.ownerSelection.split(':');
  const repoName = form.repoName.trim();
  const branchName = form.branch.trim();
  const tagName = form.tag.trim();
  const releaseTitle = form.releaseTitle.trim() || `${repoName} ${tagName}`;
  const commitMsg = form.commitMsg.trim() || `Release ${repoName} ${tagName || ''}`.trim();
  const totalFiles = activeFiles.length;
  const deployStartMs = performance.now();

  const retryCallbacks = {
    onRateLimit: callbacks.onRateLimit,
    onWaitLog: (msg: string, label?: string) => {
      if (msg) callbacks.onLog(msg, 'warning', 'Retry');
      if (label) callbacks.onStageLabel(label);
    }
  };

  // STAGE 6: Prepare Repository
  if (!ctx.repoReady) {
    const t0 = performance.now();
    callbacks.onStageUpdate('Preparing Repository', { status: 'running' });

    if (!isUpdateMode) {
      callbacks.onLog(`ساخت مخزن جدید: ${ownerLogin}/${repoName} (${form.visibility})`, 'info', 'Repo');
      const endpoint = ownerType === 'org' ? `/orgs/${encodeURIComponent(ownerLogin)}/repos` : '/user/repos';
      const { data } = await githubRequest<{ html_url?: string; default_branch?: string }>(
        endpoint,
        token,
        {
          method: 'POST',
          body: {
            name: repoName,
            description: form.repoDesc.trim(),
            private: form.visibility === 'private',
            auto_init: true
          }
        },
        signal,
        callbacks.onRateLimit,
        fetchImpl
      );
      ctx.repoReady = true;
      ctx.repoUrl = data.html_url || `https://github.com/${ownerLogin}/${repoName}`;
      ctx.defaultBranch = data.default_branch || 'main';
      callbacks.onStageUpdate('Preparing Repository', { status: 'success', durationMs: performance.now() - t0 });
      callbacks.onLog(`مخزن ایجاد شد: ${ctx.repoUrl}`, 'success', 'Repo');
    } else {
      callbacks.onLog(`بررسی مخزن موجود: ${ownerLogin}/${repoName}`, 'info', 'Repo');
      const { data } = await githubRequest<{ html_url?: string; default_branch?: string }>(
        `/repos/${encodeURIComponent(ownerLogin)}/${encodeURIComponent(repoName)}`,
        token,
        {},
        signal,
        callbacks.onRateLimit,
        fetchImpl
      );
      ctx.repoUrl = data.html_url || `https://github.com/${ownerLogin}/${repoName}`;
      ctx.defaultBranch = data.default_branch || 'main';

      try {
        const { data: refData } = await githubRequest<{ object?: { sha?: string } }>(
          `/repos/${encodeURIComponent(ownerLogin)}/${encodeURIComponent(repoName)}/git/ref/heads/${encodeURIComponent(branchName)}`,
          token,
          {},
          signal,
          callbacks.onRateLimit,
          fetchImpl
        );
        if (refData.object?.sha) {
          ctx.parentCommitSha = refData.object.sha;
          callbacks.onLog(`شاخه ${branchName} شناسایی شد (HEAD: ${refData.object.sha.slice(0, 8)})`, 'info', 'Repo');
        }
      } catch (err) {
        if ((err as GitHubApiError).status !== 404) throw err;
        callbacks.onLog(`شاخه ${branchName} وجود ندارد و جدید ساخته می‌شود`, 'info', 'Repo');
      }

      ctx.repoReady = true;
      callbacks.onStageUpdate('Preparing Repository', { status: 'success', durationMs: performance.now() - t0 });
    }
  }

  // STAGE 7: Upload Binary/Large Git Blobs
  const tBlobs = performance.now();
  callbacks.onStageUpdate('Uploading Git Blobs', { status: 'running' });

  const inlineTextMap = new Map<string, string>();
  const blobFiles: ExtractedFile[] = [];
  for (const f of activeFiles) {
    const textContent = tryDecodeUtf8(f.dataUint8);
    if (textContent !== null) {
      inlineTextMap.set(f.path, textContent);
    } else {
      blobFiles.push(f);
    }
  }

  const pendingBlobs = blobFiles.filter((f) => !ctx.uploadedBlobs.has(f.path));
  let doneCount = inlineTextMap.size + (blobFiles.length - pendingBlobs.length);
  callbacks.onProgress((doneCount / totalFiles) * 70, doneCount, totalFiles);
  callbacks.onLog(`${inlineTextMap.size} فایل متنی در Tree تجمیع و ${pendingBlobs.length} فایل باینری به‌صورت Blob ارسال می‌شوند`, 'info', 'Blobs');

  const safeConcurrency = Math.min(2, Math.max(1, form.concurrency));
  let nextIdx = 0;

  async function blobWorker(): Promise<void> {
    while (nextIdx < pendingBlobs.length) {
      if (signal.aborted) throw Object.assign(new Error('عملیات توسط کاربر متوقف شد'), { isAbort: true });
      const fileObj = pendingBlobs[nextIdx++];
      const b64 = uint8ToBase64(fileObj.dataUint8);
      const { data: blobData } = await githubRequestWithRetry<{ sha: string }>(
        `/repos/${encodeURIComponent(ownerLogin)}/${encodeURIComponent(repoName)}/git/blobs`,
        token,
        { method: 'POST', body: { content: b64, encoding: 'base64' } },
        signal,
        retryCallbacks,
        4,
        fetchImpl
      );
      ctx.uploadedBlobs.set(fileObj.path, blobData.sha);
      doneCount++;
      callbacks.onProgress((doneCount / totalFiles) * 70, doneCount, totalFiles);
      await sleepWithAbort(100, signal);
    }
  }

  if (pendingBlobs.length > 0) {
    const workers = Array.from({ length: Math.min(safeConcurrency, pendingBlobs.length) }, () => blobWorker());
    await Promise.all(workers);
  }

  callbacks.onStageUpdate('Uploading Git Blobs', { status: 'success', durationMs: performance.now() - tBlobs });
  callbacks.onLog(`آپلود Blobها تکمیل شد (${blobFiles.length} فایل باینری)`, 'success', 'Blobs');

  // STAGE 8: Create Git Tree in Batches
  if (!ctx.treeSha) {
    const tTree = performance.now();
    callbacks.onStageUpdate('Creating Git Tree', { status: 'running' });

    const allEntries = activeFiles.map((f) =>
      inlineTextMap.has(f.path)
        ? { path: f.path, mode: f.mode, type: 'blob' as const, content: inlineTextMap.get(f.path)! }
        : { path: f.path, mode: f.mode, type: 'blob' as const, sha: ctx.uploadedBlobs.get(f.path)! }
    );

    const batches: Array<typeof allEntries> = [];
    let currentBatch: typeof allEntries = [];
    let currentSize = 0;
    for (const entry of allEntries) {
      const estSize = entry.path.length + ('content' in entry && entry.content ? entry.content.length : 64) + 80;
      if (currentBatch.length >= 180 || (currentBatch.length > 0 && currentSize + estSize > 1_500_000)) {
        batches.push(currentBatch);
        currentBatch = [];
        currentSize = 0;
      }
      currentBatch.push(entry);
      currentSize += estSize;
    }
    if (currentBatch.length > 0) batches.push(currentBatch);

    callbacks.onLog(`ساخت Git Tree در ${batches.length} بسته`, 'info', 'Tree');
    let currentTreeSha: string | null = null;
    for (let b = 0; b < batches.length; b++) {
      const payload: { base_tree?: string; tree: typeof allEntries } = currentTreeSha
        ? { base_tree: currentTreeSha, tree: batches[b] }
        : { tree: batches[b] };
      const treeRes: { data: { sha: string } } = await githubRequestWithRetry<{ sha: string }>(
        `/repos/${encodeURIComponent(ownerLogin)}/${encodeURIComponent(repoName)}/git/trees`,
        token,
        { method: 'POST', body: payload },
        signal,
        retryCallbacks,
        4,
        fetchImpl
      );
      currentTreeSha = treeRes.data.sha;
      callbacks.onProgress(70 + ((b + 1) / batches.length) * 12, totalFiles, totalFiles);
    }

    ctx.treeSha = currentTreeSha ?? '';
    callbacks.onProgress(82, totalFiles, totalFiles);
    callbacks.onStageUpdate('Creating Git Tree', { status: 'success', durationMs: performance.now() - tTree });
    callbacks.onLog(`Git Tree ساخته شد (${ctx.treeSha.slice(0, 8)})`, 'success', 'Tree');
  }

  // STAGE 9: Create Commit
  if (!ctx.commitSha) {
    const tCommit = performance.now();
    callbacks.onStageUpdate('Creating Commit', { status: 'running' });
    const parents = ctx.parentCommitSha ? [ctx.parentCommitSha] : [];
    const { data: commitData } = await githubRequestWithRetry<{ sha: string }>(
      `/repos/${encodeURIComponent(ownerLogin)}/${encodeURIComponent(repoName)}/git/commits`,
      token,
      { method: 'POST', body: { message: commitMsg, tree: ctx.treeSha, parents } },
      signal,
      retryCallbacks,
      3,
      fetchImpl
    );
    ctx.commitSha = commitData.sha;
    callbacks.onProgress(88, totalFiles, totalFiles);
    callbacks.onStageUpdate('Creating Commit', { status: 'success', durationMs: performance.now() - tCommit });
    callbacks.onLog(`Commit ثبت شد: ${ctx.commitSha.slice(0, 10)}`, 'success', 'Commit');
  }

  // STAGE 10: Update Branch
  if (!ctx.branchUpdated) {
    const tBranch = performance.now();
    callbacks.onStageUpdate('Updating Branch', { status: 'running' });
    try {
      await githubRequest(
        `/repos/${encodeURIComponent(ownerLogin)}/${encodeURIComponent(repoName)}/git/refs`,
        token,
        { method: 'POST', body: { ref: `refs/heads/${branchName}`, sha: ctx.commitSha } },
        signal,
        callbacks.onRateLimit,
        fetchImpl
      );
    } catch (err) {
      if ((err as GitHubApiError).status === 422) {
        await githubRequest(
          `/repos/${encodeURIComponent(ownerLogin)}/${encodeURIComponent(repoName)}/git/refs/heads/${encodeURIComponent(branchName)}`,
          token,
          { method: 'PATCH', body: { sha: ctx.commitSha, force: !isUpdateMode } },
          signal,
          callbacks.onRateLimit,
          fetchImpl
        );
      } else {
        throw err;
      }
    }

    if (!isUpdateMode && ctx.defaultBranch && ctx.defaultBranch !== branchName) {
      try {
        await githubRequest(
          `/repos/${encodeURIComponent(ownerLogin)}/${encodeURIComponent(repoName)}`,
          token,
          { method: 'PATCH', body: { default_branch: branchName } },
          signal,
          callbacks.onRateLimit,
          fetchImpl
        );
      } catch {
        // non-fatal
      }
    }

    ctx.branchUpdated = true;
    callbacks.onProgress(92, totalFiles, totalFiles);
    callbacks.onStageUpdate('Updating Branch', { status: 'success', durationMs: performance.now() - tBranch });
    callbacks.onLog(`شاخه ${branchName} به Commit متصل شد`, 'success', 'Branch');
  }

  // STAGE 11 & 12: Tag & Release
  if (form.createRelease) {
    if (!ctx.tagCreated) {
      const tTag = performance.now();
      callbacks.onStageUpdate('Creating Tag', { status: 'running' });
      await githubRequest(
        `/repos/${encodeURIComponent(ownerLogin)}/${encodeURIComponent(repoName)}/git/refs`,
        token,
        { method: 'POST', body: { ref: `refs/tags/${tagName}`, sha: ctx.commitSha } },
        signal,
        callbacks.onRateLimit,
        fetchImpl
      );
      ctx.tagCreated = true;
      callbacks.onProgress(96, totalFiles, totalFiles);
      callbacks.onStageUpdate('Creating Tag', { status: 'success', durationMs: performance.now() - tTag });
      callbacks.onLog(`تگ ${tagName} ساخته شد`, 'success', 'Tag');
    }

    if (!ctx.releaseUrl) {
      const tRel = performance.now();
      callbacks.onStageUpdate('Creating Release', { status: 'running' });
      const { data: relData } = await githubRequest<{ html_url?: string }>(
        `/repos/${encodeURIComponent(ownerLogin)}/${encodeURIComponent(repoName)}/releases`,
        token,
        {
          method: 'POST',
          body: {
            tag_name: tagName,
            target_commitish: branchName,
            name: releaseTitle,
            body: form.releaseBody.trim(),
            draft: form.draftRelease,
            prerelease: form.preRelease
          }
        },
        signal,
        callbacks.onRateLimit,
        fetchImpl
      );
      ctx.releaseUrl = relData.html_url || `https://github.com/${ownerLogin}/${repoName}/releases/tag/${encodeURIComponent(tagName)}`;
      callbacks.onProgress(100, totalFiles, totalFiles);
      callbacks.onStageUpdate('Creating Release', { status: 'success', durationMs: performance.now() - tRel });
      callbacks.onLog('GitHub Release ایجاد شد', 'success', 'Release');
    }
  } else {
    callbacks.onStageUpdate('Creating Tag', { status: 'skipped' });
    callbacks.onStageUpdate('Creating Release', { status: 'skipped' });
    callbacks.onProgress(100, totalFiles, totalFiles);
  }

  const durationMs = performance.now() - deployStartMs;
  callbacks.onStageUpdate('Completed', { status: 'success', durationMs });
  return { ctx, durationMs };
}
