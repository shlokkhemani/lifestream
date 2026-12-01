import { upload } from "@lifestreamprotocol/connect";
import type { Registry, RegistryHome } from "../registry.js";
import { connectors, families, feedersOf } from "../registry-home.js";
import type { Settings } from "../settings.js";
import { releaseFolder } from "./fed.js";

const READ = new Set(["social", "messages", "photos", "labels"]);

export default function registry(settings?: Settings, home?: RegistryHome): Registry {
  const declared = connectors();
  return {
    connectors: declared,
    readers: [...upload.readers, ...releaseFolder("social/instagram").readers, ...releaseFolder("social/x").readers, ...releaseFolder("social/threads").readers],
    feeders: feedersOf(declared),
    families: settings === undefined || home === undefined ? [] : families(settings, home.root).filter((family) => READ.has(family.name)),
  };
}
