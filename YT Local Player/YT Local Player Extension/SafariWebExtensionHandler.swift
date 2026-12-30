import Foundation
import SafariServices

private final class HelperHost: @unchecked Sendable {
    static let shared = HelperHost()
    let queue = DispatchQueue(label: "ytlocalplayer.helper")
    private var process: Process?
    private var input: Pipe?
    private var output: Pipe?
    private var endpoint: [String: Any]?

    func start() throws -> [String: Any] {
        if process?.isRunning == true, let endpoint { return endpoint }
        let task = Process()
        task.executableURL = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/NativeHelper.app/Contents/MacOS/NativeHelper")
        let input = Pipe(), output = Pipe()
        let library = try FileManager.default.url(for: .libraryDirectory, in: .userDomainMask,
                                                  appropriateFor: nil, create: true)
        var environment = ProcessInfo.processInfo.environment
        environment["YLP_DIAGNOSTIC_DIR"] = library.appendingPathComponent("Logs/YT Local Player").path
        task.environment = environment
        task.standardInput = input
        task.standardOutput = output
        try task.run()
        // A failed cold start must also unblock the pipe reader.
        let timeout = DispatchWorkItem { if task.isRunning { task.terminate() } }
        DispatchQueue.global().asyncAfter(deadline: .now() + 15, execute: timeout)
        defer { timeout.cancel() }
        let data = output.fileHandleForReading.availableData
        guard let endpoint = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let port = endpoint["port"] as? Int, (1...65535).contains(port),
              let token = endpoint["token"] as? String, token.count == 64 else {
            if task.isRunning { task.terminate() }
            throw NSError(domain: "LocalPlayer", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "The bundled helper exited before it opened its local connection."
            ])
        }
        self.process = task
        self.output = output
        self.input = input
        self.endpoint = endpoint
        return endpoint
    }

    func prepare(_ payload: String) throws -> [String: Any] {
        let endpoint = try start()
        guard let task = process, let input, let output, payload.utf8.count <= 262144,
              !payload.contains("\n"), !payload.contains("\r") else {
            throw CocoaError(.fileWriteUnknown)
        }
        let timeout = DispatchWorkItem { if task.isRunning { task.terminate() } }
        DispatchQueue.global().asyncAfter(deadline: .now() + 10, execute: timeout)
        defer { timeout.cancel() }
        try input.fileHandleForWriting.write(contentsOf: Data((payload + "\n").utf8))
        var data = Data()
        while data.last != 10 && data.count < 65536 {
            let chunk = output.fileHandleForReading.availableData
            guard !chunk.isEmpty else { throw CocoaError(.fileReadUnknown) }
            data.append(chunk)
        }
        guard let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return ["endpoint": endpoint, "result": result]
    }

}

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        let request = context.inputItems.first as? NSExtensionItem
        let message = request?.userInfo?[SFExtensionMessageKey] as? [String: String]
        HelperHost.shared.queue.async {
            let response = NSExtensionItem()
            let value: [String: Any]
            if message?["type"] == "startHelper" {
                do { value = try HelperHost.shared.start() }
                catch { value = ["error": error.localizedDescription] }
            } else if message?["type"] == "prepare", let payload = message?["payload"] {
                do { value = try HelperHost.shared.prepare(payload) }
                catch { value = ["error": "The bundled helper could not prepare playback."] }
            } else {
                value = ["error": "Unknown native request."]
            }
            response.userInfo = [SFExtensionMessageKey: value]
            context.completeRequest(returningItems: [response])
        }
    }
}
