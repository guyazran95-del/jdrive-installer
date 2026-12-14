/**
 * Classify one MMID section from the HAB probe log.
 * A wall-clock kill after VC_OPEN succeeded is "channel open, no stream",
 * not an exclusive hold. ENODEV is "absent". EBUSY / ETIMEDOUT / a kill
 * before VC_OPEN returns is "truly busy".
 */

export type MmidClass =
  | "ABSENT"
  | "OPEN_OK_NO_FRAMES"
  | "TRUE_BUSY"
  | "VC_OPEN_FAILED"
  | "FRAME"
  | "NOT_REACHED"
  | "UNKNOWN";

export interface MmidVerdict {
  cls: MmidClass;
  detail: string;
}

const KNOWN: ReadonlySet<string> = new Set([
  "ABSENT",
  "OPEN_OK_NO_FRAMES",
  "TRUE_BUSY",
  "VC_OPEN_FAILED",
  "FRAME",
  "NOT_REACHED",
  "UNKNOWN",
]);

export const PROBE_MMIDS = [201, 202, 203, 204] as const;

export function sectionForMmid(log: string, mmid: number): string {
  const parts = log.split(`--- MMID ${mmid}`);
  if (parts.length < 2) return "";
  return parts[1].split("--- MMID")[0] ?? "";
}

function first(section: string, re: RegExp): string | undefined {
  return section.match(re)?.[1];
}

function heuristic(section: string): MmidClass {
  const recvBytes = first(section, /RECV ok sizebytes=(\d+)/);
  if (recvBytes !== undefined && Number(recvBytes) > 0) return "FRAME";

  const openErrno = first(section, /VC_OPEN failed errno=(\d+)/);
  if (openErrno !== undefined) {
    const e = Number(openErrno);
    if (e === 19) return "ABSENT";
    if (e === 16 || e === 110) return "TRUE_BUSY";
    return "VC_OPEN_FAILED";
  }

  if (/VC_OPEN ok\b/.test(section)) return "OPEN_OK_NO_FRAMES";
  if (/STAGE_TIMEOUT after|TIMEOUT after/.test(section)) return "TRUE_BUSY";

  const devErrno = first(section, /open FAILED errno=(\d+)/);
  if (devErrno !== undefined) {
    return Number(devErrno) === 19 ? "ABSENT" : "VC_OPEN_FAILED";
  }
  return "UNKNOWN";
}

function detailFor(cls: MmidClass, section: string): string {
  const err =
    first(section, /VC_OPEN failed errno=(\d+)/) ??
    first(section, /RESULT[^\n]*\berrno=(\d+)/) ??
    first(section, /open FAILED errno=(\d+)/);
  const vcid =
    first(section, /vcid=\d+ \((0x[0-9a-fA-F]+)\)/) ??
    first(section, /vcid=(0x[0-9a-fA-F]+|\d+)/);
  const extra = [err ? `errno=${err}` : "", vcid ? `vcid=${vcid}` : ""].filter(Boolean).join(" ");

  let base: string;
  switch (cls) {
    case "ABSENT":
      base = "לא קיים במכשיר (ENODEV)";
      break;
    case "OPEN_OK_NO_FRAMES":
      base = "ערוץ נפתח, אין זרם";
      if (/RECV failed errno=110|\brecv_errno=110\b/.test(section)) base += " — RECV חזר ETIMEDOUT";
      else if (/STAGE_TIMEOUT after|TIMEOUT after/.test(section)) base += " — RECV לא חזר עד מגבלת הזמן";
      else if (/RECV failed errno=(\d+)/.test(section)) {
        base += ` — RECV נכשל errno=${first(section, /RECV failed errno=(\d+)/)}`;
      } else base += " — לא התקבל פריים";
      break;
    case "TRUE_BUSY":
      base = "תפוס באמת (VC_OPEN נכשל או לא חזר)";
      break;
    case "VC_OPEN_FAILED":
      base = "פתיחת הערוץ נכשלה";
      break;
    case "FRAME":
      base = "התקבל מידע ב־RECV";
      break;
    case "NOT_REACHED":
      base = "לא בוצע";
      break;
    default:
      base = "לא זוהה";
  }
  return extra ? `${base} (${extra})` : base;
}

export function classifyMmidSection(section: string): MmidVerdict {
  const tagged = first(section, /RESULT\s+mmid=\d+\s+class=([A-Z_]+)/);
  const cls = (tagged && KNOWN.has(tagged) ? tagged : heuristic(section)) as MmidClass;
  return { cls, detail: detailFor(cls, section) };
}

export function summarizeProbe(log: string): string[] {
  return PROBE_MMIDS.map((mm) => {
    const sect = sectionForMmid(log, mm);
    if (!sect.trim()) return `MMID ${mm}: NOT_REACHED — לא בוצע`;
    const v = classifyMmidSection(sect);
    return `MMID ${mm}: ${v.cls} — ${v.detail}`;
  });
}

export function hebrewShort(cls: MmidClass): string {
  switch (cls) {
    case "ABSENT":
      return "לא קיים";
    case "OPEN_OK_NO_FRAMES":
      return "ערוץ פתוח בלי זרם";
    case "TRUE_BUSY":
      return "תפוס באמת";
    case "VC_OPEN_FAILED":
      return "פתיחה נכשלה";
    case "FRAME":
      return "התקבל מידע";
    case "NOT_REACHED":
      return "לא בוצע";
    default:
      return "לא זוהה";
  }
}

export interface ProbeStatusLine {
  text: string;
  kind: "ok" | "warn";
}

export function probeStatusLine(log: string): ProbeStatusLine {
  const rows = summarizeProbe(log);
  const classes = rows.map((row) => (first(row, /MMID \d+: ([A-Z_]+)/) ?? "UNKNOWN") as MmidClass);
  const short = rows.map((row, i) => `${PROBE_MMIDS[i]} ${hebrewShort(classes[i])}`);
  const joined = short.join(" · ");
  const tail = "הורידו את הקובץ ושלחו אותו.";
  const anyFrame = classes.includes("FRAME");
  const anyOpen = classes.includes("OPEN_OK_NO_FRAMES");
  const anyBusy = classes.includes("TRUE_BUSY");
  let text = `${joined}. ${tail}`;
  if (anyFrame) text = `התקבל מידע מהרכב. ${joined}. ${tail}`;
  else if (anyOpen && !anyBusy) text = `ערוץ נפתח בלי זרם — זה לא אומר שהערוץ תפוס. ${joined}. ${tail}`;
  else if (anyBusy) text = `יש ערוץ שפתיחתו עצמה נכשלה או נתקעה. ${joined}. ${tail}`;
  const kind: ProbeStatusLine["kind"] = anyBusy ? "warn" : anyFrame || anyOpen ? "ok" : "warn";
  return { text, kind };
}

export interface LiveMmid {
  mmid: number;
  open: string;
  vcid: string;
  exportState: string;
  exportid: string;
  payloads: number;
  headerChanged: boolean;
  startHit: string;
  recvBlocked: boolean;
}

const LIVE_RE =
  /LIVE_RESULT mmid=(\d+) open=(\S+) vcid=(\S+) export=(\S+) exportid=(\S+) payloads=(\d+) header_changed=(\d+) start_hit=(\S+) recv_blocked=(\d+)/g;

export function parseLiveResults(log: string): LiveMmid[] {
  const out: LiveMmid[] = [];
  for (const m of log.matchAll(LIVE_RE)) {
    out.push({
      mmid: Number(m[1]),
      open: m[2],
      vcid: m[3],
      exportState: m[4],
      exportid: m[5],
      payloads: Number(m[6]),
      headerChanged: m[7] === "1",
      startHit: m[8],
      recvBlocked: m[9] === "1",
    });
  }
  return out;
}

export function cameraWasUp(log: string): boolean {
  return /(?:^|\n)camera_pid=\d+/.test(log) || /(?:^|\n)camera_pid_after=\d+/.test(log);
}

export interface LiveStatusLine {
  text: string;
  kind: "ok" | "warn";
}

export interface LiveCtrl {
  mmid: number;
  bytes: number;
  size: string;
  type: string;
  field2: string;
  field3: string;
  field4: string;
  field5: string;
}

export interface LiveImport {
  mmid: number;
  id: string;
  name: string;
  result: string;
  errno: number;
  size: string;
  frames: number;
  headerNonzero: number;
  geometry: string;
}

const LIVE_CTRL_RE =
  /LIVE_CTRL mmid=(\d+) bytes=(\d+) size=(\S+) type=(\S+) field2=(\S+) field3=(\S+) field4=(\S+) field5=(\S+)/g;

const LIVE_IMPORT_RE =
  /LIVE_IMPORT mmid=(\d+) id=(\S+) name=(\S+) result=(\S+) errno=(\d+) size=(\S+) index=\S+ kva=\S+ frames=(\d+) header_nonzero=(\d+) geometry=(\S+)/g;

export function parseLiveCtrls(log: string): LiveCtrl[] {
  const out: LiveCtrl[] = [];
  for (const m of log.matchAll(LIVE_CTRL_RE)) {
    out.push({
      mmid: Number(m[1]),
      bytes: Number(m[2]),
      size: m[3],
      type: m[4],
      field2: m[5],
      field3: m[6],
      field4: m[7],
      field5: m[8],
    });
  }
  return out;
}

export function parseLiveImports(log: string): LiveImport[] {
  const out: LiveImport[] = [];
  for (const m of log.matchAll(LIVE_IMPORT_RE)) {
    out.push({
      mmid: Number(m[1]),
      id: m[2],
      name: m[3],
      result: m[4],
      errno: Number(m[5]),
      size: m[6],
      frames: Number(m[7]),
      headerNonzero: Number(m[8]),
      geometry: m[9],
    });
  }
  return out;
}

function importResultHebrew(result: string): string {
  switch (result) {
    case "ok":
      return "ייבוא הצליח";
    case "ok-empty":
      return "ה־ioctl הצליח והגודל שחזר הוא 0";
    case "ok-unmap":
      return "ה־ioctl הצליח ומיפוי הזיכרון נכשל";
    default:
      return "ייבוא נכשל";
  }
}

function geometryHebrew(geometry: string): string {
  if (geometry === "1280x960-stride2560") return "נראית גאומטריה 1280×960";
  if (geometry.startsWith("header-")) return `נמצאו מילים של רזולוציה בכותרת (${geometry.slice(7)})`;
  if (geometry === "nonzero") return "יש נתונים בזיכרון, בלי גאומטריה מזוהה";
  return "הזיכרון שנקרא נשאר אפסים";
}

function liveReopened(log: string): boolean {
  return /LIVE_RESULT[^\n]*\breopened=1\b/.test(log);
}

export interface LiveExport {
  mmid: number;
  filled: boolean;
  variant: string;
  size: string;
  exportid: string;
  replyBytes: number;
  reply: string;
}

const LIVE_EXPORT_RE =
  /LIVE_EXPORT mmid=(\d+) filled=(\d+) variant=(\S+) size=(\S+) exportid=(\S+) reply_bytes=(\d+) reply=(\S+)/g;

export function parseLiveExports(log: string): LiveExport[] {
  const out: LiveExport[] = [];
  for (const m of log.matchAll(LIVE_EXPORT_RE)) {
    out.push({
      mmid: Number(m[1]),
      filled: m[2] === "1",
      variant: m[3],
      size: m[4],
      exportid: m[5],
      replyBytes: Number(m[6]),
      reply: m[7],
    });
  }
  return out;
}

function spacedHex(compact: string): string {
  if (!compact || compact === "none") return "";
  return compact.replace(/(..)/g, "$1 ").trim();
}

function exportHebrew(item: LiveExport): string {
  const reply = item.replyBytes > 0 ? spacedHex(item.reply) : "";
  if (item.filled) {
    const tail = reply ? ` · תשובה=${reply}` : "";
    return `EXPORT MMID ${item.mmid}: התמלא · ${item.variant} · size=${item.size} · exportid=${item.exportid}${tail}`;
  }
  if (item.replyBytes > 0 && item.variant !== "none") {
    return `EXPORT MMID ${item.mmid}: נשאר ריק · תשובה על ${item.variant} · ${reply}`;
  }
  return `EXPORT MMID ${item.mmid}: נשאר ריק`;
}

function liveFollowupText(log: string): string {
  const names = [...log.matchAll(/LIVE_RESULT[^\n]*\bfollowups=(\S+)/g)]
    .map((m) => m[1])
    .filter((name) => name && name !== "none");
  if (names.length === 0) return "";
  return `הודעות המשך שנשלחו: ${names.map((name) => name.replace(/,/g, ", ")).join(" · ")}.`;
}

export function liveStatusLine(log: string): LiveStatusLine {
  const cameraUp = cameraWasUp(log);
  const rows = parseLiveResults(log);
  const ctrls = parseLiveCtrls(log);
  const imports = parseLiveImports(log);
  const exports = parseLiveExports(log);
  const cam = cameraUp
    ? "מצלמת JConfig רצה בזמן הלכידה."
    : "תהליך המצלמה של JConfig לא רץ — כדאי לחזור על הלכידה כשהמצלמות על המסך.";
  if (rows.length === 0) {
    return {
      text: `${cam} הלכידה נעצרה לפני שורה מסכמת. אפשר להוריד את מה שנאסף ולשלוח.`,
      kind: "warn",
    };
  }
  const bits = rows.map((r) => {
    const got = r.payloads > 0 ? `${r.payloads} הודעות` : "בלי הודעות";
    const hdr = r.headerChanged ? "החלון השתנה" : "החלון לא השתנה";
    const start =
      r.startHit !== "none" && r.startHit !== "skipped" ? `התחלה=${r.startHit}` : "";
    const blocked = r.recvBlocked ? "RECV נחסם עד האזעקה" : "";
    const ctrl = ctrls.find((c) => c.mmid === r.mmid);
    const ctrlBit = ctrl ? `בקרה type=${ctrl.type} field2=${ctrl.field2}` : "";
    const impBit = imports
      .filter((item) => item.mmid === r.mmid)
      .map((item) => `ייבוא ${item.result} ${item.geometry}`)
      .join(" ");
    return [`${r.mmid}: ${got}`, hdr, start, blocked, ctrlBit, impBit].filter(Boolean).join(", ");
  });
  const anyData = rows.some(
    (r) => r.payloads > 0 || r.headerChanged || (r.startHit !== "none" && r.startHit !== "skipped"),
  );
  const importFrames = imports.some((item) => item.result === "ok" && (item.frames > 0 || item.geometry.startsWith("header-") || item.geometry === "1280x960-stride2560" || item.geometry === "nonzero"));
  const importMappedEmpty = imports.some((item) => item.result === "ok" && item.frames === 0 && item.geometry === "none");
  const exportBits = exports.map((item) => exportHebrew(item));
  let lead = anyData ? "יש ממצא בדוח." : "אין פריים על הערוץ השני.";
  if (exports.some((item) => item.filled)) lead = "EXPORT: התמלא.";
  else if (importFrames) lead = "ייבוא החזיר נתונים מהזיכרון.";
  else if (importMappedEmpty) lead = "ייבוא הצליח והזיכרון שנקרא היה אפסים.";
  else if (ctrls.length > 0) lead = "התקבלה הודעת בקרה.";
  const joined = [...bits, ...exportBits].filter(Boolean).join(" · ");
  return {
    text: `${lead} ${cam} ${joined}. הורידו את הדוח ושלחו אותו.`,
    kind: cameraUp ? "ok" : "warn",
  };
}

export function liveHebrewSummary(log: string): string {
  const cameraUp = cameraWasUp(log);
  const rows = parseLiveResults(log);
  const ctrls = parseLiveCtrls(log);
  const imports = parseLiveImports(log);
  const exports = parseLiveExports(log);
  const lines = [
    "===== סיכום לכידה =====",
    cameraUp
      ? "מצלמת JConfig: התהליך :camera רץ (הלכידה ראתה שידור פעיל, או לפחות את התהליך)."
      : "מצלמת JConfig: התהליך :camera לא רץ. בלי מצלמות על המסך אי אפשר לדעת אם הערוץ השני מקבל פריימים.",
  ];
  if (rows.length === 0) {
    lines.push("לא התקבלה שורת LIVE_RESULT. ראו את הלוג למטה — ייתכן ש־ioctl נתקע והתהליך נקטע.");
  }
  for (const r of rows) {
    const parts = [
      `MMID ${r.mmid}: פתיחה=${r.open}`,
      `vcid=${r.vcid}`,
      `ייצוא=${r.exportState}`,
      `exportid=${r.exportid}`,
      `הודעות RECV=${r.payloads}`,
      r.headerChanged ? "חלון הזיכרון השתנה" : "חלון הזיכרון לא השתנה",
      `הודעת התחלה=${r.startHit}`,
      r.recvBlocked ? "RECV לא חזר מעצמו (האזעקה קטעה אותו)" : "RECV חזר מעצמו",
    ];
    lines.push(parts.join(" · "));
  }
  for (const ctrl of ctrls) {
    lines.push(
      `הודעת בקרה MMID ${ctrl.mmid}: ${ctrl.bytes} בתים, size=${ctrl.size}, type=${ctrl.type}, field2=${ctrl.field2} (השערה: מזהה ייצוא לייבוא), field3=${ctrl.field3} (השערה: pid), field4=${ctrl.field4}, field5=${ctrl.field5}.`,
    );
  }
  for (const item of imports) {
    lines.push(
      `ייבוא MMID ${item.mmid} ${item.name} id=${item.id}: ${importResultHebrew(item.result)}, גודל=${item.size}, פריימים=${item.frames}, ${geometryHebrew(item.geometry)}.`,
    );
  }
  for (const item of exports) lines.push(exportHebrew(item));
  if (liveReopened(log)) {
    lines.push("אחד הערוצים נסגר אחרי התשובה ונפתח מחדש להודעות ההמשך.");
  }
  const followups = liveFollowupText(log);
  if (followups) lines.push(followups);
  lines.push(
    "הלוג המלא, dumpsys, ו־logcat נמצאים מתחת. זה דיווח קריאה בלבד: JConfig לא נעצר.",
  );
  return lines.join("\n");
}
