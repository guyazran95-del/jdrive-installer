import {
  collectCameraDump,
  connectToCar,
  getWebUsbSupport,
  installApk,
  runHabProtocolProbe,
  runHabLiveCapture,
  runPostInstall,
  runInstallAndSetup,
  restoreJConfig,
  freshSetupSteps,
  freshFullSteps,
  normalizePastedShell,
  runPastedShell,
  type CarSession,
  type ProbeControl,
  type SetupStep,
} from "./adb-client";
import { JConfigRecorder, listApps, type AppEntry, type RecorderResult, type RecorderStats } from "./recorder";
import { liveStatusLine, probeStatusLine } from "./hab-report";
import { InstallerError, errorMessage } from "./errors";
import { makeZip, type ZipEntry } from "./zip";

const connectBtn = document.querySelector("#connect-btn") as HTMLButtonElement;
const disconnectBtn = document.querySelector("#disconnect-btn") as HTMLButtonElement;
const connectStatus = document.querySelector("#connect-status") as HTMLParagraphElement;
const deviceInfo = document.querySelector("#device-info") as HTMLDivElement;
const deviceFields = document.querySelector("#device-fields") as HTMLDListElement;
const installCard = document.querySelector("#install-card") as HTMLElement;
const apkInput = document.querySelector("#apk-input") as HTMLInputElement;
const fileLabel = document.querySelector("#file-label") as HTMLSpanElement;
const fileMeta = document.querySelector("#file-meta") as HTMLParagraphElement;
const installBtn = document.querySelector("#install-btn") as HTMLButtonElement;
const customInstallBtn = document.querySelector("#custom-install-btn") as HTMLButtonElement;
const customFileLabel = document.querySelector("#custom-file-label") as HTMLSpanElement;
const progressWrap = document.querySelector("#progress-wrap") as HTMLDivElement;
const progressFill = document.querySelector("#progress-fill") as HTMLDivElement;
const progressText = document.querySelector("#progress-text") as HTMLParagraphElement;
const installStatus = document.querySelector("#install-status") as HTMLParagraphElement;
const installOutput = document.querySelector("#install-output") as HTMLPreElement;
const browserBanner = document.querySelector("#browser-banner") as HTMLDivElement;
const dumpBtn = document.querySelector("#dump-btn") as HTMLButtonElement;
const dumpDownloadBtn = document.querySelector("#dump-download-btn") as HTMLButtonElement;
const dumpStatus = document.querySelector("#dump-status") as HTMLParagraphElement;
const dumpOutput = document.querySelector("#dump-output") as HTMLPreElement;
const probeBtn = document.querySelector("#probe-btn") as HTMLButtonElement;
const probeDownloadBtn = document.querySelector("#probe-download-btn") as HTMLButtonElement;
const probeStatus = document.querySelector("#probe-status") as HTMLParagraphElement;
const probeOutput = document.querySelector("#probe-output") as HTMLPreElement;
const probeStopBtn = document.querySelector("#probe-stop-btn") as HTMLButtonElement;
const jconfigRestoreBtn = document.querySelector("#jconfig-restore-btn") as HTMLButtonElement;
const liveBtn = document.querySelector("#live-btn") as HTMLButtonElement;
const liveStopBtn = document.querySelector("#live-stop-btn") as HTMLButtonElement;
const liveDownloadBtn = document.querySelector("#live-download-btn") as HTMLButtonElement;
const liveZipBtn = document.querySelector("#live-zip-btn") as HTMLButtonElement;
const liveCopyBtn = document.querySelector("#live-copy-btn") as HTMLButtonElement;
const liveStatus = document.querySelector("#live-status") as HTMLParagraphElement;
const liveOutput = document.querySelector("#live-output") as HTMLPreElement;
const shellCmd = document.querySelector("#shell-cmd") as HTMLTextAreaElement;
const shellRunBtn = document.querySelector("#shell-run-btn") as HTMLButtonElement;
const shellStatus = document.querySelector("#shell-status") as HTMLParagraphElement;
const shellOutput = document.querySelector("#shell-output") as HTMLPreElement;
const setupCard = document.querySelector("#setup-card") as HTMLElement;
const setupSummary = document.querySelector("#setup-summary") as HTMLDivElement;
const setupBtn = document.querySelector("#setup-btn") as HTMLButtonElement;
const setupList = document.querySelector("#setup-list") as HTMLUListElement;
const setupStatus = document.querySelector("#setup-status") as HTMLParagraphElement;
let settingUp = false;
let recording = false;
let recorder: JConfigRecorder | undefined;
let recResult: RecorderResult | undefined;
const recApp = document.querySelector("#rec-app") as HTMLSelectElement;
const recPkgManual = document.querySelector("#rec-pkg-manual") as HTMLInputElement;
const recRefreshBtn = document.querySelector("#rec-refresh-btn") as HTMLButtonElement;
const recAppHint = document.querySelector("#rec-app-hint") as HTMLParagraphElement;
let appsLoading = false;
let appsLoadedFor: CarSession | undefined;
let appList: AppEntry[] = [];
const recStartBtn = document.querySelector("#rec-start-btn") as HTMLButtonElement;
const recStopBtn = document.querySelector("#rec-stop-btn") as HTMLButtonElement;
const recLive = document.querySelector("#rec-live") as HTMLDivElement;
const recStats = document.querySelector("#rec-stats") as HTMLParagraphElement;
const recChips = document.querySelector("#rec-chips") as HTMLDivElement;
const recInput = document.querySelector("#rec-mark-input") as HTMLInputElement;
const recMarkBtn = document.querySelector("#rec-mark-btn") as HTMLButtonElement;
const recStatus = document.querySelector("#rec-status") as HTMLParagraphElement;
const recCapture = document.querySelector("#rec-capture") as HTMLInputElement;
const recZipBtn = document.querySelector("#rec-zip-btn") as HTMLButtonElement;
const recTxtBtn = document.querySelector("#rec-txt-btn") as HTMLButtonElement;
let probeControl: ProbeControl | undefined;
let liveControl: ProbeControl | undefined;

let session: CarSession | undefined;
let selectedFile: File | undefined;
let connecting = false;
let installing = false;
let dumping = false;
let lastDumpText = "";
let lastProbeText = "";
let probing = false;
let liveRunning = false;
let shellRunning = false;
let lastLiveReport = "";
let lastLiveZip: Blob | undefined;
const PILOT_CATALOG_URL =
  "https://raw.githubusercontent.com/guyazran95-del/-azrancontrol-releases/main/jdrive-latest.json";
const BUNDLED_AURORA_URL = "Pilot-Store-4.8.3.apk?v=18";
const BUNDLED_AURORA_NAME = "Pilot-Store-4.8.3.apk";
let bundledJdrive: File | undefined;
let bundledAurora: File | undefined;

interface PilotCatalog {
  version: string;
  versionCode?: number;
  url: string;
  sha256: string;
  size?: number;
}

const hebrew: Record<string, string> = {
  "insecure-context":
    "WebUSB עובד רק ב־HTTPS או ב־localhost. פתחו את האתר ב־Chrome או Edge בכתובת localhost או באתר מאובטח.",
  "webusb-unsupported":
    "הדפדפן לא תומך ב־WebUSB. יש להשתמש ב־Chrome או Edge (לא Firefox ולא Safari).",
  "no-device":
    "לא נבחר מכשיר. חברו את כבל ה־A-to-A, בחרו את הרכב בחלון של הדפדפן, ונסו שוב.",
  "device-busy":
    "יציאת ה־USB תפוסה על ידי תוכנה אחרת. סגרו את Android Studio והריצו adb kill-server, ואז נסו שוב.",
  "auth-rejected":
    "האישור נדחה או נכשל. אשרו את דיאלוג ה־ADB במסך הרכב (מומלץ לסמן Always allow) ונסו שוב.",
  disconnected: "החיבור ב־USB נותק. בדקו את הכבל ואת יציאת הרכב, ואז התחברו מחדש.",
  "invalid-apk": "יש לבחור קובץ APK תקין.",
  "push-failed": "העברת ה־APK לרכב נכשלה.",
  "install-failed": "ההתקנה נדחתה על ידי הרכב.",
  unknown: "אירעה שגיאה לא צפויה.",
};

function setStatus(el: HTMLElement, message: string, kind: "ok" | "warn" | "err" | "" = "") {
  el.textContent = message;
  el.classList.remove("ok", "warn", "err");
  if (kind) el.classList.add(kind);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function friendlyError(error: unknown): { text: string; detail?: string } {
  if (error instanceof InstallerError) {
    return {
      text: hebrew[error.code] ?? error.message,
      detail: error.detail,
    };
  }
  return { text: hebrew.unknown, detail: errorMessage(error) };
}

function showOutput(text: string | undefined) {
  if (!text) {
    installOutput.hidden = true;
    installOutput.textContent = "";
    return;
  }
  installOutput.hidden = false;
  installOutput.textContent = text;
}

function setInstallEnabled() {
  const busy = installing || connecting || dumping || probing || liveRunning || settingUp || recording || shellRunning;
  const bundledReady = Boolean(bundledJdrive) && Boolean(bundledAurora);
  const ready = Boolean(session) && bundledReady && !busy;
  installBtn.disabled = !ready;
  customInstallBtn.disabled = !(session && selectedFile && !busy);
  installCard.classList.toggle("is-disabled", !session);
  apkInput.disabled = !session || busy;
  dumpBtn.disabled = !session || busy;
  probeBtn.disabled = !session || busy;
  liveBtn.disabled = !session || busy;
  setupBtn.disabled = !session || busy;
  recStartBtn.disabled = !session || busy;
  recRefreshBtn.disabled = !session || busy;
  recApp.disabled = !session || busy || appList.length === 0;
  if (session && !busy && !appsLoading && appsLoadedFor !== session) void loadApps();
  if (!session) { appsLoadedFor = undefined; }
  jconfigRestoreBtn.disabled = !session || busy;
  shellCmd.disabled = !session || busy;
  shellRunBtn.disabled = !session || busy || !normalizePastedShell(shellCmd.value);
}

function showDumpOutput(text: string | undefined) {
  if (!text) {
    dumpOutput.hidden = true;
    dumpOutput.textContent = "";
    return;
  }
  dumpOutput.hidden = false;
  dumpOutput.textContent = text;
  dumpOutput.scrollTop = 0;
}

function downloadText(text: string, prefix: string) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${prefix}-${stamp}.txt`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function showProbeOutput(text: string | undefined) {
  if (!text) {
    probeOutput.hidden = true;
    probeOutput.textContent = "";
    return;
  }
  probeOutput.hidden = false;
  probeOutput.textContent = text;
  probeOutput.scrollTop = 0;
}

async function loadBundledFile(urlPath: string, name: string): Promise<File> {
  const url = new URL(urlPath, document.baseURI).href;
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`${name}: HTTP ${res.status}`);
  }
  const blob = await res.blob();
  return new File([blob], name, { type: "application/vnd.android.package-archive" });
}

function setPilotLabels(version?: string) {
  const verEl = document.querySelector("#pilot-ver");
  const footEl = document.querySelector("#pilot-foot");
  if (verEl) verEl.textContent = version ? `Pilot ${version}` : "Pilot (טוען מהקטלוג החי)";
  if (footEl) {
    footEl.textContent = version
      ? `JDrive Installer · Pilot ${version} · Pilot Store · לכידת סשן חי`
      : "JDrive Installer · Pilot · Pilot Store · לכידת סשן חי";
  }
}

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function loadPilotCatalog(): Promise<PilotCatalog> {
  const res = await fetch(`${PILOT_CATALOG_URL}?t=${Date.now()}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`jdrive-latest.json: HTTP ${res.status}`);
  const data = (await res.json()) as PilotCatalog;
  if (!data?.version || !data.url || !data.sha256) {
    throw new Error("jdrive-latest.json חסר version/url/sha256");
  }
  return data;
}

function pilotCandidateUrls(catalog: PilotCatalog): string[] {
  const version = encodeURIComponent(catalog.version);
  const sha = encodeURIComponent(catalog.sha256.toLowerCase());
  return [
    ...new Set([
      new URL(`JDrive-latest.apk?v=${version}&sha=${sha}`, document.baseURI).href,
      new URL(`JDrive-${catalog.version}.apk?sha=${sha}`, document.baseURI).href,
      `https://guyazran95-del.github.io/jdrive-installer/JDrive-latest.apk?sha=${sha}`,
      `https://raw.githubusercontent.com/guyazran95-del/jdrive-installer/main/JDrive-latest.apk?sha=${sha}`,
      `https://cdn.jsdelivr.net/gh/guyazran95-del/jdrive-installer@main/JDrive-latest.apk?sha=${sha}`,
      `https://guyazran95-del.github.io/-azrancontrol-releases/JDrive-${catalog.version}.apk?sha=${sha}`,
      `https://raw.githubusercontent.com/guyazran95-del/-azrancontrol-releases/main/JDrive-${catalog.version}.apk?sha=${sha}`,
      `https://guyazran95-del.github.io/-azrancontrol-releases/JDrive.apk?sha=${sha}`,
      `https://raw.githubusercontent.com/guyazran95-del/-azrancontrol-releases/main/JDrive.apk?sha=${sha}`,
      catalog.url,
    ]),
  ];
}

async function loadPilotApk(catalog: PilotCatalog): Promise<File> {
  const want = catalog.sha256.toLowerCase();
  const errors: string[] = [];
  for (const url of pilotCandidateUrls(catalog)) {
    try {
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) {
        errors.push(`${url}: HTTP ${res.status}`);
        continue;
      }
      const buf = await res.arrayBuffer();
      if (catalog.size && buf.byteLength !== Number(catalog.size)) {
        errors.push(`${url}: size ${buf.byteLength}`);
        continue;
      }
      const sha = await sha256Hex(buf);
      if (sha !== want) {
        errors.push(`${url}: sha256 mismatch`);
        continue;
      }
      return new File([buf], `JDrive-${catalog.version}.apk`, {
        type: "application/vnd.android.package-archive",
      });
    } catch (error) {
      errors.push(`${url}: ${errorMessage(error)}`);
    }
  }
  throw new Error(
    `לא ניתן להוריד את Pilot ${catalog.version} עם sha256 תואם לקטלוג. ${errors.join(" | ")}`,
  );
}

async function loadBundledApk(): Promise<void> {
  try {
    setPilotLabels();
    const catalog = await loadPilotCatalog();
    setPilotLabels(catalog.version);
    const [aurora, jdrive] = await Promise.all([
      loadBundledFile(BUNDLED_AURORA_URL, BUNDLED_AURORA_NAME),
      loadPilotApk(catalog),
    ]);
    bundledAurora = aurora;
    bundledJdrive = jdrive;
    fileLabel.textContent = `Pilot Store + Pilot ${catalog.version}`;
    fileMeta.textContent = `Pilot Store ${formatBytes(aurora.size)} · Pilot ${catalog.version} (קוד ${catalog.versionCode ?? "?"}) ${formatBytes(jdrive.size)} · מאומת מול jdrive-latest.json`;
    setPilotLabels(catalog.version);
  } catch (error) {
    fileLabel.textContent = "לא נמצאו האפליקציות הכלולות באתר";
    fileMeta.textContent = errorMessage(error);
    setPilotLabels();
  }
  setInstallEnabled();
}

function renderDevice(current: CarSession) {
  const rows: Array<[string, string | undefined]> = [
    ["שם USB", current.info.usbName],
    ["דגם", current.info.model],
    ["יצרן", current.info.manufacturer],
    ["מספר סידורי", current.info.serial],
    ["מוצר", current.info.product],
    ["גרסת מערכת", current.info.buildId],
  ];
  deviceFields.replaceChildren();
  for (const [label, value] of rows) {
    if (!value) continue;
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    deviceFields.append(dt, dd);
  }
  deviceInfo.hidden = false;
}

function clearDevice() {
  deviceInfo.hidden = true;
  deviceFields.replaceChildren();
}

function resetProgress() {
  progressWrap.hidden = true;
  progressFill.style.width = "0%";
  progressText.textContent = "";
}

async function tearDownSession() {
  const current = session;
  session = undefined;
  if (current) {
    try {
      await current.close();
    } catch {
      // Already gone.
    }
  }
  disconnectBtn.hidden = true;
  connectBtn.disabled = false;
  clearDevice();
  setInstallEnabled();
}

function watchDisconnect(current: CarSession) {
  void current.adb.disconnected.then(async () => {
    if (session !== current) return;
    session = undefined;
    disconnectBtn.hidden = true;
    connectBtn.disabled = false;
    clearDevice();
    setInstallEnabled();
    setStatus(connectStatus, "החיבור לרכב נותק.", "warn");
    if (installing) {
      setStatus(installStatus, hebrew.disconnected, "err");
    }
  });
}


function mapInstallStatus(message: string): string {
  if (message.startsWith("Uninstalling leftover package")) {
    const pkg = message.replace(/^Uninstalling leftover package\s+/, "").replace(/…$/, "");
    return `מסירים התקנה ישנה שנשארה (${pkg})…`;
  }
  if (message.includes("has a different signature")) {
    return "נמצאה התקנה קיימת עם חתימה אחרת. מסירים אותה ומתקינים מחדש…";
  }
  if (message.startsWith("Uninstall of ") && message.includes("did not complete")) {
    return "הסרת ההתקנה הישנה לא הושלמה. פרטים למטה.";
  }
  if (message.startsWith("Pushing the APK")) {
    return "דוחפים את ה־APK אל /data/local/tmp…";
  }
  if (message.startsWith("Pushing the session installer")) {
    return "דוחפים את עוזר ההתקנה (DEX) לרכב…";
  }
  if (message.startsWith("Installing via PackageInstaller")) {
    return "מתקינים דרך PackageInstaller (app_process)…";
  }
  if (message.startsWith("Session install did not report Success")) {
    return "התקנת הסשן לא דיווחה Success; נופלים ל־pm install -r -d -g…";
  }
  if (message.startsWith("Install blocked by user restriction")) {
    return "ההתקנה נחסמה במדיניות הרכב. מנקים את הגבלת ההתקנה ומנסים שוב…";
  }
  if (message.startsWith("Retrying pm install -r -d -g --user ")) {
    const user = message
      .replace(/^Retrying pm install -r -d -g --user\s+/, "")
      .replace(/…$/, "");
    return `מנסים שוב עם pm install --user ${user}…`;
  }
  if (message.startsWith("Retrying pm install")) {
    return "מנסים שוב עם pm install…";
  }
  if (message.startsWith("Listing users")) {
    return "קוראים את רשימת המשתמשים ברכב…";
  }
  if (message.startsWith("Trying:")) {
    return `מנסים לבטל הגבלה: ${message.slice("Trying:".length).trim()}`;
  }
  if (message.startsWith("pm install --user") && message.includes("failed to run")) {
    return "ניסיון התקנה למשתמש נכשל; עוברים למשתמש הבא…";
  }
  if (message.startsWith("Removing temporary")) {
    return "מוחקים קבצים זמניים…";
  }
  if (message.startsWith("Removing")) {
    return "מוחקים את הקובץ הזמני…";
  }
  if (message.startsWith("Running pm") || message.startsWith("falling back to pm")) {
    return "מריצים pm install…";
  }
  return message;
}

function checkBrowser() {
  const support = getWebUsbSupport();
  if (support === "ok") {
    browserBanner.hidden = true;
    connectBtn.disabled = false;
    return;
  }
  browserBanner.hidden = false;
  browserBanner.className =
    support === "insecure" ? "banner banner-warn" : "banner banner-err";
  browserBanner.textContent =
    support === "insecure" ? hebrew["insecure-context"] : hebrew["webusb-unsupported"];
  connectBtn.disabled = true;
}

connectBtn.addEventListener("click", () => {
  void (async () => {
    if (connecting || installing) return;
    connecting = true;
    connectBtn.disabled = true;
    setStatus(connectStatus, "פותחים את חלון בחירת המכשיר…", "warn");
    try {
      if (session) await tearDownSession();
      const next = await connectToCar((message) => {
        const he =
          message.startsWith("Select the car")
            ? "בחרו את הרכב בחלון של הדפדפן…"
            : message.startsWith("Opening the USB")
              ? "מתחברים ליציאת ה־USB…"
              : message.startsWith("Waiting for authorization")
                ? "ממתינים לאישור במסך הרכב. לחצו Allow (ומומלץ Always allow)…"
                : message.startsWith("Reading device")
                  ? "קוראים את פרטי המכשיר…"
                  : message;
        setStatus(connectStatus, he, "warn");
      });
      session = next;
      watchDisconnect(next);
      renderDevice(next);
      disconnectBtn.hidden = false;
      setStatus(
        connectStatus,
        `מחובר: ${next.info.model || next.info.usbName} · ${next.info.serial}`,
        "ok",
      );
    } catch (error) {
      const { text, detail } = friendlyError(error);
      setStatus(connectStatus, text, "err");
      if (detail) {
        showOutput(detail);
      }
    } finally {
      connecting = false;
      connectBtn.disabled = false;
      setInstallEnabled();
    }
  })();
});

disconnectBtn.addEventListener("click", () => {
  void (async () => {
    await tearDownSession();
    setStatus(connectStatus, "נותק.", "");
  })();
});

apkInput.addEventListener("change", () => {
  const file = apkInput.files?.[0];
  selectedFile = file;
  resetProgress();
  showOutput(undefined);
  setStatus(installStatus, "", "");
  if (!file) {
    customFileLabel.textContent = "בחירת קובץ APK…";
  } else {
    customFileLabel.textContent = `${file.name} · ${formatBytes(file.size)}`;
  }
  setInstallEnabled();
});

function reportPushProgress(phase: "aurora" | "jdrive", sent: number, total: number) {
  const label = phase === "aurora" ? "Aurora Store" : "JDrive";
  const pct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 0;
  progressFill.style.width = `${pct}%`;
  progressText.textContent = `${label}: הועלו ${formatBytes(sent)} מתוך ${formatBytes(total)} (${pct}%)`;
}

installBtn.addEventListener("click", () => {
  void (async () => {
    if (!session || !bundledAurora || !bundledJdrive || installing) return;
    installing = true;
    setInstallEnabled();
    connectBtn.disabled = true;
    disconnectBtn.disabled = true;
    resetProgress();
    progressWrap.hidden = false;
    showOutput(undefined);
    setupSummary.hidden = true;
    renderSetup(freshFullSteps());
    setupList.hidden = false;
    scrollToSetup();
    setStatus(installStatus, "מתקינים את Aurora Store ואת JDrive, ואז מגדירים הכול אוטומטית…", "warn");
    try {
      const steps = await runInstallAndSetup(
        session,
        { aurora: bundledAurora, jdrive: bundledJdrive },
        renderSetup,
        {
          onStatus(message) {
            setStatus(installStatus, mapInstallStatus(message), "warn");
          },
          onProgress: reportPushProgress,
        },
      );
      const failed = steps.filter((s) => s.state === "fail").length;
      const warned = steps.filter((s) => s.state === "warn").length;
      const auroraOk = steps.find((s) => s.id === "aurora")?.state === "ok";
      const jdriveOk = steps.find((s) => s.id === "jdrive-apk")?.state === "ok";
      setupSummary.hidden = false;
      setupSummary.className = `setup-summary ${failed ? "setup-summary-fail" : warned ? "setup-summary-warn" : "setup-summary-ok"}`;
      if (failed === 0 && warned === 0) {
        setupSummary.textContent = "✓ Aurora Store ו־JDrive הותקנו, וההגדרה הושלמה. אפשר להשתמש ברכב.";
        setStatus(installStatus, "ההתקנה וההגדרה הושלמו בהצלחה.", "ok");
      } else if (failed === 0) {
        setupSummary.textContent = "! ההתקנה הושלמה עם הערות. בדקו את הרשימה למטה.";
        setStatus(installStatus, "ההתקנה הושלמה עם הערות. ראו את הרשימה למטה.", "warn");
      } else {
        setupSummary.textContent = `✗ ${failed} שלבים נכשלו. צלמו את הרשימה ושלחו.`;
        setStatus(
          installStatus,
          auroraOk && !jdriveOk
            ? "Aurora הותקן, אבל התקנת JDrive נכשלה. ראו את הרשימה למטה."
            : "חלק מהשלבים נכשלו. ראו את הרשימה למטה.",
          "err",
        );
      }
      scrollToSetup();
    } catch (error) {
      const { text, detail } = friendlyError(error);
      setStatus(installStatus, text, "err");
      showOutput(detail ?? (error instanceof InstallerError ? error.message : errorMessage(error)));
    } finally {
      installing = false;
      connectBtn.disabled = false;
      disconnectBtn.disabled = false;
      setInstallEnabled();
    }
  })();
});

customInstallBtn.addEventListener("click", () => {
  void (async () => {
    const apkFile = selectedFile;
    if (!session || !apkFile || installing) return;
    installing = true;
    setInstallEnabled();
    connectBtn.disabled = true;
    disconnectBtn.disabled = true;
    resetProgress();
    progressWrap.hidden = false;
    showOutput(undefined);
    setStatus(installStatus, `מתקינים את ${apkFile.name}…`, "warn");
    try {
      const result = await installApk(session, apkFile, {
        onStatus(message) {
          setStatus(installStatus, mapInstallStatus(message), "warn");
        },
        onProgress(sent, total) {
          const pct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 0;
          progressFill.style.width = `${pct}%`;
          progressText.textContent = `הועלו ${formatBytes(sent)} מתוך ${formatBytes(total)} (${pct}%)`;
        },
      });
      setStatus(installStatus, "ההתקנה הצליחה.", "ok");
      showOutput(result.output);
      if (/jdrive/i.test(apkFile.name)) {
        installing = false;
        await doSetup();
        setStatus(installStatus, "ההתקנה הסתיימה. ראו את תוצאות ההגדרה האוטומטית למטה.", "ok");
      }
    } catch (error) {
      const { text, detail } = friendlyError(error);
      setStatus(installStatus, text, "err");
      showOutput(detail ?? (error instanceof InstallerError ? error.message : errorMessage(error)));
    } finally {
      installing = false;
      connectBtn.disabled = false;
      disconnectBtn.disabled = false;
      setInstallEnabled();
    }
  })();
});


dumpBtn.addEventListener("click", () => {
  void (async () => {
    if (!session || dumping || installing || connecting || probing || liveRunning || shellRunning) return;
    dumping = true;
    lastDumpText = "";
    dumpDownloadBtn.hidden = true;
    setInstallEnabled();
    connectBtn.disabled = true;
    disconnectBtn.disabled = true;
    showDumpOutput(undefined);
    setStatus(dumpStatus, "אוספים נתונים מהרכב. ודאו ש־JConfig מקליט…", "warn");
    try {
      const text = await collectCameraDump(session, (message) => {
        setStatus(dumpStatus, message, "warn");
      });
      lastDumpText = text;
      showDumpOutput(text);
      dumpDownloadBtn.hidden = false;
      const hasCameraProc = /camera_pid=\d+/.test(text) || /camera=\d+/.test(text);
      setStatus(
        dumpStatus,
        hasCameraProc
          ? "הדאמפ מוכן. אפשר להוריד את הקובץ ולשלוח אותו."
          : "הדאמפ מוכן, אבל תהליך ההקלטה של JConfig לא נמצא. ודאו שההקלטה פעילה ונסו שוב.",
        hasCameraProc ? "ok" : "warn",
      );
    } catch (error) {
      const { text, detail } = friendlyError(error);
      setStatus(dumpStatus, text, "err");
      showDumpOutput(detail ?? (error instanceof InstallerError ? error.message : errorMessage(error)));
    } finally {
      dumping = false;
      connectBtn.disabled = false;
      disconnectBtn.disabled = false;
      setInstallEnabled();
    }
  })();
});

dumpDownloadBtn.addEventListener("click", () => {
  if (lastDumpText) downloadText(lastDumpText, "jdrive-cam-dump");
});

probeBtn.addEventListener("click", () => {
  void (async () => {
    if (!session || dumping || installing || connecting || probing || liveRunning || settingUp || shellRunning) return;
    probing = true;
    probeControl = { stopRequested: false };
    lastProbeText = "";
    probeDownloadBtn.hidden = false;
    probeDownloadBtn.disabled = false;
    probeStopBtn.hidden = false;
    probeStopBtn.disabled = false;
    setInstallEnabled();
    connectBtn.disabled = true;
    disconnectBtn.disabled = true;
    showProbeOutput(undefined);
    setStatus(probeStatus, "מתחילים בדיקת HAB… עוצרים את JConfig ואז מריצים את ה־Probe. אפשר להוריד את מה שנאסף בכל רגע.", "warn");
    try {
      const text = await runHabProtocolProbe(session, {
        onStatus: (message) => setStatus(probeStatus, message, "warn"),
        onLog: (full) => {
          lastProbeText = full;
          probeOutput.hidden = false;
          probeOutput.textContent = full;
          probeOutput.scrollTop = probeOutput.scrollHeight;
        },
        control: probeControl,
      });
      lastProbeText = text;
      showProbeOutput(text);
      probeOutput.scrollTop = probeOutput.scrollHeight;
      if (text.includes("===== summary =====")) {
        const st = probeStatusLine(text);
        setStatus(probeStatus, st.text, st.kind);
      } else {
        setStatus(probeStatus, "הבדיקה הסתיימה לפני הסיכום. אפשר להוריד את מה שנאסף ולשלוח.", "warn");
      }
    } catch (error) {
      const { text, detail } = friendlyError(error);
      setStatus(probeStatus, text + " — אפשר עדיין להוריד את מה שנאסף.", "err");
      lastProbeText += "\n\nERROR: " + (detail ?? (error instanceof InstallerError ? error.message : errorMessage(error))) + "\n";
      showProbeOutput(lastProbeText);
    } finally {
      probing = false;
      probeStopBtn.hidden = true;
      probeDownloadBtn.hidden = false;
      connectBtn.disabled = false;
      disconnectBtn.disabled = false;
      setInstallEnabled();
    }
  })();
});

probeStopBtn.addEventListener("click", () => {
  if (probeControl) probeControl.stopRequested = true;
  probeStopBtn.disabled = true;
  setStatus(probeStatus, "עוצרים, משחזרים את JConfig ומכינים את הקובץ להורדה…", "warn");
});

jconfigRestoreBtn.addEventListener("click", () => {
  void (async () => {
    if (!session || probing || liveRunning || shellRunning) return;
    const out = await restoreJConfig(session);
    setStatus(probeStatus, `JConfig: ${out.trim().replace(/\n/g, " · ")}`, "ok");
  })();
});

function showLiveOutput(text: string | undefined) {
  if (!text) {
    liveOutput.hidden = true;
    liveOutput.textContent = "";
    return;
  }
  liveOutput.hidden = false;
  liveOutput.textContent = text;
  liveOutput.scrollTop = liveOutput.scrollHeight;
}

function liveZipFrom(report: string, binaryLog: string, context: string, logcat: string): Blob {
  const enc = (name: string, text: string): ZipEntry => ({ name, data: new TextEncoder().encode(text) });
  const readme = [
    "JDrive לכידת סשן חי",
    "report.txt — הדוח המלא, כולל הסיכום בעברית.",
    "hab-live.txt — פלט כלי ה־HAB (פתיחת ערוץ, הודעת בקרה, ייבוא, ואז שלב EXPORT).",
    "context.txt — מה שה־shell הצליח לקרוא (uid, /dev/hab, תהליך, dumpsys).",
    "logcat.txt — logcat מסונן לזמן הלכידה.",
    "JConfig לא נעצר. אחרי רצף v16 רץ שלב EXPORT: פרסום מזהי ייצוא ובדיקה אם נכתבו פריימים לחלון.",
    "",
  ].join("\n");
  return makeZip([
    enc("00-README.txt", readme),
    enc("report.txt", report),
    enc("hab-live.txt", binaryLog || "(no binary log)\n"),
    enc("context.txt", context || "(no context)\n"),
    enc("logcat.txt", logcat || "(no logcat)\n"),
  ]);
}

liveBtn.addEventListener("click", () => {
  void (async () => {
    if (!session || dumping || installing || connecting || probing || liveRunning || settingUp || shellRunning || recording) return;
    liveRunning = true;
    liveControl = { stopRequested: false };
    lastLiveReport = "";
    lastLiveZip = undefined;
    liveDownloadBtn.hidden = false;
    liveDownloadBtn.disabled = false;
    liveCopyBtn.hidden = false;
    liveCopyBtn.disabled = false;
    liveZipBtn.hidden = true;
    liveStopBtn.hidden = false;
    liveStopBtn.disabled = false;
    setInstallEnabled();
    connectBtn.disabled = true;
    disconnectBtn.disabled = true;
    showLiveOutput(undefined);
    setStatus(liveStatus, "מתחילים לכידת סשן חי. השאירו את מצלמות JConfig על המסך. אפשר להוריד את מה שנאסף בכל רגע.", "warn");
    try {
      const result = await runHabLiveCapture(session, {
        onStatus: (message) => setStatus(liveStatus, message, "warn"),
        onLog: (full) => {
          lastLiveReport = full;
          showLiveOutput(full);
        },
        control: liveControl,
      });
      lastLiveReport = result.report;
      lastLiveZip = liveZipFrom(result.report, result.binaryLog, result.context, result.logcat);
      showLiveOutput(result.report);
      liveZipBtn.hidden = false;
      liveCopyBtn.hidden = false;
      const st = liveStatusLine(result.report);
      setStatus(liveStatus, st.text, st.kind);
    } catch (error) {
      const { text, detail } = friendlyError(error);
      setStatus(liveStatus, text + " — אפשר עדיין להוריד את מה שנאסף.", "err");
      lastLiveReport += "\n\nERROR: " + (detail ?? (error instanceof InstallerError ? error.message : errorMessage(error))) + "\n";
      showLiveOutput(lastLiveReport);
      if (lastLiveReport) {
        lastLiveZip = liveZipFrom(lastLiveReport, "", "", "");
        liveZipBtn.hidden = false;
        liveCopyBtn.hidden = false;
      }
    } finally {
      liveRunning = false;
      liveStopBtn.hidden = true;
      liveDownloadBtn.hidden = false;
      liveCopyBtn.hidden = false;
      connectBtn.disabled = false;
      disconnectBtn.disabled = false;
      setInstallEnabled();
    }
  })();
});

liveStopBtn.addEventListener("click", () => {
  if (liveControl) liveControl.stopRequested = true;
  liveStopBtn.disabled = true;
  setStatus(liveStatus, "עוצרים ומכינים את הדוח להורדה. JConfig לא נעצר.", "warn");
});

liveDownloadBtn.addEventListener("click", () => {
  if (lastLiveReport) downloadText(lastLiveReport, "jdrive-hab-live");
});

liveZipBtn.addEventListener("click", () => {
  if (lastLiveZip) downloadBlob(lastLiveZip, `jdrive-hab-live-${recStamp()}.zip`);
});

liveCopyBtn.addEventListener("click", () => {
  if (!lastLiveReport) return;
  const done = () => setStatus(liveStatus, "הדוח הועתק. אפשר להדביק אותו ולשלוח.", "ok");
  const fail = () => setStatus(liveStatus, "ההעתקה נכשלה. השתמשו בהורדת הדוח.", "warn");
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(lastLiveReport).then(done, fail);
    return;
  }
  fail();
});

function showShellOutput(text: string) {
  shellOutput.hidden = false;
  shellOutput.textContent = text;
  shellOutput.scrollTop = shellOutput.scrollHeight;
}

async function runShellCommand() {
  if (!session || shellRunning) return;
  if (installing || connecting || dumping || probing || liveRunning || settingUp || recording) return;
  const cmd = normalizePastedShell(shellCmd.value);
  if (!cmd) {
    setStatus(shellStatus, "הדביקו פקודת shell. קידומת adb shell, אם יש, מוסרת.", "warn");
    return;
  }
  if (cmd.length > 12000) {
    setStatus(shellStatus, "הפקודה ארוכה מדי.", "err");
    return;
  }
  shellRunning = true;
  setInstallEnabled();
  connectBtn.disabled = true;
  disconnectBtn.disabled = true;
  shellRunBtn.textContent = "רץ…";
  setStatus(shellStatus, "מריצים את הפקודה על הרכב…", "warn");
  shellOutput.hidden = true;
  shellOutput.textContent = "";
  try {
    const result = await runPastedShell(session, shellCmd.value);
    const shown = result.output.trim() ? result.output : "(אין פלט)";
    showShellOutput(shown.length > 100000 ? `${shown.slice(0, 100000)}\n… [הפלט נחתך]` : shown);
    if (result.timedOut) {
      setStatus(shellStatus, "הפקודה לא הסתיימה תוך 60 שניות. הפלט שנאסף מופיע למטה.", "warn");
    } else if (result.exitCode === 0) {
      setStatus(shellStatus, "הפקודה הסתיימה.", "ok");
    } else if (result.exitCode !== null) {
      setStatus(shellStatus, `הפקודה הסתיימה עם קוד יציאה ${result.exitCode}.`, "warn");
    } else {
      setStatus(shellStatus, "הפקודה רצה. הפלט למטה.", "warn");
    }
  } catch (error) {
    const { text, detail } = friendlyError(error);
    setStatus(shellStatus, text, "err");
    showShellOutput(detail ?? text);
  } finally {
    shellRunning = false;
    shellRunBtn.textContent = "הרץ";
    connectBtn.disabled = false;
    disconnectBtn.disabled = false;
    setInstallEnabled();
  }
}

shellCmd.addEventListener("input", () => {
  setInstallEnabled();
});

shellCmd.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  if (event.shiftKey) return;
  const oneLine = !shellCmd.value.includes("\n");
  if (!oneLine && !event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  void runShellCommand();
});

shellRunBtn.addEventListener("click", () => {
  void runShellCommand();
});

function renderSetup(steps: SetupStep[]) {
  setupCard.hidden = false;
  setupList.hidden = false;
  setupList.innerHTML = "";
  const icon: Record<string, string> = { pending: "○", run: "…", ok: "✓", warn: "!", fail: "✗" };
  for (const s of steps) {
    const li = document.createElement("li");
    li.className = `setup-item setup-${s.state}`;
    const i = document.createElement("span");
    i.className = "setup-icon";
    i.textContent = icon[s.state] ?? "○";
    const t = document.createElement("span");
    t.className = "setup-title";
    t.textContent = s.title;
    const d = document.createElement("span");
    d.className = "setup-detail";
    d.textContent = s.detail;
    li.append(i, t, d);
    setupList.append(li);
  }
}
renderSetup(freshSetupSteps());
setupList.hidden = true;

function scrollToSetup() {
  setupCard.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function doSetup(): Promise<void> {
  if (!session || settingUp) return;
  settingUp = true;
  setInstallEnabled();
  connectBtn.disabled = true;
  disconnectBtn.disabled = true;
  setStatus(setupStatus, "מגדירים הרשאות ונגישות ברכב…", "warn");
  setupSummary.hidden = true;
  renderSetup(freshSetupSteps());
  scrollToSetup();
  try {
    const steps = await runPostInstall(session, renderSetup);
    const allOk = steps.every((s) => s.state === "ok");
    const failedA11y = steps.find((s) => s.id === "a11y")?.state === "fail";
    setupSummary.hidden = false;
    setupSummary.className = `setup-summary ${steps.some((s) => s.state === "fail") ? "setup-summary-fail" : allOk ? "setup-summary-ok" : "setup-summary-warn"}`;
    setupSummary.textContent = steps.some((s) => s.state === "fail")
      ? `✗ ההגדרה לא הושלמה${failedA11y ? " — שירות הנגישות לא הופעל" : ""}. צלמו את המסך הזה ושלחו.`
      : allOk
        ? "✓ הכול הוגדר ואומת. JDrive מוכן — אפשר לחזור ליחידה ולנסות את המחוות."
        : "! ההגדרה הושלמה עם הערות. צלמו את הרשימה ושלחו.";
    scrollToSetup();
    const failed = steps.filter((s) => s.state === "fail").length;
    const warned = steps.filter((s) => s.state === "warn").length;
    if (failed === 0) {
      setStatus(
        setupStatus,
        warned ? "ההגדרה הושלמה עם הערות (ראו !)." : "הכול הוגדר ואומת. JDrive פועל ברכב.",
        warned ? "warn" : "ok",
      );
    } else {
      setStatus(setupStatus, `${failed} שלבים נכשלו. אפשר ללחוץ שוב על «הגדרה אוטומטית» או לצלם את הרשימה ולשלוח.`, "err");
    }
  } catch (error) {
    const { text } = friendlyError(error);
    setStatus(setupStatus, text, "err");
  } finally {
    settingUp = false;
    connectBtn.disabled = false;
    disconnectBtn.disabled = false;
    setInstallEnabled();
  }
}

setupBtn.addEventListener("click", () => void doSetup());

// ---- behaviour recorder (observation only) ----
function fmtTime(s: number) {
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function onRecStats(s: RecorderStats) {
  recStats.textContent = `${fmtTime(s.elapsedS)} · ${s.logLines.toLocaleString("en-US")} שורות · ${(s.bytes / 1048576).toFixed(1)}MB · ${s.marks} סימונים · ${s.shots} צילומים`;
  if (s.note) setStatus(recStatus, s.note, s.state === "done" ? "ok" : "warn");
}

function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function recStamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

async function stopRecording() {
  if (!recorder || recStopBtn.disabled) return;
  recStopBtn.disabled = true;
  recMarkBtn.disabled = true;
  setStatus(recStatus, "עוצרים ואוספים תמונת מצב סופית (עד כחצי דקה)…", "warn");
  try {
    recResult = await recorder.stop();
    recZipBtn.hidden = false;
    recTxtBtn.hidden = false;
    setStatus(recStatus, `ההקלטה מוכנה: ${recResult.summary}. אם ההורדה לא התחילה, לחצו על «הורדת ZIP».`, "ok");
    downloadBlob(recResult.zip, `app-recording-${recStamp()}.zip`);
  } catch (error) {
    setStatus(recStatus, `שגיאה בעצירה: ${errorMessage(error)}`, "err");
  } finally {
    recording = false;
    recStopBtn.hidden = true;
    recLive.hidden = true;
    connectBtn.disabled = false;
    disconnectBtn.disabled = false;
    setInstallEnabled();
  }
}

async function loadApps(): Promise<void> {
  if (!session || appsLoading) return;
  const current = session;
  appsLoading = true;
  recApp.disabled = true;
  recAppHint.textContent = "טוענים רשימת אפליקציות מהרכב…";
  try {
    appList = await listApps(current);
    appsLoadedFor = current;
    recApp.innerHTML = "";
    for (const a of appList) {
      const o = document.createElement("option");
      o.value = a.pkg;
      o.textContent = `${a.label} — ${a.pkg}${a.tags.length ? `  [${a.tags.join(", ")}]` : ""}${a.score >= 60 ? " ★" : ""}`;
      recApp.append(o);
    }
    const pick = appList.find((a) => a.pkg === "com.frodrigues.jconfig") ?? appList.find((a) => a.label === "כנראה של ודים") ?? appList[0];
    if (pick) recApp.value = pick.pkg;
    const guess = appList.filter((a) => a.label === "כנראה של ודים").length;
    recAppHint.textContent = appList.length === 0
      ? "לא נמצאו אפליקציות צד שלישי. הקלידו שם חבילה ידנית."
      : `נמצאו ${appList.length} אפליקציות${guess ? `, ${guess} מסומנות «כנראה של ודים»` : ""}. הנבחרת: ${pick?.label ?? ""}.`;
  } catch (error) {
    recAppHint.textContent = `לא הצלחנו לטעון את הרשימה (${errorMessage(error)}). הקלידו שם חבילה ידנית.`;
    appsLoadedFor = current;
  } finally {
    appsLoading = false;
    setInstallEnabled();
  }
}
recRefreshBtn.addEventListener("click", () => { appsLoadedFor = undefined; void loadApps(); });

function selectedApp(): { pkg: string; label: string } | undefined {
  const manual = recPkgManual.value.trim();
  if (manual) return /^[A-Za-z][\w]*(\.[\w]+)+$/.test(manual) ? { pkg: manual, label: manual } : undefined;
  const pkg = recApp.value;
  if (!pkg) return undefined;
  return { pkg, label: appList.find((a) => a.pkg === pkg)?.label ?? pkg };
}

recStartBtn.addEventListener("click", () => {
  void (async () => {
    if (!session || recording || probing || liveRunning || shellRunning) return;
    const app = selectedApp();
    if (!app) { setStatus(recStatus, "בחרו אפליקציה ברשימה או הקלידו שם חבילה תקין.", "err"); return; }
    recording = true;
    recResult = undefined;
    recZipBtn.hidden = true;
    recTxtBtn.hidden = true;
    recStopBtn.hidden = false;
    recStopBtn.disabled = false;
    recLive.hidden = false;
    recMarkBtn.disabled = true;
    connectBtn.disabled = true;
    disconnectBtn.disabled = true;
    setInstallEnabled();
    recorder = new JConfigRecorder(session, app.pkg, app.label, (s) => {
      onRecStats(s);
      if (s.state === "recording") recMarkBtn.disabled = false;
    }, recCapture.checked, () => void stopRecording());
    setStatus(recStatus, "מתחילים: תמונת מצב התחלתית…", "warn");
    try {
      await recorder.start();
    } catch (error) {
      const { text } = friendlyError(error);
      setStatus(recStatus, `ההקלטה לא התחילה: ${text}`, "err");
      await recorder.abort();
      recording = false;
      recStopBtn.hidden = true;
      recLive.hidden = true;
      connectBtn.disabled = false;
      disconnectBtn.disabled = false;
      setInstallEnabled();
    }
  })();
});

recMarkBtn.addEventListener("click", () => {
  if (!recorder || recorder.state !== "recording") return;
  const label = recInput.value.trim() || "סימון";
  recInput.value = "";
  void recorder.mark(label);
  recInput.focus();
});
recInput.addEventListener("keydown", (e) => { if (e.key === "Enter") recMarkBtn.click(); });
recChips.addEventListener("click", (e) => {
  const label = (e.target as HTMLElement).dataset?.label;
  if (label) { recInput.value = label; recInput.focus(); }
});
recStopBtn.addEventListener("click", () => void stopRecording());
recZipBtn.addEventListener("click", () => { if (recResult) downloadBlob(recResult.zip, `app-recording-${recStamp()}.zip`); });
recTxtBtn.addEventListener("click", () => { if (recResult) downloadBlob(recResult.text, `app-recording-${recStamp()}.txt`); });
window.addEventListener("beforeunload", (e) => { if (recording) { e.preventDefault(); e.returnValue = ""; } });

probeDownloadBtn.addEventListener("click", () => {
  if (lastProbeText) downloadText(lastProbeText, "jdrive-hab-probe");
});

checkBrowser();
setInstallEnabled();
void loadBundledApk();
