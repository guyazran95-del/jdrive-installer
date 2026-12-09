/*
 * Userspace ABI for /dev/hab on this head unit.
 * Layout matches the public Qualcomm HAB ioctl sizes:
 *   RECV   _IOWR(0x0A, 0x3)  24 bytes (includes the timeout word)
 *   OPEN   _IOWR(0x0A, 0x4)  16 bytes
 *   CLOSE  _IOW (0x0A, 0x5)   8 bytes
 *   EXPORT _IOWR(0x0A, 0x6)  24 bytes   command 0xc0180a06
 *   IMPORT _IOWR(0x0A, 0x7)  32 bytes   command 0xc0200a07
 * Original JDrive definitions. Not a kernel header and not a competitor client.
 */
#ifndef JDRIVE_HAB_ABI_H
#define JDRIVE_HAB_ABI_H

#include <stdint.h>
#include <linux/ioctl.h>

#define HAB_IOC_TYPE 0x0A

struct hab_send {
    uint64_t data;
    int32_t vcid;
    uint32_t sizebytes;
    uint32_t flags;
};

struct hab_recv {
    uint64_t data;
    int32_t vcid;
    uint32_t sizebytes;
    uint32_t timeout;
    uint32_t flags;
};

struct hab_open {
    int32_t vcid;
    uint32_t mmid;
    uint32_t timeout;
    uint32_t flags;
};

struct hab_close {
    int32_t vcid;
    uint32_t flags;
};

struct hab_export {
    uint64_t buffer;
    int32_t vcid;
    uint32_t sizebytes;
    uint32_t exportid;
    uint32_t flags;
};

/*
 * IMPORT 0xc0200a07. Hypothesis from the field roles in this struct
 * (public HAB ioctl shape, not a trace of the camera client):
 *   in:  vcid, exportid, sizebytes, flags
 *   out: index, kva, sizebytes
 * sizebytes has to match the export and be page-aligned on strict drivers.
 * index is the mmap page cookie (userspace offset = index * page size) for
 * mmap(MAP_SHARED) on the hab fd. kva is not a user pointer on the classic
 * driver; a small integer there may be a dma-buf fd on later drivers.
 */
struct hab_import {
    uint64_t index;
    uint64_t kva;
    int32_t vcid;
    uint32_t sizebytes;
    uint32_t exportid;
    uint32_t flags;
};

struct hab_unexport {
    int32_t vcid;
    uint32_t exportid;
    uint32_t flags;
};

#define IOCTL_HAB_SEND _IOW(HAB_IOC_TYPE, 0x2, struct hab_send)
#define IOCTL_HAB_RECV _IOWR(HAB_IOC_TYPE, 0x3, struct hab_recv)
#define IOCTL_HAB_VC_OPEN _IOWR(HAB_IOC_TYPE, 0x4, struct hab_open)
#define IOCTL_HAB_VC_CLOSE _IOW(HAB_IOC_TYPE, 0x5, struct hab_close)
#define IOCTL_HAB_VC_EXPORT _IOWR(HAB_IOC_TYPE, 0x6, struct hab_export)
#define IOCTL_HAB_VC_IMPORT _IOWR(HAB_IOC_TYPE, 0x7, struct hab_import)
#define IOCTL_HAB_VC_UNEXPORT _IOW(HAB_IOC_TYPE, 0x8, struct hab_unexport)

#endif
