import { works, type Connector } from "@lifestreamprotocol/connect/sdk";

export const audio = {
  id: "audio", product: "audio", name: "Call recordings", vendor: "lifestream", type: "voice", icon: "audio", noun: ["recording", "recordings"], counts: ["mic-recording"],
  gives: "Both sides of your calls and meetings.",
  records: "Both sides of your calls and meetings, recorded while an app uses the mic.",
  sources: [{ id: "audio:local:<unit>", read: "audio-recording", arrives: "mac" }],
  mac: { grants: ["microphone", "systemAudio"], sensor: true },
  processing: { transcripts: works.CALL_TRANSCRIPTS, summaries: works.CALL_SUMMARIES },
} satisfies Connector;
