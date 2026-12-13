export type Effects = { pitch: number; reverb: 'off' | 'room' | 'hall'; wet: number };
export type Device = { id: string; name: string; source: boolean; output: boolean; effects: Effects };
export type Routes = Record<string, Record<string, number>>;
export type Snapshot = { devices: Device[]; routes: Routes };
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
