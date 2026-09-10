/**
 * Strip ANSI escape sequences (CSI + OSC) and stray control bytes.
 *
 * Used to sanitize strings from transcripts, prompts, and error messages
 * before displaying them in the terminal UI or writing them to the
 * delegation log. The regex set is the same one previously inlined in
 * delegation-log/index.ts, powerline-footer-unified, bash-mode, and
 * bash-session.ts.
 */
export function stripAnsi(value: string): string {
  return value
    .replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1B\][^\u0007]*(?:\u0007|\x1b\\)/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}
