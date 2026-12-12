import AppKit
import Cockpit
import HomeLink
import Recorder
import SwiftUI

struct RemotePairSheet: View {
    let pair: @MainActor (ControlPair) async -> ControlResponse
    let cancel: () -> Void
    let paired: () -> Void
    @State private var input = ""
    @State private var code = ""
    @State private var pairing = false
    @State private var error: String?

    private var trimmedInput: String { input.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var trimmedCode: String { code.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var isLink: Bool { trimmedInput.lowercased().hasPrefix("lifestream://") }

    private var canSubmit: Bool {
        guard !pairing, !trimmedInput.isEmpty else { return false }
        return isLink || !trimmedCode.isEmpty
    }

    var body: some View {
        SheetFrame("Pair with another Mac", line: "Paste a pairing link from your other Mac, or enter its address and code.") {
            SheetPart(nil, note: isLink ? "Pairing link detected — address and code are included." : nil) {
                SettingRow(isLink ? "Pairing link" : "Link or address", separator: !isLink, fieldEnd: true) {
                    Field("Link or address", text: $input, placeholder: "lifestream://pair?… or http://100.x.y.z:4680", spaces: false)
                        .disabled(pairing)
                }
                if !isLink {
                    SettingRow("8-digit code", separator: false, fieldEnd: true) {
                        Field("8-digit code", text: $code, placeholder: "12345678", spaces: false)
                            .disabled(pairing)
                    }
                }
            }
            if let error { InPlaceLine(error) }
        } acts: {
            Button("Cancel") { cancel() }
                .buttonStyle(.cockpit(.plain))
                .keyboardShortcut(.cancelAction)
                .disabled(pairing)
            Button("Pair") { submit() }
                .buttonStyle(.cockpit(.primary, busy: pairing))
                .keyboardShortcut(.defaultAction)
                .disabled(!canSubmit)
        }
        .cockpitPlatform(.mac)
    }

    private func submit() {
        let request: ControlPair = isLink ? .link(trimmedInput) : .address(name: trimmedInput, code: trimmedCode)
        pairing = true
        error = nil
        Task {
            let response = await pair(request)
            pairing = false
            if response.ok {
                paired()
            } else {
                error = response.message ?? "Lifestream couldn't pair this Mac."
            }
        }
    }
}

@MainActor final class RemotePairWindowController: NSWindowController, NSWindowDelegate {
    private let onScreen: Bool
    private let closed: @MainActor () -> Void

    init(onScreen: Bool = true, pair: @escaping @MainActor (ControlPair) async -> ControlResponse,
         paired: @escaping @MainActor () -> Void, closed: @escaping @MainActor () -> Void = {}) {
        self.onScreen = onScreen
        self.closed = closed
        super.init(window: nil)
        let sheet = RemotePairSheet(pair: pair, cancel: { [weak self] in self?.close() }, paired: { [weak self] in
            self?.close()
            paired()
        })
        let hosting = NSHostingController(rootView: sheet)
        hosting.sizingOptions = [.preferredContentSize]
        let window = NSWindow(contentViewController: hosting)
        window.styleMask = [.titled, .closable]
        window.title = "Pair with another Mac"
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        window.backgroundColor = NSColor(Cockpit.Color.surface)
        window.delegate = self
        window.center()
        self.window = window
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func present() {
        guard onScreen, let window else { return }
        AppActivation.front(window, in: NSApp)
    }

    func windowWillClose(_ notification: Notification) {
        closed()
    }
}
