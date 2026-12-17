const GITHUB_API_BASE = 'https://api.github.com';

export interface GitHubApiError extends Error {
  status?: number;
  raw?: unknown;
  retryAfter?: number;
  isAbort?: boolean;
}

export interface GitHubResponse<T = unknown> {
  data: T;
  headers: Headers;
  status: number;
}

export function sanitizeSecret(str: string, token: string): string {
  const s = String(str ?? '');
  if (token && token.length >= 6) {
    return s.split(token).join('***REDACTED***');
  }
  return s;
}

export function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('عملیات توسط کاربر متوقف شد'), { isAbort: true }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(Object.assign(new Error('عملیات توسط کاربر متوقف شد'), { isAbort: true }));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function translateGitHubError(
  status: number,
  data: Record<string, unknown> | null,
  headers: Headers | null,
  token = ''
): string {
  const rawMsg = data && typeof data.message === 'string' ? data.message : '';
  const errorsList =
    data && Array.isArray(data.errors)
      ? data.errors
          .map((e) => (typeof e === 'string' ? e : ((e as Record<string, string>)?.message || (e as Record<string, string>)?.code || '')))
          .filter(Boolean)
      : [];
  const combinedMsg = [rawMsg, ...errorsList].filter(Boolean).join(' — ');
  const lower = combinedMsg.toLowerCase();

  if (status === 401) return 'توکن نامعتبر یا منقضی شده است (401 Unauthorized)';
  if (status === 403) {
    const remaining = headers?.get('x-ratelimit-remaining');
    const reset = headers?.get('x-ratelimit-reset');
    if (remaining === '0' || lower.includes('rate limit')) {
      const resetTime = reset ? new Date(Number(reset) * 1000).toLocaleTimeString('en-GB', { hour12: false }) : 'دقایقی دیگر';
      return `محدودیت نرخ درخواست GitHub تکمیل شده است. زمان بازنشانی: ${resetTime}`;
    }
    if (lower.includes('resource not accessible by personal access token')) {
      return 'توکن Fine-grained مجوز کافی ندارد (403). از Tokens (classic) با دسترسی repo و workflow استفاده کنید';
    }
    return `دسترسی کافی وجود ندارد (403): ${sanitizeSecret(combinedMsg || 'مجوزهای توکن را بررسی کنید', token)}`;
  }
  if (status === 404) return `منبع درخواستی در GitHub یافت نشد (404): ${sanitizeSecret(combinedMsg, token)}`;
  if (status === 409) return `تعارض در وضعیت مخزن (409): ${sanitizeSecret(combinedMsg, token)}`;
  if (status === 422) {
    if (lower.includes('name already exists')) {
      return 'مخزنی با این نام از قبل وجود دارد (422). حالت «به‌روزرسانی مخزن موجود» را انتخاب یا نام مخزن را تغییر دهید';
    }
    if (lower.includes('reference already exists')) {
      return 'این تگ یا شاخه از قبل در مخزن وجود دارد (422). شماره نسخه/تگ را تغییر دهید';
    }
    return `داده‌های ارسالی نامعتبر است (422): ${sanitizeSecret(combinedMsg, token)}`;
  }
  if (status === 429) return 'تعداد درخواست‌های همزمان بیش از حد مجاز است (429). کمی صبر کرده و ادامه دهید';
  return `خطای GitHub API (کد ${status}): ${sanitizeSecret(combinedMsg || 'پاسخ نامشخص', token)}`;
}

export async function githubRequest<T = Record<string, unknown>>(
  path: string,
  token: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  signal?: AbortSignal | null,
  onRateLimit?: (remaining: string, limit: string) => void,
  fetchImpl: typeof fetch = fetch
): Promise<GitHubResponse<T>> {
  if (!token) throw new Error('توکن GitHub وارد نشده است');
  const url = path.startsWith('https://') ? path : `${GITHUB_API_BASE}${path}`;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    ...(options.headers ?? {})
  };
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: options.method ?? 'GET',
      headers,
      body: options.body ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body)) : undefined,
      signal: signal ?? undefined
    });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') {
      throw Object.assign(new Error('عملیات توسط کاربر متوقف شد'), { isAbort: true });
    }
    throw new Error(`خطای شبکه هنگام اتصال به GitHub (${sanitizeSecret((err as Error)?.message ?? 'NetworkError', token)})`);
  }

  const rem = response.headers?.get('x-ratelimit-remaining');
  const lim = response.headers?.get('x-ratelimit-limit');
  if (rem !== null && rem !== undefined && lim !== null && lim !== undefined && onRateLimit) {
    onRateLimit(rem, lim);
  }

  let data: unknown = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text };
    }
  }

  if (!response.ok) {
    const msg = translateGitHubError(response.status, data as Record<string, unknown> | null, response.headers, token);
    const apiErr: GitHubApiError = new Error(msg);
    apiErr.status = response.status;
    apiErr.raw = data;
    apiErr.retryAfter = Number(response.headers?.get('retry-after')) || 0;
    throw apiErr;
  }

  return { data: data as T, headers: response.headers, status: response.status };
}

export async function githubRequestWithRetry<T = Record<string, unknown>>(
  path: string,
  token: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  signal?: AbortSignal | null,
  callbacks?: {
    onRateLimit?: (remaining: string, limit: string) => void;
    onWaitLog?: (message: string, stageLabel?: string) => void;
  },
  maxRetries = 4,
  fetchImpl: typeof fetch = fetch
): Promise<GitHubResponse<T>> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await githubRequest<T>(path, token, options, signal, callbacks?.onRateLimit, fetchImpl);
    } catch (err) {
      const apiErr = err as GitHubApiError;
      if (apiErr?.isAbort) throw apiErr;
      const rawStr = `${apiErr.message} ${JSON.stringify(apiErr.raw ?? '')}`;
      const isRateLimit = apiErr.status === 429 || (apiErr.status === 403 && /rate limit|secondary/i.test(rawStr));
      const isTransient = (apiErr.status ?? 0) >= 500 || (apiErr.status === 409 && /empty/i.test(rawStr));

      if ((!isRateLimit && !isTransient) || attempt === maxRetries) {
        throw apiErr;
      }

      if (isTransient) {
        const backoffMs = Math.min(8000, 1000 * Math.pow(2, attempt));
        callbacks?.onWaitLog?.(`پاسخ موقت GitHub (${apiErr.status}). تلاش مجدد پس از ${(backoffMs / 1000).toFixed(1)} ثانیه (${attempt + 1}/${maxRetries})`);
        await sleepWithAbort(backoffMs, signal);
        continue;
      }

      const waitSec = (apiErr.retryAfter ?? 0) > 0 ? Math.min(120, apiErr.retryAfter!) : 65;
      callbacks?.onWaitLog?.(`محدودیت نرخ موقت GitHub. انتظار خودکار ${waitSec} ثانیه (${attempt + 1}/${maxRetries})`);
      for (let rem = waitSec; rem > 0; rem -= 5) {
        callbacks?.onWaitLog?.('', `Wait (${rem}s)`);
        await sleepWithAbort(Math.min(5, rem) * 1000, signal);
      }
    }
  }
  throw new Error('خطای غیرمنتظره در تلاش مجدد');
}
