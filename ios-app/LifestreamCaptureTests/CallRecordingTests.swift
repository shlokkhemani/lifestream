import Foundation
import HomeLink
import XCTest

@testable import Lifestream

@MainActor
final class CallRecordingTests: XCTestCase {
    private static let states = [
        "done", "joined", "transcribing", "off", "unset", "untimed", "audio", "older", "failed", "stopped", "unsummarised", "summary-choose",
    ]

    private func answer(_ state: String) throws -> Data {
        let url = try XCTUnwrap(Bundle.main.url(forResource: "moment.2026-10-05-call-\(state)", withExtension: "json", subdirectory: "pages/canned"),
                                "pages/canned/moment.2026-10-05-call-\(state).json")
        return try Data(contentsOf: url)
    }

    private func recording(_ data: Data, _ state: String) throws -> HomeLink.Pages.CallRecording {
        let page = try JSONDecoder().decode(HomeLink.Pages.Moment.self, from: data)
        let found: HomeLink.Pages.CallRecording? = if case let .call(_, _, _, _, _, recording) = page.moment?.view { recording } else { nil }
        return try XCTUnwrap(found, "\(state): the answer holds a call recording")
    }

    private func laid(_ state: String) throws -> CallRecordingView.Laid {
        CallRecordingView.laid(try recording(answer(state), state))
    }

    private static func strings(_ value: Any) -> Set<String> {
        switch value {
        case let text as String: [text]
        case let list as [Any]: list.reduce(into: Set<String>()) { $0.formUnion(strings($1)) }
        case let object as [String: Any]: object.values.reduce(into: Set<String>()) { $0.formUnion(strings($1)) }
        default: []
        }
    }

    private static func drawn(_ laid: CallRecordingView.Laid) -> [String] {
        let made = [laid.summarised, laid.made].compactMap { $0 }
        return [laid.summary, laid.stopped].compactMap { $0 }
            + made.compactMap(\.line)
            + made.flatMap { $0.choose.flatMap { [$0.words, $0.note].compactMap { $0 } } }
    }

    func testEveryStateDrawsOnlyTheAnswersCopy() throws {
        for state in Self.states {
            let data = try answer(state)
            let said = Self.strings(try JSONSerialization.jsonObject(with: data))
            let laid = CallRecordingView.laid(try recording(data, state))
            for line in Self.drawn(laid) {
                XCTAssertTrue(said.contains(line), "\(state): \"\(line)\" is the answer's, never the app's")
            }
        }
    }

    func testEachStateSaysTheAnswersLineAndOffersItsSteps() throws {
        let cases: [(state: String, line: String?, verb: String?, steps: [String])] = [
            ("transcribing", "Transcribing, 2 of 4 parts", nil, []),
            ("off", nil, "Transcribe now", ["Model B"]),
            ("unset", "Choose a model for Call transcripts", "Transcribe now", ["Model C", "Model B"]),
            ("untimed", "Needs a model that times its words", nil, []),
            ("audio", "Audio cannot be hidden. Choose a model on this Mac, or send parts of calls as they are.", "Transcribe now", ["Model C"]),
            ("older", "Older than this stream's range", "Transcribe now", ["Model B"]),
            ("failed", "2 parts couldn't be read", "Transcribe now", ["Model C"]),
        ]
        for (state, line, verb, steps) in cases {
            let made = try XCTUnwrap(try laid(state).made, state)
            XCTAssertEqual(made.line, line, state)
            XCTAssertEqual(made.choose.map(\.words), steps, state)
            XCTAssertEqual(steps.isEmpty ? nil : Inspector.MadeVerb.transcribe.label(made.state), verb, "\(state): the app's shared verb")
        }
        let summary = try XCTUnwrap(try laid("summary-choose").summarised)
        XCTAssertEqual([summary.line, Inspector.MadeVerb.summarise.label(summary.state)], ["Choose a model for Call summaries", "Summarise now"])
        XCTAssertEqual(summary.choose.map(\.words), ["Model B"])
        let off = try XCTUnwrap(try laid("unsummarised").summarised)
        XCTAssertEqual(off.state, .off)
        XCTAssertNil(off.line, "switched off: no line")
        XCTAssertTrue(off.choose.isEmpty, "and no step")
    }

    func testTheStoppedLineIsTheHomesAndOnlyWhereItStopped() throws {
        XCTAssertEqual(try laid("stopped").stopped, "You stopped recording at 14:14")
        for state in Self.states where state != "stopped" {
            XCTAssertNil(try laid(state).stopped, state)
        }
    }

    func testOneModelOnOneDayIsSaidOnceAtTheTranscriptsEndAndTwoUnderTheirOwnBlocks() throws {
        let done = try laid("done")
        XCTAssertEqual(done.made?.line, "Model A · today", "under the transcript")
        XCTAssertEqual(done.summarised?.state, .done)
        XCTAssertNil(done.summarised?.line, "never again under the summary")

        var json = try XCTUnwrap(try JSONSerialization.jsonObject(with: answer("done")) as? [String: Any])
        var moment = try XCTUnwrap(json["moment"] as? [String: Any])
        var view = try XCTUnwrap(moment["view"] as? [String: Any])
        var call = try XCTUnwrap(view["recording"] as? [String: Any])
        var summarised = try XCTUnwrap(call["summarised"] as? [String: Any])
        summarised["by"] = "Model B"
        summarised["line"] = "Model B · today"
        call["summarised"] = summarised
        view["recording"] = call
        moment["view"] = view
        json["moment"] = moment
        let two = CallRecordingView.laid(try recording(JSONSerialization.data(withJSONObject: json), "done, two models"))
        XCTAssertEqual([two.summarised?.line, two.made?.line], ["Model B · today", "Model A · today"], "each under its own block")
    }

    private func moment(_ state: String) throws -> HomeLink.Pages.DayMoment {
        try XCTUnwrap(try JSONDecoder().decode(HomeLink.Pages.Moment.self, from: answer(state)).moment, state)
    }

    func testATurnThatFailsToPlaySaysTheAnswersLineForARecording() throws {
        for state in Self.states {
            let recording = try recording(answer(state), state)
            XCTAssertEqual(recording.unplayed, "This recording didn't play.", "\(state): the home's line, never the voice note's")
            XCTAssertEqual(CallRecordingView.words(.unplayable, of: recording), recording.unplayed, state)
        }
    }

    func testTheHeadLineSaysWhoCalledFromTheAnswerAndTheProductsAsSent() throws {
        let joined = try moment("joined")
        XCTAssertEqual(joined.way, "They called")
        XCTAssertTrue(MomentReading.when(joined, alone: nil).hasSuffix("They called"), "time · length · who called")
        XCTAssertEqual(MomentReading.source(joined), "Phone call")
        let alone = try moment("done")
        XCTAssertNil(alone.way)
        XCTAssertFalse(MomentReading.when(alone, alone: nil).contains("called"), "no call record, no way")
        XCTAssertEqual(alone.title, "Zoom")
        XCTAssertNil(MomentReading.source(alone), "the home sends no product the title names: the app filters nothing")
    }

    func testANeedNoStepMeetsSaysItsLineAloneAsAStreamsRowDoes() throws {
        let made = try XCTUnwrap(try recording(answer("untimed"), "untimed").made)
        XCTAssertEqual([made.line, made.opens?.rawValue], ["Needs a model that times its words", "providers"])
        let laid = try XCTUnwrap(try laid("untimed").made)
        XCTAssertEqual([laid.line], ["Needs a model that times its words"], "no Providers page on the iPhone: the line, its mark, no act")
        XCTAssertTrue(laid.choose.isEmpty)
    }

    func testEveryTurnPlaysFromItsStartToItsOwnEnd() throws {
        for state in ["done", "joined"] {
            let turns = try recording(answer(state), state).turns
            XCTAssertFalse(turns.isEmpty, state)
            for (index, turn) in turns.enumerated() {
                let heard = try XCTUnwrap(turn.heard, "\(state) turn \(index)")
                XCTAssertLessThan(heard.fromMs, heard.toMs, "\(state) turn \(index): its play has an end after its start")
            }
        }
    }
}
