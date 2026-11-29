import SwiftUI

public struct CallTurn: View {
    public enum Look: Sendable, Equatable {
        case ready
        case loading
        case playing(at: Double)
        case paused(at: Double)
        case unplayed(String)
    }

    let who: String
    let mine: Bool
    let time: String?
    let words: String
    let look: Look
    let marked: Bool
    let toggle: (() -> Void)?
    @Environment(\.cockpitPlatform) private var platform

    public init(who: String, mine: Bool, time: String?, words: String, look: Look = .ready, marked: Bool = false, toggle: (() -> Void)? = nil) {
        self.who = who
        self.mine = mine
        self.time = time
        self.words = words
        self.look = look
        self.marked = marked
        self.toggle = toggle
    }

    private var held: Bool {
        switch look {
        case .loading, .playing, .paused: true
        case .ready, .unplayed: false
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: Cockpit.Space.s1) {
            Button { toggle?() } label: { face }
                .buttonStyle(Cockpit.Pressable(selected: false, forced: nil) { label, state in
                    label
                        .background { ground(state) }
                        .contentShape(RoundedRectangle(cornerRadius: Cockpit.Radius.md, style: .continuous))
                })
                .allowsHitTesting(toggle != nil)
                .padding(.horizontal, -Cockpit.Space.s3)
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(toggle == nil ? [] : .isButton)
                .accessibilityHint(hint)
            if case let .unplayed(why) = look {
                InPlaceLine(why, retry: toggle)
            }
        }
    }

    private var hint: String {
        guard toggle != nil else { return "" }
        return held ? "Pauses it" : "Plays it from here"
    }

    private var face: some View {
        VStack(alignment: .leading, spacing: Cockpit.Space.s1) {
            head
            Text(verbatim: words)
                .cockpit(.reading)
                .foregroundStyle(Cockpit.Color.text)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, Cockpit.Space.s3 - 2)
        .padding(.horizontal, Cockpit.Space.s3)
        .frame(minHeight: platform.hitSize, alignment: .leading)
    }

    private var head: some View {
        HStack(alignment: .capCentre, spacing: Cockpit.Space.s2) {
            Text(verbatim: who)
                .cockpit(.subhead)
                .fontWeight(mine ? .semibold : .medium)
                .foregroundStyle(mine ? Cockpit.Color.here : Cockpit.Color.textSecondary)
                .capCentre(.subhead)
            if let time {
                Text(verbatim: time)
                    .cockpit(.monoTime)
                    .monospacedDigit()
                    .foregroundStyle(Cockpit.Color.textTertiary)
                    .capCentre(.monoTime)
            }
            Spacer(minLength: Cockpit.Space.s2)
            mark
        }
    }

    @ViewBuilder private func ground(_ state: RowHighlight?) -> some View {
        let shape = RoundedRectangle(cornerRadius: Cockpit.Radius.md, style: .continuous)
        ZStack {
            if held {
                shape.fill(Cockpit.Color.raised)
            } else if marked {
                shape.fill(Cockpit.Color.selection)
            }
            if let state, state != .selected {
                shape.fill(RowChrome<EmptyView>.color(state))
            }
        }
        .animation(.easeOut(duration: Cockpit.Duration.instant), value: held)
        .animation(.easeOut(duration: Cockpit.Duration.instant), value: state)
    }

    @ViewBuilder private var mark: some View {
        switch look {
        case .loading:
            Spinner()
                .alignmentGuide(.capCentre) { $0.height / 2 }
        case let .playing(at):
            HStack(alignment: .capCentre, spacing: Cockpit.Space.s1 + 2) {
                Text(verbatim: Self.clock(at))
                    .cockpit(.monoData)
                    .monospacedDigit()
                    .capCentre(.monoData)
                Icon(.pause, weight: .fill, size: .xs)
                    .alignmentGuide(.capCentre) { $0.height / 2 }
            }
            .foregroundStyle(Cockpit.Color.text)
            .accessibilityHidden(true)
        case let .paused(at):
            HStack(alignment: .capCentre, spacing: Cockpit.Space.s1 + 2) {
                Text(verbatim: Self.clock(at))
                    .cockpit(.monoData)
                    .monospacedDigit()
                    .capCentre(.monoData)
                Icon(.play, weight: .fill, size: .xs)
                    .alignmentGuide(.capCentre) { $0.height / 2 }
            }
            .foregroundStyle(Cockpit.Color.textSecondary)
            .accessibilityHidden(true)
        case .ready where toggle != nil:
            Icon(.play, size: .xs)
                .foregroundStyle(Cockpit.Color.textTertiary)
                .alignmentGuide(.capCentre) { $0.height / 2 }
                .accessibilityHidden(true)
        case .ready, .unplayed:
            EmptyView()
        }
    }

    static func clock(_ seconds: Double) -> String {
        let total = Int(seconds.rounded(.down))
        return "\(total / 60):" + String(format: "%02d", total % 60)
    }
}
