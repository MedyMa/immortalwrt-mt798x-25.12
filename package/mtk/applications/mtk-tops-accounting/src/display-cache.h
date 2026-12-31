/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef MTK_DISPLAY_CACHE_H
#define MTK_DISPLAY_CACHE_H

#include <sys/file.h>
#include <sys/stat.h>

/* Display only. Never called by the default real-time utilization CLI or
 * explicit diagnostics. No worker and no hardware access on a cache hit. */
#define CACHE_DIR SYSROOT "/tmp/mtk-tops-telemetry"
#define CACHE_MAGIC UINT32_C(0x4d544b32)
#define CACHE_MAX 4096
#define CACHE_WAIT_MS 250

struct display_header {
	uint64_t tick, device, inode;
	uint32_t magic, size;
};

static uint64_t boot_ms(void)
{
	struct timespec ts;
	if (clock_gettime(CLOCK_BOOTTIME, &ts) || ts.tv_sec < 0)
		return UINT64_MAX;
	return (uint64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int cache_dir(void)
{
	if (mkdir(CACHE_DIR, 0700) && errno != EEXIST)
		return -1;
	int fd = open(CACHE_DIR, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
	struct stat st;
	if (fd >= 0 && (fstat(fd, &st) || st.st_uid != geteuid() ||
			(st.st_mode & 077) || !S_ISDIR(st.st_mode))) {
		close(fd);
		return -1;
	}
	return fd;
}

static bool exact_io(int fd, void *data, size_t len, bool output)
{
	char *p = data;
	while (len) {
		ssize_t n = output ? write(fd, p, len) : read(fd, p, len);
		if (n < 0 && errno == EINTR)
			continue;
		if (n <= 0)
			return false;
		p += n;
		len -= (size_t)n;
	}
	return true;
}

/* A module unload/reload or replacement must not inherit the previous
 * provider's cached sample, even inside the display TTL. */
static bool provider_same(const struct stat *a, const struct stat *b)
{
	return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

static size_t cache_read(int dir, const char *name, void *value, size_t cap,
			 unsigned ttl, const struct stat *provider)
{
	struct display_header h;
	struct stat st;
	int fd = openat(dir, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
	size_t n = 0;
	uint64_t now = boot_ms();
	if (fd >= 0 && now != UINT64_MAX && !fstat(fd, &st) &&
	    S_ISREG(st.st_mode) && st.st_uid == geteuid() && !(st.st_mode & 077) &&
	    exact_io(fd, &h, sizeof(h), false) && h.magic == CACHE_MAGIC &&
	    h.size && h.size <= cap && h.tick <= now && now - h.tick < ttl &&
	    h.device == (uint64_t)provider->st_dev && h.inode == (uint64_t)provider->st_ino &&
	    st.st_size == (off_t)(sizeof(h) + h.size) &&
	    exact_io(fd, value, h.size, false))
		n = h.size;
	if (fd >= 0)
		close(fd);
	return n;
}

static void cache_write(int dir, const char *name, const void *value, size_t len,
			uint64_t tick, const struct stat *provider)
{
	char tmp[64];
	struct display_header h = { .tick = tick, .magic = CACHE_MAGIC, .size = (uint32_t)len,
		.device = (uint64_t)provider->st_dev, .inode = (uint64_t)provider->st_ino };
	if (tick == UINT64_MAX || !len || len > CACHE_MAX ||
	    snprintf(tmp, sizeof(tmp), "%s.new", name) >= (int)sizeof(tmp))
		return;
	/* Caller owns the corresponding lock. Recover a killed writer's temp file. */
	unlinkat(dir, tmp, 0);
	int fd = openat(dir, tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
	if (fd < 0)
		return;
	bool ok = exact_io(fd, &h, sizeof(h), true) &&
		  exact_io(fd, (void *)value, len, true);
	if (!close(fd) && ok && !renameat(dir, tmp, dir, name))
		return;
	unlinkat(dir, tmp, 0);
}

/* One bounded refresh per source. Contending readers never start an
 * independent hardware request. A killed reader releases the lock. */
static int cache_lock(int dir, const char *name)
{
	int fd = openat(dir, name, O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0600);
	struct stat st;
	uint64_t start = boot_ms();
	if (fd < 0)
		return -1;
	if (fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_uid != geteuid() ||
	    (st.st_mode & 077) || start == UINT64_MAX)
		goto fail;
	for (;;) {
		if (!flock(fd, LOCK_EX | LOCK_NB))
			return fd;
		int failure = errno;
		uint64_t now = boot_ms();
		if (failure != EWOULDBLOCK || now == UINT64_MAX || now < start ||
		    now - start >= CACHE_WAIT_MS)
			break;
		struct timespec pause = { .tv_nsec = 10000000 };
		nanosleep(&pause, NULL);
	}
fail:
	close(fd);
	return -1;
}

#endif
