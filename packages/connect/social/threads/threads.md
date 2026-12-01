# Threads: `threads:<handle>:export`

**Reads** Threads' "Download your information" in JSON format: the person's threads and replies,
the threads they liked, and the pictures and videos they posted. The person hands it to the Threads
import window, which feeds this source on the upload lane; nothing polls it. Reader
`threads-export`. How a delivery holds the export, Meta's text repair, media and refusals are
[meta.md](../meta/meta.md).

The handle is the `Username` that `threads/personal_information.json` names
(`text_post_app_text_post_app_profile`), read at the home's look by the reader's `account` rule and
checked again as it reads; a delivery naming another is refused whole. The profile lands no record.
The export states no time of its own: its records are stated at the time the home took the file in.

The import kind is the connector's own `export`: a file is Threads' when a member matches
`threads/threads_and_replies.json`, `threads/liked_threads.json` or the profile file. A download in
HTML (those three as `.html`) is refused whole: "This Threads download is in HTML. Ask Threads again
and choose JSON as the format." Instagram's own download holds a `your_instagram_activity/threads/`
folder its patterns also name; it claims more of that download's members, so the download is
Instagram's: handed to Threads, it is refused whole ("This file belongs to Instagram: drop it
there."), and this reader finds no Threads root in it.

## Kinds, keys, content, time

Paths are under the export's root, the folder holding `threads/threads_and_replies.json`,
`threads/liked_threads.json` or the profile file; no other path marks it, so a download unzipped
into a folder named `threads` is read at that folder.

| File | Kind | Key | Time |
|---|---|---|---|
| `threads/threads_and_replies.json` (`text_post_app_text_posts`) | `post` | the base name of the first file its `media` names; else the stated key ([meta.md](../meta/meta.md#content-keys-and-time)) | the earliest `creation_timestamp` of its `media` |
| `threads/liked_threads.json` (`text_post_app_media_likes`) | `like` | the liked thread's link, the one `href` it states; else the stated key | its first `string_list_data` entry's `timestamp` |
| `media/posts/` | `img`, `img-file` | [meta.md, "Posted photos"](../meta/meta.md#posted-photos): the posted-media folder | |

The member in brackets is the one a file lists its items under. The content is every member of the
item: `{type: "threads.<kind>", ...item, blobs?}`. A thread and a reply are both a `post`; a reply
says so in its `media`'s `text_app_post.is_reply`. A thread with no picture still states one
`media` entry, whose `title` is its words. A photo or video the post names is its `img-file`'s
blob, not the post's.

A file under `media/posts/` with no extension (Threads writes one for a thread with no picture) is
no posted photo: a picture or video is known by its name's extension, as every Meta file is, so it
lands no `img` or `img-file`, and is its post's blob as `application/octet-stream`.

## Not read

No kind or key rule names these, so they stay in the delivery and land no record:

- `messages/inbox/`: the one message thread a Threads download holds is an Instagram thread, which
  Instagram's download carries; no `chat` or `msg`.
- `threads/following.json`, `threads/followers.json`, `threads/blocked_profiles.json`,
  `threads/pending_follow_requests.json`, `threads/recent_follow_requests.json`: no `follow`.
- `threads/personal_information.json` as a record: no `profile`; it names the account alone.
- `threads/interest_feeds_on_threads.json`, `media/other/`, `settings/`, `ads_information/`,
  `login_and_profile_creation/`.

## What the social family reads

**Adapter** `metaSocial` ([connect/shared/meta-social.ts](../../shared/meta-social.ts);
[social](../../../families/social/)), over `post` and `like`.

- A `post` is a **post**: its words the first `title` of its `media`; its mentions each `@<handle>`
  its words name. Its pictures are each `uri` it states that names an image or a video file, each
  named by its base name: the key of its `img` and `img-file` records. A day prints it at its time,
  "Threads · Posted: …".
- A `like` is a **like** of the thread its one `href` names, by the handle its `title` states. Likes
  are one count line a day, "Liked N posts", each found by search.

## What the photos family reads

**Adapter** `postedPhotos` ([connect/shared/posted-photos.ts](../../shared/posted-photos.ts);
[photos](../../../families/photos/)), over `img` and `img-file`: a picture of an own thread whose
file is held is a photo of the day it was posted, joined by the name both records are keyed by. A
video is a video by its file's media type. The Threads stream's one **Photo descriptions** work
(`photos`) captions these photos.
