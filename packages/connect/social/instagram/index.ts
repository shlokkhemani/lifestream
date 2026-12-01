import type { Adapters, Connector, Reader } from "@lifestreamprotocol/connect/sdk";
import { metaMessages } from "../../shared/meta-messages.js";
import { metaSocial } from "../../shared/meta-social.js";
import { postedPhotos } from "../../shared/posted-photos.js";
import { instagram } from "./reader.js";
import { instagram as instagramConnector } from "./connector.js";

export { FILES, instagram } from "./reader.js";

export const contract = 3;
export const connectors: readonly Connector[] = [instagramConnector];
export const readers: Reader[] = [instagram];
export const adapters: Readonly<Record<string, Adapters>> = { instagram: { messages: metaMessages("Instagram"), photos: postedPhotos, social: metaSocial } };
