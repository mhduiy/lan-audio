declare module 'signalsmith-stretch' {
  export interface PitchNode extends AudioWorkletNode {
    start(): Promise<unknown>;
    schedule(options: { semitones: number; formantCompensation: boolean }): Promise<unknown>;
  }
  export default function createPitch(context: AudioContext, options: AudioWorkletNodeOptions): Promise<PitchNode>;
}
