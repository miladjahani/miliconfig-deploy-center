import type { ExtractedFile, SensitiveFinding } from '../types/deploy';

export const MAX_GITHUB_FILE_BYTES = 100 * 1024 * 1024;
export const WARN_GITHUB_FILE_BYTES = 50 * 1024 * 1024;

export const BUILD_ARTIFACT_DIRS = new Set<string>([
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.gradle',
  '.dart_tool',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'target',
  '.pytest_cache',
  '.mypy_cache',
  '.cache'
]);

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

export function tryDecodeUtf8(uint8: Uint8Array, maxBytes = 512 * 1024): string | null {
  if (!uint8 || uint8.byteLength === 0) return '';
  if (uint8.byteLength > maxBytes) return null;
  for (let i = 0; i < uint8.byteLength; i++) {
    if (uint8[i] === 0) return null;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(uint8);
  } catch {
    return null;
  }
}

export function uint8ToBase64(uint8: Uint8Array): string {
  if (!uint8 || uint8.length === 0) return '';
  const CHUNK_SIZE = 0x8000;
  const chunks: string[] = [];
  for (let i = 0; i < uint8.length; i += CHUNK_SIZE) {
    const slice = uint8.subarray(i, i + CHUNK_SIZE);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(''));
}

export function isUnsafePath(rawPath: string): boolean {
  if (!rawPath || typeof rawPath !== 'string') return true;
  if (rawPath.includes('\0')) return true;
  const normalized = rawPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return true;
  const parts = normalized.split('/');
  for (const part of parts) {
    if (part === '..' || part === '.') return true;
  }
  return false;
}

export function shouldExcludeEntry(normalizedPath: string, excludeBuildArtifacts = true): string | null {
  const parts = normalizedPath.split('/');
  if (parts.includes('.git') || parts.includes('__MACOSX')) {
    return 'پوشه غیرضروری (.git یا __MACOSX)';
  }
  const base = parts[parts.length - 1];
  if (base === '.DS_Store' || base === 'Thumbs.db') {
    return `فایل سیستمی (${base})`;
  }
  if (excludeBuildArtifacts) {
    for (const p of parts.slice(0, -1)) {
      if (BUILD_ARTIFACT_DIRS.has(p)) {
        return `پوشه وابستگی/بیلد (${p})`;
      }
    }
  }
  return null;
}

export function scanSensitiveFiles(files: ExtractedFile[]): SensitiveFinding[] {
  const findings: SensitiveFinding[] = [];
  const sensitiveFilePatterns: Array<{ re: RegExp; exclude?: RegExp; reason: string }> = [
    { re: /(^|\/)\.env(\..+)?$/i, exclude: /\.env\.(example|sample|template)$/i, reason: 'فایل متغیرهای محیطی (.env)' },
    { re: /\.(pem|key|p12|pfx|jks|keystore)$/i, reason: 'فایل کلید خصوصی یا گواهی امنیتی' },
    { re: /(^|\/)(id_rsa|id_ed25519|id_dsa)$/i, reason: 'کلید خصوصی SSH' },
    { re: /(^|\/)(serviceAccountKey|firebase-adminsdk.*|credentials)\.json$/i, reason: 'فایل کلید سرویس/احراز هویت' }
  ];
  const secretContentPatterns: Array<{ re: RegExp; reason: string }> = [
    { re: /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/, reason: 'توکن GitHub در متن فایل' },
    { re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/, reason: 'توکن Fine-grained GitHub در متن فایل' },
    { re: /\bsk-[A-Za-z0-9]{32,}\b/, reason: 'کلید API (الگوی sk-...)' },
    { re: /\bAKIA[0-9A-Z]{16}\b/, reason: 'کلید دسترسی AWS در متن فایل' },
    { re: /-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/, reason: 'کلید خصوصی رمزنگاری‌شده در متن فایل' }
  ];

  for (const f of files) {
    let matched: SensitiveFinding | null = null;
    for (const rule of sensitiveFilePatterns) {
      if (rule.re.test(f.path) && !(rule.exclude && rule.exclude.test(f.path))) {
        matched = { path: f.path, reason: rule.reason, type: 'file' };
        break;
      }
    }
    if (!matched && f.size > 0 && f.size <= 256 * 1024) {
      const text = tryDecodeUtf8(f.dataUint8, 256 * 1024);
      if (text) {
        for (const rule of secretContentPatterns) {
          if (rule.re.test(text)) {
            matched = { path: f.path, reason: rule.reason, type: 'content' };
            break;
          }
        }
      }
    }
    if (matched) {
      f.sensitiveReason = matched.reason;
      findings.push(matched);
    } else {
      f.sensitiveReason = '';
    }
  }
  return findings;
}
