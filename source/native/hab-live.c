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
 * --try-start: after a quiet listen, SEND u32 1 once. If that RECV returns
 * a control message, parse it and try IMPORT before any further RECV, then
 * SEND the follow-ups v15 skipped after the first hit. Each SEND once.
 * If the vchan dies, those follow-ups run on one fresh VC_OPEN.
 * --camera-pid=N: optional, so a control field can be compared with :camera.
 * --selftest: parse the 2026-12-09 reply and exit (no /dev/hab).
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
#define GLOBAL_LIMIT_S 210
#define EXPORT_PHASE_MS 60000
#define MAP_CAP (32u * 1024u * 1024u)
/* Public HABMM_EXPIMP_FLAGS_FD. Hypothesis: later drivers return a dma-buf fd in kva. */
#define HAB_FLAG_FD 0x00010000u

_Static_assert(sizeof(struct hab_export) == 24, "EXPORT struct must be 24 bytes (ioctl 0xc0180a06)");
_Static_assert(sizeof(struct hab_import) == 32, "IMPORT struct must be 32 bytes (ioctl 0xc0200a07)");
_Static_assert(sizeof(struct hab_recv) == 24, "RECV struct must be 24 bytes");
_Static_assert(sizeof(struct hab_open) == 16, "OPEN struct must be 16 bytes");
_Static_assert(sizeof(struct hab_send) == 24, "SEND struct padding");
_Static_assert(sizeof(struct hab_unexport) == 12, "UNEXPORT struct must be 12 bytes (ioctl 0x400c0a08)");
_Static_assert(MMAP_SIZE == HDR_PAGE + FRAME_SLOTS * FRAME_BYTES, "window is 1 header page + 8 frames");

static int g_outfd = -1;
static volatile pid_t g_child = 0;
static volatile sig_atomic_t g_alarmed = 0;
static int g_try_start = 0;
static uint32_t g_camera_pid = 0;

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

static void* mmap_timed(size_t len, int prot, int fd, off_t off, unsigned sec) {
    void* p;
    int e;
    g_alarmed = 0;
    alarm(sec);
    p = mmap(NULL, len, prot, MAP_SHARED, fd, off);
    e = errno;
    alarm(0);
    if (p == MAP_FAILED && g_alarmed) errno = EINTR;
    else if (p == MAP_FAILED) errno = e;
    return p;
}

static void put_u32(uint8_t* p, uint32_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16);
    p[3] = (uint8_t)(v >> 24);
}

static uint32_t read_u32(const uint8_t* p) {
    return (uint32_t)p[0]
        | ((uint32_t)p[1] << 8)
        | ((uint32_t)p[2] << 16)
        | ((uint32_t)p[3] << 24);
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
    int reopened;
    char followups[80];
};

struct chan {
    int fd;
    uint32_t mmid;
    uint32_t vcid;
    void* map;
    const char* export_state;
    uint32_t exportid;
    int alive;
};

/*
 * Flat reading of the 2026-12-09 MMID 201 reply (32 bytes after SEND u32 1):
 *   18 00 00 00 03 00 00 00 24 ea 3c 17 3e 17 00 00
 *   07 04 00 00 07 04 00 00 00 00 00 00 00 00 00 00
 * Hypothesis, not a confirmed message ABI:
 *   w0 size 0x18, w1 type 0x3, w2 export id for IMPORT, w3 remote pid
 *   (0x173e matched :camera), w4 and w5 a repeated word (0x407).
 * A second hypothesis, the public hab_header bitfield, is logged too:
 * size in bits 0..15, type in 16..19, id in 20..31. word0=0x18 is then
 * payload_size 24, hdr_type 0, hdr_id 0, so it is not the same as w1.
 */
struct ctrl_view {
    int present;
    unsigned nbytes;
    uint32_t w[8];
    unsigned nwords;
    uint32_t ids[3];
    const char* id_name[3];
    int nids;
};

struct size_cand {
    uint32_t bytes;
    const char* name;
};

struct geom {
    unsigned header_nz;
    unsigned frames;
    unsigned pages_nz;
    unsigned first_nz;
    char token[48];
    char header_hit[96];
};

static void fill_ctrl(const uint8_t* buf, unsigned n, struct ctrl_view* v) {
    unsigned i;
    memset(v, 0, sizeof(*v));
    if (!buf || n < 4) return;
    v->nbytes = n;
    v->nwords = n / 4;
    if (v->nwords > 8) v->nwords = 8;
    v->present = 1;
    for (i = 0; i < v->nwords; i++) v->w[i] = read_u32(buf + i * 4);

    /* w2 is the primary IMPORT id. w3 is the pid hypothesis when type is 3,
     * so it is not an import id. w4/w5 are extra ids when they are distinct. */
    if (v->nwords > 2 && v->w[2] != 0) {
        v->ids[v->nids] = v->w[2];
        v->id_name[v->nids] = "field2";
        v->nids++;
    }
    for (i = 4; i <= 5 && i < v->nwords && v->nids < 3; i++) {
        uint32_t id = v->w[i];
        int k, dup = 0;
        if (id == 0 || id == v->w[0]) continue;
        if (v->nwords > 1 && id == v->w[1]) continue;
        if (v->nwords > 1 && v->w[1] == 3 && v->nwords > 3 && id == v->w[3]) continue;
        for (k = 0; k < v->nids; k++) if (v->ids[k] == id) dup = 1;
        if (dup) continue;
        v->ids[v->nids] = id;
        v->id_name[v->nids] = (i == 4) ? "field4" : "field5";
        v->nids++;
    }
}

static int collect_sizes(const struct ctrl_view* v, struct size_cand* s, int cap) {
    int n = 0;
    uint32_t word = 0;
    if (v->nwords > 5 && v->w[4] && v->w[4] == v->w[5]) word = v->w[4];
    else if (v->nwords > 4 && v->w[4]) word = v->w[4];
    /* 0x407 is not a page-aligned byte length. As a page count it is
     * 0x407000, which a strict IMPORT can accept. Hypothesis only. */
    if (word >= 1 && word <= (MAP_CAP / 4096u) && n < cap) {
        s[n].bytes = word << 12;
        s[n].name = "dup-word-pages";
        n++;
    }
    if (n < cap) {
        s[n].bytes = MMAP_SIZE;
        s[n].name = "window-0x12c1000";
        n++;
    }
    if (n < cap) {
        s[n].bytes = 0;
        s[n].name = "size-zero";
        n++;
    }
    return n;
}

static const uint32_t GEOM_PAIRS[][2] = {
    {1280, 960}, {1280, 720}, {1920, 1080}, {3840, 2160},
    {2560, 1440}, {1600, 1300}, {640, 480}, {320, 240},
};

static void assess_map(const uint8_t* p, size_t n, struct geom* g) {
    unsigned pi;
    size_t off;
    unsigned lim, scan_off;
    memset(g, 0, sizeof(*g));
    g->first_nz = ~0u;
    snprintf(g->token, sizeof(g->token), "none");
    if (!p || n == 0) return;

    g->header_nz = nonzero(p, n > HDR_PAGE ? HDR_PAGE : (unsigned)n);
    for (pi = 0; pi < FRAME_SLOTS; pi++) {
        size_t at = (size_t)HDR_PAGE + (size_t)pi * FRAME_BYTES;
        unsigned chunk;
        if (at >= n) break;
        chunk = 64;
        if (at + chunk > n) chunk = (unsigned)(n - at);
        if (chunk >= 16 && nonzero(p + at, chunk)) g->frames++;
    }
    for (off = 0; off < n; ) {
        unsigned chunk = 32;
        if (g_alarmed) break;
        if (off + chunk > n) chunk = (unsigned)(n - off);
        if (nonzero(p + off, chunk)) {
            g->pages_nz++;
            if (g->first_nz == ~0u) g->first_nz = (unsigned)off;
        }
        if (n - off <= 4096) break;
        off += 4096;
    }

    lim = n > 256 ? 256 : (unsigned)n;
    for (scan_off = 0; scan_off + 8 <= lim; scan_off += 4) {
        uint32_t a = read_u32(p + scan_off);
        uint32_t b = read_u32(p + scan_off + 4);
        for (pi = 0; pi < sizeof(GEOM_PAIRS) / sizeof(GEOM_PAIRS[0]); pi++) {
            size_t used;
            int packed = 0;
            if (a != GEOM_PAIRS[pi][0] || b != GEOM_PAIRS[pi][1]) continue;
            if (scan_off + 12 <= lim && read_u32(p + scan_off + 8) == a * 2) packed = 1;
            used = strlen(g->header_hit);
            if (used + 32 < sizeof(g->header_hit)) {
                snprintf(g->header_hit + used, sizeof(g->header_hit) - used,
                         "%s%ux%u@0x%x%s",
                         used ? "," : "", a, b, scan_off, packed ? "-packed16" : "");
            }
            if (g->frames == 0 && strcmp(g->token, "none") == 0)
                snprintf(g->token, sizeof(g->token), "header-%ux%u", a, b);
            break;
        }
    }
    if (g->frames > 0) snprintf(g->token, sizeof(g->token), "1280x960-stride2560");
    else if (strcmp(g->token, "none") == 0 && (g->header_nz || g->pages_nz))
        snprintf(g->token, sizeof(g->token), "nonzero");
}

static void log_ctrl(uint32_t mmid, const struct ctrl_view* v) {
    unsigned i;
    uint32_t w0;
    if (!v->present) return;
    emit("===== control reply =====\n");
    emit("CTRL flat u32 hypothesis (the 2026-12-09 reading; not a confirmed ABI):\n");
    for (i = 0; i < v->nwords; i++) {
        const char* tag = "";
        if (i == 0) tag = " size";
        else if (i == 1) tag = " type";
        else if (i == 2) tag = " field2 import-id hypothesis";
        else if (i == 3) tag = " field3 pid hypothesis";
        else if (i == 4) tag = " field4";
        else if (i == 5) tag = " field5";
        emitf("CTRL w%u=0x%x (%u)%s\n", i, v->w[i], v->w[i], tag);
    }
    w0 = v->nwords > 0 ? v->w[0] : 0;
    emitf("CTRL packed-header hypothesis: payload_size=%u hdr_type=%u hdr_id=%u session=0x%x signature=0x%x sequence=0x%x\n",
          w0 & 0xFFFFu,
          (w0 >> 16) & 0xFu,
          (w0 >> 20) & 0xFFFu,
          v->nwords > 1 ? v->w[1] : 0,
          v->nwords > 2 ? v->w[2] : 0,
          v->nwords > 3 ? v->w[3] : 0);
    emit("CTRL packed-header note: public hab_header stores size in bits 0..15 and type in bits 16..19. word0=0x18 is payload_size 24, hdr_type 0, which is a different split from the flat type word.\n");
    if (v->nwords > 3 && g_camera_pid && v->w[3] == g_camera_pid)
        emitf("CTRL field3 matches camera_pid=%u\n", g_camera_pid);
    else if (v->nwords > 3 && g_camera_pid)
        emitf("CTRL field3=%u does not match camera_pid=%u\n", v->w[3], g_camera_pid);
    emitf("LIVE_CTRL mmid=%u bytes=%u size=0x%x type=0x%x field2=0x%x field3=0x%x field4=0x%x field5=0x%x\n",
          mmid, v->nbytes,
          v->nwords > 0 ? v->w[0] : 0,
          v->nwords > 1 ? v->w[1] : 0,
          v->nwords > 2 ? v->w[2] : 0,
          v->nwords > 3 ? v->w[3] : 0,
          v->nwords > 4 ? v->w[4] : 0,
          v->nwords > 5 ? v->w[5] : 0);
}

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

static int do_recv(int fd, int32_t vcid, int nonblock, int index, const uint8_t* map, int* changed,
                   uint32_t timeout_ms, unsigned alarm_sec, int dump,
                   uint8_t* copy, unsigned copy_cap, unsigned* copy_n) {
    uint8_t buf[RECV_CAP];
    struct hab_recv rec;
    unsigned show, n;
    int rc;
    if (copy_n) *copy_n = 0;
    memset(buf, 0, sizeof(buf));
    memset(&rec, 0, sizeof(rec));
    rec.data = (uint64_t)(uintptr_t)buf;
    rec.vcid = vcid;
    rec.sizebytes = sizeof(buf);
    rec.timeout = timeout_ms;
    rec.flags = nonblock ? 1u : 0u;
    emitf("RECV[%d] flags=%u timeout_field=%u...\n", index, rec.flags, rec.timeout);
    rc = ioctl_timed(fd, IOCTL_HAB_RECV, &rec, alarm_sec);
    if (rc < 0) {
        int e = errno;
        emitf("RECV[%d] failed errno=%d (%s) sizebytes=%u\n", index, e, strerror(e), rec.sizebytes);
        if (dump) dump_window(map, changed);
        return e > 0 ? -e : -1;
    }
    n = rec.sizebytes;
    if (n > sizeof(buf)) n = sizeof(buf);
    show = n > SHOW_CAP ? SHOW_CAP : n;
    emitf("RECV[%d] ok sizebytes=%u showing %u\n", index, rec.sizebytes, show);
    if (show) hexdump(buf, show);
    if (copy && copy_cap && n) {
        unsigned c = n > copy_cap ? copy_cap : n;
        memcpy(copy, buf, c);
        if (copy_n) *copy_n = c;
    }
    if (dump) dump_window(map, changed);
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

static int errno_dead(int e) {
    return e == ENODEV || e == EBADF || e == ENOTTY;
}

static void result_line(uint32_t mmid, const struct outcome* o) {
    emitf("LIVE_RESULT mmid=%u open=%s vcid=0x%x export=%s exportid=%u payloads=%d header_changed=%d start_hit=%s recv_blocked=%d followups=%s reopened=%d\n",
          mmid,
          o->open_state,
          o->vcid,
          o->export_state,
          o->exportid,
          o->payloads,
          o->header_changed,
          o->start_hit,
          o->recv_blocked,
          o->followups[0] ? o->followups : "none",
          o->reopened);
}

static void append_followup(struct outcome* o, const char* name) {
    size_t len = strlen(o->followups);
    size_t add = strlen(name);
    if (len && len + 1 < sizeof(o->followups)) o->followups[len++] = ',';
    if (len + add >= sizeof(o->followups)) add = sizeof(o->followups) - len - 1;
    memcpy(o->followups + len, name, add);
    o->followups[len + add] = 0;
}

static void emit_import_line(uint32_t mmid, uint32_t id, const char* name, const char* result,
                             int err, uint32_t size, uint64_t index, uint64_t kva,
                             unsigned frames, unsigned header_nz, const char* geom) {
    emitf("LIVE_IMPORT mmid=%u id=0x%x name=%s result=%s errno=%d size=0x%x index=%llu kva=0x%llx frames=%u header_nonzero=%u geometry=%s\n",
          mmid, id, name, result, err, size,
          (unsigned long long)index, (unsigned long long)kva,
          frames, header_nz, geom && geom[0] ? geom : "none");
}

static void log_map_samples(const uint8_t* p, size_t n, const struct geom* g) {
    unsigned i;
    unsigned show = n >= 64 ? 64 : (unsigned)n;
    emit("imported header first 64:\n");
    if (show) hexdump(p, show);
    if (g->header_nz && n > 64) {
        unsigned more = n > 256 ? 256 : (unsigned)n;
        emit("imported header first 256:\n");
        hexdump(p, more);
    }
    for (i = 0; i < FRAME_SLOTS; i++) {
        size_t at = (size_t)HDR_PAGE + (size_t)i * FRAME_BYTES;
        unsigned chunk;
        if (at >= n) break;
        chunk = 64;
        if (at + chunk > n) chunk = (unsigned)(n - at);
        if (chunk < 16 || !nonzero(p + at, chunk)) continue;
        emitf("imported frame[%u] hypothesis offset 0x%zx first 16:\n", i, at);
        hexdump(p + at, 16);
    }
    if (g->first_nz != ~0u && g->first_nz < n) {
        unsigned chunk = 32;
        if ((size_t)g->first_nz + chunk > n) chunk = (unsigned)(n - g->first_nz);
        emitf("imported first nonzero page off=0x%x:\n", g->first_nz);
        hexdump(p + g->first_nz, chunk);
    }
    emitf("imported pages_nonzero=%u header_nonzero=%u frames_with_data=%u/8\n",
          g->pages_nz, g->header_nz, g->frames);
    if (g->header_hit[0]) emitf("GEOMETRY header_words=%s\n", g->header_hit);
    emitf("GEOMETRY token=%s\n", g->token);
    emit("GEOMETRY note: 1280x960 stride 2560 is a hypothesis, reported when a slot at 0x1000+i*0x258000 is nonzero. header-WxH is a hypothesis scan of the first 256 bytes.\n");
}

static void* try_one_mmap(int fd, size_t len, off_t off, const char* name) {
    void* p = mmap_timed(len, PROT_READ, fd, off, 2);
    if (p == MAP_FAILED) {
        int e = errno;
        emitf("IMPORT mmap %s fd=%d off=0x%llx PROT_READ failed errno=%d (%s)\n",
              name, fd, (unsigned long long)off, e, strerror(e));
        p = mmap_timed(len, PROT_READ | PROT_WRITE, fd, off, 2);
        if (p == MAP_FAILED) {
            emitf("IMPORT mmap %s PROT_READ|WRITE failed errno=%d (%s)\n",
                  name, errno, strerror(errno));
            return MAP_FAILED;
        }
    }
    emitf("IMPORT mmap %s ok fd=%d off=0x%llx size=0x%zx\n",
          name, fd, (unsigned long long)off, len);
    return p;
}

/* First mmap that succeeds, in hypothesis order. A zero window is still
 * reported; a later offset is tried only when the earlier mmap fails. */
static void* map_imported(int hab_fd, const struct hab_import* im, size_t* mapped, const char** how) {
    long page = sysconf(_SC_PAGESIZE);
    size_t want = im->sizebytes;
    void* p;
    if (page <= 0) page = 4096;
    *how = "none";
    *mapped = 0;
    if (want == 0) return MAP_FAILED;
    if (want > MAP_CAP) {
        emitf("IMPORT size 0x%zx exceeds map cap 0x%x; mapping the prefix\n", want, MAP_CAP);
        want = MAP_CAP;
    }
    *mapped = want;
    if (im->index <= (uint64_t)(UINT64_MAX / (uint64_t)page)) {
        off_t off = (off_t)(im->index * (uint64_t)page);
        if ((off % page) == 0) {
            p = try_one_mmap(hab_fd, want, off, "index-pageshift");
            if (p != MAP_FAILED) { *how = "index-pageshift"; return p; }
        }
        if ((uint64_t)off != im->index && (im->index % (uint64_t)page) == 0) {
            p = try_one_mmap(hab_fd, want, (off_t)im->index, "index-raw");
            if (p != MAP_FAILED) { *how = "index-raw"; return p; }
        }
    }
    if (im->kva > 0 && im->kva < 1024) {
        p = try_one_mmap((int)im->kva, want, 0, "kva-as-fd");
        if (p != MAP_FAILED) { *how = "kva-as-fd"; return p; }
    }
    if (im->index != 0) {
        p = try_one_mmap(hab_fd, want, 0, "offset-0");
        if (p != MAP_FAILED) { *how = "offset-0"; return p; }
    }
    return MAP_FAILED;
}

static int confirm_vchan_dead(struct chan* c, struct outcome* o) {
    uint8_t b[64];
    unsigned ncopy = 0;
    int n;
    emit("IMPORT returned a dead-vchan errno. One non-blocking RECV checks whether the vchan is actually gone.\n");
    n = do_recv(c->fd, (int32_t)c->vcid, 1, 900,
                c->map ? (const uint8_t*)c->map : NULL, &o->header_changed,
                200, 1, 0, b, sizeof(b), &ncopy);
    if (n < 0 && errno_dead(-n)) {
        emit("liveness RECV agrees the vchan is gone. Stopping IMPORT on it.\n");
        return 1;
    }
    emit("liveness RECV still has a vchan. This IMPORT id or size was rejected.\n");
    return 0;
}

static void finish_import_ok(struct chan* c, uint32_t requested_id, const char* name, struct hab_import* im) {
    size_t mapped = 0;
    const char* how = "none";
    void* view;
    struct geom g;
    int fd_from_kva = (im->kva > 0 && im->kva < 1024) ? (int)im->kva : -1;
    uint32_t id = im->exportid ? im->exportid : requested_id;

    if (im->sizebytes == 0) {
        emit("IMPORT ioctl returned sizebytes=0; not mapping\n");
        emit_import_line(c->mmid, id, name, "ok-empty", 0, 0, im->index, im->kva, 0, 0, "none");
        return;
    }
    view = map_imported(c->fd, im, &mapped, &how);
    if (view == MAP_FAILED || mapped == 0) {
        emit("IMPORT ioctl succeeded but no mmap hypothesis mapped the buffer\n");
        emit_import_line(c->mmid, id, name, "ok-unmap", 0, im->sizebytes, im->index, im->kva, 0, 0, "none");
        return;
    }
    emitf("IMPORT mapped via %s\n", how);
    g_alarmed = 0;
    alarm(4);
    assess_map((const uint8_t*)view, mapped, &g);
    alarm(0);
    log_map_samples((const uint8_t*)view, mapped, &g);
    if (im->sizebytes == MMAP_SIZE)
        emit("GEOMETRY imported size matches the 0x12c1000 window (hypothesis: 0x1000 header + 8 frames of 0x258000)\n");
    emit_import_line(c->mmid, id, name, "ok", 0, im->sizebytes, im->index, im->kva,
                     g.frames, g.header_nz, g.token);
    munmap(view, mapped);
    /* Close only a dma-buf fd we actually mapped. A small kva that is the
     * hab fd itself must stay open. */
    if (strcmp(how, "kva-as-fd") == 0 && fd_from_kva >= 0 && fd_from_kva != c->fd)
        close(fd_from_kva);
}

static int import_ioctl(struct chan* c, uint32_t id, uint32_t size, uint32_t flags,
                        const char* size_name, struct hab_import* out) {
    struct hab_import im;
    int rc;
    memset(&im, 0, sizeof(im));
    im.vcid = (int32_t)c->vcid;
    im.exportid = id;
    im.sizebytes = size;
    im.flags = flags;
    emitf("IMPORT try name=%s id=0x%x size_hyp=%s sizebytes=0x%x flags=0x%x vcid=0x%x\n",
          size_name, id, size_name, size, flags, c->vcid);
    rc = ioctl_timed(c->fd, IOCTL_HAB_VC_IMPORT, &im, 2);
    if (rc < 0) {
        int e = errno;
        emitf("IMPORT try failed errno=%d (%s)\n", e, strerror(e));
        errno = e;
        return -1;
    }
    emitf("IMPORT ioctl ok exportid=0x%x index=%llu kva=0x%llx sizebytes=0x%x flags=0x%x\n",
          im.exportid,
          (unsigned long long)im.index,
          (unsigned long long)im.kva,
          im.sizebytes, im.flags);
    *out = im;
    return 0;
}

/* 0 = vchan still usable, -1 = vchan is gone. */
static int try_imports(struct chan* c, struct outcome* o, const struct ctrl_view* v, int primary_only) {
    struct size_cand sizes[4];
    int ns, ii, si, nids;
    if (!v->present || v->nids <= 0) {
        emit("IMPORT skipped: no candidate export id in the control reply\n");
        return 0;
    }
    ns = collect_sizes(v, sizes, 4);
    nids = primary_only ? 1 : v->nids;
    if (nids > v->nids) nids = v->nids;
    emitf("IMPORT %d id hypothesis(es), %d size hypothesis(es). ioctl 0xc0200a07. flags=0 except one FD-flag try.\n",
          nids, ns);
    for (ii = 0; ii < nids; ii++) {
        int last_err = EINVAL;
        for (si = 0; si < ns; si++) {
            struct hab_import im;
            if (import_ioctl(c, v->ids[ii], sizes[si].bytes, 0, sizes[si].name, &im) == 0) {
                finish_import_ok(c, v->ids[ii], v->id_name[ii], &im);
                return 0;
            }
            last_err = errno;
            if (errno_dead(last_err) && confirm_vchan_dead(c, o)) return -1;
        }
        if (ii == 0 && ns > 0 && sizes[0].bytes != 0) {
            struct hab_import im;
            emit("IMPORT extra try flags=0x10000. Hypothesis: HABMM_EXPIMP_FLAGS_FD returns a dma-buf fd in kva.\n");
            if (import_ioctl(c, v->ids[ii], sizes[0].bytes, HAB_FLAG_FD, "fd-flag", &im) == 0) {
                finish_import_ok(c, v->ids[ii], v->id_name[ii], &im);
                return 0;
            }
            last_err = errno;
            if (errno_dead(last_err) && confirm_vchan_dead(c, o)) return -1;
        }
        emit_import_line(c->mmid, v->ids[ii], v->id_name[ii], "fail", last_err, 0, 0, 0, 0, 0, "none");
    }
    return 0;
}

static int export_window(struct chan* c) {
    struct hab_export ex;
    int rc;
    if (!c->map) {
        c->export_state = "skip";
        emit("EXPORT skipped: no anonymous window\n");
        return -1;
    }
    memset(&ex, 0, sizeof(ex));
    ex.buffer = (uint64_t)(uintptr_t)c->map;
    ex.vcid = (int32_t)c->vcid;
    ex.sizebytes = MMAP_SIZE;
    ex.flags = 0;
    emit("EXPORT...\n");
    rc = ioctl_timed(c->fd, IOCTL_HAB_VC_EXPORT, &ex, 4);
    if (rc < 0) {
        c->export_state = (errno == EINTR) ? "timeout" : "fail";
        emitf("EXPORT failed errno=%d (%s)\n", errno, strerror(errno));
        return -1;
    }
    c->export_state = "ok";
    c->exportid = ex.exportid;
    emitf("EXPORT ok exportid=%u (0x%x) sizebytes=0x%x flags=0\n",
          ex.exportid, ex.exportid, MMAP_SIZE);
    return 0;
}

static int reopen_chan(struct chan* c, struct outcome* o) {
    struct hab_close cl;
    struct hab_open req;
    uint32_t previous = c->exportid;
    int rc;
    emit("fresh VC_OPEN. Hypothesis: the peer closed the vchan after the control reply, and one new open can still carry the follow-up SENDs.\n");
    memset(&cl, 0, sizeof(cl));
    cl.vcid = (int32_t)c->vcid;
    emit("VC_CLOSE before fresh open...\n");
    if (ioctl_timed(c->fd, IOCTL_HAB_VC_CLOSE, &cl, 2) < 0)
        emitf("VC_CLOSE failed errno=%d (%s)\n", errno, strerror(errno));
    else
        emit("VC_CLOSE issued\n");
    c->alive = 0;
    memset(&req, 0, sizeof(req));
    req.mmid = c->mmid;
    req.timeout = OPEN_TIMEOUT_MS;
    emit("VC_OPEN (fresh)...\n");
    rc = ioctl_timed(c->fd, IOCTL_HAB_VC_OPEN, &req, 6);
    if (rc < 0) {
        emitf("VC_OPEN fresh failed errno=%d (%s)\n", errno, strerror(errno));
        return -1;
    }
    c->vcid = (uint32_t)req.vcid;
    c->alive = 1;
    o->vcid = c->vcid;
    emitf("VC_OPEN fresh ok vcid=%d (0x%x)\n", req.vcid, (unsigned)req.vcid);
    if (export_window(c) == 0) {
        emitf("EXPORT fresh ok exportid=%u (previous exportid=%u)\n", c->exportid, previous);
        if (strcmp(o->export_state, "ok") != 0) {
            o->export_state = "ok";
            o->exportid = c->exportid;
        }
    }
    return 0;
}

static int maybe_reopen(struct chan* c, struct outcome* o, int* used) {
    if (c->alive) return 0;
    if (*used) {
        emit("vchan is down and the one fresh VC_OPEN was already used\n");
        return -1;
    }
    *used = 1;
    if (reopen_chan(c, o) == 0) {
        o->reopened = 1;
        return 0;
    }
    return -1;
}

static int build_followup(const struct chan* c, int which, uint8_t* raw, unsigned* n, const char** name) {
    static const char* names[] = { "export-id-le", "cmd1-exportid-size", "cmd1-geometry" };
    *name = names[which];
    memset(raw, 0, 16);
    if (which == 0) {
        if (strcmp(c->export_state, "ok") != 0) return 0;
        put_u32(raw, c->exportid);
        *n = 4;
        return 1;
    }
    if (which == 1) {
        if (strcmp(c->export_state, "ok") != 0) return 0;
        put_u32(raw, 1);
        put_u32(raw + 4, c->exportid);
        put_u32(raw + 8, MMAP_SIZE);
        *n = 12;
        return 1;
    }
    put_u32(raw, 1);
    put_u32(raw + 4, 1280);
    put_u32(raw + 8, 960);
    put_u32(raw + 12, 2560);
    *n = 16;
    return 1;
}

static void consider_payload(struct chan* c, struct outcome* o, const uint8_t* msg, unsigned msg_n, const char* why) {
    struct ctrl_view ctrl;
    fill_ctrl(msg, msg_n, &ctrl);
    if (!ctrl.present) return;
    emitf("parsing RECV after %s\n", why);
    log_ctrl(c->mmid, &ctrl);
    if (ctrl.nwords > 1 && ctrl.w[1] == 3 && ctrl.nids > 0) {
        if (try_imports(c, o, &ctrl, 0) < 0) c->alive = 0;
    } else {
        emit("payload is not flat type 3 with an import id; IMPORT not attempted for it\n");
    }
}

static void run_mmid(uint32_t mmid) {
    struct outcome o;
    struct chan c;
    int i, empty_run = 0, nonblock = 0, fatal = 0;
    void* map = MAP_FAILED;
    memset(&o, 0, sizeof(o));
    memset(&c, 0, sizeof(c));
    o.open_state = "fail";
    o.export_state = "skip";
    o.start_hit = "skipped";
    c.mmid = mmid;
    c.export_state = "skip";
    c.fd = -1;

    emitf("--- MMID %u live ---\n", mmid);
    c.fd = open(HAB_PATH, O_RDWR | O_CLOEXEC);
    if (c.fd < 0) {
        o.open_errno = errno;
        emitf("open FAILED errno=%d (%s)\n", errno, strerror(errno));
        result_line(mmid, &o);
        _exit(2);
    }
    emit("open: ok\n");

    {
        struct hab_open req;
        int rc;
        memset(&req, 0, sizeof(req));
        req.mmid = mmid;
        req.timeout = OPEN_TIMEOUT_MS;
        emit("VC_OPEN...\n");
        rc = ioctl_timed(c.fd, IOCTL_HAB_VC_OPEN, &req, 6);
        if (rc < 0) {
            o.open_errno = errno;
            o.open_state = (errno == EINTR) ? "timeout" : "fail";
            emitf("VC_OPEN failed errno=%d (%s)\n", errno, strerror(errno));
            close(c.fd);
            result_line(mmid, &o);
            _exit(3);
        }
        o.open_state = "ok";
        o.vcid = (uint32_t)req.vcid;
        c.vcid = o.vcid;
        c.alive = 1;
        emitf("VC_OPEN ok vcid=%d (0x%x)\n", req.vcid, (unsigned)req.vcid);
    }

    map = mmap(NULL, MMAP_SIZE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (map == MAP_FAILED) {
        emitf("anon mmap(0x%x) FAILED errno=%d (%s)\n", MMAP_SIZE, errno, strerror(errno));
        map = NULL;
        o.export_state = "skip";
        c.export_state = "skip";
    } else {
        volatile uint8_t* b = (volatile uint8_t*)map;
        size_t off;
        c.map = map;
        emitf("anon mmap: ok size=0x%x\n", MMAP_SIZE);
        emit("faulting anonymous window before EXPORT...\n");
        for (off = 0; off < MMAP_SIZE; off += 4096) b[off] = 0;
        emit("window faulted\n");
        emit("header before EXPORT:\n");
        dump_window((const uint8_t*)map, &o.header_changed);
        o.header_changed = 0; /* the zero page is the baseline, not a frame */
        if (export_window(&c) == 0) {
            o.export_state = "ok";
            o.exportid = c.exportid;
        } else {
            o.export_state = c.export_state;
        }
        usleep(300000);
        emit("header after EXPORT:\n");
        dump_window((const uint8_t*)map, &o.header_changed);
    }

    emit("===== passive RECV (second vchan) =====\n");
    for (i = 0; i < 6 && o.payloads < 4 && !fatal; i++) {
        int n = do_recv(c.fd, (int32_t)c.vcid, nonblock, i,
                        c.map ? (const uint8_t*)c.map : NULL, &o.header_changed,
                        RECV_TIMEOUT_MS, nonblock ? 1u : 3u, 1, NULL, 0, NULL);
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
        } else if (errno_dead(-n)) {
            fatal = 1;
            c.alive = 0;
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
        } else if (o.vcid == 0 && c.vcid == 0) {
            o.start_hit = "skipped";
            emit("skipping START candidates: vcid is 0\n");
        } else if (o.payloads > 0) {
            o.start_hit = "skipped";
            emit("skipping START candidates: passive RECV already returned a payload\n");
        } else {
            uint8_t cmd[4];
            int reopen_used = 0;
            int delivered = 0;
            int which;
            int retried[3];
            o.start_hit = "none";
            memset(retried, 0, sizeof(retried));
            put_u32(cmd, 1);
            emit("===== candidate START (explicit --try-start) =====\n");
            emit("hypotheses only. A control reply is parsed and IMPORTed before follow-up SENDs. The reply does not stop the sequence.\n");
            emit("follow-ups, once each: export-id-le, cmd1-exportid-size {1, exportid, 0x12c1000}, cmd1-geometry {1, 1280, 960, 2560}.\n");

            if (send_bytes(c.fd, (int32_t)c.vcid, "u32-cmd-1", cmd, 4) == 0) {
                delivered = 1;
            } else if (errno_dead(errno)) {
                c.alive = 0;
                if (maybe_reopen(&c, &o, &reopen_used) == 0 &&
                    send_bytes(c.fd, (int32_t)c.vcid, "u32-cmd-1", cmd, 4) == 0) {
                    delivered = 1;
                }
            } else if (errno == EINTR) {
                emit("SEND u32-cmd-1 interrupted; not retrying it\n");
            }

            if (delivered && c.alive) {
                uint8_t msg[256];
                unsigned msg_n = 0;
                int n = do_recv(c.fd, (int32_t)c.vcid, 0, 100,
                                c.map ? (const uint8_t*)c.map : NULL, &o.header_changed,
                                RECV_TIMEOUT_MS, 3, 1, msg, sizeof(msg), &msg_n);
                if (n > 0) {
                    o.payloads++;
                    o.start_hit = "u32-cmd-1";
                    emit("START HIT u32-cmd-1. Parsing before any further RECV so a dead follow-up read cannot run first.\n");
                    consider_payload(&c, &o, msg, msg_n, "u32-cmd-1");
                    if (!c.alive && maybe_reopen(&c, &o, &reopen_used) == 0) {
                        struct ctrl_view again;
                        fill_ctrl(msg, msg_n, &again);
                        emit("IMPORT retry on the fresh vchan. Hypothesis: the export id may still be valid after the first vchan closed. Primary id only.\n");
                        if (again.nwords > 1 && again.w[1] == 3 && again.nids > 0 &&
                            try_imports(&c, &o, &again, 1) < 0) {
                            c.alive = 0;
                        }
                    }
                } else if (n < 0 && errno_dead(-n)) {
                    c.alive = 0;
                }
            }

            for (which = 0; which < 3; which++) {
                uint8_t raw[16];
                unsigned nlen = 0;
                const char* name = NULL;
                uint8_t msg[256];
                unsigned msg_n = 0;
                int rn;
                if (!c.alive && maybe_reopen(&c, &o, &reopen_used) != 0) break;
                if (!build_followup(&c, which, raw, &nlen, &name)) {
                    emitf("SEND %s skipped (export did not succeed)\n", name);
                    continue;
                }
                if (send_bytes(c.fd, (int32_t)c.vcid, name, raw, nlen) < 0) {
                    if (errno_dead(errno) && !retried[which]) {
                        retried[which] = 1;
                        c.alive = 0;
                        which--;
                    } else if (errno == EINTR) {
                        emitf("SEND %s interrupted; not retrying it\n", name);
                    }
                    continue;
                }
                append_followup(&o, name);
                rn = do_recv(c.fd, (int32_t)c.vcid, 0, 110 + which,
                             c.map ? (const uint8_t*)c.map : NULL, &o.header_changed,
                             500, 1, 1, msg, sizeof(msg), &msg_n);
                if (rn > 0) {
                    o.payloads++;
                    emitf("FOLLOWUP HIT %s (RECV returned %d bytes). Sequence continues with the remaining SENDs.\n",
                          name, rn);
                    consider_payload(&c, &o, msg, msg_n, name);
                } else if (rn < 0 && errno_dead(-rn)) {
                    c.alive = 0;
                }
            }
        }
    }

    if (strcmp(o.open_state, "ok") == 0) {
        struct hab_close cl;
        memset(&cl, 0, sizeof(cl));
        cl.vcid = (int32_t)c.vcid;
        emit("VC_CLOSE...\n");
        if (ioctl_timed(c.fd, IOCTL_HAB_VC_CLOSE, &cl, 2) < 0)
            emitf("VC_CLOSE failed errno=%d (%s)\n", errno, strerror(errno));
        else
            emit("VC_CLOSE issued\n");
    }
    g_alarmed = 0;
    alarm(2);
    if (c.map) munmap(c.map, MMAP_SIZE);
    close(c.fd);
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

/* EXPORT handshake sizes. Hypotheses, page-aligned:
 * 0x407000 = 0x407 pages, the duplicated word in the T26 control reply.
 *   1920x720 NV12 is the guess attached to that page count; the raw
 *   NV12 length 1920*720*3/2 is 0x1FA400, which fits inside 0x407000.
 * 0x12c1000 = the v16 window.
 * 0x1fa4000 = third candidate (0x1fa4 pages).
 */
static const uint32_t EXPORT_SIZES[] = { 0x407000u, 0x12c1000u, 0x1fa4000u };
static const char* ADV_NAMES[] = {
    "type1-32", "type2-32", "type3-32", "type4-32", "cmd1-8", "cmd2-8",
};

struct exp_sum {
    int filled;
    int saw_reply;
    char variant[24];
    uint32_t size;
    uint32_t exportid;
    unsigned reply_n;
    uint8_t reply[32];
};

static int export_deadline(long t0) {
    return now_ms() - t0 >= (EXPORT_PHASE_MS - 4000);
}

static void build_adv(const char* name, uint32_t exportid, uint8_t* raw, unsigned* n) {
    memset(raw, 0, 32);
    if (name[0] == 't') {
        unsigned type = (unsigned)(name[4] - '0');
        put_u32(raw + 0, 0x18);
        put_u32(raw + 4, type);
        put_u32(raw + 8, exportid);
        put_u32(raw + 12, (uint32_t)getpid());
        put_u32(raw + 16, 0x407);
        put_u32(raw + 20, 0x407);
        *n = 32;
        return;
    }
    put_u32(raw + 0, name[3] == '1' ? 1u : 2u);
    put_u32(raw + 4, exportid);
    *n = 8;
}

static void* alloc_zeroed(uint32_t size) {
    void* p = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    volatile uint8_t* b;
    uint32_t off;
    if (p == MAP_FAILED) return NULL;
    b = (volatile uint8_t*)p;
    for (off = 0; off < size; off += 4096) b[off] = 0;
    return p;
}

static void scan_window(const volatile uint8_t* p, uint32_t size, uint32_t* nz, uint32_t* sum) {
    uint32_t i, s = 0, c = 0;
    for (i = 0; i < size; i++) {
        uint8_t b = p[i];
        s += b;
        if (b) c++;
    }
    *nz = c;
    *sum = s;
}

static void hex_compact(const uint8_t* p, unsigned n, char* out, unsigned cap) {
    unsigned i, pos = 0;
    if (!cap) return;
    out[0] = 0;
    if (n > 32) n = 32;
    for (i = 0; i < n && pos + 3 < cap; i++)
        pos += (unsigned)snprintf(out + pos, cap - pos, "%02x", p[i]);
}

static void hex_spaced(const uint8_t* p, unsigned n, char* out, unsigned cap) {
    unsigned i, pos = 0;
    if (!cap) return;
    out[0] = 0;
    if (n > 32) n = 32;
    for (i = 0; i < n && pos + 4 < cap; i++)
        pos += (unsigned)snprintf(out + pos, cap - pos, "%s%02x", i ? " " : "", p[i]);
}

static int export_open(int fd, uint32_t mmid, uint32_t* vcid) {
    struct hab_open req;
    int rc;
    memset(&req, 0, sizeof(req));
    req.mmid = mmid;
    req.timeout = OPEN_TIMEOUT_MS;
    emitf("EXPORT VC_OPEN mmid=%u...\n", mmid);
    rc = ioctl_timed(fd, IOCTL_HAB_VC_OPEN, &req, 6);
    if (rc < 0) {
        int e = errno;
        emitf("EXPORT VC_OPEN failed errno=%d (%s)\n", e, strerror(e));
        return e ? e : EIO;
    }
    *vcid = (uint32_t)req.vcid;
    emitf("EXPORT VC_OPEN ok vcid=%d (0x%x)\n", req.vcid, (unsigned)req.vcid);
    return 0;
}

static void export_close(int fd, uint32_t vcid) {
    struct hab_close cl;
    memset(&cl, 0, sizeof(cl));
    cl.vcid = (int32_t)vcid;
    emit("EXPORT VC_CLOSE...\n");
    if (ioctl_timed(fd, IOCTL_HAB_VC_CLOSE, &cl, 2) < 0)
        emitf("EXPORT VC_CLOSE failed errno=%d (%s)\n", errno, strerror(errno));
    else
        emit("EXPORT VC_CLOSE issued\n");
}

static void export_unexport(int fd, uint32_t vcid, uint32_t exportid) {
    struct hab_unexport u;
    memset(&u, 0, sizeof(u));
    u.vcid = (int32_t)vcid;
    u.exportid = exportid;
    emitf("UNEXPORT exportid=%u ioctl=0x%08x...\n", exportid, (unsigned)IOCTL_HAB_VC_UNEXPORT);
    if (ioctl_timed(fd, IOCTL_HAB_VC_UNEXPORT, &u, 2) < 0)
        emitf("UNEXPORT failed errno=%d (%s)\n", errno, strerror(errno));
    else
        emit("UNEXPORT ok\n");
}

static int export_grant(int fd, uint32_t vcid, void* map, uint32_t size, uint32_t* exportid) {
    struct hab_export ex;
    int rc;
    memset(&ex, 0, sizeof(ex));
    ex.buffer = (uint64_t)(uintptr_t)map;
    ex.vcid = (int32_t)vcid;
    ex.sizebytes = size;
    ex.flags = 0;
    emitf("EXPORT size=0x%x...\n", size);
    rc = ioctl_timed(fd, IOCTL_HAB_VC_EXPORT, &ex, 4);
    if (rc < 0) {
        int e = errno;
        emitf("EXPORT failed errno=%d (%s)\n", e, strerror(e));
        return e ? e : EIO;
    }
    *exportid = ex.exportid;
    emitf("EXPORT ok exportid=%u (0x%x) size=0x%x\n", ex.exportid, ex.exportid, size);
    return 0;
}

/* 1 = buffer gained bytes. Stops early on the first nonzero sample. */
static int poll_export(volatile uint8_t* map, uint32_t size, long t0) {
    int tick;
    for (tick = 0; tick < 8; tick++) {
        uint32_t nz = 0, sum = 0;
        if (export_deadline(t0)) {
            emit("EXPORT poll stopped: phase cap\n");
            return 0;
        }
        scan_window(map, size, &nz, &sum);
        emitf("EXPORT poll tick=%d ms=%d nonzero=%u checksum=0x%x\n", tick, tick * 250, nz, sum);
        if (tick == 0 || nz) {
            emit("EXPORT window first 64:\n");
            hexdump((const uint8_t*)map, 64);
        }
        if (nz) {
            emit("EXPORT window became non-zero. Stopping this poll.\n");
            return 1;
        }
        if (tick + 1 < 8) usleep(250000);
    }
    return 0;
}

static void note_reply(struct exp_sum* sum, const char* variant, uint32_t size, uint32_t exportid,
                       const uint8_t* msg, unsigned n, int filled_now) {
    unsigned keep = n > sizeof(sum->reply) ? (unsigned)sizeof(sum->reply) : n;
    if (filled_now && !sum->filled) {
        sum->filled = 1;
        snprintf(sum->variant, sizeof(sum->variant), "%s", variant);
        sum->size = size;
        sum->exportid = exportid;
        sum->reply_n = keep;
        if (keep) memcpy(sum->reply, msg, keep);
        return;
    }
    if (!sum->filled && !sum->saw_reply && n > 0) {
        sum->saw_reply = 1;
        snprintf(sum->variant, sizeof(sum->variant), "%s", variant);
        sum->size = size;
        sum->exportid = exportid;
        sum->reply_n = keep;
        memcpy(sum->reply, msg, keep);
    }
}

static void emit_export_summary(uint32_t mmid, const struct exp_sum* sum) {
    char compact[80];
    char spaced[160];
    const char* variant = sum->variant[0] ? sum->variant : "none";
    hex_compact(sum->reply, sum->reply_n, compact, sizeof(compact));
    hex_spaced(sum->reply, sum->reply_n, spaced, sizeof(spaced));
    emitf("LIVE_EXPORT mmid=%u filled=%d variant=%s size=0x%x exportid=%u reply_bytes=%u reply=%s\n",
          mmid, sum->filled, variant, sum->size, sum->exportid, sum->reply_n,
          sum->reply_n ? compact : "none");
    if (sum->filled) {
        emitf("EXPORT MMID %u: התמלא · %s · size=0x%x · exportid=%u · תשובה=%s\n",
              mmid, variant, sum->size, sum->exportid, sum->reply_n ? spaced : "none");
    } else if (sum->saw_reply) {
        emitf("EXPORT MMID %u: נשאר ריק · תשובה על %s · %s\n", mmid, variant, spaced);
    } else {
        emitf("EXPORT MMID %u: נשאר ריק\n", mmid);
    }
}

static void run_export_mmid(uint32_t mmid, long t0) {
    struct exp_sum sum;
    int fd;
    unsigned si, vi;
    int open_timeouts = 0;
    memset(&sum, 0, sizeof(sum));
    emitf("--- EXPORT MMID %u ---\n", mmid);
    fd = open(HAB_PATH, O_RDWR | O_CLOEXEC);
    if (fd < 0) {
        emitf("EXPORT open FAILED errno=%d (%s)\n", errno, strerror(errno));
        emit_export_summary(mmid, &sum);
        return;
    }
    for (si = 0; si < sizeof(EXPORT_SIZES) / sizeof(EXPORT_SIZES[0]) && !sum.filled; si++) {
        uint32_t size = EXPORT_SIZES[si];
        for (vi = 0; vi < sizeof(ADV_NAMES) / sizeof(ADV_NAMES[0]) && !sum.filled; vi++) {
            uint32_t vcid = 0, exportid = 0;
            void* map = NULL;
            int oe, ge;
            uint8_t raw[32];
            unsigned nlen = 0;
            const char* variant = ADV_NAMES[vi];
            if (export_deadline(t0)) {
                emit("EXPORT phase cap reached. Stopping further attempts.\n");
                emit_export_summary(mmid, &sum);
                close(fd);
                return;
            }
            oe = export_open(fd, mmid, &vcid);
            if (oe != 0) {
                if (oe == EINTR || oe == ETIMEDOUT) {
                    open_timeouts++;
                    if (open_timeouts >= 2) {
                        emit("EXPORT VC_OPEN timed out twice. Skipping the rest of this MMID.\n");
                        emit_export_summary(mmid, &sum);
                        close(fd);
                        return;
                    }
                }
                emitf("EXPORT VC_OPEN errno=%d. Next attempt re-OPENs.\n", oe);
                continue;
            }
            map = alloc_zeroed(size);
            if (!map) {
                emitf("EXPORT anon mmap 0x%x FAILED errno=%d (%s)\n", size, errno, strerror(errno));
                export_close(fd, vcid);
                continue;
            }
            ge = export_grant(fd, vcid, map, size, &exportid);
            if (ge == ENODEV) {
                emit("EXPORT returned ENODEV. Closing. Next attempt re-OPENs.\n");
                munmap(map, size);
                export_close(fd, vcid);
                continue;
            }
            if (ge != 0) {
                munmap(map, size);
                export_close(fd, vcid);
                continue;
            }
            build_adv(variant, exportid, raw, &nlen);
            if (send_bytes(fd, (int32_t)vcid, variant, raw, nlen) < 0) {
                int se = errno;
                emitf("EXPORT SEND %s errno=%d\n", variant, se);
                export_unexport(fd, vcid, exportid);
                export_close(fd, vcid);
                munmap(map, size);
                if (errno_dead(se)) {
                    emit("EXPORT SEND saw a dead vchan. Next attempt re-OPENs.\n");
                }
                continue;
            }
            {
                uint8_t msg[256];
                unsigned msg_n = 0;
                int changed = 0;
                int rn = do_recv(fd, (int32_t)vcid, 0, 500 + (int)vi,
                                 NULL, &changed, 500, 1, 0, msg, sizeof(msg), &msg_n);
                int filled = 0;
                if (rn > 0) note_reply(&sum, variant, size, exportid, msg, msg_n, 0);
                else if (rn < 0) emitf("EXPORT RECV errno=%d\n", -rn);
                if (!(rn < 0 && errno_dead(-rn)))
                    filled = poll_export((volatile uint8_t*)map, size, t0);
                if (filled) note_reply(&sum, variant, size, exportid, msg, msg_n, 1);
                export_unexport(fd, vcid, exportid);
                export_close(fd, vcid);
                munmap(map, size);
            }
        }
    }
    emit_export_summary(mmid, &sum);
    close(fd);
}

static void run_export_phase(void) {
    long t0 = now_ms();
    emit("===== EXPORT handshake phase =====\n");
    emit("Runs after the v16 sequence. MMID 201 then 202. 203/204 stay closed (ENODEV on T26).\n");
    emit("Each attempt: fresh VC_OPEN, EXPORT one anonymous buffer, one advertise SEND, RECV ~500ms, poll the buffer up to 2s, UNEXPORT, VC_CLOSE.\n");
    emit("Advertise hypothesis, modelled on the 32-byte reply: u32 0x18, type, exportid, pid, 0x407, 0x407, 0, 0 with type 1..4. Also 8-byte u32 cmd=1 or 2 plus exportid.\n");
    emitf("sizes: 0x%x 0x%x 0x%x. phase cap %d ms. UNEXPORT ioctl 0x%08x.\n",
          EXPORT_SIZES[0], EXPORT_SIZES[1], EXPORT_SIZES[2], EXPORT_PHASE_MS,
          (unsigned)IOCTL_HAB_VC_UNEXPORT);
    run_export_mmid(201, t0);
    if (!export_deadline(t0)) run_export_mmid(202, t0);
    else emit("EXPORT phase cap reached before MMID 202.\n");
    emit("EXPORT phase done\n");
}

static int selftest(void) {
    static const uint8_t msg[32] = {
        0x18, 0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00,
        0x24, 0xea, 0x3c, 0x17, 0x3e, 0x17, 0x00, 0x00,
        0x07, 0x04, 0x00, 0x00, 0x07, 0x04, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    };
    struct ctrl_view v;
    struct size_cand sz[4];
    struct geom g;
    uint8_t* buf;
    int ns;
    fill_ctrl(msg, 32, &v);
    if (!v.present || v.nwords != 8) {
        emit("SELFTEST fail present\n");
        return 1;
    }
    if (v.w[0] != 0x18 || v.w[1] != 3 || v.w[2] != 0x173cea24 || v.w[3] != 0x173e
        || v.w[4] != 0x407 || v.w[5] != 0x407 || v.w[6] != 0 || v.w[7] != 0) {
        emit("SELFTEST fail words\n");
        return 2;
    }
    if (v.nids != 2 || v.ids[0] != 0x173cea24 || strcmp(v.id_name[0], "field2") != 0
        || v.ids[1] != 0x407 || strcmp(v.id_name[1], "field4") != 0) {
        emit("SELFTEST fail ids\n");
        return 3;
    }
    ns = collect_sizes(&v, sz, 4);
    if (ns < 3 || sz[0].bytes != (0x407u << 12) || strcmp(sz[0].name, "dup-word-pages") != 0
        || sz[1].bytes != MMAP_SIZE || sz[2].bytes != 0) {
        emit("SELFTEST fail sizes\n");
        return 4;
    }
    if ((unsigned)IOCTL_HAB_VC_IMPORT != 0xc0200a07u) {
        emitf("SELFTEST fail import ioctl 0x%x\n", (unsigned)IOCTL_HAB_VC_IMPORT);
        return 5;
    }
    if ((unsigned)IOCTL_HAB_VC_UNEXPORT != 0x400c0a08u) {
        emitf("SELFTEST fail unexport ioctl 0x%x\n", (unsigned)IOCTL_HAB_VC_UNEXPORT);
        return 10;
    }
    {
        uint8_t raw[32];
        unsigned nlen = 0;
        build_adv("type3-32", 0x19, raw, &nlen);
        if (nlen != 32 || read_u32(raw) != 0x18 || read_u32(raw + 4) != 3
            || read_u32(raw + 8) != 0x19 || read_u32(raw + 12) != (uint32_t)getpid()
            || read_u32(raw + 16) != 0x407 || read_u32(raw + 20) != 0x407
            || read_u32(raw + 24) != 0 || read_u32(raw + 28) != 0) {
            emit("SELFTEST fail advertise type3\n");
            return 11;
        }
        build_adv("cmd1-8", 0x19, raw, &nlen);
        if (nlen != 8 || read_u32(raw) != 1 || read_u32(raw + 4) != 0x19) {
            emit("SELFTEST fail advertise cmd1\n");
            return 12;
        }
        build_adv("cmd2-8", 7, raw, &nlen);
        if (nlen != 8 || read_u32(raw) != 2 || read_u32(raw + 4) != 7) {
            emit("SELFTEST fail advertise cmd2\n");
            return 13;
        }
    }
    buf = (uint8_t*)calloc(1, 64);
    if (!buf) return 9;
    assess_map(buf, 64, &g);
    if (strcmp(g.token, "none") != 0 || g.header_nz || g.frames) {
        emitf("SELFTEST fail zero geom %s\n", g.token);
        free(buf);
        return 6;
    }
    free(buf);

    buf = (uint8_t*)calloc(1, 32);
    if (!buf) return 9;
    put_u32(buf + 8, 1280);
    put_u32(buf + 12, 960);
    put_u32(buf + 16, 2560);
    assess_map(buf, 32, &g);
    if (strcmp(g.token, "header-1280x960") != 0 || !strstr(g.header_hit, "1280x960")
        || !strstr(g.header_hit, "packed16")) {
        emitf("SELFTEST fail header token=%s hit=%s\n", g.token, g.header_hit);
        free(buf);
        return 7;
    }
    free(buf);

    buf = (uint8_t*)calloc(1, HDR_PAGE + 64);
    if (!buf) return 9;
    buf[HDR_PAGE] = 0xff;
    assess_map(buf, HDR_PAGE + 64, &g);
    if (g.frames != 1 || strcmp(g.token, "1280x960-stride2560") != 0) {
        emitf("SELFTEST fail frame token=%s frames=%u\n", g.token, g.frames);
        free(buf);
        return 8;
    }
    free(buf);
    emit("SELFTEST ok\n");
    return 0;
}

int main(int argc, char** argv) {
    int i;
    struct sigaction sa;
    for (i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--selftest") == 0) return selftest();
        if (strcmp(argv[i], "--try-start") == 0) g_try_start = 1;
        else if (strncmp(argv[i], "--camera-pid=", 13) == 0)
            g_camera_pid = (uint32_t)strtoul(argv[i] + 13, NULL, 10);
    }
    g_outfd = open(OUT_PATH, O_WRONLY | O_CREAT | O_TRUNC, 0666);
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_global;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    sigaction(SIGALRM, &sa, NULL);
    alarm(GLOBAL_LIMIT_S);

    emit("JDrive HAB live capture v17\n");
    emitf("pid=%d try_start=%d camera_pid_arg=%u mmid_limit=%d ms global_limit=%d s\n",
          (int)getpid(), g_try_start, g_camera_pid, MMID_LIMIT_MS, GLOBAL_LIMIT_S);
    emit("does not stop other clients. second vchan on MMID 201 and 202 only (203/204 are left to the Probe).\n");
    emitf("ioctl SEND=0x%08x RECV=0x%08x OPEN=0x%08x CLOSE=0x%08x EXPORT=0x%08x IMPORT=0x%08x\n",
          (unsigned)IOCTL_HAB_SEND, (unsigned)IOCTL_HAB_RECV, (unsigned)IOCTL_HAB_VC_OPEN,
          (unsigned)IOCTL_HAB_VC_CLOSE, (unsigned)IOCTL_HAB_VC_EXPORT, (unsigned)IOCTL_HAB_VC_IMPORT);
    emitf("expect EXPORT=0xc0180a06 IMPORT=0xc0200a07 sizeof export=%zu import=%zu recv=%zu open=%zu send=%zu\n",
          sizeof(struct hab_export), sizeof(struct hab_import), sizeof(struct hab_recv),
          sizeof(struct hab_open), sizeof(struct hab_send));
    emit("frame geometry is a hypothesis, not a fact: 1280x960 packed-16, stride 2560, 0x258000/frame, window 0x12c1000 = 0x1000 header + 8 frames.\n");
    if (g_try_start) {
        emit("sequence after a quiet listen (each SEND at most once):\n");
        emit("  1. u32-cmd-1: 01 00 00 00\n");
        emit("  2. if that RECV is a flat type-3 control message, parse it and IMPORT field2 (then field4/field5 if distinct) before any further RECV\n");
        emit("  3. follow-ups on the same vchan if it is still open, otherwise once on a fresh VC_OPEN:\n");
        emit("     export-id-le; cmd1-exportid-size u32 1, u32 exportid, u32 0x12c1000; cmd1-geometry u32 1, u32 1280, u32 960, u32 2560\n");
        emit("A control reply does not end the sequence and does not close the vchan by itself.\n");
        emit("Then an EXPORT handshake phase: fresh open, export 0x407000 / 0x12c1000 / 0x1fa4000, advertise each id, poll the buffer, UNEXPORT and VC_CLOSE. Cap 60s.\n");
    } else {
        emit("passive listen only. --try-start was not passed, so no SEND will be issued and the EXPORT phase is skipped.\n");
    }

    launch_mmid(201);
    launch_mmid(202);
    if (g_try_start) {
        int status = 0;
        long t0 = now_ms();
        pid_t pid = fork();
        g_child = pid;
        if (pid < 0) {
            emitf("EXPORT phase fork failed errno=%d\n", errno);
        } else if (pid == 0) {
            arm_step_signals();
            run_export_phase();
            _exit(0);
        } else {
            int wr = wait_limited(pid, EXPORT_PHASE_MS, &status);
            g_child = 0;
            if (wr == 1) emitf("EXPORT phase: STAGE_TIMEOUT after %ld ms\n", now_ms() - t0);
            else if (wr == 2) emitf("EXPORT phase: child %d stuck after SIGKILL\n", (int)pid);
            else if (WIFEXITED(status)) emitf("EXPORT phase exit=%d in %ld ms\n", WEXITSTATUS(status), now_ms() - t0);
            else if (WIFSIGNALED(status)) emitf("EXPORT phase signal=%d in %ld ms\n", WTERMSIG(status), now_ms() - t0);
        }
    }
    emit("done\n");
    if (g_outfd >= 0) close(g_outfd);
    return 0;
}
