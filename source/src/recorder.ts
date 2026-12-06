import { errorMessage, looksLikeDisconnect } from "./errors";
import { shArgs, shellSafe, withTimeout, type CarSession } from "./adb-client";
import { crc32, makeZip, type ZipEntry } from "./zip";

/**
 * Behaviour recorder: OBSERVES what the system does while the user drives another app
 * (window/display state, logcat, UI tree and screenshots at each mark). Reads only; changes nothing on the car.
 */
const JC = "com.frodrigues.jconfig";
const MAX_SECONDS = 600;
const MAX_BYTES = 50 * 1024 * 1024;

export interface RecorderStats {
  state: "idle" | "starting" | "recording" | "stopping" | "done";
  elapsedS: number;
  logLines: number;
  bytes: number;
  marks: number;
  shots: number;
  note: string;
}

export interface RecorderResult {
  zip: Blob;
  text: Blob;
  summary: string;
}

const SNAPSHOT: Array<[string, string, number]> = [
  ["display.txt", "dumpsys display", 60000],
  ["window-displays.txt", "dumpsys window displays", 60000],
  ["window-windows.txt", "dumpsys window windows", 60000],
  ["activity-activities.txt", "dumpsys activity activities", 90000],
  ["stack-list.txt", "am stack list 2>&1 || cmd activity stack list 2>&1", 30000],
  ["activity-top.txt", "dumpsys activity top", 60000],
  ["accessibility.txt", "dumpsys accessibility", 30000],
  ["input.txt", "dumpsys input", 60000],
  ["settings-secure.txt", "settings list secure", 30000],
  ["settings-global.txt", "settings list global", 30000],
  ["settings-system.txt", "settings list system", 30000],
  [`package-${JC}.txt`, `dumpsys package ${JC}`, 60000],
  [`services-${JC}.txt`, `dumpsys activity services ${JC}`, 60000],
  [`appops-${JC}.txt`, `cmd appops get ${JC} 2>&1`, 30000],
  ["overlay-list.txt", "cmd overlay list 2>&1", 20000],
  ["surfaceflinger-display-id.txt", "dumpsys SurfaceFlinger --display-id 2>&1", 20000],
  ["wm-size-density.txt", "wm size 2>&1; wm density 2>&1", 15000],
  ["ps.txt", "ps -A", 20000],
  ["getprop.txt", "getprop", 20000],
];

const POLL_SCRIPT = `dumpsys window displays | grep -E 'Display:|mCurrentFocus|mFocusedApp|Task'
echo "--- focus ---"
dumpsys window | grep -E 'mCurrentFocus|mFocusedApp|mFocusedDisplayId'
echo "--- activities ---"
dumpsys activity activities | grep -E 'displayId|Task|ResumedActivity|windowingMode'`;

function safeName(s: string): string {
  return s.replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "mark";
}

function isPng(b: Uint8Array): boolean {
  return b.length > 1000 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
}

export class JConfigRecorder {
  #session: CarSession;
  #onStats: (s: RecorderStats) => void;
  #capture: boolean;
  #files = new Map<string, Uint8Array>();
  #enc = new TextEncoder();
  #dec = new TextDecoder();
  #logChunks: string[] = [];
  #timeline: string[] = [];
  #marks: { n: number; at: string; label: string }[] = [];
  #displayIds: string[] = [];
  #stats: RecorderStats = { state: "idle", elapsedS: 0, logLines: 0, bytes: 0, marks: 0, shots: 0, note: "" };
  #t0 = 0;
  #timer: ReturnType<typeof setInterval> | undefined;
  #pollTimer: ReturnType<typeof setInterval> | undefined;
  #polling = false;
  #lastPoll = "";
  #proc: { kill(): unknown } | undefined;
  #captureQueue: Promise<void> = Promise.resolve();
  #stopRequested = false;
  #result: Promise<RecorderResult> | undefined;
  #startInfo = "";
  #autoStop: (() => void) | undefined;

  constructor(session: CarSession, onStats: (s: RecorderStats) => void, capture: boolean, onAutoStop?: () => void) {
    this.#session = session;
    this.#onStats = onStats;
    this.#capture = capture;
    this.#autoStop = onAutoStop;
  }

  get state() { return this.#stats.state; }

  #emit(patch: Partial<RecorderStats> = {}) {
    Object.assign(this.#stats, patch);
    this.#onStats({ ...this.#stats });
  }

  #bytes(): number {
    let n = 0;
    for (const v of this.#files.values()) n += v.length;
    for (const c of this.#logChunks) n += c.length;
    for (const c of this.#timeline) n += c.length;
    return n;
  }

  #putText(name: string, text: string) { this.#files.set(name, this.#enc.encode(text)); }

  #stamp() { return new Date().toISOString(); }

  async #snapshot(dir: string, quick = false) {
    for (const [file, script, ms] of SNAPSHOT) {
      if (this.#stats.state === "idle") return;
      this.#emit({ note: `${dir === "snapshot-start" ? "תמונת מצב התחלתית" : "תמונת מצב סופית"}: ${file}` });
      const out = await shellSafe(this.#session, script, quick ? Math.min(ms, 25000) : ms);
      this.#putText(`${dir}/${file}`, `# ${script}\n# ${this.#stamp()}\n${out}`);
      if (this.#bytes() > MAX_BYTES) { this.#emit({ note: "הגענו לתקרת הגודל; מדלגים על שאר הדאמפים" }); return; }
    }
  }

  async start(): Promise<void> {
    this.#emit({ state: "starting", note: "מתחילים…" });
    this.#t0 = Date.now();
    const car = (await shellSafe(this.#session, `date '+%m-%d %H:%M:%S.000'`, 10000)).trim();
    const sf = await shellSafe(this.#session, "dumpsys SurfaceFlinger --display-id 2>&1", 15000);
    this.#displayIds = [...sf.matchAll(/Display (\d+)/g)].map((m) => m[1]);
    this.#startInfo = [
      `start (page): ${this.#stamp()}`,
      `start (car clock): ${car}`,
      `display ids (SurfaceFlinger): ${this.#displayIds.join(", ") || "none found"}`,
      `device: ${this.#session.info.model || ""} / ${this.#session.info.product || ""} / ${this.#session.info.buildId || ""}`,
    ].join("\n");
    // Start logcat first so nothing between the snapshots is lost.
    await this.#startLogcat(/^\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/.test(car) ? car : "");
    this.#timer = setInterval(() => this.#tick(), 1000);
    this.#t0 = Date.now();
    await this.#snapshot("snapshot-start");
    this.#emit({ state: "recording", note: "מקליטים. עכשיו עברו ל-JConfig ובצעו פעולה, ואז לחצו «סמן פעולה»" });
    this.#pollTimer = setInterval(() => void this.#poll(), 5000);
    void this.#poll();
  }

  async #startLogcat(carTime: string) {
    const arg = carTime ? `-T "${carTime}"` : "-T 1";
    const proc = await this.#session.adb.subprocess.noneProtocol.spawn(
      shArgs(`exec logcat -v threadtime -b main,system,events,crash ${arg} 2>&1`),
    );
    this.#proc = proc;
    const reader = proc.output.getReader();
    let first = true;
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          const text = this.#dec.decode(value, { stream: true });
          if (first) {
            first = false;
            if (/invalid|usage:/i.test(text.slice(0, 300)) && carTime) {
              this.#logChunks.push(`[logcat -T rejected, retrying with -T 1] ${text.slice(0, 200)}\n`);
              void proc.kill();
              await this.#startLogcat("");
              return;
            }
          }
          this.#logChunks.push(text);
          let n = 0;
          for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
          this.#stats.logLines += n;
        }
      } catch (error) {
        this.#logChunks.push(`\n[logcat stream ended: ${errorMessage(error)}]\n`);
      }
    })();
  }

  #tick() {
    const elapsed = Math.round((Date.now() - this.#t0) / 1000);
    this.#emit({ elapsedS: elapsed, bytes: this.#bytes() });
    if (this.#stats.state === "recording" && (elapsed >= MAX_SECONDS || this.#bytes() > MAX_BYTES) && !this.#stopRequested) {
      this.#emit({ note: "הגענו לתקרה (10 דקות / 50MB). עוצרים ומכינים קובץ…" });
      this.#autoStop?.();
    }
  }

  async #poll() {
    if (this.#polling || this.#stats.state !== "recording") return;
    this.#polling = true;
    try {
      const out = await shellSafe(this.#session, POLL_SCRIPT, 15000);
      const t = this.#stamp();
      if (out === this.#lastPoll) this.#timeline.push(`### ${t} (unchanged)\n`);
      else { this.#timeline.push(`### ${t}\n${out.trimEnd()}\n`); this.#lastPoll = out; }
    } catch (error) {
      if (looksLikeDisconnect(error)) this.#timeline.push(`### ${this.#stamp()} ADB disconnected\n`);
    } finally {
      this.#polling = false;
    }
  }

  async mark(label: string): Promise<void> {
    if (this.#stats.state !== "recording") return;
    const text = label.trim() || "סימון";
    const n = this.#marks.length + 1;
    const at = this.#stamp();
    this.#marks.push({ n, at, label: text });
    this.#timeline.push(`\n##### MARK ${n} ${at} :: ${text}\n`);
    const clean = text.replace(/[\\"$`']/g, " ");
    void shellSafe(this.#session, `log -t JDRIVE_MARK "MARK ${n}: ${clean}"`, 8000);
    this.#emit({ marks: this.#marks.length });
    this.#polling = false;
    await this.#poll();
    if (this.#capture) {
      this.#captureQueue = this.#captureQueue.then(() => this.#captureMark(n, text)).catch(() => undefined);
    }
  }

  async #captureMark(n: number, label: string) {
    const dir = `marks/${String(n).padStart(2, "0")}-${safeName(label)}`;
    this.#emit({ note: `מצלמים את המסך (סימון ${n})…` });
    // UI tree of the current screen
    const ui = await shellSafe(
      this.#session,
      `uiautomator dump /data/local/tmp/jd-ui.xml >/dev/null 2>&1; cat /data/local/tmp/jd-ui.xml 2>&1; rm -f /data/local/tmp/jd-ui.xml`,
      25000,
    );
    this.#putText(ui.includes("<hierarchy") ? `${dir}/ui.xml` : `${dir}/ui-error.txt`, ui);
    // Screenshots: default display and every SurfaceFlinger display id (deduplicated by content).
    const seen = new Set<number>();
    const targets: Array<[string, string]> = [["default", "screencap -p"], ...this.#displayIds.map((id): [string, string] => [`display-${id}`, `screencap -d ${id} -p`])];
    for (const [name, cmd] of targets) {
      if (this.#bytes() > MAX_BYTES) break;
      try {
        const bytes = await withTimeout(this.#session.adb.subprocess.noneProtocol.spawnWait(shArgs(cmd)), 20000, cmd);
        if (!isPng(bytes)) {
          this.#putText(`${dir}/screen-${name}-error.txt`, `${cmd}\nnot a PNG (${bytes.length} bytes): ${this.#dec.decode(bytes.slice(0, 300))}`);
          continue;
        }
        const crc = crc32(bytes);
        if (seen.has(crc)) continue;
        seen.add(crc);
        this.#files.set(`${dir}/screen-${name}.png`, bytes);
        this.#emit({ shots: [...this.#files.keys()].filter((k) => k.endsWith(".png")).length });
      } catch (error) {
        this.#putText(`${dir}/screen-${name}-error.txt`, `${cmd}\n${errorMessage(error)}`);
      }
    }
    this.#emit({ note: "מקליטים…" });
  }

  /** Emergency cleanup if start() failed: stop timers and the logcat stream. */
  async abort(): Promise<void> {
    if (this.#pollTimer) clearInterval(this.#pollTimer);
    if (this.#timer) clearInterval(this.#timer);
    try { await this.#proc?.kill(); } catch { /* ignore */ }
    this.#emit({ state: "idle", note: "" });
  }

  stop(): Promise<RecorderResult> {
    if (this.#result) return this.#result;
    this.#stopRequested = true;
    this.#result = (async () => {
      this.#emit({ state: "stopping", note: "עוצרים…" });
      if (this.#pollTimer) clearInterval(this.#pollTimer);
      void shellSafe(this.#session, `log -t JDRIVE_MARK "STOP"`, 5000);
      try { await this.#captureQueue; } catch { /* ignore */ }
      try { await this.#proc?.kill(); } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 300));
      try { await this.#snapshot("snapshot-end", true); } catch (error) { this.#putText("snapshot-end/error.txt", errorMessage(error)); }
      if (this.#timer) clearInterval(this.#timer);
      const out = this.#assemble();
      this.#emit({ state: "done", note: "מוכן להורדה", bytes: this.#bytes(), elapsedS: Math.round((Date.now() - this.#t0) / 1000) });
      return out;
    })();
    return this.#result;
  }

  #assemble(): RecorderResult {
    const elapsed = Math.round((Date.now() - this.#t0) / 1000);
    const readme = [
      "JDrive behaviour recorder (observation only) — what the system did while JConfig was used",
      this.#startInfo,
      `end (page): ${this.#stamp()}`,
      `duration: ${elapsed}s, logcat lines: ${this.#stats.logLines}`,
      "",
      "MARKS:",
      ...this.#marks.map((m) => `  ${m.n}. ${m.at}  ${m.label}`),
      "",
      "FILES: snapshot-start/*, snapshot-end/*, timeline.txt (focus/display/windowingMode polls + marks), logcat.txt, marks/NN-*/{ui.xml,screen-*.png}",
      "",
    ].join("\n");
    const timeline = this.#timeline.join("");
    const logcat = this.#logChunks.join("");
    this.#putText("00-README.txt", readme);
    this.#putText("timeline.txt", timeline);
    this.#putText("logcat.txt", logcat);
    const entries: ZipEntry[] = [...this.#files.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, data]) => ({ name, data }));
    const zip = makeZip(entries);
    const combined: string[] = [readme, "\n===== TIMELINE =====\n", timeline];
    for (const [name, data] of [...this.#files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (name.endsWith(".png") || name === "logcat.txt" || name === "timeline.txt" || name === "00-README.txt") continue;
      combined.push(`\n===== ${name} =====\n`, this.#dec.decode(data));
    }
    combined.push("\n===== LOGCAT =====\n", logcat);
    const text = new Blob(combined, { type: "text/plain;charset=utf-8" });
    return {
      zip,
      text,
      summary: `${entries.length} קבצים, ${this.#marks.length} סימונים, ${this.#stats.shots} צילומי מסך, ${this.#stats.logLines} שורות logcat`,
    };
  }
}
