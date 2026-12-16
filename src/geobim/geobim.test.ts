import { describe, expect, it } from "vitest";
import {
  errorFrom,
  isValidSlug,
  modelUrl,
  parseUploadResponse,
  slugKey,
} from "./geobim-api";
import { parseIonTokenResponse } from "./ion-oauth";
import {
  IonUploadError,
  type IonS3Request,
  uploadToCesiumIon,
} from "./ion-upload";
import {
  codeChallengeS256,
  createAuthorizationRequest,
  parseAuthorizationCallback,
} from "./pkce";

describe("geobim-api", () => {
  it("builds the model link", () => {
    expect(modelUrl("https://viewer.geobim.app/", "my_model")).toBe(
      "https://viewer.geobim.app/?model=my_model",
    );
  });

  it("accepts only server slugs", () => {
    expect(isValidSlug("abc_123")).toBe(true);
    expect(isValidSlug("ABC")).toBe(false);
    expect(isValidSlug("a/b")).toBe(false);
    expect(isValidSlug("")).toBe(false);
  });

  it("keys slugs per server and model name", () => {
    expect(slugKey("https://x", " Model.IFC ")).toBe("https://x|model.ifc");
  });

  it("reads the server's error text or falls back to the status", () => {
    expect(errorFrom(401, '{"error":"bad token"}').message).toBe("bad token");
    expect(errorFrom(500, "<html>").message).toBe("HTTP 500");
    expect(errorFrom(0, "").status).toBe(0);
  });

  it("parses an upload answer", () => {
    expect(
      parseUploadResponse('{"jobId":"j1","slug":"s1","replace":true}'),
    ).toEqual({ jobId: "j1", slug: "s1", replaced: true });
    expect(parseUploadResponse('{"jobId":"j1"}')).toBeNull();
    expect(parseUploadResponse("nope")).toBeNull();
  });
});

describe("pkce", () => {
  it("derives the S256 challenge as base64url(sha256(verifier))", async () => {
    // Reference from Node: createHash("sha256").update(v).digest("base64url").
    await expect(
      codeChallengeS256("dBjftJeZ4CVP-mJ0vy7sNQpN4l1tdbrmL9Ilb7XFGIs"),
    ).resolves.toBe("7wNj_hDW8xoFbb0db4N1I9u4MYT2PkLboqVCY7IaGX4");
  });

  it("puts PKCE and state into the authorization URL", async () => {
    const request = await createAuthorizationRequest({
      authorizationEndpoint: "https://ion.cesium.com/oauth",
      clientId: "42",
      redirectUri: "https://georef.geobim.app/oauth/ion/callback.html",
      scope: "assets:write",
    });
    const url = new URL(request.url);
    expect(url.searchParams.get("client_id")).toBe("42");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe(request.state);
    expect(request.codeVerifier).toHaveLength(43);
  });

  it("checks origin and state of the callback", () => {
    const expected = { origin: "https://georef.geobim.app", state: "s" };
    expect(
      parseAuthorizationCallback(
        "https://georef.geobim.app/oauth/ion/callback.html?code=c&state=s",
        expected,
      ),
    ).toBe("c");
    expect(() =>
      parseAuthorizationCallback(
        "https://evil.example/cb?code=c&state=s",
        expected,
      ),
    ).toThrow();
    expect(() =>
      parseAuthorizationCallback(
        "https://georef.geobim.app/cb?code=c&state=other",
        expected,
      ),
    ).toThrow();
    expect(() =>
      parseAuthorizationCallback(
        "https://georef.geobim.app/cb?error=access_denied&state=s",
        expected,
      ),
    ).toThrow(/access_denied/);
  });
});

describe("ion-oauth", () => {
  it("reads the token and its lifetime", () => {
    expect(
      parseIonTokenResponse(200, '{"access_token":"t","expires_in":60}', 1000),
    ).toEqual({ accessToken: "t", expiresAt: 61_000 });
  });

  it("reports ion's reason on refusal", () => {
    expect(() =>
      parseIonTokenResponse(400, '{"error_description":"bad code"}', 0),
    ).toThrow(/bad code/);
  });
});

function fakeFetch(answers: Array<Response>): typeof fetch {
  return () => {
    const next = answers.shift();
    if (!next) {
      throw new Error("unexpected request");
    }
    return Promise.resolve(next);
  };
}

describe("ion-upload", () => {
  const createdAnswer = {
    assetMetadata: { id: 7, name: "m" },
    assets: [{ id: 8, type: "3DTILES", name: "m tiles" }],
    uploadLocation: {
      bucket: "b",
      prefix: "p/",
      accessKey: "a",
      secretAccessKey: "s",
      sessionToken: "t",
    },
    onComplete: {
      method: "POST",
      url: "https://api.cesium.com/v1/assets/7/uploadComplete",
      fields: { x: 1 },
    },
  };

  it("creates, uploads and completes", async () => {
    const puts: Array<IonS3Request> = [];
    const result = await uploadToCesiumIon(
      {
        token: "tok",
        name: "Model",
        fileName: "model.ifc",
        bytes: new Uint8Array([1, 2, 3]),
        signal: new AbortController().signal,
      },
      {
        fetchImpl: fakeFetch([
          Response.json(createdAnswer),
          new Response(null, { status: 204 }),
        ]),
        putObject: (request) => {
          puts.push(request);
          return Promise.resolve();
        },
      },
    );
    expect(puts[0]?.key).toBe("p/model.ifc");
    expect(result).toEqual({
      assetId: 8,
      name: "m tiles",
      containerAssetId: 7,
    });
  });

  it("names a missing write permission", async () => {
    const error = await uploadToCesiumIon(
      {
        token: "tok",
        name: "Model",
        fileName: "model.ifc",
        bytes: new Uint8Array([1]),
        signal: new AbortController().signal,
      },
      { fetchImpl: fakeFetch([new Response(null, { status: 404 })]) },
    ).catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(IonUploadError);
    expect((error as IonUploadError).reason).toBe("authorization");
  });

  it("refuses a completion URL for another asset", async () => {
    const error = await uploadToCesiumIon(
      {
        token: "tok",
        name: "Model",
        fileName: "model.ifc",
        bytes: new Uint8Array([1]),
        signal: new AbortController().signal,
      },
      {
        fetchImpl: fakeFetch([
          Response.json({
            ...createdAnswer,
            onComplete: {
              ...createdAnswer.onComplete,
              url: "https://api.cesium.com/v1/assets/99/uploadComplete",
            },
          }),
        ]),
        putObject: () => Promise.reject(new Error("must not upload")),
      },
    ).catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(IonUploadError);
    expect((error as IonUploadError).phase).toBe("create");
  });
});
