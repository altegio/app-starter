export class SafeError extends Error {
  code: string; exitCode: number;
  constructor(code: string, message = code, exitCode = 1) { super(message); this.code = code; this.exitCode = exitCode; }
}
export function safeError(e: unknown): string { return e instanceof SafeError ? e.message : 'Operation failed; check settings, storage permissions and availability.'; }
