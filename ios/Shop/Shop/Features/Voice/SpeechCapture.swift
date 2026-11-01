import AVFoundation
import Foundation
import Speech

enum SpeechCaptureError: Error, Equatable {
    case microphoneDenied
    case unavailable
    case languageUnsupported
    case audio(String)

    var message: String {
        switch self {
        case .microphoneDenied: "Shop needs the microphone to hear your list. You can turn it on in Settings."
        case .unavailable: "Speech recognition isn't available on this device."
        case .languageUnsupported: "English speech recognition isn't available on this device."
        case .audio(let detail): "Couldn't start listening. \(detail)"
        }
    }
}

/// Live speech to text. `start()` yields the transcript so far each time it changes and finishes after
/// `stop()` has flushed the last words, so the final value is the whole utterance.
@MainActor
protocol SpeechCapturing: AnyObject {
    func start() async throws -> AsyncStream<String>
    func stop() async
}

/// A scripted capture for tests, previews and `-mock` launches: it "hears" the given phrases in turn.
@MainActor
final class FakeSpeechCapture: SpeechCapturing {
    var phrases: [String]
    var failure: SpeechCaptureError?
    private(set) var stopped = false
    private var continuation: AsyncStream<String>.Continuation?

    init(phrases: [String], failure: SpeechCaptureError? = nil) {
        self.phrases = phrases
        self.failure = failure
    }

    func start() async throws -> AsyncStream<String> {
        if let failure { throw failure }
        let (stream, continuation) = AsyncStream.makeStream(of: String.self)
        self.continuation = continuation
        var heard = ""
        for phrase in phrases {
            heard = heard.isEmpty ? phrase : heard + " " + phrase
            continuation.yield(heard)
        }
        return stream
    }

    func stop() async {
        stopped = true
        continuation?.finish()
    }
}

// MARK: - Apple (iOS 26 SpeechAnalyzer)

/// On-device transcription with `SpeechAnalyzer`: no network, no recognition quota, the English model is
/// downloaded once by the system. Needs only the microphone permission.
@MainActor
final class AppleSpeechCapture: SpeechCapturing {
    private var engine: AVAudioEngine?
    private var analyzer: SpeechAnalyzer?
    private var inputs: AsyncStream<AnalyzerInput>.Continuation?
    private var resultsTask: Task<Void, Never>?

    func start() async throws -> AsyncStream<String> {
        guard await AVAudioApplication.requestRecordPermission() else { throw SpeechCaptureError.microphoneDenied }
        guard SpeechTranscriber.isAvailable else { throw SpeechCaptureError.unavailable }
        guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "en-US")) else {
            throw SpeechCaptureError.languageUnsupported
        }

        do {
            let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                try await request.downloadAndInstall()
            }
            guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
                throw SpeechCaptureError.unavailable
            }
            let analyzer = SpeechAnalyzer(modules: [transcriber])
            let (inputSequence, inputBuilder) = AsyncStream.makeStream(of: AnalyzerInput.self)
            try await analyzer.start(inputSequence: inputSequence)

            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.record, mode: .measurement)
            try audio.setActive(true)

            let engine = AVAudioEngine()
            AudioTap(target: format, sink: inputBuilder).install(on: engine)
            engine.prepare()
            try engine.start()

            let (stream, continuation) = AsyncStream.makeStream(of: String.self)
            resultsTask = Task {
                var finalized = ""
                do {
                    for try await result in transcriber.results {
                        let text = String(result.text.characters)
                        if result.isFinal {
                            finalized = [finalized, text].filter { !$0.isEmpty }.joined(separator: " ")
                            continuation.yield(finalized)
                        } else {
                            continuation.yield([finalized, text].filter { !$0.isEmpty }.joined(separator: " "))
                        }
                    }
                } catch {}
                continuation.finish()
            }
            self.engine = engine
            self.analyzer = analyzer
            self.inputs = inputBuilder
            return stream
        } catch let error as SpeechCaptureError {
            throw error
        } catch {
            await stop()
            throw SpeechCaptureError.audio(error.localizedDescription)
        }
    }

    func stop() async {
        engine?.inputNode.removeTap(onBus: 0)
        engine?.stop()
        inputs?.finish()
        try? await analyzer?.finalizeAndFinishThroughEndOfInput()
        await resultsTask?.value
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        engine = nil
        analyzer = nil
        inputs = nil
        resultsTask = nil
    }
}

/// Runs on the audio thread, so it is deliberately not main-actor: converts microphone buffers to the
/// format the analyzer wants and feeds them in.
nonisolated private final class AudioTap: @unchecked Sendable {
    private let target: AVAudioFormat
    private let sink: AsyncStream<AnalyzerInput>.Continuation
    private var converter: AVAudioConverter?

    init(target: AVAudioFormat, sink: AsyncStream<AnalyzerInput>.Continuation) {
        self.target = target
        self.sink = sink
    }

    func install(on engine: AVAudioEngine) {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        converter = AVAudioConverter(from: format, to: target)
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { [self] buffer, _ in handle(buffer) }
    }

    private func handle(_ buffer: AVAudioPCMBuffer) {
        guard let converter else { return }
        let ratio = target.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 1024
        guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: out, error: &error) { _, outStatus in
            if supplied { outStatus.pointee = .noDataNow; return nil }
            supplied = true
            outStatus.pointee = .haveData
            return buffer
        }
        if status != .error { sink.yield(AnalyzerInput(buffer: out)) }
    }
}
