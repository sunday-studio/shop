import Foundation
import ImageIO
import Vision

/// Experimental: read a receipt on this iPhone with Apple's document recognizer and upload the text along with
/// the photo, so the server only parses it. Off by default (Settings → Experimental).
///
/// On the real receipts tried so far it is less accurate than the server's OCR: it splits prices ("4" and
/// ",99"), drops leading digits, and finds no tables. So a receipt read this way is always checked, and the
/// server re-reads the photo with its own OCR whenever the result needs review and the user asks for a re-scan.
nonisolated enum DeviceOCR {
    static let enabledKey = "settings.deviceOCR"

    static var isEnabled: Bool {
        get { UserDefaults.standard.bool(forKey: enabledKey) }
        set { UserDefaults.standard.set(newValue, forKey: enabledKey) }
    }

    /// The server's OCR result shape: pixel boxes with a top-left origin.
    private struct Result: Encodable {
        struct Line: Encodable {
            let text: String
            let conf: Double
            let box: [Double]
        }
        let engine = "apple-documents"
        let version = "RecognizeDocumentsRequest"
        let ms: Int
        let width: Int
        let height: Int
        let lines: [Line]
    }

    /// JSON for the upload's `ocr` field, or nil when recognition fails or finds no text (the server then reads
    /// the photo itself, as it always does).
    static func recognize(jpeg: Data) async -> String? {
        guard let source = CGImageSourceCreateWithData(jpeg as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = props[kCGImagePropertyPixelWidth] as? Int,
              let height = props[kCGImagePropertyPixelHeight] as? Int else { return nil }
        let started = Date()
        do {
            let observations = try await RecognizeDocumentsRequest().perform(on: jpeg)
            guard let document = observations.first?.document else { return nil }
            var lines: [Result.Line] = []
            for line in document.text.lines {
                guard let best = line.topCandidates(1).first,
                      !best.string.trimmingCharacters(in: .whitespaces).isEmpty else { continue }
                let b = line.boundingBox
                let w = Double(width), h = Double(height)
                lines.append(.init(
                    text: best.string,
                    conf: Double(best.confidence),
                    box: [(b.origin.x * w).rounded(), ((1 - b.origin.y - b.height) * h).rounded(),
                          ((b.origin.x + b.width) * w).rounded(), ((1 - b.origin.y) * h).rounded()]))
            }
            guard !lines.isEmpty else { return nil }
            let result = Result(ms: Int(Date().timeIntervalSince(started) * 1000), width: width, height: height, lines: lines)
            return String(data: try JSONEncoder().encode(result), encoding: .utf8)
        } catch {
            return nil
        }
    }
}
