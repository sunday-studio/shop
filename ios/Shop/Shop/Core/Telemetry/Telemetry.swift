import Foundation

/// OpenTelemetry for the app: a span, a duration metric and (opt-in) an error log per server call, sent as
/// OTLP/HTTP JSON. Off unless an endpoint is set (`SHOP_OTLP_ENDPOINT` in Config/Local.xcconfig, or the
/// launch argument `-SHOP_OTLP_ENDPOINT http://host:4318`).
///
/// Same rules as the server: routes are patterns, never paths with ids; no query, body, header or error
/// text is ever recorded. The `traceparent` header continues each trace on the server.
@MainActor
final class Telemetry {
    static let shared = Telemetry(config: .fromApp())

    struct Config: Sendable {
        var endpoint: URL
        var sample: Double = 0.1
        var logs = false

        static func fromApp(_ defaults: UserDefaults = .standard, _ bundle: Bundle = .main) -> Config? {
            func value(_ key: String) -> String? {
                let raw = defaults.string(forKey: key) ?? bundle.object(forInfoDictionaryKey: key) as? String
                let trimmed = raw?.trimmingCharacters(in: .whitespaces) ?? ""
                return trimmed.isEmpty ? nil : trimmed
            }
            guard let text = value("SHOP_OTLP_ENDPOINT"), let url = URL(string: text), url.host() != nil else { return nil }
            return Config(endpoint: url,
                          sample: value("SHOP_OTLP_SAMPLE").flatMap(Double.init) ?? 0.1,
                          logs: value("SHOP_OTLP_LOGS")?.lowercased() == "on")
        }
    }

    struct Span {
        let traceID = Telemetry.hex(16)
        let spanID = Telemetry.hex(8)
        let method: String
        let route: String
        let sampled: Bool
        let start = Date()

        var traceparent: String { "00-\(traceID)-\(spanID)-\(sampled ? "01" : "00")" }
    }

    private let config: Config?
    private let send: @Sendable (URLRequest) async -> Void
    private var spans: [[String: Any]] = []
    private var points: [[String: Any]] = []
    private var logs: [[String: Any]] = []
    private var flushing: Task<Void, Never>?

    init(config: Config?, send: @escaping @Sendable (URLRequest) async -> Void = { _ = try? await URLSession.shared.data(for: $0) }) {
        self.config = config
        self.send = send
    }

    /// Starts a span and adds its `traceparent` to the request. Nil (and no header) when telemetry is off.
    func start(_ request: inout URLRequest, path: String) -> Span? {
        guard let config else { return nil }
        let span = Span(method: request.httpMethod ?? "GET", route: Self.route(path), sampled: Double.random(in: 0..<1) < config.sample)
        request.setValue(span.traceparent, forHTTPHeaderField: "traceparent")
        return span
    }

    /// `status` is nil when no answer came; `error` is a fixed word such as "offline".
    func end(_ span: Span?, status: Int?, error: String? = nil) {
        guard let span, let config else { return }
        let end = Date()
        var attributes = [Self.attribute("http.request.method", span.method), Self.attribute("http.route", span.route)]
        if let status { attributes.append(Self.attribute("http.response.status_code", status)) }
        if let error { attributes.append(Self.attribute("error.type", error)) }
        let failed = error != nil || (status ?? 0) >= 500

        if span.sampled {
            spans.append([
                "traceId": span.traceID, "spanId": span.spanID, "name": "\(span.method) \(span.route)", "kind": 3,
                "startTimeUnixNano": Self.nanos(span.start), "endTimeUnixNano": Self.nanos(end),
                "attributes": attributes, "status": failed ? ["code": 2] : [String: Int](),
            ])
        }
        let seconds = end.timeIntervalSince(span.start)
        let bounds = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 120]
        var counts = Array(repeating: "0", count: bounds.count + 1)
        counts[bounds.firstIndex { seconds <= $0 } ?? bounds.count] = "1"
        points.append([
            "startTimeUnixNano": Self.nanos(span.start), "timeUnixNano": Self.nanos(end), "count": "1", "sum": seconds,
            "explicitBounds": bounds, "bucketCounts": counts, "attributes": attributes,
        ])
        if failed && config.logs {
            logs.append([
                "timeUnixNano": Self.nanos(end), "severityNumber": 17, "severityText": "ERROR",
                "body": ["stringValue": "request failed"], "traceId": span.traceID, "spanId": span.spanID,
            ])
        }
        // Bounded: a collector that is down must not make the app hold on to more and more.
        if points.count > 200 { points.removeFirst(points.count - 200) }
        if spans.count > 200 { spans.removeFirst(spans.count - 200) }
        if logs.count > 200 { logs.removeFirst(logs.count - 200) }
        if flushing == nil {
            flushing = Task { [weak self] in
                try? await Task.sleep(for: .seconds(5))
                await self?.flush()
            }
        }
    }

    func flush() async {
        flushing = nil
        guard config != nil else { return }
        let resource: [String: Any] = ["attributes": [Self.attribute("service.name", "shop-ios")]]
        let scope = ["name": "shop.ios"]
        let batch = (spans, points, logs)
        spans = []; points = []; logs = []
        if !batch.0.isEmpty {
            await post("traces", ["resourceSpans": [["resource": resource, "scopeSpans": [["scope": scope, "spans": batch.0]]]]])
        }
        if !batch.1.isEmpty {
            let metric: [String: Any] = ["name": "http.client.request.duration", "unit": "s",
                                         "histogram": ["aggregationTemporality": 1, "dataPoints": batch.1]]
            await post("metrics", ["resourceMetrics": [["resource": resource, "scopeMetrics": [["scope": scope, "metrics": [metric]]]]]])
        }
        if !batch.2.isEmpty {
            await post("logs", ["resourceLogs": [["resource": resource, "scopeLogs": [["scope": scope, "logRecords": batch.2]]]]])
        }
    }

    private func post(_ signal: String, _ body: [String: Any]) async {
        guard let config, let data = try? JSONSerialization.data(withJSONObject: body) else { return }
        var request = URLRequest(url: config.endpoint.appending(path: "v1/\(signal)"), timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = data
        await send(request)
    }

    /// Keeps the fixed words of a path and replaces everything else (ids, barcodes, names, codes).
    static func route(_ path: String) -> String {
        let parts = path.split(separator: "?")[0].split(separator: "/").map { part in
            part == "v1" || part.wholeMatch(of: /[a-z][a-z_-]{0,30}/) != nil ? String(part) : "{id}"
        }
        return "/" + parts.joined(separator: "/")
    }

    nonisolated static func hex(_ bytes: Int) -> String {
        (0..<bytes).map { _ in String(format: "%02x", UInt8.random(in: .min ... .max)) }.joined()
    }

    private static func nanos(_ date: Date) -> String { String(Int64(date.timeIntervalSince1970 * 1000) * 1_000_000) }

    private static func attribute(_ key: String, _ value: String) -> [String: Any] { ["key": key, "value": ["stringValue": value]] }
    private static func attribute(_ key: String, _ value: Int) -> [String: Any] { ["key": key, "value": ["intValue": String(value)]] }
}
