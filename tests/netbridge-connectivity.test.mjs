import {test} from "node:test";
import assert from "node:assert/strict";
import {assessConnectivity,mediaAdvice,mediaBitrate} from "../public/v3/netbridge-connectivity.js";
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
