import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyMmidSection, liveStatusLine, summarizeProbe } from "./hab-report.ts";

const stuckAfterOpen = `
--- MMID 201 (index 0) ---
VC_OPEN...
VC_OPEN ok vcid=210763793 (0xc900011)
RECV...
MMID 201: TIMEOUT after 8000 ms - killing child 123 (channel is probably held by another client, e.g. JConfig :camera)
child killed
`;

const absent = `
--- MMID 203 (index 2) ---
VC_OPEN...
VC_OPEN failed errno=19 (No such device)
RESULT mmid=203 class=ABSENT errno=19
MMID 203: finished exit=3 in 12 ms
`;

const openStuck = `
--- MMID 202 (index 1) ---
VC_OPEN...
MMID 202: STAGE_TIMEOUT after 8001 ms - killing child 9. This is a wall-clock kill, not a busy/free verdict: if VC_OPEN succeeded above, the wait was after the channel opened; if it never succeeded, the open itself did not return.
`;

test("open success plus wall-clock kill is not BUSY", () => {
  const v = classifyMmidSection(stuckAfterOpen.split("--- MMID 201")[1]);
  assert.equal(v.cls, "OPEN_OK_NO_FRAMES");
  assert.match(v.detail, /ערוץ נפתח, אין זרם/);
  assert.match(v.detail, /0xc900011/);
});

test("ENODEV is ABSENT", () => {
  const v = classifyMmidSection(absent.split("--- MMID 203")[1]);
  assert.equal(v.cls, "ABSENT");
  assert.match(v.detail, /ENODEV/);
  assert.match(v.detail, /errno=19/);
});

test("VC_OPEN that never returns is TRUE_BUSY", () => {
  const v = classifyMmidSection(openStuck.split("--- MMID 202")[1]);
  assert.equal(v.cls, "TRUE_BUSY");
});

test("EBUSY and ETIMEDOUT on VC_OPEN are TRUE_BUSY, other errnos are not", () => {
  assert.equal(classifyMmidSection("VC_OPEN failed errno=16 (Device or resource busy)\n").cls, "TRUE_BUSY");
  assert.equal(classifyMmidSection("VC_OPEN failed errno=110 (Connection timed out)\n").cls, "TRUE_BUSY");
  assert.equal(classifyMmidSection("VC_OPEN failed errno=1 (Operation not permitted)\n").cls, "VC_OPEN_FAILED");
});

test("RECV payload is FRAME and a timed-out RECV after a successful open is not", () => {
  assert.equal(
    classifyMmidSection("VC_OPEN ok vcid=1 (0x1)\nRECV ok sizebytes=128\n").cls,
    "FRAME",
  );
  assert.equal(
    classifyMmidSection("VC_OPEN ok vcid=1 (0x1)\nRECV failed errno=110 (Connection timed out) sizebytes=0\n").cls,
    "OPEN_OK_NO_FRAMES",
  );
  assert.equal(
    classifyMmidSection("VC_OPEN ok vcid=1 (0x1)\nRECV ok sizebytes=0\n").cls,
    "OPEN_OK_NO_FRAMES",
  );
});

test("summary covers 201..204 and does not collapse the open-but-silent case", () => {
  const log = `${stuckAfterOpen}\n${absent}\n`;
  const lines = summarizeProbe(log);
  assert.equal(lines.length, 4);
  assert.match(lines[0], /MMID 201: OPEN_OK_NO_FRAMES/);
  assert.match(lines[1], /MMID 202: NOT_REACHED/);
  assert.match(lines[2], /MMID 203: ABSENT/);
  assert.doesNotMatch(lines.join("\n"), /BUSY/);
});

test("live status reports payloads and a missing camera process", () => {
  const quiet = liveStatusLine(
    "camera_pid=none\nLIVE_RESULT mmid=201 open=ok vcid=0xc900011 export=ok exportid=3 payloads=0 header_changed=0 start_hit=none recv_blocked=1\n",
  );
  assert.equal(quiet.kind, "warn");
  assert.match(quiet.text, /לא רץ/);
  assert.match(quiet.text, /בלי הודעות/);

  const hit = liveStatusLine(
    "camera_pid=4321\nLIVE_RESULT mmid=201 open=ok vcid=0xc900011 export=ok exportid=3 payloads=2 header_changed=1 start_hit=skipped recv_blocked=0\n",
  );
  assert.equal(hit.kind, "ok");
  assert.match(hit.text, /יש ממצא/);
  assert.match(hit.text, /2 הודעות/);
});
