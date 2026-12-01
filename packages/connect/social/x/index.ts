import type { Adapters, Connector, Reader } from "@lifestreamprotocol/connect/sdk";
import { postedPhotos } from "../../shared/posted-photos.js";
import { xMessages } from "./adapter-messages.js";
import { xSocial } from "./adapter-social.js";
import { xArchive } from "./reader.js";
import { x } from "./connector.js";

export { FILES, IMG, IMG_FILE, LIKE, MESSAGES, MSG, POST, xArchive } from "./reader.js";

export const contract = 3;
export const connectors: readonly Connector[] = [x];
export const readers: Reader[] = [xArchive];
export const adapters: Readonly<Record<string, Adapters>> = { x: { messages: xMessages, photos: postedPhotos, social: xSocial } };
