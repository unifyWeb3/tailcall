// FAILPOINT=after_store|after_sign|after_send|after_confirm makes the worker SIGKILL itself at that
// point (build prompt section 9). Used only by scripts/chaos.sh; unset, it does nothing. An unknown
// value refuses to start, so a typo cannot silently turn a chaos trial into a clean run.
export const FAILPOINTS = ["after_store", "after_sign", "after_send", "after_confirm"] as const;
export type Failpoint = (typeof FAILPOINTS)[number];

export function failpointFrom(value: string | undefined): (f: Failpoint) => void {
  if (value === undefined || value === "") return () => undefined;
  if (!(FAILPOINTS as readonly string[]).includes(value)) throw new Error(`FAILPOINT must be one of ${FAILPOINTS.join(", ")}`);
  return (f) => {
    if (f === value) process.kill(process.pid, "SIGKILL");
  };
}
