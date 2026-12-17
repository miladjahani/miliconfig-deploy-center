import JSZip from 'jszip';
import type { ExcludedEntry, ExtractedFile, SourceType } from '../types/deploy';
import { isUnsafePath, shouldExcludeEntry } from './securityScanner';

export interface IngestResult {
  sourceName: string;
  fallbackName: string;
  extractedFiles: ExtractedFile[];
  excludedEntries: ExcludedEntry[];
  duplicatePaths: string[];
  hasSingleRoot: boolean;
  singleRootName: string;
}

interface RawItem {
  norm: string;
  getUint8: () => Promise<Uint8Array>;
  unixPerm: number | null;
}

export async function ingestProjectSource(
  sourceType: SourceType,
  payload: File | FileList | File[],
  options: { stripRoot: boolean; excludeBuildArtifacts: boolean }
): Promise<IngestResult> {
  const rawItems: RawItem[] = [];
  const excludedEntries: ExcludedEntry[] = [];
  let sourceName = '';
  let fallbackName = '';

  if (sourceType === 'zip') {
    const file = payload as File;
    sourceName = file.name;
    fallbackName = file.name;
    const buf = await file.arrayBuffer();
    const zip = await JSZip.loadAsync(buf);

    for (const entry of Object.values(zip.files)) {
      if (entry.dir) continue;
      const norm = entry.name.replace(/\\/g, '/').replace(/\/+/g, '/');
      if (isUnsafePath(norm)) {
        excludedEntries.push({ path: entry.name, reason: 'مسیر ناامن (Path Traversal)' });
        continue;
      }
      const exclReason = shouldExcludeEntry(norm, options.excludeBuildArtifacts);
      if (exclReason) {
        excludedEntries.push({ path: norm, reason: exclReason });
        continue;
      }
      rawItems.push({
        norm,
        getUint8: () => entry.async('uint8array'),
        unixPerm: typeof entry.unixPermissions === 'number' ? entry.unixPermissions : null
      });
    }
  } else {
    const filesArr = Array.from(payload as FileList | File[]);
    const firstRel = (filesArr[0] as File & { webkitRelativePath?: string })?.webkitRelativePath ?? '';
    sourceName = sourceType === 'folder' && firstRel.includes('/')
      ? `${firstRel.split('/')[0]}/`
      : (filesArr.length === 1 ? filesArr[0].name : `${filesArr.length} فایل انتخابی`);
    fallbackName = sourceType === 'folder' && firstRel.includes('/')
      ? firstRel.split('/')[0]
      : (filesArr[0]?.name ?? 'project');

    for (const file of filesArr) {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      const rawPath = rel.replace(/\\/g, '/').replace(/\/+/g, '/');
      if (isUnsafePath(rawPath)) {
        excludedEntries.push({ path: rawPath, reason: 'مسیر ناامن' });
        continue;
      }
      const exclReason = shouldExcludeEntry(rawPath, options.excludeBuildArtifacts);
      if (exclReason) {
        excludedEntries.push({ path: rawPath, reason: exclReason });
        continue;
      }
      rawItems.push({
        norm: rawPath,
        getUint8: async () => new Uint8Array(await file.arrayBuffer()),
        unixPerm: null
      });
    }
  }

  const firstSegments = new Set<string>();
  let allHaveSlash = rawItems.length > 0;
  for (const item of rawItems) {
    const idx = item.norm.indexOf('/');
    if (idx === -1) {
      allHaveSlash = false;
      break;
    }
    firstSegments.add(item.norm.slice(0, idx));
  }
  const hasSingleRoot = allHaveSlash && firstSegments.size === 1;
  const singleRootName = hasSingleRoot ? Array.from(firstSegments)[0] : '';
  const shouldStrip = hasSingleRoot && options.stripRoot;

  const seenPaths = new Set<string>();
  const extractedFiles: ExtractedFile[] = [];
  const duplicatePaths: string[] = [];

  for (const item of rawItems) {
    let finalPath = item.norm;
    if (shouldStrip) {
      finalPath = finalPath.slice(singleRootName.length + 1);
    }
    if (!finalPath || isUnsafePath(finalPath)) continue;
    if (seenPaths.has(finalPath)) {
      duplicatePaths.push(finalPath);
      continue;
    }
    seenPaths.add(finalPath);

    const dataUint8 = await item.getUint8();
    const isExec =
      (item.unixPerm !== null && (item.unixPerm & 0o111) !== 0) ||
      finalPath.endsWith('.sh') ||
      finalPath.endsWith('/gradlew') ||
      finalPath === 'gradlew';

    extractedFiles.push({
      path: finalPath,
      dataUint8,
      size: dataUint8.byteLength,
      mode: isExec ? '100755' : '100644',
      included: true,
      sensitiveReason: ''
    });
  }

  return {
    sourceName,
    fallbackName: singleRootName || fallbackName,
    extractedFiles,
    excludedEntries,
    duplicatePaths,
    hasSingleRoot,
    singleRootName
  };
}
