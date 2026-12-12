import Audio
import DeviceFiles
import Foundation
import HomeLink
import Recorder
import Shipping

@MainActor final class MacWork {
    @MainActor final class Slot {
        private(set) var work: MacWork?

        func begin(_ options: Options, process: MacProcess, link: HomeLink?) -> MacWork? {
            guard work == nil, let files = process.files, let link else { return nil }
            let made = MacWork(options: options, process: process, files: files, link: link)
            work = made
            return made
        }
    }

    let recorder: Recorder
    let audio: AudioRecorder
    let settings: MacSettings
    let shipping: ShippingCoordinator
    let imports: Imports
    let control: ControlResponder
    let carry: AudioCarry
    let diagnostics: AppDiagnostics
    let link: HomeLink
    var onPaired: @MainActor () async -> Void = {}
    var mayPair: @MainActor () -> String? = { nil }
    private var pairingInFlight = false

    init(options: Options, process: MacProcess, files: DeviceFiles, link: HomeLink) {
        self.link = link
        let logs = RecorderLogs(options, files: files, scratch: process.scratch)
        audio = logs.audio
        let recorder = Recorder.live(options, process: process, logs: logs)
        self.recorder = recorder
        let settings = MacSettings(file: MacLink.settingsFile, defaults: ScreenSettings.defaults(options, modes: logs.modes),
                                   files: files)
        self.settings = settings
        let homeFree = HomeFree()
        let limits = MacLimits(disk: logs.disk, link: link)
        let heard = ImportsHeard()
        let shipping = ShippingCoordinator(options: options, scratch: process.scratch, logs: logs, link: link, settings: settings, homeFree: homeFree, limits: limits,
                                           imports: heard)
        self.shipping = shipping
        logs.wakes.attach { [weak shipping] product in
            Task { @MainActor in shipping?.noteChanged(product: product) }
        }
        ScreenSettings.join(settings, recorder, knock: { Task { await shipping.knock() } })
        var runPair: (@MainActor (ControlPair) async -> ControlResponse)?
        control = ControlResponder(recorder: recorder, ship: { await shipping.shipNow().outcome }, pair: { request in
            guard let runPair else { return ControlResponse(ok: false, state: "unavailable") }
            return await runPair(request)
        })
        let imports = Imports(world: .live(link: link, files: files, scratch: process.scratch, ship: { shipping.shipSoon() }, homeFree: homeFree,
                                           disk: limits.disk))
        heard.imports = imports
        self.imports = imports
        carry = AudioCarry(directory: options.directory, files: files)
        diagnostics = AppDiagnostics(directory: options.directory, plain: process.plain)
        diagnostics.start()
        runPair = { [weak self] request in
            guard let self else { return ControlResponse(ok: false, state: "unavailable") }
            return await self.pair(request)
        }
    }

    func pair(_ request: ControlPair) async -> ControlResponse {
        if let blocked = mayPair() {
            return ControlResponse(ok: false, state: "busy", message: blocked)
        }
        guard !pairingInFlight else {
            return ControlResponse(ok: false, state: "busy", message: "Lifestream is already pairing this Mac.")
        }
        pairingInFlight = true
        defer { pairingInFlight = false }
        let response = await HomeCommands.pair(request, link: link)
        if response.ok {
            await shipping.paired()
            await onPaired()
        }
        return response
    }
}
