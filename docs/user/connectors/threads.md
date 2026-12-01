# Threads

The Threads connector brings your threads and replies, with their photos, and the threads you liked
into Lifestream. It comes from the export Threads makes when you ask for your information, which you
hand to Lifestream on your Mac or iPhone.

## What it brings in

- Your threads and replies, with the photos and videos you posted.
- The threads you liked.

It does not bring in who you follow, or who follows you. Your messages on Threads are your Instagram
messages, so the [Instagram](./instagram.md) connector brings them in from the Instagram export.

A later export adds only what is new: a thread that both exports hold is kept once.

## Before you start

- Lifestream on your Mac, or the iPhone app.
- The Threads profile you want, to ask Threads for your information.

## Add Threads

1. Open **Connectors**, then **Threads** under **Imports**.
2. Follow the window's steps:
   - **Ask Threads**: in Accounts Center, open **Your information and permissions** › **Export your
     information** › **Create export**, and choose your Threads profile.
   - **Choose JSON**: choose **Export to device**, then **All available information**, date range
     **All time**, format **JSON** and media quality **High**, and start the export.
   - **Wait for the email**: when Threads emails you, download the export's zip.
3. Drop the zip on the window, or click **Choose file…** and choose it.

Threads takes minutes to a few days to make the export. If you drop your Instagram export here,
Lifestream says **This file belongs to Instagram: drop it there.** Drop it on the Instagram window
instead.

[Bring in your past from an export](../imports.md) says each step, and what the window says as the
export comes in. Threads is then connected, and its window has a **Threads** row under **Comes
from**.

## Where it shows up

- **Timeline** shows each thread and reply as a line at its time, such as "Threads · Posted: "Long
  day, good day"". Your likes are one line a day under **No time stated**, such as "Liked 3 posts".
  The photos and videos you posted are among the day's photos, at the time you posted them.
- **Search** finds a thread by its words, and a thread you liked by its author or its link.
- **Chat** reads your threads and likes when a question needs them.

## What a model reads

A model writes **Photo descriptions** of the photos you posted, so they read as text on Timeline and
in Search.

- **Sends:** only the photo.
- **Never sends:** the thread it is in, or its words.
- **Hidden first:** the personal details in a photo, as
  [What leaves your Mac](../what-leaves-your-mac.md#what-is-hidden-before-sending) says.
- **By default:** the **Default** model, for what you posted from 30 days before you brought in your
  export.
- **To stop it:** set **Photo descriptions** to **Off**.

When Chat or an agent answers a question, it can read this connector's data too. [What leaves
your Mac](../what-leaves-your-mac.md) says what leaves your Mac then, and to whom.

## Settings

Threads has the [settings every connector has](./README.md#settings-every-connector-has).

## Limits

- New threads arrive only with a new export.
- A photo you posted shows at the time you posted it, not when you took it. If the photo is also in
  your Photos library, the day shows it twice.

## Problems and fixes

Threads shows no messages of its own. For the ones every connector can show, see
[Connectors](./README.md#messages-every-connector-can-show). For the ones an import can show, such
as **This Threads download is in HTML**, see
[Bring in your past from an export](../imports.md#problems-and-fixes).
