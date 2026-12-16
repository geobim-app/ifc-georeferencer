/**
 * "Publish" next to the download (georef.geobim.app): upload the
 * georeferenced IFC to geoBIM.app (plugin token) or to Cesium ion (OAuth
 * sign-in), like the geoBIM.app plugins for Rhino and Revit and the publish
 * dialog of ifc.geobim.app.
 *
 * The IFC comes from the same `build()` as the download, so the save guards
 * apply. Nothing leaves the browser until the user presses Publish.
 */

import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  Checkbox,
  Dialog,
  DialogTrigger,
  Heading,
  Input,
  Label,
  Modal,
  ModalOverlay,
  RadioGroup,
  TextField,
} from "react-aria-components";
import { CheckIcon, ExternalLinkIcon } from "@radix-ui/react-icons";
import { Button } from "../components/input/button";
import { RadioButton } from "../components/input/radio-button";
import { emitLog } from "../lib/log";
import {
  GEOBIM_SERVERS,
  GeoBimApiError,
  type GeoBimServerId,
  isValidSlug,
  jobStatus,
  loadPluginToken,
  loadServerId,
  modelUrl,
  rememberSlug,
  rememberedSlug,
  savePluginToken,
  saveServerId,
  serverUrl,
  uploadModel,
  whoAmI,
} from "./geobim-api";
import {
  clearSessionIonToken,
  ionOAuthClientId,
  loadSessionIonToken,
  signInWithIon,
} from "./ion-oauth";
import {
  IonUploadError,
  type IonUploadPhase,
  ionAssetUrl,
  uploadToCesiumIon,
} from "./ion-upload";
import geobimIcon from "./icons/geobim.svg";
import ionIcon from "./icons/ion.svg";

const POLL_MS = 3000;
const TARGET_KEY = "georef-geobim:publish-target";

type Target = "geobim" | "ion";

type Phase =
  | { kind: "idle" }
  | { kind: "busy"; text: string }
  | { kind: "converting"; slug: string; text: string }
  | { kind: "done"; slug: string; replaced: boolean; warning?: string }
  | { kind: "ion-done"; assetId: number }
  | { kind: "failed"; text: string; assetId?: number };

const ION_PHASE_TEXT: Record<IonUploadPhase, string> = {
  create: "Creating the asset on Cesium ion…",
  upload: "Uploading the IFC to Cesium ion…",
  complete: "Starting the tiling on Cesium ion…",
};

function loadTarget(): Target {
  try {
    return localStorage.getItem(TARGET_KEY) === "ion" ? "ion" : "geobim";
  } catch {
    return "geobim";
  }
}

function saveTarget(target: Target) {
  try {
    localStorage.setItem(TARGET_KEY, target);
  } catch {
    // Private mode: the choice is just not remembered.
  }
}

const baseName = (name: string) => name.replace(/\.[^.]+$/, "");

/** `<name>.ifc` with only characters that every server accepts. */
function uploadFileName(name: string): string {
  const safe = baseName(name)
    .replaceAll(/[^\w.-]+/g, "_")
    .replaceAll(/^_+|_+$/g, "");
  return `${safe || "model"}.ifc`;
}

function errorText(error: unknown): string {
  if (error instanceof GeoBimApiError) {
    if (error.status === 401) {
      return `geoBIM.app did not accept the token: ${error.message}`;
    }
    if (error.status === 403) {
      return `This token may not upload: ${error.message}`;
    }
    return error.message;
  }
  if (error instanceof IonUploadError) {
    return error.reason === "authorization"
      ? "Cesium ion refused the upload. Sign in again, with permission to write assets."
      : `Cesium ion upload failed at step "${error.phase}" (HTTP ${error.status ?? "—"}).`;
  }
  return error instanceof Error ? error.message : String(error);
}

interface PublishButtonProps {
  filename: string;
  /** One line: where the model will lie (CRS, E/N/H, rotation). */
  locationSummary: string | null;
  isDisabled: boolean;
  /** The georeferenced IFC, or null when saving is not allowed. */
  build: () => Promise<Blob | null>;
}

export function PublishButton({
  filename,
  locationSummary,
  isDisabled,
  build,
}: PublishButtonProps) {
  return (
    <DialogTrigger>
      <Button
        variant="secondary"
        size="md"
        isDisabled={isDisabled}
        className="w-full"
      >
        <img src={geobimIcon} alt="" aria-hidden className="size-4" />
        Publish to geoBIM.app / Cesium ion
      </Button>

      <ModalOverlay className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
        <Modal className="w-full max-w-lg rounded-lg bg-white shadow-xl outline-none">
          <Dialog className="space-y-4 p-4 outline-none">
            {({ close }) => (
              <PublishDialogBody
                filename={filename}
                locationSummary={locationSummary}
                build={build}
                onClose={close}
              />
            )}
          </Dialog>
        </Modal>
      </ModalOverlay>
    </DialogTrigger>
  );
}

interface PublishDialogBodyProps {
  filename: string;
  locationSummary: string | null;
  build: () => Promise<Blob | null>;
  onClose: () => void;
}

function PublishDialogBody({
  filename,
  locationSummary,
  build,
  onClose,
}: PublishDialogBodyProps) {
  const [target, setTarget] = useState<Target>(loadTarget);
  const [name, setName] = useState(() => baseName(filename));
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const abortRef = useRef<AbortController | null>(null);

  // geoBIM.app
  const [serverId, setServerId] = useState<GeoBimServerId>(loadServerId);
  const server = serverUrl(serverId);
  const [token, setToken] = useState(loadPluginToken);
  const [rememberToken, setRememberToken] = useState(
    () => loadPluginToken() !== "",
  );
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const remembered = rememberedSlug(server, filename);
  const [replace, setReplace] = useState(remembered !== "");

  // Cesium ion
  const [ionToken, setIonToken] = useState(
    () => loadSessionIonToken()?.accessToken ?? "",
  );
  const [ionSignInBusy, setIonSignInBusy] = useState(false);
  const ionClientId = ionOAuthClientId();

  // Closing the dialog cancels a running upload or sign-in.
  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  function newAbort(): AbortController {
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;
    return abort;
  }

  function chooseTarget(value: string) {
    const next: Target = value === "ion" ? "ion" : "geobim";
    setTarget(next);
    saveTarget(next);
    setPhase({ kind: "idle" });
  }

  function chooseServer(value: string) {
    const known = GEOBIM_SERVERS.find((s) => s.id === value);
    if (!known) {
      return;
    }
    setServerId(known.id);
    saveServerId(known.id);
    setCheck(null);
    setReplace(rememberedSlug(serverUrl(known.id), filename) !== "");
  }

  function keepToken() {
    if (rememberToken) {
      savePluginToken(token.trim());
    }
  }

  async function testConnection() {
    setCheck(null);
    try {
      const who = await whoAmI(server, token.trim());
      const via = who.label ? `token "${who.label}"` : "plugin token";
      setCheck({
        ok: true,
        text: `Connected to ${new URL(server).host} (${via}).`,
      });
      keepToken();
    } catch (error) {
      setCheck({ ok: false, text: errorText(error) });
    }
  }

  function signInIon() {
    // Opened synchronously in the click, or popup blockers eat it.
    const popup = window.open(
      "about:blank",
      "georef-geobim-ion-oauth",
      "width=520,height=720",
    );
    if (!popup || popup.closed) {
      setPhase({
        kind: "failed",
        text: "The browser blocked the sign-in window. Allow pop-ups for this site and try again.",
      });
      return;
    }
    const abort = newAbort();
    setIonSignInBusy(true);
    setPhase({ kind: "idle" });
    signInWithIon(popup, abort.signal)
      .then((signedIn) => {
        setIonToken(signedIn.accessToken);
      })
      .catch((error: unknown) => {
        popup.close();
        if (!abort.signal.aborted) {
          setPhase({ kind: "failed", text: errorText(error) });
        }
      })
      .finally(() => {
        if (abortRef.current === abort) {
          abortRef.current = null;
          setIonSignInBusy(false);
        }
      });
  }

  function signOutIon() {
    clearSessionIonToken();
    setIonToken("");
  }

  async function pollGeobim(
    jobId: string,
    slug: string,
    replaced: boolean,
    signal: AbortSignal,
  ) {
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      signal.throwIfAborted();
      const status = await jobStatus(server, token.trim(), jobId, signal);
      if (status.status === "done") {
        setPhase({ kind: "done", slug, replaced, warning: status.warning });
        return;
      }
      if (status.status === "error") {
        setPhase({
          kind: "failed",
          text: `geoBIM.app could not convert the model: ${status.message ?? "?"}`,
        });
        return;
      }
      setPhase({
        kind: "converting",
        slug,
        text:
          status.status === "queued"
            ? "Waiting for the conversion on geoBIM.app…"
            : `Converting on geoBIM.app…${status.warning ? ` (${status.warning})` : ""}`,
      });
    }
  }

  async function publishGeobim(blob: Blob, signal: AbortSignal) {
    const replaceSlug = replace ? remembered : "";
    if (replace && !isValidSlug(replaceSlug)) {
      setPhase({ kind: "failed", text: "The earlier upload is unknown here." });
      return;
    }
    keepToken();
    const fileName = uploadFileName(filename);
    const result = await uploadModel({
      server,
      credential: token.trim(),
      blob,
      fileName,
      name: name.trim() || baseName(filename),
      ...(replaceSlug ? { replaceSlug } : {}),
      signal,
      onProgress: (fraction) => {
        setPhase({
          kind: "busy",
          text: `Uploading ${fileName}… ${Math.round(fraction * 100)} %`,
        });
      },
    });
    rememberSlug(server, filename, result.slug);
    setReplace(true);
    emitLog({
      message: `Published to ${new URL(server).host} as "${result.slug}"${result.replaced ? " (replaced)" : ""}`,
    });
    if (result.status === "done") {
      setPhase({ kind: "done", slug: result.slug, replaced: result.replaced });
      return;
    }
    setPhase({
      kind: "converting",
      slug: result.slug,
      text: "Waiting for the conversion on geoBIM.app…",
    });
    await pollGeobim(result.jobId, result.slug, result.replaced, signal);
  }

  async function publishIon(blob: Blob, signal: AbortSignal) {
    const result = await uploadToCesiumIon({
      token: ionToken,
      name: name.trim() || baseName(filename),
      fileName: uploadFileName(filename),
      bytes: new Uint8Array(await blob.arrayBuffer()),
      signal,
      onPhase: (step) => {
        setPhase({ kind: "busy", text: ION_PHASE_TEXT[step] });
      },
    });
    emitLog({ message: `Published to Cesium ion as asset ${result.assetId}` });
    setPhase({ kind: "ion-done", assetId: result.assetId });
  }

  async function publish() {
    const abort = newAbort();
    setPhase({ kind: "busy", text: "Writing the georeferenced IFC…" });
    try {
      const blob = await build();
      if (!blob) {
        setPhase({
          kind: "failed",
          text: "The model cannot be saved yet: see the message in the sidebar.",
        });
        return;
      }
      abort.signal.throwIfAborted();
      await (target === "geobim"
        ? publishGeobim(blob, abort.signal)
        : publishIon(blob, abort.signal));
    } catch (error) {
      if (abort.signal.aborted) {
        setPhase({ kind: "idle" });
        return;
      }
      setPhase({
        kind: "failed",
        text: errorText(error),
        ...(error instanceof IonUploadError && error.assetId !== undefined
          ? { assetId: error.assetId }
          : {}),
      });
    } finally {
      if (abortRef.current === abort) {
        abortRef.current = null;
      }
    }
  }

  function cancel() {
    abortRef.current?.abort();
  }

  const running =
    phase.kind === "busy" || phase.kind === "converting" || ionSignInBusy;
  const canPublish =
    !running && (target === "geobim" ? token.trim() !== "" : ionToken !== "");

  return (
    <>
      <div className="flex items-center gap-3">
        <img
          src={target === "ion" ? ionIcon : geobimIcon}
          alt=""
          aria-hidden
          className="size-9"
        />
        <div>
          <Heading
            slot="title"
            className="text-base font-semibold text-slate-900"
          >
            Publish the georeferenced model
          </Heading>
          <p className="text-xs text-slate-500">{filename}</p>
        </div>
      </div>

      <p className="text-xs text-slate-600">
        This uploads the georeferenced IFC to the service you choose below.
        Nothing leaves your browser until you press Publish.
      </p>

      {locationSummary && (
        <p className="rounded border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-700">
          {locationSummary}
        </p>
      )}

      <RadioGroup
        value={target}
        onChange={chooseTarget}
        isDisabled={running}
        aria-label="Publish to"
        className="grid grid-cols-2 gap-2"
      >
        <RadioButton
          value="geobim"
          className="flex items-center gap-2 rounded-lg border border-slate-200 p-3 text-sm data-selected:border-slate-900"
        >
          geoBIM.app
        </RadioButton>
        <RadioButton
          value="ion"
          className="flex items-center gap-2 rounded-lg border border-slate-200 p-3 text-sm data-selected:border-slate-900"
        >
          Cesium ion
        </RadioButton>
      </RadioGroup>

      <TextField value={name} onChange={setName} isDisabled={running}>
        <Label className="block text-xs font-medium text-slate-600">Name</Label>
        <Input className="mt-1 block w-full rounded border border-slate-300 px-2 py-1.5 text-sm outline-none focus:border-slate-500" />
      </TextField>

      {target === "geobim" ? (
        <div className="space-y-3">
          <RadioGroup
            value={serverId}
            onChange={chooseServer}
            isDisabled={running}
            className="space-y-1"
          >
            <Label className="block text-xs font-medium text-slate-600">
              Server
            </Label>
            <div className="flex gap-4">
              {GEOBIM_SERVERS.map((s) => (
                <RadioButton
                  key={s.id}
                  value={s.id}
                  className="flex items-center gap-1.5 text-sm"
                >
                  {s.label}
                </RadioButton>
              ))}
            </div>
          </RadioGroup>

          <TextField
            value={token}
            onChange={(value) => {
              setToken(value);
              setCheck(null);
            }}
            isDisabled={running}
            type="password"
          >
            <Label className="block text-xs font-medium text-slate-600">
              Plugin token (gbp_…, created on geoBIM.app)
            </Label>
            <div className="mt-1 flex gap-2">
              <Input
                autoComplete="off"
                className="block w-full rounded border border-slate-300 px-2 py-1.5 font-mono text-sm outline-none focus:border-slate-500"
              />
              <Button
                variant="secondary"
                size="sm"
                isDisabled={running || token.trim() === ""}
                onPress={() => {
                  void testConnection();
                }}
              >
                Test
              </Button>
            </div>
          </TextField>
          {check && (
            <p
              className={`text-xs ${check.ok ? "text-emerald-700" : "text-red-700"}`}
            >
              {check.text}
            </p>
          )}

          <Checkbox
            isSelected={rememberToken}
            onChange={(selected) => {
              setRememberToken(selected);
              if (!selected) {
                savePluginToken("");
              }
            }}
            isDisabled={running}
            className="group flex items-center gap-2 text-xs text-slate-700"
          >
            <CheckboxBox />
            Remember the token in this browser
          </Checkbox>

          {remembered && (
            <Checkbox
              isSelected={replace}
              onChange={setReplace}
              isDisabled={running}
              className="group flex items-center gap-2 text-xs text-slate-700"
            >
              <CheckboxBox />
              Replace the earlier upload (same link: {remembered})
            </Checkbox>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {ionToken && (
            <p className="flex items-center gap-2 text-xs text-slate-700">
              <CheckIcon className="text-emerald-700" />
              Signed in to Cesium ion for this tab.
              <Button
                variant="ghost"
                size="sm"
                isDisabled={running}
                onPress={signOutIon}
              >
                Sign out
              </Button>
            </p>
          )}
          {!ionToken && ionClientId && (
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                isDisabled={running}
                onPress={signInIon}
              >
                <img src={ionIcon} alt="" aria-hidden className="size-4" />
                Sign in with Cesium ion
              </Button>
              {ionSignInBusy && (
                <Button variant="ghost" size="sm" onPress={cancel}>
                  Cancel
                </Button>
              )}
            </div>
          )}
          {!ionToken && !ionClientId && (
            <p className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              Cesium ion sign-in is not set up on this site.
            </p>
          )}
          <p className="text-xs text-slate-500">
            Cesium ion tiles the IFC and places it by its IfcMapConversion.
          </p>
        </div>
      )}

      <PhaseView phase={phase} server={server} />

      <div className="flex items-center justify-end gap-2 pt-1">
        {running && !ionSignInBusy ? (
          <Button variant="ghost" size="sm" onPress={cancel}>
            Cancel upload
          </Button>
        ) : (
          <Button variant="ghost" size="sm" onPress={onClose}>
            Close
          </Button>
        )}
        <Button
          variant="primary"
          size="sm"
          isDisabled={!canPublish}
          onPress={() => {
            void publish();
          }}
        >
          Publish
        </Button>
      </div>
    </>
  );
}

function CheckboxBox() {
  return (
    <span className="flex size-3.5 items-center justify-center rounded-sm border border-slate-400 group-data-selected:border-slate-900 group-data-selected:bg-slate-900">
      <CheckIcon className="hidden size-3 text-white group-data-selected:block" />
    </span>
  );
}

function PhaseView({ phase, server }: { phase: Phase; server: string }) {
  switch (phase.kind) {
    case "idle": {
      return null;
    }
    case "busy":
    case "converting": {
      return (
        <p className="flex items-center gap-2 text-xs text-slate-700">
          <span
            aria-hidden
            className="size-3 animate-spin rounded-full border-2 border-slate-300 border-t-slate-700"
          />
          {phase.text}
        </p>
      );
    }
    case "done": {
      return (
        <div className="space-y-1 rounded border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
          <p>
            {phase.replaced
              ? "Updated on geoBIM.app (same link)."
              : "Published on geoBIM.app."}
            {phase.warning ? ` Note: ${phase.warning}` : ""}
          </p>
          <ResultLink href={modelUrl(server, phase.slug)}>
            Open in geoBIM.app
          </ResultLink>
        </div>
      );
    }
    case "ion-done": {
      return (
        <div className="space-y-1 rounded border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
          <p>Uploaded to Cesium ion. ion is tiling the model now.</p>
          <ResultLink href={ionAssetUrl(phase.assetId)}>
            Open asset {phase.assetId} on Cesium ion
          </ResultLink>
        </div>
      );
    }
    case "failed": {
      return (
        <div className="space-y-1 rounded border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800">
          <p>{phase.text}</p>
          {phase.assetId !== undefined && (
            <ResultLink href={ionAssetUrl(phase.assetId)}>
              Asset {phase.assetId} on Cesium ion
            </ResultLink>
          )}
        </div>
      );
    }
  }
}

function ResultLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="inline-flex items-center gap-1 font-medium underline"
    >
      {children}
      <ExternalLinkIcon />
    </a>
  );
}
