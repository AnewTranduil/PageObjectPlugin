/**
 * `TraceBackend` implementation for Playwright traces. All the Playwright
 * internal knowledge (underscored field names, nested storage maps, Blob
 * return type from resource lookups) is contained here — the rest of
 * `snapshot-core` sees only the framework-agnostic `TraceBackend` shape.
 *
 * Supports both SnapshotStorage layouts:
 *   legacy (<=1.59): `_frameSnapshots` Map + `_contextToResources` Map
 *   bundled (>=1.60): `_snapshotsByFrameId` Map + `_resources` array
 */

import type {
  FrameSnapshot,
  ResourceEntry,
  ScreencastFrame,
  TraceBackend,
} from '@pagemirror/snapshot-core';
import { playwrightRuntime, type TraceLoaderLike } from './playwright-runtime';

interface RawPwResource {
  request: { url: string; method: string };
  response: {
    status: number;
    content: { _sha1?: string; _file?: string; mimeType?: string };
  };
  _monotonicTime?: number;
  _frameref?: string;
}

interface RawFrameSnapshot {
  callId: string;
  snapshotName?: string;
  phase?: string;
  pageId: string;
  frameId: string;
  timestamp: number;
  wallTime?: number;
  viewport: { width: number; height: number };
  url?: string;
  frameUrl?: string;
  doctype?: string;
  html: unknown;
  resourceOverrides: Array<{ url: string; sha1?: string; ref?: number }>;
  isMainFrame?: boolean;
}

export class PlaywrightTraceBackend implements TraceBackend {
  private readonly storage: any;

  constructor(private readonly loader: TraceLoaderLike) {
    this.storage = loader.storage();
  }

  getFrameSnapshots(pageOrFrameId: string): FrameSnapshot[] {
    const legacy = this.storage._frameSnapshots;
    if (legacy instanceof Map) {
      const bucket = legacy.get(pageOrFrameId);
      if (!bucket) return [];
      return (bucket.raw ?? []).map((s: RawFrameSnapshot) => reshapeSnapshot(s));
    }

    const byFrame = this.storage._snapshotsByFrameId;
    if (byFrame instanceof Map) {
      const direct = byFrame.get(pageOrFrameId);
      if (Array.isArray(direct)) {
        return direct.map((s: RawFrameSnapshot) => reshapeSnapshot(s));
      }
      const out: RawFrameSnapshot[] = [];
      for (const snaps of byFrame.values()) {
        for (const s of snaps as RawFrameSnapshot[]) {
          if (s.pageId === pageOrFrameId || s.frameId === pageOrFrameId) out.push(s);
        }
      }
      return out.map(reshapeSnapshot);
    }
    return [];
  }

  getResources(): ResourceEntry[] {
    const legacy = this.storage._contextToResources;
    if (legacy instanceof Map) {
      const out: ResourceEntry[] = [];
      for (const list of legacy.values()) {
        for (const r of list as RawPwResource[]) out.push(reshapeResource(r));
      }
      return out;
    }

    if (Array.isArray(this.storage._resources)) {
      return (this.storage._resources as RawPwResource[]).map(reshapeResource);
    }

    // Last resort: flatten resources hanging off context entries.
    const out: ResourceEntry[] = [];
    for (const context of this.loader.contextEntries ?? []) {
      for (const r of context.resources ?? []) out.push(reshapeResource(r));
    }
    return out;
  }

  getScreencastFrames(pageId: string): ScreencastFrame[] {
    for (const context of this.loader.contextEntries ?? []) {
      for (const page of context.pages ?? []) {
        if (page.pageId === pageId) {
          return (page.screencastFrames ?? []).map((f: any) => ({
            // Playwright <=1.59 used `sha1`; >=1.60 stores `file` like
            // resources/<pageId>-<ts>.jpeg — derive a stable id from either.
            sha1: f.sha1 ?? sha1FromScreencastFile(f.file),
            timestamp: f.timestamp,
            frameSwapWallTime: f.frameSwapWallTime,
          }));
        }
      }
    }
    return [];
  }

  async readResource(sha1: string): Promise<Uint8Array | undefined> {
    const blob = await playwrightRuntime.readResourceBlob(this.loader, sha1);
    if (!blob) return undefined;
    const buf = await blob.arrayBuffer();
    return new Uint8Array(buf);
  }
}

function reshapeSnapshot(raw: RawFrameSnapshot): FrameSnapshot {
  const snapshotName =
    raw.snapshotName ??
    (raw.phase && raw.callId ? `${raw.phase}@${raw.callId}` : '');
  return {
    callId: raw.callId,
    snapshotName,
    pageId: raw.pageId,
    frameId: raw.frameId,
    timestamp: raw.timestamp,
    wallTime: raw.wallTime,
    viewport: raw.viewport,
    url: raw.url ?? raw.frameUrl ?? '',
    doctype: raw.doctype,
    html: raw.html as FrameSnapshot['html'],
    resourceOverrides: raw.resourceOverrides ?? [],
    isMainFrame: raw.isMainFrame,
  };
}

function sha1FromContent(content: RawPwResource['response']['content']): string {
  if (content._sha1) return content._sha1;
  if (content._file) {
    // resources/<sha1>.html -> <sha1>
    const base = content._file.split('/').pop() ?? content._file;
    return base.replace(/\.[^.]+$/, '');
  }
  return '';
}

function reshapeResource(raw: RawPwResource): ResourceEntry {
  return {
    request: raw.request,
    response: {
      status: raw.response.status,
      content: {
        sha1: sha1FromContent(raw.response.content),
        mimeType: raw.response.content.mimeType,
      },
    },
    monotonicTime: raw._monotonicTime,
    frameref: raw._frameref,
  };
}

function sha1FromScreencastFile(file: string | undefined): string {
  if (!file) return '';
  const base = file.split('/').pop() ?? file;
  return base.replace(/\.[^.]+$/, '');
}
