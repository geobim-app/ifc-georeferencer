/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Upload an IFC to Cesium ion as a BIM/CAD source that ion tiles into
 * 3D Tiles. Ported from ifc-lite / ifc.geobim.app
 * (apps/viewer/src/lib/geo/cesium-ion-upload.ts).
 *
 * Contract: https://ion.cesium.com/openapi.yaml (BimCadOptions). Embedded
 * IFC georeferencing (the IfcMapConversion this app writes) takes precedence
 * over a position option. A successful upload starts tiling, it does not
 * finish it.
 */

const API = "https://api.cesium.com/v1";

export type IonUploadPhase = "create" | "upload" | "complete";
export type IonFailureReason =
  | "authorization"
  | "conflict"
  | "capacity"
  | "rateLimit"
  | "service"
  | "request";

function failureReason(
  phase: IonUploadPhase,
  status?: number,
): IonFailureReason {
  // The create URL is fixed, so ion's 404 there means the token cannot see
  // the asset-writing endpoint: a token with only assets:read.
  if (
    status === 401 ||
    status === 403 ||
    (phase === "create" && status === 404)
  ) {
    return "authorization";
  }
  if (status === 409) {
    return "conflict";
  }
  if (status === 402 || status === 413) {
    return "capacity";
  }
  if (status === 429) {
    return "rateLimit";
  }
  if (status !== undefined && status >= 500) {
    return "service";
  }
  return "request";
}

export class IonUploadError extends Error {
  readonly reason: IonFailureReason;
  readonly phase: IonUploadPhase;
  readonly assetId: number | undefined;
  readonly status: number | undefined;

  constructor(phase: IonUploadPhase, assetId?: number, status?: number) {
    super(`Cesium ion ${phase} failed${status ? ` (HTTP ${status})` : ""}`);
    this.name = "IonUploadError";
    this.phase = phase;
    this.assetId = assetId;
    this.status = status;
    this.reason = failureReason(phase, status);
  }
}

export function ionAssetUrl(assetId: number): string {
  return `https://ion.cesium.com/assets/${assetId}`;
}

export interface IonUploadInput {
  token: string;
  name: string;
  fileName: string;
  bytes: Uint8Array;
  signal: AbortSignal;
  onPhase?: (phase: IonUploadPhase) => void;
}

interface UploadLocation {
  endpoint?: string;
  bucket: string;
  prefix: string;
  accessKey: string;
  secretAccessKey: string;
  sessionToken: string;
}

export interface IonS3Request {
  location: UploadLocation;
  key: string;
  bytes: Uint8Array;
  signal: AbortSignal;
}

export interface IonUploadDeps {
  fetchImpl?: typeof fetch;
  putObject?: (input: IonS3Request) => Promise<void>;
}

export interface IonUploadResult {
  /** Viewable 3D Tiles child when the API returns a single one; otherwise the created asset. */
  assetId: number;
  name?: string;
  /** The upload owner, kept separately when it is a BIM/CAD collection. */
  containerAssetId?: number;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid ion response");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value) {
    throw new Error("Invalid ion response");
  }
  return value;
}

function location(value: unknown): UploadLocation {
  const data = object(value);
  const endpoint =
    data.endpoint === undefined ? undefined : text(data.endpoint);
  if (endpoint) {
    const url = new URL(endpoint);
    const trusted =
      url.hostname === "ion.cesium.com" ||
      url.hostname.endsWith(".ion.cesium.com") ||
      url.hostname.endsWith(".amazonaws.com");
    if (url.protocol !== "https:" || url.username || url.password || !trusted) {
      throw new Error("Invalid ion storage endpoint");
    }
  }
  return {
    endpoint,
    bucket: text(data.bucket),
    prefix: text(data.prefix),
    accessKey: text(data.accessKey),
    secretAccessKey: text(data.secretAccessKey),
    sessionToken: text(data.sessionToken),
  };
}

async function putObject(input: IonS3Request): Promise<void> {
  // Loaded only when someone uploads to ion: the SDK is large.
  const { S3Client, PutObjectCommand } = await import("@aws-sdk/client-s3");
  input.signal.throwIfAborted();
  const client = new S3Client({
    region: "us-east-1",
    endpoint: input.location.endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: input.location.accessKey,
      secretAccessKey: input.location.secretAccessKey,
      sessionToken: input.location.sessionToken,
    },
  });
  try {
    await client.send(
      new PutObjectCommand({
        Bucket: input.location.bucket,
        Key: input.key,
        Body: input.bytes,
        ContentType: "application/octet-stream",
      }),
      { abortSignal: input.signal },
    );
  } finally {
    client.destroy();
  }
}

function isTilesAsset(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const item = value as Record<string, unknown>;
  return (
    item.type === "3DTILES" &&
    typeof item.id === "number" &&
    Number.isSafeInteger(item.id) &&
    item.id > 0
  );
}

export async function uploadToCesiumIon(
  input: IonUploadInput,
  deps: IonUploadDeps = {},
): Promise<IonUploadResult> {
  input.signal.throwIfAborted();
  if (
    !input.token.trim() ||
    !input.name.trim() ||
    input.bytes.length === 0 ||
    // Reject control characters in filenames before any remote side effect.
    // eslint-disable-next-line no-control-regex
    !/^[^/\\\u0000-\u001F\u007F]+\.ifc$/i.test(input.fileName)
  ) {
    throw new IonUploadError("create");
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const headers = {
    Authorization: `Bearer ${input.token.trim()}`,
    "Content-Type": "application/json",
  };
  let phase: IonUploadPhase = "create";
  let assetId: number | undefined;
  try {
    input.onPhase?.(phase);
    const created = await fetchImpl(`${API}/assets`, {
      method: "POST",
      headers,
      redirect: "error",
      signal: input.signal,
      // The live API validates these strings even though its OpenAPI schema
      // does not mark them required.
      body: JSON.stringify({
        name: input.name.trim(),
        description: "",
        attribution: "",
        type: "3DTILES",
        options: { sourceType: "BIM_CAD" },
      }),
    });
    if (!created.ok) {
      throw new IonUploadError(phase, assetId, created.status);
    }
    const response = object(await created.json());
    const metadata = object(response.assetMetadata);
    const id = metadata.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error("Invalid asset id");
    }
    assetId = id;
    // BIM/CAD responses may list both a collection and viewable tile
    // assets. Complete assetMetadata.id with its onComplete instruction;
    // link a separate tile asset only when there is exactly one.
    const tiles = Array.isArray(response.assets)
      ? response.assets.filter((value) => isTilesAsset(value))
      : [];
    const viewable = tiles.length === 1 && tiles[0] ? tiles[0] : metadata;
    const uploadLocation = location(response.uploadLocation);
    const completion = object(response.onComplete);
    const url = new URL(text(completion.url));
    if (
      url.origin !== new URL(API).origin ||
      url.username ||
      url.password ||
      url.pathname !== `/v1/assets/${id}/uploadComplete` ||
      completion.method !== "POST"
    ) {
      throw new Error("Invalid ion completion instruction");
    }
    const fields = object(completion.fields);
    phase = "upload";
    input.onPhase?.(phase);
    input.signal.throwIfAborted();
    await (deps.putObject ?? putObject)({
      location: uploadLocation,
      key: `${uploadLocation.prefix}${input.fileName}`,
      bytes: input.bytes,
      signal: input.signal,
    });
    phase = "complete";
    input.onPhase?.(phase);
    input.signal.throwIfAborted();
    const completed = await fetchImpl(url.href, {
      method: "POST",
      headers,
      redirect: "error",
      signal: input.signal,
      body: JSON.stringify(fields),
    });
    if (!completed.ok) {
      throw new IonUploadError(phase, assetId, completed.status);
    }
    const viewableId = typeof viewable.id === "number" ? viewable.id : assetId;
    return {
      assetId: viewableId,
      ...(typeof viewable.name === "string" && viewable.name.trim()
        ? { name: viewable.name }
        : {}),
      ...(viewableId === assetId ? {} : { containerAssetId: assetId }),
    };
  } catch (error) {
    if (input.signal.aborted) {
      throw error;
    }
    // Never expose arbitrary server/SDK text, which may echo credentials.
    if (error instanceof IonUploadError) {
      throw error;
    }
    throw new IonUploadError(phase, assetId);
  }
}
