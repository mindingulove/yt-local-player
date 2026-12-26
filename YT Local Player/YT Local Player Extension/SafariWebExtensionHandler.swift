import Foundation
import SafariServices

private final class HelperHost: @unchecked Sendable {
    static let shared = HelperHost()
    let queue = DispatchQueue(label: "ytlocalplayer.helper")
    private var process: Process?
    private var input: Pipe?
    private var endpoint: [String: Any]?

    func start() throws -> [String: Any] {
        if process?.isRunning == true, let endpoint { return endpoint }
        let task = Process()
        task.executableURL = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/NativeHelper.app/Contents/MacOS/NativeHelper")
        let input = Pipe(), output = Pipe()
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
        self.input = input
        self.endpoint = endpoint
        return endpoint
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
            } else {
                value = ["error": "Unknown native request."]
            }
            response.userInfo = [SFExtensionMessageKey: value]
            context.completeRequest(returningItems: [response])
        }
    }
}
