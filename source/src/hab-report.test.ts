import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyMmidSection, liveHebrewSummary, liveStatusLine, summarizeProbe } from "./hab-report.ts";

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

test("v16 control reply and import show up in the Hebrew summary", () => {
  const log = [
    "camera_pid=5950",
    "LIVE_CTRL mmid=201 bytes=32 size=0x18 type=0x3 field2=0x173cea24 field3=0x173e field4=0x407 field5=0x407",
    "LIVE_IMPORT mmid=201 id=0x173cea24 name=field2 result=ok errno=0 size=0x407000 index=1 kva=0x0 frames=2 header_nonzero=16 geometry=1280x960-stride2560",
    "LIVE_RESULT mmid=201 open=ok vcid=0xc900011 export=ok exportid=25 payloads=1 header_changed=0 start_hit=u32-cmd-1 recv_blocked=1 followups=export-id-le,cmd1-exportid-size,cmd1-geometry reopened=1",
  ].join("\n");
  const status = liveStatusLine(log);
  assert.equal(status.kind, "ok");
  assert.match(status.text, /ייבוא החזיר נתונים/);
  assert.match(status.text, /field2=0x173cea24/);
  const summary = liveHebrewSummary(log);
  assert.match(summary, /הודעת בקרה MMID 201/);
  assert.match(summary, /field2=0x173cea24/);
  assert.match(summary, /field3=0x173e/);
  assert.match(summary, /ייבוא הצליח/);
  assert.match(summary, /1280×960/);
  assert.match(summary, /נפתח מחדש/);
  assert.match(summary, /export-id-le, cmd1-exportid-size, cmd1-geometry/);
  assert.match(summary, /JConfig לא נעצר/);
});

test("a failed import is still a control-reply finding", () => {
  const log = [
    "camera_pid=5950",
    "LIVE_CTRL mmid=201 bytes=32 size=0x18 type=0x3 field2=0x173cea24 field3=0x173e field4=0x407 field5=0x407",
    "LIVE_IMPORT mmid=201 id=0x173cea24 name=field2 result=fail errno=22 size=0x0 index=0 kva=0x0 frames=0 header_nonzero=0 geometry=none",
    "LIVE_RESULT mmid=201 open=ok vcid=0xc900011 export=ok exportid=25 payloads=1 header_changed=0 start_hit=u32-cmd-1 recv_blocked=1 followups=none reopened=0",
  ].join("\n");
  assert.match(liveStatusLine(log).text, /התקבלה הודעת בקרה/);
  assert.match(liveHebrewSummary(log), /ייבוא נכשל/);
});

test("EXPORT handshake summary names the advertise that filled the buffer", () => {
  const log = [
    "camera_pid=5950",
    "LIVE_RESULT mmid=201 open=ok vcid=0xc900011 export=ok exportid=25 payloads=1 header_changed=0 start_hit=u32-cmd-1 recv_blocked=1 followups=export-id-le reopened=0",
    "LIVE_EXPORT mmid=201 filled=1 variant=type3-32 size=0x407000 exportid=41 reply_bytes=4 reply=01000000",
    "LIVE_EXPORT mmid=202 filled=0 variant=none size=0x0 exportid=0 reply_bytes=0 reply=none",
  ].join("\n");
  const summary = liveHebrewSummary(log);
  assert.match(summary, /EXPORT MMID 201: התמלא · type3-32 · size=0x407000 · exportid=41 · תשובה=01 00 00 00/);
  assert.match(summary, /EXPORT MMID 202: נשאר ריק/);
  assert.match(liveStatusLine(log).text, /EXPORT: התמלא/);
});
