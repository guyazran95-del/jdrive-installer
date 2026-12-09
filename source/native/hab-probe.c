/*
 * Standalone on-car HAB protocol probe (HAB-PROTOCOL.md §9).
 * Shipped as a static-pie aarch64 musl binary (no linker64), pushed to
 * /data/local/tmp by the WebUSB installer. Original JDrive code.
 *   zig cc -target aarch64-linux-musl -static -fPIE -O2 -s -o hab-probe hab-probe.c
 *
 *   open /dev/hab O_RDWR|O_CLOEXEC
 *   mmap(0x12c1000), dump first 64 bytes
 *   for mmid in 201..204:
 *     IOCTL_HAB_VC_OPEN (vcid=0, timeout=4000, flags=0)
 *     IOCTL_HAB_RECV (4096-byte buf, 1000 ms)
 *     hex-dump sizebytes + first 128 bytes
 *     IOCTL_HAB_VC_CLOSE
 *
 * Writes the same text to stdout and to /data/local/tmp/jdrive-hab-probe.txt
 * so a flaky stdout capture can still be pulled.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/ioctl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>
#include <signal.h>
#include <stdarg.h>
#include <stdlib.h>
#include <time.h>
#include <sys/wait.h>

#include "hab_abi.h"

#define HAB_PATH "/dev/hab"
#define OUT_PATH "/data/local/tmp/jdrive-hab-probe.txt"
#define MMAP_SIZE 0x12c1000u
#define OPEN_TIMEOUT_MS 4000u
#define RECV_TIMEOUT_MS 1000u
#define MMID0 201u
#define N_CAM 4
#define RECV_CAP 4096


/* v10: every step runs in a forked child with a hard wall-clock limit, output is
 * written with write(2) line by line so the page can stream it, and a global
 * alarm guarantees the whole probe ends. A blocked ioctl can never hang the run. */
#define STAGE_LIMIT_MS 8000
#define GLOBAL_LIMIT_S 60

static int g_outfd = -1;
static volatile pid_t g_child = 0;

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
    char buf[512];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    emit(buf);
}

static void hexdump(const uint8_t* p, unsigned n) {
    char line[128];
    unsigned i, col;
    for (i = 0; i < n; i += 16) {
        unsigned pos = 0;
        pos += (unsigned)snprintf(line + pos, sizeof(line) - pos, "  %04x:", i);
        for (col = 0; col < 16 && i + col < n; col++)
            pos += (unsigned)snprintf(line + pos, sizeof(line) - pos, " %02x", p[i + col]);
        pos += (unsigned)snprintf(line + pos, sizeof(line) - pos, "\n");
        emit(line);
    }
}

static void stage_open(void) {
    int fd = open(HAB_PATH, O_RDWR | O_CLOEXEC);
    if (fd < 0) {
        emitf("open FAILED errno=%d (%s)\n", errno, strerror(errno));
        _exit(2);
    }
    emit("open: ok\n");
    void* map = mmap(NULL, MMAP_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (map == MAP_FAILED) {
        emitf("mmap(0x%x) FAILED errno=%d (%s)\n", MMAP_SIZE, errno, strerror(errno));
    } else {
        emit("mmap: ok, first 64 bytes:\n");
        hexdump((const uint8_t*)map, 64);
        munmap(map, MMAP_SIZE);
    }
    close(fd);
    _exit(0);
}

static void stage_mmid(uint32_t mmid) {
    int fd = open(HAB_PATH, O_RDWR | O_CLOEXEC);
    if (fd < 0) {
        int e = errno;
        emitf("open FAILED errno=%d (%s)\n", e, strerror(e));
        emitf("RESULT mmid=%u class=VC_OPEN_FAILED errno=%d\n", mmid, e);
        _exit(2);
    }
    uint8_t buf[RECV_CAP];
    struct hab_open req;
    memset(&req, 0, sizeof(req));
    req.mmid = mmid;
    req.timeout = OPEN_TIMEOUT_MS;
    emit("VC_OPEN...\n");
    if (ioctl(fd, IOCTL_HAB_VC_OPEN, &req) < 0) {
        int e = errno;
        const char* cls = (e == 19) ? "ABSENT" : (e == 16 || e == 110) ? "TRUE_BUSY" : "VC_OPEN_FAILED";
        emitf("VC_OPEN failed errno=%d (%s)\n", e, strerror(e));
        emitf("RESULT mmid=%u class=%s errno=%d\n", mmid, cls, e);
        _exit(3);
    }
    emitf("VC_OPEN ok vcid=%d (0x%x)\n", req.vcid, (unsigned)req.vcid);
    memset(buf, 0, sizeof(buf));
    struct hab_recv rec;
    memset(&rec, 0, sizeof(rec));
    rec.data = (uint64_t)(uintptr_t)buf;
    rec.vcid = req.vcid;
    rec.sizebytes = RECV_CAP;
    rec.timeout = RECV_TIMEOUT_MS;
    emit("RECV...\n");
    if (ioctl(fd, IOCTL_HAB_RECV, &rec) < 0) {
        int e = errno;
        emitf("RECV failed errno=%d (%s) sizebytes=%u\n", e, strerror(e), rec.sizebytes);
        emitf("RESULT mmid=%u class=OPEN_OK_NO_FRAMES vcid=0x%x recv_errno=%d\n",
              mmid, (unsigned)req.vcid, e);
    } else {
        unsigned n = rec.sizebytes;
        if (n > RECV_CAP) n = RECV_CAP;
        unsigned show = n > 128 ? 128 : n;
        emitf("RECV ok sizebytes=%u  first %u bytes:\n", rec.sizebytes, show);
        hexdump(buf, show);
        if (rec.sizebytes > 0)
            emitf("RESULT mmid=%u class=FRAME vcid=0x%x sizebytes=%u\n", mmid, (unsigned)req.vcid, rec.sizebytes);
        else
            emitf("RESULT mmid=%u class=OPEN_OK_NO_FRAMES vcid=0x%x recv_errno=0 sizebytes=0\n",
                  mmid, (unsigned)req.vcid);
    }
    struct hab_close cl;
    memset(&cl, 0, sizeof(cl));
    cl.vcid = req.vcid;
    if (ioctl(fd, IOCTL_HAB_VC_CLOSE, &cl) < 0)
        emitf("VC_CLOSE failed errno=%d (%s)\n", errno, strerror(errno));
    else
        emit("VC_CLOSE issued\n");
    close(fd);
    _exit(0);
}

/* returns 0 ok, 1 child failed, 2 timeout (child killed), 3 timeout (child unkillable) */
static int run_stage(const char* name, uint32_t mmid, int is_open) {
    long t0 = now_ms();
    fflush(stdout);
    pid_t pid = fork();
    g_child = pid;
    if (pid < 0) {
        emitf("%s: fork failed errno=%d\n", name, errno);
        return 1;
    }
    if (pid == 0) {
        if (is_open) stage_open();
        else stage_mmid(mmid);
        _exit(0);
    }
    int status = 0;
    for (;;) {
        pid_t r = waitpid(pid, &status, WNOHANG);
        if (r == pid) break;
        if (now_ms() - t0 > STAGE_LIMIT_MS) {
            emitf("%s: STAGE_TIMEOUT after %ld ms - killing child %d. Wall-clock kill only: a VC_OPEN success line above means the channel opened and the wait was on RECV; no success line means the open itself did not return.\n",
                  name, now_ms() - t0, (int)pid);
            kill(pid, SIGKILL);
            long k0 = now_ms();
            while (now_ms() - k0 < 2000) {
                if (waitpid(pid, &status, WNOHANG) == pid) { emit("child killed\n"); return 2; }
                usleep(50000);
            }
            emitf("%s: child %d did not die (uninterruptible wait in the HAB driver); abandoning it\n", name, (int)pid);
            return 3;
        }
        usleep(50000);
    }
    long dt = now_ms() - t0;
    if (WIFEXITED(status)) emitf("%s: finished exit=%d in %ld ms\n", name, WEXITSTATUS(status), dt);
    else if (WIFSIGNALED(status)) emitf("%s: child died signal=%d in %ld ms\n", name, WTERMSIG(status), dt);
    return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : 1;
}

static void on_alarm(int sig) {
    (void)sig;
    const char m[] = "GLOBAL TIMEOUT - probe ended by alarm\n";
    (void)!write(1, m, sizeof(m) - 1);
    if (g_outfd >= 0) (void)!write(g_outfd, m, sizeof(m) - 1);
    if (g_child > 0) kill(g_child, SIGKILL);
    _exit(4);
}

int main(int argc, char** argv) {
    g_outfd = open(OUT_PATH, O_WRONLY | O_CREAT | O_TRUNC | O_APPEND, 0666);
    signal(SIGALRM, on_alarm);
    alarm(GLOBAL_LIMIT_S);
    emit("JDrive HAB protocol probe v15 (per-stage timeouts)\n");
    emitf("pid=%d  stage_limit=%d ms  global_limit=%d s\n", (int)getpid(), STAGE_LIMIT_MS, GLOBAL_LIMIT_S);
    emitf("ioctl RECV=0x%08x OPEN=0x%08x CLOSE=0x%08x\n",
          (unsigned)IOCTL_HAB_RECV, (unsigned)IOCTL_HAB_VC_OPEN, (unsigned)IOCTL_HAB_VC_CLOSE);
    emitf("VC_OPEN timeout_ms=%u  RECV timeout_ms=%u  mmap_size=0x%x\n", OPEN_TIMEOUT_MS, RECV_TIMEOUT_MS, MMAP_SIZE);
    emitf("ioctl sizes: hab_open=%zu hab_recv=%zu hab_close=%zu\n",
          sizeof(struct hab_open), sizeof(struct hab_recv), sizeof(struct hab_close));
    int opened = run_stage("open+mmap", 0, 1);
    if (opened == 0 || opened == 1) {
        int i;
        for (i = 0; i < N_CAM; i++) {
            uint32_t mmid = MMID0 + (uint32_t)i;
            if (argc > 1 && (uint32_t)atoi(argv[1]) != mmid) continue;
            emitf("--- MMID %u (index %d) ---\n", mmid, i);
            char nm[32];
            snprintf(nm, sizeof(nm), "MMID %u", mmid);
            run_stage(nm, mmid, 0);
        }
    } else {
        emit("skipping MMIDs: /dev/hab open stage hung\n");
    }
    emit("done\n");
    if (g_outfd >= 0) close(g_outfd);
    return 0;
}
