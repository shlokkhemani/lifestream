# Call recordings

The Call recordings connector records both sides of your calls and meetings on your Mac. The Mac
app records only while another app, such as a call app, is using the microphone, and sends the
recordings to Lifestream every few minutes.

## What it brings in

While another app uses the microphone, the Mac app records two tracks at the same time:

- Your microphone: what you say, and anyone in the room with you.
- Your Mac's sound: everything your Mac plays, which on a call is the other people. It is all of
  your Mac's sound, so music or a video playing at the same time is in it too.

With each recording, it keeps which apps were using the microphone and which were playing sound,
the microphone's name, the volume of your speakers and microphone, how loud each second was, and
when a camera was on.

Lifestream never turns a microphone on. It records only a microphone another app is already
using, and stops when that app stops using it. Each recording is cut into parts of up to 10
minutes.

Lifestream then decides which recordings are calls: the times your side and the other side take
turns talking for two minutes or more. A dictation, Siri, or a tab that holds the microphone while
nobody talks is kept, but is not a call: Lifestream sends it to no model and shows it nowhere.

Call recordings has no past to bring in. It records from the moment you allow it.

The Mac app keeps its own copy in `~/Library/Application Support/Lifestream Screen/audio` until
Lifestream has it and the recording is more than 7 days old. The recordings stay in Lifestream.

## Before you start

- Lifestream on your Mac, allowed to use the microphone and System Audio Recording. The steps
  below allow them.

## Add Call recordings

During setup, Lifestream asks on **Your Mac Screen, Clicks, and Audio**: click **Allow** beside
**Call recordings**. To add it later:

1. Open **Connectors**, then **Call recordings**.
2. Click **Allow** on each line under **To connect**: one for the microphone, one for System
   Audio.
3. When macOS asks, allow Lifestream. If you refused before, System Settings opens instead: find
   **Lifestream** in the list, and turn its switch on.

Call recordings is then connected. The next time an app uses the microphone, the menu bar menu
says **Recording ·** and the app's name, such as **Recording · Zoom**, once it has recorded 20
seconds.

## Stop a recording

To stop recording one use of the microphone, click **Stop recording** under **Recording · Zoom**
in the menu bar menu. What was recorded before you clicked stays, and the call on Timeline ends
with **You stopped recording at** and the time. The menu then says **Not recording · Zoom**, and
nothing is recorded while that app uses the microphone, until it has been off the microphone for
two minutes. Other apps record as before, unless they share the microphone with that app.

Nobody on the call is told that you record it. Where the law asks, tell them yourself.

## Where it shows up

- **Timeline**: each call is a moment named for its app, such as **Zoom**, or for the person you
  called when your [Calls](./calls.md) history has the call, with its time, its length and its
  title, such as **Lease renewal**. Open it to read its summary, then what was said, turn by turn:
  **You** is what your microphone heard, and the other side is that person, else **Them**. Click
  or tap a turn to hear it.
- **Search**: the words of a call find the turn, such as `Person B: Saturday works for me`,
  under the call's title.
- **Chat** reads a call as a conversation, and can quote a turn, which plays from that point.

People in one room, or several people on the other side, are not told apart: everything your
microphone heard is **You**, and everything your Mac played is one other side.

## What a model reads

Two models read your calls:

A model writes **Call transcripts**: what was said on each call, both sides, with the time of each
sentence.

- **Sends:** the sound of each part of a call, one track at a time, and its length.
- **Never sends:** who is on the call, the app, or when it was.
- **Hidden first:** nothing, because sound can't be hidden. So a call goes to a model off your Mac
  only once you set **Call transcripts: personal details** to **Don't hide**, as
  [What leaves your Mac](../what-leaves-your-mac.md#what-is-hidden-before-sending) says. Until
  then, the work says **Audio cannot be hidden. Choose a model on this Mac, or send parts of calls
  as they are.**
- **By default:** the model chosen for **Voice and calls** in **Settings** › **Default models**,
  for your calls from 30 days before you added Call recordings. It reads **No model yet** until you
  pick one.
- **To stop it:** set **Call transcripts** to **Off**. Then no call is summarised either.

Only a model that can time its words is offered for it, such as:

- **Gemini 3.8 Flash**, through an OpenRouter key. Your calls then go to OpenRouter and on to
  Google, as they are, for about $0.27 an hour of call.
- A speech model that runs on your own computer, such as **Parakeet** for English or **Nemotron
  Speech** for many languages, and nothing leaves. Download one under **Settings** › **Providers**.

**Scribe v2** transcribes voice notes, but cannot time its words, so it is not offered for calls.

A model writes **Call summaries**: a title for each call and a summary of two sentences, once the
call has ended and its parts are transcribed.

- **Sends:** the app, when the call started and how long it lasted, and every turn's words, each
  as **You** or **Them**.
- **Never sends:** the names of the people on the call, or the sound.
- **Hidden first:** the personal details in the words, as
  [What leaves your Mac](../what-leaves-your-mac.md#what-is-hidden-before-sending) says.
- **By default:** the **Default** model, like every other connector's.
- **To stop it:** set **Call summaries** to **Off**. The calls then show their turns with no
  summary.

When Chat or an agent answers a question, it can read this connector's data too. [What leaves
your Mac](../what-leaves-your-mac.md) says what leaves your Mac then, and to whom.

## Settings

Of the [settings every connector has](./README.md#settings-every-connector-has), Call recordings
has only **AI**: your Mac decides when to send, and there is no past to bring in.

What it records follows Screen's **Apps and sites** list (see
[Screen](./screen.md#settings)). If an app that uses the microphone is at **Activity only** or
**Never**, nothing is recorded while it uses it. If an app that plays sound is at one of them,
only your microphone is recorded while it plays. A site's setting does not count here: a browser
follows the setting of the browser app.

**Pause reading** stops Lifestream reading Call recordings, and your Mac goes on recording, as
[Pause or disconnect a connector](./README.md#pause-or-disconnect-a-connector) says. To stop your
Mac recording sound, click **Disconnect** in its window, or click **Pause recording** in the menu
bar menu, which stops all recording.

## Limits

- It records only calls that use your Mac's microphone, not a call on your iPhone.
- It shows only calls with another side: a talk in a room, all on your microphone, is not shown.
- Music playing under a call can hide it, since the other side then never goes quiet.
- You cannot delete one recording.

## Problems and fixes

These are the messages only Call recordings shows. For the ones every connector can show, see
[Connectors](./README.md#messages-every-connector-can-show).

**Microphone needs access**\
An app is using the microphone, and Lifestream may not use it, so your side is not recorded.
Allow the microphone as in [Add Call recordings](#add-call-recordings).

**Choose a model for Call transcripts**\
A model that can time its words is ready, but none is picked, so calls show without words. Pick
one on the call, or for **Voice and calls** in **Settings** › **Default models**.

*A model* **can't time its words**\
The model picked for **Voice and calls**, such as Scribe v2, cannot say when each word was said.
Pick another for **Call transcripts**.

**Needs a model that times its words**\
No model that can time its words is connected. Connect one from the models in
[What a model reads](#what-a-model-reads).

*2* **parts couldn't be read**\
The model's answer for some parts of the call did not read. Click **Retry** on the call to ask
again.
