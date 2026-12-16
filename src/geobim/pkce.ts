/**
 * Minimal OAuth 2 authorization code + PKCE helpers for a browser popup
 * (RFC 7636, S256). The popup lands on a static callback page on this
 * origin (public/oauth/<provider>/callback.html), which posts the full
 * callback URL on a BroadcastChannel; the waiting tab checks `state` and
 * exchanges the code.
 */

export const OAUTH_CALLBACK_CHANNEL = "georef-geobim:oauth-callback";

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function randomString(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

export async function codeChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return base64Url(new Uint8Array(digest));
}

export interface AuthorizationRequest {
  url: string;
  state: string;
  codeVerifier: string;
}

export async function createAuthorizationRequest(options: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scope: string;
}): Promise<AuthorizationRequest> {
  // 32 random bytes → 43 base64url chars, the RFC 7636 minimum length.
  const codeVerifier = randomString(32);
  const state = randomString(16);
  const url = new URL(options.authorizationEndpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    scope: options.scope,
    state,
    code_challenge: await codeChallengeS256(codeVerifier),
    code_challenge_method: "S256",
  }).toString();
  return { url: url.href, state, codeVerifier };
}

/** The `code` from a callback URL, after checking origin, state and errors. */
export function parseAuthorizationCallback(
  callbackUrl: string,
  expected: { origin: string; state: string },
): string {
  const url = new URL(callbackUrl);
  if (url.origin !== expected.origin) {
    throw new Error("Sign-in returned to an unexpected address.");
  }
  const parameters = url.searchParams;
  if (parameters.get("state") !== expected.state) {
    throw new Error("Sign-in answer does not belong to this request.");
  }
  const error = parameters.get("error");
  if (error) {
    const description = parameters.get("error_description");
    throw new Error(`Sign-in refused: ${(description ?? error).slice(0, 200)}`);
  }
  const code = parameters.get("code");
  if (!code) {
    throw new Error("Sign-in answer has no authorization code.");
  }
  return code;
}

interface CallbackMessage {
  type?: unknown;
  state?: unknown;
  url?: unknown;
}

/** Resolves with the callback URL whose `state` matches. */
export function waitForOAuthCallback(options: {
  expectedState: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const channel = new BroadcastChannel(OAUTH_CALLBACK_CHANNEL);
    let timer = 0;

    function finish() {
      globalThis.clearTimeout(timer);
      channel.close();
      options.signal?.removeEventListener("abort", onAbort);
    }
    function onAbort() {
      finish();
      reject(new DOMException("Sign-in cancelled", "AbortError"));
    }

    channel.addEventListener("message", (event: MessageEvent) => {
      const data = event.data as CallbackMessage | null;
      if (
        data?.type !== OAUTH_CALLBACK_CHANNEL ||
        data.state !== options.expectedState ||
        typeof data.url !== "string"
      ) {
        return;
      }
      finish();
      resolve(data.url);
    });
    timer = globalThis.setTimeout(() => {
      finish();
      reject(new Error("Sign-in timed out. Try again."));
    }, options.timeoutMs);
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}
