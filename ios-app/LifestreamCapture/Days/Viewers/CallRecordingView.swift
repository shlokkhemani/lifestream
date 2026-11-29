import Cockpit
import HomeLink
import LifestreamCaptureCore
import SwiftUI

struct CallRecordingView: View {
    let recording: HomeLink.Pages.CallRecording
    let read: @MainActor () async -> Void
    @StateObject private var acts = Inspector.MadeActs()
    @EnvironmentObject private var reads: InspectorReads
    @ObservedObject private var player = NotePlayer.shared
    @State private var surface = NSObject()
    @State private var held: [String: String] = [:]
    @State private var unread: [Int: NotePlayer.Unplayed] = [:]

    struct Laid: Equatable {
        let summary: String?
        let summarised: HomeLink.Made?
        let made: HomeLink.Made?
        let stopped: String?
    }

    static func laid(_ recording: HomeLink.Pages.CallRecording) -> Laid {
        let made = recording.made.map(MomentReading.made)
        let summarised = recording.summarised.map(MomentReading.made)
        return Laid(summary: recording.summary, summarised: summarised.map { saidOnce($0, under: made) }, made: made, stopped: recording.stopped)
    }

    private static func saidOnce(_ summarised: HomeLink.Made, under made: HomeLink.Made?) -> HomeLink.Made {
        guard let made, made.state == .done, summarised.state == .done, summarised.line != nil, summarised.line == made.line else { return summarised }
        return HomeLink.Made(by: summarised.by, atMs: summarised.atMs, state: summarised.state, line: nil, ask: summarised.ask, choose: summarised.choose)
    }

    var body: some View {
        let laid = Self.laid(recording)
        let made = laid.made
        let summarised = laid.summarised
        let hasSummary = laid.summary != nil || Inspector.Made.shows(summarised, acts: acts)
        let hasTranscript = !recording.turns.isEmpty || laid.stopped != nil || Inspector.Made.shows(made, acts: acts)
        VStack(alignment: .leading, spacing: Cockpit.Gap.head) {
            if hasSummary {
                VStack(alignment: .leading, spacing: Cockpit.Space.s2) {
                    if let summary = laid.summary {
                        Text(summary)
                            .cockpit(.reading)
                            .foregroundStyle(Cockpit.Color.text)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                    if let summarised {
                        Inspector.Made(made: summarised, verb: .summarise, acts: acts, primary: false, read: read)
                    }
                }
            }
            if hasSummary && hasTranscript {
                Rectangle()
                    .fill(Cockpit.Color.rule)
                    .frame(height: Cockpit.pixelRule)
                    .accessibilityHidden(true)
            }
            if hasTranscript {
                VStack(alignment: .leading, spacing: Cockpit.Space.s3) {
                    if let made, made.state != .done {
                        Inspector.Made(made: made, verb: .transcribe, acts: acts, primary: recording.turns.isEmpty, read: read)
                    }
                    if !recording.turns.isEmpty {
                        let turnsFirst = made == nil || made?.state == .done
                        VStack(alignment: .leading, spacing: Cockpit.Space.s1) {
                            ForEach(Array(recording.turns.enumerated()), id: \.offset) { index, turn in
                                CallTurn(who: turn.who ?? "", mine: turn.mine, time: turn.atMs.map(MomentReading.clock), words: turn.words,
                                         look: look(turn, at: index), marked: turn.marked,
                                         toggle: turn.heard.map { heard in { Task { await toggle(heard, at: index) } } })
                                    .accessibilityIdentifier("inspector.call.turn.\(index)")
                            }
                        }
                        .padding(.top, turnsFirst ? -(hasSummary ? Cockpit.Space.s3 - 2 : Cockpit.Space.s2) : 0)
                    }
                    if let stopped = laid.stopped {
                        HStack(alignment: .capCentre, spacing: Cockpit.Space.s2) {
                            Icon(.stopped, size: .xs)
                                .foregroundStyle(Cockpit.Color.textTertiary)
                                .alignmentGuide(.capCentre) { $0.height / 2 }
                            Text(stopped)
                                .cockpit(.footnote)
                                .monospacedDigit()
                                .foregroundStyle(Cockpit.Color.textTertiary)
                                .capCentre(.footnote)
                        }
                        .accessibilityIdentifier("inspector.call.stopped")
                    }
                    if let made, made.state == .done {
                        Inspector.Made(made: made, verb: .transcribe, acts: acts, read: read)
                    }
                }
            }
        }
        .onDisappear { player.stop(surface) }
        .readsAgain(while: acts.awaits(made) || acts.awaits(summarised)) { await read() }
    }

    private func look(_ turn: HomeLink.Pages.MomentTurn, at index: Int) -> CallTurn.Look {
        if let why = unread[index] { return .unplayed(Self.words(why, of: recording)) }
        guard let heard = turn.heard, let hash = held[Self.key(heard.record)] else { return .ready }
        switch player.state(of: .held(hash), from: Self.seconds(heard)) {
        case .idle: return .ready
        case .loading: return .loading
        case let .playing(at, _): return .playing(at: at)
        case let .paused(at, _): return .paused(at: at)
        case .failed(let why): return .unplayed(Self.words(why, of: recording))
        }
    }

    private func toggle(_ heard: HomeLink.Pages.TurnHeard, at index: Int) async {
        unread[index] = nil
        if let hash = held[Self.key(heard.record)] {
            player.toggle(.held(hash), of: surface, from: Self.seconds(heard), to: Self.end(heard))
            return
        }
        do {
            guard let found = try await reads.record(MomentReading.ref(heard.record)).blobs.first else { unread[index] = .missing; return }
            held[Self.key(heard.record)] = found
            player.toggle(.held(found), of: surface, from: Self.seconds(heard), to: Self.end(heard))
        } catch {
            unread[index] = NotePlayer.unplayed(error)
        }
    }

    private static func key(_ record: HomeLink.Pages.MomentRecord) -> String { record.source + " " + record.kind + " " + record.key }

    private static func seconds(_ heard: HomeLink.Pages.TurnHeard) -> Double { Double(heard.fromMs) / 1000 }

    private static func end(_ heard: HomeLink.Pages.TurnHeard) -> Double { Double(heard.toMs) / 1000 }

    static func words(_ why: NotePlayer.Unplayed, of recording: HomeLink.Pages.CallRecording) -> String {
        switch why {
        case .missing: VoicePlayer.notHeld
        case .reach: VoicePlayer.notHere
        case .unplayable: recording.unplayed
        }
    }
}
