import Foundation
import Observation

/// One "say your list" run: listen, parse, link to the catalog, let the user review, then write to the
/// list. Nothing reaches the list store until `commit` is called after the review.
@MainActor
@Observable
final class VoiceListSession {
    enum Phase: Equatable {
        case idle, preparing, listening, parsing, review
        case failed(String, canOpenSettings: Bool)
    }

    private(set) var phase: Phase = .idle
    private(set) var transcript = ""
    var draft = VoiceListDraft()

    /// When set, everything said goes into this existing group instead of the main list.
    let targetGroupId: Int64?

    @ObservationIgnored private let capture: SpeechCapturing
    @ObservationIgnored private let parser: ListDraftParser
    @ObservationIgnored private let linker: DraftLinker
    @ObservationIgnored private var listening: Task<Void, Never>?

    init(capture: SpeechCapturing, parser: ListDraftParser = ListDraftParsers.preferred(), linker: DraftLinker, targetGroupId: Int64? = nil) {
        self.capture = capture
        self.parser = parser
        self.linker = linker
        self.targetGroupId = targetGroupId
    }

    func start() async {
        guard phase == .idle || isFailed else { return }
        transcript = ""
        draft = VoiceListDraft()
        phase = .preparing
        do {
            let stream = try await capture.start()
            guard phase == .preparing else { await capture.stop(); return }   // cancelled while getting ready
            phase = .listening
            listening = Task { [weak self] in
                for await text in stream { self?.transcript = text }
            }
        } catch let error as SpeechCaptureError {
            phase = .failed(error.message, canOpenSettings: error == .microphoneDenied)
        } catch {
            phase = .failed("Couldn't start listening.", canOpenSettings: false)
        }
    }

    /// The user is done talking: flush the speech, parse it, and open the review.
    func finish() async {
        guard phase == .listening else { return }
        phase = .parsing
        await capture.stop()
        await listening?.value
        listening = nil
        let heard = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !heard.isEmpty, let parsed = try? await parser.parse(heard) else {
            phase = .failed("I didn't catch anything. Try again.", canOpenSettings: false)
            return
        }
        let linked = linker.link(parsed)
        if linked.isEmpty && linked.groups.isEmpty {
            phase = .failed("I heard “\(heard)” but couldn't find any items in it.", canOpenSettings: false)
            return
        }
        draft = linked
        phase = .review
    }

    func cancel() {
        let wasActive = phase == .preparing || phase == .listening
        listening?.cancel()
        listening = nil
        phase = .idle
        if wasActive { Task { await capture.stop() } }
    }

    func retry() async {
        cancel()
        await start()
    }

    private var isFailed: Bool { if case .failed = phase { true } else { false } }

    // MARK: Review edits

    func removeItem(_ id: UUID) {
        draft.looseItems.removeAll { $0.id == id }
        for i in draft.groups.indices { draft.groups[i].items.removeAll { $0.id == id } }
    }

    func removeGroup(_ id: UUID) { draft.groups.removeAll { $0.id == id } }

    func link(_ item: UUID, to candidate: DraftCandidate) {
        edit(item) { $0.productId = candidate.productId; $0.text = candidate.name; $0.candidates = [] }
    }

    func unlink(_ item: UUID) { edit(item) { $0.productId = nil } }

    private func edit(_ id: UUID, _ change: (inout DraftItem) -> Void) {
        if let i = draft.looseItems.firstIndex(where: { $0.id == id }) { change(&draft.looseItems[i]); return }
        for g in draft.groups.indices {
            if let i = draft.groups[g].items.firstIndex(where: { $0.id == id }) { change(&draft.groups[g].items[i]); return }
        }
    }

    // MARK: Commit

    /// Writes the reviewed draft to the list and returns how many items were added.
    @discardableResult
    func commit(to list: ShoppingListStore) -> Int {
        let count = draft.itemCount
        if let target = targetGroupId {
            // Voice started inside a group: spoken groupings are flattened into it.
            for item in draft.looseItems + draft.groups.flatMap(\.items) { add(item, to: list, groupId: target) }
        } else {
            for group in draft.groups {
                let name = group.name.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !name.isEmpty else { continue }
                list.createGroup(name: name, entries: group.items.map(Self.line))
            }
            for item in draft.looseItems { add(item, to: list, groupId: nil) }
        }
        phase = .idle
        return count
    }

    private func add(_ item: DraftItem, to list: ShoppingListStore, groupId: Int64?) {
        let line = Self.line(item)
        list.add(text: line.text, productId: line.productId, qty: line.qty, note: line.note, groupId: groupId)
    }

    /// The list has no unit field: "2 kg" goes in the note, and a bare count stays a quantity.
    static func line(_ item: DraftItem) -> ShoppingListStore.GroupLine {
        var note: [String] = []
        var qty = item.qty
        if let unit = item.unit, let q = item.qty {
            note.append("\(Quantity.decimal(q)) \(unit)")
            qty = nil
        }
        if let spoken = item.note, !spoken.isEmpty { note.append(spoken) }
        return ShoppingListStore.GroupLine(text: item.text, productId: item.productId, qty: qty, note: note.isEmpty ? nil : note.joined(separator: ", "))
    }
}
