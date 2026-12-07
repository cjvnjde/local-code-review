"""Hold an advisory lock across exec so interrupted jobs can be retried."""

import fcntl
import os
import sys

path, *command = sys.argv[1:]
with open(path, "a") as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(f"Job already running ({path})")
    # The launcher keeps fd 9. It closes that fd when starting the job, so a
    # service left running by a finished job cannot keep its ledger lock.
    os.dup2(lock.fileno(), 9, inheritable=True)
    os.set_inheritable(9, True)
    os.execvp(command[0], command)
