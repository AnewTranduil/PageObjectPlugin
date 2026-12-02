/**
 * Creates a TraceLoaderBackend from a Playwright trace ZIP file.
 *
 * Playwright >=1.60 removed ZipTraceLoaderBackend from the published
 * package. On those versions we extract the ZIP with tools.extractTrace
 * and wrap the temp directory in DirTraceLoaderBackend.
 *
 * Older versions still expose ZipTraceLoaderBackend under
 * lib/server/trace/viewer/traceParser — playwright-runtime picks the
 * right path.
 */

import { playwrightRuntime } from '../trace/playwright-runtime';
import type { TraceLoaderBackend } from '../trace/playwright-runtime';

/**
 * Creates a `TraceLoaderBackend` that can feed TraceLoader from a ZIP.
 * Always call `cleanup()` when finished so temp directories are removed.
 */
export async function createBackendFromZip(zipPath: string): Promise<{
  backend: TraceLoaderBackend;
  cleanup: () => void;
}> {
  return playwrightRuntime.createBackendFromZip(zipPath);
}
