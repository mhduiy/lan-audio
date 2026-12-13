import type { RemoteAudioTrack } from 'livekit-client';

type Counter = { id: string; seconds: number; count: number };
export type Latency = { bufferMs?: number; rttMs?: number };

export class PlaybackLatency {
  private counter?: Counter;
  reading: Latency = {};

  async sample(track: RemoteAudioTrack) {
    const report = await track.getRTCStatsReport();
    let inbound: RTCInboundRtpStreamStats | undefined;
    let selectedCandidate: RTCIceCandidatePairStats | undefined;
    let selectedPair: string | undefined;
    report?.forEach(stat => {
      if (stat.type === 'inbound-rtp' && (stat.kind ?? stat.mediaType) === 'audio') inbound = stat;
      if (stat.type === 'candidate-pair' && stat.selected === true) selectedCandidate = stat;
      if (stat.type === 'transport' && stat.selectedCandidatePairId) selectedPair = stat.selectedCandidatePairId;
    });
    const pairId = inbound?.transportId ? report?.get(inbound.transportId)?.selectedCandidatePairId : undefined;
    const pair = (report?.get(pairId ?? selectedPair ?? '') as RTCIceCandidatePairStats | undefined) ?? selectedCandidate;
    const reading: Latency = {};
    if (pair && typeof pair.currentRoundTripTime === 'number' && pair.currentRoundTripTime >= 0) {
      reading.rttMs = pair.currentRoundTripTime * 1000;
    }

    const seconds = inbound?.jitterBufferDelay;
    const count = inbound?.jitterBufferEmittedCount;
    if (inbound && typeof seconds === 'number' && typeof count === 'number') {
      const previous = this.counter;
      this.counter = { id: inbound.id, seconds, count };
      if (previous?.id === inbound.id && count > previous.count && seconds >= previous.seconds) {
        reading.bufferMs = (seconds - previous.seconds) * 1000 / (count - previous.count);
      }
    } else {
      this.counter = undefined;
    }
    this.reading = reading;
  }

  applyPreference(track: RemoteAudioTrack, lowLatency: boolean) {
    const receiver = track.receiver;
    if (!receiver || !('jitterBufferTarget' in receiver)) return;
    try {
      receiver.jitterBufferTarget = lowLatency ? 20 : null;
    } catch {
      // The receiver may have ended between subscription and applying the preference.
    }
  }
}
