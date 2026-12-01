import { isObject, type Json, type JsonObject } from "@lifestreamprotocol/connect/sdk";
import * as metaExport from "../../shared/meta-export.js";

const { firstFile, metaConnector, soleLink } = metaExport;
type ItemFile = metaExport.ItemFile;

export const PROFILE = "threads/personal_information.json";
export const POSTED = ["media/posts/"];

export const FILES: readonly ItemFile[] = [
  { path: /^threads\/threads_and_replies\.json$/u, kind: "post", under: "text_post_app_text_posts", key: firstFile, time: earliestMedia, posted: true },
  { path: /^threads\/liked_threads\.json$/u, kind: "like", under: "text_post_app_media_likes", key: soleLink, time: listedTime },
];

export const threads = metaConnector({
  product: "threads", title: "Threads", name: "threads-export", profile: PROFILE, accounts: usernames, files: FILES, posted: POSTED, profiled: false,
});

function usernames(profile: JsonObject): string[] {
  const profiles = Array.isArray(profile.text_post_app_text_post_app_profile) ? profile.text_post_app_text_post_app_profile : [];
  return profiles.flatMap((each) => {
    const username = isObject(each) && isObject(each.string_map_data) ? each.string_map_data.Username : undefined;
    return isObject(username) && typeof username.value === "string" && username.value !== "" ? [username.value] : [];
  });
}

function earliestMedia(item: JsonObject): Json | undefined {
  const times = (Array.isArray(item.media) ? item.media : []).flatMap((media) => (isObject(media) && typeof media.creation_timestamp === "number" ? [media.creation_timestamp] : []));
  return times.length === 0 ? undefined : Math.min(...times);
}

function listedTime(item: JsonObject): Json | undefined {
  const first = Array.isArray(item.string_list_data) ? item.string_list_data[0] : undefined;
  return isObject(first) ? first.timestamp : undefined;
}
