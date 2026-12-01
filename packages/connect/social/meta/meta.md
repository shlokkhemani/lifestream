# Meta's downloads: what Instagram, Facebook and Threads share

Meta's "Download your information", in JSON format, read by three connectors:
[instagram](../instagram/instagram.md) (`instagram-export`),
[facebook](../facebook/facebook.md) (`facebook-export`) and
[threads](../threads/threads.md) (`threads-export`). Each names the files it reads; what
all do is `shared/meta-export.ts`, and is this page.

## What a delivery holds

A download arrives on the upload lane as its ZIP, or as its members extracted at their paths in
the archive (the drop folder's `files/<folder>/…`). The export's **root** is found by its marker
files: a file in the product's activity folder (`your_instagram_activity/`,
`your_facebook_activity/`; Threads has none, so a download unzipped into a folder named `threads`
still reads), its profile file, a file its provider's page reads, or a file in one of its posted-media folders. A posted-media file marks a root only in a ZIP
(or the delivery's own files) that holds no JSON, or that a marker of the product's own JSON marks
too: Instagram and Threads both post into `media/posts/`, and their JSON says whose a download is,
so neither reads the other's; a part of a split export holding media alone is read as the product
it was handed to. The root is the folder that holds the marker at that path, and is
never inside a `your_*_activity` folder: Instagram's own `your_instagram_activity/threads/`
is no Threads export. Every path below is under the root. A ZIP is read when it holds a marker.
One delivery is one profile's export, or one part of it: Meta splits a large export over several
zips, and only one holds the profile file.

- A delivery holding no marker holds no export of that product and yields no row.
- The same path held twice (a ZIP and its extraction, two copies) refuses the delivery.
- Two roots in the delivery's files, or in one ZIP, are two exports: refused.

## The account

The source is `<product>:<account>:export`, and the account must be one the export's profile
file names (each provider's page says which). The import window reads the account from the
profile file (the reader's `account` rule), and asks the person whose it is when the file holds
none. A delivery whose profile file names another account is refused whole, naming both, so
nothing is filed under the wrong person. A part without the profile file is read under the
account of its import, which the home decided; one that is no import (no `import` fact) is
refused: its account cannot be checked.

Each part is its own import and its own delivery: a part that names no account is asked of
apart, and a `uri` naming a file in another part stays a name. Meta's export states no time of
its own, so each part is stated at the time the home took it in.

## Meta's text

Meta writes text as its UTF-8 bytes, each spelled as the Latin-1 character of that byte
(`Ã©` for `é`). Every string of an item, member names too, is repaired where the repair check
passes: no character is past U+00FF and the bytes are valid UTF-8. Any other string is kept as
stated. The delivery keeps Meta's bytes either way.

## Content, keys and time

- Each item is one row, every member copied: `{type: "<product>.<kind>", ...the item, blobs?}`.
- An item's key is its own name where the provider's page gives one (Meta's id, the link of what
  was liked, the account followed, a post's first file); an item with none, or missing it, takes
  its **stated key** (`statedKey`): the fingerprint (`shared/fingerprint.ts`) of its time and the
  sorted values it states, on the repaired item. It leaves out every member name, the value of
  every member named `label`, the `title` of an object that holds a `dict` group, and every empty
  string and `null`: Meta writes those words in the export's language and renames them between
  versions, and adds labels that state nothing. Meta writes some items twice, whole, and two
  files may state one item (a reel in `reels.json` and `posts.json`): one record stated twice.
- A **file name** key (`firstFile`) is the base name of the first `uri` an item states, in
  document order, that is no web address (`10000000000000001_n.jpg`): Meta's id for the media,
  the same in every export of it. A **link** key (`soleLink`) is the one `href` an item states at
  any depth; an item stating none, or two, has none.
- Time is the item's own, read through `instant`: Unix seconds (`unix-s`) for an item, Unix
  milliseconds (`unix-ms`) for a message. A time that is not a positive integer (none, Meta's
  `0`) states none; the content keeps it.
- Nothing is ever `gone`: an item a later download lacks stays.

## Message threads

Each thread is a folder `<activity>/messages/<folder>/<thread>/` of parts `message_<n>.json`,
whatever the folder (`inbox`, `message_requests`, `archived_threads`, `filtered_threads`,
`e2ee_cutover`). Each part is read whole. Instagram and Facebook name their messages folder, so
they declare `chat` and `msg`; Threads names none, and declares neither.

| Kind | Key | Content | Time |
|---|---|---|---|
| `chat` | the thread's number: the digits its `thread_path` ends in (`inbox/person_1234567890` is `1234567890`), the whole `thread_path` when it ends in none | every member of the first part but `messages` | none |
| `msg` | `fingerprint({thread, time_ms, text})`: the thread's number, `timestamp_ms`, `content`, each left out when the message states none | `{thread_path, ...every member of the message}` | `timestamp_ms` |

A thread keeps its keys when Meta moves it to another folder (a request accepted, a thread
archived); its `thread_path` is a new version of its chat and of each message. A message keeps
its key when its sender renames themselves between two exports: the sender is no part of it.
Two messages of one thread at the same millisecond with the same text, or both with none, are
one record.

## The profile

A product whose page says so lands its profile file as one `profile` record, keyed by the
source's account, its content `{type: "<product>.profile", ...the profile, blobs?}`, repaired as
every Meta string is, with no time. A part of a split export without the profile lands none.

## Posted photos

A product whose page names its posted-media folders lands each picture or video of the person's
own posts as two records of one key, the file's base name, so a post whose JSON is in one zip and
whose files are in another joins them, in either order:

| Kind | From | Content | Time |
|---|---|---|---|
| `img` | each `uri` in a posted-media folder that an own post, story or reel states, once per item | `{type: "<product>.img", uri}`, no blob | the `creation_timestamp` of the object stating the `uri`, else the item's |
| `img-file` | each image or video file the delivery holds in a posted-media folder | `{type: "<product>.img-file", file, blobs}`, its one file | none |

A file whose media type is no image or video (a reel's subtitles) is neither. A repost or a saved
post lands no `img`; a file no own post states has an `img-file` and no `img`.

## Media

Every `uri` an item states, at any depth, that names a member of the export is a file of the
record: `blobs` lists each once, as `{hash, bytes, media_type, role: "attachment", file}`, `file`
the `uri`. A file an own post, story or reel states in a posted-media folder is its `img-file`'s
alone, never the item's: erasing the photo takes its bytes. A ZIP member is stored, never read whole (`shared/members.ts` `stored`): hashed in
chunks as it is read, its `hash` the SHA-256 of its bytes, and handed to the home by stream with
the row (`ReaderOutput.streamed`), of any size; an extracted member is the delivery's own file. A `uri` the export does not hold (a web
address, an empty one, a file Meta left out) stays a name.

## Refused

Each part alone, named in the run's refusals (a row of kind `file`), while the rest lands. A file
that is not UTF-8 JSON, or that lists its items under a member naming another or holds a second
one, by its path; a list that is not closed keeps the items before the break. An item that is not
an object, states a `type` or `blobs` member, states a time past the years `instant` reads, or
names a ZIP member whose bytes cannot be read, by its place (`<file>[<index>]`). A thread's part that states no
`thread_path` or `messages` list, by its path; a message that is not an object or states a `type`,
`blobs` or `thread_path` member, by its place (`<part> messages[<index>]`). A
profile that states a `type` or `blobs` member, by its path. A ZIP that cannot be
read, or a file named `.zip` that is no zip, by its path. The delivery, whole, only for what is above: a path held twice, two exports,
another account's profile, no profile file outside an import. A row alone, counted, when its content breaks the guard: an item stating nothing; a
message whose `timestamp_ms` is not an integer, or whose `sender_name` or `content` is not text;
a chat whose `participants` is not a list of objects; an `img` with no `uri`; an
`img-file` that is not one file and its one blob.

A file is read one item at a time, whatever its size (a top-level list, or the list one member
holds); a message thread's part, a profile, and a file that is one item are read whole, up to
64 MiB.
