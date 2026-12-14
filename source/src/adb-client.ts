import A11Y_ENABLE_SCRIPT from "./a11y-enable.sh?raw";
import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import {
  AdbDaemonWebUsbDevice,
  AdbDaemonWebUsbDeviceManager,
} from "@yume-chan/adb-daemon-webusb";
import type { ReadableStream as TangoReadableStream } from "@yume-chan/stream-extra";
import { summarizeProbe, liveHebrewSummary } from "./hab-report";
import {
  InstallerError,
  errorMessage,
  isUserCancelledPicker,
  looksLikeAuthFailure,
  looksLikeDisconnect,
} from "./errors";

/** Shown on the car ADB authorization dialog (Android 11+ paired devices). */
const CREDENTIAL_NAME = "AZDrive";

const credentialStore = new AdbWebCredentialStore(CREDENTIAL_NAME);

export type WebUsbSupport = "ok" | "insecure" | "unsupported";

export interface DeviceInfo {
  usbName: string;
  serial: string;
  model?: string;
  manufacturer?: string;
  product?: string;
  buildId?: string;
}

export interface CarSession {
  adb: Adb;
  device: AdbDaemonWebUsbDevice;
  info: DeviceInfo;
  close(): Promise<void>;
}

export type StatusFn = (message: string) => void;
export type ProgressFn = (sent: number, total: number) => void;

export interface InstallResult {
  output: string;
  remotePath: string;
  success: boolean;
}

export function getWebUsbSupport(): WebUsbSupport {
  if (AdbDaemonWebUsbDeviceManager.BROWSER) return "ok";
  if (typeof window !== "undefined" && !window.isSecureContext) return "insecure";
  return "unsupported";
}

function withProgress(
  file: File,
  onProgress?: ProgressFn,
): TangoReadableStream<Uint8Array> {
  let sent = 0;
  const total = file.size;
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      sent += chunk.byteLength;
      onProgress?.(Math.min(sent, total), total);
      controller.enqueue(chunk);
    },
    flush() {
      onProgress?.(total, total);
    },
  });
  // DOM ReadableStream typings are not identical to Tango's stream typings.
  return file.stream().pipeThrough(transform) as unknown as TangoReadableStream<Uint8Array>;
}

export async function looksLikeApk(file: File): Promise<boolean> {
  if (file.size < 4) return false;
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  // APK is a ZIP: PK\x03\x04, PK\x05\x06 (empty), or PK\x07\x08
  return head[0] === 0x50 && head[1] === 0x4b;
}

export function safeApkFileName(original: string): string {
  const base = original.replace(/^.*[/\\]/, "");
  const sanitized =
    base.replace(/[^\w.-]+/g, "_").replace(/^\.+/, "") || "app.apk";
  const withExt = /\.apk$/i.test(sanitized) ? sanitized : `${sanitized}.apk`;
  if (withExt.length <= 80) return withExt;
  return `${withExt.slice(0, 76)}.apk`;
}

export function isPmSuccess(output: string): boolean {
  return /success/i.test(output);
}

export function isSignatureMismatch(output: string): boolean {
  return /INSTALL_FAILED_UPDATE_INCOMPATIBLE|INSTALL_FAILED_SHARED_USER_INCOMPATIBLE|signatures do not match already installed|Signature mismatch|inconsistent certificates/i.test(output);
}

export const AURORA_PKG = "com.aurora.store";
export const JDRIVE_DEBUG_PKG = "com.azran.jdrive.debug";

/** Best-effort uninstall of a known package name (no user input). */
export async function uninstallPackage(session: CarSession, pkg: string): Promise<string> {
  if (!/^[A-Za-z][A-Za-z0-9._]+$/.test(pkg)) {
    return `refused: invalid package name`;
  }
  return shellSafe(
    session,
    `pm uninstall ${pkg} 2>&1
pm path ${pkg} 2>&1`,
    20000,
  );
}

function packageGone(output: string): boolean {
  // "Success" from pm uninstall, or pm path no longer prints "package:"
  if (/success/i.test(output)) return true;
  const pathLines = output.split("\n").filter((l) => /package:/.test(l) && !/uninstall/i.test(l));
  return pathLines.length === 0;
}

async function readProp(adb: Adb, key: string): Promise<string | undefined> {
  try {
    const value = (await adb.getProp(key)).trim();
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

async function readDeviceInfo(
  adb: Adb,
  device: AdbDaemonWebUsbDevice,
): Promise<DeviceInfo> {
  const [model, manufacturer, serialProp, buildId] = await Promise.all([
    readProp(adb, "ro.product.model"),
    readProp(adb, "ro.product.manufacturer"),
    readProp(adb, "ro.serialno"),
    readProp(adb, "ro.build.display.id"),
  ]);

  return {
    usbName: device.name || device.raw.productName || "Android",
    serial: serialProp || device.serial || adb.serial,
    model: model || adb.banner.model,
    manufacturer,
    product: adb.banner.product,
    buildId,
  };
}

export async function connectToCar(onStatus?: StatusFn): Promise<CarSession> {
  const support = getWebUsbSupport();
  if (support === "insecure") {
    throw new InstallerError(
      "insecure-context",
      "WebUSB works only on HTTPS or localhost. Open this page in Chrome or Edge at http://localhost or over HTTPS.",
    );
  }
  if (support !== "ok") {
    throw new InstallerError(
      "webusb-unsupported",
      "WebUSB is not available. Use Chrome or Edge (not Firefox or Safari).",
    );
  }

  const manager = AdbDaemonWebUsbDeviceManager.BROWSER;
  if (!manager) {
    throw new InstallerError(
      "webusb-unsupported",
      "WebUSB is not available in this browser.",
    );
  }

  onStatus?.("Select the car in the browser device picker…");
  let device: AdbDaemonWebUsbDevice | undefined;
  try {
    device = await manager.requestDevice();
  } catch (error) {
    if (isUserCancelledPicker(error)) {
      throw new InstallerError(
        "no-device",
        "No device was selected. Connect the A-to-A cable and try again.",
      );
    }
    throw error;
  }
  if (!device) {
    throw new InstallerError(
      "no-device",
      "No device was selected. Connect the A-to-A cable and try again.",
    );
  }

  onStatus?.("Opening the USB connection…");
  let connection: Awaited<ReturnType<AdbDaemonWebUsbDevice["connect"]>>;
  try {
    connection = await device.connect();
  } catch (error) {
    if (error instanceof AdbDaemonWebUsbDevice.DeviceBusyError) {
      throw new InstallerError(
        "device-busy",
        "The USB interface is already claimed by another program. Quit Android Studio and run adb kill-server, then try again.",
        errorMessage(error),
      );
    }
    if (looksLikeDisconnect(error)) {
      throw new InstallerError(
        "disconnected",
        "The USB connection failed. Check the A-to-A cable and the car USB port, then try again.",
        errorMessage(error),
      );
    }
    throw error;
  }

  onStatus?.(
    "Waiting for authorization on the car screen. Tap Allow (and preferably Always allow)…",
  );
  let adb: Adb;
  try {
    const transport = await AdbDaemonTransport.authenticate({
      serial: device.serial,
      connection,
      credentialStore,
    });
    adb = new Adb(transport);
  } catch (error) {
    try {
      await connection.readable.cancel();
      await connection.writable.close();
    } catch {
      // Connection may already be closed after a failed handshake.
    }
    if (looksLikeAuthFailure(error) || looksLikeDisconnect(error)) {
      throw new InstallerError(
        "auth-rejected",
        "Authorization failed or was declined. Accept the ADB dialog on the car screen and connect again.",
        errorMessage(error),
      );
    }
    throw new InstallerError(
      "auth-rejected",
      "Could not authenticate with the head unit. Accept the ADB dialog on the car screen and connect again.",
      errorMessage(error),
    );
  }

  onStatus?.("Reading device information…");
  const info = await readDeviceInfo(adb, device);

  let closed = false;
  const session: CarSession = {
    adb,
    device,
    info,
    async close() {
      if (closed) return;
      closed = true;
      try {
        await adb.close();
      } catch {
        // Already disconnected is fine.
      }
    },
  };

  void adb.disconnected.then(() => {
    closed = true;
  });

  return session;
}

export async function installApk(
  session: CarSession,
  file: File,
  options?: {
    onStatus?: StatusFn;
    onProgress?: ProgressFn;
    packageName?: string;
    alsoUninstall?: string[];
  },
): Promise<InstallResult> {
  if (!file.name.toLowerCase().endsWith(".apk")) {
    throw new InstallerError(
      "invalid-apk",
      "Please choose a .apk file.",
    );
  }
  if (!(await looksLikeApk(file))) {
    throw new InstallerError(
      "invalid-apk",
      "The selected file does not look like a valid APK (missing ZIP header).",
    );
  }

  const stamp = Date.now();
  const remoteName = `azdrive-${stamp}-${safeApkFileName(file.name)}`;
  const remotePath = `/data/local/tmp/${remoteName}`;
  const remoteDex = `/data/local/tmp/az-session-installer-${stamp}.dex`;

  // 1) Push APK
  const sync = await session.adb.sync();
  try {
    options?.onStatus?.("Pushing the APK to /data/local/tmp…");
    options?.onProgress?.(0, file.size);
    await sync.write({
      filename: remotePath,
      file: withProgress(file, options?.onProgress),
      permission: 0o644,
    });
  } catch (error) {
    try {
      await session.adb.rm(remotePath, { force: true });
    } catch {
      // Best-effort cleanup of a partial push.
    }
    if (looksLikeDisconnect(error)) {
      throw new InstallerError(
        "disconnected",
        "The USB connection dropped while pushing the APK. Check the cable and reconnect.",
        errorMessage(error),
      );
    }
    throw new InstallerError(
      "push-failed",
      "Failed to push the APK to the head unit.",
      errorMessage(error),
    );
  } finally {
    await sync.dispose();
  }

  let output = "";
  let sessionOutput = "";
  try {
    // Remove leftover packages first (e.g. com.azran.jdrive.debug) so only the release app remains.
    for (const extra of options?.alsoUninstall ?? []) {
      const existing = await shellSafe(session, `pm path ${extra} 2>&1`, 15000);
      if (/package:/.test(existing)) {
        options?.onStatus?.(`Uninstalling leftover package ${extra}…`);
        const un = await uninstallPackage(session, extra);
        sessionOutput += `\n[uninstall leftover ${extra}]\n${un}`;
      }
    }

    // Best-effort clear of DISALLOW_INSTALL_APPS — helps fallback; SessionInstaller
    // does not rely on it.
    try {
      await clearInstallRestrictions(session, options?.onStatus);
    } catch (error) {
      if (looksLikeDisconnect(error)) throw error;
    }

    // 2) Primary path: PackageInstaller session via our DEX + app_process
    //    (same technique family as JConfig/JCarTools/DSA — not pm install).
    options?.onStatus?.("Pushing the session installer helper…");
    try {
      await pushSessionInstallerDex(session, remoteDex);
    } catch (error) {
      if (looksLikeDisconnect(error)) {
        throw new InstallerError(
          "disconnected",
          "The USB connection dropped while pushing the installer helper. Check the cable and reconnect.",
          errorMessage(error),
        );
      }
      throw new InstallerError(
        "push-failed",
        "Failed to push the session installer helper to the head unit.",
        errorMessage(error),
      );
    }

    options?.onStatus?.("Installing via PackageInstaller session (app_process)…");
    try {
      output = await runSessionInstaller(session, remoteDex, remotePath);
      sessionOutput = output;
    } catch (error) {
      if (looksLikeDisconnect(error)) {
        throw new InstallerError(
          "disconnected",
          "The USB connection dropped during session install. Check the cable and reconnect.",
          errorMessage(error),
        );
      }
      // Fall through to pm install with the error text preserved.
      output = errorMessage(error);
      sessionOutput = output;
    }

    if (isPmSuccess(output)) {
      return { output: output.trim() || "Success", remotePath, success: true };
    }

    // 3) Last-resort fallback: pm install -r -d -g (FrostNav/JConfig docs style).
    //    Still hits Restriction on locked units — kept for unlocked / engmode cars.
    options?.onStatus?.(
      "Session install did not report Success; falling back to pm install -r -d -g…",
    );
    try {
      output = await shellText(session, [
        "pm",
        "install",
        "-r",
        "-d",
        "-g",
        remotePath,
      ]);
    } catch (error) {
      if (looksLikeDisconnect(error)) {
        throw new InstallerError(
          "disconnected",
          "The USB connection dropped during pm install. Check the cable and reconnect.",
          errorMessage(error),
        );
      }
      output = errorMessage(error);
    }

    if (!isPmSuccess(output) && isInstallRestriction(output)) {
      options?.onStatus?.(
        "Install blocked by user restriction. Clearing no_install_apps and retrying pm…",
      );
      await clearInstallRestrictions(session, options?.onStatus);
      const userIds = await listInstallUserIds(session, options?.onStatus);
      for (const userId of userIds) {
        options?.onStatus?.(
          `Retrying pm install -r -d -g --user ${userId}…`,
        );
        try {
          output = await shellText(session, [
            "pm",
            "install",
            "-r",
            "-d",
            "-g",
            "--user",
            userId,
            remotePath,
          ]);
        } catch (error) {
          if (looksLikeDisconnect(error)) {
            throw new InstallerError(
              "disconnected",
              "The USB connection dropped during pm install. Check the cable and reconnect.",
              errorMessage(error),
            );
          }
          options?.onStatus?.(
            `pm install --user ${userId} failed to run; trying next user…`,
          );
          continue;
        }
        if (isPmSuccess(output)) break;
      }
    }

    // If an existing install was signed with a different key, uninstall it and retry once
    // while the APK and session-installer DEX are still on the unit.
    if (
      !isPmSuccess(output) &&
      options?.packageName &&
      isSignatureMismatch(`${sessionOutput}\n${output}`)
    ) {
      options?.onStatus?.(
        `Existing ${options.packageName} has a different signature. Uninstalling it, then retrying…`,
      );
      const unOut = await uninstallPackage(session, options.packageName);
      sessionOutput += `\n[uninstall ${options.packageName} due to signature mismatch]\n${unOut}`;
      if (!packageGone(unOut) && /package:/.test(unOut)) {
        options?.onStatus?.(`Uninstall of ${options.packageName} did not complete; see detail.`);
      } else {
        options?.onStatus?.("Installing via PackageInstaller session (app_process)…");
        try {
          output = await runSessionInstaller(session, remoteDex, remotePath);
          sessionOutput += `\n[session-installer after uninstall]\n${output}`;
        } catch (error) {
          if (looksLikeDisconnect(error)) {
            throw new InstallerError(
              "disconnected",
              "The USB connection dropped during session install. Check the cable and reconnect.",
              errorMessage(error),
            );
          }
          output = errorMessage(error);
          sessionOutput += `\n[session-installer after uninstall]\n${output}`;
        }
        if (!isPmSuccess(output)) {
          options?.onStatus?.(
            "Session install did not report Success; falling back to pm install -r -d -g…",
          );
          try {
            output = await shellText(session, [
              "pm",
              "install",
              "-r",
              "-d",
              "-g",
              remotePath,
            ]);
          } catch (error) {
            if (looksLikeDisconnect(error)) {
              throw new InstallerError(
                "disconnected",
                "The USB connection dropped during pm install. Check the cable and reconnect.",
                errorMessage(error),
              );
            }
            output = errorMessage(error);
          }
        }
      }
    }
  } finally {
    options?.onStatus?.("Removing temporary install files…");
    for (const p of [remotePath, remoteDex]) {
      try {
        await session.adb.rm(p, { force: true });
      } catch {
        // Installation result matters more than temp cleanup.
      }
    }
  }

  const success = isPmSuccess(output);
  if (!success) {
    const sessionDetail = sessionOutput.trim()
      ? `[session-installer output]\n${sessionOutput.trim()}\n\n[pm fallback output]\n`
      : "";
    const detail = sessionDetail + (output.trim() || "Install produced no output.");
    const restrictionHint = isInstallRestriction(detail)
      ? " Restriction still blocks shell pm install; session installer should be used (and may have failed earlier — see detail)."
      : "";
    throw new InstallerError(
      "install-failed",
      "The head unit rejected the installation." + restrictionHint,
      detail,
    );
  }

  return { output: output.trim() || "Success", remotePath, success };
}

const SESSION_INSTALLER_CLASS = "com.azran.installer.SessionInstaller";
const SESSION_DEX_ASSET = "session-installer.dex";

/** Cached DEX bytes fetched once from the static Pages asset. */
let sessionDexBytes: Uint8Array | undefined;

async function loadSessionInstallerDex(): Promise<Uint8Array> {
  if (sessionDexBytes) return sessionDexBytes;
  const url = new URL(SESSION_DEX_ASSET, document.baseURI).href;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch ${SESSION_DEX_ASSET}: HTTP ${res.status}`);
  }
  sessionDexBytes = new Uint8Array(await res.arrayBuffer());
  if (sessionDexBytes.byteLength < 16) {
    throw new Error(`${SESSION_DEX_ASSET} looks empty or corrupt`);
  }
  return sessionDexBytes;
}

function bytesToStream(bytes: Uint8Array): TangoReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }) as unknown as TangoReadableStream<Uint8Array>;
}

async function pushSessionInstallerDex(
  session: CarSession,
  remoteDex: string,
): Promise<void> {
  const bytes = await loadSessionInstallerDex();
  const sync = await session.adb.sync();
  try {
    await sync.write({
      filename: remoteDex,
      file: bytesToStream(bytes),
      permission: 0o644,
    });
  } finally {
    await sync.dispose();
  }
}

async function runSessionInstaller(
  session: CarSession,
  remoteDex: string,
  remoteApk: string,
): Promise<string> {
  // Escape for embedding in a single-quoted sh -c string.
  const q = (s: string) => s.replace(/'/g, "'\\''");
  const stamp = Date.now();
  const outFile = `/data/local/tmp/az-session-out-${stamp}.txt`;
  const logFile = `/data/local/tmp/az-session-log-${stamp}.txt`;
  const attemptsFile = `/data/local/tmp/az-session-attempts-${stamp}.txt`;
  const dexQ = q(remoteDex);
  const apkQ = q(remoteApk);
  const logQ = q(logFile);
  const outQ = q(outFile);
  const attQ = q(attemptsFile);
  const cls = SESSION_INSTALLER_CLASS;

  // Ordered launch strategies. Stop at the first whose AZLOG contains "main entered".
  // ANDROID_DATA points the oat/odex cache at a shell-writable dir — Android 10+
  // otherwise can fail to load a CLASSPATH dex and exit 0 doing nothing.
  const strategies: { name: string; cmd: string }[] = [
    {
      name: "android_data+app_process",
      cmd: `ANDROID_DATA=/data/local/tmp CLASSPATH='${dexQ}' app_process /system/bin ${cls} '${apkQ}' '${logQ}'`,
    },
    {
      name: "android_data+app_process64",
      cmd: `ANDROID_DATA=/data/local/tmp CLASSPATH='${dexQ}' /system/bin/app_process64 /system/bin ${cls} '${apkQ}' '${logQ}'`,
    },
    {
      name: "android_data+app_process32",
      cmd: `ANDROID_DATA=/data/local/tmp CLASSPATH='${dexQ}' /system/bin/app_process32 /system/bin ${cls} '${apkQ}' '${logQ}'`,
    },
    {
      name: "android_data+app_process+property",
      cmd: `ANDROID_DATA=/data/local/tmp CLASSPATH='${dexQ}' app_process -Djava.class.path='${dexQ}' /system/bin ${cls} '${apkQ}' '${logQ}'`,
    },
    {
      name: "android_data+dalvikvm",
      cmd: `ANDROID_DATA=/data/local/tmp dalvikvm -cp '${dexQ}' ${cls} '${apkQ}' '${logQ}'`,
    },
    {
      name: "android_data+dalvikvm64",
      cmd: `ANDROID_DATA=/data/local/tmp /system/bin/dalvikvm64 -cp '${dexQ}' ${cls} '${apkQ}' '${logQ}'`,
    },
  ];

  const tryBlocks = strategies
    .map(
      (s) => `
if [ -z "$winner" ]; then
  echo "TRY ${s.name}: ${s.cmd}" >> '${attQ}'
  echo "----- ${s.name} -----" >> '${outQ}'
  rm -f '${logQ}'
  ${s.cmd} >> '${outQ}' 2>&1
  ec=$?
  main=no
  if [ -f '${logQ}' ] && grep 'main entered' '${logQ}' >/dev/null 2>&1; then main=yes; fi
  echo "${s.name} exit=$ec main=$main" >> '${attQ}'
  last_exit=$ec
  if [ "$main" = yes ]; then winner='${s.name}'; fi
fi`,
    )
    .join("\n");

  const cmd = `
set +e
mkdir -p /data/local/tmp/dalvik-cache
rm -f '${outQ}' '${logQ}' '${attQ}'
echo "__BINS__" >> '${attQ}'
ls -l /system/bin/app_process /system/bin/app_process64 /system/bin/app_process32 /system/bin/dalvikvm /system/bin/dalvikvm64 '${dexQ}' >> '${attQ}' 2>&1
echo "__ENDBINS__" >> '${attQ}'
winner=""
last_exit=1
${tryBlocks}
if [ -n "$winner" ]; then echo "__STRATEGY_WINNER__=$winner"; else echo "__STRATEGY_WINNER__=none"; fi
echo "__ATTEMPTS__"
cat '${attQ}' 2>/dev/null
echo "__ENDATTEMPTS__"
echo "__SESSION_EXIT=$last_exit"
echo "__OUTFILE__"
cat '${outQ}' 2>/dev/null
echo "__ENDFILE__"
echo "__AZLOG__"
if [ -f '${logQ}' ]; then wc -c '${logQ}'; cat '${logQ}'; else echo "(no log file — main() probably never started)"; fi
echo "__ENDAZLOG__"
rm -f '${outQ}' '${logQ}' '${attQ}'
echo "__LOGCAT__"
logcat -d -t 80 2>/dev/null | grep -iE 'AndroidRuntime|app_process|SessionInstaller|PackageInstaller|dalvik|zygote|avc:' | tail -n 30
`.trim();

  return shellText(session, ["sh", "-c", cmd]);
}

function isInstallRestriction(text: string): boolean {
  return /restriction prevents installing/i.test(text);
}

async function shellText(
  session: CarSession,
  argv: string[],
): Promise<string> {
  try {
    return await session.adb.subprocess.noneProtocol.spawnWaitText(argv);
  } catch (error) {
    if (looksLikeDisconnect(error)) throw error;
    return errorMessage(error);
  }
}

async function clearInstallRestrictions(
  session: CarSession,
  onStatus?: StatusFn,
): Promise<void> {
  const attempts: string[][] = [
    ["pm", "set-user-restriction", "no_install_apps", "false"],
    ["cmd", "user", "clear-restriction", "0", "no_install_apps"],
    ["cmd", "user", "clear-restriction", "no_install_apps"],
    [
      "settings",
      "put",
      "global",
      "verifier_verify_adb_installs",
      "0",
    ],
  ];

  for (const argv of attempts) {
    onStatus?.(`Trying: ${argv.join(" ")}`);
    try {
      await shellText(session, argv);
    } catch (error) {
      if (looksLikeDisconnect(error)) throw error;
      // Best-effort; keep going.
    }
  }

  // Also clear for every listed user id we can see.
  const userIds = await listInstallUserIds(session, onStatus);
  for (const userId of userIds) {
    try {
      await shellText(session, [
        "pm",
        "set-user-restriction",
        "--user",
        userId,
        "no_install_apps",
        "false",
      ]);
    } catch (error) {
      if (looksLikeDisconnect(error)) throw error;
    }
    try {
      await shellText(session, [
        "cmd",
        "user",
        "clear-restriction",
        userId,
        "no_install_apps",
      ]);
    } catch (error) {
      if (looksLikeDisconnect(error)) throw error;
    }
  }
}

async function listInstallUserIds(
  session: CarSession,
  onStatus?: StatusFn,
): Promise<string[]> {
  onStatus?.("Listing users (pm list users)…");
  let listing = "";
  try {
    listing = await shellText(session, ["pm", "list", "users"]);
  } catch (error) {
    if (looksLikeDisconnect(error)) throw error;
    return ["0"];
  }

  const ids = new Set<string>(["0"]);
  // Typical: UserInfo{0:Owner:13} running / UserInfo{10:Driver:..}
  for (const match of listing.matchAll(/UserInfo\{(\d+):([^:}]+)/g)) {
    const id = match[1];
    const name = (match[2] || "").toLowerCase();
    if (/guest|restricted/.test(name)) continue;
    ids.add(id);
  }
  // Prefer 0 first, then higher ids (head-unit UI often lives on 10).
  return Array.from(ids).sort((a, b) => Number(a) - Number(b));
}


/** Read-only camera diagnostics. Does not install or delete anything. */
export async function collectCameraDump(
  session: CarSession,
  onStatus?: StatusFn,
): Promise<string> {
  onStatus?.("אוספים נתונים מהרכב…");
  const started = new Date().toISOString();
  const cmd = `
echo "===== מזהה מכשיר ====="
id
echo
date
echo
echo "===== מאפייני מערכת (camera / hab / dvr) ====="
getprop | grep -iE 'camera|hab|avm|dvr|rvc|dms|ro.arch|ro.product' || true
echo
echo "===== צמתי התקן (/dev/hab, /dev/video) ====="
ls -lZ /dev/hab /dev/video* /dev/v4l* /dev/qcarcam* /dev/mdtv* /dev/seccam* /dev/avm* /dev/dvr* /dev/socket 2>/dev/null
echo "----"
ls -l /dev 2>/dev/null | grep -iE 'hab|cam|avm|dvr|csi|isp|v4l|video' || true
echo "----"
stat -c 'hab path=%n mode=%A uid=%U gid=%G selinux=%C' /dev/hab 2>/dev/null || echo 'stat /dev/hab: not found'
echo
echo "===== תהליכים (JConfig) ====="
ps -A 2>/dev/null | grep -E 'frodrigues|jconfig' || true
echo "main=$(pidof -s com.frodrigues.jconfig 2>/dev/null)"
echo "camera=$(pidof -s com.frodrigues.jconfig:camera 2>/dev/null)"
echo
p=$(pidof -s com.frodrigues.jconfig:camera 2>/dev/null || true)
echo "===== קבצים פתוחים של תהליך :camera ====="
echo "camera_pid=$p"
if [ -n "$p" ]; then
  echo "---- fd ----"
  ls -l /proc/$p/fd 2>/dev/null || true
  echo "---- lsof ----"
  lsof -p $p 2>/dev/null || echo LSOF_NOT_ON_DEVICE
else
  echo "NO_CAMERA_PROCESS — ודאו ש-JConfig מקליט כעת"
fi
echo
echo "===== מפות זיכרון (:camera) ====="
if [ -n "$p" ]; then
  grep -E 'hab|video|mycar|camera_bridge|r-xp|\\.so' /proc/$p/maps 2>/dev/null || true
else
  echo "NO_CAMERA_PROCESS"
fi
echo
echo "===== הרשאות (dumpsys package, מסונן) ====="
dumpsys package com.frodrigues.jconfig 2>/dev/null | grep -E 'userId=|sharedUser=|pkgFlags=|granted=|gids=|CAMERA|SECURE|STORAGE|LOCATION|WAKE|foreground' || true
echo
echo "===== dumpsys package (חתוך ל-250 שורות) ====="
dumpsys package com.frodrigues.jconfig 2>/dev/null | tail -n 250
echo
echo "===== שירותי מצלמה (dumpsys media.camera) ====="
dumpsys media.camera 2>/dev/null | tail -n 250
echo
echo "===== logcat (מסונן) ====="
logcat -d -t 800 -v threadtime 2>/dev/null | grep -iE 'frodrigues|jconfig|NativeCamera|NativeCapture|Dvr|hab|mycar_camera|CAMERA_|dvr-' | tail -n 300 || true
echo
echo "===== הקלטות (USB DVR) ====="
echo "---- usb0 ----"
ls -lR /storage/usb0/DVR 2>/dev/null | tail -n 80 || echo 'no /storage/usb0/DVR'
echo "---- usb1 ----"
ls -lR /storage/usb1/DVR 2>/dev/null | tail -n 80 || echo 'no /storage/usb1/DVR'
echo "---- mounts ----"
df -h /storage/usb0 /storage/usb1 /storage/emulated/0 2>/dev/null || true
echo "---- קבצי וידאו אחרונים ----"
find /storage/usb0 /storage/usb1 /storage/emulated/0 /sdcard /data/data/com.frodrigues.jconfig /data/user/0/com.frodrigues.jconfig \\( -iname '*.mp4' -o -iname '*.h265' -o -iname '*.hevc' \\) 2>/dev/null | tail -n 80
echo
echo "===== dmesg ====="
dmesg 2>/dev/null | grep -iE 'avc:|hab|jconfig|frodrigues|camera|v4l' | tail -n 120 || true
echo
echo "===== סוף הדאמפ ====="
`.trim();

  const body = await shellText(session, ["sh", "-c", cmd]);
  const info = session.info;
  return [
    "JDrive camera dump",
    `time: ${started}`,
    `usb: ${info.usbName || ""}`,
    `model: ${info.model || ""}`,
    `manufacturer: ${info.manufacturer || ""}`,
    `serial: ${info.serial || ""}`,
    `product: ${info.product || ""}`,
    `build: ${info.buildId || ""}`,
    "package: com.frodrigues.jconfig",
    "process: com.frodrigues.jconfig:camera",
    "note: read-only diagnostics; nothing was installed or deleted",
    "",
    body.trim(),
    "",
  ].join("\n");
}


const HAB_PROBE_ASSET = "hab-probe";
const HAB_PROBE_REMOTE = "/data/local/tmp/jdhab";
const HAB_PROBE_OUT = "/data/local/tmp/jdrive-hab-probe.txt";
const HAB_PROBE_RUN = "/data/local/tmp/jdrive-hab-probe-run.txt";
const JCONFIG_STATE = "/data/local/tmp/jdrive-jconfig-state";
const JCONFIG_PKG = "com.frodrigues.jconfig";
export const JDRIVE_PKG = "com.azran.jdrive";
export const JDRIVE_MAIN = "com.azran.jdrive/.ui.MainActivity";
export const JDRIVE_A11Y = "com.azran.jdrive/com.azran.jdrive.gesture.GestureAccessibilityService";

const q = (s: string) => s.replace(/'/g, "'\\''");

/** Rejects (never hangs) after [ms]. The underlying ADB process may linger; we move on. */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout ${ms}ms: ${label}`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

/**
 * adb's `exec:` service receives argv joined with plain spaces (no quoting), so a script passed as
 * ["sh","-c",script] would be re-split by the outer shell (first line mangled, `then` errors, `am`/`pm`
 * run without arguments). Always single-quote the script ourselves.
 */
export function shArgs(script: string): string[] {
  return ["sh", "-c", `'${script.replace(/'/g, `'\\''`)}'`];
}

/** shellText with a hard timeout; returns "[timeout…]" text instead of throwing. */
export async function shellSafe(session: CarSession, script: string, ms = 20000): Promise<string> {
  try {
    return await withTimeout(shellText(session, shArgs(script)), ms, script.slice(0, 40));
  } catch (error) {
    if (looksLikeDisconnect(error)) throw error;
    return `[${errorMessage(error)}]`;
  }
}

const SHELL_EXIT_MARK = "__JDRIVE_SHELL_EXIT__=";

/**
 * Turn a pasted line into the script body Probe already runs.
 * Accepts a raw shell command, or the same command with an `adb shell` prefix.
 */
export function normalizePastedShell(raw: string): string {
  let cmd = raw.replace(/\u0000/g, "").replace(/\r\n/g, "\n").trim();
  if (cmd.startsWith("$ ")) cmd = cmd.slice(2).trim();
  const prefixed = cmd.match(/^adb(?:\s+-s\s+\S+)?\s+shell(?:\s+|$)([\s\S]*)$/i);
  if (prefixed) cmd = prefixed[1].trim();
  return cmd;
}

/** Script passed to shellSafe: same `sh -c` / exec: path, with stderr merged into that stream. */
export function pastedShellScript(raw: string): string {
  const cmd = normalizePastedShell(raw);
  if (!cmd) throw new Error("empty shell command");
  return `exec 2>&1\n${cmd}\n__ec=$?\necho ${SHELL_EXIT_MARK}$__ec\n`;
}

export interface PastedShellResult {
  output: string;
  exitCode: number | null;
  timedOut: boolean;
}

/**
 * Run one pasted shell command on the open car session.
 * Uses shellSafe (noneProtocol exec: + shArgs), the same path as Probe — not a second ADB client.
 */
export async function runPastedShell(
  session: CarSession,
  raw: string,
  ms = 60000,
): Promise<PastedShellResult> {
  const text = await shellSafe(session, pastedShellScript(raw), ms);
  const markAt = text.lastIndexOf(SHELL_EXIT_MARK);
  if (markAt < 0) {
    return {
      output: text.trim(),
      exitCode: null,
      timedOut: text.startsWith("[timeout"),
    };
  }
  const output = text.slice(0, markAt).replace(/\n+$/, "");
  const exitRaw = text.slice(markAt + SHELL_EXIT_MARK.length).trim().split(/\s+/)[0] ?? "";
  const exitCode = /^-?\d+$/.test(exitRaw) ? Number(exitRaw) : null;
  return { output, exitCode, timedOut: false };
}

async function pushBytes(
  session: CarSession,
  remotePath: string,
  bytes: Uint8Array,
  permission: number,
): Promise<void> {
  const sync = await session.adb.sync();
  try {
    await sync.write({
      filename: remotePath,
      file: bytesToStream(bytes),
      permission,
    });
  } finally {
    await sync.dispose();
  }
}

async function loadSiteBinary(name: string): Promise<Uint8Array> {
  const url = new URL(`${name}?v=17`, document.baseURI).href;
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${name}: HTTP ${res.status}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength < 64) {
    throw new Error(`${name} looks empty or corrupt`);
  }
  return bytes;
}

export interface ProbeControl {
  stopRequested: boolean;
}

const JC = JCONFIG_PKG;
const JC_SVC = `${JCONFIG_PKG}/com.frodrigues.jconfig.services.DvrRecordingService`;

/** Puts back everything the probe changed for JConfig (appops modes, deviceidle whitelist). Safe to call any time. */
export async function restoreJConfig(session: CarSession, log?: (t: string) => void): Promise<string> {
  const note = (t: string) => log?.(t);
  const raw = await shellSafe(session, `cat '${JCONFIG_STATE}' 2>/dev/null || echo NOSTATE`, 10000);
  note(`$ cat ${JCONFIG_STATE}\n${raw.trim()}`);
  if (/NOSTATE/.test(raw)) return "JConfig: nothing to restore";
  const wl = /WL=1/.test(raw);
  const mode = (key: string) => raw.match(new RegExp(`${key}=.*?:\\s*(\\w+)`))?.[1] ?? "default";
  const cmds = [
    `cmd appops set ${JC} RUN_IN_BACKGROUND ${mode("O1")} 2>&1`,
    `cmd appops set ${JC} RUN_ANY_IN_BACKGROUND ${mode("O2")} 2>&1`,
    wl ? `cmd deviceidle whitelist +${JC} 2>&1` : `echo "deviceidle: was not whitelisted, nothing to restore"`,
    `rm -f '${JCONFIG_STATE}'`,
    `echo "--- state now ---"`,
    `cmd appops get ${JC} RUN_IN_BACKGROUND 2>&1 | head -1`,
    `cmd appops get ${JC} RUN_ANY_IN_BACKGROUND 2>&1 | head -1`,
  ];
  const out = await shellSafe(session, cmds.join("\n"), 20000);
  note(`$ restore JConfig settings\n${out.trim()}`);
  return `JConfig restored: ${out.trim().replace(/\n/g, " | ")}`;
}

/**
 * HAB probe, v11. Never blocks the page:
 *  - JConfig is stopped as hard as possible WITHOUT disabling it (pm disable-user is refused: protected package).
 *    Temporary changes (appops RUN_*_IN_BACKGROUND=ignore, deviceidle whitelist) are restored in a finally block.
 *  - If JConfig's :camera still holds the channel, the probe runs anyway and reports each MMID as open/free/busy.
 *  - The native probe runs in the background with per-stage and global timeouts.
 *  - Output is polled every second with short, time-limited commands and streamed through [onLog],
 *    with "still running Ns" lines. Every command's raw output is written to the log.
 */
export async function runHabProtocolProbe(
  session: CarSession,
  opts: {
    onStatus?: StatusFn;
    onLog?: (fullText: string) => void;
    control?: ProbeControl;
  } = {},
): Promise<string> {
  const { onStatus, onLog, control } = opts;
  const lines: string[] = [
    "JDrive HAB protocol probe (WebUSB installer v17)",
    `time: ${new Date().toISOString()}`,
    `usb: ${session.info.usbName || ""}`,
    `model: ${session.info.model || ""}`,
    `manufacturer: ${session.info.manufacturer || ""}`,
    `serial: ${session.info.serial || ""}`,
    `product: ${session.info.product || ""}`,
    `build: ${session.info.buildId || ""}`,
    "",
  ];
  const emit = (t: string) => { lines.push(t); onLog?.(lines.join("\n")); };
  const stopped = () => Boolean(control?.stopRequested);
  /** Runs a script on the car and logs the command plus its full raw output. */
  const run = async (title: string, script: string, ms = 20000): Promise<string> => {
    const out = await shellSafe(session, script, ms);
    emit(`$ ${title}\n${out.trimEnd() || "(no output)"}`);
    return out;
  };
  const jcPids = async (): Promise<string> =>
    run("pidof JConfig", `echo "camera_pid=$(pidof ${JC}:camera 2>/dev/null || echo none)"\necho "main_pid=$(pidof ${JC} 2>/dev/null || echo none)"\nps -A 2>/dev/null | grep -E 'frodrigues|jconfig' || echo "(no jconfig process in ps)"`, 10000);
  let touched = false;
  const t0 = Date.now();

  try {
    onStatus?.("מנקים מצב קודם ועוצרים את JConfig…");
    emit("===== restore stale state =====");
    emit(await restoreJConfig(session, emit));

    emit("===== stop JConfig (without disabling it) =====");
    await jcPids();
    // Remember what we are about to change, so it can always be restored.
    const st = await run(
      "save JConfig state",
      `WL=0; dumpsys deviceidle whitelist 2>/dev/null | grep -q '${JC}' && WL=1
O1=$(cmd appops get ${JC} RUN_IN_BACKGROUND 2>&1 | head -1)
O2=$(cmd appops get ${JC} RUN_ANY_IN_BACKGROUND 2>&1 | head -1)
{ echo "WL=$WL"; echo "O1=$O1"; echo "O2=$O2"; } > '${JCONFIG_STATE}'
cat '${JCONFIG_STATE}'`,
      15000,
    );
    touched = /WL=/.test(st);
    await run(
      "block JConfig background (temporary)",
      `cmd appops set ${JC} RUN_ANY_IN_BACKGROUND ignore 2>&1
cmd appops set ${JC} RUN_IN_BACKGROUND ignore 2>&1
cmd deviceidle whitelist -${JC} 2>&1
am set-inactive ${JC} true 2>&1`,
      15000,
    );
    let camGone = false;
    for (let attempt = 1; attempt <= 4 && !stopped(); attempt++) {
      await run(
        `stop attempt ${attempt}`,
        `am stopservice -n ${JC_SVC} 2>&1
am force-stop ${JC} 2>&1
am make-uid-idle ${JC} 2>&1
am kill ${JC} 2>&1
for p in $(pidof ${JC}:camera 2>/dev/null) $(pidof ${JC} 2>/dev/null); do kill -9 $p 2>&1; done
sleep 1
echo "camera_pid=$(pidof ${JC}:camera 2>/dev/null || echo none)"`,
        20000,
      ).then((o) => { camGone = /camera_pid=none/.test(o); });
      if (camGone) break;
    }
    emit(camGone
      ? "JConfig :camera is stopped."
      : "JConfig :camera is STILL alive (protected package). Running the probe anyway. A wall-clock kill is not by itself a busy channel; the summary separates absent, open-without-stream, and a VC_OPEN that itself failed.");

    if (stopped()) {
      emit("stopped by user before the probe started");
      return lines.join("\n") + "\n";
    }

    onStatus?.("דוחפים את כלי הבדיקה לרכב…");
    try {
      const bytes = await withTimeout(loadSiteBinary(HAB_PROBE_ASSET), 30000, "fetch hab-probe");
      await withTimeout(pushBytes(session, HAB_PROBE_REMOTE, bytes, 0o755), 30000, "push hab-probe");
      emit(`pushed hab-probe (${bytes.byteLength} bytes) to ${HAB_PROBE_REMOTE}`);
    } catch (error) {
      if (looksLikeDisconnect(error)) throw error;
      emit(`PUSH FAILED: ${errorMessage(error)}`);
      return lines.join("\n") + "\n";
    }

    onStatus?.("מריצים את הבדיקה ברקע ברכב (מוגבלת בזמן, עד כ־40 שניות)…");
    emit("===== probe =====");
    await run(
      "launch probe in background",
      `chmod 755 '${q(HAB_PROBE_REMOTE)}' 2>&1
rm -f '${q(HAB_PROBE_OUT)}' '${q(HAB_PROBE_RUN)}'
for p in $(pidof jdhab 2>/dev/null); do kill -9 $p 2>/dev/null; done
T=""
if timeout -s KILL 5 true 2>/dev/null; then T="timeout -s KILL 75"; fi
echo "timeout wrapper: [$T]"
( $T '${q(HAB_PROBE_REMOTE)}' > '${q(HAB_PROBE_RUN)}' 2>&1 < /dev/null & )
sleep 1
if ! pidof jdhab >/dev/null 2>&1 && ! grep -q "probe v1" '${q(HAB_PROBE_RUN)}' 2>/dev/null; then
  echo "direct exec did not start (run file: $(head -c 200 '${q(HAB_PROBE_RUN)}' 2>/dev/null)); trying linker64"
  ( $T /system/bin/linker64 '${q(HAB_PROBE_REMOTE)}' > '${q(HAB_PROBE_RUN)}' 2>&1 < /dev/null & )
  sleep 1
fi
echo "alive=$(pidof jdhab >/dev/null 2>&1 && echo yes || echo no)"
echo started`,
      15000,
    );

    // Poll the output file; each poll is short and time-limited, and the log always shows progress.
    const base = lines.slice();
    const pollStart = Date.now();
    const deadline = pollStart + 100_000;
    let failures = 0;
    let lastBody = "";
    let polls = 0;
    const render = (body: string, tail: string) => {
      lines.length = 0;
      lines.push(...base, body.trimEnd(), tail);
      onLog?.(lines.join("\n"));
    };
    let finishedNormally = false;
    while (Date.now() < deadline) {
      if (stopped()) { render(lastBody, "stopped by user"); break; }
      polls += 1;
      const secs = Math.round((Date.now() - pollStart) / 1000);
      let out = "";
      try {
        out = await withTimeout(
          shellText(session, shArgs(`cat '${q(HAB_PROBE_RUN)}' 2>/dev/null\necho "__ALIVE=$(pidof jdhab >/dev/null 2>&1 && echo 1 || echo 0)"`)),
          6000,
          "poll",
        );
        failures = 0;
      } catch (error) {
        if (looksLikeDisconnect(error)) throw error;
        failures += 1;
        render(lastBody, `[still running ${secs}s — poll ${polls} failed: ${errorMessage(error)}]`);
        if (failures >= 6) { emit("ADB stopped answering; giving up polling"); break; }
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      const m = out.match(/__ALIVE=(\d)/);
      const alive = m ? m[1] === "1" : false;
      const body = out.replace(/__ALIVE=\d\s*$/, "");
      lastBody = body;
      if (!alive) { finishedNormally = true; render(body, `[probe finished after ${secs}s]`); break; }
      render(body, `[still running ${secs}s, ${body.split("\n").length - 1} output lines]`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!finishedNormally && !stopped()) emit("[poll deadline reached; probe may still be running. It is killed in cleanup]");
    lines.length = 0;
    lines.push(...base, lastBody.trimEnd());
    const summary = summarizeProbe(lastBody);
    lines.push("", "===== summary =====", ...summary, `total time: ${Math.round((Date.now() - t0) / 1000)}s`);
    return lines.join("\n") + "\n";
  } catch (error) {
    emit(`ERROR: ${errorMessage(error)}`);
    return lines.join("\n") + "\n";
  } finally {
    // Always: kill the probe and put JConfig's settings back.
    try {
      emit("===== cleanup =====");
      await run("kill probe", `for p in $(pidof jdhab 2>/dev/null); do kill -9 $p 2>&1; done\necho "jdhab alive=$(pidof jdhab >/dev/null 2>&1 && echo yes || echo no)"`, 10000);
      if (touched) emit(await restoreJConfig(session, emit));
      await run("restore JConfig activity", `am set-inactive ${JC} false 2>&1\necho done`, 10000);
    } catch (error) {
      emit(`cleanup error: ${errorMessage(error)} — open the installer again and press "שחזר JConfig"`);
    }
    onLog?.(lines.join("\n"));
  }
}

const HAB_LIVE_ASSET = "hab-live";
const HAB_LIVE_REMOTE = "/data/local/tmp/jdhlive";
const HAB_LIVE_OUT = "/data/local/tmp/jdrive-hab-live.txt";
const HAB_LIVE_RUN = "/data/local/tmp/jdrive-hab-live-run.txt";
const HAB_LIVE_LOG = "/data/local/tmp/jdrive-hab-live-logcat.txt";
const HAB_LIVE_PID = "/data/local/tmp/jdrive-hab-live-logcat.pid";

export interface LiveCaptureResult {
  report: string;
  binaryLog: string;
  context: string;
  logcat: string;
}

/**
 * One-click live HAB capture. Does not stop JConfig.
 * Pushes hab-live, which opens a second vchan on MMID 201 and 202, exports an
 * anonymous window, and listens. With --try-start it sends u32 1, parses a
 * control reply, tries IMPORT, then sends the follow-up hypotheses once each
 * on the same vchan or on one fresh VC_OPEN if that vchan died.
 * After that, an EXPORT handshake on MMID 201 then 202 advertises fresh export
 * ids and polls those buffers, capped at 60s.
 * Shell context and a filtered logcat are appended. The operator downloads one report.
 */
export async function runHabLiveCapture(
  session: CarSession,
  opts: {
    onStatus?: StatusFn;
    onLog?: (fullText: string) => void;
    control?: ProbeControl;
  } = {},
): Promise<LiveCaptureResult> {
  const { onStatus, onLog, control } = opts;
  const lines: string[] = [
    "JDrive HAB live capture (WebUSB installer v17)",
    `time: ${new Date().toISOString()}`,
    `usb: ${session.info.usbName || ""}`,
    `model: ${session.info.model || ""}`,
    `manufacturer: ${session.info.manufacturer || ""}`,
    `serial: ${session.info.serial || ""}`,
    `product: ${session.info.product || ""}`,
    `build: ${session.info.buildId || ""}`,
    "note: JConfig was NOT stopped and RELEASE_CAMERAS was NOT sent.",
    "note: --try-start is on. v16 sequence first (SEND u32 1, parse the control reply, IMPORT, follow-ups, re-OPEN on ENODEV). Then EXPORT handshake on MMID 201 and 202, capped at 60s.",
    "",
  ];
  let binaryLog = "";
  let context = "";
  let logcat = "";
  let report = "";
  let disconnect: unknown;
  const emit = (t: string) => { lines.push(t); onLog?.(lines.join("\n")); };
  const stopped = () => Boolean(control?.stopRequested);
  const run = async (title: string, script: string, ms = 20000): Promise<string> => {
    const out = await shellSafe(session, script, ms);
    emit(`$ ${title}\n${out.trimEnd() || "(no output)"}`);
    return out;
  };

  const quickScript = `
echo "===== id ====="
id
echo "shell_uid=$(id -u)"
echo "===== uname ====="
uname -a
echo "===== build ====="
getprop ro.build.fingerprint 2>/dev/null || true
getprop ro.build.version.release 2>/dev/null || true
getprop ro.product.device 2>/dev/null || true
echo "===== ls -lZ /dev/hab ====="
ls -lZ /dev/hab 2>&1
echo "===== tools ====="
command -v strace >/dev/null 2>&1 && echo STRACE_PRESENT || echo STRACE_NOT_PRESENT
command -v timeout >/dev/null 2>&1 && echo TIMEOUT_CMD_PRESENT || echo TIMEOUT_CMD_NOT_PRESENT
echo "===== pids ====="
echo "camera_pid=$(pidof ${JC}:camera 2>/dev/null || echo none)"
echo "main_pid=$(pidof ${JC} 2>/dev/null || echo none)"
echo "stale_jdhab=$(pidof jdhab 2>/dev/null || echo none)"
ps -A 2>/dev/null | grep -E 'frodrigues|jconfig' || echo "(no jconfig in ps)"
`.trim();

  const postScript = `
echo "===== camera process ====="
p=$(pidof ${JC}:camera 2>/dev/null || true)
echo "camera_pid_after=\${p:-none}"
if [ -n "$p" ]; then
  echo "---- cmdline ----"
  tr '\\000' ' ' < /proc/$p/cmdline 2>&1; echo
  echo "---- fd (first 80) ----"
  ls -l /proc/$p/fd 2>&1 | head -n 80
  echo "---- maps mentioning hab ----"
  grep -i hab /proc/$p/maps 2>&1 | head -n 40 || true
else
  echo "NO_CAMERA_PROCESS"
fi
echo "===== hab sysfs / proc names ====="
T=""; command -v timeout >/dev/null 2>&1 && T="timeout -s KILL 15"
$T find /sys/module /sys/class /proc/device-tree -maxdepth 2 -iname '*hab*' 2>/dev/null | head -n 40 || true
echo "---- readable files (cap) ----"
$T find /sys -iname '*hab*' -type f 2>/dev/null | head -n 20 | while read -r f; do
  echo "-- $f"
  head -c 400 "$f" 2>/dev/null | tr -cd '\\011\\012\\015\\040-\\176'
  echo
done
echo "===== dumpsys media.camera (cap) ====="
if command -v timeout >/dev/null 2>&1; then
  timeout -s KILL 20 dumpsys media.camera 2>&1 | head -c 100000
else
  dumpsys media.camera 2>&1 | head -c 80000
fi
echo
echo "===== end context ====="
`.trim();

  try {
    onStatus?.("בודקים את תהליך המצלמה של JConfig. לא עוצרים אותו…");
    emit("===== quick context (JConfig left running) =====");
    const quick = await run("id, /dev/hab, pidof :camera", quickScript, 15000);
    context = quick;
    if (/camera_pid=none/.test(quick)) {
      onStatus?.("תהליך :camera לא רץ. הלכידה ממשיכה, אבל בלי מצלמות על המסך אין מה לראות על הערוץ השני.");
      emit("NOTE: com.frodrigues.jconfig:camera is not running. Leave the cameras on screen and run this again if this was too early.");
    } else if (/camera_pid=\d+/.test(quick)) {
      emit("NOTE: :camera is running. Listening on a second vchan while it streams.");
    }
    if (/stale_jdhab=\d+/.test(quick)) {
      emit("NOTE: jdhab from an earlier Probe is still alive. It could not be killed last time; this capture does not touch it.");
    }

    if (!stopped()) {
      onStatus?.("מתחילים logcat ודוחפים את כלי הלכידה…");
      await run(
        "start logcat",
        `rm -f '${q(HAB_LIVE_LOG)}' '${q(HAB_LIVE_PID)}'
( logcat -v threadtime -b main,system,crash -T 1 > '${q(HAB_LIVE_LOG)}' 2>&1 < /dev/null & echo $! > '${q(HAB_LIVE_PID)}' )
sleep 1
echo "logcat_pid=$(cat '${q(HAB_LIVE_PID)}' 2>/dev/null)"
echo "logcat_bytes=$(wc -c < '${q(HAB_LIVE_LOG)}' 2>/dev/null || echo 0)"`,
        12000,
      );

      try {
        const bytes = await withTimeout(loadSiteBinary(HAB_LIVE_ASSET), 30000, "fetch hab-live");
        await withTimeout(pushBytes(session, HAB_LIVE_REMOTE, bytes, 0o755), 30000, "push hab-live");
        emit(`pushed hab-live (${bytes.byteLength} bytes) to ${HAB_LIVE_REMOTE}`);
      } catch (error) {
        if (looksLikeDisconnect(error)) throw error;
        emit(`PUSH FAILED: ${errorMessage(error)}`);
        emit("capture did not start");
      }

      if (!lines.some((l) => l.startsWith("PUSH FAILED"))) {
        onStatus?.("מאזינים לערוץ השני. השאירו את המצלמות על המסך עד שהסטטוס מתחלף.");
        emit("===== hab-live =====");
        await run(
          "launch hab-live --try-start",
          `chmod 755 '${q(HAB_LIVE_REMOTE)}' 2>&1
rm -f '${q(HAB_LIVE_OUT)}' '${q(HAB_LIVE_RUN)}'
for p in $(pidof jdhlive 2>/dev/null); do kill -9 $p 2>/dev/null; done
CP=$(pidof ${JC}:camera 2>/dev/null | awk '{print $1}')
echo "camera_pid_arg=\${CP:-none}"
ARGS="--try-start"
if [ -n "$CP" ]; then ARGS="--try-start --camera-pid=$CP"; fi
T=""
if timeout -s KILL 5 true 2>/dev/null; then T="timeout -s KILL 210"; fi
echo "timeout wrapper: [$T]"
echo "args: $ARGS"
( $T '${q(HAB_LIVE_REMOTE)}' $ARGS > '${q(HAB_LIVE_RUN)}' 2>&1 < /dev/null & )
sleep 1
if ! pidof jdhlive >/dev/null 2>&1 && ! grep -q "HAB live capture v17" '${q(HAB_LIVE_RUN)}' 2>/dev/null; then
  echo "direct exec did not start (run file: $(head -c 300 '${q(HAB_LIVE_RUN)}' 2>/dev/null)); trying linker64"
  ( $T /system/bin/linker64 '${q(HAB_LIVE_REMOTE)}' $ARGS >> '${q(HAB_LIVE_RUN)}' 2>&1 < /dev/null & )
  sleep 1
fi
echo "alive=$(pidof jdhlive >/dev/null 2>&1 && echo yes || echo no)"
echo started`,
          15000,
        );

        const base = lines.slice();
        const pollStart = Date.now();
        const deadline = pollStart + 240_000;
        let failures = 0;
        let lastBody = "";
        let polls = 0;
        const render = (body: string, tail: string) => {
          lines.length = 0;
          lines.push(...base, body.trimEnd(), tail);
          onLog?.(lines.join("\n"));
        };
        let finishedNormally = false;
        while (Date.now() < deadline) {
          if (stopped()) { render(lastBody, "stopped by user"); break; }
          polls += 1;
          const secs = Math.round((Date.now() - pollStart) / 1000);
          let out = "";
          try {
            out = await withTimeout(
              shellText(session, shArgs(`cat '${q(HAB_LIVE_RUN)}' 2>/dev/null\necho "__ALIVE=$(pidof jdhlive >/dev/null 2>&1 && echo 1 || echo 0)"`)),
              6000,
              "poll live",
            );
            failures = 0;
          } catch (error) {
            if (looksLikeDisconnect(error)) throw error;
            failures += 1;
            render(lastBody, `[still running ${secs}s — poll ${polls} failed: ${errorMessage(error)}]`);
            if (failures >= 6) { emit("ADB stopped answering; giving up polling"); break; }
            await new Promise((r) => setTimeout(r, 1000));
            continue;
          }
          const alive = /__ALIVE=1/.test(out);
          const body = out.replace(/__ALIVE=\d\s*$/, "");
          lastBody = body;
          if (!alive) { finishedNormally = true; render(body, `[live capture finished after ${secs}s]`); break; }
          render(body, `[still running ${secs}s, ${body.split("\n").length - 1} output lines]`);
          await new Promise((r) => setTimeout(r, 1000));
        }
        if (!finishedNormally && !stopped()) emit("[poll deadline reached; capture may still be running. It is killed in cleanup]");
        lines.length = 0;
        lines.push(...base, lastBody.trimEnd());
        binaryLog = lastBody;
      }
    } else {
      emit("stopped by user before the capture started");
    }
  } catch (error) {
    emit(`ERROR: ${errorMessage(error)}`);
    if (looksLikeDisconnect(error)) disconnect = error;
  } finally {
    try {
      emit("===== cleanup (JConfig is not touched) =====");
      await run(
        "kill hab-live",
        `for p in $(pidof jdhlive 2>/dev/null); do kill -9 $p 2>&1; done
echo "jdhlive alive=$(pidof jdhlive >/dev/null 2>&1 && echo yes || echo no)"`,
        10000,
      );
      if (!disconnect) {
        if (stopped()) {
          emit("===== context after =====\n(dumpsys skipped because the operator stopped the capture)");
        } else {
          onStatus?.("אוספים dumpsys, קבצי hab, ו־logcat…");
          const post = await run("proc, sysfs, dumpsys media.camera", postScript, 45000);
          context = `${context}\n\n${post}`;
        }
        logcat = await run(
          "pull logcat",
          `echo "===== logcat stream file ====="
if [ -f '${q(HAB_LIVE_LOG)}' ]; then
  echo "stream_bytes=$(wc -c < '${q(HAB_LIVE_LOG)}' 2>/dev/null || echo 0)"
  echo "----- filtered stream -----"
  grep -iE 'hab|frodrigues|jconfig|NativeCamera|mycar|camera|dvr-' '${q(HAB_LIVE_LOG)}' 2>/dev/null | tail -c 150000 || true
else
  echo NO_STREAM_FILE
fi
echo
echo "===== logcat -d snapshot ====="
logcat -d -t 600 -v threadtime -b main,system,crash 2>/dev/null | grep -iE 'hab|frodrigues|jconfig|NativeCamera|mycar_camera|dvr-' | tail -n 400 || true
echo "===== end logcat ====="
if [ -f '${q(HAB_LIVE_PID)}' ]; then kill -9 $(cat '${q(HAB_LIVE_PID)}') 2>/dev/null || true; fi
echo logcat-stopped`,
          20000,
        );
      }
    } catch (error) {
      emit(`cleanup error: ${errorMessage(error)}`);
    }
    const body = lines.join("\n");
    report = `${liveHebrewSummary(body)}\n\n${body}\n`;
    onLog?.(report);
  }
  if (disconnect) throw disconnect;
  return { report, binaryLog, context, logcat };
}

// ---------------------------------------------------------------------------
// Post-install setup (JDrive 0.3.1): permissions, appops, accessibility, battery, start.
// ---------------------------------------------------------------------------

export type StepState = "pending" | "run" | "ok" | "warn" | "fail";
export interface SetupStep {
  id: string;
  title: string;
  state: StepState;
  detail: string;
}

const RUNTIME_PERMS = [
  "android.permission.ACCESS_FINE_LOCATION",
  "android.permission.ACCESS_COARSE_LOCATION",
  "android.permission.ACCESS_BACKGROUND_LOCATION",
  "android.permission.CAMERA",
  "android.permission.READ_EXTERNAL_STORAGE",
  "android.permission.WRITE_EXTERNAL_STORAGE",
  "android.permission.POST_NOTIFICATIONS",
  "android.permission.RECORD_AUDIO",
];

const APPOPS = [
  "SYSTEM_ALERT_WINDOW",
  "WRITE_SETTINGS",
  "MANAGE_EXTERNAL_STORAGE",
  "RUN_IN_BACKGROUND",
  "RUN_ANY_IN_BACKGROUND",
  "START_FOREGROUND",
  "GET_USAGE_STATS",
];

export function freshSetupSteps(): SetupStep[] {
  return [
    { id: "installed", title: "JDrive מותקן (גרסה)", state: "pending", detail: "" },
    { id: "secure", title: "הרשאת מערכת מורחבת (WRITE_SECURE_SETTINGS)", state: "pending", detail: "" },
    { id: "runtime", title: "הרשאות: מיקום, מצלמה, אחסון, התראות", state: "pending", detail: "" },
    { id: "appops", title: "הרשאות מיוחדות: חלון צף, הגדרות, רקע, אחסון מלא", state: "pending", detail: "" },
    { id: "install-packages", title: "הרשאת התקנת אפליקציות מחנות JDrive (REQUEST_INSTALL_PACKAGES)", state: "pending", detail: "" },
    { id: "a11y", title: "שירות נגישות של JDrive (מוסיף, לא דורס)", state: "pending", detail: "" },
    { id: "battery", title: "פטור מחיסכון בסוללה", state: "pending", detail: "" },
    { id: "start", title: "הפעלת JDrive", state: "pending", detail: "" },
  ];
}

export function freshFullSteps(): SetupStep[] {
  return [
    { id: "aurora", title: "התקנת Aurora Store 4.8.5", state: "pending", detail: "" },
    { id: "jdrive-apk", title: "התקנת JDrive 0.6.2", state: "pending", detail: "" },
    ...freshSetupSteps(),
  ];
}

/**
 * Runs the post-install checklist. [onStep] fires whenever a step changes.
 * Every step is time-limited and verified by reading the state back.
 */
export async function runPostInstall(
  session: CarSession,
  onStep: (steps: SetupStep[]) => void,
  existing?: SetupStep[],
): Promise<SetupStep[]> {
  const steps = existing ?? freshSetupSteps();
  const by = (id: string) => steps.find((s) => s.id === id)!;
  const set = (id: string, state: StepState, detail = "") => {
    const s = by(id);
    s.state = state;
    s.detail = detail;
    onStep(steps.map((x) => ({ ...x })));
  };
  onStep(steps.map((x) => ({ ...x })));
  const P = JDRIVE_PKG;

  // 0. installed? `pm path` first (authoritative right after install), retry while the package manager settles.
  set("installed", "run");
  let pmPath = "";
  for (let i = 0; i < 4; i++) {
    pmPath = await shellSafe(session, `pm path ${P} 2>&1`, 15000);
    if (/package:/.test(pmPath)) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (!/package:/.test(pmPath)) {
    set("installed", "fail", "JDrive לא מותקן ברכב. לחצו קודם על «התקנת JDrive» ואז על «הגדרה אוטומטית».");
    for (const s of steps) if (s.state === "pending") { s.state = "fail"; s.detail = "דולג — JDrive לא מותקן"; }
    onStep(steps.map((x) => ({ ...x })));
    return steps;
  }
  const ver = await shellSafe(session, `dumpsys package ${P} 2>/dev/null | grep -E 'versionName=|versionCode=' | head -2`, 15000);
  const vn = ver.match(/versionName=(\S+)/)?.[1];
  const vc = ver.match(/versionCode=(\d+)/)?.[1];
  set("installed", "ok", `גרסה ${vn ?? "?"} (קוד ${vc ?? "?"})`);

  // 1. WRITE_SECURE_SETTINGS
  set("secure", "run");
  const sec = await shellSafe(
    session,
    `pm grant ${P} android.permission.WRITE_SECURE_SETTINGS 2>&1
dumpsys package ${P} 2>/dev/null | grep -E 'WRITE_SECURE_SETTINGS: granted=' | head -1`,
    20000,
  );
  if (/WRITE_SECURE_SETTINGS: granted=true/.test(sec)) set("secure", "ok", "ניתנה");
  else set("secure", "fail", sec.trim().slice(0, 300) || "לא ניתנה");

  // 2. runtime permissions
  set("runtime", "run");
  const rt = await shellSafe(
    session,
    RUNTIME_PERMS.map((p) => `pm grant ${P} ${p} >/dev/null 2>&1`).join("\n") +
      `\ndumpsys package ${P} 2>/dev/null | grep -E 'android.permission.(ACCESS_FINE_LOCATION|ACCESS_COARSE_LOCATION|ACCESS_BACKGROUND_LOCATION|CAMERA|READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE|POST_NOTIFICATIONS|RECORD_AUDIO): granted='`,
    30000,
  );
  const granted = (rt.match(/granted=true/g) || []).length;
  const denied = (rt.match(/granted=false/g) || []).length;
  if (denied === 0 && granted > 0) set("runtime", "ok", `${granted} הרשאות ניתנו`);
  else if (granted > 0) set("runtime", "warn", `${granted} ניתנו, ${denied} לא (ייתכן שלא נתמכות בגרסת האנדרואיד הזאת)`);
  else set("runtime", "fail", rt.trim().slice(0, 300) || "לא ניתנו הרשאות");

  // 3. appops
  set("appops", "run");
  const ops = await shellSafe(
    session,
    APPOPS.map((o) => `appops set ${P} ${o} allow >/dev/null 2>&1 || cmd appops set ${P} ${o} allow >/dev/null 2>&1`).join("\n") +
      `\n` + APPOPS.slice(0, 4).map((o) => `echo "${o}=$(appops get ${P} ${o} 2>&1 | head -1)"`).join("\n"),
    25000,
  );
  const okOps = (ops.match(/=.*: allow/g) || []).length;
  if (/SYSTEM_ALERT_WINDOW=.*allow/.test(ops) && okOps >= 3) set("appops", "ok", `${okOps}/4 מאומתות`);
  else if (okOps > 0) set("appops", "warn", ops.trim().replace(/\n/g, " | ").slice(0, 300));
  else set("appops", "fail", ops.trim().replace(/\n/g, " | ").slice(0, 300));

  // 3b. REQUEST_INSTALL_PACKAGES so the in-app store can install APKs.
  set("install-packages", "run");
  const rip = await shellSafe(
    session,
    `appops set ${P} REQUEST_INSTALL_PACKAGES allow >/dev/null 2>&1 || cmd appops set ${P} REQUEST_INSTALL_PACKAGES allow >/dev/null 2>&1
echo "REQUEST_INSTALL_PACKAGES=$(appops get ${P} REQUEST_INSTALL_PACKAGES 2>&1 | head -1)"
echo "cmd=$(cmd appops get ${P} REQUEST_INSTALL_PACKAGES 2>&1 | head -1)"`,
    20000,
  );
  if (/REQUEST_INSTALL_PACKAGES=.*allow/i.test(rip) || /cmd=.*allow/i.test(rip)) {
    set("install-packages", "ok", "אושר");
  } else if (/ignore|deny|error|Exception|timeout/i.test(rip) && !/allow/i.test(rip)) {
    set("install-packages", "fail", rip.trim().replace(/\n/g, " | ").slice(0, 300));
  } else {
    set("install-packages", "warn", rip.trim().replace(/\n/g, " | ").slice(0, 300) || "לא אומת");
  }

  // 4. accessibility: append, never overwrite; verify bound; retry with both name forms and a master toggle.
  set("a11y", "run");
  const acc = await shellSafe(session, A11Y_ENABLE_SCRIPT, 60000);
  const fin = acc.match(/FINAL: enabled=(\d+) bound=(\d+) master=(\d)/);
  const before = acc.match(/before=(.*)/)?.[1] ?? "";
  const kept = before && before !== "null" ? " · שירותים קיימים נשמרו" : "";
  const tries = (acc.match(/try\d-[a-z-]+/g) || []).length;
  if (fin && Number(fin[2]) >= 1) {
    set("a11y", "ok", `פעיל ומחובר${tries > 1 ? ` (ניסיון ${tries})` : ""}${kept}`);
  } else if (fin && Number(fin[1]) >= 1 && fin[3] === "1") {
    set("a11y", "warn", `הופעל בהגדרות, ממתין לחיבור (ייבדק שוב אחרי הפעלת האפליקציה)${kept}`);
  } else {
    set("a11y", "fail", acc.trim().replace(/\n/g, " | ").slice(-400));
  }

  // 5. battery whitelist
  set("battery", "run");
  const bat = await shellSafe(
    session,
    `dumpsys deviceidle whitelist +${P} 2>&1 | head -2
cmd deviceidle whitelist +${P} 2>&1 | head -2
dumpsys deviceidle whitelist 2>/dev/null | grep -c ${P}`,
    15000,
  );
  const batN = parseInt(bat.trim().split("\n").pop() || "0", 10);
  if (batN > 0) set("battery", "ok", "ברשימה הלבנה");
  else set("battery", "warn", bat.trim().replace(/\n/g, " | ").slice(0, 200) || "לא אומת");

  // 6. start
  set("start", "run");
  const st = await shellSafe(session, `am start -n ${JDRIVE_MAIN} 2>&1 | head -4`, 15000);
  if (/Error|Exception|does not exist/i.test(st)) set("start", "fail", st.trim().replace(/\n/g, " | ").slice(0, 300));
  else set("start", "ok", "נשלחה פקודת הפעלה");

  // 7. final re-check: the app also enables its own service when it starts.
  if (by("a11y").state !== "ok") {
    await new Promise((r) => setTimeout(r, 3500));
    const again = await shellSafe(
      session,
      `echo "bound=$(( $(dumpsys accessibility 2>/dev/null | grep -ci 'label=JDrive') + $(dumpsys activity services com.azran.jdrive 2>/dev/null | grep -c 'ServiceRecord.*GestureAccessibilityService') ))"; echo "enabled=$(settings get secure enabled_accessibility_services 2>/dev/null | grep -c com.azran.jdrive)"; echo "master=$(settings get secure accessibility_enabled)"`,
      15000,
    );
    if (/bound=[1-9]/.test(again)) set("a11y", "ok", "פעיל ומחובר (אחרי הפעלת האפליקציה)");
    else if (by("a11y").state === "fail" && /enabled=[1-9]/.test(again) && /master=1/.test(again)) {
      set("a11y", "warn", "הופעל בהגדרות אבל הנגישות עדיין לא מחוברת. הפעילו מחדש את היחידה ובדקו שוב.");
    }
  }

  return steps;
}

/**
 * One-button flow: install Aurora Store + JDrive (session installer), then the
 * post-install checklist. Progress for APK pushes is reported via [onProgress].
 */
export async function runInstallAndSetup(
  session: CarSession,
  files: { aurora: File; jdrive: File },
  onStep: (steps: SetupStep[]) => void,
  hooks?: {
    onProgress?: (phase: "aurora" | "jdrive", sent: number, total: number) => void;
    onStatus?: StatusFn;
  },
): Promise<SetupStep[]> {
  const steps = freshFullSteps();
  const by = (id: string) => steps.find((s) => s.id === id)!;
  const set = (id: string, state: StepState, detail = "") => {
    const s = by(id);
    s.state = state;
    s.detail = detail;
    onStep(steps.map((x) => ({ ...x })));
  };
  onStep(steps.map((x) => ({ ...x })));

  set("aurora", "run", "מתקינים את Aurora Store…");
  try {
    const result = await installApk(session, files.aurora, {
      packageName: AURORA_PKG,
      onStatus: hooks?.onStatus,
      onProgress: (sent, total) => hooks?.onProgress?.("aurora", sent, total),
    });
    // Let Aurora itself install apps later (REQUEST_INSTALL_PACKAGES / unknown sources).
    const rip = await shellSafe(
      session,
      `appops set ${AURORA_PKG} REQUEST_INSTALL_PACKAGES allow >/dev/null 2>&1 || cmd appops set ${AURORA_PKG} REQUEST_INSTALL_PACKAGES allow >/dev/null 2>&1
pm path ${AURORA_PKG} 2>&1`,
      15000,
    );
    const pathOk = /package:/.test(rip);
    set(
      "aurora",
      pathOk || result.success ? "ok" : "warn",
      pathOk ? "הותקן. ניתנה הרשאת התקנת אפליקציות." : (result.output.trim().slice(0, 200) || "הותקן"),
    );
  } catch (error) {
    set("aurora", "fail", errorMessage(error).slice(0, 400));
  }

  set("jdrive-apk", "run", "מתקינים את JDrive…");
  try {
    const result = await installApk(session, files.jdrive, {
      packageName: JDRIVE_PKG,
      alsoUninstall: [JDRIVE_DEBUG_PKG],
      onStatus: hooks?.onStatus,
      onProgress: (sent, total) => hooks?.onProgress?.("jdrive", sent, total),
    });
    const path = await shellSafe(session, `pm path ${JDRIVE_PKG} 2>&1`, 15000);
    const ok = /package:/.test(path) || result.success;
    const unNote = /uninstall leftover|signature mismatch/i.test(`${result.output}`)
      ? " הוסרה התקנה ישנה לפני ההתקנה."
      : "";
    set("jdrive-apk", ok ? "ok" : "fail", (ok ? "הותקן." : result.output.trim().slice(0, 300)) + unNote);
    if (!ok) {
      for (const s of steps) {
        if (s.state === "pending") {
          s.state = "fail";
          s.detail = "דולג — JDrive לא הותקן";
        }
      }
      onStep(steps.map((x) => ({ ...x })));
      return steps;
    }
  } catch (error) {
    set("jdrive-apk", "fail", errorMessage(error).slice(0, 400));
    for (const s of steps) {
      if (s.state === "pending") {
        s.state = "fail";
        s.detail = "דולג — JDrive לא הותקן";
      }
    }
    onStep(steps.map((x) => ({ ...x })));
    return steps;
  }

  return runPostInstall(session, onStep, steps);
}

