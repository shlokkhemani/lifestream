import { handleFrom, handleOf, type Handle, type MessagePart, type MessageParty, type MessagesAdapter, type SourceSelector } from "@lifestreamprotocol/core";
import type { Family, Given, Labels } from "../family.js";

export interface Networks {
  readonly products: readonly string[];
  of(network: string): MessagesAdapter | undefined;
  name(network: string): string | undefined;
}

export function networksOf(given: readonly Given<MessagesAdapter>[]): Networks {
  const byProduct = new Map(given.map((each) => [each.product, each]));
  const products = [...byProduct.keys()].sort();
  return { products, of: (network) => byProduct.get(network)?.adapter, name: (network) => byProduct.get(network)?.name };
}

export function networksIn(families: readonly Pick<Family, "name" | "adapters">[]): Networks {
  const family = families.find((each) => each.name === "messages");
  return networksOf((family?.adapters ?? []) as readonly Given<MessagesAdapter>[]);
}

export function isGroupChat(networks: Networks, network: string, chat: string): boolean {
  return networks.of(network)?.group(chat) === true;
}

export function chatMembers(networks: Networks, network: string, chat: string): readonly MessageParty[] {
  return networks.of(network)?.members(chat) ?? [];
}

export function spelledChat(networks: Networks, network: string, chat: string, labels: Labels): string {
  if (networks.of(network)?.chatShown === undefined) return chat;
  return labels.chat?.(network, chat)?.shown ?? chat;
}

export function resolveChat(networks: Networks, network: string, chat: string, labels: Labels): string {
  const adapter = networks.of(network);
  const spelled = spelledChat(networks, network, chat, labels);
  if (adapter?.shown === undefined) return spelled;
  return adapter.shown(spelled, () => labels.provider?.(spelled)?.aliases ?? []);
}

export function chatSpellings(networks: Networks, network: string, chat: string, labels: Labels): string[] {
  const adapter = networks.of(network);
  const aliases = adapter?.shown === undefined ? [] : labels.provider?.(chat)?.aliases ?? [];
  const spelled = adapter?.chatShown === undefined ? [] : labels.chat?.(network, chat)?.spelled ?? [];
  return [chat, ...aliases, ...spelled].filter((key, index, all) => all.indexOf(key) === index && resolveChat(networks, network, key, labels) === chat);
}

export function asking(networks: Networks, ask: NonNullable<MessagePart["ask"]>): SourceSelector {
  return { product: networks.products.filter((product) => networks.of(product)!.asks?.includes(ask) ?? true) };
}

export interface Naming {
  owner: readonly string[];
  title: string | null;
}

const ME: MessageParty = { id: "me", kind: "me" };

export function partnerOf(networks: Networks, network: string, chat: string): MessageParty | null {
  const adapter = networks.of(network);
  if (adapter === undefined || adapter.group(chat)) return null;
  const members = adapter.members(chat);
  return members.length === 1 ? members[0]! : null;
}

export function namingOf(networks: Networks, network: string, chat: string, labels: Labels): Naming {
  const partner = partnerOf(networks, network, chat);
  const ids = networks.of(network)?.labels?.ids;
  const title = partner === null ? undefined : labels.provider?.(partner.id, ids === "jid" ? undefined : network)?.name;
  return { owner: labels.owner?.(network) ?? [], title: title ?? null };
}

export function namedParty(networks: Networks, network: string, chat: string, said: { from: MessageParty }, naming: () => Naming): MessageParty {
  const { from } = said;
  if (from.kind !== "name") return from;
  const name = sameName(from.id);
  const partner = partnerOf(networks, network, chat);
  const { owner, title } = naming();
  if (partner !== null && title !== null && sameName(title) === name) return partner;
  if (owner.some((each) => sameName(each) === name)) return ME;
  return partner ?? from;
}

export function sameName(name: string): string {
  return name.normalize("NFC").trim();
}

export function partyHandle(network: string, party: MessageParty): Handle | null {
  if (party.kind === "me" || party.kind === "system" || party.kind === "name") return null;
  if (party.kind !== "network") return handleOf(party.id);
  return handleFrom("network", `${network}:${party.id}`) ?? handleOf(party.id);
}

export function partyWho(network: string, party: MessageParty): string | Handle | null {
  if (party.kind === "me" || party.kind === "system") return null;
  return party.kind === "network" ? partyHandle(network, party) : party.id;
}

export function labelWho(networks: Networks, network: string, id: string): string | Handle | null {
  const adapter = networks.of(network);
  if (adapter === undefined) return null;
  if (adapter.labels?.ids === "jid" || adapter.labelId !== undefined) return id;
  return adapter.group(id) ? null : partyWho(network, { id, kind: "network" });
}

export function labelIdOf(networks: Networks, network: string, handle: Handle): string | null {
  const adapter = networks.of(network);
  if (adapter === undefined) return null;
  if (adapter.labelId !== undefined) return adapter.labelId(handle);
  return handle.kind === "network" && handle.value.startsWith(`${network}:`) ? handle.value.slice(network.length + 1) : null;
}

export function providerUnit(networks: Networks, network: string, id: string): string {
  return networks.of(network)?.labels?.ids === "jid" ? `jid:${id}` : `${network}:${id}`;
}

export function providerHandle(networks: Networks, unit: string): Handle | null {
  const colon = unit.indexOf(":");
  const [network, id] = [unit.slice(0, colon), unit.slice(colon + 1)];
  const adapter = network === "jid" ? undefined : networks.of(network);
  const owners = network === "jid" ? networks.products.map((product) => networks.of(product)).filter((each) => each?.labels?.ids === "jid") : [adapter];
  if (owners.some((each) => each?.group(id) === true)) return null;
  if (adapter === undefined || adapter.labelId !== undefined) return handleOf(id);
  return handleFrom("network", unit);
}
