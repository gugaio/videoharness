import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CaptureStatus,
  MockStream,
  ProtectionMode,
  ProxyRequest,
  ProxyRequestFilters,
  RequestCMCD,
  StreamFormat,
  StreamMode,
  TrackSelection,
} from "../domain/streams.js";
import type { PlaybackEvent, PlaybackSession } from "../domain/playback.js";
import { MOCK_PRESETS } from "./presets.js";

export type StoredStreamRow = {
  id: string;
  owner_id: string;
  label: string;
  original_url: string;
  active_preset: string;
  format: StreamFormat;
  protection_mode: ProtectionMode;
  track_selection: TrackSelection;
  mode: StreamMode;
  capture_status: CaptureStatus;
  capture_progress: number;
  requested_duration_seconds: number;
  duration_seconds: number | null;
  total_bytes: number;
  resource_count: number;
  video_track_count: number;
  audio_track_count: number;
  subtitle_track_count: number;
  source_live: number;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
};

export type StoredSessionRow = {
  id: string;
  owner_id: string;
  workspace_slug: string;
  stream_id: string;
  cmcd_session_id: string;
  ingest_token: string;
  initial_preset: string;
  content_id: string | null;
  allowed_origin: string | null;
  observer_connected: number;
  started_at_ms: number;
  last_seen_at_ms: number;
  created_at_ms: number;
};

export class StreamStore {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly storageDir: string | null;
  private readonly memoryResources = new Map<string, { contentType: string; body: Buffer }>();

  constructor(database: string | DatabaseSync, storageDir?: string) {
    if (typeof database === "string") {
      if (database !== ":memory:") mkdirSync(dirname(database), { recursive: true });
      this.db = new DatabaseSync(database);
      this.ownsDb = true;
      this.storageDir = storageDir ?? (database !== ":memory:" ? join(dirname(database), "streams") : null);
    } else {
      this.db = database;
      this.ownsDb = false;
      this.storageDir = storageDir ?? null;
    }

    if (this.storageDir) {
      mkdirSync(this.storageDir, { recursive: true });
    }

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS mock_workspaces (
        owner_id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mock_streams (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        label TEXT NOT NULL,
        original_url TEXT NOT NULL,
        active_preset TEXT NOT NULL,
        format TEXT NOT NULL,
        protection_mode TEXT NOT NULL,
        track_selection TEXT NOT NULL,
        mode TEXT NOT NULL,
        capture_status TEXT NOT NULL,
        capture_progress INTEGER NOT NULL DEFAULT 0,
        requested_duration_seconds INTEGER NOT NULL DEFAULT 30,
        duration_seconds REAL,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        resource_count INTEGER NOT NULL DEFAULT 0,
        video_track_count INTEGER NOT NULL DEFAULT 0,
        audio_track_count INTEGER NOT NULL DEFAULT 0,
        subtitle_track_count INTEGER NOT NULL DEFAULT 0,
        source_live INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mock_streams_owner ON mock_streams(owner_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS mock_resource_meta (
        stream_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        content_type TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        PRIMARY KEY (stream_id, rel_path)
      );
      CREATE TABLE IF NOT EXISTS mock_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_slug TEXT NOT NULL,
        stream_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        kind TEXT NOT NULL,
        target_url TEXT NOT NULL,
        status INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        client_ip TEXT NOT NULL,
        active_preset TEXT NOT NULL,
        range_result TEXT NOT NULL,
        started_at_ms INTEGER NOT NULL,
        completed_at_ms INTEGER NOT NULL,
        client_range TEXT,
        content_range TEXT,
        intervention TEXT,
        added_latency_ms INTEGER,
        injected_status INTEGER,
        cmcd_session_id TEXT,
        cmcd_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mock_requests_ws ON mock_requests(workspace_slug, id DESC);
      CREATE INDEX IF NOT EXISTS mock_requests_cmcd ON mock_requests(cmcd_session_id, started_at_ms ASC);
      CREATE TABLE IF NOT EXISTS mock_playback_sessions (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        workspace_slug TEXT NOT NULL,
        stream_id TEXT NOT NULL,
        cmcd_session_id TEXT NOT NULL,
        ingest_token TEXT NOT NULL UNIQUE,
        initial_preset TEXT NOT NULL,
        content_id TEXT,
        allowed_origin TEXT,
        observer_connected INTEGER NOT NULL DEFAULT 0,
        started_at_ms INTEGER NOT NULL,
        last_seen_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mock_sessions_owner ON mock_playback_sessions(owner_id, created_at_ms DESC);
      CREATE TABLE IF NOT EXISTS mock_playback_events (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        sequence_number INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        wall_time_ms INTEGER NOT NULL,
        monotonic_ms REAL NOT NULL,
        media_time_ms INTEGER,
        buffer_ahead_ms INTEGER,
        bitrate_kbps INTEGER,
        throughput_kbps INTEGER,
        payload_json TEXT
      );
      CREATE INDEX IF NOT EXISTS mock_events_session ON mock_playback_events(session_id, wall_time_ms ASC, sequence_number ASC);
    `);
  }

  getOrCreateWorkspaceSlug(ownerId: string): string {
    const existing = this.db.prepare("SELECT slug FROM mock_workspaces WHERE owner_id = ?").get(ownerId) as
      | { slug: string }
      | undefined;
    if (existing) return existing.slug;
    const slug = randomBytes(6).toString("hex");
    this.db
      .prepare("INSERT INTO mock_workspaces (owner_id, slug, created_at) VALUES (?, ?, ?)")
      .run(ownerId, slug, new Date().toISOString());
    return slug;
  }

  getOwnerByWorkspaceSlug(slug: string): string | undefined {
    const row = this.db.prepare("SELECT owner_id FROM mock_workspaces WHERE slug = ?").get(slug) as
      | { owner_id: string }
      | undefined;
    return row?.owner_id;
  }

  getStoredBytesForOwner(ownerId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(total_bytes), 0) AS total FROM mock_streams WHERE owner_id = ?")
      .get(ownerId) as { total: number };
    return row.total;
  }

  createStream(row: StoredStreamRow): void {
    this.db.prepare(`
      INSERT INTO mock_streams (
        id, owner_id, label, original_url, active_preset, format, protection_mode,
        track_selection, mode, capture_status, capture_progress, requested_duration_seconds,
        duration_seconds, total_bytes, resource_count, video_track_count, audio_track_count,
        subtitle_track_count, source_live, error_code, error_message, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id,
      row.owner_id,
      row.label,
      row.original_url,
      row.active_preset,
      row.format,
      row.protection_mode,
      row.track_selection,
      row.mode,
      row.capture_status,
      row.capture_progress,
      row.requested_duration_seconds,
      row.duration_seconds,
      row.total_bytes,
      row.resource_count,
      row.video_track_count,
      row.audio_track_count,
      row.subtitle_track_count,
      row.source_live,
      row.error_code,
      row.error_message,
      row.created_at,
      row.updated_at,
    );
  }

  updateStream(id: string, patch: Partial<StoredStreamRow>): void {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return;
    const sets = entries.map(([k]) => `${k} = ?`).join(", ");
    const values = entries.map(([, v]) => v as string | number | null);
    this.db.prepare(`UPDATE mock_streams SET ${sets}, updated_at = ? WHERE id = ?`).run(
      ...values,
      new Date().toISOString(),
      id,
    );
  }

  listStreams(ownerId: string): StoredStreamRow[] {
    return this.db
      .prepare("SELECT * FROM mock_streams WHERE owner_id = ? ORDER BY created_at DESC")
      .all(ownerId) as StoredStreamRow[];
  }

  getStream(id: string): StoredStreamRow | undefined {
    return this.db.prepare("SELECT * FROM mock_streams WHERE id = ?").get(id) as StoredStreamRow | undefined;
  }

  getOwnedStream(ownerId: string, id: string): StoredStreamRow | undefined {
    return this.db
      .prepare("SELECT * FROM mock_streams WHERE owner_id = ? AND id = ?")
      .get(ownerId, id) as StoredStreamRow | undefined;
  }

  deleteStream(ownerId: string, id: string): boolean {
    const res = this.db.prepare("DELETE FROM mock_streams WHERE owner_id = ? AND id = ?").run(ownerId, id);
    if (Number(res.changes) === 0) return false;
    this.db.prepare("DELETE FROM mock_resource_meta WHERE stream_id = ?").run(id);
    if (this.storageDir) {
      rmSync(join(this.storageDir, id), { recursive: true, force: true });
    }
    for (const key of this.memoryResources.keys()) {
      if (key.startsWith(`${id}/`)) this.memoryResources.delete(key);
    }
    return true;
  }

  saveResource(streamId: string, relPath: string, contentType: string, body: Buffer): void {
    const clean = relPath.replace(/^\/+/, "");
    this.db
      .prepare("INSERT OR REPLACE INTO mock_resource_meta (stream_id, rel_path, content_type, byte_size) VALUES (?, ?, ?, ?)")
      .run(streamId, clean, contentType, body.byteLength);
    if (this.storageDir) {
      const target = resolve(this.storageDir, streamId, clean);
      const root = resolve(this.storageDir, streamId);
      if (!target.startsWith(root + sep)) return;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    } else {
      this.memoryResources.set(`${streamId}/${clean}`, { contentType, body });
    }
  }

  readResource(streamId: string, relPath: string): { contentType: string; body: Buffer } | undefined {
    const clean = relPath.replace(/^\/+/, "");
    const meta = this.db
      .prepare("SELECT content_type FROM mock_resource_meta WHERE stream_id = ? AND rel_path = ?")
      .get(streamId, clean) as { content_type: string } | undefined;
    if (!meta) return undefined;
    if (this.storageDir) {
      const root = resolve(this.storageDir, streamId);
      const target = resolve(root, clean);
      if (!target.startsWith(root + sep) || !existsSync(target)) return undefined;
      return { contentType: meta.content_type, body: readFileSync(target) };
    }
    return this.memoryResources.get(`${streamId}/${clean}`);
  }

  recordRequest(entry: {
    workspaceSlug: string;
    streamId: string;
    mode: "proxy" | "clone";
    kind: ProxyRequest["kind"];
    targetUrl: string;
    status: number;
    durationMs: number;
    bytes: number;
    clientIp: string;
    activePreset: string;
    rangeResult: ProxyRequest["range_result"];
    startedAtMs: number;
    completedAtMs: number;
    clientRange?: string;
    contentRange?: string;
    intervention?: string;
    addedLatencyMs?: number;
    injectedStatus?: number;
    cmcd?: RequestCMCD;
  }): number {
    const now = new Date().toISOString();
    const res = this.db.prepare(`
      INSERT INTO mock_requests (
        workspace_slug, stream_id, mode, kind, target_url, status, duration_ms, bytes,
        client_ip, active_preset, range_result, started_at_ms, completed_at_ms,
        client_range, content_range, intervention, added_latency_ms, injected_status,
        cmcd_session_id, cmcd_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.workspaceSlug,
      entry.streamId,
      entry.mode,
      entry.kind,
      entry.targetUrl,
      entry.status,
      entry.durationMs,
      entry.bytes,
      entry.clientIp,
      entry.activePreset,
      entry.rangeResult,
      entry.startedAtMs,
      entry.completedAtMs,
      entry.clientRange ?? null,
      entry.contentRange ?? null,
      entry.intervention ?? null,
      entry.addedLatencyMs ?? null,
      entry.injectedStatus ?? null,
      entry.cmcd?.sid ?? null,
      entry.cmcd ? JSON.stringify(entry.cmcd) : null,
      now,
    );
    return Number(res.lastInsertRowid);
  }

  listRequests(workspaceSlug: string, filters: ProxyRequestFilters): ProxyRequest[] {
    const clauses = ["workspace_slug = ?", "mode = ?"];
    const params: Array<string> = [workspaceSlug, filters.mode];
    if (filters.streamId) {
      clauses.push("stream_id = ?");
      params.push(filters.streamId);
    }
    if (filters.preset) {
      clauses.push("active_preset = ?");
      params.push(filters.preset);
    }
    const rows = this.db
      .prepare(`SELECT * FROM mock_requests WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT 200`)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((row) => this.mapRequestRow(row));
  }

  listRequestsByCmcdSession(cmcdSessionId: string): ProxyRequest[] {
    const rows = this.db
      .prepare("SELECT * FROM mock_requests WHERE cmcd_session_id = ? ORDER BY started_at_ms ASC LIMIT 500")
      .all(cmcdSessionId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRequestRow(row));
  }

  clearRequests(workspaceSlug: string, filters: ProxyRequestFilters): void {
    const clauses = ["workspace_slug = ?", "mode = ?"];
    const params: Array<string> = [workspaceSlug, filters.mode];
    if (filters.streamId) {
      clauses.push("stream_id = ?");
      params.push(filters.streamId);
    }
    this.db.prepare(`DELETE FROM mock_requests WHERE ${clauses.join(" AND ")}`).run(...params);
  }

  createPlaybackSession(row: StoredSessionRow): void {
    this.db.prepare(`
      INSERT INTO mock_playback_sessions (
        id, owner_id, workspace_slug, stream_id, cmcd_session_id, ingest_token,
        initial_preset, content_id, allowed_origin, observer_connected,
        started_at_ms, last_seen_at_ms, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id,
      row.owner_id,
      row.workspace_slug,
      row.stream_id,
      row.cmcd_session_id,
      row.ingest_token,
      row.initial_preset,
      row.content_id,
      row.allowed_origin,
      row.observer_connected,
      row.started_at_ms,
      row.last_seen_at_ms,
      row.created_at_ms,
    );
  }

  getPlaybackSessionById(ownerId: string, id: string): StoredSessionRow | undefined {
    return this.db
      .prepare("SELECT * FROM mock_playback_sessions WHERE owner_id = ? AND id = ?")
      .get(ownerId, id) as StoredSessionRow | undefined;
  }

  getPlaybackSessionByIngestToken(token: string): StoredSessionRow | undefined {
    return this.db
      .prepare("SELECT * FROM mock_playback_sessions WHERE ingest_token = ?")
      .get(token) as StoredSessionRow | undefined;
  }

  listPlaybackSessions(ownerId: string, streamId?: string, preset?: string): StoredSessionRow[] {
    const clauses = ["owner_id = ?"];
    const params: string[] = [ownerId];
    if (streamId) {
      clauses.push("stream_id = ?");
      params.push(streamId);
    }
    if (preset) {
      clauses.push("initial_preset = ?");
      params.push(preset);
    }
    return this.db
      .prepare(`SELECT * FROM mock_playback_sessions WHERE ${clauses.join(" AND ")} ORDER BY created_at_ms DESC LIMIT 50`)
      .all(...params) as StoredSessionRow[];
  }

  appendPlaybackEvents(sessionId: string, events: PlaybackEvent[]): void {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO mock_playback_events (
        id, session_id, sequence_number, event_type, wall_time_ms, monotonic_ms,
        media_time_ms, buffer_ahead_ms, bitrate_kbps, throughput_kbps, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let latestWall = Date.now();
    for (const ev of events) {
      stmt.run(
        ev.id,
        sessionId,
        ev.sequence_number,
        ev.event_type,
        ev.wall_time_ms,
        ev.monotonic_ms,
        ev.media_time_ms ?? null,
        ev.buffer_ahead_ms ?? null,
        ev.bitrate_kbps ?? null,
        ev.throughput_kbps ?? null,
        ev.payload_json ?? null,
      );
      if (ev.wall_time_ms > latestWall) latestWall = ev.wall_time_ms;
    }
    this.db
      .prepare("UPDATE mock_playback_sessions SET observer_connected = 1, last_seen_at_ms = ? WHERE id = ?")
      .run(latestWall, sessionId);
  }

  listPlaybackEvents(sessionId: string): PlaybackEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM mock_playback_events WHERE session_id = ? ORDER BY wall_time_ms ASC, sequence_number ASC LIMIT 1000")
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sequence_number: Number(r.sequence_number),
      event_type: String(r.event_type),
      wall_time_ms: Number(r.wall_time_ms),
      monotonic_ms: Number(r.monotonic_ms),
      ...(r.media_time_ms != null ? { media_time_ms: Number(r.media_time_ms) } : {}),
      ...(r.buffer_ahead_ms != null ? { buffer_ahead_ms: Number(r.buffer_ahead_ms) } : {}),
      ...(r.bitrate_kbps != null ? { bitrate_kbps: Number(r.bitrate_kbps) } : {}),
      ...(r.throughput_kbps != null ? { throughput_kbps: Number(r.throughput_kbps) } : {}),
      ...(typeof r.payload_json === "string" ? { payload_json: r.payload_json } : {}),
    }));
  }

  toMockStream(row: StoredStreamRow, publicBaseUrl: string): MockStream {
    const manifestName = row.format === "dash" ? "manifest.mpd" : "master.m3u8";
    const proxyPath = `/mock/s/${row.id}/${manifestName}`;
    const base = publicBaseUrl.replace(/\/+$/, "");
    return {
      id: row.id,
      label: row.label,
      original_url: row.original_url,
      proxy_path: proxyPath,
      playback_url: `${base}${proxyPath}`,
      active_preset: row.active_preset,
      format: row.format,
      protection_mode: row.protection_mode,
      track_selection: row.track_selection,
      capture_progress: row.capture_progress,
      video_track_count: row.video_track_count,
      audio_track_count: row.audio_track_count,
      subtitle_track_count: row.subtitle_track_count,
      source_live: row.source_live === 1,
      mode: row.mode,
      capture_status: row.capture_status,
      requested_duration_seconds: row.requested_duration_seconds,
      created_at: row.created_at,
      updated_at: row.updated_at,
      presets: MOCK_PRESETS,
      owner_id: row.owner_id,
      ...(row.duration_seconds !== null ? { duration_seconds: row.duration_seconds } : {}),
      total_bytes: row.total_bytes,
      resource_count: row.resource_count,
      ...(row.error_code ? { error_code: row.error_code } : {}),
      ...(row.error_message ? { error_message: row.error_message } : {}),
    };
  }

  toPlaybackSession(row: StoredSessionRow): PlaybackSession {
    return {
      id: row.id,
      workspace_slug: row.workspace_slug,
      stream_id: row.stream_id,
      cmcd_session_id: row.cmcd_session_id,
      cmcd_version: 1,
      initial_preset: row.initial_preset,
      observer_connected: row.observer_connected === 1,
      started_at_ms: row.started_at_ms,
      last_seen_at_ms: row.last_seen_at_ms,
      created_at_ms: row.created_at_ms,
      ...(row.content_id ? { content_id: row.content_id } : {}),
    };
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }

  private mapRequestRow(row: Record<string, unknown>): ProxyRequest {
    let cmcd: RequestCMCD | undefined;
    if (typeof row.cmcd_json === "string") {
      try {
        cmcd = JSON.parse(row.cmcd_json) as RequestCMCD;
      } catch {
        cmcd = undefined;
      }
    }
    const createdAt = String(row.created_at);
    return {
      id: Number(row.id),
      workspace_slug: String(row.workspace_slug),
      stream_id: String(row.stream_id),
      kind: row.kind as ProxyRequest["kind"],
      target_url: String(row.target_url),
      status: Number(row.status),
      duration_ms: Number(row.duration_ms),
      bytes: Number(row.bytes),
      client_ip: String(row.client_ip),
      active_preset: String(row.active_preset),
      range_result: row.range_result as ProxyRequest["range_result"],
      started_at_ms: Number(row.started_at_ms),
      completed_at_ms: Number(row.completed_at_ms),
      hit_count: 1,
      first_seen_at: createdAt,
      last_seen_at: createdAt,
      ...(typeof row.client_range === "string" ? { client_range: row.client_range } : {}),
      ...(typeof row.content_range === "string" ? { content_range: row.content_range } : {}),
      ...(typeof row.intervention === "string" ? { intervention: row.intervention } : {}),
      ...(row.added_latency_ms != null ? { added_latency_ms: Number(row.added_latency_ms) } : {}),
      ...(row.injected_status != null ? { injected_status: Number(row.injected_status) } : {}),
      ...(cmcd ? { cmcd } : {}),
    };
  }
}
