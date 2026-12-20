import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * Util padrão shadcn (fonte única).
 * Todo `src/` — inclusive `components/ui/*` — deve importar daqui,
 * nunca do pacote `cn` direto, para que customizações de merge
 * se propaguem para o layout inteiro.
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatDate(timestamp: number | string | Date, locale: string = 'pt-BR'): string {
  let val: number | string | Date = timestamp;
  if (typeof val === 'number' && val < 10000000000) {
    // Unix timestamp in seconds (less than 10 billion, year 2286)
    val = val * 1000;
  } else if (typeof val === 'string' && /^\d+$/.test(val) && Number(val) < 10000000000) {
    val = Number(val) * 1000;
  }
  const date = new Date(val);
  return date.toLocaleString(locale === 'pt-BR' ? 'pt-BR' : 'en-US', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatBytes(bytes: number, decimals: number = 2): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

export function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text).then(() => true).catch(() => false);
  } else {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    try {
      const success = document.execCommand('copy');
      document.body.removeChild(textarea);
      return Promise.resolve(success);
    } catch {
      document.body.removeChild(textarea);
      return Promise.resolve(false);
    }
  }
}

/**
 * Returns the URL only when it is http(s), otherwise null.
 * Guards href/src attributes fed by server-provided values.
 */
export function toSafeUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw, window.location.origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Extracts logical folder from a storage key, correctly ignoring 'private/' prefix
 * and temporal YYYY/MM partitions.
 * Format: [private/][folder/][YYYY/MM/][id].[ext]
 */
export function extractFolderFromKey(key: string): string | null {
  let clean = key.replace(/^\/+/, '');
  if (clean.startsWith('private/')) {
    clean = clean.slice('private/'.length);
  }
  const parts = clean.split('/');
  if (parts.length <= 1) return null;
  // If first segment is a 4-digit year (YYYY), it's a date partition, not a user folder
  if (/^\d{4}$/.test(parts[0])) {
    return null;
  }
  return parts[0];
}
