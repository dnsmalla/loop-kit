export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  auth?: boolean;
  headers?: Record<string, string>;
}
export interface RawResponse { status: number; body: unknown; retryAfterSeconds?: number }
export interface CoreClient {
  request<T = unknown>(path: string, opts?: RequestOptions): Promise<T>;
  requestRaw(path: string, opts?: RequestOptions): Promise<RawResponse>;
}
