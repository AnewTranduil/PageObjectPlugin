/**
 * All Playwright internal imports are isolated behind playwright-runtime.
 * If Playwright changes internal paths between versions, only that file
 * (and the storage accessors below) need updating.
 *
 * Verified against:
 *  - Playwright <=1.59 discrete modules under lib/utils/isomorphic/trace/*
 *  - Playwright >=1.60 bundled TraceLoader via lib/coreBundle.js (iso.*)
 */

import {
  TraceLoader,
  playwrightRuntime,
  type TraceLoaderBackend,
  type TraceLoaderLike,
} from './playwright-runtime';

// -- Public types -------------------------------------------------------------

export interface TraceSnapshotMarker {
  /** Internal call ID for this action in the trace */
  callId: string;
  /** Full label, e.g., '[snapshot:login/main]' */
  label: string;
  /** Parsed page name, e.g., 'login' */
  page: string;
  /** Parsed state name, e.g., 'main' */
  state: string;
  /** Monotonic timestamp of the action (seconds from trace start) */
  timestamp: number;
  /** Page ID in the trace (needed for snapshot lookup) */
  pageId: string;
  /**
   * The snapshot name resolved for this marker.
   * In older Playwright: action.afterSnapshot directly.
   * In newer Playwright: resolved from the closest `after@` snapshot by timestamp.
   */
  afterSnapshot: string | undefined;
}

// -- Internal types for raw snapshot data -------------------------------------

interface RawSnapshot {
  callId: string;
  /** Legacy name (`after@call@8`). Absent on Playwright >=1.60 — use phase+callId. */
  snapshotName?: string;
  /** Playwright >=1.60 snapshot phase (`before` | `after` | `action`). */
  phase?: string;
  pageId: string;
  frameId: string;
  timestamp: number;
  wallTime?: number;
}

interface ActionEntry {
  callId: string;
  title?: string;
  apiName?: string;
  wallTime?: number;
  startTime: number;
  afterSnapshot?: string;
  pageId?: string;
}

interface ContextEntry {
  wallTime: number;
  startTime: number;
  actions: ActionEntry[];
  pages?: Array<{ pageId: string }>;
}

// -- Constants ----------------------------------------------------------------

const MARKER_REGEX = /^\[snapshot:([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)\]$/;

// -- Functions ----------------------------------------------------------------

function actionTitle(action: ActionEntry): string {
  return action.title ?? action.apiName ?? '';
}

/**
 * Resolve a page id from SnapshotStorage.
 * Legacy storage indexes snapshots under both frameId and pageId keys in
 * `_frameSnapshots`. Bundled storage only keys by frameId in
 * `_snapshotsByFrameId`, so we read pageId off the snapshots / context.
 */
function findPageId(storage: any, loader: TraceLoaderLike): string | undefined {
  const frameSnapshots = storage?._frameSnapshots;
  if (frameSnapshots instanceof Map) {
    const keys = [...frameSnapshots.keys()] as string[];
    return keys.find((k) => k.startsWith('page@')) ?? keys[0];
  }

  const byFrame = storage?._snapshotsByFrameId;
  if (byFrame instanceof Map) {
    for (const snaps of byFrame.values() as Iterable<RawSnapshot[]>) {
      const main = snaps.find((s) => (s as any).isMainFrame) ?? snaps[0];
      if (main?.pageId) return main.pageId;
    }
  }

  for (const context of loader.contextEntries as ContextEntry[]) {
    const pageId = context.pages?.[0]?.pageId;
    if (pageId) return pageId;
  }
  return undefined;
}

function getRawSnapshots(storage: any, pageId: string): RawSnapshot[] {
  const frameSnapshots = storage?._frameSnapshots;
  if (frameSnapshots instanceof Map) {
    const frames = frameSnapshots.get(pageId);
    if (!frames) return [];
    return (frames.raw ?? []) as RawSnapshot[];
  }

  const byFrame = storage?._snapshotsByFrameId;
  if (byFrame instanceof Map) {
    const out: RawSnapshot[] = [];
    for (const snaps of byFrame.values() as Iterable<RawSnapshot[]>) {
      for (const snap of snaps) {
        if (snap.pageId === pageId || snap.frameId === pageId) out.push(snap);
      }
    }
    return out;
  }
  return [];
}

function snapshotRefName(snap: RawSnapshot): string | undefined {
  if (snap.snapshotName) return snap.snapshotName;
  if (snap.phase && snap.callId) return `${snap.phase}@${snap.callId}`;
  return undefined;
}

function isAfterSnapshot(snap: RawSnapshot): boolean {
  if (snap.phase === 'after') return true;
  return !!snap.snapshotName?.startsWith('after@');
}

function findClosestAfterSnapshot(
  rawSnapshots: RawSnapshot[],
  /** Monotonic timestamp (action.startTime), NOT wall-clock. */
  markerMonotonicTime: number,
): string | undefined {
  const afterSnaps = rawSnapshots.filter(isAfterSnapshot);
  if (afterSnaps.length === 0) return undefined;

  // Prefer the latest after-phase snapshot at or before the marker — that is
  // the DOM state when the test.step ran. Fall back to absolute closest only
  // when every after snapshot is in the future (e.g. sparse mock traces).
  const atOrBefore = afterSnaps.filter((s) => s.timestamp <= markerMonotonicTime);
  const pool = atOrBefore.length > 0 ? atOrBefore : afterSnaps;

  let closest = pool[0];
  for (const snap of pool) {
    if (atOrBefore.length > 0) {
      if (snap.timestamp >= closest.timestamp) closest = snap;
    } else {
      if (
        Math.abs(snap.timestamp - markerMonotonicTime) <
        Math.abs(closest.timestamp - markerMonotonicTime)
      ) {
        closest = snap;
      }
    }
  }

  return snapshotRefName(closest);
}

/**
 * Load a trace from a backend and find all snapshot markers.
 */
export async function loadTraceMarkers(backend: TraceLoaderBackend): Promise<{
  markers: TraceSnapshotMarker[];
  loader: TraceLoaderLike;
}> {
  const loader = new TraceLoader();
  await playwrightRuntime.loadTrace(loader, backend);

  const storage = loader.storage();
  const resolvedPageId = findPageId(storage, loader);
  const rawSnapshots = resolvedPageId ? getRawSnapshots(storage, resolvedPageId) : [];

  const markers: TraceSnapshotMarker[] = [];

  for (const context of loader.contextEntries as ContextEntry[]) {
    for (const action of context.actions) {
      const title = actionTitle(action);
      const match = MARKER_REGEX.exec(title);
      if (!match) continue;

      const markerTimestamp =
        action.wallTime && action.wallTime > 1e10
          ? action.wallTime
          : context.wallTime + (action.startTime - context.startTime);

      let afterSnapshot = action.afterSnapshot;
      let pageId = action.pageId;

      if (!pageId) {
        pageId = resolvedPageId ?? '';
      }
      // Playwright >=1.60 no longer copies `afterSnapshot` onto ActionEntry and
      // stores snapshots as {callId, phase} instead of snapshotName. Match the
      // closest after-phase snapshot by monotonic action.startTime.
      if (!afterSnapshot && rawSnapshots.length > 0) {
        afterSnapshot = findClosestAfterSnapshot(rawSnapshots, action.startTime);
      }
      if (!afterSnapshot) {
        const fromSnapshots = (action as ActionEntry & { snapshots?: string[] }).snapshots
          ?.find((s) => typeof s === 'string' && s.startsWith('after@'));
        if (fromSnapshots) afterSnapshot = fromSnapshots;
      }

      markers.push({
        callId: action.callId,
        label: title,
        page: match[1],
        state: match[2],
        timestamp: markerTimestamp,
        pageId: pageId!,
        afterSnapshot,
      });
    }
  }

  return { markers, loader };
}

// -- Re-exports ---------------------------------------------------------------

export { TraceLoader };
export type { TraceLoaderBackend, TraceLoaderLike as TraceLoaderType };
