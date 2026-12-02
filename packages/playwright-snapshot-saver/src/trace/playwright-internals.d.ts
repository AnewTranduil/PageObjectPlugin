/**
 * Local type declarations for Playwright internal TraceLoader shapes.
 * Kept for documentation / IDE help; runtime types live in playwright-runtime.ts.
 */

declare module 'playwright-core/lib/coreBundle' {
  export const iso: {
    TraceLoader: new () => import('./playwright-runtime').TraceLoaderLike;
  };
  export const tools: {
    extractTrace: (zip: string, outDir: string) => Promise<void>;
    DirTraceLoaderBackend: new (dir: string) => import('./playwright-runtime').TraceLoaderBackend;
  };
}
