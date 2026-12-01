# Instagram: `instagram:<handle>:export`

**Reads** Instagram's "Download your information" in JSON format: the person's posts, reels,
stories, reposts, saved posts, comments, likes, follows, profile and message threads, and the
pictures and videos they posted. The person hands it to the
Instagram import window (the Mac's, or the phone's **Choose from Files**), which feeds this source
on the upload lane; nothing polls it. Reader `instagram-export`. How a delivery holds the export, Meta's text
repair, message threads, media and refusals are [meta.md](../meta/meta.md).

The handle is the `Username` that `personal_information/personal_information/personal_information.json`
names, read at the home's look by the reader's `account` rule and checked again as it reads; a
delivery naming another is refused whole. The export states no time of its own: its records are
stated at the time the home took the file in.

The import kind is the connector's own `export`: a file is Instagram's when a member matches
`your_instagram_activity/**/*.json`, the profile file or `following.json`. A download in HTML
(`your_instagram_activity/**/*.html`) is refused whole: "This Instagram download is in HTML. Ask
Instagram again and choose JSON as the format."

## Kinds, keys, content, time

Paths are under the export's root; `A` is `your_instagram_activity`.

"The file name" is the base name of the first file the item names, else its stated key; both are
[meta.md, "Content, keys and time"](../meta/meta.md#content-keys-and-time).

| File | Kind | Key | Time |
|---|---|---|---|
| `A/media/posts.json` | `post` | the file name (`posts.json` states no id) | `timestamp` |
| `A/media/igtv_videos.json` (`ig_igtv_media`) | `post` | the file name | the earliest `creation_timestamp` of its `media` |
| `A/media/reels.json` (`ig_reels_media`) | `post` | the file name: a reel `posts.json` states again is one record | as above |
| `A/media/stories.json` (`ig_stories`) | `story` | the file name | `creation_timestamp` |
| `A/media/reposts.json` | `repost` | the reposted post's link, the one `href` it states; else the file name | `timestamp` |
| `A/saved/saved_posts.json` | `bookmark` | the saved post's link, as above; else the stated key | `timestamp` |
| `A/comments/post_comments_<n>.json` | `comment` | the stated key | the one `timestamp` its `string_map_data` states |
| `A/comments/reels_comments.json` (`comments_reels_comments`) | `comment` | the stated key | as above |
| `A/likes/liked_posts.json` | `like` | the post's link: the `href` of the one `label_values` entry stating one; else the stated key | `timestamp` |
| `A/story_interactions/story_likes.json` | `like` | the story's link, as above | `timestamp` |
| `connections/followers_and_following/following.json` (`relationships_following`) | `follow` | `title`, the handle followed; else the stated key | its first `string_list_data` entry's `timestamp` |
| the profile file | `profile` | the handle | none |
| `A/messages/<folder>/<thread>/message_<n>.json` | `chat`, `msg` | [meta.md, "Message threads"](../meta/meta.md#message-threads) | |
| `media/posts/`, `media/igtv/`, `media/reels/`, `media/stories/` | `img`, `img-file` | [meta.md, "Posted photos"](../meta/meta.md#posted-photos): these are the posted-media folders | |

The member in brackets is the one a file lists its items under; the others are a list, or, when
Meta has one item, the item itself (`story_likes.json`). The content is every member of the item:
`{type: "instagram.<kind>", ...item, blobs?}`. A message's photos are its blobs when the delivery
holds them; a post's, story's or reel's photo or video is its `img-file`'s blob, not the item's. A comment's `media_list_data`
names no file (`uri` is empty). A posted photo is an `img` and an `img-file` of the posts,
stories and reels in this table, never of a repost or a saved post.

## Not read

No kind or key rule names these, so they stay in the delivery and land no record:

- `A/media/posts_<n>.json` and `A/media/archived_posts.json`: the posts of `posts.json` again, in
  an older shape without their ids. `A/media/other_content.json`, `A/media/profile_photos.json`.
- `A/likes/liked_comments.json`: a comment liked names only its post's link, which every comment
  liked on that post shares.
- `connections/followers_and_following/followers_<n>.json` (who follows the person),
  `following_hashtags.json`, `pending_follow_requests.json`, `blocked_profiles.json`,
  `hide_story_from.json`, `removed_suggestions.json`.
- `A/threads/`: the person's Threads posts, which the Threads export holds; passed over, and
  never the root of a Threads export.
- `A/saved/` other than `saved_posts.json`, `A/story_interactions/` other than `story_likes.json` (polls, quizzes,
  questions, emoji sliders), `A/messages/your_chat_information.json`, `A/shopping/`,
  `A/monetization/`, and every folder beside `A`, `media` and `connections` but the profile
  file. `media/archived_posts/` and `media/other/` hold no posted photo.

## What the social family reads

**Adapter** `metaSocial` ([connect/shared/meta-social.ts](../../shared/meta-social.ts);
[social](../../../families/social/)), over `post`, `story`, `repost`, `comment`, `like` and
`bookmark`. It reads the product from the content's `type`, so Threads takes it as it is. It reads
Meta's English label words ("Caption", "Text", "Username", "Comment", "Media Owner"): an export
made in another language reads as an item with no words, whose line still prints.

- A `post` (a post, an IGTV video or a reel) is a **post**: its words the `Caption` label's value,
  else the first `title` of its `media`; its mentions each `@<handle>` its words name, a trailing
  full stop cut. A `story` is a **story**, its words its `title`. Their pictures are each `uri` they
  state that names an image or a video file, no web address, each named by its base name: the key
  of its `img` and `img-file` records. A reel's subtitles are no picture.
- A `repost` is a **repost** of the post its one `href` names, by the `Username` it states, its
  words the `Caption` or `Text` label's; it states no words of the owner's and no pictures.
- A `comment` is a **comment**: its words the `Comment` entry of its `string_map_data`, on a post
  of the `Media Owner` entry's handle; one naming no owner is a comment on a post.
- A `like` is a **like** of the post or story its `URL` label's `href` names (else its one
  `href`), by the `Username` it states, its words the liked post's `Caption`. A link through
  `/stories/` is a story. Likes are one count line a day, each found by search.
- A `bookmark` (a saved post) is a **bookmark** of the post its one `href` names, by the
  `Username` it states, its words its `Caption`: found by search, on no day.
- A `follow` lands and nothing reads it; a `profile`, `chat` and `msg` are the messages family's.

## What the messages family reads

**Adapter** `metaMessages("Instagram")` ([connect/shared/meta-messages.ts](../../shared/meta-messages.ts);
[messages](../../../families/messages/)), over `msg`, with `chat` and `profile` as its labels:
Instagram's direct messages are chats beside WhatsApp and iMessage. It reads the product from the
content's `type`, so Facebook can take it as it is.

- A message is spelled by its thread's number alone. The thread's `chat` record decides its shape
  (`chatShown`): `participants` of two make it one-to-one, shown by its number; any other is a
  group, shown as `g<number>`. The newest `chat` record speaks for every message of the thread, so
  one thread is one chat whatever a later export lists. A one-to-one chat's member is its **thread
  party**, `thread-<number>`, named by the thread's `title` and shown on People as "Instagram chat"
  until the owner merges it into a contact. A group names none by its spelling, and is named by its
  `title`.
- A sender is the display name the message states (`sender_name`), a party of kind `name`; who that
  is, the owner, the thread party or no one, the family reads at render (the messages family's
  "Named parties"). The owner's names are the `profile`'s `Name` and `Username` values and, from
  each one-to-one `chat` record, the participant who is not the title.
- Its words are `content`, else a shared post's `share_text`. Its parts: each of `photos` a
  `photo` (its caption asked), each of `videos` a `video`, `gifs` a `GIF`, `audio_files` a
  `voice note` (its transcript asked), each with its blob when the delivery holds its file, and a
  `share` a `shared post: <link>`. A message `is_unsent` is withdrawn. Its `reactions` are no
  message. The faces labeler reads its photos with no sender: a display name is no handle.
- The stream's **Photo descriptions** work (`photos`) captions these photos too, and its **Voice
  note transcripts** work (`voice`) writes out its voice notes.

## What the photos family reads

**Adapter** `postedPhotos` ([connect/shared/posted-photos.ts](../../shared/posted-photos.ts);
[photos](../../../families/photos/)), over `img` and `img-file`: a picture of an own post, story
or reel whose file is held is a photo of the day it was posted, joined by the name both records
are keyed by, whichever delivery lands first. A video is a video by its file's media type. A post
places nobody, and a picture is placed when it was posted, not when it was taken. The Instagram
stream's **Photo descriptions** work (`photos`) captions these photos and its direct messages' photos.

## Known limits

- Meta writes its labels ("Caption", "Comment", "Media Owner") in the export's language. The
  adapters read the English words: an export made in another language prints a comment or a liked
  post's caption with no words, and its line still prints. Keys never read a label.
- A posted photo is placed at the time it was posted, not taken.
- A group thread that dropped to two participants is shown as one-to-one, its older messages too:
  a member who left prints as the thread party.
- A DM partner is named by their display name, and joined to a contact only by the owner's merge.
- A group member who shares the owner's display name prints as the owner.
- Until a split export's profile or one of its one-to-one threads lands, the owner's group messages
  print as received, as do messages sent under a display name neither lists; their arrival renders
  those days and their search text again.
- A DM's photo whose file is in another zip of the export stays a name on its line: a DM's files
  are found only in their thread's delivery.
- Two messages of one thread at the same millisecond with the same text, or both with none, are one
  message.
- An item restated under a renamed handle shows once on days, but search finds each copy.
- Two Instagram accounts with the same item (both liked one post) show it once.
- Follows land and nothing reads them.
