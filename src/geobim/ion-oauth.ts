/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * "Sign in with Cesium ion" for the ion upload, ported from ifc.geobim.app
 * (apps/viewer/src/lib/ion/ion-oauth.ts): OAuth 2 authorization code with
 * PKCE, see https://cesium.com/learn/ion/ion-oauth2/.
 *
 * The popup goes to ion, ion sends it back to `/oauth/ion/callback.html`,
 * which hands the URL over a BroadcastChannel (pkce.ts). The code is
 * exchanged at api.cesium.com (CORS allows it) with a JSON body.
 *
 * The access token is kept for this browser tab only (sessionStorage).
 *
 * The client id belongs to the ion OAuth app registered for
 * georef.geobim.app (redirect URI
 * https://georef.geobim.app/oauth/ion/callback.html). It comes from
 * VITE_CESIUM_ION_OAUTH_CLIENT_ID at build time; without it the sign-in is
 * switched off.
 */

import {
  createAuthorizationRequest,
  parseAuthorizationCallback,
  waitForOAuthCallback,
} from "./pkce";

const ION_AUTHORIZE_URL = "https://ion.cesium.com/oauth";
const ION_TOKEN_URL = "https://api.cesium.com/oauth/token";
const ION_UPLOAD_SCOPES = ["assets:list", "assets:read", "assets:write"];
const ION_CALLBACK_PATH = "/oauth/ion/callback.html";

const SESSION_KEY = "georef-geobim:ion-oauth-token";
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
/** Treat a token as gone this long before ion says it expires. */
const EXPIRY_MARGIN_MS = 60 * 1000;

/** Empty when this build has no ion OAuth app. */
export function ionOAuthClientId(): string {
  const value = import.meta.env.VITE_CESIUM_ION_OAUTH_CLIENT_ID as
    string | undefined;
  return typeof value === "string" ? value.trim() : "";
}

export interface IonSessionToken {
  accessToken: string;
  /** Epoch ms */
  expiresAt: number;
}

/** The token endpoint's answer → token, or an Error with ion's reason. */
export function parseIonTokenResponse(
  status: number,
  text: string,
  now: number,
): IonSessionToken {
  let body: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text || "{}") as unknown;
    if (parsed && typeof parsed === "object") {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    // Not JSON.
  }
  const string_ = (key: string) =>
    typeof body[key] === "string" ? body[key] : undefined;
  const access = string_("access_token");
  if (status < 200 || status >= 300 || !access) {
    const why =
      string_("error_description") ??
      string_("message") ??
      string_("error") ??
      `HTTP ${status}`;
    throw new Error(`Cesium ion refused the sign-in: ${why.slice(0, 200)}`);
  }
  const expiresIn = Number(body.expires_in);
  // ion issues about 30 days; without a number, assume that.
  const seconds =
    Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 30 * 86_400;
  return { accessToken: access, expiresAt: now + seconds * 1000 };
}

function session(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function loadSessionIonToken(now = Date.now()): IonSessionToken | null {
  try {
    const value = JSON.parse(
      session()?.getItem(SESSION_KEY) ?? "null",
    ) as Partial<IonSessionToken> | null;
    if (
      !value ||
      typeof value.accessToken !== "string" ||
      typeof value.expiresAt !== "number"
    ) {
      return null;
    }
    if (value.expiresAt - EXPIRY_MARGIN_MS <= now) {
      session()?.removeItem(SESSION_KEY);
      return null;
    }
    return { accessToken: value.accessToken, expiresAt: value.expiresAt };
  } catch {
    return null;
  }
}

export function clearSessionIonToken(): void {
  session()?.removeItem(SESSION_KEY);
}

/**
 * Run the sign-in in `popup` (opened by the caller inside the click handler,
 * or popup blockers eat it). Resolves with the token, also saved for the tab.
 */
export async function signInWithIon(
  popup: Window,
  signal?: AbortSignal,
): Promise<IonSessionToken> {
  const clientId = ionOAuthClientId();
  if (!clientId) {
    throw new Error("Cesium ion sign-in is not set up on this site.");
  }
  const origin = globalThis.location.origin;
  const redirectUri = `${origin}${ION_CALLBACK_PATH}`;
  const request = await createAuthorizationRequest({
    authorizationEndpoint: ION_AUTHORIZE_URL,
    clientId,
    redirectUri,
    scope: ION_UPLOAD_SCOPES.join(" "),
  });
  const callback = waitForOAuthCallback({
    expectedState: request.state,
    timeoutMs: SIGN_IN_TIMEOUT_MS,
    signal,
  });
  popup.location.href = request.url;
  const code = parseAuthorizationCallback(await callback, {
    origin,
    state: request.state,
  });
  const response = await fetch(ION_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: request.codeVerifier,
    }),
    signal,
  });
  const token = parseIonTokenResponse(
    response.status,
    await response.text(),
    Date.now(),
  );
  session()?.setItem(SESSION_KEY, JSON.stringify(token));
  return token;
}
