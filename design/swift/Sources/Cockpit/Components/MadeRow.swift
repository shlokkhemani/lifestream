import SwiftUI

public struct MadeRow: View {
    public enum State: Sendable, Equatable {
        case done, waiting, off, needs, failed
    }

    public struct Choice: Sendable, Equatable, Identifiable {
        public let id: String
        public let words: String
        public let note: String?
        public let group: String?

        public init(id: String, words: String, note: String? = nil, group: String? = nil) {
            self.id = id
            self.words = words
            self.note = note
            self.group = group
        }
    }

    public struct Failure {
        public let said: InPlaceLine.Said
        public let retry: (() -> Void)?

        public init(_ said: InPlaceLine.Said, retry: (() -> Void)? = nil) {
            self.said = said
            self.retry = retry
        }
    }

    let state: State
    let line: String?
    let actionLabel: String
    let choices: [Choice]
    let busy: Bool
    let primary: Bool
    let mine: Bool
    let failure: Failure?
    let choose: (String) -> Void
    @Environment(\.cockpitPlatform) private var platform
    @Environment(\.cockpitInSheet) private var inSheet
    @Environment(\.colorSchemeContrast) private var contrast

    public init(state: State, line: String?, actionLabel: String, choices: [Choice] = [], busy: Bool = false, primary: Bool = false,
                mine: Bool = false, failure: Failure? = nil, choose: @escaping (String) -> Void = { _ in }) {
        self.state = state
        self.line = line
        self.actionLabel = actionLabel
        self.choices = choices
        self.busy = busy
        self.primary = primary
        self.mine = mine
        self.failure = failure
        self.choose = choose
    }

    public var shows: Bool {
        line != nil || !choices.isEmpty || failure != nil
    }

    private var severity: Cockpit.Severity? {
        switch state {
        case .needs: .needs
        case .failed: .stopped
        case .waiting: .waiting
        case .done, .off: nil
        }
    }

    public var body: some View {
        if shows {
            VStack(alignment: mine ? .trailing : .leading, spacing: Cockpit.Space.s2) {
                switch state {
                case .done:
                    doneRow
                case .waiting where choices.isEmpty:
                    waitingRow
                case .waiting, .off, .needs, .failed:
                    actionCard
                }
                if let failure {
                    InPlaceLine(failure.said, retry: failure.retry)
                        .accessibilityIdentifier("viewer.made.failure")
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("viewer.made")
        }
    }

    private var doneRow: some View {
        HStack(alignment: .center, spacing: Cockpit.Space.s3) {
            if let line {
                Text(line)
                    .cockpit(.footnote)
                    .foregroundStyle(Cockpit.Color.textTertiary)
                    .multilineTextAlignment(mine ? .trailing : .leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
                    .accessibilityIdentifier("viewer.made.line")
            } else {
                Spacer(minLength: 0)
            }
            if !choices.isEmpty {
                menuButton
                    .accessibilityIdentifier("viewer.made.again")
            }
        }
    }

    @ViewBuilder private var waitingRow: some View {
        if let line {
            HStack(alignment: .capCentre, spacing: Cockpit.Space.s2) {
                SeverityMark(.waiting, size: platform == .ios ? 16 : 14)
                    .alignmentGuide(.capCentre) { $0.height / 2 }
                Text(line)
                    .cockpit(platform == .ios ? .subhead : .body)
                    .foregroundStyle(Cockpit.Color.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .capCentre(platform == .ios ? .subhead : .body)
                    .accessibilityIdentifier("viewer.made.line")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var actionCard: some View {
        let shape = RoundedRectangle(cornerRadius: platform.cardRadius, style: .continuous)
        let ios = platform == .ios
        return VStack(alignment: .leading, spacing: Cockpit.Space.s3) {
            if let line {
                HStack(alignment: .firstTextBaseline, spacing: Cockpit.Space.s2) {
                    if let severity {
                        SeverityMark(severity, size: ios ? 16 : 14)
                            .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + (ios ? 5 : 4.5) }
                            .accessibilityRepresentation { Text(severity.word) }
                    }
                    Text(line)
                        .cockpit(ios ? .subhead : .body)
                        .foregroundStyle(severity == nil ? Cockpit.Color.textSecondary : Cockpit.Color.text)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("viewer.made.line")
                }
            }
            if let first = choices.first {
                let to = Self.destination(first)
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .center, spacing: Cockpit.Space.s3) {
                        destinationText(to, prominent: line == nil)
                            .lineLimit(1)
                            .fixedSize()
                            .frame(maxWidth: .infinity, alignment: .leading)
                        nowControl(first)
                    }
                    VStack(alignment: .leading, spacing: Cockpit.Space.s3) {
                        destinationText(to, prominent: line == nil)
                            .fixedSize(horizontal: false, vertical: true)
                        nowControl(first)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .padding(platform.cardPadding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background { shape.fill(inSheet ? Cockpit.Color.raised : Cockpit.Color.alertGround) }
        .overlay {
            shape.strokeBorder(contrast == .increased ? Cockpit.Color.border : Cockpit.Color.hairline, lineWidth: Cockpit.Stroke.border)
        }
        .environment(\.cockpitOnRaised, inSheet)
    }

    private func destinationText(_ words: String, prominent: Bool) -> some View {
        Text(words)
            .cockpit(prominent ? .subhead : .footnote)
            .foregroundStyle(prominent ? Cockpit.Color.textSecondary : Cockpit.Color.textTertiary)
            .accessibilityIdentifier("viewer.made.to")
    }

    @ViewBuilder private func nowControl(_ first: Choice) -> some View {
        let kind: CockpitButtonStyle.Kind = primary ? .primary : .secondary
        Group {
            if choices.count > 1 {
                Menu {
                    choiceItems
                } label: {
                    Text(actionLabel)
                }
                .menuStyle(.button)
                .menuOrder(.fixed)
            } else {
                Button(actionLabel) { choose(first.id) }
            }
        }
        .buttonStyle(.cockpit(kind, size: .small, busy: busy))
        .disabled(busy)
        .fixedSize()
        .accessibilityIdentifier("viewer.made.now")
    }

    private var menuButton: some View {
        Menu {
            choiceItems
        } label: {
            Text(actionLabel)
        }
        .menuStyle(.button)
        .menuOrder(.fixed)
        .buttonStyle(.cockpit(.secondary, size: .small, busy: busy))
        .disabled(busy)
        .fixedSize()
    }

    @ViewBuilder private var choiceItems: some View {
        let groups = Self.sections(choices)
        if groups.count > 1 || groups.first?.name != nil {
            ForEach(groups.indices, id: \.self) { index in
                Section {
                    ForEach(groups[index].choices) { choice in choiceButton(choice) }
                } header: {
                    if let name = groups[index].name { Text(name) }
                }
            }
        } else {
            ForEach(choices) { choice in choiceButton(choice) }
        }
    }

    private func choiceButton(_ choice: Choice) -> some View {
        Button { choose(choice.id) } label: {
            Text(choice.words)
            if let note = choice.note { Text(note) }
        }
    }

    static func destination(_ choice: Choice) -> String {
        [choice.words, choice.note].compactMap { $0 }.joined(separator: " · ")
    }

    private static func sections(_ choices: [Choice]) -> [(name: String?, choices: [Choice])] {
        var runs: [(name: String?, choices: [Choice])] = []
        for choice in choices {
            if let last = runs.indices.last, runs[last].name == choice.group {
                runs[last].choices.append(choice)
            } else {
                runs.append((choice.group, [choice]))
            }
        }
        return runs
    }
}
