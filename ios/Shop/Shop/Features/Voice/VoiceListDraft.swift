import Foundation

/// What a spoken list becomes before the user has reviewed it. Nothing here touches the list store:
/// the review tray turns a draft into `createGroup` / `add` calls only after the user confirms.
nonisolated struct VoiceListDraft: Sendable, Hashable {
    /// Spoken groupings ("jerk chicken list: ..."), in the order they were said.
    var groups: [DraftGroup] = []
    /// Items said outside any grouping; they go to the main list.
    var looseItems: [DraftItem] = []

    var itemCount: Int { looseItems.count + groups.reduce(0) { $0 + $1.items.count } }
    var isEmpty: Bool { itemCount == 0 }
}

nonisolated struct DraftGroup: Sendable, Hashable, Identifiable {
    var id = UUID()
    var name: String
    var items: [DraftItem] = []
}

nonisolated struct DraftItem: Sendable, Hashable, Identifiable {
    var id = UUID()
    var text: String
    var qty: Double?
    /// "kg", "pack", ... as spoken; the list has no unit field, so the commit step decides where it goes.
    var unit: String?
    var note: String?
    /// Set only when the catalog match was unambiguous (see `DraftLinker`).
    var productId: Int64?
    /// Up to three products to offer when the match was weak; empty once linked.
    var candidates: [DraftCandidate] = []
}

nonisolated struct DraftCandidate: Sendable, Hashable, Identifiable {
    var productId: Int64
    var name: String
    var id: Int64 { productId }
}

/// Turns a transcript into a draft. The rule-based and the on-device-model parsers both conform, so the
/// UI and tests never depend on which one ran. Parsers never pick products; `DraftLinker` does.
protocol ListDraftParser: Sendable {
    func parse(_ transcript: String) async throws -> VoiceListDraft
}

/// A parser that returns a fixed draft, for tests and previews.
struct FakeListDraftParser: ListDraftParser {
    var draft: VoiceListDraft
    func parse(_ transcript: String) async throws -> VoiceListDraft { draft }
}
