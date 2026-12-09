import Foundation
import XCTest
@testable import PhotoLibrary

final class GoneTests: XCTestCase {
    private static let day = Date(timeIntervalSince1970: 1_780_000_000)
    private static let still = PhotoResource(typeRaw: 1, uti: "public.heic", originalFilename: "IMG_0001.HEIC")
    private static let mac = Device(pastMoves: true, iCloud: true, charging: true, spare: 95_000_000_000, changeRoom: nil)

    private static func photo(_ id: String, at minutes: Double = 0) -> PhotoSnapshot {
        let taken = day.addingTimeInterval(minutes * 60)
        return PhotoSnapshot(localIdentifier: id, creationDate: taken, modificationDate: taken, resources: [still])
    }

    private static func library(_ ids: [String], access: PhotoAccess = .full) -> SyntheticLibrary {
        let synthetic = SyntheticLibrary(access: access)
        for (index, id) in ids.enumerated() { synthetic.put(photo(id, at: -Double(index))) }
        if access == .limited { synthetic.allow(.limited, selecting: Set(ids)) }
        return synthetic
    }

    private static func run(_ pass: PhotoPass, wanting ids: [String] = []) async -> PhotoPass.Report? {
        await pass.run(.init(seconds: 60), device: mac, bringingIn: false,
                       home: PhotoPass.Home(caughtUp: true, wanted: { _ in PassTests.wanting(ids) }))
    }

    private static func ids(_ entries: [PhotoEntry], _ kind: PhotoEntry.Kind) -> [String] {
        Array(Set(entries.filter { $0.kind == kind }.map { String($0.replayKey.split(separator: ":")[1]) })).sorted()
    }

    private static let four = ["A/L0/001", "B/L0/001", "C/L0/001", "D/L0/001"]

    func testADeletionThePrunedHistoryLostIsStatedGoneByTheNextWholeRead() async throws {
        let synthetic = Self.library(Self.four)
        let store = MemoryStore()
        let pass = PhotoPass(library: PhotoLibrary(synthetic), store: store)
        let first = await Self.run(pass)
        XCTAssertEqual(first?.unlisted, 0)
        synthetic.prune()
        synthetic.delete("C/L0/001")
        let reread = await Self.run(pass)
        XCTAssertEqual(reread?.paged, true)
        XCTAssertEqual([reread?.unlisted, reread?.gone], [1, 1])
        XCTAssertNil(reread?.unlistedHeld)
        XCTAssertEqual(Self.ids(store.entries, .gone), ["C/L0/001"])
        let statedLive = try await store.statedLive()
        XCTAssertEqual(statedLive, ["A/L0/001", "B/L0/001", "D/L0/001"])
    }

    func testAPhotoTheHistoryNamesChangedButTheLibraryNoLongerReturnsIsStatedGone() async throws {
        let synthetic = Self.library(Self.four)
        let store = MemoryStore()
        let pass = PhotoPass(library: PhotoLibrary(synthetic), store: store)
        _ = await Self.run(pass)
        synthetic.replace("B/L0/001", with: Self.photo("B2/L0/001", at: 1))
        let changed = await Self.run(pass)
        XCTAssertEqual([changed?.snapshots, changed?.gone], [1, 1], "the new photo stated, the one it replaced gone")
        XCTAssertEqual(Self.ids(store.entries, .gone), ["B/L0/001"])
        XCTAssertTrue(Self.ids(store.entries, .asset).contains("B2/L0/001"))
    }

    func testAPhotoSavedOverByANewOneIsStatedGoneWhenTheHistoryNamesItDeleted() async throws {
        let synthetic = Self.library(Self.four)
        let store = MemoryStore()
        let pass = PhotoPass(library: PhotoLibrary(synthetic), store: store)
        _ = await Self.run(pass)
        synthetic.delete("A/L0/001")
        synthetic.put(Self.photo("A2/L0/001", at: 1))
        let saved = await Self.run(pass)
        XCTAssertEqual([saved?.snapshots, saved?.gone], [1, 1])
        XCTAssertEqual(Self.ids(store.entries, .gone), ["A/L0/001"])
    }

    func testAWantedPhotoTheLibraryNoLongerHoldsIsStatedGoneNeverRefused() async throws {
        let synthetic = Self.library(Self.four)
        let store = UnindexedStore()
        let pass = PhotoPass(library: PhotoLibrary(synthetic), store: store)
        _ = await Self.run(pass)
        synthetic.prune()
        synthetic.delete("D/L0/001")
        let reread = await Self.run(pass)
        XCTAssertEqual(reread?.gone, 0, "a store with no index states nothing gone from the listing")
        let taken = await Self.run(pass, wanting: ["D/L0/001"])
        XCTAssertEqual([taken?.gone, taken?.refused], [1, 0])
        XCTAssertEqual(Self.ids(store.kept.entries, .gone), ["D/L0/001"])
        XCTAssertEqual(Self.ids(store.kept.entries, .availability), [], "no not_found refusal")
    }

    func testALimitedSelectionThatShrinksStatesNothingGone() async throws {
        let synthetic = Self.library(Self.four, access: .limited)
        let store = MemoryStore()
        let pass = PhotoPass(library: PhotoLibrary(synthetic), store: store)
        _ = await Self.run(pass)
        synthetic.allow(.limited, selecting: ["A/L0/001"])
        let shrunk = await Self.run(pass)
        synthetic.prune()
        let reread = await Self.run(pass)
        XCTAssertEqual([shrunk?.gone, reread?.gone], [0, 0])
        XCTAssertNil(reread?.unlisted, "no listing under Limited")
        XCTAssertEqual(Self.ids(store.entries, .gone), [])
    }

    func testAListingThatLacksMoreThanHalfOfTheStatedPhotosStatesNothingGoneAndHalfStatesThem() async throws {
        func reread(deleting deleted: [String]) async -> (PhotoPass.Report?, MemoryStore) {
            let synthetic = Self.library(Self.four)
            let store = MemoryStore()
            let pass = PhotoPass(library: PhotoLibrary(synthetic), store: store)
            _ = await Self.run(pass)
            synthetic.prune()
            for id in deleted { synthetic.delete(id) }
            return (await Self.run(pass), store)
        }
        let (most, mostStore) = await reread(deleting: Array(Self.four.prefix(3)))
        XCTAssertEqual(most?.unlistedHeld, 3, "the pass says what the listing lacked")
        XCTAssertEqual([most?.unlisted, most?.gone], [nil, 0])
        XCTAssertEqual(Self.ids(mostStore.entries, .gone), [])

        let (empty, emptyStore) = await reread(deleting: Self.four)
        XCTAssertEqual(empty?.unlistedHeld, 4, "an empty listing erases nothing")
        XCTAssertEqual(Self.ids(emptyStore.entries, .gone), [])

        let (half, halfStore) = await reread(deleting: Array(Self.four.prefix(2)))
        XCTAssertEqual([half?.unlisted, half?.gone], [2, 2], "half is within PhotoPass.mostUnlisted")
        XCTAssertEqual(Self.ids(halfStore.entries, .gone), ["A/L0/001", "B/L0/001"])
    }
}
