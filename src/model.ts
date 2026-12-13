export type Effects = { pitch: number; reverb: 'off' | 'room' | 'hall'; wet: number };
export type Device = { id: string; name: string; source: boolean; output: boolean; effects: Effects };
export type Routes = Record<string, Record<string, number>>;
export type Snapshot = { devices: Device[]; routes: Routes };
export type ControlMessage = Snapshot | { error: string; snapshot: Snapshot };
export type Session = { id: string; key: string; token: string; rtcUrl?: string };
export const original: Effects = { pitch: 0, reverb: 'off', wet: 25 };

export function normalizeEffects(value: Partial<Effects> = {}): Effects {
  return {
    pitch: bounded(value.pitch, -12, 12, 0),
    reverb: value.reverb === 'room' || value.reverb === 'hall' ? value.reverb : 'off',
    wet: bounded(value.wet, 0, 70, 25),
  };
}

export function bounded(value: unknown, min: number, max: number, fallback: number) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.round(Math.max(min, Math.min(max, value)));
}

export function createsFeedbackLoop(routes: Routes, source: string, output: string) {
  // Follow each device's inputs backward from the proposed source.
  const pending = [source];
  const seen = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (id === output) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const input of Object.keys(routes[id] ?? {})) pending.push(input);
  }
  return false;
}
