/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Upload to geoBIM.app the way the geoBIM.app Rhino/Revit plugins do, from
 * the browser. Ported from ifc.geobim.app (geobim-app/ifc-geobim,
 * apps/viewer/src/lib/geobim/geobim-api.ts):
 *
 *   api/plugin-whoami.php       test connection (what the server accepts)
 *   api/pointcloud-upload.php   multipart upload, optional `replace=<slug>`
 *   api/pointcloud-status.php   conversion status of the returned job
 *
 * Auth is `Authorization: Bearer <plugin token>` (`gbp_…`, created on
 * geoBIM.app). The server allows any origin and answers the CORS preflight
 * before its sign-in check.
 */

export const GEOBIM_SERVERS = [
  { id: "live", label: "viewer.geobim.app", url: "https://viewer.geobim.app" },
  {
    id: "beta",
    label: "beta.geobim.app (test)",
    url: "https://beta.geobim.app",
  },
] as const;

export type GeoBimServerId = (typeof GEOBIM_SERVERS)[number]["id"];

export function serverUrl(id: GeoBimServerId): string {
  return (GEOBIM_SERVERS.find((s) => s.id === id) ?? GEOBIM_SERVERS[0]).url;
}

/** Where geoBIM.app opens an uploaded model. */
export function modelUrl(server: string, slug: string): string {
  return `${server.replace(/\/+$/, "")}/?model=${encodeURIComponent(slug)}`;
}

/** Slugs are `[a-z0-9_]+` on the server; anything else cannot be replaced. */
export function isValidSlug(slug: string): boolean {
  return /^[a-z0-9_]+$/.test(slug);
}

export class GeoBimApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GeoBimApiError";
    this.status = status;
  }
}

export function errorFrom(status: number, text: string): GeoBimApiError {
  let message: string | undefined;
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed.error === "string" && parsed.error) {
      message = parsed.error;
    }
  } catch {
    // An Apache error page, not JSON.
  }
  message ??=
    status === 0
      ? "No answer from the server (offline, blocked, or the server refused the browser request)"
      : `HTTP ${status}`;
  return new GeoBimApiError(message, status);
}

async function getJson<T>(
  server: string,
  path: string,
  credential: string,
  signal?: AbortSignal,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${server}/${path}`, {
      headers: { Authorization: `Bearer ${credential}` },
      credentials: "omit",
      signal,
    });
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    throw errorFrom(0, "");
  }
  const text = await response.text();
  if (!response.ok) {
    throw errorFrom(response.status, text);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new GeoBimApiError(
      "Unexpected answer from the server",
      response.status,
    );
  }
}

export interface WhoAmI {
  ok: boolean;
  via?: string;
  label?: string | null;
  formats?: Array<string>;
  maxUploadBytes?: number;
  replace?: boolean;
}

export function whoAmI(server: string, credential: string): Promise<WhoAmI> {
  return getJson<WhoAmI>(server, "api/plugin-whoami.php", credential);
}

export interface UploadResult {
  jobId: string;
  slug: string;
  replaced: boolean;
  /** Set when the server finished at once; IFC is converted afterwards. */
  status?: string;
}

export function parseUploadResponse(text: string): UploadResult | null {
  try {
    const json = JSON.parse(text) as {
      jobId?: unknown;
      slug?: unknown;
      replace?: unknown;
      status?: unknown;
    };
    if (typeof json.jobId !== "string" || typeof json.slug !== "string") {
      return null;
    }
    if (!json.jobId || !json.slug) {
      return null;
    }
    return {
      jobId: json.jobId,
      slug: json.slug,
      replaced: json.replace === true,
      ...(typeof json.status === "string" ? { status: json.status } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * POST the file. XHR rather than fetch: fetch has no upload progress.
 * Resolves with the job to poll; rejects with GeoBimApiError.
 */
export function uploadModel(options: {
  server: string;
  credential: string;
  blob: Blob;
  fileName: string;
  name: string;
  replaceSlug?: string;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append("file", options.blob, options.fileName);
    form.append("name", options.name);
    if (options.replaceSlug) {
      form.append("replace", options.replaceSlug);
    }

    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${options.server}/api/pointcloud-upload.php`);
    xhr.setRequestHeader("Authorization", `Bearer ${options.credential}`);
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) {
        options.onProgress?.(event.loaded / event.total);
      }
    });
    xhr.addEventListener("error", () => {
      reject(errorFrom(0, ""));
    });
    xhr.addEventListener("abort", () => {
      reject(new DOMException("Upload cancelled", "AbortError"));
    });
    xhr.addEventListener("load", () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(errorFrom(xhr.status, xhr.responseText));
        return;
      }
      const result = parseUploadResponse(xhr.responseText);
      if (result) {
        resolve(result);
      } else {
        reject(
          new GeoBimApiError("Unexpected answer from the server", xhr.status),
        );
      }
    });
    if (options.signal) {
      if (options.signal.aborted) {
        reject(new DOMException("Upload cancelled", "AbortError"));
        return;
      }
      options.signal.addEventListener(
        "abort",
        () => {
          xhr.abort();
        },
        { once: true },
      );
    }
    xhr.send(form);
  });
}

export interface JobStatus {
  status: string;
  message?: string;
  warning?: string;
}

export function jobStatus(
  server: string,
  credential: string,
  jobId: string,
  signal?: AbortSignal,
): Promise<JobStatus> {
  return getJson<JobStatus>(
    server,
    `api/pointcloud-status.php?job=${encodeURIComponent(jobId)}`,
    credential,
    signal,
  );
}

// ── Settings kept in this browser ─────────────────────────────────────

const TOKEN_KEY = "georef-geobim:plugin-token";
const SERVER_KEY = "georef-geobim:server";
const SLUGS_KEY = "georef-geobim:upload-slugs";

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadPluginToken(): string {
  return storage()?.getItem(TOKEN_KEY) ?? "";
}

/** Empty string forgets the token. */
export function savePluginToken(token: string): void {
  const s = storage();
  if (!s) {
    return;
  }
  if (token) {
    s.setItem(TOKEN_KEY, token);
  } else {
    s.removeItem(TOKEN_KEY);
  }
}

export function loadServerId(): GeoBimServerId {
  const value = storage()?.getItem(SERVER_KEY);
  const known = GEOBIM_SERVERS.find((s) => s.id === value);
  return known ? known.id : "live";
}

export function saveServerId(id: GeoBimServerId): void {
  storage()?.setItem(SERVER_KEY, id);
}

/** Key for "this model was uploaded as <slug>", like the plugin's per-document memory. */
export function slugKey(server: string, modelName: string): string {
  return `${server}|${modelName.trim().toLowerCase()}`;
}

function readSlugs(): Record<string, string> {
  try {
    const value = JSON.parse(storage()?.getItem(SLUGS_KEY) ?? "{}") as unknown;
    return value && typeof value === "object"
      ? (value as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

export function rememberedSlug(server: string, modelName: string): string {
  const value = readSlugs()[slugKey(server, modelName)];
  return typeof value === "string" && isValidSlug(value) ? value : "";
}

export function rememberSlug(
  server: string,
  modelName: string,
  slug: string,
): void {
  const s = storage();
  if (!s || !isValidSlug(slug)) {
    return;
  }
  s.setItem(
    SLUGS_KEY,
    JSON.stringify({ ...readSlugs(), [slugKey(server, modelName)]: slug }),
  );
}
