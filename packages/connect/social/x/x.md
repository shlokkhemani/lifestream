# X's archive: `x:<account id>:export`

**Reads** X's (Twitter's) "Download an archive of your data": the posts, the deleted posts X
still keeps, the likes and the direct messages, with the media files the archive holds for
each. A delivery holds the archive's ZIP, or its members extracted at their paths in the
archive under any prefix. The person hands it to the X import window (the Mac's, or
the phone's **Choose from Files**), which feeds this source on the upload lane; nothing polls it.
Reader `x-archive`.

The archive is the folder holding `data/manifest.js`; a delivery holding none yields no row.
Its `data/account.js` must name the source's account id: an archive of another account is
refused whole, naming both.

The import kind is the connector's own `export`: a file is X's when a member matches
`data/manifest.js`, `data/account.js`, or one of the data files the table reads. At the home's
look, the reader's `account` rule reads `accountId` from `data/account.js`, and `states` reads
the archive's time from `data/manifest.js`'s `archiveInfo.generationDate`, which every record of
the archive is stated at. An archive missing either file is refused whole in the person's words:
"This X archive is missing data/account.js, so whose it is can't be checked. Download the archive
from X again." Each data file is JavaScript, `window.YTD.<name>.part<n> = [ … ]`,
`<name>` the file's name with `-` spelled `_`. A data file may be split over `<file>.js`,
`<file>-part1.js`, …; every part is read, each checked to name its file and part, and its array
after the first `=` is read one element at a time.

| Kind | Read from | Key | Content | Time |
|---|---|---|---|---|
| `post` | `tweets.js`, `deleted-tweets.js` | the post's `id_str` | `{type: "x.post", tweet: {…every member X states}}`; its files are its `img-file`s' | `created_at` (`Tue Sep 01 08:00:00 +0000 2026`, UTC, to the second; no offset stated) |
| `like` | `like.js` | the liked post's `tweetId` | `{type: "x.like", like: {tweetId, fullText?, expandedUrl?}}` | none: X states no time for a like |
| `msg` | `direct-messages.js`, `direct-messages-group.js` | the message's `id` | `{type: "x.msg", conversationId, messageCreate: {…}, blobs?}`, or `welcomeMessageCreate` (a business account's welcome message) in its place | `createdAt`, UTC, to the millisecond |
| `img` | each picture an own post of `tweets.js` or `deleted-tweets.js` states, never a repost's | the picture's name, `<id_str>-<base name>` | `{type: "x.img", uri}`, `uri` the picture's URL; no blob | its post's `created_at` |
| `img-file` | each file of `tweets_media/` and `deleted_tweets_media/` | its name in the folder, `<id_str>-<base name>` | `{type: "x.img-file", file, blobs: [one]}`, `file` its path under `data/` | none: the file states no time |

- Each element is kept whole, under the member X states it in (`tweet`, `like`,
  `messageCreate`). A message adds its conversation's `conversationId`, the one member of the
  conversation it is in; a group conversation's id is a number, a one-to-one's
  `<user id>-<user id>`. The time string stays in the content.
- A deleted post is a `post` whose `tweet` states `deleted_at`. A post an earlier archive
  stated live and a later one states deleted changes to the version with `deleted_at`; nothing
  is ever `gone`, and a post a later archive lacks stays as it was.
- One conversation is held in memory while its messages are read; a data file of any size
  costs one element (a post, a like, a conversation).

## Media

A post's or message's media files are the files of its media folder named `<its id>-…`:
`tweets_media/` for `tweets.js`, `deleted_tweets_media/` for `deleted-tweets.js`,
`direct_messages_media/` and `direct_messages_group_media/` for the messages. A post's file is
its `img-file`'s blob alone, so erasing the photo takes its bytes. A message's becomes a
blob of the record, listed once in name order as `{hash, bytes, media_type, role: "attachment",
file}`, `file` its name in the folder. An extracted file is the delivery's own file. A ZIP
member is stored, never read whole (`shared/members.ts` `stored`): hashed in chunks as it is read,
its `hash` the SHA-256 of its bytes, and handed to the home by stream with the row
(`ReaderOutput.streamed`), of any size. A post or message whose media the archive does not hold keeps its media URLs and
lists no blob.

A post's picture is also two records of their own, for the photos family: an `img` from the post,
named as its social adapter names the post's picture (`pictures.ts` `postPictures`, the one rule
for both), and an `img-file` from the file in the post's media folder, its blob listed as a post's
is. The file's name carries the post's id and X's id for the media, the same in every archive of
it. A picture whose file the archive lacks is an `img` alone, and a file no own post states (a
repost's, should X file one there) an `img-file` alone: neither is a photo until its other half
lands.

## Not read

What the table cannot name stays in the delivery, landing no record: `tweet-headers.js`,
`deleted-tweet-headers.js`, `direct-message-headers.js` and `direct-message-group-headers.js`
(the ids and times of items the full files state); a conversation's `participantsJoin`,
`participantsLeave` and `joinConversation` members; `note-tweet.js` (a long post's full text,
keyed by its own id, not the post's); `message-event.js` (X's encrypted chat); `article.js`;
`grok-chat-item.js` and `grok_chat_media/`; `follower.js`, `following.js`, `block.js`,
`mute.js`, the lists; the profile, the account's settings, devices, logins and ads files.
`data/account.js` and `data/manifest.js` are read only to find and check the archive. The
archive states no bookmarks, so no row is a `bookmark`.

## Refused

The delivery, whole, when the source is not `x:<account id>:export`; `data/account.js` is
missing, does not state one `accountId`, or names another account; or the delivery holds two
archives (a ZIP and its extraction together). Otherwise each part alone, named in the run's
refusals (a row of kind `file`), while the rest lands. A data file that does not begin
`window.YTD.<its name>.part<its part> =`, or is not UTF-8 JSON, by its path; an array that is not
closed keeps the elements before the break. A post's or like's element that is not `{tweet: {…}}`
or `{like: {…}}`, a post with no `id_str` of digits or a `created_at` that is no instant, a like
with no `tweetId` of digits, a conversation that is not `{dmConversation: {conversationId,
messages: […]}}`, or an element stating a `type` or `blobs` member of its own, by its place; a
message with no `id` of digits or a `createdAt` that is no RFC 3339 instant, or stating a `type`,
`blobs` or `conversationId` member, by its place in its conversation. A posted-media file that
cannot be read, by its path. A ZIP that cannot be read,
or a file named `.zip` that is no zip, by its path. A row alone, counted, when its content breaks the guard:
a post's `full_text` or `deleted_at` not a string, its `entities` or `extended_entities` not an
object; a like's `fullText` or `expandedUrl` not a string; a message's `senderId` or `text` not
a string, its `mediaUrls` not a list of strings; an `img` other than `{type, uri}`; an `img-file`
other than `{type, file, blobs}` listing one blob. A member X adds later is kept as it is.

## What the social family reads

**Adapter** `xSocial` (adapter-social.ts; [social](../../../families/social/)), over `post` and
`like`:

- A `post` whose `full_text` begins `RT @<handle>:` is a **repost** of that handle's post, its
  words after the colon the target's; it states no words of the owner's and no pictures. One
  stating `in_reply_to_status_id_str` or `in_reply_to_screen_name` is a **reply** to that author's
  post (`https://x.com/<author>/status/<id>`), its leading `@` mentions cut from its words. Any
  other is a **post**. One stating `deleted_at` is deleted since.
- A post's words are its `full_text` with each media `url` (X's `t.co` link to its own picture) cut,
  each other `t.co` link replaced by its `expanded_url`, and X's `&amp;`, `&lt;` and `&gt;` read
  back. Its mentions are `entities.user_mentions[].screen_name`; its link
  `https://x.com/i/web/status/<id_str>`.
- Its pictures are `extended_entities.media` (else `entities.media`), each named as the archive
  names its file: `<id_str>-<base name>`, a photo's base name from `media_url_https`, a video's or
  GIF's from its highest-bitrate `video/mp4` variant, the query cut. That name is the key of the
  photo's `img` and `img-file` records.
- A `like` is a **like** of the post `tweetId`, its words `fullText`, its link `expandedUrl`. X
  states neither its time nor the liked post's author, so a like is on no day and found by its
  words alone.

## What the photos family reads

**Adapter** `postedPhotos` ([connect/shared/posted-photos.ts](../../shared/posted-photos.ts);
[photos](../../../families/photos/)), over `img` and `img-file`: an own post's picture
whose file is held is a photo of the day it was posted, joined by the name both records are keyed
by, whichever lands first. A video is a video by its file's media type. A post places nobody, and a
picture is placed when it was posted, not when it was taken. The X stream's one **Photo
descriptions** work (`photos`) captions these photos and the photos in direct messages alike.

## What the messages family reads

**Adapter** `xMessages` (adapter-messages.ts; [messages](../../../families/messages/)),
over `msg`, X a network beside WhatsApp and iMessage:

- The owner is the source's account (`owner: "account"`): a message whose `senderId` is the
  account is the owner's, any other its sender's, the handle `x:<user id>`.
- A one-to-one conversation (`<user id>-<user id>`) is spelled by the partner's user id, the one
  that is not the account; a group's by `g<conversationId>`. A one-to-one chat's member is its
  partner; a group names none by its spelling. A one-to-one conversation that does not hold the
  account is no chat line.
- A `welcomeMessageCreate` reads as its sender's message, as a `messageCreate` does.
- Its words are `text` with each `t.co` link X lists in `urls` replaced by its `expanded`, and X's
  own link to the message's media cut: one listed as `…/messages/media/…`, or the last `t.co` link
  of a message that carries media. A message whose words were only that link has none.
- Its parts are its `mediaUrls` in order, each joined to its blob by the file name
  `<id>-<base name>`: an image a `photo` (its caption asked), a video or GIF a `video`. A media URL
  the archive holds no file for is a part with no blob. A photo a partner sent in a one-to-one chat
  tells the faces labeler who sent it.
- A message whose `editHistory` lists an edit is edited. No message reads as a reply, a
  forward or unsent, and its `reactions` are no message.
- X's archive names nobody: a partner is a People candidate spelled `x:<user id>`, shown on People
  as `X user …<last five digits>` until the owner names them or merges them into a contact. A day
  prints the user id.
