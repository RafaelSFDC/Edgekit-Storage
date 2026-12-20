/**
 * Builds a safe RFC 6266 / RFC 5987 Content-Disposition header.
 * Strips control characters, quotes and backslashes from the ASCII fallback
 * so a malicious filename cannot escape the quoted-string or inject parameters.
 */
/** Scrubs credentials that could be embedded in URLs inside log messages. */
export function redactSecrets(text: string): string {
  return text.replace(/([?&](?:token|api_key|apiKey|key|secret|expires)=)[^&\s"']+/gi, '$1[redacted]');
}

export function buildContentDisposition(rawName: string, disposition: 'inline' | 'attachment' = 'attachment'): string {
  const cleaned = (rawName || 'download')
    .replace(/[\r\n"\\]/g, '_')
    // eslint-disable-next-line no-control-regex -- control characters are exactly what we strip here
    .replace(/[\x00-\x1f\x7f]/g, '_')
    .slice(0, 255) || 'download';
  const asciiFallback = cleaned.replace(/[^\x20-\x7E]/g, '_');
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(cleaned)}`;
}
