import Foundation
import HomeLink
import Passwords
import Recorder
import Shipping

@MainActor enum HomeCommands {
    static let appClosedWords = "Open Lifestream, then run this again: this Mac pairs through the app."
    static let localHomeRefusal = "This Mac already runs its own Lifestream home. Uninstall Lifestream on this Mac before pairing with another Mac."
    static let badLinkWords = "Paste the full pairing link (lifestream://pair?...) that Lifestream shows."

    static func home(_ options: Options) async throws -> CommandOutcome {
        let request: ControlRequest
        if let link = options.pairingLink {
            guard options.homeName == nil && options.pairingCode == nil else {
                throw UsageError.message("Pass either --link, or --name and --code")
            }
            request = ControlRequest(action: "pair", link: link)
        } else if let code = options.pairingCode {
            guard let name = options.homeName else { throw UsageError.message("Pass --name with --code") }
            request = ControlRequest(action: "pair", name: name, code: code)
        } else {
            if options.homeName != nil { throw UsageError.message("Pass --code with --name") }
            try writeJSONLine(try line(try MacLink.opened()))
            return .succeeded
        }
        let response: ControlResponse
        do {
            response = try await RecorderControlClient.call(directory: options.directory, request: request)
        } catch RecorderControlError.unavailable {
            throw UsageError.message(appClosedWords)
        }
        return try answered(response)
    }

    static func pair(_ request: ControlPair, link: HomeLink,
                     homeHere: @escaping @Sendable () -> Bool = { HomeSocket.hasPointer() },
                     deviceName: @escaping @Sendable () -> String = { SetupHost.computerName() }) async -> ControlResponse {
        let local = await Task.detached(operation: homeHere).value
        let label = await Task.detached(operation: deviceName).value
        do {
            switch request {
            case .link(let text):
                guard let parsed = PairingLink(text) else {
                    return ControlResponse(ok: false, state: "error", message: badLinkWords)
                }
                if local, parsed.addresses.contains(where: { !HomeLink.isLoopback(host: $0.host ?? "") }) {
                    return ControlResponse(ok: false, state: "error", message: localHomeRefusal)
                }
                _ = try await link.pair(parsed, account: nil, name: label, offers: [])
            case .address(let name, let code):
                let url = try HomeLink.name(name)
                if local, !HomeLink.isLoopback(host: url.host ?? "") {
                    return ControlResponse(ok: false, state: "error", message: localHomeRefusal)
                }
                _ = try await link.pair(code: code, name: name, deviceName: label, offers: [])
            }
            return ControlResponse(ok: true, state: "paired", home: try line(link))
        } catch {
            return ControlResponse(ok: false, state: "error", message: describe(error))
        }
    }

    static func describe(_ error: Error) -> String {
        guard let failure = error as? LinkFailure else { return "\(error)" }
        switch failure {
        case .refused(_, "PAIR_UNIT_EXISTS", let message):
            if message.contains("pair --replace") { return message }
            return "\(message.isEmpty ? "This Mac is already paired with Lifestream." : message) Make a replacement code on your other Mac with: lifestream pair --replace <unit>"
        case .noAnswer(sent: false):
            return "Couldn't reach Lifestream at that address. Check that the other Mac is awake and on the same Wi-Fi or Tailscale."
        case .noAnswer(sent: true):
            return "Lifestream didn't answer in time. Check that the other Mac is awake and try again."
        case .notTheHome:
            return "The Mac at that address didn't match this pairing link. Make a fresh pairing link on your other Mac and try again."
        default:
            return failure.description
        }
    }

    private static func answered(_ response: ControlResponse) throws -> CommandOutcome {
        guard response.ok, let home = response.home else {
            throw UsageError.message(response.message ?? "The app did not pair this Mac")
        }
        try writeJSONLine(home)
        return .succeeded
    }

    private static func line(_ link: HomeLink) throws -> ControlHome {
        let name: URL?
        do { name = try link.name() } catch { throw UsageError.message("\(error)") }
        return ControlHome(home: name?.absoluteString, pass: name == nil ? "unset" : "set", unit: name == nil ? nil : link.saved?.unit)
    }
}
