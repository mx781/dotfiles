// Tiny X11 key-state watcher for pi voice mode.
// Usage: x11-keywatch [keysym-name=space] [poll-ms=15]
// Prints "down" or "up" on start, then each state change. Exits after "up"
// (or when stdin closes / parent dies). Exit code 2 if X11 unavailable.
#include <X11/Xlib.h>
#include <X11/keysym.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <poll.h>

int main(int argc, char **argv) {
	const char *name = argc > 1 ? argv[1] : "space";
	int pollMs = argc > 2 ? atoi(argv[2]) : 15;
	if (pollMs < 1) pollMs = 15;

	Display *dpy = XOpenDisplay(NULL);
	if (!dpy) { fprintf(stderr, "cannot open display\n"); return 2; }
	KeySym sym = XStringToKeysym(name);
	if (sym == NoSymbol) { fprintf(stderr, "bad keysym %s\n", name); return 3; }
	KeyCode kc = XKeysymToKeycode(dpy, sym);
	if (!kc) { fprintf(stderr, "no keycode for %s\n", name); return 3; }

	setvbuf(stdout, NULL, _IONBF, 0);
	int last = -1;
	struct pollfd pfd = { .fd = 0, .events = POLLIN };
	for (;;) {
		char keys[32];
		XQueryKeymap(dpy, keys);
		int down = (keys[kc >> 3] >> (kc & 7)) & 1;
		if (down != last) {
			if (printf("%s\n", down ? "down" : "up") < 0) break;
			last = down;
			if (!down) break;
		}
		// stdin closed (parent gone) -> exit; also serves as the sleep
		int r = poll(&pfd, 1, pollMs);
		if (r > 0 && (pfd.revents & (POLLHUP | POLLERR | POLLIN))) {
			char buf[64];
			if (read(0, buf, sizeof buf) <= 0) break;
		}
	}
	XCloseDisplay(dpy);
	return 0;
}
