import AppKit
import Cockpit
import Combine
import HomeLink
import Recorder
import Shipping
import SwiftUI

@MainActor final class RemoteMacModel: ObservableObject {
    struct StoreRow: Identifiable, Equatable {
        let id: String
        let state: HomeLink.StoreState
        let asking: StoreAsking?
    }

    struct StoreSheet: Identifiable {
        let id: String
        let asking: StoreAsking
        let name: String
    }

    let needs: NeedsModel
    let lines: StatusLines
    let updates: Updates
    let grantAsk: GrantAsk
    let dragPanel: DragPanel
    let version: String

    @Published var grants: [Grant: Bool] = [:]
    @Published var asking: [Grant] = []
    @Published var denied: Set<Grant> = []
    @Published var homeAddress: String?
    @Published var pinned = false
    @Published var loginState: HomeAgents.AppLogin = .notRegistered
    @Published var loginError: String?
    @Published var pendingStores: [StoreRow] = []
    @Published var activeStore: StoreSheet?
    @Published var showingPairSheet = false
    @Published var syncing = false
    @Published var checkingReach = false
    @Published var autoUpdate: Bool
    @Published private(set) var shippingTick = 0

    private let link: @Sendable () -> HomeLink?
    private let stores: () -> DeclaredStores?
    private let shipNowAction: @MainActor () async -> Void
    private let knockAction: @MainActor () async -> Void
    private let storesChangedAction: @MainActor () -> Void
    private let refreshStoreAction: @MainActor (String) -> Void
    private let pairAction: @MainActor (ControlPair) async -> ControlResponse
    private let uninstallAction: @MainActor () -> Void
    private var cancellables: [AnyCancellable] = []

    init(needs: NeedsModel, lines: StatusLines, updates: Updates,
         ask: GrantAsk.System = .live,
         dragPanel: DragPanel? = nil,
         version: String = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "",
         link: @escaping @Sendable () -> HomeLink?,
         stores: @escaping () -> DeclaredStores?,
         shipNow: @escaping @MainActor () async -> Void,
         knock: @escaping @MainActor () async -> Void,
         storesChanged: @escaping @MainActor () -> Void,
         refreshStore: @escaping @MainActor (String) -> Void,
         pair: @escaping @MainActor (ControlPair) async -> ControlResponse,
         uninstall: @escaping @MainActor () -> Void) {
        self.needs = needs
        self.lines = lines
        self.updates = updates
        self.grantAsk = GrantAsk(system: ask)
        self.dragPanel = dragPanel ?? DragPanel(onScreen: true, screen: .live)
        self.version = version
        self.link = link
        self.stores = stores
        self.shipNowAction = shipNow
        self.knockAction = knock
        self.storesChangedAction = storesChanged
        self.refreshStoreAction = refreshStore
        self.pairAction = pair
        self.uninstallAction = uninstall
        self.autoUpdate = updates.installsAutomatically

        grantAsk.changed = { [weak self] in
            guard let self else { return }
            self.asking = self.grantAsk.asking
            self.denied = self.grantAsk.denied
        }
        grantAsk.reread = { [weak self] in
            await self?.readGrants()
        }
        grantAsk.guiding = { [weak self] grant in
            guard let self else { return }
            if let grant {
                self.dragPanel.show(DragPanel.switchOn(grant, app: Bundle.main.bundleURL))
            } else if self.dragPanel.shown?.beside == SystemSettings.id {
                self.dragPanel.close()
            }
        }
    }

    func start() {
        guard cancellables.isEmpty else { return }
        cancellables = [
            lines.objectWillChange.sink { [weak self] _ in
                Task { @MainActor in
                    self?.shippingTick += 1
                    self?.refreshStores()
                }
            },
            needs.objectWillChange.sink { [weak self] _ in
                Task { @MainActor in
                    self?.autoUpdate = self?.updates.installsAutomatically ?? true
                    self?.shippingTick += 1
                }
            },
        ]
    }

    var updatesAvailable: Bool { updates.available }

    var shippingPresentation: ShippingPresentation {
        ShippingPresentation(status: lines.shipper, running: syncing, reach: lines.reach,
                             onBattery: PowerMode.onBattery(), mobile: link()?.mobile(pressed: false),
                             clock: link()?.homeClock, homeHere: false)
    }

    var homeClock: HomeClock {
        link()?.homeClock ?? .placeholder(at: Date(), zone: .current)
    }

    func refresh() async {
        await readGrants()
        let readLink = link
        let info: (address: String?, pinned: Bool, login: HomeAgents.AppLogin) = await Task.detached {
            let current = readLink()
            let address = (try? current?.name())?.absoluteString
            let pinned = (try? current?.pin()) != nil
            return (address, pinned, HomeAgents.appLogin)
        }.value
        homeAddress = info.address
        pinned = info.pinned
        loginState = info.login
        autoUpdate = updates.installsAutomatically
        refreshStores()
        await needs.read()
    }

    func readGrants() async {
        grants = await Grant.current(telling: link)
    }

    func refreshStores() {
        guard let declared = stores() else {
            pendingStores = []
            return
        }
        let rows = declared.declarations.keys.sorted().compactMap { id -> StoreRow? in
            guard let state = declared.state(of: id), state == .asked || state == .refused else { return nil }
            return StoreRow(id: id, state: state, asking: declared.asking(id))
        }
        pendingStores = rows
    }

    func answerStore(_ answer: StoreConsent.Answer, to asking: StoreAsking) -> String? {
        guard let declared = stores() else { return HostRefusal.notHere.words }
        do {
            try declared.answer(answer, to: asking)
        } catch {
            return "Lifestream could not keep your answer on this Mac: \(error.localizedDescription)"
        }
        link()?.tell(stores: declared.stated())
        storesChangedAction()
        activeStore = nil
        refreshStores()
        Task {
            await knockAction()
            if answer == .allowed { refreshStoreAction(asking.connector) }
        }
        return nil
    }

    func syncNow() {
        guard !syncing else { return }
        syncing = true
        Task {
            await shipNowAction()
            syncing = false
            await refresh()
        }
    }

    func checkReach() {
        guard !checkingReach else { return }
        checkingReach = true
        Task {
            _ = await link()?.checkAgain()
            checkingReach = false
            await refresh()
        }
    }

    func setLogin(_ on: Bool) {
        if on, loginState == .requiresApproval {
            NSWorkspace.shared.open(Grant.openAtLogin.pane)
            return
        }
        loginError = nil
        Task {
            do {
                try await Task.detached {
                    if on { HomeAgents.openAtLogin() } else { try await HomeAgents.closeAtLogin() }
                }.value
            } catch {
                loginError = error.localizedDescription
            }
            loginState = await Task.detached { HomeAgents.appLogin }.value
        }
    }

    func setAutoUpdate(_ on: Bool) {
        guard updates.available else { return }
        updates.installsAutomatically = on
        autoUpdate = updates.installsAutomatically
    }

    func checkForUpdates() {
        updates.checkForUpdates()
    }

    func uninstall() {
        uninstallAction()
    }

    func pair(_ request: ControlPair) async -> ControlResponse {
        let response = await pairAction(request)
        if response.ok { await refresh() }
        return response
    }

    func stop() {
        cancellables.removeAll()
        grantAsk.end()
        dragPanel.close()
    }
}

struct RemoteMacWindow: View {
    @ObservedObject var model: RemoteMacModel
    @ObservedObject var needs: NeedsModel

    var body: some View {
        let _ = model.shippingTick
        let reach = model.lines.reach ?? HomeLink.ReachSnapshot(reach: .answering, lastReached: nil, revision: 0)
        let clock = model.homeClock
        let now = Date()
        let strip = ReachWords.strip(reach, device: .mac, clock: clock, now: now, homeHere: false)
        let diagnosis = ReachWords.diagnosis(reach, device: .mac, clock: clock, now: now)
        let shipping = model.shippingPresentation

        ScrollView {
            VStack(alignment: .leading, spacing: Cockpit.Space.s6) {
                if !needs.list.isEmpty {
                    needsSection
                }
                homeSection(strip: strip, diagnosis: diagnosis, shipping: shipping)
                permissionsSection
                if !model.pendingStores.isEmpty {
                    storesSection
                }
                thisMacSection
            }
            .padding(Cockpit.Space.s6)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .groundColor(Cockpit.Color.canvas)
        .sheet(isPresented: $model.showingPairSheet) {
            RemotePairSheet(pair: { await model.pair($0) },
                            cancel: { model.showingPairSheet = false },
                            paired: { model.showingPairSheet = false })
        }
        .sheet(item: $model.activeStore) { item in
            StoreConsentSheet(asking: item.asking, name: item.name) { choice in
                model.answerStore(choice, to: item.asking)
            }
        }
        .cockpitPlatform(.mac)
    }

    private var needsSection: some View {
        VStack(spacing: Cockpit.Space.s2) {
            ForEach(needs.list) { need in
                needBanner(need)
            }
        }
    }

    @ViewBuilder private func needBanner(_ need: Need) -> some View {
        switch need {
        case .filesRefused:
            StatusStrip(.needs, title: need.line, line: needs.refusals[need.id] ?? need.detail,
                        act: .init("Allow", busy: needs.working.contains(need.id)) { needs.allowFiles() })
        case .pairAgain:
            StatusStrip(.needs, title: need.line, line: need.detail,
                        act: .init("Pair again…") { model.showingPairSheet = true })
        case .updateReady:
            StatusStrip(.needs, title: need.line, line: need.detail,
                        act: .init("Restart to Update") { model.updates.restart() })
        case .updateFailed:
            StatusStrip(.needs, title: need.line, line: needs.refusals[need.id] ?? need.detail,
                        act: .init("Try again", busy: needs.working.contains(need.id)) { needs.retry() })
        default:
            NeedStrip(needs: needs, need: need) { _, _ in }
        }
    }

    private func homeSection(strip: ReachWords.Strip?, diagnosis: (title: String, line: String?, path: [ReachWords.Link])?,
                             shipping: ShippingPresentation) -> some View {
        SheetPart("Home & Sync") {
            VStack(alignment: .leading, spacing: Cockpit.Space.s3) {
                if let strip {
                    StatusStrip(Self.severity(strip.tone), title: strip.title, line: strip.line, since: strip.meta,
                                act: stripAct(strip.act))
                }
                if let diagnosis {
                    PathChecklist(diagnosis.title, line: diagnosis.line,
                                  links: diagnosis.path.map(Self.checklistLink),
                                  retry: .init("Check again", busy: model.checkingReach) { model.checkReach() })
                }
                SettingRow("Home", line: model.homeAddress ?? "Not paired", tag: model.pinned ? "Pinned" : nil) {
                    Button("Pair again…") { model.showingPairSheet = true }
                        .buttonStyle(.cockpit(.secondary))
                }
                SettingRow("Sync", line: shipping.label, separator: false) {
                    Button("Sync now") { model.syncNow() }
                        .buttonStyle(.cockpit(.secondary, busy: model.syncing))
                        .disabled(!shipping.canShipNow || model.syncing)
                }
            }
        }
    }

    private var permissionsSection: some View {
        SheetPart("Permissions") {
            ForEach(Grant.listed) { grant in
                let granted = model.grants[grant] == true
                let isAsking = model.asking.contains(grant)
                let isDenied = model.denied.contains(grant)
                SettingRow(grant.title,
                           problem: isDenied && !granted ? "Turn on Lifestream in System Settings, then come back." : nil,
                           line: grant.why,
                           separator: grant != Grant.listed.last,
                           tag: grant.optional ? "Optional" : nil,
                           asking: isAsking) {
                    if granted {
                        SettingValue("Allowed", done: true)
                    } else {
                        Button("Allow") { model.grantAsk.ask([grant]) }
                            .buttonStyle(.cockpit(.secondary, busy: isAsking))
                            .disabled(isAsking)
                    }
                }
            }
        }
    }

    private var storesSection: some View {
        SheetPart("App Data") {
            ForEach(model.pendingStores) { row in
                SettingRow(row.id,
                           line: row.state == .refused ? "Not allowed on this Mac" : "Waiting for permission to read on this Mac",
                           separator: row.id != model.pendingStores.last?.id) {
                    Button("Review…") {
                        if let asking = row.asking {
                            model.activeStore = RemoteMacModel.StoreSheet(id: row.id, asking: asking, name: row.id)
                        }
                    }
                    .buttonStyle(.cockpit(.secondary))
                    .disabled(row.asking == nil)
                }
            }
        }
    }

    private var thisMacSection: some View {
        let login = Binding(get: { model.loginState == .enabled }, set: { model.setLogin($0) })
        let autoUpdate = Binding(get: { model.autoUpdate }, set: { model.setAutoUpdate($0) })
        return SheetPart("This Mac & Updates") {
            SettingRow("Open at login", problem: model.loginError, line: Grant.openAtLogin.why) {
                Toggle("Open at login", isOn: login)
                    .labelsHidden()
                    .toggleStyle(.cockpit)
            }
            SettingRow("Version", value: model.version.isEmpty ? "Development" : model.version)
            SettingRow("Install updates automatically",
                       line: model.updatesAvailable ? "Installs when your Mac locks." : General.handBuilt.words) {
                Toggle("Install updates automatically", isOn: autoUpdate)
                    .labelsHidden()
                    .toggleStyle(.cockpit)
                    .disabled(!model.updatesAvailable)
            }
            SettingRow("Updates", line: model.updatesAvailable ? nil : General.handBuilt.words) {
                Button("Check for Updates…") { model.checkForUpdates() }
                    .buttonStyle(.cockpit(.secondary))
                    .disabled(!model.updatesAvailable)
            }
            SettingRow("Uninstall Lifestream", line: "Stops recording and syncing on this Mac.", separator: false) {
                Button("Uninstall Lifestream…") { model.uninstall() }
                    .buttonStyle(.cockpit(.secondary, tone: .warning))
            }
        }
    }

    private func stripAct(_ act: ReachWords.Act?) -> StatusStrip.Act? {
        guard let act else { return nil }
        switch act.do {
        case "pair":
            return .init(act.label) { model.showingPairSheet = true }
        case "probe":
            return .init(act.label, busy: model.checkingReach) { model.checkReach() }
        default:
            return nil
        }
    }

    private static func severity(_ tone: ReachWords.Tone) -> Cockpit.Severity {
        switch tone {
        case .warning: .stopped
        case .caution: .needs
        case .waiting: .waiting
        }
    }

    private static func checklistLink(_ link: ReachWords.Link) -> PathChecklist.Link {
        let state: PathChecklist.Link.State = switch link.state {
        case .passed: .passed
        case .failed: .failed
        case .unchecked: .unchecked
        }
        return PathChecklist.Link(link.id, name: link.name, state: state, value: link.value, fix: link.fix)
    }
}

@MainActor final class RemoteMacWindowController: NSWindowController, NSWindowDelegate {
    private static let frameName = "Lifestream Remote"

    let model: RemoteMacModel
    private let onScreen: Bool
    private var observers: [NSObjectProtocol] = []
    private(set) var isOpen = false

    init(model: RemoteMacModel, onScreen: Bool = true) {
        self.model = model
        self.onScreen = onScreen
        let hosting = NSHostingController(rootView: RemoteMacWindow(model: model, needs: model.needs))
        hosting.sizingOptions = []
        hosting.sceneBridgingOptions = []
        let size = NSSize(width: 560, height: 680)
        hosting.view.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentViewController: hosting)
        window.styleMask = [.titled, .closable, .miniaturizable, .resizable]
        window.title = "Lifestream"
        window.backgroundColor = NSColor(Cockpit.Color.canvas)
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        window.contentMinSize = NSSize(width: 480, height: 520)
        window.setContentSize(size)
        window.center()
        window.setFrameUsingName(Self.frameName)
        window.setFrameAutosaveName(Self.frameName)
        super.init(window: window)
        window.delegate = self
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    func present(pairSheet: Bool = false) {
        if !isOpen {
            isOpen = true
            model.start()
            startObserving()
        }
        if pairSheet { model.showingPairSheet = true }
        Task { await model.refresh() }
        guard onScreen, let window else { return }
        AppActivation.front(window, in: NSApp)
    }

    func refresh() {
        guard isOpen else { return }
        Task { await model.refresh() }
    }

    private func startObserving() {
        stopObserving()
        let center = NotificationCenter.default
        observers = [
            center.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    self?.model.grantAsk.cameBack()
                    await self?.model.refresh()
                }
            },
            center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.model.grantAsk.resigned() }
            },
        ]
    }

    private func stopObserving() {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
    }

    func windowWillClose(_ notification: Notification) {
        isOpen = false
        stopObserving()
        model.stop()
    }
}
