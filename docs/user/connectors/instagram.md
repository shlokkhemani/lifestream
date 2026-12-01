# Instagram

The Instagram connector brings what you did on Instagram into Lifestream: your posts, stories and
reels with their photos, your comments and likes, and your direct messages. It comes from the export
Instagram makes when you ask for your information, which you hand to Lifestream on your Mac or
iPhone.

## What it brings in

- Your posts, reels and stories, with the photos and videos you posted.
- The posts you reposted, and the posts you saved.
- Your comments, and the posts and stories you liked.
- Your direct messages, with their photos, videos and voice notes.
- Who you follow. Lifestream keeps this, but shows it nowhere.

It does not bring in your Threads posts, even when Instagram's export holds them. The
[Threads](./threads.md) connector brings those in from the Threads export.

Each export holds your past back to the start of the date range you chose. A later export adds only
what is new: a post or a message that both exports hold is kept once.

## Before you start

- Lifestream on your Mac, or the iPhone app.
- The Instagram account you want, to ask Instagram for your information.

## Add Instagram

1. Open **Connectors**, then **Instagram** under **Imports**.
2. Follow the window's steps:
   - **Ask Instagram**: in Accounts Center, open **Your information and permissions** › **Export
     your information** › **Create export**, and choose your Instagram profile.
   - **Choose JSON**: choose **Export to device**, then **All available information**, date range
     **All time**, format **JSON** and media quality **High**, and start the export.
   - **Wait for the email**: when Instagram emails you, download every zip of the export.
3. Drop every zip on the window, or click **Choose file…** and choose them.

Instagram takes minutes to a few days to make the export. Instagram may split a large export into
several zips. Hand over all of them, in any order. Only one zip names your profile, so for each of the
others Lifestream asks **Whose Instagram is this?**

[Bring in your past from an export](../imports.md) says each step, and what the window says as the
export comes in. Instagram is then connected, and its window has an **Instagram** row under
**Comes from**.

## Where it shows up

- **Timeline** shows each post, story, repost and comment as a line at its time, such as
  "Instagram · Posted: "Sunday market haul" (3 photos)" or "Commented on Person B's post: "So good"".
  Your likes are one line a day under **No time stated**, such as "Liked 4 posts and 2 stories".
  The photos and videos you posted are among the day's photos, at the time you posted them.
- **Timeline** also shows each chat as a conversation, as it shows your WhatsApp chats. Open a
  conversation to read all of it.
- **Search** finds a post, story or comment by its words, a post you liked or saved by its caption
  or its author, and a message by its words.
- **People** shows each person you message by the name they show on Instagram. Lifestream joins
  them to a contact only when you do it: see
  [Join one person across messages, contacts and photos](../name-people.md#join-one-person-across-messages-contacts-and-photos).
- **Chat** reads your posts, likes and messages when a question needs them.

## What a model reads

A model writes **Photo descriptions** of the photos you posted and the photos in your messages, so
they read as text on Timeline and in Search. A model also writes **Voice note transcripts**: what is
said in the voice notes of your messages.

- **Sends:** only the photo or the voice note.
- **Never sends:** the post or chat it is in, its other messages, or who sent the file.
- **Hidden first:** the personal details in a photo. A voice note can't be hidden, so it goes to a
  model off your Mac only when you allow it, as
  [What leaves your Mac](../what-leaves-your-mac.md#what-is-hidden-before-sending) says.
- **By default:** the **Default** model for both, for what you posted and sent from 30 days before
  you brought in your export.
- **To stop it:** set **Photo descriptions** or **Voice note transcripts** to **Off**.

When Chat or an agent answers a question, it can read this connector's data too. [What leaves
your Mac](../what-leaves-your-mac.md) says what leaves your Mac then, and to whom.

## Settings

Instagram has the [settings every connector has](./README.md#settings-every-connector-has).

## Limits

- New posts and messages arrive only with a new export.
- Lifestream reads the export's English words. In an export made in another language, a comment
  and a liked post come in without their words, and their lines still show.
- A photo you posted shows at the time you posted it, not when you took it. If the photo is also in
  your Photos library, the day shows it twice.
- A group chat that dropped to two people shows as a chat with one person.
- A person in a group who shows the same name as you is shown as you.
- Until the zip that holds your profile is in, some messages you sent show as received. When it
  comes in, Lifestream shows them as yours.
- A photo in a message whose file is in another zip of the export shows by its file name only.
- Two messages in one chat at the same moment with the same words are kept as one.
- A post you liked from two Instagram accounts shows once.

## Problems and fixes

Instagram shows no messages of its own. For the ones every connector can show, see
[Connectors](./README.md#messages-every-connector-can-show). For the ones an import can show, such
as **This Instagram download is in HTML**, see
[Bring in your past from an export](../imports.md#problems-and-fixes).
