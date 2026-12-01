import type { Adapters, Connector, Reader } from "@lifestreamprotocol/connect/sdk";
import { metaSocial } from "../../shared/meta-social.js";
import { postedPhotos } from "../../shared/posted-photos.js";
import { threads } from "./reader.js";
import { threads as threadsConnector } from "./connector.js";

export { FILES, threads } from "./reader.js";

export const contract = 3;
export const connectors: readonly Connector[] = [threadsConnector];
export const readers: Reader[] = [threads];
export const adapters: Readonly<Record<string, Adapters>> = { threads: { photos: postedPhotos, social: { ...metaSocial, kinds: ["post", "like"] } } };
