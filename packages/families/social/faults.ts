import type { SocialAdapter, SocialItem } from "@lifestreamprotocol/core";
import type { Stated } from "../family.js";
import { itemFaults } from "./family.js";

export function socialFaults({ member, value }: Stated<SocialAdapter>): string[] {
  return member !== "item" || value === null || typeof value !== "object" ? [] : itemFaults(value as SocialItem);
}
