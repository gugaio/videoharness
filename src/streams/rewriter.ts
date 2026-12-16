function resolveTarget(uri: string, baseUrl: string): string {
  try {
    return new URL(uri, baseUrl).toString();
  } catch {
    return uri;
  }
}

export function buildProxyTargetUrl(proxyPrefix: string, targetUrl: string): string {
  return `${proxyPrefix}?url=${encodeURIComponent(targetUrl)}`;
}

/**
 * Rewrites every URI inside an HLS master or media playlist so playback
 * continues through the local `/mock/p/:slug/:preset` proxy endpoint.
 */
export function rewriteHlsForProxy(text: string, baseUrl: string, proxyPrefix: string): string {
  const lines = text.split(/\r?\n/);
  return lines
    .map((rawLine) => {
      const line = rawLine.trim();
      if (!line) return rawLine;
      if (line.startsWith("#")) {
        return rawLine.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
          const abs = resolveTarget(uri, baseUrl);
          return `URI="${buildProxyTargetUrl(proxyPrefix, abs)}"`;
        });
      }
      const abs = resolveTarget(line, baseUrl);
      return buildProxyTargetUrl(proxyPrefix, abs);
    })
    .join("\n");
}

/**
 * Generates a sliding-window Live HLS playlist from a cloned media playlist.
 */
export function buildLiveHlsWindow(
  mediaPlaylistText: string,
  options: { windowSegments: number; sequence: number; loop: boolean; ended: boolean },
): string {
  const lines = mediaPlaylistText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let targetDuration = 6;
  let mapLine: string | null = null;
  const entries: Array<{ extinf: string; uri: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      const parsed = Number.parseInt(line.slice("#EXT-X-TARGETDURATION:".length), 10);
      if (Number.isFinite(parsed) && parsed > 0) targetDuration = parsed;
    } else if (line.startsWith("#EXT-X-MAP:")) {
      mapLine = line;
    } else if (line.startsWith("#EXTINF:")) {
      const next = lines[i + 1];
      if (next && !next.startsWith("#")) {
        entries.push({ extinf: line, uri: next });
        i++;
      }
    }
  }

  const out: string[] = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    `#EXT-X-MEDIA-SEQUENCE:${options.sequence}`,
  ];
  if (mapLine) out.push(mapLine);

  if (entries.length > 0) {
    const count = Math.max(1, Math.min(options.windowSegments, entries.length));
    for (let i = 0; i < count; i++) {
      const rawIndex = options.sequence + i;
      if (!options.loop && rawIndex >= entries.length) break;
      const item = entries[rawIndex % entries.length]!;
      if (options.loop && rawIndex > 0 && rawIndex % entries.length === 0) {
        out.push("#EXT-X-DISCONTINUITY");
      }
      out.push(item.extinf, item.uri);
    }
  }

  if (options.ended) out.push("#EXT-X-ENDLIST");
  return `${out.join("\n")}\n`;
}
