import Foundation
import FoundationModels

// MARK: - What the model fills in

/// The shape the on-device model is asked to produce (guided generation: it cannot return anything else).
@Generable
nonisolated struct GeneratedItem {
    @Guide(description: "The product only, without quantity or unit, e.g. \"chicken\" for \"two kilos of chicken\". Use the speaker's words.")
    var name: String
    @Guide(description: "How many, if the speaker said a number; otherwise leave empty.")
    var quantity: Double?
    @Guide(description: "A unit if one was said, lowercase and singular: kg, g, l, ml, pack, bottle, can, bag, box, bunch, loaf, jar, carton. Otherwise empty.")
    var unit: String?
    @Guide(description: "Something the speaker asked for about the item, e.g. \"ripe ones\". Otherwise empty.")
    var note: String?
}

@Generable
nonisolated struct GeneratedGroup {
    @Guide(description: "The name the speaker gave this list or grouping, e.g. \"BBQ\".")
    var name: String
    var items: [GeneratedItem]
}

@Generable
nonisolated struct GeneratedDraft {
    @Guide(description: "Named lists the speaker asked for, such as \"for the BBQ\" or \"jerk chicken list\".")
    var groups: [GeneratedGroup]
    @Guide(description: "Items said outside any named list.")
    var looseItems: [GeneratedItem]
}

// MARK: - Parser

/// Structures a transcript with Apple's on-device language model. The model only splits and labels what
/// was said: it never picks products (`DraftLinker` does), and anything it returns that the speaker did not
/// say is dropped. Long dictation is processed in chunks so it never overflows the model's context.
nonisolated struct OnDeviceListParser: ListDraftParser {
    /// Produces a draft for one chunk of speech. The real model by default; tests pass a fake.
    typealias Generate = @Sendable (_ transcript: String, _ continuingGroup: String?) async throws -> GeneratedDraft

    var generate: Generate = Self.generateWithModel
    var maxChunkCharacters = 700

    /// True when the device can run the on-device model right now.
    static var isAvailable: Bool {
        if case .available = SystemLanguageModel.default.availability { return true }
        return false
    }

    func parse(_ transcript: String) async throws -> VoiceListDraft {
        var draft = VoiceListDraft()
        var continuing: String?
        for chunk in Self.chunks(of: transcript, maxCharacters: maxChunkCharacters) {
            let generated = try await generate(chunk, continuing)
            let part = Self.draft(from: generated, spoken: chunk)
            Self.merge(part, into: &draft)
            continuing = draft.groups.last(where: { g in part.groups.contains { $0.name.caseInsensitiveCompare(g.name) == .orderedSame } })?.name ?? continuing
        }
        return draft
    }

    // MARK: Model

    private static let instructions = """
    You turn a spoken shopping list into structured data. The text comes from speech recognition, so it may \
    lack punctuation. Only include things the speaker actually said: never add, guess or rename items. \
    A named list is something like "for the BBQ", "jerk chicken list" or "make a list called weekend"; \
    everything said after it belongs to that list until another is named or the speaker says "main list" \
    or "everything else". Items said before any named list go in looseItems. Split items at commas and "and", \
    except where "and" is part of a name (salt and pepper, mac and cheese).
    """

    @Sendable
    static func generateWithModel(_ transcript: String, _ continuingGroup: String?) async throws -> GeneratedDraft {
        let session = LanguageModelSession(instructions: instructions)
        var prompt = transcript
        if let continuingGroup {
            prompt = "The speaker was already adding to the list \"\(continuingGroup)\"; keep adding to it unless they name another.\n\n" + transcript
        }
        return try await session.respond(to: prompt, generating: GeneratedDraft.self).content
    }

    // MARK: Mapping

    static func draft(from generated: GeneratedDraft, spoken: String) -> VoiceListDraft {
        let heard = Grounding(spoken)
        func items(_ list: [GeneratedItem]) -> [DraftItem] {
            list.compactMap { g in
                let name = g.name.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !name.isEmpty, heard.contains(name) else { return nil }
                var qty = g.quantity.flatMap { $0 > 0 ? $0 : nil }
                var unit = g.unit?.trimmingCharacters(in: .whitespaces).lowercased().nilIfEmpty
                if unit == "dozen" { qty = (qty ?? 1) * 12; unit = nil }
                if qty == nil { unit = nil }
                let note = g.note?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
                return DraftItem(text: name.prefix(1).uppercased() + name.dropFirst(), qty: qty, unit: unit, note: note)
            }
        }
        var draft = VoiceListDraft()
        draft.looseItems = items(generated.looseItems)
        for g in generated.groups {
            let name = g.name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty else { continue }
            draft.groups.append(DraftGroup(name: name == name.lowercased() ? name.capitalized : name, items: items(g.items)))
        }
        return draft
    }

    static func merge(_ part: VoiceListDraft, into draft: inout VoiceListDraft) {
        draft.looseItems += part.looseItems
        for group in part.groups {
            if let i = draft.groups.firstIndex(where: { $0.name.caseInsensitiveCompare(group.name) == .orderedSame }) {
                draft.groups[i].items += group.items
            } else {
                draft.groups.append(group)
            }
        }
    }

    /// Splits at sentence ends (or commas for one very long sentence) so each piece fits the model comfortably.
    static func chunks(of transcript: String, maxCharacters: Int) -> [String] {
        let text = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.count > maxCharacters else { return text.isEmpty ? [] : [text] }
        let pieces = Rx.replace(#"(?<!\d)([.;!?])\s+"#, in: text, with: "$1\n").split(separator: "\n").map(String.init)
        var out: [String] = []
        var current = ""
        for piece in pieces.flatMap({ $0.count > maxCharacters ? $0.components(separatedBy: ", ") : [$0] }) {
            if !current.isEmpty, current.count + piece.count + 1 > maxCharacters {
                out.append(current)
                current = ""
            }
            current += current.isEmpty ? piece : " " + piece
        }
        if !current.isEmpty { out.append(current) }
        return out
    }
}

/// Checks that a name from the model comes from the transcript: every word of at least three letters must
/// appear in what was said (allowing a plural "s"). Catches invented or translated items.
nonisolated private struct Grounding {
    private let words: Set<String>

    init(_ spoken: String) {
        words = Set(spoken.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil).lowercased()
            .split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init))
    }

    func contains(_ name: String) -> Bool {
        let tokens = name.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil).lowercased()
            .split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init).filter { $0.count >= 3 }
        guard !tokens.isEmpty else { return true }
        return tokens.allSatisfy { t in
            words.contains(t) || words.contains(t + "s") || (t.hasSuffix("s") && words.contains(String(t.dropLast())))
                || (t.hasSuffix("es") && words.contains(String(t.dropLast(2))))
        }
    }
}

private extension String {
    nonisolated var nilIfEmpty: String? { isEmpty ? nil : self }
}

// MARK: - Choosing a parser

/// Tries the first parser and quietly falls back to the second when it throws or finds nothing.
nonisolated struct FallbackListParser: ListDraftParser {
    var primary: ListDraftParser
    var fallback: ListDraftParser

    func parse(_ transcript: String) async throws -> VoiceListDraft {
        if let draft = try? await primary.parse(transcript), !draft.isEmpty { return draft }
        return try await fallback.parse(transcript)
    }
}

nonisolated enum ListDraftParsers {
    /// The on-device model when this device can run it, with the rule-based parser behind it either way.
    static func preferred() -> ListDraftParser {
        OnDeviceListParser.isAvailable
            ? FallbackListParser(primary: OnDeviceListParser(), fallback: RuleBasedListParser())
            : RuleBasedListParser()
    }
}
