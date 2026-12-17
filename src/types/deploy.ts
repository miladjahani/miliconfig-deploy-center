export type DeployMode = 'create' | 'update';
export type SourceType = 'zip' | 'folder' | 'files';
export type StageStatus = 'pending' | 'running' | 'success' | 'skipped' | 'warning' | 'error' | 'aborted';
export type LogLevel = 'info' | 'success' | 'warning' | 'error';

export const PIPELINE_STAGES = [
  'Connecting to GitHub',
  'Verifying Account',
  'Reading Source',
  'Analyzing Project',
  'Validating Files',
  'Preparing Repository',
  'Uploading Git Blobs',
  'Creating Git Tree',
  'Creating Commit',
  'Updating Branch',
  'Creating Tag',
  'Creating Release',
  'Completed'
] as const;

export type PipelineStageName = (typeof PIPELINE_STAGES)[number];

export interface ExtractedFile {
  path: string;
  dataUint8: Uint8Array;
  size: number;
  mode: '100644' | '100755';
  included: boolean;
  sensitiveReason: string;
}

export interface ExcludedEntry {
  path: string;
  reason: string;
}

export interface SensitiveFinding {
  path: string;
  reason: string;
  type: 'file' | 'content';
}

export interface DetectedWorkflow {
  path: string;
  name: string;
  hasDispatch: boolean;
  platforms: string[];
}

export interface ProjectMeta {
  repoName: string;
  version: string;
  tag: string;
  releaseTitle: string;
  commitMsg: string;
  description: string;
  releaseBody: string;
  branch: string;
  stack: string;
  sources: string[];
}

export interface StageState {
  status: StageStatus;
  durationMs: number;
  error: string;
}

export interface LogEntry {
  id: string;
  time: string;
  level: LogLevel;
  stage: string;
  message: string;
}

export interface GitHubUser {
  login: string;
  name: string | null;
  avatar_url: string;
}

export interface GitHubOrg {
  login: string;
}

export interface RemoteWorkflow {
  id: number;
  name: string;
  path: string;
}

export interface DeployContext {
  owner: string;
  repo: string;
  branch: string;
  tag: string;
  repoReady: boolean;
  repoUrl: string;
  defaultBranch: string;
  parentCommitSha: string;
  uploadedBlobs: Map<string, string>;
  treeSha: string;
  commitSha: string;
  branchUpdated: boolean;
  tagCreated: boolean;
  releaseUrl: string;
}

export interface DeployFormState {
  ownerSelection: string;
  repoName: string;
  repoDesc: string;
  visibility: 'private' | 'public';
  branch: string;
  createRelease: boolean;
  version: string;
  tag: string;
  releaseTitle: string;
  commitMsg: string;
  releaseBody: string;
  draftRelease: boolean;
  preRelease: boolean;
  concurrency: number;
}
