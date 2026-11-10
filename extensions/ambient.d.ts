/**
 * Ambient declarations for external modules used by pi-gwdg.
 *
 * Only Node.js built-ins live here: they exist because `@types/node` is
 * deliberately absent, and the extension uses a handful of functions from
 * `node:fs`, `node:path`, `node:os`, `node:crypto` and `node:fs/promises`.
 *
 * The pi packages are NOT declared here — see the note at the end of the file.
 * This file is never loaded at runtime.
 */

// ---------------------------------------------------------------------------
// Node.js built-ins
// ---------------------------------------------------------------------------

declare module "node:fs" {
  export function existsSync(path: string): boolean;
  export function readFileSync(path: string, encoding?: BufferEncoding): string;
  export function writeFileSync(
    path: string,
    data: string,
    options?: BufferEncoding | { encoding?: BufferEncoding; mode?: number },
  ): void;
  export function appendFileSync(path: string, data: string, encoding?: BufferEncoding): void;
  export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  export function renameSync(oldPath: string, newPath: string): void;
}

declare module "node:path" {
  export function join(...paths: string[]): string;
  export function dirname(path: string): string;
}

declare module "node:os" {
  export function homedir(): string;
}

declare module "node:crypto" {
  export interface Hash {
    update(data: string): Hash;
    digest(encoding: "hex"): string;
  }
  export function createHash(algorithm: string): Hash;
}

declare module "node:fs/promises" {
  export function readFile(path: string, encoding?: BufferEncoding): Promise<string>;
  export function writeFile(path: string, data: string, encoding?: BufferEncoding): Promise<void>;
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
}

declare var process: {
  cwd(): string;
  env: Record<string, string | undefined>;
  /** Used to stamp shared-state writes and name their temp files. */
  pid: number;
};

// ---------------------------------------------------------------------------
// Why the pi packages are NOT declared here
// ---------------------------------------------------------------------------
//
// This file used to declare `@earendil-works/pi-tui` and
// `@earendil-works/pi-coding-agent` by hand. An ambient `declare module` wins
// over the package's own .d.ts, so `tsc` silently typechecked the extension
// against those hand-written stubs instead of the installed pi — which is how
// the extension stayed "green" while drifting from the API it runs against
// (pi 0.80.6 types installed, pi 1.5.1 at runtime).
//
// The pi packages now bring their own types; keep only the Node built-ins above,
// which exist because @types/node is deliberately absent. Real API drift now
// fails `npm test` instead of hiding.
