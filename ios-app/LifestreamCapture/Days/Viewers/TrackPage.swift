import Cockpit
import HomeLink
import LifestreamCaptureCore
import SwiftUI

struct TrackPage: View {
    let track: String
    let artist: String?
    @ObservedObject private var home = HomeToday.shared
    @State private var read: Read = .reading
    @State private var more = false
    @State private var olderFailed: LifeReader.Failure?

    enum Read: Equatable {
        case reading
        case read(Heard)
        case failed(LifeReader.Failure)
    }

    struct Heard: Equatable {
        var total: Int
        var firstDay: String?
        var lastDay: String?
        var album: String?
        var bars: [HomeLink.Pages.TrackBar]
        var plays: [HomeLink.Pages.TrackPlay]
        var next: String?
    }

    var body: some View {
        OnePage(track) {
            head
            switch read {
            case .reading:
                WaitLine()
            case .failed(let failure):
                InPlaceLine(PeopleWords.failure(failure) ?? "Couldn't read these plays.") { Task { await load() } }
            case .read(let heard):
                FigureRow([.init(Words.count(heard.total), heard.total == 1 ? "play" : "plays"),
                           .init(heard.firstDay.map { day($0) } ?? "–", "first"),
                           .init(heard.lastDay.map { day($0) } ?? "–", "last")])
                    .padding(.horizontal, -Cockpit.Gap.edge)
                WeekFigure(Words.count(heard.total), words: heard.total == 1 ? "play" : "plays",
                           bars: heard.bars.map { WeekFigure.Bar(count: $0.plays, noun: $0.plays == 1 ? "play" : "plays",
                                                                 when: Words.monthYear(ofDay: $0.month + "-01")) },
                           labels: heard.bars.map { String(Words.shortMonth(ofDay: $0.month + "-01").prefix(1)) }, bare: true,
                           marked: .none)
                if !heard.plays.isEmpty {
                    VStack(alignment: .leading, spacing: Cockpit.Gap.group) {
                        SectionLabel("Plays")
                        Card(group: true, flat: true) {
                            ForEach(Array(heard.plays.enumerated()), id: \.element.id) { index, play in
                                ListRow(day(play.day, long: true), value: [play.clock.isEmpty ? nil : play.clock, play.app].compactMap { $0 }
                                    .joined(separator: Words.dot), separator: index < heard.plays.count - 1)
                                    .onAppear {
                                        if index == heard.plays.count - 1 { Task { await older() } }
                                    }
                            }
                        }
                        if !more, let olderFailed {
                            InPlaceLine(PeopleWords.failure(olderFailed) ?? "Couldn't read more plays.") { Task { await older() } }
                        }
                    }
                }
            }
        }
        .accessibilityIdentifier("listening.track")
        .task(id: track + (artist ?? "")) { await load() }
    }

    private var head: some View {
        HStack(spacing: Cockpit.Space.s4) {
            IconTile(.listening, side: Cockpit.Size.avatarTile, ink: Cockpit.Color.textSecondary)
            VStack(alignment: .leading, spacing: Cockpit.Space.s1) {
                Text(track)
                    .cockpit(.title1)
                    .foregroundStyle(Cockpit.Color.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                let album = if case .read(let heard) = read { heard.album } else { String?.none }
                let by = [artist, album].compactMap { $0 }.joined(separator: Words.dot)
                if !by.isEmpty {
                    Text(by).cockpit(.subhead).foregroundStyle(Cockpit.Color.textSecondary)
                }
            }
        }
    }

    private func day(_ day: String, long: Bool = false) -> String {
        long ? Words.dateTitle(day, today: home.today) : Words.shortDay(day, weekday: false, today: home.today)
    }

    private func load() async {
        read = .reading
        olderFailed = nil
        do {
            let page = try await AppRuntime.shared.life.trackPage(track: track, artist: artist)
            read = .read(Heard(total: page.total, firstDay: page.firstDay, lastDay: page.lastDay, album: page.album,
                               bars: page.bars, plays: page.plays, next: page.next))
        } catch is CancellationError {
            return
        } catch {
            read = .failed((error as? LifeReader.Failure) ?? .refused(String(describing: error)))
        }
    }

    private func older() async {
        guard case .read(var heard) = read, let cursor = heard.next, !more else { return }
        more = true
        defer { more = false }
        let page: HomeLink.Pages.Track
        do {
            page = try await AppRuntime.shared.life.trackPage(track: track, artist: artist, cursor: cursor)
        } catch is HomeLink.CursorExpired {
            olderFailed = nil
            await load()
            return
        } catch {
            if !(error is CancellationError) { olderFailed = (error as? LifeReader.Failure) ?? .refused(String(describing: error)) }
            return
        }
        olderFailed = nil
        heard.plays += page.plays
        heard.album = heard.album ?? page.album
        heard.next = page.next
        read = .read(heard)
    }
}
