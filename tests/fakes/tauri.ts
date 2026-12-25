// Tauri köprüsünün sahtesi: komutlar kayda geçer, cevabı test belirler.
type Handler = (args: any) => unknown;

export const calls: { cmd: string; args: any }[] = [];
export const handlers: Record<string, Handler> = {};
const listeners = new Map<string, ((e: { payload: any }) => void)[]>();

export async function invoke(cmd: string, args?: unknown): Promise<any> {
  calls.push({ cmd, args });
  return handlers[cmd]?.(args);
}
export async function listen(name: string, fn: (e: { payload: any }) => void) {
  listeners.set(name, [...(listeners.get(name) ?? []), fn]);
  return () => {};
}
export function emitEvent(name: string, payload: unknown): void {
  for (const fn of listeners.get(name) ?? []) fn({ payload });
}
export async function register(): Promise<void> {}
export function lastCall(cmd: string): any {
  return calls.filter((c) => c.cmd === cmd).at(-1)?.args;
}
export function countCalls(cmd: string): number {
  return calls.filter((c) => c.cmd === cmd).length;
}
