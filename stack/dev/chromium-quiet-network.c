/*
 * Chromium in the test container is told nothing about network changes.
 *
 * The test container runs its own Docker daemon, which creates and removes
 * a network interface whenever a run starts or stops a container. Chromium
 * shares that network namespace, watches its addresses over a routing
 * netlink socket, and on any change aborts the page loads it has in flight
 * with net::ERR_NETWORK_CHANGED, so a browser test failed whenever another
 * run in the container started a stack.
 *
 * Preloaded into every process of the test image (/etc/ld.so.preload, so
 * no environment variable shows it, and a Chromium started with a cleaned
 * environment gets it too), this refuses a routing netlink socket to
 * Chromium's own binary only; Chromium then treats the network as always
 * up. Every other process, and every other socket, goes through untouched.
 * Built, and proved, by stack/dev/test.Dockerfile.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <linux/netlink.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

/* The names of Chromium's executable in the builds Playwright installs. */
static const char *const CHROMIUM[] = {"chrome", "chrome-headless-shell",
                                       "headless_shell"};

static int chromium;
static int (*next_socket)(int, int, int);

__attribute__((constructor)) static void find_chromium(void) {
  next_socket = (int (*)(int, int, int))dlsym(RTLD_NEXT, "socket");
  char path[4096];
  ssize_t length = readlink("/proc/self/exe", path, sizeof path - 1);
  if (length <= 0)
    return;
  path[length] = '\0';
  const char *name = strrchr(path, '/');
  name = name == NULL ? path : name + 1;
  for (size_t index = 0; index < sizeof CHROMIUM / sizeof *CHROMIUM; index++)
    if (strcmp(name, CHROMIUM[index]) == 0)
      chromium = 1;
}

int socket(int domain, int type, int protocol) {
  if (chromium && domain == AF_NETLINK && protocol == NETLINK_ROUTE) {
    errno = EACCES;
    return -1;
  }
  /* A library's own constructor may call socket() before this one ran. */
  if (next_socket == NULL)
    next_socket = (int (*)(int, int, int))dlsym(RTLD_NEXT, "socket");
  if (next_socket == NULL) {
    errno = ENOSYS;
    return -1;
  }
  return next_socket(domain, type, protocol);
}
