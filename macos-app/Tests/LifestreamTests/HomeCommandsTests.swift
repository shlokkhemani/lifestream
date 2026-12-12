import Foundation
import HomeLink
import Recorder
import XCTest
@testable import Lifestream

@MainActor
final class HomeCommandsTests: XCTestCase {
    final class Asked: @unchecked Sendable {
        private let lock = NSLock()
        private var requests: [ControlRequest] = []
        var made: [ControlRequest] { lock.withLock { requests } }
        func add(_ request: ControlRequest) { lock.withLock { requests.append(request) } }
    }

    private var root: URL!

    override func setUpWithError() throws {
        root = URL(fileURLWithPath: "/tmp", isDirectory: true).appendingPathComponent("hc-\(UUID().uuidString.prefix(8))", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
    }

    private func pairing() throws -> Options {
        try Options(["home", "--store", root.path, "--name", "home-a", "--code", "12345678"])
    }

    func testWithTheAppRunningTheCommandPairsInTheAppAndSaysItsAnswer() async throws {
        let asked = Asked()
        let line = ControlHome(home: "https://home-a.example.com/", pass: "set", unit: "macbook-pro-0001")
        let server = try RecorderControlServer(directory: root) { request in
            asked.add(request)
            return ControlResponse(ok: true, state: "paired", home: line)
        }
        defer { server.close() }
        let outcome = try await HomeCommands.home(try pairing())
        XCTAssertEqual(outcome, .succeeded)
        XCTAssertEqual(asked.made.map(\.action), ["pair"])
        XCTAssertEqual(asked.made.first?.name, "home-a")
        XCTAssertEqual(asked.made.first?.code, "12345678")
    }

    func testTheAppsRefusalIsTheCommandsFailureWithItsWords() async throws {
        let words = "This Mac already holds recordings. Uninstall Lifestream on this Mac, keeping your Lifestream data, "
            + "then set it up again. Uninstall deletes what this Mac recorded and has not sent."
        let server = try RecorderControlServer(directory: root) { _ in ControlResponse(ok: false, state: "error", message: words) }
        defer { server.close() }
        do {
            _ = try await HomeCommands.home(try pairing())
            XCTFail("a refused pairing succeeded")
        } catch let error as UsageError {
            XCTAssertEqual(error.localizedDescription, words)
        }
    }

    func testWithNoAppRunningTheCommandPairsNothingAndSaysToOpenLifestream() async throws {
        do {
            _ = try await HomeCommands.home(try pairing())
            XCTFail("a command paired this Mac with no app running")
        } catch let error as UsageError {
            XCTAssertEqual(error.localizedDescription, HomeCommands.appClosedWords)
        }
    }

    func testAPairRequestCarriesANameAndACodeAndNoOtherRequestDoes() async throws {
        let server = try RecorderControlServer(directory: root) { _ in ControlResponse(ok: true, state: "paired") }
        defer { server.close() }
        for request in [ControlRequest(action: "pair", name: "home-a"), ControlRequest(action: "pair", code: "12345678"),
                        ControlRequest(action: "status", name: "home-a", code: "12345678"),
                        ControlRequest(action: "modes", code: "12345678"),
                        ControlRequest(action: "status", link: "lifestream://pair?code=12345678"),
                        ControlRequest(action: "pair", name: "home-a", link: "lifestream://pair?code=12345678"),
                        ControlRequest(action: "pair", code: "12345678", link: "lifestream://pair?code=12345678"),
                        ControlRequest(action: "pair", name: "home-a", code: "12345678", link: "lifestream://pair?code=12345678")] {
            do {
                _ = try await RecorderControlClient.call(directory: root, request: request)
                XCTFail("\(request.action) with name \(request.name ?? "none") code \(request.code ?? "none") link \(request.link ?? "none") was sent")
            } catch RecorderControlError.invalidRequest {}
        }
    }

    func testLinkOptionPairsOverControlSocketAndRejectsMixingWithNameOrCode() async throws {
        let url = "lifestream://pair?code=12345678&host=100.64.0.2&port=4682&fp=\(String(repeating: "A", count: 52))"
        let asked = Asked()
        let line = ControlHome(home: "https://100.64.0.2:4682", pass: "set", unit: "macbook-pro-0001")
        let server = try RecorderControlServer(directory: root) { request in
            asked.add(request)
            return ControlResponse(ok: true, state: "paired", home: line)
        }
        defer { server.close() }
        let outcome = try await HomeCommands.home(try Options(["home", "--store", root.path, "--link", url]))
        XCTAssertEqual(outcome, .succeeded)
        XCTAssertEqual(asked.made.map(\.action), ["pair"])
        XCTAssertEqual(asked.made.first?.link, url)
        XCTAssertNil(asked.made.first?.name)
        XCTAssertNil(asked.made.first?.code)

        for mixed in [["home", "--store", root.path, "--link", url, "--name", "http://100.64.0.2:4680"],
                      ["home", "--store", root.path, "--link", url, "--code", "12345678"],
                      ["home", "--store", root.path, "--link", url, "--name", "http://100.64.0.2:4680", "--code", "12345678"]] {
            do {
                _ = try await HomeCommands.home(try Options(mixed))
                XCTFail("mixed --link with --name/--code succeeded: \(mixed)")
            } catch is UsageError {}
        }
    }

    func testSharedPairingBoundaryRefusesRemoteAddressOnLocalHomeAndForwardsDeviceName() async throws {
        final class PairTransport: HomeTransport, @unchecked Sendable {
            private let lock = NSLock()
            private var seenBodies: [[String: Any]] = []
            var bodies: [[String: Any]] { lock.withLock { seenBodies } }
            let fingerprint = String(repeating: "A", count: 52)

            func identify(_ url: URL, within: TimeInterval) async throws -> String {
                fingerprint
            }

            func perform(_ request: HomeRequest) async throws -> HomeResponse {
                if case .json(let data) = request.body,
                   let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                    lock.withLock { seenBodies.append(body) }
                }
                let answer: [String: Any] = [
                    "home": ["id": "h-00000001", "version": "5b3c0d2", "floors": ["mac": "0.0.0"]],
                    "pass": "p-00000001", "unit": "macbook-pro-0002", "sources": [String: Any](),
                    "owner": [String](), "needs": [Any](), "calls": [Any](), "settings": [String: Any](),
                    "keyed": false, "turn": ["run": "0000000000057a27", "n": 1],
                ]
                return HomeResponse(status: 200, body: try JSONSerialization.data(withJSONObject: ["unit": "macbook-pro-0002", "answer": answer]))
            }
        }

        let transport = PairTransport()
        let folder = root.appendingPathComponent("ship", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let link = HomeLink(device: HomeLink.Device(kind: .mac, version: "1.0.0", model: "MacBookPro", serial4: "0002"),
                            credentials: FileCredentials(url: folder.appendingPathComponent("credentials.json")),
                            folder: folder, transport: transport)
        let pairURL = "lifestream://pair?code=12345678&host=100.64.0.2&port=4682&fp=\(transport.fingerprint)"

        let refusedAddress = await HomeCommands.pair(.address(name: "http://100.64.0.2:4680", code: "12345678"),
                                                     link: link, homeHere: { true }, deviceName: { "Work MacBook" })
        XCTAssertFalse(refusedAddress.ok)
        XCTAssertEqual(refusedAddress.message, HomeCommands.localHomeRefusal)

        let refusedLink = await HomeCommands.pair(.link(pairURL), link: link, homeHere: { true }, deviceName: { "Work MacBook" })
        XCTAssertFalse(refusedLink.ok)
        XCTAssertEqual(refusedLink.message, HomeCommands.localHomeRefusal)
        XCTAssertTrue(transport.bodies.isEmpty, "refused pairing reached transport")

        let loopback = await HomeCommands.pair(.address(name: "http://127.0.0.1:4680", code: "12345678"),
                                               link: link, homeHere: { true }, deviceName: { "Home Mac" })
        XCTAssertTrue(loopback.ok, loopback.message ?? "")
        XCTAssertEqual(transport.bodies.last?["name"] as? String, "Home Mac")

        let remoteLink = await HomeCommands.pair(.link(pairURL), link: link, homeHere: { false }, deviceName: { "Work MacBook" })
        XCTAssertTrue(remoteLink.ok, remoteLink.message ?? "")
        XCTAssertEqual(transport.bodies.last?["name"] as? String, "Work MacBook")

        let badLink = await HomeCommands.pair(.link("not-a-link"), link: link, homeHere: { false })
        XCTAssertFalse(badLink.ok)
        XCTAssertEqual(badLink.message, HomeCommands.badLinkWords)

        XCTAssertTrue(HomeCommands.describe(LinkFailure.refused(status: 409, code: "PAIR_UNIT_EXISTS", message: "already paired")).contains("pair --replace"))
        XCTAssertTrue(HomeCommands.describe(LinkFailure.noAnswer(sent: false)).contains("Couldn't reach"))
        XCTAssertTrue(HomeCommands.describe(LinkFailure.notTheHome).contains("didn't match"))
    }

    func testThePairResponseCarriesTheHomeLineAsTheCommandPrintsIt() throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let set = ControlHome(home: "https://home-a.example.com/", pass: "set", unit: "macbook-pro-0001")
        XCTAssertEqual(String(decoding: try encoder.encode(set), as: UTF8.self),
                       #"{"home":"https:\/\/home-a.example.com\/","pass":"set","unit":"macbook-pro-0001"}"#)
        XCTAssertEqual(String(decoding: try encoder.encode(ControlHome(home: nil, pass: "unset", unit: nil)), as: UTF8.self),
                       #"{"home":null,"pass":"unset","unit":null}"#)
        let carried = try JSONDecoder().decode(ControlResponse.self, from: try encoder.encode(ControlResponse(ok: true, state: "paired", home: set)))
        XCTAssertEqual(carried.home, set)
    }
}
