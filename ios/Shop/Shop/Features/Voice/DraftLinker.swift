import Foundation

/// Links parsed items to catalog products, so a spoken "milk" gets the cheapest-shop hint like an item
/// added from the product search. Deterministic on purpose: the speech model never chooses products.
///
/// An item is linked only when the match is unambiguous: a single exact name (or English name) match,
/// or a single search result. Anything weaker stays free text with up to three candidates to pick from.
@MainActor
struct DraftLinker {
    /// Returns products for a query, best first (the catalog search, or a fake in tests).
    var search: (String) -> [Product]
    var maxCandidates = 3

    func link(_ draft: VoiceListDraft) -> VoiceListDraft {
        var out = draft
        out.looseItems = draft.looseItems.map(link)
        out.groups = draft.groups.map { g in
            var g = g
            g.items = g.items.map(link)
            return g
        }
        return out
    }

    func link(_ item: DraftItem) -> DraftItem {
        var item = item
        item.productId = nil
        item.candidates = []
        let results = search(item.text)
        guard !results.isEmpty else { return item }

        let queries = Self.variants(item.text)
        let exact = results.filter { p in
            let names = [p.name, p.nameEn].compactMap { $0 }.map(ProductSearch.fold)
            return names.contains { queries.contains($0) }
        }
        if exact.count == 1 {
            item.productId = exact[0].id
        } else if exact.isEmpty, results.count == 1 {
            item.productId = results[0].id
        } else {
            let pool = exact.isEmpty ? results : exact
            item.candidates = pool.prefix(maxCandidates).map { DraftCandidate(productId: $0.id, name: $0.nameEn ?? $0.name) }
        }
        return item
    }

    /// "eggs" also matches a product called "egg", and the other way round.
    static func variants(_ text: String) -> Set<String> {
        let q = ProductSearch.fold(text)
        var set: Set<String> = [q]
        if q.hasSuffix("ies"), q.count > 4 { set.insert(String(q.dropLast(3)) + "y") }
        if q.hasSuffix("es"), q.count > 3 { set.insert(String(q.dropLast(2))) }
        if q.hasSuffix("s"), q.count > 2 { set.insert(String(q.dropLast())) } else { set.insert(q + "s") }
        return set
    }
}

extension DraftLinker {
    /// Searches the cached catalog, the same way the add-item tray does.
    static func catalog(_ catalog: Catalog) -> DraftLinker {
        DraftLinker { ProductSearch.local($0, in: catalog, limit: 5) }
    }
}
