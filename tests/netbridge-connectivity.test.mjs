import {test} from "node:test";
import assert from "node:assert/strict";
import {assessConnectivity,inboundPacketDelta,mediaAdvice,mediaBitrate,summarizeProbes} from "../public/v3/netbridge-connectivity.js";
test("NetBridge maps SDK quality without raising VoiceBridge ceiling",()=>{
  assert.equal(mediaBitrate("excellent"),16000);
  assert.equal(mediaBitrate("good"),16000);
  assert.equal(mediaBitrate("poor"),10000);
  assert.equal(mediaAdvice("poor").mode,"low-data");
});
test("offline and unknown do not request bitrate changes",()=>{
  assert.equal(mediaBitrate("lost"),null);
  assert.equal(mediaBitrate("good",false),null);
  assert.equal(mediaBitrate("unknown"),null);
  assert.equal(mediaAdvice("lost").canInitiateCall,false);
});
test("NetBridge measured observation policy retained",()=>{
  assert.equal(assessConnectivity({online:true,type:"wifi",latencyMs:50}).mode,"wifi-first");
  assert.equal(assessConnectivity({online:true,type:"cellular",packetLossRatio:.3}).quality,"extreme");
  assert.throws(()=>assessConnectivity({online:true,type:"unknown",latencyMs:-1}));
});

test("fresh measured loss or RTT lowers the target and stale evidence falls back", () => {
  const highLoss = {at:1000,latencyMs:200,packetLossRatio:.12};
  assert.equal(mediaBitrate("excellent",true,highLoss,2000),10000);
  assert.equal(mediaBitrate("excellent",true,{...highLoss,latencyMs:480,packetLossRatio:0},2000),10000);
  assert.equal(mediaBitrate("excellent",true,highLoss,12000),16000);
  assert.equal(mediaBitrate("excellent",true,{...highLoss,packetLossRatio:undefined},2000),16000);
  assert.equal(mediaBitrate("lost",true,highLoss,2000),null);
  assert.equal(mediaBitrate("excellent",false,highLoss,2000),null);
  assert.equal(mediaBitrate("poor",true,{...highLoss,latencyMs:10,packetLossRatio:0},2000),10000);
  assert.equal(mediaBitrate("good",true,{...highLoss,packetLossRatio:0},2000),16000);
});

test("RTP loss uses packet deltas and ignores first, idle or reset samples", () => {
  const previous = {received:100,lost:5};
  assert.equal(inboundPacketDelta(null,previous),null);
  assert.equal(inboundPacketDelta(previous,previous),null);
  assert.equal(inboundPacketDelta(previous,{received:1,lost:0}),null);
  assert.deepEqual(inboundPacketDelta(previous,{received:108,lost:7}),{received:8,lost:2});
});

test("probe measures request failures independently of RTP loss and detects reachability recovery", () => {
  const history = [{ok:true,ms:210},{ok:false,ms:3000}];
  assert.deepEqual(summarizeProbes([]),{reachable:null,latency:null,requestFailureRatio:null});
  assert.deepEqual(summarizeProbes(history),{reachable:false,latency:210,requestFailureRatio:.5});
  assert.deepEqual(summarizeProbes([...history,{ok:true,ms:170}]),{reachable:true,latency:190,requestFailureRatio:1/3});
});
