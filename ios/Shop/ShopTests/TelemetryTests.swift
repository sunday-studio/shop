import Foundation
import Testing
@testable import Shop

@MainActor
struct TelemetryTests {
    private final class Sent: @unchecked Sendable { var requests: [URLRequest] = [] }

    @Test func offAddsNothing() {
        var request = URLRequest(url: URL(string: "http://shop.test/v1/receipts")!)
        #expect(Telemetry(config: nil).start(&request, path: "/v1/receipts") == nil)
        #expect(request.value(forHTTPHeaderField: "traceparent") == nil)
    }

    @Test func recordsThePatternNotThePath() async throws {
        let sent = Sent()
        let telemetry = Telemetry(config: .init(endpoint: URL(string: "http://collector.test:4318")!, sample: 1, logs: true)) { request in
            await MainActor.run { sent.requests.append(request) }
        }
        var request = URLRequest(url: URL(string: "http://shop.test/v1/products/barcode/8712345678906?q=secretword")!)
        let span = telemetry.start(&request, path: "/v1/products/barcode/8712345678906?q=secretword")
        #expect(request.value(forHTTPHeaderField: "traceparent")?.hasPrefix("00-") == true)
        telemetry.end(span, status: 500)
        await telemetry.flush()

        #expect(sent.requests.map { $0.url!.path() } == ["/v1/traces", "/v1/metrics", "/v1/logs"])
        let text = sent.requests.map { String(decoding: $0.httpBody!, as: UTF8.self) }.joined()
        #expect(text.contains("barcode"))
        #expect(!text.contains("8712345678906"))
        #expect(!text.contains("secretword"))
    }
}
