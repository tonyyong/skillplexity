export const CLI_VERSION: string;
export const DEFAULT_API_BASE: string;
export const REQUEST_TIMEOUT_MS: number;

export class CliUsageError extends Error {}
export class CliRuntimeError extends Error {}

export interface SourceRecord {
  versionId?: string | null;
  platform?: string | null;
  url?: string | null;
  publisher?: string | null;
}

export interface SourceInstallOption {
  platform: string;
  label: string;
  publisher: string | null;
  pinned: boolean;
  command: string | null;
  sourceUrl: string;
}

export interface BuildInstallOptionsConfig {
  explicitVersion?: boolean;
  versionLabel?: string | null;
  allSources?: SourceRecord[] | null;
}

export interface SearchCliOptions {
  query: string;
  market?: string;
  assetClass?: string;
  executionMode?: string;
  contentType?: string;
  family?: string;
  accessTier?: string;
  language?: string;
  updatedWithin?: string;
  sort?: string;
  limit: number;
  page: number;
  json: boolean;
  baseUrl: string;
}

export interface InfoCliOptions {
  objectId: string;
  versionId?: string;
  json: boolean;
  baseUrl: string;
}

export type ParsedCliCommand =
  | { command: "help"; subcommand: "search" | "info" | null }
  | { command: "version" }
  | { command: "search"; opts: SearchCliOptions }
  | { command: "info"; opts: InfoCliOptions };

export interface CliIo {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  fetch?: typeof globalThis.fetch;
  env?: Record<string, string | undefined>;
}

export function sanitizeTerminalText(value: unknown, maxLen?: number): string;
export function validateApiBaseUrl(rawBase?: string): string;
export function quoteShellArg(token: unknown): string;
export function formatArgv(argv: string[]): string;
export function selectSourcesForVersion(
  sources: SourceRecord[] | null | undefined,
  activeVersionId: string | null | undefined,
  explicitVersion?: boolean,
): SourceRecord[];
export function buildSourceInstallOptions(
  sources: SourceRecord[],
  frontmatterName?: string | null,
  versionOpts?: BuildInstallOptionsConfig,
): SourceInstallOption[];
export function helpText(subcommand?: "search" | "info" | null): string;
export function parseCliArgs(
  argv: string[],
  env?: Record<string, string | undefined>,
): ParsedCliCommand;
export function formatSearchOutput(payload: Record<string, unknown>, opts: SearchCliOptions): string;
export function formatInfoOutput(
  obj: Record<string, unknown>,
  wiki: Record<string, unknown>,
  installOptions: SourceInstallOption[],
  opts: InfoCliOptions,
  versionSources?: SourceRecord[] | null,
): string;
export function runCli(argv: string[], io?: CliIo): Promise<number>;
