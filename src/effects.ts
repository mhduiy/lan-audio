import createPitch, { type PitchNode } from 'signalsmith-stretch';
import type { Effects } from './model';

export class MicEffects {
  readonly destination: MediaStreamAudioDestinationNode;
  readonly analyser: AnalyserNode;
  private readonly input: MediaStreamAudioSourceNode;
  private readonly monitor: GainNode;
  private monitorEnabled = false;
  private readonly dryPitch: GainNode;
  private readonly shiftedPitch: GainNode;
  private readonly dryReverb: GainNode;
  private readonly wetReverb: GainNode;
  private readonly convolver: ConvolverNode;
  private readonly impulses = new Map<Effects['reverb'], AudioBuffer>();
  private pitch?: Promise<PitchNode>;
  private revision = 0;

  constructor(readonly context: AudioContext, stream: MediaStream) {
    this.input = context.createMediaStreamSource(stream);
    this.monitor = context.createGain();
    this.monitor.gain.value = 0;
    this.input.connect(this.monitor);
    this.destination = context.createMediaStreamDestination();
    this.destination.channelCount = 1;
    this.analyser = context.createAnalyser();
    this.analyser.fftSize = 256;
    this.dryPitch = context.createGain();
    this.shiftedPitch = context.createGain();
    this.dryReverb = context.createGain();
    this.wetReverb = context.createGain();
    this.convolver = context.createConvolver();
    const pitchBus = context.createGain();
    const output = context.createGain();
    this.shiftedPitch.gain.value = 0;
    this.wetReverb.gain.value = 0;
    this.input.connect(this.analyser);
    this.input.connect(this.dryPitch).connect(pitchBus);
    this.shiftedPitch.connect(pitchBus);
    pitchBus.connect(this.dryReverb).connect(output);
    pitchBus.connect(this.convolver).connect(this.wetReverb).connect(output);
    output.connect(this.destination);
  }

  setMonitor(enabled: boolean, volume: number) {
    if (enabled !== this.monitorEnabled) {
      if (enabled) this.monitor.connect(this.context.destination);
      else this.monitor.disconnect();
      this.monitorEnabled = enabled;
    }
    this.monitor.gain.setTargetAtTime(enabled ? volume : 0, this.context.currentTime, 0.008);
  }

  async apply({ pitch, reverb, wet }: Effects) {
    const revision = ++this.revision;
    const now = this.context.currentTime;
    const amount = reverb === 'off' ? 0 : wet / 100;
    if (amount > 0) {
      let impulse = this.impulses.get(reverb);
      if (!impulse) {
        const seconds = reverb === 'room' ? 0.48 : 1.7;
        const rate = this.context.sampleRate;
        impulse = this.context.createBuffer(1, Math.floor(rate * seconds), rate);
        const samples = impulse.getChannelData(0);
        for (let i = Math.floor(rate * 0.012); i < samples.length; i++) {
          samples[i] = (Math.random() * 2 - 1) * (1 - i / samples.length) ** 3;
        }
        this.impulses.set(reverb, impulse);
      }
      if (this.convolver.buffer !== impulse) this.convolver.buffer = impulse;
    }
    this.dryReverb.gain.setTargetAtTime(1 - amount * 0.35, now, 0.015);
    this.wetReverb.gain.setTargetAtTime(amount, now, 0.015);
    if (pitch === 0) {
      this.dryPitch.gain.setTargetAtTime(1, now, 0.012);
      this.shiftedPitch.gain.setTargetAtTime(0, now, 0.012);
      return;
    }

    this.pitch ??= (async () => {
      if (!this.context.audioWorklet) throw new Error('这个浏览器不支持实时移调');
      const node = await createPitch(this.context, { outputChannelCount: [1] });
      this.input.connect(node).connect(this.shiftedPitch);
      await node.start();
      return node;
    })().catch((error: unknown) => {
      this.pitch = undefined;
      throw error;
    });
    const node = await this.pitch;
    if (revision !== this.revision) return;
    await node.schedule({ semitones: pitch, formantCompensation: true });
    if (revision !== this.revision) return;
    this.dryPitch.gain.setTargetAtTime(0, this.context.currentTime, 0.012);
    this.shiftedPitch.gain.setTargetAtTime(1, this.context.currentTime, 0.012);
  }

  async close() {
    this.revision++;
    this.destination.stream.getTracks().forEach(track => track.stop());
    await this.context.close();
  }
}
