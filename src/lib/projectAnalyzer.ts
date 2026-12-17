import type { DetectedWorkflow, ExtractedFile, ProjectMeta } from '../types/deploy';
import { tryDecodeUtf8 } from './securityScanner';

export function sanitizeRepoName(raw: string): string {
  if (!raw || typeof raw !== 'string') return 'my-project';
  let s = raw.trim();
  if (s.startsWith('@') && s.includes('/')) {
    s = s.split('/').pop() ?? s;
  }
  s = s.replace(/\.(zip|tar\.gz|tgz|html|htm|js|ts|py)$/i, '');
  s = s.replace(/\s*\(\d+\)\s*$/g, '');
  s = s.replace(/[^A-Za-z0-9._-]+/g, '-');
  s = s.replace(/-+/g, '-').replace(/^[.-]+|[.-]+$/g, '');
  if (!s || s === '.' || s === '..') return 'project-source';
  return s.slice(0, 100);
}

export function normalizeVersion(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  let v = raw.trim().replace(/^v/i, '');
  v = v.split('+')[0].trim();
  if (/^\d+\.\d+(\.\d+)?(-[0-9A-Za-z.-]+)?$/.test(v)) return v;
  return '';
}

export function detectWorkflowMetadata(path: string, uint8: Uint8Array): DetectedWorkflow | null {
  const lower = path.toLowerCase();
  if (!lower.startsWith('.github/workflows/') || (!lower.endsWith('.yml') && !lower.endsWith('.yaml'))) {
    return null;
  }
  const content = tryDecodeUtf8(uint8, 128 * 1024) ?? '';
  const nameMatch = content.match(/^name:\s*['"]?([^\r\n'"]+)['"]?/m);
  const name = nameMatch ? nameMatch[1].trim() : (path.split('/').pop() ?? path);
  const hasDispatch = /workflow_dispatch/.test(content);
  const platforms: string[] = [];
  if (/android|apk|gradle/i.test(content + path)) platforms.push('Android');
  if (/flutter/i.test(content + path)) platforms.push('Flutter');
  if (/windows|exe|msix/i.test(content + path)) platforms.push('Windows');
  if (/linux|appimage|deb/i.test(content + path)) platforms.push('Linux');
  if (/cloudflare|wrangler/i.test(content + path)) platforms.push('Cloudflare');
  if (/vercel|netlify|pages/i.test(content + path)) platforms.push('Web Deploy');
  return { path, name, hasDispatch, platforms };
}

function extractFirstChangelogSection(md: string): string {
  if (!md) return '';
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      if (start === -1) start = i;
      else {
        end = i;
        break;
      }
    }
  }
  if (start === -1) return md.trim().slice(0, 1200);
  return lines.slice(start, end).join('\n').trim().slice(0, 1500);
}

function extractReadmeInfo(md: string): { title: string; summary: string } {
  if (!md) return { title: '', summary: '' };
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let title = '';
  let summary = '';
  let inCodeBlock = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock || !line) continue;
    if (!title && /^#\s+/.test(line)) {
      title = line.replace(/^#+\s+/, '').replace(/[`*_~]/g, '').trim();
      continue;
    }
    if (/^(!\[|\[!\[|<|#|---|===|\* |- )/.test(line)) continue;
    if (!summary && line.length >= 12) {
      summary = line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[`*_]/g, '').trim();
      break;
    }
  }
  return { title, summary: summary.slice(0, 240) };
}

export function analyzeProjectFiles(files: ExtractedFile[], fallbackName = ''): ProjectMeta {
  const byLowerPath = new Map<string, ExtractedFile>();
  for (const f of files) {
    byLowerPath.set(f.path.toLowerCase(), f);
  }
  const readText = (path: string): string | null => {
    const f = byLowerPath.get(path.toLowerCase());
    return f ? tryDecodeUtf8(f.dataUint8, 512 * 1024) : null;
  };

  let name = '';
  let version = '';
  let description = '';
  let releaseBody = '';
  let branch = 'main';
  const stacks = new Set<string>();
  const sources: string[] = [];

  const pkgText = readText('package.json');
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText) as Record<string, unknown>;
      if (typeof pkg.name === 'string' && pkg.name && !name) {
        name = pkg.name;
        sources.push('package.json (نام)');
      }
      if (typeof pkg.version === 'string' && pkg.version && !version) {
        version = normalizeVersion(pkg.version);
        if (version) sources.push('package.json (نسخه)');
      }
      if (typeof pkg.description === 'string' && pkg.description && !description) {
        description = pkg.description.trim();
        sources.push('package.json (توضیحات)');
      }
      const deps = {
        ...((pkg.dependencies as Record<string, string>) ?? {}),
        ...((pkg.devDependencies as Record<string, string>) ?? {})
      };
      if (deps.next) stacks.add('Next.js');
      else if (deps.react) stacks.add('React');
      else if (deps.vue) stacks.add('Vue');
      else if (deps.svelte) stacks.add('Svelte');
      if (deps.vite) stacks.add('Vite');
      if (deps.typescript) stacks.add('TypeScript');
      if (deps.tailwindcss) stacks.add('Tailwind');
      if (deps.wrangler || deps['@cloudflare/workers-types']) stacks.add('Cloudflare Workers');
      if (stacks.size === 0) stacks.add('Node.js');
    } catch {
      // ignore invalid JSON
    }
  }

  const pubspecText = readText('pubspec.yaml');
  if (pubspecText) {
    const mName = pubspecText.match(/^name:\s*['"]?([^\r\n'"]+)['"]?/m);
    const mVer = pubspecText.match(/^version:\s*['"]?([^\r\n'"]+)['"]?/m);
    const mDesc = pubspecText.match(/^description:\s*['"]?([^\r\n'"]+)['"]?/m);
    if (mName && !name) { name = mName[1].trim(); sources.push('pubspec.yaml (نام)'); }
    if (mVer && !version) { version = normalizeVersion(mVer[1]); if (version) sources.push('pubspec.yaml (نسخه)'); }
    if (mDesc && !description) { description = mDesc[1].trim(); sources.push('pubspec.yaml (توضیحات)'); }
    stacks.add(/flutter:/m.test(pubspecText) ? 'Flutter' : 'Dart');
  }

  const cargoText = readText('cargo.toml');
  if (cargoText) {
    const pkgSec = cargoText.split(/\[package\]/i)[1] ?? cargoText;
    const mName = pkgSec.match(/^name\s*=\s*"([^"]+)"/m);
    const mVer = pkgSec.match(/^version\s*=\s*"([^"]+)"/m);
    const mDesc = pkgSec.match(/^description\s*=\s*"([^"]+)"/m);
    if (mName && !name) { name = mName[1].trim(); sources.push('Cargo.toml (نام)'); }
    if (mVer && !version) { version = normalizeVersion(mVer[1]); if (version) sources.push('Cargo.toml (نسخه)'); }
    if (mDesc && !description) { description = mDesc[1].trim(); sources.push('Cargo.toml (توضیحات)'); }
    stacks.add('Rust');
  }

  const pyprojText = readText('pyproject.toml');
  if (pyprojText) {
    const mName = pyprojText.match(/^name\s*=\s*["']([^"']+)["']/m);
    const mVer = pyprojText.match(/^version\s*=\s*["']([^"']+)["']/m);
    const mDesc = pyprojText.match(/^description\s*=\s*["']([^"']+)["']/m);
    if (mName && !name) { name = mName[1].trim(); sources.push('pyproject.toml (نام)'); }
    if (mVer && !version) { version = normalizeVersion(mVer[1]); if (version) sources.push('pyproject.toml (نسخه)'); }
    if (mDesc && !description) { description = mDesc[1].trim(); sources.push('pyproject.toml (توضیحات)'); }
    stacks.add('Python');
  } else if (byLowerPath.has('requirements.txt') || byLowerPath.has('setup.py')) {
    stacks.add('Python');
  }

  const gradleFile = files.find((f) => /(^|\/)(app\/)?build\.gradle(\.kts)?$/i.test(f.path));
  if (gradleFile) {
    const gText = tryDecodeUtf8(gradleFile.dataUint8, 256 * 1024) ?? '';
    const mVer = gText.match(/versionName\s*[=]?\s*["']([^"']+)["']/);
    const mAppId = gText.match(/(?:applicationId|namespace)\s*[=]?\s*["']([^"']+)["']/);
    if (mAppId && !name) {
      name = mAppId[1].split('.').pop() ?? mAppId[1];
      sources.push(`${gradleFile.path} (نام)`);
    }
    if (mVer && !version) {
      version = normalizeVersion(mVer[1]);
      if (version) sources.push(`${gradleFile.path} (نسخه)`);
    }
    stacks.add('Android');
  }

  const wranglerText = readText('wrangler.toml') ?? readText('wrangler.jsonc') ?? readText('wrangler.json');
  if (wranglerText) {
    const mName = wranglerText.match(/(?:^|\n)\s*"?name"?\s*[:=]\s*"([^"]+)"/);
    if (mName && !name) { name = mName[1].trim(); sources.push('wrangler.toml (نام)'); }
    stacks.add('Cloudflare Workers');
  }

  const composerText = readText('composer.json');
  if (composerText) {
    try {
      const comp = JSON.parse(composerText) as Record<string, unknown>;
      if (typeof comp.name === 'string' && !name) { name = comp.name.split('/').pop() ?? comp.name; sources.push('composer.json (نام)'); }
      if (typeof comp.version === 'string' && !version) { version = normalizeVersion(comp.version); if (version) sources.push('composer.json (نسخه)'); }
      if (typeof comp.description === 'string' && !description) { description = comp.description.trim(); sources.push('composer.json (توضیحات)'); }
      stacks.add('PHP');
    } catch {
      // ignore invalid JSON
    }
  }

  const goModText = readText('go.mod');
  if (goModText) {
    const mMod = goModText.match(/^module\s+(\S+)/m);
    if (mMod && !name) { name = mMod[1].split('/').pop() ?? mMod[1]; sources.push('go.mod (نام)'); }
    stacks.add('Go');
  }

  const manifestText = readText('manifest.json') ?? readText('public/manifest.json');
  if (manifestText) {
    try {
      const man = JSON.parse(manifestText) as Record<string, unknown>;
      const mName = (typeof man.short_name === 'string' ? man.short_name : '') || (typeof man.name === 'string' ? man.name : '');
      if (mName && !name) { name = mName; sources.push('manifest.json (نام)'); }
      if (typeof man.version === 'string' && !version) { version = normalizeVersion(man.version); if (version) sources.push('manifest.json (نسخه)'); }
      if (typeof man.description === 'string' && !description) { description = man.description.trim(); sources.push('manifest.json (توضیحات)'); }
      stacks.add(man.manifest_version ? 'Extension/PWA' : 'PWA');
    } catch {
      // ignore invalid JSON
    }
  }

  const htmlFile = files.find((f) => /^index\.html?$/i.test(f.path)) ?? files.find((f) => /\.html?$/i.test(f.path));
  if (htmlFile && (!name || !description || stacks.size === 0)) {
    const hText = tryDecodeUtf8(htmlFile.dataUint8, 256 * 1024) ?? '';
    const mTitle = hText.match(/<title[^>]*>([^<]+)<\/title>/i);
    const mMetaDesc = hText.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    if (mTitle && !name) { name = mTitle[1].trim(); sources.push(`${htmlFile.path} (<title>)`); }
    if (mMetaDesc && !description) { description = mMetaDesc[1].trim(); sources.push(`${htmlFile.path} (meta)`); }
    if (stacks.size === 0) stacks.add('HTML/JS');
  }

  const verFileText = readText('version') ?? readText('version.txt');
  if (verFileText && !version) {
    version = normalizeVersion(verFileText.trim().split('\n')[0] ?? '');
    if (version) sources.push('VERSION (نسخه)');
  }

  const readmeText = readText('readme.md') ?? readText('readme.txt');
  if (readmeText) {
    const rInfo = extractReadmeInfo(readmeText);
    if (rInfo.title && !name) { name = rInfo.title; sources.push('README.md (عنوان)'); }
    if (rInfo.summary && !description) { description = rInfo.summary; sources.push('README.md (توضیحات)'); }
  }

  const changelogText = readText('changelog.md') ?? readText('releases.md');
  if (changelogText) {
    releaseBody = extractFirstChangelogSection(changelogText);
    if (releaseBody) sources.push('CHANGELOG.md (یادداشت انتشار)');
  }

  for (const f of files) {
    if (/^\.github\/workflows\/.+\.ya?ml$/i.test(f.path)) {
      const wfText = tryDecodeUtf8(f.dataUint8, 128 * 1024) ?? '';
      const mBranch = wfText.match(/branches:\s*\[\s*['"]?([A-Za-z0-9._/-]+)['"]?/);
      if (mBranch && mBranch[1]) {
        branch = mBranch[1];
        sources.push(`${f.path} (شاخه ${branch})`);
        break;
      }
    }
  }

  const repoName = sanitizeRepoName(name || fallbackName || 'my-project');
  const finalVersion = version || '1.0.0';
  const tag = `v${finalVersion}`;
  const stackList = Array.from(stacks);
  const stackLabel = stackList.length ? stackList.join(' / ') : 'Source Project';
  const finalDesc = description || `${repoName} — ${stackLabel} repository`;
  const releaseTitle = `${repoName} ${tag}`;
  const commitMsg = `Release ${repoName} ${tag}`;
  const finalReleaseBody = releaseBody || `انتشار نسخه ${tag} پروژه ${repoName} (${files.length} فایل — ${stackLabel}).`;

  return {
    repoName,
    version: finalVersion,
    tag,
    releaseTitle,
    commitMsg,
    description: finalDesc,
    releaseBody: finalReleaseBody,
    branch,
    stack: stackLabel,
    sources: sources.length ? sources : ['نام فایل ورودی (پیش‌فرض هوشمند)']
  };
}
