import Foundation
import XCTest
@testable import PhotoLibrary

final class UnfetchableTests: XCTestCase {
    private static let day = Date(timeIntervalSince1970: 1_780_000_000)
    private static let still = PhotoResource(typeRaw: 1, uti: "public.heic", originalFilename: "IMG_0001.HEIC")
    private static let motion = PhotoResource(typeRaw: 9, uti: "com.apple.quicktime-movie", originalFilename: "IMG_0001.MOV")
    private static let charging = Device(pastMoves: true, iCloud: true, charging: true, spare: 95_000_000_000, changeRoom: nil)
    private static let onBattery = Device(pastMoves: true, iCloud: true, charging: false, spare: 95_000_000_000, changeRoom: nil)

    private final class Clock: @unchecked Sendable {
        private let lock = NSLock()
        private var date = UnfetchableTests.day
        var now: Date { lock.withLock { date } }
        func pass(_ seconds: TimeInterval) { lock.withLock { date += seconds } }
    }

    private struct Rig {
        let synthetic = SyntheticLibrary()
        let store = MemoryStore()
        let clock = Clock()
        let pass: PhotoPass
        let home: PhotoPass.Home

        init(wanting ids: [String], files: [String] = ["photo"]) {
            let clock = self.clock
            pass = PhotoPass(library: PhotoLibrary(synthetic), store: store, now: { clock.now })
            home = PhotoPass.Home(caughtUp: true, wanted: { _ in PassTests.wanting(ids, files: files) })
        }

        func run(_ device: Device = UnfetchableTests.charging) async -> PhotoPass.Report? {
            await pass.run(.init(seconds: 60), device: device, bringingIn: false, home: home)
        }

        func tryAgain(_ device: Device = UnfetchableTests.charging) async -> PhotoPass.Report? {
            clock.pass(PhotoPass.triesApart)
            return await run(device)
        }

        var reasons: [[String?]] {
            store.entries.filter { $0.kind == .availability }.map { entry in
                let object = (try? JSONSerialization.jsonObject(with: entry.payload)) as? [String: Any]
                return ((object?["resources"] as? [[String: Any]]) ?? []).map { $0["not_local_reason"] as? String }
            }
        }
    }

    private static func photo(_ id: String, _ resources: [PhotoResource] = [still]) -> PhotoSnapshot {
        PhotoSnapshot(localIdentifier: id, creationDate: day, modificationDate: day, resources: resources)
    }

    func testAFileThatNeverComesWithTheNetworkIsRefusedOnItsLastTryAndNotBefore() async throws {
        let rig = Rig(wanting: ["NEVER/L0/001"], files: ["photo", "pairedVideo"])
        rig.synthetic.put(Self.photo("NEVER/L0/001", [Self.still, Self.motion]), files: [.here(Data("the still".utf8)), .offline])
        let read = await rig.run()
        XCTAssertEqual(read?.paged, true, "the library is read whole before any file is asked")
        for attempt in 1..<PhotoPass.refusedAfter {
            let report = await rig.tryAgain()
            XCTAssertEqual(report?.refused, 0, "try \(attempt) refuses nothing")
            let again = await rig.run()
            XCTAssertEqual(again?.refused, 0, "a pass within the hour of the last try counts no try")
            XCTAssertEqual(rig.reasons, [], "a file to come later states nothing")
        }
        let last = await rig.tryAgain()
        XCTAssertEqual(last?.refused, 1, "the last try states the file refused")
        XCTAssertEqual(rig.reasons, [[nil, "download_failed"]], "the still it holds lands beside the refused video")
        let held = try XCTUnwrap(rig.store.entries.last { $0.kind == .availability })
        let resources = try XCTUnwrap((try JSONSerialization.jsonObject(with: held.payload) as? [String: Any])?["resources"] as? [[String: Any]])
        XCTAssertEqual((resources[0]["blob"] as? [String: Any])?["hash"] as? String, Wire.sha256(Data("the still".utf8)))
    }

    func testAFileLaterWithoutTheNetworkNeverCountsATry() async throws {
        let rig = Rig(wanting: ["CLOUD/L0/001"])
        rig.synthetic.put(Self.photo("CLOUD/L0/001"), files: [.offline])
        _ = await rig.run(Self.onBattery)
        for _ in 0..<(2 * PhotoPass.refusedAfter) {
            let onBattery = await rig.tryAgain(Self.onBattery)
            XCTAssertEqual(onBattery?.refused, 0, "no iCloud on battery, so no try")
        }
        for attempt in 1..<PhotoPass.refusedAfter {
            let counted = await rig.tryAgain()
            XCTAssertEqual(counted?.refused, 0, "try \(attempt) with the network is the first tries counted")
        }
        let last = await rig.tryAgain()
        XCTAssertEqual(last?.refused, 1)
    }

    func testAFileTheCameraIsStillWritingNeverCountsATry() async throws {
        let rig = Rig(wanting: ["WRITING/L0/001"])
        rig.synthetic.put(Self.photo("WRITING/L0/001"), files: [.here(Data())])
        _ = await rig.run()
        for _ in 0...PhotoPass.refusedAfter {
            let writing = await rig.tryAgain()
            XCTAssertEqual(writing?.refused, 0, "a file of 0 bytes is never asked, so never refused")
        }
        rig.synthetic.finishWriting("WRITING/L0/001", files: [.here(Data("written".utf8))])
        let landed = await rig.tryAgain()
        XCTAssertEqual([landed?.files, landed?.refused], [1, 0])
        XCTAssertEqual(rig.reasons, [[nil]])
    }

    func testAFileThatComesOnALaterTryLandsAndIsNeverRefused() async throws {
        let rig = Rig(wanting: ["SLOW/L0/001"])
        rig.synthetic.put(Self.photo("SLOW/L0/001"), files: [.offline])
        _ = await rig.run()
        for _ in 1..<PhotoPass.refusedAfter { _ = await rig.tryAgain() }
        rig.synthetic.finishWriting("SLOW/L0/001", files: [.inCloud(Data("at last".utf8))])
        let landed = await rig.tryAgain()
        XCTAssertEqual([landed?.files, landed?.refused], [1, 0])
        XCTAssertEqual(rig.synthetic.downloads, 1)
        XCTAssertEqual(rig.reasons, [[nil]])
    }

    func testAStateWrittenBeforeTriesStillReads() async throws {
        let store = MemoryStore()
        try store.writeState(Data(#"{"later":["A/L0/001"],"owed":["B/L0/001"]}"#.utf8))
        let pass = PhotoPass(library: PhotoLibrary(SyntheticLibrary()), store: store)
        let state = await pass.state()
        XCTAssertEqual(state.later, ["A/L0/001"])
        XCTAssertEqual(state.owed, ["B/L0/001"], "the state decodes whole, not as none")
    }
}
