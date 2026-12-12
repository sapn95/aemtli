// How a run's pod ends, as an exit code for the Job that started it. A Job
// can try a pod again, and whether it should depends on why the pod ended:
//
//   0    the run succeeded, or finished degraded and said what was missing
//   2    nothing ran: a name or a setting is wrong, and no second try helps
//   70   the run failed and its record says why: the dashboard shows it, and
//        running it again would do the same work twice
//   75   the run could not be recorded (the volume is gone, full or
//        read-only): worth another try
//   143  the pod was told to stop (SIGTERM: a drain, an eviction, a
//        deadline) and the run is recorded as stopped
//
// Anything else is a pod that died without a word: killed (137), out of
// memory, its node gone. A Job's podFailurePolicy reads these: FailJob on 2
// and 70, and on 1, with which node ends when the runner itself crashed;
// another pod for the rest, up to its backoffLimit. The numbers are
// sysexits.h's EX_SOFTWARE and EX_TEMPFAIL and the shell's 128 + SIGTERM,
// and none is one node itself exits with (1 to 14).
export const EXIT_OK = 0;
export const EXIT_USAGE = 2;
export const EXIT_RUN_FAILED = 70;
export const EXIT_NOT_RECORDED = 75;
export const EXIT_STOPPED = 143;

/** The statuses of a run that is not a failure of the run itself. */
const DONE = new Set(['succeeded', 'degraded']);

/** The exit code for a run that was recorded with `record.status`. */
export function exitCodeFor(record) {
  if (DONE.has(record?.status)) return EXIT_OK;
  return record?.status === 'cancelled' ? EXIT_STOPPED : EXIT_RUN_FAILED;
}

/**
 * The exit code for a run that threw before or while it was recorded: an
 * error of the file system is the volume's, anything else (no such recipe,
 * a bad name) is the caller's.
 */
export function exitCodeForError(err) {
  return err?.syscall || /^E[A-Z]+$/.test(String(err?.code ?? '')) ? EXIT_NOT_RECORDED : EXIT_USAGE;
}
