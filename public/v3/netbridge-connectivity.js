// Adapted from PCGHub/NetBridge at 2b1d275b5792c5bb455cd6e0a29c780404b708cd, packages/core/src/index.ts.
// Local connectivity policy only; no accounts, network requests or purchases.
export function assessConnectivity(observation) {
  if (!observation.online) return {quality:'offline',mode:'offline-recovery',canInitiateCall:false,warning:'No verified internet pathway. Cellular signal alone does not establish connectivity.'};
  const latency=observation.latencyMs ?? 150; const loss=observation.packetLossRatio ?? 0; const downlink=observation.downlinkMbps ?? 1;
  if (!Number.isFinite(latency) || latency<0 || !Number.isFinite(loss) || loss<0 || loss>1 || !Number.isFinite(downlink) || downlink<0) throw new Error('Invalid network observation');
  const quality = latency > 1000 || loss > .2 || downlink < .05 ? 'extreme' : latency > 350 || loss > .07 || downlink < .3 ? 'poor' : latency > 150 || loss > .02 || downlink < 1 ? 'good' : 'excellent';
  return {quality,mode:quality==='extreme'||quality==='poor'?'low-data':observation.type==='wifi'?'wifi-first':'normal-data',canInitiateCall:true};
}

export function recommendedOpusBitrateKbps(quality) {return ({excellent:28,good:16,poor:10,extreme:7,offline:0})[quality];}

// A fresh WebRTC sample can lower the bitrate even before the SDK label changes.
export function mediaAdvice(quality, online = true, measurement, now = performance.now()) {
  if (!online || quality === "lost") return assessConnectivity({online:false,type:"unknown"});
  if (quality !== "poor" && measurement && Number.isFinite(measurement.at)
      && now >= measurement.at && now - measurement.at <= 10000
      && Number.isFinite(measurement.latencyMs) && measurement.latencyMs >= 0
      && Number.isFinite(measurement.packetLossRatio) && measurement.packetLossRatio >= 0
      && measurement.packetLossRatio <= 1) {
    return assessConnectivity({online:true,type:"unknown",latencyMs:measurement.latencyMs,packetLossRatio:measurement.packetLossRatio});
  }
  // SDK quality is categorical; these are policy mappings, not measured RTT.
  if (!["excellent","good","poor"].includes(quality)) return null;
  const observation = {online:true,type:"unknown",latencyMs:({excellent:100,good:200,poor:400})[quality]};
  return assessConnectivity(observation);
}
export function mediaBitrate(quality, online = true, measurement, now) {
  const advice = mediaAdvice(quality, online, measurement, now);
  // Preserve VoiceBridge's existing 16 kbps ceiling.
  return advice?.canInitiateCall ? Math.min(16000, recommendedOpusBitrateKbps(advice.quality)*1000) : null;
}

// Adapted from NetBridge packages/core/src/probe.ts. Request failures describe
// endpoint reachability and are never used as audio packet loss or data balance.
export function summarizeProbes(samples) {
  const successful = samples.filter(sample => sample.ok && Number.isFinite(sample.ms) && sample.ms >= 0);
  const sorted = successful.map(sample => sample.ms).sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const latency = !sorted.length ? null : sorted.length % 2
    ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return {
    reachable: samples.length ? successful.includes(samples.at(-1)) : null,
    latency,
    requestFailureRatio: samples.length ? (samples.length - successful.length) / samples.length : null,
  };
}

export function inboundPacketDelta(previous, current) {
  if (!previous || !Number.isFinite(current.received) || !Number.isFinite(current.lost)
      || current.received < previous.received || current.lost < previous.lost) return null;
  const received = current.received - previous.received;
  const lost = current.lost - previous.lost;
  return received + lost > 0 ? {received, lost} : null;
}
