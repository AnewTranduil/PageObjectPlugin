/**
 * Resolves Playwright internal TraceLoader APIs across package layouts.
 *
 * Playwright <=1.59 ships discrete files under
 *   lib/utils/isomorphic/trace/* and lib/server/trace/viewer/traceParser
 * Playwright >=1.60 bundles them into lib/coreBundle.js and removes the
 * discrete paths. This module picks the available surface at require-time
 * so the rest of the package can stay version-agnostic.
 */

import Module from 'module';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface TraceLoaderBackend {
  entryNames(): Promise<string[]>;
  hasEntry(entryName: string): Promise<boolean>;
  readText(entryName: string): Promise<string | undefined>;
  readBlob(entryName: string): Promise<Blob | undefined>;
  isLive(): boolean;
}

export interface TraceLoaderLike {
  contextEntries: any[];
  load(backend: TraceLoaderBackend, ...rest: any[]): Promise<void>;
  storage(): any;
  hasEntry(filename: string): Promise<boolean>;
  resourceForSha1?(sha1: string): Promise<Blob | undefined>;
  resourceEntry?(file: string): Promise<Blob | undefined>;
}

export type TraceLoaderCtor = new () => TraceLoaderLike;

export interface PlaywrightRuntime {
  mode: 'bundled' | 'legacy';
  TraceLoader: TraceLoaderCtor;
  createBackendFromZip(zipPath: string): Promise<{
    backend: TraceLoaderBackend;
    cleanup: () => void;
  }>;
  loadTrace(loader: TraceLoaderLike, backend: TraceLoaderBackend): Promise<void>;
  readResourceBlob(loader: TraceLoaderLike, sha1: string): Promise<Blob | undefined>;
}

const playwrightCorePath = path.dirname(require.resolve('playwright-core/package.json'));
const coreBundlePath = path.join(playwrightCorePath, 'lib', 'coreBundle.js');

function patchIsomorphicAliases(): void {
  const isomorphicDir = path.join(playwrightCorePath, 'lib', 'utils', 'isomorphic');
  const originalResolveFilename = (Module as any)._resolveFilename;
  if ((Module as any).__pagemirrorIsomorphicPatched) return;
  (Module as any).__pagemirrorIsomorphicPatched = true;
  (Module as any)._resolveFilename = function (
    request: string,
    parent: any,
    isMain: boolean,
    options: any,
  ) {
    if (request.startsWith('@isomorphic/')) {
      const moduleName = request.slice('@isomorphic/'.length);
      request = path.join(isomorphicDir, moduleName);
    }
    return originalResolveFilename.call(this, request, parent, isMain, options);
  };
}

function createBundledRuntime(): PlaywrightRuntime {
  // Absolute require bypasses package "exports" restrictions.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const coreBundle = require(coreBundlePath) as {
    iso: { TraceLoader: TraceLoaderCtor };
    tools: {
      extractTrace: (zip: string, outDir: string) => Promise<void>;
      DirTraceLoaderBackend: new (dir: string) => TraceLoaderBackend;
    };
  };

  const TraceLoader = coreBundle.iso.TraceLoader;
  const { extractTrace, DirTraceLoaderBackend } = coreBundle.tools;

  return {
    mode: 'bundled',
    TraceLoader,
    async createBackendFromZip(zipPath: string) {
      if (!fs.existsSync(zipPath)) {
        throw new Error(`Trace file not found: ${zipPath}`);
      }
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-trace-'));
      await extractTrace(zipPath, tmpDir);
      return {
        backend: new DirTraceLoaderBackend(tmpDir),
        cleanup: () => {
          try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          } catch {
            /* best-effort */
          }
        },
      };
    },
    async loadTrace(loader, backend) {
      // Signature: load(backend, traceFile?, unzipProgress?)
      await loader.load(backend);
    },
    async readResourceBlob(loader, sha1) {
      if (typeof loader.resourceEntry !== 'function') return undefined;

      // Newer traces store resources as resources/<sha1>.<ext>.
      const names = await (async () => {
        try {
          // Prefer probing common extensions, then scan entry names if available.
          return [
            `resources/${sha1}`,
            `resources/${sha1}.html`,
            `resources/${sha1}.css`,
            `resources/${sha1}.js`,
            `resources/${sha1}.png`,
            `resources/${sha1}.jpg`,
            `resources/${sha1}.jpeg`,
            `resources/${sha1}.webp`,
            `resources/${sha1}.svg`,
            `resources/${sha1}.woff`,
            `resources/${sha1}.woff2`,
            `resources/${sha1}.ttf`,
            `resources/${sha1}.bin`,
          ];
        } catch {
          return [`resources/${sha1}`];
        }
      })();

      for (const name of names) {
        const blob = await loader.resourceEntry(name);
        if (blob) return blob;
      }

      // Fall back: search context resources for a matching _file.
      for (const context of loader.contextEntries ?? []) {
        for (const resource of context.resources ?? []) {
          const file: string | undefined = resource?.response?.content?._file;
          if (file && file.includes(sha1)) {
            const blob = await loader.resourceEntry(file);
            if (blob) return blob;
          }
        }
      }
      return undefined;
    },
  };
}

function createLegacyRuntime(): PlaywrightRuntime {
  patchIsomorphicAliases();

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { TraceLoader } = require(
    path.join(playwrightCorePath, 'lib', 'utils', 'isomorphic', 'trace', 'traceLoader'),
  ) as { TraceLoader: TraceLoaderCtor };

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { ZipTraceLoaderBackend } = require(
    path.join(playwrightCorePath, 'lib', 'server', 'trace', 'viewer', 'traceParser'),
  ) as { ZipTraceLoaderBackend: new (zipPath: string) => TraceLoaderBackend };

  return {
    mode: 'legacy',
    TraceLoader,
    async createBackendFromZip(zipPath: string) {
      if (!fs.existsSync(zipPath)) {
        throw new Error(`Trace file not found: ${zipPath}`);
      }
      return {
        backend: new ZipTraceLoaderBackend(zipPath),
        cleanup: () => {
          /* ZipTraceLoaderBackend reads lazily */
        },
      };
    },
    async loadTrace(loader, backend) {
      // Signature: load(backend, unzipProgress)
      await loader.load(backend, () => undefined);
    },
    async readResourceBlob(loader, sha1) {
      if (typeof loader.resourceForSha1 === 'function') {
        return loader.resourceForSha1(sha1);
      }
      return undefined;
    },
  };
}

export const playwrightRuntime: PlaywrightRuntime = fs.existsSync(coreBundlePath)
  ? createBundledRuntime()
  : createLegacyRuntime();

export const TraceLoader = playwrightRuntime.TraceLoader;
