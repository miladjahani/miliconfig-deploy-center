import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Code2,
  Copy,
  Eye,
  EyeOff,
  FolderOpen,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Square,
  Upload
} from 'lucide-react';
import {
  PIPELINE_STAGES,
  type DeployContext,
  type DeployFormState,
  type DeployMode,
  type ExcludedEntry,
  type ExtractedFile,
  type GitHubOrg,
  type GitHubUser,
  type LogEntry,
  type LogLevel,
  type PipelineStageName,
  type ProjectMeta,
  type RemoteWorkflow,
  type SourceType,
  type StageState
} from './types/deploy';
import { analyzeProjectFiles, detectWorkflowMetadata } from './lib/projectAnalyzer';
import {
  formatBytes,
  MAX_GITHUB_FILE_BYTES,
  scanSensitiveFiles,
  WARN_GITHUB_FILE_BYTES
} from './lib/securityScanner';
import { ingestProjectSource } from './lib/sourceIngestor';
import { githubRequest, sanitizeSecret, type GitHubApiError } from './lib/githubApi';
import { executeDeployPipeline } from './lib/deployPipeline';

type ToastItem = { id: string; message: string; type: LogLevel };
type ConfirmDialogState = { title: string; message: string; resolve: (ok: boolean) => void } | null;

function createInitialStages(): Record<PipelineStageName, StageState> {
  const map = {} as Record<PipelineStageName, StageState>;
  for (const name of PIPELINE_STAGES) {
    map[name] = { status: 'pending', durationMs: 0, error: '' };
  }
  return map;
}

function createInitialContext(): DeployContext {
  return {
    owner: '',
    repo: '',
    branch: '',
    tag: '',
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
  };
}

const INITIAL_FORM: DeployFormState = {
  ownerSelection: '',
  repoName: '',
  repoDesc: '',
  visibility: 'private',
  branch: 'main',
  createRelease: true,
  version: '',
  tag: '',
  releaseTitle: '',
  commitMsg: '',
  releaseBody: '',
  draftRelease: false,
  preRelease: false,
  concurrency: 4
};

export default function App() {
  // Security: in-memory token only (never persisted to storage)
  const tokenRef = useRef<string>('');
  const [tokenInput, setTokenInput] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [verifyingAuth, setVerifyingAuth] = useState(false);
  const [authError, setAuthError] = useState(false);
  const [user, setUser] = useState<GitHubUser | null>(null);
  const [orgs, setOrgs] = useState<GitHubOrg[]>([]);
  const [scopes, setScopes] = useState<string[]>([]);
  const [rateLimit, setRateLimit] = useState('');

  const [showGuide, setShowGuide] = useState(false);
  const [deployMode, setDeployMode] = useState<DeployMode>('create');
  const [repoHint, setRepoHint] = useState<{ text: string; tone: 'muted' | 'success' | 'warning' | 'error' }>({ text: '', tone: 'muted' });

  // Source ingestion state
  const [sourceType, setSourceType] = useState<SourceType | null>(null);
  const [rawSource, setRawSource] = useState<File | File[] | null>(null);
  const [sourceName, setSourceName] = useState('');
  const [stripRoot, setStripRoot] = useState(true);
  const [excludeBuildArtifacts, setExcludeBuildArtifacts] = useState(true);
  const [dragOver, setDragOver] = useState(false);
  const [extractedFiles, setExtractedFiles] = useState<ExtractedFile[]>([]);
  const [excludedEntries, setExcludedEntries] = useState<ExcludedEntry[]>([]);
  const [duplicateCount, setDuplicateCount] = useState(0);
  const [detectedMeta, setDetectedMeta] = useState<ProjectMeta | null>(null);
  const [showInspector, setShowInspector] = useState(false);
  const [fileQuery, setFileQuery] = useState('');

  // Form + manual edit tracking
  const [form, setForm] = useState<DeployFormState>(INITIAL_FORM);
  const editedFieldsRef = useRef<Set<keyof DeployFormState>>(new Set());

  // Pipeline state
  const [stages, setStages] = useState<Record<PipelineStageName, StageState>>(createInitialStages);
  const [stageLabel, setStageLabel] = useState('Idle');
  const [pulseState, setPulseState] = useState<'idle' | 'running' | 'success' | 'error'>('idle');
  const [progress, setProgress] = useState({ percent: 0, done: 0, total: 0 });
  const [deployError, setDeployError] = useState('');
  const [isDeploying, setIsDeploying] = useState(false);
  const [canResume, setCanResume] = useState(false);
  const deployCtxRef = useRef<DeployContext>(createInitialContext());
  const abortRef = useRef<AbortController | null>(null);

  // Logs, output, workflows, toasts, modal
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [finalOutput, setFinalOutput] = useState<{
    filesCount: number;
    durationMs: number;
    commitSha: string;
    repoUrl: string;
    branch: string;
    tag: string;
    releaseUrl: string;
  } | null>(null);
  const [remoteWorkflows, setRemoteWorkflows] = useState<RemoteWorkflow[]>([]);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState('');
  const [loadingWorkflows, setLoadingWorkflows] = useState(false);
  const [dispatchingWorkflow, setDispatchingWorkflow] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState>(null);

  const zipInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const multiInputRef = useRef<HTMLInputElement>(null);
  const logBoxRef = useRef<HTMLDivElement>(null);

  // Clear in-memory token on tab close
  useEffect(() => {
    const onUnload = () => {
      tokenRef.current = '';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);

  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [logs]);

  const showToast = useCallback((message: string, type: LogLevel = 'info') => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const clean = sanitizeSecret(message, tokenRef.current);
    setToasts((prev) => [...prev, { id, message: clean, type }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4200);
  }, []);

  const appendLog = useCallback((message: string, level: LogLevel = 'info', stage = '') => {
    const now = new Date().toLocaleTimeString('en-GB', { hour12: false });
    const entry: LogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      time: now,
      level,
      stage,
      message: sanitizeSecret(message, tokenRef.current)
    };
    setLogs((prev) => [...prev.slice(-240), entry]);
  }, []);

  const updateStage = useCallback((name: PipelineStageName, patch: Partial<StageState>) => {
    setStages((prev) => ({
      ...prev,
      [name]: { ...prev[name], ...patch }
    }));
    if (patch.status === 'running') {
      setStageLabel(name);
      setPulseState('running');
    }
  }, []);

  const askConfirm = useCallback((title: string, message: string): Promise<boolean> => {
    return new Promise((resolve) => {
      setConfirmDialog({ title, message, resolve });
    });
  }, []);

  const activeFiles = useMemo(() => extractedFiles.filter((f) => f.included), [extractedFiles]);
  const totalActiveBytes = useMemo(() => activeFiles.reduce((acc, f) => acc + f.size, 0), [activeFiles]);
  const oversizedFiles = useMemo(() => activeFiles.filter((f) => f.size > MAX_GITHUB_FILE_BYTES), [activeFiles]);
  const largeWarnFiles = useMemo(
    () => activeFiles.filter((f) => f.size > WARN_GITHUB_FILE_BYTES && f.size <= MAX_GITHUB_FILE_BYTES),
    [activeFiles]
  );
  const emptyFilesCount = useMemo(() => activeFiles.filter((f) => f.size === 0).length, [activeFiles]);
  const sensitiveFindings = useMemo(() => scanSensitiveFiles(activeFiles), [activeFiles]);
  const detectedWorkflows = useMemo(
    () => activeFiles.map((f) => detectWorkflowMetadata(f.path, f.dataUint8)).filter((w): w is NonNullable<typeof w> => w !== null),
    [activeFiles]
  );
  const topLevelDirs = useMemo(() => {
    const dirs = new Set<string>();
    for (const f of activeFiles) {
      const idx = f.path.indexOf('/');
      if (idx > 0) dirs.add(f.path.slice(0, idx));
    }
    return Array.from(dirs).sort();
  }, [activeFiles]);

  // Debounced repo availability check
  useEffect(() => {
    if (!tokenRef.current || !user || !form.ownerSelection || !/^[A-Za-z0-9._-]+$/.test(form.repoName.trim())) {
      setRepoHint({ text: '', tone: 'muted' });
      return;
    }
    setRepoHint({ text: 'در حال بررسی...', tone: 'muted' });
    const timer = window.setTimeout(async () => {
      const [, ownerLogin] = form.ownerSelection.split(':');
      try {
        const { data } = await githubRequest<{ default_branch?: string }>(
          `/repos/${encodeURIComponent(ownerLogin)}/${encodeURIComponent(form.repoName.trim())}`,
          tokenRef.current
        );
        if (deployMode === 'create') {
          setRepoHint({ text: 'از قبل وجود دارد (حالت به‌روزرسانی را بزنید)', tone: 'warning' });
        } else {
          setRepoHint({ text: `موجود (${data.default_branch ?? 'main'})`, tone: 'success' });
          if (data.default_branch && !editedFieldsRef.current.has('branch')) {
            setForm((prev) => ({ ...prev, branch: data.default_branch! }));
          }
        }
      } catch (err) {
        if ((err as GitHubApiError).status === 404) {
          setRepoHint(
            deployMode === 'create'
              ? { text: 'آزاد و قابل ساخت', tone: 'success' }
              : { text: 'یافت نشد (حالت ساخت جدید را بزنید)', tone: 'error' }
          );
        } else {
          setRepoHint({ text: '', tone: 'muted' });
        }
      }
    }, 450);
    return () => window.clearTimeout(timer);
  }, [user, form.ownerSelection, form.repoName, deployMode]);

  const applyMetaToForm = useCallback((meta: ProjectMeta, force: boolean) => {
    if (force) editedFieldsRef.current.clear();
    setForm((prev) => {
      const next = { ...prev };
      const setIfAllowed = <K extends keyof DeployFormState>(key: K, val: DeployFormState[K]) => {
        if (force || !editedFieldsRef.current.has(key)) next[key] = val;
      };
      setIfAllowed('repoName', meta.repoName);
      setIfAllowed('repoDesc', meta.description);
      setIfAllowed('branch', meta.branch);
      setIfAllowed('version', meta.version);
      setIfAllowed('tag', meta.tag);
      setIfAllowed('releaseTitle', meta.releaseTitle);
      setIfAllowed('commitMsg', meta.commitMsg);
      setIfAllowed('releaseBody', meta.releaseBody);
      return next;
    });
  }, []);

  const updateFormField = <K extends keyof DeployFormState>(key: K, value: DeployFormState[K]) => {
    editedFieldsRef.current.add(key);
    setForm((prev) => {
      const next = { ...prev, [key]: value };
      if (key === 'version' || key === 'repoName' || key === 'tag') {
        const repo = next.repoName.trim() || 'project';
        const cleanVer = next.version.trim().replace(/^v/i, '');
        if (key === 'version' && cleanVer && !editedFieldsRef.current.has('tag')) {
          next.tag = `v${cleanVer}`;
        }
        const activeTag = next.tag.trim() || (cleanVer ? `v${cleanVer}` : 'v1.0.0');
        if (!editedFieldsRef.current.has('releaseTitle')) {
          next.releaseTitle = `${repo} ${activeTag}`;
        }
        if (!editedFieldsRef.current.has('commitMsg')) {
          next.commitMsg = `${deployMode === 'update' ? 'Update' : 'Release'} ${repo} ${activeTag}`;
        }
      }
      return next;
    });
  };

  const handleIngest = useCallback(
    async (type: SourceType, payload: File | FileList | File[], strip = stripRoot, exclBuild = excludeBuildArtifacts) => {
      const normalizedPayload = payload instanceof File ? payload : Array.from(payload);
      if (Array.isArray(normalizedPayload) && normalizedPayload.length === 0) return;

      setSourceType(type);
      setRawSource(normalizedPayload);
      const tRead = performance.now();
      updateStage('Reading Source', { status: 'running' });

      try {
        const res = await ingestProjectSource(type, normalizedPayload, {
          stripRoot: strip,
          excludeBuildArtifacts: exclBuild
        });
        updateStage('Reading Source', { status: 'success', durationMs: performance.now() - tRead });
        appendLog(`منبع خوانده شد: ${res.sourceName} (${res.extractedFiles.length} فایل)`, 'info', 'Source');

        const tAnalyze = performance.now();
        updateStage('Analyzing Project', { status: 'running' });
        const meta = analyzeProjectFiles(res.extractedFiles, res.fallbackName);

        setSourceName(res.sourceName);
        setExtractedFiles(res.extractedFiles);
        setExcludedEntries(res.excludedEntries);
        setDuplicateCount(res.duplicatePaths.length);
        setDetectedMeta(meta);
        applyMetaToForm(meta, false);

        updateStage('Analyzing Project', { status: 'success', durationMs: performance.now() - tAnalyze });
        appendLog(`پروژه شناسایی شد: ${meta.repoName} (${meta.stack}) — نسخه ${meta.version}`, 'success', 'Analyze');

        const hasOversized = res.extractedFiles.some((f) => f.size > MAX_GITHUB_FILE_BYTES);
        const hasSens = scanSensitiveFiles(res.extractedFiles).length > 0;
        updateStage('Validating Files', {
          status: res.extractedFiles.length === 0 || hasOversized ? 'error' : hasSens ? 'warning' : 'success'
        });
      } catch (err) {
        const msg = (err as Error).message || 'خطا در خواندن فایل ورودی';
        updateStage('Reading Source', { status: 'error', error: msg });
        appendLog(msg, 'error', 'Source');
        showToast(msg, 'error');
      }
    },
    [stripRoot, excludeBuildArtifacts, updateStage, appendLog, applyMetaToForm, showToast]
  );

  const handleVerifyToken = async () => {
    const raw = tokenInput.trim();
    if (!raw) {
      showToast('ابتدا Personal Access Token را وارد کنید', 'warning');
      return;
    }
    tokenRef.current = raw;
    setVerifyingAuth(true);
    setAuthError(false);
    updateStage('Connecting to GitHub', { status: 'running' });
    updateStage('Verifying Account', { status: 'running' });
    appendLog('بررسی اعتبار توکن و دریافت اطلاعات حساب', 'info', 'Auth');

    const t0 = performance.now();
    try {
      const { data: userData, headers } = await githubRequest<GitHubUser>(
        '/user',
        raw,
        {},
        null,
        (rem, lim) => setRateLimit(`Limit ${rem}/${lim}`)
      );
      const scopesHeader = headers.get('x-oauth-scopes') ?? '';
      const parsedScopes = scopesHeader.split(',').map((s) => s.trim()).filter(Boolean);

      let orgList: GitHubOrg[] = [];
      try {
        const orgRes = await githubRequest<GitHubOrg[]>('/user/orgs?per_page=100', raw);
        if (Array.isArray(orgRes.data)) orgList = orgRes.data;
      } catch {
        appendLog('لیست سازمان‌ها دریافت نشد (احتمالاً دسترسی read:org فعال نیست)', 'warning', 'Auth');
      }

      setUser(userData);
      setOrgs(orgList);
      setScopes(parsedScopes);
      setForm((prev) => ({ ...prev, ownerSelection: `user:${userData.login}` }));

      const dur = performance.now() - t0;
      updateStage('Connecting to GitHub', { status: 'success', durationMs: dur });
      updateStage('Verifying Account', { status: 'success', durationMs: dur });
      appendLog(`اتصال موفق به حساب ${userData.login}`, 'success', 'Auth');

      if (parsedScopes.length > 0 && !parsedScopes.includes('repo') && !parsedScopes.includes('public_repo')) {
        showToast('توکن متصل شد، اما دسترسی repo شناسایی نشد', 'warning');
      } else {
        showToast(`حساب ${userData.login} تأیید شد`, 'success');
      }
    } catch (err) {
      tokenRef.current = '';
      setUser(null);
      setOrgs([]);
      setScopes([]);
      setAuthError(true);
      const msg = (err as Error).message;
      updateStage('Connecting to GitHub', { status: 'error', error: msg });
      updateStage('Verifying Account', { status: 'error', error: msg });
      appendLog(msg, 'error', 'Auth');
      showToast(msg, 'error');
    } finally {
      setVerifyingAuth(false);
    }
  };

  const handleClearToken = () => {
    tokenRef.current = '';
    setTokenInput('');
    setUser(null);
    setOrgs([]);
    setScopes([]);
    setAuthError(false);
    setRateLimit('');
    setForm((prev) => ({ ...prev, ownerSelection: '' }));
    appendLog('توکن از حافظه موقت مرورگر پاک شد', 'info', 'Security');
    showToast('توکن از حافظه پاک شد', 'info');
  };

  const loadRemoteWorkflows = useCallback(async (owner: string, repo: string) => {
    if (!owner || !repo || !tokenRef.current) return;
    setLoadingWorkflows(true);
    try {
      const { data } = await githubRequest<{ workflows?: RemoteWorkflow[] }>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows`,
        tokenRef.current
      );
      const list = Array.isArray(data.workflows) ? data.workflows : [];
      setRemoteWorkflows(list);
      setSelectedWorkflowId(list[0] ? String(list[0].id) : '');
    } catch {
      setRemoteWorkflows([]);
      setSelectedWorkflowId('');
    } finally {
      setLoadingWorkflows(false);
    }
  }, []);

  const handleDeploy = async (isResume: boolean) => {
    setDeployError('');
    if (!tokenRef.current || !user) {
      showToast('ابتدا توکن را وارد و بررسی کنید', 'error');
      return;
    }
    if (activeFiles.length === 0) {
      showToast('حداقل یک فایل معتبر باید انتخاب شده باشد', 'error');
      return;
    }
    if (oversizedFiles.length > 0) {
      showToast('فایل‌های بزرگ‌تر از 100MB فعال هستند. آن‌ها را غیرفعال کنید', 'error');
      return;
    }
    if (!/^[A-Za-z0-9._-]+$/.test(form.repoName.trim())) {
      showToast('نام مخزن نامعتبر است', 'error');
      return;
    }
    if (!form.branch.trim() || /\s/.test(form.branch.trim())) {
      showToast('نام شاخه مقصد نامعتبر است', 'error');
      return;
    }
    if (form.createRelease && (!form.tag.trim() || /\s/.test(form.tag.trim()))) {
      showToast('نام تگ نامعتبر است', 'error');
      return;
    }

    if (!isResume && sensitiveFindings.length > 0) {
      const ok = await askConfirm(
        'هشدار فایل‌های حساس',
        `${sensitiveFindings.length} فایل یا کلید حساس در لیست انتشار وجود دارد (${sensitiveFindings[0].path}). آیا مطمئن هستید که می‌خواهید ادامه دهید؟`
      );
      if (!ok) return;
    }

    if (!isResume) {
      const fresh = createInitialStages();
      fresh['Connecting to GitHub'].status = 'success';
      fresh['Verifying Account'].status = 'success';
      fresh['Reading Source'].status = 'success';
      fresh['Analyzing Project'].status = 'success';
      fresh['Validating Files'].status = sensitiveFindings.length ? 'warning' : 'success';
      setStages(fresh);
      const [, ownerLogin] = form.ownerSelection.split(':');
      deployCtxRef.current = {
        ...createInitialContext(),
        owner: ownerLogin,
        repo: form.repoName.trim(),
        branch: form.branch.trim(),
        tag: form.tag.trim()
      };
      setFinalOutput(null);
    }

    setIsDeploying(true);
    setCanResume(false);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const { ctx, durationMs } = await executeDeployPipeline({
        token: tokenRef.current,
        mode: deployMode,
        form,
        activeFiles,
        ctx: deployCtxRef.current,
        signal: controller.signal,
        callbacks: {
          onStageUpdate: updateStage,
          onProgress: (percent, done, total) => setProgress({ percent: Math.round(percent), done, total }),
          onLog: appendLog,
          onRateLimit: (rem, lim) => setRateLimit(`Limit ${rem}/${lim}`),
          onStageLabel: setStageLabel
        }
      });

      setStageLabel('Completed');
      setPulseState('success');
      setFinalOutput({
        filesCount: activeFiles.length,
        durationMs,
        commitSha: ctx.commitSha,
        repoUrl: ctx.repoUrl,
        branch: ctx.branch,
        tag: ctx.tag,
        releaseUrl: ctx.releaseUrl
      });
      appendLog('انتشار کامل پروژه به پایان رسید', 'success', 'Completed');
      showToast('پروژه در GitHub منتشر شد', 'success');
      loadRemoteWorkflows(ctx.owner, ctx.repo);
    } catch (err) {
      const apiErr = err as GitHubApiError;
      const isAbort = Boolean(apiErr.isAbort);
      setStages((prev) => {
        const copy = { ...prev };
        for (const s of PIPELINE_STAGES) {
          if (copy[s].status === 'running') {
            copy[s] = { ...copy[s], status: isAbort ? 'aborted' : 'error', error: apiErr.message };
          }
        }
        return copy;
      });
      setPulseState('error');
      setStageLabel(isAbort ? 'Aborted' : 'Failed');
      let msg = apiErr.message || 'خطای نامشخص رخ داد';
      if (deployCtxRef.current.repoReady) {
        msg += ` — مخزن (${deployCtxRef.current.owner}/${deployCtxRef.current.repo}) آماده است؛ می‌توانید از «ادامه از مرحله متوقف‌شده» استفاده کنید.`;
        setCanResume(true);
      }
      setDeployError(sanitizeSecret(msg, tokenRef.current));
      appendLog(msg, isAbort ? 'warning' : 'error', 'Pipeline');
      showToast(isAbort ? 'عملیات متوقف شد' : 'عملیات با خطا متوقف شد', isAbort ? 'warning' : 'error');
    } finally {
      setIsDeploying(false);
      abortRef.current = null;
    }
  };

  const handleDispatchWorkflow = async () => {
    if (!selectedWorkflowId || !finalOutput) return;
    const wf = remoteWorkflows.find((w) => String(w.id) === selectedWorkflowId);
    const ok = await askConfirm(
      'تأیید اجرای Workflow',
      `آیا می‌خواهید Workflow «${wf?.name ?? selectedWorkflowId}» را روی شاخه ${finalOutput.branch} اجرا کنید؟`
    );
    if (!ok) return;

    setDispatchingWorkflow(true);
    try {
      await githubRequest(
        `/repos/${encodeURIComponent(deployCtxRef.current.owner)}/${encodeURIComponent(deployCtxRef.current.repo)}/actions/workflows/${encodeURIComponent(selectedWorkflowId)}/dispatches`,
        tokenRef.current,
        { method: 'POST', body: { ref: finalOutput.branch } }
      );
      appendLog(`درخواست اجرای Workflow (${wf?.name ?? selectedWorkflowId}) ارسال شد`, 'success', 'Actions');
      showToast('Workflow اجرا شد. وضعیت ساخت را در Actions ببینید', 'success');
    } catch (err) {
      const msg = (err as Error).message;
      appendLog(`خطا در اجرای Workflow: ${msg}`, 'error', 'Actions');
      showToast(msg, 'error');
    } finally {
      setDispatchingWorkflow(false);
    }
  };

  const copyLink = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      showToast('لینک در حافظه کپی شد', 'success');
    } catch {
      showToast('امکان کپی خودکار وجود نداشت', 'error');
    }
  };

  const filteredInspectorFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    return q ? extractedFiles.filter((f) => f.path.toLowerCase().includes(q)) : extractedFiles;
  }, [extractedFiles, fileQuery]);

  const stageBadge = (status: StageState['status']) => {
    switch (status) {
      case 'running': return { text: 'در حال اجرا', cls: 'tag tag-running' };
      case 'success': return { text: 'موفق', cls: 'tag tag-success' };
      case 'skipped': return { text: 'رد شد', cls: 'tag' };
      case 'warning': return { text: 'هشدار', cls: 'tag tag-warning' };
      case 'error': return { text: 'خطا', cls: 'tag tag-error' };
      case 'aborted': return { text: 'متوقف', cls: 'tag tag-warning' };
      default: return { text: 'در انتظار', cls: 'tag' };
    }
  };

  return (
    <div className="min-h-screen bg-[#141415] text-[#ededed] selection:bg-[#4cc38a]/25">
      {/* Toasts */}
      <div className="fixed top-4 end-4 z-50 flex flex-col gap-2 max-w-sm w-full pointer-events-none">
        {toasts.map((t) => {
          const cls =
            t.type === 'success'
              ? 'border-[rgba(76,195,138,0.35)] text-[#4cc38a]'
              : t.type === 'error'
                ? 'border-[rgba(229,72,77,0.35)] text-[#f39b9e]'
                : t.type === 'warning'
                  ? 'border-[rgba(217,155,38,0.35)] text-[#d99b26]'
                  : 'border-[rgba(237,237,237,0.16)] text-[#ededed]';
          return (
            <div key={t.id} className={`pointer-events-auto border rounded-[10px] bg-[#19191b] px-4 py-3 text-[13px] leading-[1.5] ${cls}`}>
              {t.message}
            </div>
          );
        })}
      </div>

      {/* Confirm Modal */}
      {confirmDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="surface-card max-w-md w-full p-6 space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg surface-raised flex items-center justify-center text-[#a1a1a6] shrink-0">
                <AlertTriangle className="w-4 h-4" strokeWidth={1.5} />
              </div>
              <h3 className="text-[16px] font-semibold text-[#ededed]">{confirmDialog.title}</h3>
            </div>
            <p className="text-[14px] text-[#a1a1a6] leading-[1.7]">{confirmDialog.message}</p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => { confirmDialog.resolve(false); setConfirmDialog(null); }}
              >
                انصراف
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => { confirmDialog.resolve(true); setConfirmDialog(null); }}
              >
                تأیید و اجرا
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Shell */}
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-6 space-y-6">
        {/* Header */}
        <header className="surface-card px-5 sm:px-6 py-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-[10px] surface-raised flex items-center justify-center text-[#ededed] shrink-0">
              <Code2 className="w-5 h-5" strokeWidth={1.5} />
            </div>
            <div>
              <h1 className="text-[18px] sm:text-[20px] font-semibold text-[#ededed] leading-[1.35] text-start">
                <bdi>Miliconfig</bdi> — مرکز هوشمند انتشار در <bdi>GitHub</bdi>
              </h1>
              <p className="text-[13px] text-[#85858b] leading-[1.5] text-start">
                وب‌اپ <bdi>TypeScript PWA</bdi> با تشخیص خودکار پروژه، اسکنر امنیتی و انتشار کامل <bdi>Release</bdi>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="surface-sub px-3 py-2 flex items-center gap-2 text-[13px] text-[#a1a1a6]">
              <ShieldCheck className="w-4 h-4 text-[#85858b] shrink-0" strokeWidth={1.5} />
              <span>پردازش محلی و نگهداری توکن فقط در حافظه موقت</span>
            </div>
            <button type="button" className="btn btn-secondary" onClick={() => setShowGuide((v) => !v)}>
              <BookOpen className="w-4 h-4 text-[#a1a1a6]" strokeWidth={1.5} />
              <span>راهنما</span>
            </button>
          </div>
        </header>

        {/* Guide Panel */}
        {showGuide && (
          <section className="surface-card p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-[rgba(237,237,237,0.08)] pb-3">
              <h2 className="text-[16px] font-semibold text-[#ededed]">راهنمای انتشار خودکار سورس در <bdi>GitHub</bdi></h2>
              <button type="button" className="btn btn-secondary btn-compact" onClick={() => setShowGuide(false)}>بستن</button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-[14px] text-[#a1a1a6] leading-[1.7]">
              <div className="surface-sub p-4 space-y-2">
                <h3 className="text-[14px] font-semibold text-[#ededed]"><span className="mono text-[#85858b] me-1">1.</span>ورود سورس پروژه</h3>
                <p>فایل <bdi>ZIP</bdi>، کل پوشه یا چند فایل تکی را وارد کنید. ابزار به‌صورت خودکار نام مخزن، نسخه، استک فنی و یادداشت‌های <bdi>CHANGELOG</bdi> را استخراج می‌کند.</p>
              </div>
              <div className="surface-sub p-4 space-y-2">
                <h3 className="text-[14px] font-semibold text-[#ededed]"><span className="mono text-[#85858b] me-1">2.</span>اسکن امنیتی و فیلتر</h3>
                <p>پوشه‌های حجیم مثل <bdi className="mono text-[13px] text-[#ededed]">node_modules</bdi> حذف شده و فایل‌های حساس مثل <bdi className="mono text-[13px] text-[#ededed]">.env</bdi> یا کلیدهای خصوصی پیش از انتشار هشدار داده می‌شوند.</p>
              </div>
              <div className="surface-sub p-4 space-y-2">
                <h3 className="text-[14px] font-semibold text-[#ededed]"><span className="mono text-[#85858b] me-1">3.</span>ساخت یا به‌روزرسانی مخزن</h3>
                <p>می‌توانید مخزن جدید بسازید یا نسخه جدید را با حفظ تاریخچه <bdi>Git</bdi> روی مخزن موجود منتشر کرده و <bdi>Actions</bdi> را اجرا کنید.</p>
              </div>
            </div>
          </section>
        )}

        {/* Main 12-col Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Start Column: Source -> Repo -> Release */}
          <div className="lg:col-span-7 space-y-6">
            {/* Card 01: Source Upload & Auto Intelligence */}
            <section className="surface-card p-6 space-y-5">
              <div className="flex items-center justify-between gap-3 border-b border-[rgba(237,237,237,0.08)] pb-3">
                <div className="flex items-center gap-2">
                  <span className="mono text-[13px] text-[#85858b]">01</span>
                  <h2 className="text-[16px] font-semibold text-[#ededed]">ورود سورس پروژه و تشخیص خودکار</h2>
                </div>
                <span className={activeFiles.length > 0 ? 'tag tag-success' : 'tag'}>
                  {extractedFiles.length > 0 ? `${activeFiles.length} فایل آماده` : 'سورس انتخاب نشده'}
                </span>
              </div>

              <div
                className={`dropzone p-6 text-center cursor-pointer space-y-4 ${dragOver ? 'drag-over' : ''}`}
                onClick={() => zipInputRef.current?.click()}
                onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  const files = e.dataTransfer.files;
                  if (!files.length) return;
                  if (files.length === 1 && /\.zip$/i.test(files[0].name)) {
                    void handleIngest('zip', files[0]);
                  } else {
                    void handleIngest('files', files);
                  }
                }}
              >
                <input
                  ref={zipInputRef}
                  type="file"
                  accept=".zip,application/zip,application/x-zip-compressed"
                  className="hidden"
                  onChange={(e) => { if (e.target.files?.[0]) void handleIngest('zip', e.target.files[0]); }}
                />
                <input
                  ref={folderInputRef}
                  type="file"
                  multiple
                  {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
                  className="hidden"
                  onChange={(e) => { if (e.target.files?.length) void handleIngest('folder', e.target.files); }}
                />
                <input
                  ref={multiInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => { if (e.target.files?.length) void handleIngest('files', e.target.files); }}
                />

                <div className="w-10 h-10 mx-auto rounded-lg surface-raised flex items-center justify-center text-[#a1a1a6]">
                  <Upload className="w-5 h-5" strokeWidth={1.5} />
                </div>
                <div className="space-y-1">
                  <p className="text-[14px] font-medium text-[#ededed]">فایل <bdi>ZIP</bdi> یا فایل‌های پروژه را اینجا رها کنید</p>
                  <p className="text-[13px] text-[#85858b]">نام پروژه، نسخه، استک فنی، <bdi>Workflow</bdi>ها و توضیحات <bdi>Release</bdi> خودکار استخراج می‌شوند</p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button type="button" className="btn btn-primary btn-compact" onClick={(e) => { e.stopPropagation(); zipInputRef.current?.click(); }}>
                    انتخاب فایل <bdi>ZIP</bdi>
                  </button>
                  <button type="button" className="btn btn-secondary btn-compact" onClick={(e) => { e.stopPropagation(); folderInputRef.current?.click(); }}>
                    <FolderOpen className="w-4 h-4" strokeWidth={1.5} />
                    <span>انتخاب پوشه پروژه</span>
                  </button>
                  <button type="button" className="btn btn-secondary btn-compact" onClick={(e) => { e.stopPropagation(); multiInputRef.current?.click(); }}>
                    انتخاب فایل‌های تکی
                  </button>
                </div>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 surface-sub p-4">
                <div className="flex flex-col gap-2">
                  <label className="flex items-center gap-2.5 cursor-pointer text-[13px] text-[#a1a1a6]">
                    <input
                      type="checkbox"
                      checked={stripRoot}
                      className="check-input shrink-0"
                      onChange={(e) => {
                        const val = e.target.checked;
                        setStripRoot(val);
                        if (sourceType && rawSource) void handleIngest(sourceType, rawSource, val, excludeBuildArtifacts);
                      }}
                    />
                    <span>حذف خودکار پوشه ریشه اضافی (در صورت وجود پوشه والد مشترک)</span>
                  </label>
                  <label className="flex items-center gap-2.5 cursor-pointer text-[13px] text-[#a1a1a6]">
                    <input
                      type="checkbox"
                      checked={excludeBuildArtifacts}
                      className="check-input shrink-0"
                      onChange={(e) => {
                        const val = e.target.checked;
                        setExcludeBuildArtifacts(val);
                        if (sourceType && rawSource) void handleIngest(sourceType, rawSource, stripRoot, val);
                      }}
                    />
                    <span>حذف خودکار وابستگی‌ها و بیلد (<bdi className="mono text-[12px]">node_modules, .venv, __pycache__, .gradle</bdi>)</span>
                  </label>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <label htmlFor="concurrencySelect" className="text-[13px] text-[#85858b]">همزمانی <bdi>Blob</bdi></label>
                  <select
                    id="concurrencySelect"
                    value={form.concurrency}
                    onChange={(e) => setForm((p) => ({ ...p, concurrency: Number(e.target.value) }))}
                    className="field field-ltr !w-20 !min-h-[32px] !py-1 !px-2 text-[13px]"
                  >
                    <option value={2}>2</option>
                    <option value={4}>4</option>
                    <option value={6}>6</option>
                    <option value={8}>8</option>
                  </select>
                </div>
              </div>

              {detectedMeta && (
                <div className="space-y-4">
                  <div className="surface-raised p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="status-dot success" />
                        <span className="text-[14px] font-semibold text-[#ededed]">پروفایل خودکار پروژه</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="tag tag-success mono-ltr">{detectedMeta.stack}</span>
                        <button
                          type="button"
                          className="btn btn-secondary btn-compact"
                          onClick={() => {
                            applyMetaToForm(detectedMeta, true);
                            showToast('فرم به مقادیر خودکار سورس بازنشانی شد', 'info');
                          }}
                        >
                          <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.5} />
                          <span>بازنشانی خودکار</span>
                        </button>
                      </div>
                    </div>
                    <div className="text-[13px] text-[#a1a1a6]">
                      تشخیص خودکار از: {detectedMeta.sources.join('، ')}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div className="surface-sub p-3 space-y-1">
                      <div className="text-[13px] text-[#85858b]">منبع ورودی</div>
                      <div className="text-[14px] font-medium text-[#ededed] mono-ltr truncate">{sourceName}</div>
                    </div>
                    <div className="surface-sub p-3 space-y-1">
                      <div className="text-[13px] text-[#85858b]">حجم قابل انتشار</div>
                      <div className="text-[14px] font-medium text-[#ededed] mono-ltr">{formatBytes(totalActiveBytes)}</div>
                    </div>
                    <div className="surface-sub p-3 space-y-1">
                      <div className="text-[13px] text-[#85858b]">فایل‌های فعال</div>
                      <div className="text-[14px] font-medium text-[#4cc38a] mono-ltr">{activeFiles.length}</div>
                    </div>
                    <div className="surface-sub p-3 space-y-1">
                      <div className="text-[13px] text-[#85858b]">حذف‌شده</div>
                      <div className="text-[14px] font-medium text-[#a1a1a6] mono-ltr">
                        {excludedEntries.length + (extractedFiles.length - activeFiles.length)}
                      </div>
                    </div>
                  </div>

                  {sensitiveFindings.length > 0 && (
                    <div className="rounded-[10px] border border-[rgba(229,72,77,0.35)] bg-[rgba(229,72,77,0.08)] p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-[14px] font-semibold text-[#f39b9e]">هشدار امنیتی: فایل یا کلید حساس شناسایی شد</div>
                        <button
                          type="button"
                          className="btn btn-danger btn-compact"
                          onClick={() => {
                            const sensPaths = new Set(sensitiveFindings.map((s) => s.path));
                            setExtractedFiles((prev) => prev.map((f) => (sensPaths.has(f.path) ? { ...f, included: false } : f)));
                            appendLog(`${sensPaths.size} فایل حساس غیرفعال شد`, 'success', 'Security');
                            showToast(`${sensPaths.size} فایل حساس از انتشار حذف شد`, 'success');
                          }}
                        >
                          حذف همه موارد حساس از انتشار
                        </button>
                      </div>
                      <div className="space-y-1.5 text-[13px]">
                        {sensitiveFindings.map((item) => (
                          <div key={item.path} className="flex items-center justify-between gap-2 bg-[#141415] border border-[rgba(229,72,77,0.25)] rounded-[8px] px-3 py-1.5">
                            <span className="mono-ltr text-[#ededed] truncate">{item.path}</span>
                            <span className="text-[#f39b9e] shrink-0 text-[12px]">{item.reason}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="surface-sub p-4 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[13px] font-medium text-[#a1a1a6]">ساختار پوشه‌های ریشه</span>
                      <button type="button" className="btn btn-secondary btn-compact" onClick={() => setShowInspector((v) => !v)}>
                        {showInspector ? 'بستن مدیریت فایل‌ها' : 'مدیریت و انتخاب فایل‌ها'}
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {topLevelDirs.length === 0 ? (
                        <span className="text-[13px] text-[#85858b]">فایل‌ها در ریشه مخزن قرار دارند</span>
                      ) : (
                        topLevelDirs.slice(0, 24).map((dir) => (
                          <span key={dir} className="px-2 py-1 rounded-[6px] bg-[#232325] border border-[rgba(237,237,237,0.08)] text-[12px] text-[#ededed] mono-ltr">
                            {dir}/
                          </span>
                        ))
                      )}
                    </div>
                  </div>

                  {showInspector && (
                    <div className="surface-sub p-4 space-y-3">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <input
                          type="text"
                          value={fileQuery}
                          onChange={(e) => setFileQuery(e.target.value)}
                          placeholder="جستجو در مسیر فایل‌ها..."
                          className="field text-[13px] !min-h-[34px] flex-1"
                        />
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            className="btn btn-secondary btn-compact"
                            onClick={() => setExtractedFiles((prev) => prev.map((f) => ({ ...f, included: true })))}
                          >
                            انتخاب همه
                          </button>
                          {oversizedFiles.length > 0 && (
                            <button
                              type="button"
                              className="btn btn-danger btn-compact"
                              onClick={() => setExtractedFiles((prev) => prev.map((f) => (f.size > MAX_GITHUB_FILE_BYTES ? { ...f, included: false } : f)))}
                            >
                              حذف +100MB
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="max-h-56 overflow-y-auto space-y-1 pe-1">
                        {filteredInspectorFiles.slice(0, 200).map((f) => (
                          <label key={f.path} className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[6px] hover:bg-[#19191b] cursor-pointer text-[13px]">
                            <div className="flex items-center gap-2 min-w-0">
                              <input
                                type="checkbox"
                                checked={f.included}
                                className="check-input shrink-0"
                                onChange={(e) => {
                                  const checked = e.target.checked;
                                  setExtractedFiles((prev) => prev.map((item) => (item.path === f.path ? { ...item, included: checked } : item)));
                                }}
                              />
                              <span className={`mono-ltr truncate ${f.included ? 'text-[#ededed]' : 'text-[#85858b] line-through'}`}>
                                {f.path}
                              </span>
                            </div>
                            <span className={`mono-ltr text-[12px] shrink-0 ${f.size > MAX_GITHUB_FILE_BYTES ? 'text-[#f39b9e]' : 'text-[#85858b]'}`}>
                              {formatBytes(f.size)}
                            </span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="surface-sub p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[13px] font-medium text-[#a1a1a6]">فایل‌های <bdi>.github/workflows</bdi></span>
                      <span className="tag mono-ltr">{detectedWorkflows.length} Workflow</span>
                    </div>
                    {detectedWorkflows.length === 0 ? (
                      <div className="text-[13px] text-[#85858b]">فایل Workflow در .github/workflows/ یافت نشد (اختیاری)</div>
                    ) : (
                      <div className="space-y-2 text-[13px]">
                        {detectedWorkflows.map((wf) => (
                          <div key={wf.path} className="flex items-center justify-between gap-2 bg-[#19191b] border border-[rgba(237,237,237,0.08)] rounded-[8px] px-3 py-2">
                            <span className="text-[#ededed] mono-ltr truncate">{wf.path}</span>
                            <span className="text-[#85858b] shrink-0">{wf.platforms.length ? wf.platforms.join(', ') : wf.name}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {(oversizedFiles.length > 0 || largeWarnFiles.length > 0 || duplicateCount > 0 || emptyFilesCount > 0) && (
                    <div className="space-y-2 text-[13px]">
                      {oversizedFiles.length > 0 && (
                        <div className="rounded-[8px] border border-[rgba(229,72,77,0.35)] bg-[rgba(229,72,77,0.1)] text-[#f39b9e] p-3">
                          {oversizedFiles.length} فایل بزرگ‌تر از 100MB است و توسط GitHub مسدود می‌شود.
                        </div>
                      )}
                      {largeWarnFiles.length > 0 && (
                        <div className="rounded-[8px] border border-[rgba(217,155,38,0.35)] bg-[rgba(217,155,38,0.1)] text-[#d99b26] p-3">
                          {largeWarnFiles.length} فایل بین 50MB تا 100MB است.
                        </div>
                      )}
                      {duplicateCount > 0 && (
                        <div className="rounded-[8px] border border-[rgba(217,155,38,0.35)] bg-[rgba(217,155,38,0.1)] text-[#d99b26] p-3">
                          {duplicateCount} مسیر تکراری نادیده گرفته شد.
                        </div>
                      )}
                      {emptyFilesCount > 0 && (
                        <div className="rounded-[8px] border border-[rgba(237,237,237,0.14)] bg-[#232325] text-[#a1a1a6] p-3">
                          {emptyFilesCount} فایل 0 بایتی (مانند .gitkeep) با حفظ ساختار منتقل می‌شود.
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Card 02: GitHub Connection & Repo Config */}
            <section className="surface-card p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[rgba(237,237,237,0.08)] pb-3">
                <div className="flex items-center gap-2">
                  <span className="mono text-[13px] text-[#85858b]">02</span>
                  <h2 className="text-[16px] font-semibold text-[#ededed]">اتصال به <bdi>GitHub</bdi> و تنظیمات مخزن</h2>
                </div>
                <span className={user ? 'tag tag-success' : authError ? 'tag tag-error' : 'tag'}>
                  {user ? 'متصل' : authError ? 'خطای احراز هویت' : 'متصل نشده'}
                </span>
              </div>

              <div className="space-y-2">
                <label htmlFor="tokenInput" className="block text-[14px] font-medium text-[#a1a1a6]">
                  توکن دسترسی شخصی (<bdi>Personal Access Token</bdi>)
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <div className="relative flex-1">
                    <input
                      id="tokenInput"
                      type={showToken ? 'text' : 'password'}
                      value={tokenInput}
                      onChange={(e) => setTokenInput(e.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="ghp_... / github_pat_..."
                      className="field field-ltr pe-10"
                    />
                    <button
                      type="button"
                      title="نمایش یا مخفی کردن توکن"
                      onClick={() => setShowToken((v) => !v)}
                      className="absolute end-2 top-1/2 -translate-y-1/2 text-[#85858b] hover:text-[#ededed] p-1 rounded transition-colors"
                    >
                      {showToken ? <EyeOff className="w-4 h-4" strokeWidth={1.5} /> : <Eye className="w-4 h-4" strokeWidth={1.5} />}
                    </button>
                  </div>
                  <button type="button" className="btn btn-primary shrink-0" disabled={verifyingAuth} onClick={() => void handleVerifyToken()}>
                    <CheckCircle2 className="w-4 h-4" strokeWidth={1.5} />
                    <span>بررسی توکن</span>
                  </button>
                  <button type="button" className="btn btn-secondary shrink-0" disabled={!user} onClick={handleClearToken}>
                    پاک‌سازی
                  </button>
                </div>
              </div>

              {user && (
                <div className="surface-sub p-4 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-lg surface-raised flex items-center justify-center text-[#ededed] text-[13px] mono shrink-0 overflow-hidden">
                      {user.avatar_url.startsWith('https://') ? (
                        <img src={user.avatar_url} alt={user.login} className="w-full h-full object-cover" />
                      ) : (
                        user.login.slice(0, 2).toUpperCase()
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-[14px] font-medium text-[#ededed] mono-ltr truncate">@{user.login}</span>
                        {user.name && <span className="text-[13px] text-[#85858b] truncate">({user.name})</span>}
                      </div>
                      <div className="text-[13px] text-[#85858b] mono-ltr truncate">
                        {scopes.length ? `Scopes: ${scopes.join(', ')}` : 'Fine-grained / Limited Scopes'}
                      </div>
                    </div>
                  </div>
                  {rateLimit && <div className="text-[13px] text-[#a1a1a6] mono-ltr shrink-0">{rateLimit}</div>}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 surface-sub p-3">
                <span className="text-[13px] text-[#a1a1a6]">حالت انتشار مخزن</span>
                <div className="seg-group" role="tablist">
                  <button type="button" className={`seg-btn ${deployMode === 'create' ? 'active' : ''}`} onClick={() => setDeployMode('create')}>
                    ساخت مخزن جدید
                  </button>
                  <button type="button" className={`seg-btn ${deployMode === 'update' ? 'active' : ''}`} onClick={() => setDeployMode('update')}>
                    به‌روزرسانی مخزن موجود
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="ownerSelect" className="block text-[13px] font-medium text-[#a1a1a6]">حساب شخصی یا سازمان</label>
                  <select
                    id="ownerSelect"
                    value={form.ownerSelection}
                    onChange={(e) => setForm((p) => ({ ...p, ownerSelection: e.target.value }))}
                    className="field"
                  >
                    {!user ? (
                      <option value="">ابتدا توکن را بررسی کنید</option>
                    ) : (
                      <>
                        <option value={`user:${user.login}`}>{user.login} (حساب شخصی)</option>
                        {orgs.map((o) => (
                          <option key={o.login} value={`org:${o.login}`}>{o.login} (سازمان)</option>
                        ))}
                      </>
                    )}
                  </select>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="repoNameInput" className="block text-[13px] font-medium text-[#a1a1a6]">نام مخزن (<bdi>Repository</bdi>)</label>
                    {repoHint.text && (
                      <span
                        className={`text-[12px] ${
                          repoHint.tone === 'success'
                            ? 'text-[#4cc38a]'
                            : repoHint.tone === 'warning'
                              ? 'text-[#d99b26]'
                              : repoHint.tone === 'error'
                                ? 'text-[#f39b9e]'
                                : 'text-[#85858b]'
                        }`}
                      >
                        {repoHint.text}
                      </span>
                    )}
                  </div>
                  <input
                    id="repoNameInput"
                    type="text"
                    value={form.repoName}
                    onChange={(e) => updateFormField('repoName', e.target.value)}
                    placeholder="پس از انتخاب سورس خودکار پر می‌شود"
                    className="field field-ltr"
                  />
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <label htmlFor="repoDescInput" className="block text-[13px] font-medium text-[#a1a1a6]">توضیحات مخزن</label>
                  <input
                    id="repoDescInput"
                    type="text"
                    value={form.repoDesc}
                    onChange={(e) => updateFormField('repoDesc', e.target.value)}
                    placeholder="توضیحات خودکار از سورس پروژه خوانده می‌شود"
                    className="field"
                  />
                </div>

                {deployMode === 'create' && (
                  <div className="space-y-1.5">
                    <label htmlFor="visibilitySelect" className="block text-[13px] font-medium text-[#a1a1a6]">سطح دسترسی</label>
                    <select
                      id="visibilitySelect"
                      value={form.visibility}
                      onChange={(e) => setForm((p) => ({ ...p, visibility: e.target.value as 'private' | 'public' }))}
                      className="field"
                    >
                      <option value="private">خصوصی (Private)</option>
                      <option value="public">عمومی (Public)</option>
                    </select>
                  </div>
                )}

                <div className="space-y-1.5">
                  <label htmlFor="branchInput" className="block text-[13px] font-medium text-[#a1a1a6]">شاخه مقصد (<bdi>Branch</bdi>)</label>
                  <input
                    id="branchInput"
                    type="text"
                    value={form.branch}
                    onChange={(e) => updateFormField('branch', e.target.value)}
                    placeholder="main"
                    className="field field-ltr"
                  />
                </div>
              </div>
            </section>

            {/* Card 03: Version & Release */}
            <section className="surface-card p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[rgba(237,237,237,0.08)] pb-3">
                <div className="flex items-center gap-2">
                  <span className="mono text-[13px] text-[#85858b]">03</span>
                  <h2 className="text-[16px] font-semibold text-[#ededed]">نسخه، <bdi>Commit</bdi> و <bdi>Release</bdi></h2>
                </div>
                <label className="flex items-center gap-2 cursor-pointer text-[13px] text-[#a1a1a6]">
                  <input
                    type="checkbox"
                    checked={form.createRelease}
                    onChange={(e) => setForm((p) => ({ ...p, createRelease: e.target.checked }))}
                    className="check-input"
                  />
                  <span>ساخت <bdi>Tag</bdi> و <bdi>Release</bdi></span>
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="versionInput" className="block text-[13px] font-medium text-[#a1a1a6]">شماره نسخه</label>
                  <input
                    id="versionInput"
                    type="text"
                    disabled={!form.createRelease}
                    value={form.version}
                    onChange={(e) => updateFormField('version', e.target.value)}
                    placeholder="مثلاً 1.0.0"
                    className="field field-ltr"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="tagInput" className="block text-[13px] font-medium text-[#a1a1a6]">نام تگ (<bdi>Tag</bdi>)</label>
                  <input
                    id="tagInput"
                    type="text"
                    disabled={!form.createRelease}
                    value={form.tag}
                    onChange={(e) => updateFormField('tag', e.target.value)}
                    placeholder="مثلاً v1.0.0"
                    className="field field-ltr"
                  />
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <label htmlFor="releaseTitleInput" className="block text-[13px] font-medium text-[#a1a1a6]">عنوان <bdi>Release</bdi></label>
                  <input
                    id="releaseTitleInput"
                    type="text"
                    disabled={!form.createRelease}
                    value={form.releaseTitle}
                    onChange={(e) => updateFormField('releaseTitle', e.target.value)}
                    placeholder="به‌صورت خودکار تنظیم می‌شود"
                    className="field"
                  />
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <label htmlFor="commitMsgInput" className="block text-[13px] font-medium text-[#a1a1a6]">پیام <bdi>Commit</bdi></label>
                  <input
                    id="commitMsgInput"
                    type="text"
                    value={form.commitMsg}
                    onChange={(e) => updateFormField('commitMsg', e.target.value)}
                    placeholder="به‌صورت خودکار تنظیم می‌شود"
                    className="field"
                  />
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <label htmlFor="releaseBodyInput" className="block text-[13px] font-medium text-[#a1a1a6]">توضیحات <bdi>Release</bdi></label>
                  <textarea
                    id="releaseBodyInput"
                    rows={4}
                    disabled={!form.createRelease}
                    value={form.releaseBody}
                    onChange={(e) => updateFormField('releaseBody', e.target.value)}
                    placeholder="به‌صورت خودکار از CHANGELOG.md یا README.md خوانده می‌شود"
                    className="field resize-y"
                  />
                </div>

                <div className={`flex flex-wrap items-center gap-6 sm:col-span-2 pt-1 ${!form.createRelease ? 'opacity-40 pointer-events-none' : ''}`}>
                  <label className="flex items-center gap-2 cursor-pointer text-[14px] text-[#a1a1a6]">
                    <input
                      type="checkbox"
                      checked={form.draftRelease}
                      onChange={(e) => setForm((p) => ({ ...p, draftRelease: e.target.checked }))}
                      className="check-input"
                    />
                    <span>انتشار به‌صورت پیش‌نویس (<bdi>Draft</bdi>)</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer text-[14px] text-[#a1a1a6]">
                    <input
                      type="checkbox"
                      checked={form.preRelease}
                      onChange={(e) => setForm((p) => ({ ...p, preRelease: e.target.checked }))}
                      className="check-input"
                    />
                    <span>نسخه آزمایشی (<bdi>Pre-release</bdi>)</span>
                  </label>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 pt-4 border-t border-[rgba(237,237,237,0.08)]">
                <button type="button" className="btn btn-accent flex-1 sm:flex-none" disabled={isDeploying} onClick={() => void handleDeploy(false)}>
                  <Upload className="w-4 h-4" strokeWidth={1.5} />
                  <span>{deployMode === 'create' ? 'شروع انتشار کامل در GitHub' : 'انتشار نسخه جدید روی مخزن موجود'}</span>
                </button>

                {canResume && !isDeploying && (
                  <>
                    <button type="button" className="btn btn-primary" onClick={() => void handleDeploy(true)}>
                      ادامه از مرحله متوقف‌شده
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        deployCtxRef.current = createInitialContext();
                        setCanResume(false);
                        setDeployError('');
                        setPulseState('idle');
                        setStageLabel('Idle');
                        setStages(createInitialStages());
                        setProgress({ percent: 0, done: 0, total: activeFiles.length });
                        appendLog('وضعیت عملیات بازنشانی شد', 'info', 'Reset');
                      }}
                    >
                      بازنشانی
                    </button>
                  </>
                )}

                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={!isDeploying}
                  onClick={() => {
                    abortRef.current?.abort();
                    appendLog('درخواست توقف عملیات ارسال شد', 'warning', 'Abort');
                  }}
                >
                  <Square className="w-4 h-4" strokeWidth={1.5} />
                  <span>توقف</span>
                </button>
              </div>
            </section>
          </div>

          {/* End Column: Pipeline + Log Console + Final Output */}
          <div className="lg:col-span-5 space-y-6">
            <section className="surface-card p-6 space-y-5">
              <div className="flex items-center justify-between gap-3 border-b border-[rgba(237,237,237,0.08)] pb-3">
                <h2 className="text-[16px] font-semibold text-[#ededed]">خط لوله انتشار</h2>
                <div className="flex items-center gap-2 text-[13px]">
                  <span className={`status-dot ${pulseState !== 'idle' ? pulseState : ''}`} />
                  <span className="text-[#a1a1a6] mono-ltr">{stageLabel}</span>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 text-[13px]">
                  <span className="text-[#a1a1a6] tabular">
                    فایل‌های انجام‌شده: {progress.done} / {progress.total} (باقی‌مانده: {Math.max(0, progress.total - progress.done)})
                  </span>
                  <span className="font-medium text-[#ededed] mono-ltr">{progress.percent}%</span>
                </div>
                <div className="progress-track">
                  <div className="progress-fill" style={{ transform: `scaleX(${progress.percent / 100})` }} />
                </div>
              </div>

              {deployError && (
                <div className="rounded-[10px] border border-[rgba(229,72,77,0.35)] bg-[rgba(229,72,77,0.1)] p-4 space-y-1">
                  <div className="text-[13px] font-semibold text-[#f39b9e]">خطا در اجرای عملیات</div>
                  <p className="text-[13px] text-[#ededed] leading-[1.6] break-words">{deployError}</p>
                </div>
              )}

              <div className="space-y-1.5 max-h-[340px] overflow-y-auto pe-1">
                {PIPELINE_STAGES.map((name, idx) => {
                  const st = stages[name];
                  const badge = stageBadge(st.status);
                  const isRunning = st.status === 'running';
                  return (
                    <div
                      key={name}
                      className={`min-h-[36px] px-3 py-2 rounded-[8px] border flex items-center justify-between gap-2 transition-colors ${
                        isRunning ? 'bg-[#232325] border-[rgba(237,237,237,0.16)]' : 'bg-[#0f0f10] border-[rgba(237,237,237,0.08)]'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-[#85858b] mono-ltr text-[12px] w-5 shrink-0">{String(idx + 1).padStart(2, '0')}</span>
                        <span className={`mono-ltr text-[13px] truncate ${isRunning ? 'text-[#ededed]' : 'text-[#a1a1a6]'}`}>{name}</span>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {st.durationMs > 0 && (
                          <span className="text-[12px] text-[#85858b] mono-ltr">{(st.durationMs / 1000).toFixed(2)}s</span>
                        )}
                        <span className={badge.cls}>{badge.text}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Log Console */}
            <section className="surface-card p-6 space-y-4">
              <div className="flex items-center justify-between gap-3 border-b border-[rgba(237,237,237,0.08)] pb-3">
                <h2 className="text-[16px] font-semibold text-[#ededed]">گزارش زنده عملیات</h2>
                <button type="button" className="btn btn-secondary btn-compact" onClick={() => setLogs([])}>پاک کردن</button>
              </div>
              <div ref={logBoxRef} className="surface-sub p-4 h-60 overflow-y-auto space-y-2 text-[13px] leading-[1.6]">
                {logs.length === 0 ? (
                  <div className="text-[#85858b]">فایل ZIP یا پوشه پروژه را انتخاب کنید تا تحلیل خودکار آغاز شود</div>
                ) : (
                  logs.map((item) => {
                    const color =
                      item.level === 'success'
                        ? 'text-[#4cc38a]'
                        : item.level === 'warning'
                          ? 'text-[#d99b26]'
                          : item.level === 'error'
                            ? 'text-[#f39b9e]'
                            : 'text-[#a1a1a6]';
                    return (
                      <div key={item.id} className={`flex items-start gap-2 ${color}`}>
                        <span className="text-[#85858b] shrink-0 mono-ltr text-[12px] pt-[2px]">{item.time}</span>
                        <span className="break-words flex-1">{item.stage ? `[${item.stage}] ` : ''}{item.message}</span>
                      </div>
                    );
                  })
                )}
              </div>
            </section>

            {/* Final Output */}
            {finalOutput && (
              <section className="surface-card p-6 space-y-4 border-[rgba(76,195,138,0.3)]">
                <div className="flex items-center justify-between gap-3 border-b border-[rgba(237,237,237,0.08)] pb-3">
                  <h2 className="text-[16px] font-semibold text-[#ededed]">گزارش نهایی انتشار</h2>
                  <span className="tag tag-success">تکمیل شده</span>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div className="surface-sub p-3 space-y-1">
                    <div className="text-[13px] text-[#85858b]">فایل‌ها</div>
                    <div className="text-[16px] font-medium text-[#4cc38a] mono-ltr">{finalOutput.filesCount}</div>
                  </div>
                  <div className="surface-sub p-3 space-y-1">
                    <div className="text-[13px] text-[#85858b]">زمان کل</div>
                    <div className="text-[16px] font-medium text-[#ededed] mono-ltr">{(finalOutput.durationMs / 1000).toFixed(1)}s</div>
                  </div>
                  <div className="surface-sub p-3 space-y-1">
                    <div className="text-[13px] text-[#85858b]">Commit</div>
                    <div className="text-[13px] font-medium text-[#ededed] mono-ltr truncate pt-1">{finalOutput.commitSha}</div>
                  </div>
                </div>

                <div className="space-y-2">
                  {[
                    { label: 'مخزن (Repository)', url: finalOutput.repoUrl },
                    { label: 'شاخه (Branch)', url: `${finalOutput.repoUrl}/tree/${encodeURIComponent(finalOutput.branch)}` },
                    ...(finalOutput.releaseUrl
                      ? [
                          { label: 'تگ (Tag)', url: `${finalOutput.repoUrl}/releases/tag/${encodeURIComponent(finalOutput.tag)}` },
                          { label: 'انتشار (Release)', url: finalOutput.releaseUrl }
                        ]
                      : []),
                    { label: 'عملیات (Actions)', url: `${finalOutput.repoUrl}/actions` }
                  ].map((item) => (
                    <div key={item.label} className="surface-sub p-3 flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="text-[12px] text-[#85858b]">{item.label}</div>
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[13px] text-[#ededed] hover:text-[#4cc38a] underline decoration-[rgba(237,237,237,0.25)] underline-offset-4 mono-ltr block truncate"
                        >
                          {item.url}
                        </a>
                      </div>
                      <button type="button" className="btn btn-secondary btn-compact shrink-0" onClick={() => void copyLink(item.url)}>
                        <Copy className="w-3.5 h-3.5" strokeWidth={1.5} />
                        <span>کپی</span>
                      </button>
                    </div>
                  ))}
                </div>

                <div className="surface-sub p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[14px] font-semibold text-[#ededed]">اجرای دستی <bdi>GitHub Actions</bdi></h3>
                    <button
                      type="button"
                      className="btn btn-secondary btn-compact"
                      disabled={loadingWorkflows}
                      onClick={() => void loadRemoteWorkflows(deployCtxRef.current.owner, deployCtxRef.current.repo)}
                    >
                      <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.5} />
                      <span>بارگذاری لیست</span>
                    </button>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <select
                      value={selectedWorkflowId}
                      onChange={(e) => setSelectedWorkflowId(e.target.value)}
                      className="field field-ltr text-[13px] flex-1"
                    >
                      {remoteWorkflows.length === 0 ? (
                        <option value="">{loadingWorkflows ? 'در حال دریافت...' : 'هیچ Workflow فعالی یافت نشد'}</option>
                      ) : (
                        remoteWorkflows.map((wf) => (
                          <option key={wf.id} value={String(wf.id)}>{wf.name} ({wf.path})</option>
                        ))
                      )}
                    </select>
                    <button
                      type="button"
                      className="btn btn-primary shrink-0"
                      disabled={!selectedWorkflowId || dispatchingWorkflow}
                      onClick={() => void handleDispatchWorkflow()}
                    >
                      <Play className="w-4 h-4" strokeWidth={1.5} />
                      <span>اجرای <bdi>Workflow</bdi></span>
                    </button>
                  </div>
                </div>
              </section>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
