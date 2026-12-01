# X

The X connector brings what you did on X (Twitter) into Lifestream: your posts and replies with
their photos, the posts you liked, and your direct messages. It comes from the archive X makes when
you ask for your data, which you hand to Lifestream on your Mac or iPhone.

## What it brings in

- Your posts, replies and reposts, with the photos and videos you posted.
- The posts you deleted that X still keeps.
- The posts you liked, with their words and link.
- Your direct messages, one-to-one and in groups, with their photos and videos.

It does not bring in your bookmarks, who you follow, or who follows you.

Each archive holds your whole account. A later archive adds only what is new: a post or a message
that both archives hold is kept once.

## Before you start

- Lifestream on your Mac, or the iPhone app.
- The X account you want, and its password, to ask X for your archive.

## Add X

1. Open **Connectors**, then **X** under **Imports**.
2. Follow the window's steps:
   - **Ask X**: on X, open **Settings** › **Your account** › **Download an archive of your data**,
     confirm your password and press **Request archive**.
   - **Wait for X**: when X emails you or tells you in its notifications, download the zip.
3. Drop the zip on the window, or click **Choose file…** and choose it.

X takes a day or more to make the archive.
[Bring in your past from an export](../imports.md) says each step, and what the window says as the
archive comes in. X is then connected, and its window has an **X** row under **Comes from**.

## Where it shows up

- **Timeline** shows each post, reply and repost as a line at its time, such as
  "X · Replied to @person_c: "Agreed, see you Friday"". A post you deleted since adds
  "(deleted since)". The photos and videos you posted are among the day's photos, at the time you
  posted them.
- **Timeline** also shows each chat as a conversation, as it shows your WhatsApp chats.
- **Search** finds a post by its words, and a post you liked by its words.
- **People** shows each person you message as **X user …** and the last five digits of their X
  user ID, such as **X user …00002**, because X's archive gives no names. Name them, or join them to
  a contact, as
  [Join one person across messages, contacts and photos](../name-people.md#join-one-person-across-messages-contacts-and-photos)
  says.
- **Chat** reads your posts, likes and messages when a question needs them.

## What a model reads

A model writes **Photo descriptions** of the photos you posted and the photos in your messages, so
they read as text on Timeline and in Search.

- **Sends:** only the photo.
- **Never sends:** the post or chat it is in, its other messages, or who sent the photo.
- **Hidden first:** the personal details in a photo, as
  [What leaves your Mac](../what-leaves-your-mac.md#what-is-hidden-before-sending) says.
- **By default:** the **Default** model, for what you posted and sent from 30 days before you
  brought in your archive.
- **To stop it:** set **Photo descriptions** to **Off**.

When Chat or an agent answers a question, it can read this connector's data too. [What leaves
your Mac](../what-leaves-your-mac.md) says what leaves your Mac then, and to whom.

## Settings

X has the [settings every connector has](./README.md#settings-every-connector-has).

## Limits

- New posts and messages arrive only with a new archive.
- X does not say when you liked a post, or who wrote it. A post you liked is on no day: Search
  finds it by its words.
- A photo you posted shows at the time you posted it, not when you took it. If the photo is also in
  your Photos library, the day shows it twice.

## Problems and fixes

X shows no messages of its own. For the ones every connector can show, see
[Connectors](./README.md#messages-every-connector-can-show). For the ones an import can show, see
[Bring in your past from an export](../imports.md#problems-and-fixes).
