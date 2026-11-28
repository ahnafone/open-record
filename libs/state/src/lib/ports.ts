import { InjectionToken } from '@angular/core';
import type {
  AudioQuality,
  CommandResult,
  DownloadLocation,
  DownloadSite,
  EnrichMatch,
  EnrichQuery,
  SessionClientMessage,
  SessionCommand,
  SessionDevice,
  SessionServerMessage,
  SessionVolumeControl,
  Track,
} from '@open-record/models';
import type { MetadataFetch } from '@open-record/metadata-lookup';
import type { ImportSessionKind } from '@open-record/storage';

/**
 * Ports the app provides through Angular DI. State may not import provider
 * libs, so this mirrors (structurally) the parts of `LocalProvider`
 * (@open-record/providers/local) the stores use. It is optional: without it
 * import and stored cover art are simply unavailable.
 */

export interface LocalImportFailure {
  fileName: string;
  error: unknown;
}

export interface LocalImportResult {
  /** New tracks (not yet persisted; the library store saves them). */
  tracks: Track[];
  failures: LocalImportFailure[];
}

/** Imported-file storage (the `local` music source). */
export abstract class LocalMediaPort {
  /** Open the system picker and copy the chosen files into app storage. */
  abstract pickAndImport(): Promise<LocalImportResult>;
  /** Loadable URL for `coverPath`. Not stable across launches: never persist. */
  abstract artUrl(track: Pick<Track, 'coverPath'>): Promise<string | undefined>;
  /**
   * Delete a track's stored files; resolves to bytes freed. Pass the track
   * (or just its id for `local:` tracks) so files stored under other keys,
   * such as streamed-and-saved `remote:` tracks, are found via `sourceFile`.
   */
  abstract remove(
    track: string | Pick<Track, 'id' | 'sourceFile'>,
  ): Promise<number>;
  /** Delete stored files not belonging to `keepTrackIds`; resolves to bytes freed. */
  abstract cleanup(keepTrackIds: Iterable<string>): Promise<number>;
  abstract usage(): Promise<{ audioBytes: number; artBytes: number }>;
}

/**
 * The self-hosted server (the `remote` music source): search, pasted links and
 * the settings connection check. Mirrors (structurally) `RemoteProvider` from
 * @open-record/providers/remote; the app provides it as
 * `{ provide: RemoteServerPort, useValue: remote }`. Errors are the provider's
 * typed errors (`AuthError`, `NetworkError`, ...); match on `error.name` here
 * since state cannot import them.
 */
export abstract class RemoteServerPort {
  /** Set or clear the server URL + token (throws for a non-http(s) URL). */
  abstract configure(config: { baseUrl: string; token: string } | null): void;
  abstract readonly configured: boolean;
  /** Settings "Test connection": reachable and token accepted (rejects otherwise). */
  abstract testConnection(signal?: AbortSignal): Promise<void>;
  /**
   * Unauthenticated reachability check (`GET /health` + `GET /app-config`).
   * Used when pairing a signed-out phone: the server is reachable even though
   * this device has no account token yet.
   */
  abstract probeServer(signal?: AbortSignal): Promise<void>;
  /** Search one site; results stream on play or save. */
  abstract searchSite(
    query: string,
    site: DownloadSite,
    signal?: AbortSignal,
  ): Promise<Track[]>;
  /** A pasted link as a Track. */
  abstract resolveUrl(url: string, signal?: AbortSignal): Promise<Track>;
  /**
   * Catalogue aliases (other-script/other-language titles and artist names)
   * for import matching. Optional; the remote provider never rejects (empty
   * lists on any failure).
   */
  aliases?(
    query: { artist: string; title: string; isrc?: string },
    signal?: AbortSignal,
  ): Promise<{ titles: string[]; artists: string[] }>;
  /**
   * A public YouTube / YT Music playlist, or one song, as remote Tracks (metadata only).
   * Optional; rejects with the provider's typed errors.
   */
  importPlaylist?(
    url: string,
    signal?: AbortSignal,
  ): Promise<{
    title: string;
    url: string;
    site: string;
    tracks: Track[];
    /** Private or deleted entries that were left out. */
    unavailable: number;
    /** The playlist was longer than the server's cap. */
    truncated: boolean;
    /** A single song link: `tracks` holds one song and no playlist is created. */
    single?: boolean;
  }>;
  /**
   * Confident catalogue matches (null when none) for up to
   * `MAX_ENRICH_BATCH` songs. Optional; rejects with typed errors so
   * background jobs can pause.
   */
  enrich?(items: EnrichQuery[], signal?: AbortSignal): Promise<(EnrichMatch | null)[]>;
}

/**
 * Stream and save-to-device for the self-hosted server (the `remote` music
 * source). Implemented by the app over `libs/providers/remote`; state only
 * depends on this shape. `sourceFile` must be a store-relative path under the
 * local media store (e.g. `imported/<key>.audio.m4a`, or `external:imported/...`
 * when saved to external storage), as `LocalMediaPort.remove`
 * expects.
 */
export abstract class StreamResolverPort {
  /** Resolve a page URL to a playable direct link (short-lived; honour `expiresAt`). */
  abstract resolve(
    pageUrl: string,
    signal?: AbortSignal,
    quality?: AudioQuality,
  ): Promise<{
    url: string;
    mimeType?: string;
    expiresAt?: number;
    headers?: Record<string, string>;
    meta?: {
      title: string;
      artist: string;
      album?: string;
      durationSec?: number;
      artworkUrl?: string;
    };
  }>;
  /**
   * Optional: checks that a page URL resolves to a working stream without
   * downloading it (server link plus a tiny ranged fetch). Rejects when it cannot.
   */
  probe?(pageUrl: string, signal?: AbortSignal): Promise<void>;
  /** Download the page's audio into app storage under `opts.id`. */
  abstract saveToDevice(
    pageUrl: string,
    opts: {
      id: string;
      onProgress?: (fraction: number) => void;
      signal?: AbortSignal;
      /** Download quality; omitted = highest. */
      quality?: AudioQuality;
      /** Where the file is written on native; omitted = app data. */
      location?: DownloadLocation;
    },
  ): Promise<{ sourceFile: string; sizeBytes: number; mimeType?: string }>;
}

/**
 * Free and total space on the volume behind a download location. Provided
 * by the app on native platforms; resolves `null` when it cannot tell.
 */
export abstract class DeviceStoragePort {
  /** Running in the native app (downloads are files on the device). */
  abstract readonly native: boolean;
  /** Locations new downloads can go to here (Android: data + external; else data). */
  abstract readonly locations: readonly DownloadLocation[];
  abstract space(
    location: DownloadLocation,
  ): Promise<{ freeBytes: number; totalBytes?: number } | null>;
}

/**
 * Optional injected fetch for `@open-record/metadata-lookup` (iTunes/Deezer).
 * Provide it in the app (CapacitorHttp on native). Without it, no
 * background metadata lookup runs after a save.
 */
export const METADATA_FETCH = new InjectionToken<MetadataFetch>(
  'METADATA_FETCH',
);

/**
 * Camera QR scanning for pairing with the download server. Provided by the
 * app on native platforms only; without it the Settings scan button is hidden.
 */
export abstract class PairingScannerPort {
  /** True when this device can scan QR codes (native platform with a camera). */
  abstract available(): Promise<boolean>;
  /**
   * Open the scanner. Resolves to the first scanned text, or null when the user
   * cancels. Rejects with an Error whose message is shown to the user when the
   * scanner cannot run (for example, camera permission denied).
   */
  abstract scan(): Promise<string | null>;
}

/** How the device is connected right now. */
export interface NetworkState {
  connected: boolean;
  /**
   * `wifi` and `ethernet` count as unmetered; `cellular` as mobile data;
   * `unknown` when the platform cannot tell (treated as unmetered).
   */
  connectionType: 'wifi' | 'ethernet' | 'cellular' | 'none' | 'unknown';
}

/**
 * Connection status for background work (auto-download). The app provides
 * it (Capacitor Network on native, `navigator.connection` on web). Without
 * it the connection is assumed to be unmetered and online.
 */
export abstract class NetworkStatusPort {
  abstract current(): Promise<NetworkState>;
  /** Calls `listener` on every change; returns an unsubscribe function. */
  abstract onChange(listener: (state: NetworkState) => void): () => void;
}

/** Supabase project the app signs in against (the anon key is public by design). */
export interface AuthProjectConfig {
  url: string;
  anonKey: string;
  /** Turnstile site key for the access request form (null when the server has none). */
  turnstileSiteKey?: string | null;
}

/**
 * URL of the public Open Record server (`''` when this build has none). Provided
 * by the app; Settings offers "Use the public Open Record server" only when set.
 */
export const PUBLIC_SERVER = new InjectionToken<string>('PUBLIC_SERVER');

/**
 * True only in the web build (not the Capacitor native app, not the desktop
 * app). The app provides it; the default `false` keeps native and desktop
 * behaviour everywhere the token is not provided (tests included).
 */
export const WEB_BUILD = new InjectionToken<boolean>('WEB_BUILD', { factory: () => false });

/** The signed-in account. */
export interface AuthUser {
  id: string;
  email?: string;
}

/** Account details for the Account page (ISO timestamps; missing when unknown). */
export interface AuthProfile {
  id: string;
  email?: string;
  createdAt?: string;
  lastSignInAt?: string;
  emailConfirmedAt?: string;
}

/**
 * Optional accounts (Supabase Auth). The app provides it over
 * `@supabase/supabase-js`; without it, or with no project available, the app
 * runs fully anonymous. The project is never entered by the user: it comes
 * from the build or from the download server (`GET /app-config`). Methods
 * reject with an Error whose message is shown to the user. Session tokens are
 * kept by the adapter (never in settings).
 */
export abstract class AuthPort {
  /** The project in use (build-time, else the server's), or null when accounts are not set up. */
  abstract activeProject(): Promise<AuthProjectConfig | null>;
  /** Start the client for the active project and restore its session. */
  abstract restore(): Promise<AuthUser | null>;
  /** Calls `listener` on sign-in, sign-out and token refresh; returns an unsubscribe function. */
  abstract onChange(listener: (user: AuthUser | null) => void): () => void;
  /** Resolves `needsConfirmation` when the project requires email confirmation first. */
  abstract signUp(email: string, password: string): Promise<{ needsConfirmation: boolean }>;
  abstract signIn(email: string, password: string): Promise<AuthUser>;
  abstract signOut(): Promise<void>;
  /** Email a password reset link. */
  abstract resetPassword(email: string): Promise<void>;
  /** Calls `listener` when the user arrives from a reset link (a recovery session); returns an unsubscribe function. */
  abstract onRecovery(listener: () => void): () => void;
  /**
   * Set a new password for the signed-in session without checking the old
   * one. `AuthStore` only calls it during reset-link recovery or right after
   * `verifyPassword` succeeded.
   */
  abstract updatePassword(password: string): Promise<void>;
  /**
   * Check `password` against the signed-in account (re-authenticates with its
   * email). Rejects with "Current password is incorrect." when it does not match.
   */
  abstract verifyPassword(password: string): Promise<void>;
  /** Current access token (refreshed when needed), or null when signed out. */
  abstract accessToken(): Promise<string | null>;
  /**
   * Force a token refresh (session sync retries a `401` once with it).
   * Resolves null when signed out or the refresh fails; never opens a prompt.
   */
  abstract refreshAccessToken(): Promise<string | null>;
  /** Fresh details of the signed-in account from the server, or null when signed out. */
  abstract profile(): Promise<AuthProfile | null>;
  /** Start an email change (the project emails a confirmation link). */
  abstract updateEmail(email: string): Promise<void>;
  /** Sign out on every device (revokes all refresh tokens), then clear this device. */
  abstract signOutEverywhere(): Promise<void>;
  /** Permanently delete the signed-in account and its synced data, then clear this device's session. */
  abstract deleteAccount(): Promise<void>;
}

/**
 * Track metadata that syncs between devices. Deliberately small: never audio,
 * file paths, raw provider payloads or user-edited cover files.
 */
export interface SyncTrack {
  id: string;
  providerId: string;
  title: string;
  artist: string;
  album?: string;
  year?: number;
  genre?: string;
  durationSec?: number;
  artUrl?: string;
  isrc?: string;
  spotifyId?: string;
  sourceSite?: string;
  sourceUrl?: string;
  sourceId?: string;
}

/**
 * One synced library entry: a track's metadata and whether it is saved.
 * Clocks are epoch milliseconds; `deletedAt` marks a tombstone (no `track`).
 */
export interface SyncLibraryItem {
  trackId: string;
  track?: SyncTrack;
  saved: boolean;
  savedAt?: number;
  updatedAt: number;
  deletedAt?: number;
}

/** One synced playlist with its ordered track ids; `deletedAt` marks a tombstone. */
export interface SyncPlaylist {
  id: string;
  name: string;
  visibility: 'private' | 'public';
  autoDownload: boolean;
  trackIds: string[];
  /**
   * Track id -> epoch ms it was added. Optional: older clients and the cloud
   * copy may not carry it; it is not part of the content hash.
   */
  addedAt?: Record<string, number>;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

/**
 * One synced import-history session: label, counts and track ids only (never
 * raw Spotify payloads). `updatedAt` is the sync clock; `deletedAt` marks a
 * tombstone (its other fields are placeholders).
 */
export interface SyncImportSession {
  id: string;
  kind: ImportSessionKind;
  label: string;
  createdAt: number;
  added: number;
  skipped: number;
  failed: number;
  trackIds: string[];
  updatedAt: number;
  deletedAt?: number;
}

export interface SyncSnapshot {
  library: SyncLibraryItem[];
  playlists: SyncPlaylist[];
  importSessions: SyncImportSession[];
  /**
   * Pulls only: the cloud's change cursor (ISO time) read when the snapshot was
   * taken. The next incremental pull starts at it (less an overlap). Absent
   * from pushes and from ports without a cursor (then pulls stay full).
   */
  cursor?: string;
}

/** Supabase, the default cloud copy (`SyncPort.backend`). */
export const SUPABASE_SYNC_BACKEND = 'supabase';

/** See `SyncPort.cursorBasis`. */
export type SyncCursorBasis = 'clock' | 'stamp';

/**
 * Cloud copy of the signed-in user's library and playlists (Supabase or the
 * download server). The app provides it next to `AuthPort`; without it sync is
 * off. The remote side applies last-write-wins on `updatedAt`, so pushing a
 * stale item is harmless.
 */
export abstract class SyncPort {
  /** The account the cloud copy belongs to, or null when signed out / unconfigured. */
  abstract userId(): Promise<string | null>;
  /**
   * Which cloud copy this port reads and writes: `supabase`, or
   * `server:<normalised url>`. A ledger written against another copy is not
   * reused. Optional (no method means `supabase`). Rejects when it cannot tell
   * right now; the sync pass then does nothing rather than use a wrong copy.
   */
  backend?(): Promise<string>;
  /**
   * How this port's `cursor` relates to `head`, which decides whether an idle
   * poll may skip the pull. `clock` (default): the cursor is a reading of the
   * cloud's own clock taken before the pull; a skip needs `head` at or after
   * `since` (the cursor less the overlap), so late-committing rows are re-read.
   * `stamp`: the cursor is the newest stamp read (no clock reading); a skip needs
   * `head <= cursor`, i.e. nothing newer than what was already read.
   */
  cursorBasis?(): Promise<SyncCursorBasis>;
  /**
   * Rows of the account, tombstones included. With `since` (ISO time), only
   * rows changed at or after it, by the cloud's change stamp (server-stamped
   * `synced_at`, or `updatedAt` where the cloud has no stamp): a partial
   * snapshot. A row absent from a partial snapshot is unchanged since then,
   * never deleted. Without `since`, every row. The snapshot carries `cursor`.
   */
  abstract pull(options?: { since?: string }): Promise<SyncSnapshot>;
  /**
   * Optional cheap probe: the newest change stamp (ISO time, the same clock
   * `pull` filters on) of any row of the account, tombstones included, or null
   * when the account has no rows. A port without it is always pulled.
   */
  abstract head?(): Promise<string | null>;
  /** Upsert these items, playlists and import sessions (tombstones included). */
  abstract push(changes: SyncSnapshot): Promise<void>;
}

/** One track's play count as it syncs with the account. */
export interface SyncPlayCount {
  trackId: string;
  /** Total plays for the account, all devices included. */
  count: number;
  /** Epoch milliseconds. */
  firstPlayedAt: number;
  /** Epoch milliseconds. */
  lastPlayedAt: number;
  track?: SyncTrack;
}

/** Plays recorded on this device that the account does not have yet. */
export interface SyncPlayIncrement {
  trackId: string;
  /** How many plays to add; at least 1. */
  count: number;
  /**
   * Epoch ms of the track's earliest known play; it can predate this
   * increment.
   */
  firstPlayedAt: number;
  /** Epoch ms of the most recent one. */
  at: number;
  track?: SyncTrack;
}

/**
 * Additive play-count sync with the signed-in account. Unlike `SyncPort` the
 * remote side *adds* increments instead of overwriting, so two devices playing
 * the same song both count. Provided by the app; without it counts stay local.
 */
export abstract class PlayCountsPort {
  /** The account the counts belong to, or null when signed out / unconfigured. */
  abstract userId(): Promise<string | null>;
  /** Every count of the account. */
  abstract pull(): Promise<SyncPlayCount[]>;
  /** Upload increments; resolves the account totals for the affected tracks. */
  abstract record(plays: readonly SyncPlayIncrement[]): Promise<SyncPlayCount[]>;
}

/** One Your Stack entry as it syncs: its own row, positioned in the stack. */
export interface SyncStackEntry {
  /** Unique per entry; the same song can appear several times. */
  entryId: string;
  /**
   * Sort key in play order. Gap-based (spaced, with midpoints for new entries),
   * so an insert or removal rewrites no other row.
   */
  position: number;
  track: SyncTrack;
}

/** A new position for an entry that already exists in the cloud. */
export interface SyncStackMove {
  entryId: string;
  position: number;
}

/**
 * The account's Your Stack is at its cap, so a new entry cannot be stored.
 * `entryIds` are the entries of the failing write (not the ones already stored).
 */
export class StackFullError extends Error {
  readonly entryIds: readonly string[];
  constructor(entryIds: readonly string[] = []) {
    super('Your Stack is full.');
    this.name = 'StackFullError';
    this.entryIds = entryIds;
  }
}

/** What the cloud refused in a push: entries it will not store (not retried as-is). */
export interface SyncStackPushResult {
  rejected: string[];
}

/**
 * Your Stack sync with the signed-in account. Each entry is its own row, so an
 * add on one device and a remove on another never conflict; the remote side
 * never merges rows. Provided by the app; without it the stack stays local.
 */
export abstract class StackSyncPort {
  /** The account the stack belongs to, or null when signed out / unconfigured. */
  abstract userId(): Promise<string | null>;
  /** Every entry of the account, in play order. */
  abstract pull(): Promise<SyncStackEntry[]>;
  /**
   * Insert `upsert` (new entries), move `move` (position only; an entry the
   * cloud no longer has is not re-created) and delete `remove` (entry ids).
   * Rejects when the write fails; nothing is retried here. Resolves `rejected`
   * for entries the cloud refuses for a reason other than the cap.
   */
  abstract push(changes: {
    upsert: SyncStackEntry[];
    move: SyncStackMove[];
    remove: string[];
  }): Promise<SyncStackPushResult>;
}

/** One recent exclusion as it syncs: a song and when it was excluded. */
export interface SyncExclusion {
  trackId: string;
  /** Epoch milliseconds of the latest exclusion of this song. */
  at: number;
}

/**
 * Recent exclusions (songs played, skipped or removed in the last 12 hours)
 * with the signed-in account. Provided by the app; without it exclusions stay
 * on this device.
 */
export abstract class ExclusionSyncPort {
  /** The account's exclusions still inside the window: track id -> epoch ms. */
  abstract pull(): Promise<Record<string, number>>;
  /** Upload these exclusions; the cloud keeps the later time per song. */
  abstract push(items: Array<SyncExclusion>): Promise<void>;
}

/**
 * Keeps downloads running while the app is in the background or the screen
 * is off (Android: a foreground service with an ongoing notification plus
 * wake and Wi-Fi locks). Provided by the app on Android only; without it
 * downloads run only while the app is in the foreground. Methods never reject.
 */
export abstract class BackgroundWorkPort {
  /** Hold the device awake and show `text` in an ongoing notification. */
  abstract start(options: { title: string; text: string }): Promise<void>;
  /** Change the notification text while held. */
  abstract update(options: { text: string }): Promise<void>;
  /** Release the hold and remove the notification. */
  abstract stop(): Promise<void>;
  /**
   * Whether Android exempts the app from battery optimization (Doze otherwise
   * cuts its network with the screen off). Null when the platform cannot say.
   */
  isIgnoringBatteryOptimizations(): Promise<boolean | null> {
    return Promise.resolve(null);
  }
  /**
   * Open the system "don't optimize" dialog for the app; resolves with the
   * exemption once it closes. Null when the platform has no such dialog.
   */
  requestIgnoreBatteryOptimizations(): Promise<boolean | null> {
    return Promise.resolve(null);
  }
}

// ---------------------------------------------------------------------------
// Player sync + cast (Phase 3). Implemented by the app (apps/app), provided
// optionally so local-only mode is unchanged without them.
// ---------------------------------------------------------------------------

export type SessionConnectionState = 'off' | 'connecting' | 'open' | 'retrying' | 'refused';

/**
 * Upload contracts live here (Phase 3) so `SessionStore` compiles before the
 * Phase 6 implementations exist. Implemented in apps/app, provided optionally.
 */
export abstract class CastUploadPort {
  abstract upload(
    file: Blob,
    name: string,
    opts?: { signal?: AbortSignal; onProgress?: (fraction: number) => void },
  ): Promise<{ uploadId: string; sizeBytes: number; expiresAt: number }>;
  abstract usage(): Promise<{ bytes: number; count: number; cap: number }>;
  abstract clear(): Promise<{ freedBytes: number; retainedBytes: number }>;
}

export abstract class CastFilePort {
  abstract bytes(track: Track): Promise<Blob | undefined>;
}

/**
 * The session transport for this platform: a WebSocket on the web, HTTP
 * polling on native (§0.4). `connect` is idempotent and a port keeps one
 * connection at a time; the returned function disconnects and clears every
 * timer and listener it installed.
 */
export abstract class SessionPort {
  /** This build/platform can run sessions (not a signed-in check). */
  abstract available(): boolean;
  abstract connection(): SessionConnectionState;
  abstract onChange(listener: (state: SessionConnectionState) => void): () => void;
  abstract onMessage(listener: (message: SessionServerMessage) => void): () => void;
  /** Connects (WS) or starts the poll loop (native). Returns a disconnect function. */
  abstract connect(profile: SessionDevice, token: () => Promise<string | null>): () => void;
  /** Fire-and-forget messages: `report` and `pong` on WS; POST /session/report on native. */
  abstract send(message: SessionClientMessage): void;
  /** Commands resolve with their result (WS: by ack id; native: the POST body). */
  abstract command(id: string, command: SessionCommand): Promise<CommandResult>;
  /**
   * Updates this device's own volume in the profile the transport presents:
   * the next `hello` (WS) or poll query (native). Not a message, so a device
   * that is not the target can still keep the server's copy fresh. Optional
   * so other ports need no change.
   */
  setDeviceVolume(update: {
    volume?: number;
    volumeControl?: SessionVolumeControl;
  }): void {
    void update;
  }
}
