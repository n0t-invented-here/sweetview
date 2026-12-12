// SweetIPC 1.0 — @mrowr/ipc.resources Authoritative TypeScript Declarations
// Normative behavior is defined in 07-resources.md.

export interface FileOptions {
  readonly type?: string;
  readonly name?: string;
}

export interface ResourceProvider {
  fileUrl(filePath: string, options?: FileOptions): string;
  revokeFileUrl?(url: string): void;
  close?(): void;
}

export interface TokenResourcesOptions {
  /** URL prefix where tokenized files are served (e.g. "/ipc/file"). Trailing "/" is stripped. */
  readonly baseUrl: string;
  readonly provider?: undefined;
  /** Optional Cache-Control header for served responses. Default: "private, max-age=60". */
  readonly cacheControl?: string;
}

export interface ProviderResourcesOptions {
  readonly provider: ResourceProvider;
  readonly baseUrl?: undefined;
}

export type ResourcesOptions = TokenResourcesOptions | ProviderResourcesOptions;

export interface Resources {
  readonly baseUrl?: string;
  fileUrl(filePath: string, options?: FileOptions): string;
  revokeFileUrl(url: string): void;
  match(request: Request): boolean;
  fetch(request: Request): Promise<Response>;
  close(): void;
}

export function createResources(options: ResourcesOptions): Resources;
