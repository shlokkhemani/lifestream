#if os(macOS)
import SwiftUI
@testable import Cockpit

@MainActor private func shot(_ width: CGFloat, _ height: CGFloat) -> some View {
    Bubble.shape.fill(Cockpit.Color.well)
        .overlay { Icon(.photo, size: .lg).foregroundStyle(Cockpit.Color.textTertiary) }
        .frame(width: width, height: height)
}

@MainActor let messageSheet = Sheet("message", ios: 390, mac: 440) {
    Specimen("One to one: words, a reply, a photo, a voice note, a place") {
        VStack(spacing: 2) {
            ThreadNote(clock: "08:10")
            MessageBubble("are you coming to the thing tonight?", mine: false)
            MessageBubble("yes, leaving at seven", mine: true, quote: MessageQuote(speaker: "Person A", words: "are you coming to the thing tonight?"))
            MessageBubble("", mine: false) { shot(220, 160) }
            MessageBubble("", mine: false, quote: MessageQuote(speaker: "You", words: "yes, leaving at seven")) {
                VoiceBar(seconds: 14, played: 0.35, playing: true) {}
            }
            MessageBubble("", mine: true) {
                MessageCard("Synthetic Cafe", icon: .location, line: "Open in Maps", mine: true, opens: true)
            }
            ThreadNote(clock: "09:02")
            MessageBubble("see https://example.com/plan", mine: false) {
                MessageCard("The plan", icon: .link, line: "example.com", opens: true)
            }
        }
    }
    Specimen("A group: names when the speaker changes, reactions, an event") {
        VStack(spacing: 2) {
            MessageBubble("who is bringing what", mine: false, speaker: "Person B", reactions: ["❤️ Person C", "👍 You"])
            MessageBubble("bread and the cheese", mine: false, speaker: "Person C")
            ThreadNote("Person B changed the group’s name")
            MessageBubble("I'll bring the drinks", mine: true)
        }
    }
    Specimen("Forwarded, edited, deleted, a file, the one a search opened") {
        VStack(spacing: 2) {
            MessageBubble("the address is on the card", mine: false, forwarded: true)
            MessageBubble("seven thirty, not seven", mine: true, edited: true)
            MessageBubble("", mine: false, gone: true)
            MessageBubble("", mine: false) { MessageCard("Itinerary", icon: .file, line: "PDF") }
            MessageBubble("the searched words, ringed", mine: true, marked: true)
            MessageBubble("", mine: false) { VoiceBar(seconds: 41, toggle: nil) }
        }
    }
}

@MainActor let letterSheet = Sheet("letter", ios: 390, mac: 440) {
    Specimen("Received") {
        LetterHead("Person A", address: "person-a@example.com", to: "to you", at: "09:41")
    }
    Specimen("Sent, to several") {
        LetterHead("You", address: "you@example.com", to: "to Person B, Person C and 2 more", at: "Mon 28 Sep · 18:02")
    }
    Specimen("A name alone") {
        LetterHead("Synthetic Bank", at: "05:01")
    }
}

@MainActor let callTurnSheet = Sheet("call-turn", ios: 390, mac: 440) {
    Specimen("A call's turns: You in your colour, others plain, each tapped to play from its time") {
        VStack(alignment: .leading, spacing: Cockpit.Space.s1) {
            CallTurn(who: "You", mine: true, time: "14:02", words: "Hello, can you hear me?", toggle: {})
            CallTurn(who: "Person B", mine: false, time: "14:02", words: "Yes, I can hear you.", look: .loading, toggle: {})
            CallTurn(who: "You", mine: true, time: "14:03", words: "Good. Shall we go over the lease?", look: .playing(at: 21), toggle: {})
            CallTurn(who: "Them", mine: false, time: "14:03", words: "Sure, the renewal is due next month.", look: .paused(at: 33), toggle: {})
        }
    }
    Specimen("Found by search, and one that didn't play") {
        VStack(alignment: .leading, spacing: Cockpit.Space.s1) {
            CallTurn(who: "Person B", mine: false, time: "14:12", words: "Great, thanks.", marked: true, toggle: {})
            CallTurn(who: "You", mine: true, time: "14:12", words: "I will send the signed copy tonight.", look: .unplayed("This recording didn't play."), toggle: {})
        }
    }
}

@MainActor let madeSheet = Sheet("made", ios: 390, mac: 440) {
    Specimen("Done, with and without a model menu") {
        VStack(alignment: .leading, spacing: Cockpit.Space.s4) {
            MadeRow(state: .done, line: "Model A · today", actionLabel: "Transcribe again")
            MadeRow(state: .done, line: "Model A · today", actionLabel: "Transcribe again",
                    choices: [.init(id: "a", words: "Model B", note: "Sent to Provider B"),
                              .init(id: "b", words: "Model C", note: "Stays on this computer", group: "Local")])
        }
    }
    Specimen("Waiting, off, needs and failed") {
        VStack(alignment: .leading, spacing: Cockpit.Space.s4) {
            MadeRow(state: .waiting, line: "Transcribing, 2 of 4 parts", actionLabel: "Transcribe now")
            MadeRow(state: .off, line: nil, actionLabel: "Transcribe now",
                    choices: [.init(id: "b", words: "Model B", note: "Sent to Provider B")], primary: true)
            MadeRow(state: .needs, line: "Model B can't time its words", actionLabel: "Transcribe now",
                    choices: [.init(id: "c", words: "Model C", note: "Stays on this computer")], primary: true)
            MadeRow(state: .failed, line: "2 parts couldn't be read", actionLabel: "Transcribe now",
                    choices: [.init(id: "c", words: "Model C", note: "Stays on this computer")])
        }
    }
}
#endif
