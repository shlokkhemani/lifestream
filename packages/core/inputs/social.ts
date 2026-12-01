import type { Adapter, InputRecord } from "./adapter.js";

/** What the owner did on a network: a reel is a post, and a reply is a post that answers another. */
export type SocialAct =
  /** The owner posted, a reel or a video among them, which a day prints at its time. */
  | "post"
  /** The owner posted a story, which a day prints at its time. */
  | "story"
  /** The owner shared another's post as their own, which a day prints at its time. */
  | "repost"
  /** The owner posted in answer to another's post, which a day prints at its time. */
  | "reply"
  /** The owner commented on a post, which a day prints at its time. */
  | "comment"
  /** The owner liked a post or a story, which a day counts and search finds. */
  | "like"
  /** The owner saved a post, which search finds and no day prints. */
  | "bookmark";

/** The post an item acts on, as the network states it. */
export interface SocialTarget {
  /** The handle of the target's author as the network spells it, with no `@`. */
  author?: string;
  /** The address of the target's page. */
  link?: string;
  /** The target's words, where the network states them. */
  text?: string;
  /** Whether the target is a post or a story. */
  what?: "post" | "story";
}

/** One picture or video file an item states. */
export interface SocialPicture {
  /** The base name of the file, the key of the item's `img` and `img-file` records. */
  name: string;
  /** The file is a video. */
  video: boolean;
}

/** One thing the owner did on a network that is not a chat, placed at its record's own time. */
export interface SocialItem {
  /** Which thing the owner did. */
  act: SocialAct;
  /** The owner's own words, or null when the item states none. */
  text: string | null;
  /** The post the item acts on, or null for an item that acts on none. */
  on: SocialTarget | null;
  /** The handles the item mentions, as the network spells them, with no `@`. */
  mentions: readonly string[];
  /** The picture and video files the item states, held or not. */
  pictures: readonly SocialPicture[];
  /** The address of the item's own page, or null when the network states none. */
  link: string | null;
  /** The network says the owner has deleted the item since. */
  deleted: boolean;
}

/** How a network's records become the owner's posts, stories, reposts, replies, comments, likes and bookmarks. */
export interface SocialAdapter extends Adapter {
  /** One record read as its item, or null for one that is no item. */
  item(record: InputRecord): SocialItem | null;
}
