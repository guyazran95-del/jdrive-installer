/*
 * JDrive HAB live capture (original).
 *
 * Run while another client is already streaming on MMID 201/202.
 * Does not stop that client. Opens a second vchan, exports an anonymous
 * window, and logs every RECV plus the first 64 bytes of the header page.
 *
 *   zig cc -target aarch64-linux-musl -static -fPIE -O2 -s -o hab-live hab-live.c
 *
 * Plain run: passive listen only.
 * --try-start: after a quiet listen, send up to four hypothesis messages,
 * once each, and log the RECV that follows. No retry loop.
 *
 * Writes the same text to stdout and /data/local/tmp/jdrive-hab-live.txt.
 */
#define _GNU_SOURCE
#include "hab_abi.h"

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/ioctl.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define HAB_PATH "/dev/hab"
#define OUT_PATH "/data/local/tmp/jdrive-hab-live.txt"
#define MMAP_SIZE 0x12c1000u
#define HDR_PAGE 0x1000u
#define FRAME_BYTES 0x258000u
#define FRAME_SLOTS 8
#define OPEN_TIMEOUT_MS 4000u
#define RECV_TIMEOUT_MS 1500u
#define RECV_CAP 8192u
#define SHOW_CAP 192u
#define MMID_LIMIT_MS 50000
#define GLOBAL_LIMIT_S 130

_Static_assert(sizeof(struct hab_export) == 24, "EXPORT struct must be 24 bytes (ioctl 0xc0180a06)");
_Static_assert(sizeof(struct hab_import) == 32, "IMPORT struct must be 32 bytes (ioctl 0xc0200a07)");
_Static_assert(sizeof(struct hab_recv) == 24, "RECV struct must be 24 bytes");
_Static_assert(sizeof(struct hab_open) == 16, "OPEN struct must be 16 bytes");
_Static_assert(sizeof(struct hab_send) == 24, "SEND struct padding");
_Static_assert(MMAP_SIZE == HDR_PAGE + FRAME_SLOTS * FRAME_BYTES, "window is 1 header page + 8 frames");

static int g_outfd = -1;
static volatile pid_t g_child = 0;
static volatile sig_atomic_t g_alarmed = 0;
static int g_try_start = 0;

static long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000L + ts.tv_nsec / 1000000L;
}

static void emit(const char* s) {
    size_t n = strlen(s);
    (void)!write(1, s, n);
    if (g_outfd >= 0) (void)!write(g_outfd, s, n);
}

static void emitf(const char* fmt, ...) {
    char buf[768];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    emit(buf);
}

static void hexdump(const uint8_t* p, unsigned n) {
    char line[160];
    unsigned i, col;
    for (i = 0; i < n; i += 16) {
        unsigned pos = 0;
        pos += (unsigned)snprintf(line + pos, sizeof(line) - pos, "  %04x:", i);
        for (col = 0; col < 16; col++) {
            if (i + col < n)
                pos += (unsigned)snprintf(line + pos, sizeof(line) - pos, " %02x", p[i + col]);
            else
                pos += (unsigned)snprintf(line + pos, sizeof(line) - pos, "   ");
        }
        pos += (unsigned)snprintf(line + pos, sizeof(line) - pos, "  ");
        for (col = 0; col < 16 && i + col < n; col++) {
            unsigned char c = p[i + col];
            line[pos++] = (c >= 32 && c < 127) ? (char)c : '.';
        }
        line[pos++] = '\n';
        line[pos] = 0;
        emit(line);
    }
}

static unsigned nonzero(const uint8_t* p, unsigned n) {
    unsigned c = 0, i;
    for (i = 0; i < n; i++) if (p[i]) c++;
    return c;
}

static void on_step_alarm(int sig) {
    (void)sig;
    g_alarmed = 1;
}

static void arm_step_signals(void) {
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_step_alarm;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0; /* no SA_RESTART: the alarm must interrupt ioctl */
    sigaction(SIGALRM, &sa, NULL);
    alarm(0);
}

/* Returns ioctl's result. On alarm, returns -1 with errno EINTR. */
static int ioctl_timed(int fd, unsigned long cmd, void* arg, unsigned sec) {
    int rc, e;
    g_alarmed = 0;
    alarm(sec);
    rc = ioctl(fd, cmd, arg);
    e = errno;
    alarm(0);
    if (rc < 0 && g_alarmed) {
        errno = EINTR;
        return -1;
    }
    if (rc < 0) errno = e;
    return rc;
}

static void put_u32(uint8_t* p, uint32_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16);
    p[3] = (uint8_t)(v >> 24);
}

struct outcome {
    const char* open_state;
    int open_errno;
    uint32_t vcid;
    const char* export_state;
    uint32_t exportid;
    int payloads;
    int header_changed;
    const char* start_hit;
    int recv_blocked;
};

static void dump_window(const uint8_t* map, int* changed) {
    unsigned hz, slots = 0, i;
    if (!map) {
        emit("window: no mapping\n");
        return;
    }
    hz = nonzero(map, HDR_PAGE);
    emitf("window header_nonzero=%u/%u\n", hz, HDR_PAGE);
    emit("header page first 64:\n");
    hexdump(map, 64);
    for (i = 0; i < FRAME_SLOTS; i++) {
        const uint8_t* fr = map + HDR_PAGE + (size_t)i * FRAME_BYTES;
        unsigned nz = nonzero(fr, 64);
        if (!nz) continue;
        slots++;
        emitf("frame[%u] nonzero=%u/64 (hypothesis offset 0x%zx) first 16:\n",
              i, nz, (size_t)HDR_PAGE + (size_t)i * FRAME_BYTES);
        hexdump(fr, 16);
    }
    if (hz || slots) *changed = 1;
    emitf("window frames_with_data=%u/8 header_changed=%d\n", slots, *changed);
}

static int do_recv(int fd, int32_t vcid, int nonblock, int index, const uint8_t* map, int* changed) {
    uint8_t buf[RECV_CAP];
    struct hab_recv rec;
    unsigned show, n;
    int rc;
    memset(buf, 0, sizeof(buf));
    memset(&rec, 0, sizeof(rec));
    rec.data = (uint64_t)(uintptr_t)buf;
    rec.vcid = vcid;
    rec.sizebytes = sizeof(buf);
    rec.timeout = RECV_TIMEOUT_MS;
    rec.flags = nonblock ? 1u : 0u;
    emitf("RECV[%d] flags=%u timeout_field=%u...\n", index, rec.flags, rec.timeout);
    rc = ioctl_timed(fd, IOCTL_HAB_RECV, &rec, nonblock ? 1u : 3u);
    if (rc < 0) {
        int e = errno;
        emitf("RECV[%d] failed errno=%d (%s) sizebytes=%u\n", index, e, strerror(e), rec.sizebytes);
        dump_window(map, changed);
        return e > 0 ? -e : -1;
    }
    n = rec.sizebytes;
    if (n > sizeof(buf)) n = sizeof(buf);
    show = n > SHOW_CAP ? SHOW_CAP : n;
    emitf("RECV[%d] ok sizebytes=%u showing %u\n", index, rec.sizebytes, show);
    if (show) hexdump(buf, show);
    dump_window(map, changed);
    return (int)n;
}

static int send_bytes(int fd, int32_t vcid, const char* name, const uint8_t* bytes, unsigned n) {
    struct hab_send snd;
    int rc;
    emitf("SEND %s (%u bytes):\n", name, n);
    hexdump(bytes, n);
    memset(&snd, 0, sizeof(snd));
    snd.data = (uint64_t)(uintptr_t)bytes;
    snd.vcid = vcid;
    snd.sizebytes = n;
    snd.flags = 0;
    rc = ioctl_timed(fd, IOCTL_HAB_SEND, &snd, 2);
    if (rc < 0) {
        int e = errno;
        emitf("SEND %s failed errno=%d (%s)\n", name, e, strerror(e));
        errno = e;
        return -1;
    }
    emitf("SEND %s returned 0\n", name);
    return 0;
}

static void result_line(uint32_t mmid, const struct outcome* o) {
    emitf("LIVE_RESULT mmid=%u open=%s vcid=0x%x export=%s exportid=%u payloads=%d header_changed=%d start_hit=%s recv_blocked=%d\n",
          mmid,
          o->open_state,
          o->vcid,
          o->export_state,
          o->exportid,
          o->payloads,
          o->header_changed,
          o->start_hit,
          o->recv_blocked);
}

static void run_mmid(uint32_t mmid) {
    struct outcome o;
    int fd, rc, i, empty_run = 0, nonblock = 0, fatal = 0;
    void* map = MAP_FAILED;
    memset(&o, 0, sizeof(o));
    o.open_state = "fail";
    o.export_state = "skip";
    o.start_hit = "skipped";

    emitf("--- MMID %u live ---\n", mmid);
    fd = open(HAB_PATH, O_RDWR | O_CLOEXEC);
    if (fd < 0) {
        o.open_errno = errno;
        emitf("open FAILED errno=%d (%s)\n", errno, strerror(errno));
        result_line(mmid, &o);
        _exit(2);
    }
    emit("open: ok\n");

    {
        struct hab_open req;
        memset(&req, 0, sizeof(req));
        req.mmid = mmid;
        req.timeout = OPEN_TIMEOUT_MS;
        emit("VC_OPEN...\n");
        rc = ioctl_timed(fd, IOCTL_HAB_VC_OPEN, &req, 6);
        if (rc < 0) {
            o.open_errno = errno;
            o.open_state = (errno == EINTR) ? "timeout" : "fail";
            emitf("VC_OPEN failed errno=%d (%s)\n", errno, strerror(errno));
            close(fd);
            result_line(mmid, &o);
            _exit(3);
        }
        o.open_state = "ok";
        o.vcid = (uint32_t)req.vcid;
        emitf("VC_OPEN ok vcid=%d (0x%x)\n", req.vcid, (unsigned)req.vcid);
    }

    map = mmap(NULL, MMAP_SIZE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (map == MAP_FAILED) {
        emitf("anon mmap(0x%x) FAILED errno=%d (%s)\n", MMAP_SIZE, errno, strerror(errno));
        map = NULL;
        o.export_state = "skip";
    } else {
        volatile uint8_t* b = (volatile uint8_t*)map;
        size_t off;
        emitf("anon mmap: ok size=0x%x\n", MMAP_SIZE);
        emit("faulting anonymous window before EXPORT...\n");
        for (off = 0; off < MMAP_SIZE; off += 4096) b[off] = 0;
        emit("window faulted\n");
        emit("header before EXPORT:\n");
        dump_window((const uint8_t*)map, &o.header_changed);
        o.header_changed = 0; /* the zero page is the baseline, not a frame */

        {
            struct hab_export ex;
            memset(&ex, 0, sizeof(ex));
            ex.buffer = (uint64_t)(uintptr_t)map;
            ex.vcid = (int32_t)o.vcid;
            ex.sizebytes = MMAP_SIZE;
            ex.flags = 0;
            emit("EXPORT...\n");
            rc = ioctl_timed(fd, IOCTL_HAB_VC_EXPORT, &ex, 4);
            if (rc < 0) {
                o.export_state = (errno == EINTR) ? "timeout" : "fail";
                emitf("EXPORT failed errno=%d (%s)\n", errno, strerror(errno));
            } else {
                o.export_state = "ok";
                o.exportid = ex.exportid;
                emitf("EXPORT ok exportid=%u (0x%x) sizebytes=0x%x flags=0\n",
                      ex.exportid, ex.exportid, MMAP_SIZE);
            }
        }
        usleep(300000);
        emit("header after EXPORT:\n");
        dump_window((const uint8_t*)map, &o.header_changed);
    }

    emit("===== passive RECV (second vchan) =====\n");
    for (i = 0; i < 6 && o.payloads < 4 && !fatal; i++) {
        int n = do_recv(fd, (int32_t)o.vcid, nonblock, i, map == NULL ? NULL : (const uint8_t*)map, &o.header_changed);
        if (n > 0) {
            o.payloads++;
            empty_run = 0;
            continue;
        }
        if (n == 0) {
            empty_run++;
        } else if (-n == EINTR || -n == ETIMEDOUT || -n == EAGAIN) {
            empty_run++;
            if (-n == EINTR && !nonblock) {
                o.recv_blocked = 1;
                nonblock = 1;
                emit("NOTE: RECV did not return on its own. The timeout word was not honored or the wait is longer than the alarm. Further RECVs use non-blocking flag 1.\n");
            }
        } else if (-n == EBADF || -n == ENOTTY || -n == ENODEV) {
            fatal = 1;
            emit("RECV hard failure; stopping this MMID's listen\n");
        } else {
            empty_run++;
        }
        if (empty_run >= 3) {
            emit("passive listen: three empty RECVs, stopping the listen\n");
            break;
        }
        if (nonblock) usleep(250000);
    }

    if (!fatal && o.open_state[0] == 'o') {
        if (!g_try_start) {
            o.start_hit = "skipped";
            emit("START candidates not requested (pass --try-start)\n");
        } else if (o.vcid == 0) {
            o.start_hit = "skipped";
            emit("skipping START candidates: vcid is 0\n");
        } else if (o.payloads > 0) {
            o.start_hit = "skipped";
            emit("skipping START candidates: passive RECV already returned a payload\n");
        } else {
            struct cand {
                const char* name;
                uint8_t raw[16];
                unsigned n;
                int use;
            } cands[4];
            int ci;
            memset(cands, 0, sizeof(cands));
            cands[0].name = "u32-cmd-1";
            put_u32(cands[0].raw, 1);
            cands[0].n = 4;
            cands[0].use = 1;
            cands[1].name = "export-id-le";
            put_u32(cands[1].raw, o.exportid);
            cands[1].n = 4;
            cands[1].use = (strcmp(o.export_state, "ok") == 0);
            cands[2].name = "cmd1-exportid-size";
            put_u32(cands[2].raw, 1);
            put_u32(cands[2].raw + 4, o.exportid);
            put_u32(cands[2].raw + 8, MMAP_SIZE);
            cands[2].n = 12;
            cands[2].use = (strcmp(o.export_state, "ok") == 0);
            cands[3].name = "cmd1-geometry";
            put_u32(cands[3].raw, 1);
            put_u32(cands[3].raw + 4, 1280);
            put_u32(cands[3].raw + 8, 960);
            put_u32(cands[3].raw + 12, 2560);
            cands[3].n = 16;
            cands[3].use = 1;

            o.start_hit = "none";
            emit("===== candidate START (explicit --try-start, once each, no retry) =====\n");
            emit("hypotheses only: command word 1, the export id, and the unconfirmed 1280x960 stride-2560 geometry\n");
            for (ci = 0; ci < 4; ci++) {
                int n;
                if (!cands[ci].use) {
                    emitf("SEND %s skipped (export did not succeed)\n", cands[ci].name);
                    continue;
                }
                if (send_bytes(fd, (int32_t)o.vcid, cands[ci].name, cands[ci].raw, cands[ci].n) < 0
                    && errno == EINTR) {
                    emitf("SEND %s interrupted; not retrying it\n", cands[ci].name);
                }
                n = do_recv(fd, (int32_t)o.vcid, 0, 100 + ci, map == NULL ? NULL : (const uint8_t*)map, &o.header_changed);
                if (n > 0) {
                    o.payloads++;
                    o.start_hit = cands[ci].name;
                    emitf("START HIT %s (RECV returned %d bytes). Collecting up to 3 more, then stopping candidates.\n",
                          cands[ci].name, n);
                    for (i = 0; i < 3; i++) {
                        int more = do_recv(fd, (int32_t)o.vcid, 0, 200 + i,
                                           map == NULL ? NULL : (const uint8_t*)map, &o.header_changed);
                        if (more > 0) o.payloads++;
                        else break;
                    }
                    break;
                }
            }
        }
    }

    if (strcmp(o.open_state, "ok") == 0) {
        struct hab_close cl;
        memset(&cl, 0, sizeof(cl));
        cl.vcid = (int32_t)o.vcid;
        emit("VC_CLOSE...\n");
        if (ioctl_timed(fd, IOCTL_HAB_VC_CLOSE, &cl, 2) < 0)
            emitf("VC_CLOSE failed errno=%d (%s)\n", errno, strerror(errno));
        else
            emit("VC_CLOSE issued\n");
    }
    g_alarmed = 0;
    alarm(2);
    if (map && map != MAP_FAILED) munmap(map, MMAP_SIZE);
    close(fd);
    alarm(0);
    result_line(mmid, &o);
    _exit(0);
}

/* 0 = exited, 1 = killed on time, 2 = stuck after SIGKILL */
static int wait_limited(pid_t pid, int limit_ms, int* status) {
    long t0 = now_ms();
    for (;;) {
        pid_t r = waitpid(pid, status, WNOHANG);
        if (r == pid) return 0;
        if (r < 0 && errno != EINTR) return 0;
        if (now_ms() - t0 > limit_ms) {
            kill(pid, SIGKILL);
            {
                long k0 = now_ms();
                while (now_ms() - k0 < 1500) {
                    if (waitpid(pid, status, WNOHANG) == pid) return 1;
                    usleep(20000);
                }
            }
            return 2;
        }
        usleep(20000);
    }
}

static void on_global(int sig) {
    (void)sig;
    const char m[] = "GLOBAL TIMEOUT - live capture ended by alarm\n";
    (void)!write(1, m, sizeof(m) - 1);
    if (g_outfd >= 0) (void)!write(g_outfd, m, sizeof(m) - 1);
    if (g_child > 0) kill(g_child, SIGKILL);
    _exit(4);
}

static void launch_mmid(uint32_t mmid) {
    int status = 0;
    long t0 = now_ms();
    pid_t pid = fork();
    g_child = pid;
    if (pid < 0) {
        emitf("MMID %u: fork failed errno=%d\n", mmid, errno);
        return;
    }
    if (pid == 0) {
        arm_step_signals();
        run_mmid(mmid);
        _exit(0);
    }
    {
        int wr = wait_limited(pid, MMID_LIMIT_MS, &status);
        g_child = 0;
        if (wr == 1) {
            emitf("MMID %u: STAGE_TIMEOUT after %ld ms (wall-clock kill of the capture process)\n",
                  mmid, now_ms() - t0);
        } else if (wr == 2) {
            emitf("MMID %u: child %d stuck in the driver after SIGKILL\n", mmid, (int)pid);
        } else if (WIFEXITED(status)) {
            emitf("MMID %u: capture process exit=%d in %ld ms\n", mmid, WEXITSTATUS(status), now_ms() - t0);
        } else if (WIFSIGNALED(status)) {
            emitf("MMID %u: capture process signal=%d in %ld ms\n", mmid, WTERMSIG(status), now_ms() - t0);
        }
    }
}

int main(int argc, char** argv) {
    int i;
    struct sigaction sa;
    for (i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--try-start") == 0) g_try_start = 1;
    }
    g_outfd = open(OUT_PATH, O_WRONLY | O_CREAT | O_TRUNC, 0666);
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_global;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    sigaction(SIGALRM, &sa, NULL);
    alarm(GLOBAL_LIMIT_S);

    emit("JDrive HAB live capture v15\n");
    emitf("pid=%d try_start=%d mmid_limit=%d ms global_limit=%d s\n",
          (int)getpid(), g_try_start, MMID_LIMIT_MS, GLOBAL_LIMIT_S);
    emit("does not stop other clients. second vchan on MMID 201 and 202 only (203/204 are left to the Probe).\n");
    emitf("ioctl SEND=0x%08x RECV=0x%08x OPEN=0x%08x CLOSE=0x%08x EXPORT=0x%08x IMPORT=0x%08x\n",
          (unsigned)IOCTL_HAB_SEND, (unsigned)IOCTL_HAB_RECV, (unsigned)IOCTL_HAB_VC_OPEN,
          (unsigned)IOCTL_HAB_VC_CLOSE, (unsigned)IOCTL_HAB_VC_EXPORT, (unsigned)IOCTL_HAB_VC_IMPORT);
    emitf("expect EXPORT=0xc0180a06 IMPORT=0xc0200a07 sizeof export=%zu import=%zu recv=%zu open=%zu send=%zu\n",
          sizeof(struct hab_export), sizeof(struct hab_import), sizeof(struct hab_recv),
          sizeof(struct hab_open), sizeof(struct hab_send));
    emit("frame geometry is a hypothesis, not a fact: 1280x960 packed-16, stride 2560, 0x258000/frame, window 0x12c1000 = 0x1000 header + 8 frames.\n");
    if (g_try_start) {
        emit("candidate messages (hypotheses, at most once each, only after a quiet passive listen):\n");
        emit("  1. u32-cmd-1: 01 00 00 00\n");
        emit("  2. export-id-le: EXPORT's export id, 4 bytes little-endian (skipped if EXPORT failed)\n");
        emit("  3. cmd1-exportid-size: u32 1, u32 exportid, u32 0x12c1000\n");
        emit("  4. cmd1-geometry: u32 1, u32 1280, u32 960, u32 2560\n");
    } else {
        emit("passive listen only. --try-start was not passed, so no SEND will be issued.\n");
    }

    launch_mmid(201);
    launch_mmid(202);
    emit("done\n");
    if (g_outfd >= 0) close(g_outfd);
    return 0;
}
