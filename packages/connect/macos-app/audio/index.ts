import type { Adapters, Connector, Reader } from "@lifestreamprotocol/connect/sdk";
import { audioCallAudio } from "./adapter.js";
import { audioRecordings } from "./reader.js";
import { audio } from "./connector.js";

export const contract = 3;
export const connectors: readonly Connector[] = [audio];
export const readers: Reader[] = [audioRecordings];
export const adapters: Readonly<Record<string, Adapters>> = { audio: { callaudio: audioCallAudio } };
