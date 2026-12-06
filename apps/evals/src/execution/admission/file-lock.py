"""Hold an advisory file lock until the parent closes stdin."""

import os
import sys
import time

with open(sys.argv[1] + '.lock', 'a', opener=lambda p, flags: os.open(p, flags, 0o600)) as stream:
    if os.name == 'nt':
        import msvcrt
        while True:
            try:
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError:
                time.sleep(0.1)
    else:
        import fcntl
        fcntl.flock(stream, fcntl.LOCK_EX)
    print('locked', flush=True)
    sys.stdin.read()
